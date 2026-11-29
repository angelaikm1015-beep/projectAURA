"""AURA backend — Flask + Firebase Auth + Firestore.

Split of responsibilities:

* **Signup** goes through this API. Flask validates the whole payload, creates
  the Firebase Auth user with the Admin SDK, then writes the profile document.
  Doing it in that order means a rejected profile never leaves an orphan account.
* **Login** happens client-side against Firebase Auth, so the password never
  reaches this server and Firebase owns session and token refresh.
* **Everything after login** is an authenticated call here with the Firebase ID
  token in ``Authorization: Bearer <token>``.
"""

import os
import threading
from pathlib import Path

from dotenv import load_dotenv
from flask import Flask, Response, g, jsonify, request, send_from_directory
from flask_cors import CORS
from firebase_admin import auth as firebase_auth
from firebase_admin import firestore
from google.api_core import exceptions as google_exceptions
from werkzeug.exceptions import HTTPException

import choices
import addpart
import composer
import deep
import library
import musicxml
import progress
import options
import validators
from firebase import db, init_firebase, require_auth

BACKEND_DIR = Path(__file__).resolve().parent
# The React app is a Vite build; Flask serves the compiled output. In dev you'd
# normally run `npm run dev` instead and let Vite proxy /api here.
FRONTEND_DIR = BACKEND_DIR.parent / "frontend" / "dist"
USERS_COLLECTION = "users"

load_dotenv(BACKEND_DIR / ".env")


def create_app() -> Flask:
    app = Flask(__name__, static_folder=str(FRONTEND_DIR), static_url_path="")

    allowed_origins = [
        origin.strip()
        for origin in os.environ.get("ALLOWED_ORIGINS", "http://localhost:5001,http://localhost:5173").split(",")
        if origin.strip()
    ]
    CORS(app, resources={r"/api/*": {"origins": allowed_origins}})

    init_firebase()
    register_routes(app)
    return app


def register_routes(app: Flask) -> None:

    # ---------- frontend ----------

    @app.get("/")
    def index():
        return serve_spa()

    # ---------- public API ----------

    @app.get("/api/health")
    def health():
        return jsonify({"status": "ok"})

    @app.get("/api/options")
    def get_options():
        """Dropdown contents for the signup form."""
        return jsonify(options.as_dict())

    @app.post("/api/signup")
    def signup():
        data = request.get_json(silent=True) or {}

        errors = validators.validate_signup(data)
        if errors:
            return jsonify({"message": "Please fix the highlighted fields.",
                            "errors": errors}), 400

        email = validators.normalize_email(data["email"])

        try:
            user = firebase_auth.create_user(
                email=email,
                password=data["password"],
                display_name=email,  # email doubles as the username
            )
        except firebase_auth.EmailAlreadyExistsError:
            return jsonify({
                "message": "An account with this email already exists.",
                "errors": {"email": "An account with this email already exists."},
            }), 409

        profile = validators.build_profile(data, email)
        try:
            db().collection(USERS_COLLECTION).document(user.uid).set(
                {**profile, "createdAt": firestore.SERVER_TIMESTAMP}
            )
        except Exception as error:
            # Don't strand an auth account with no profile behind it.
            firebase_auth.delete_user(user.uid)

            # A missing database is a setup mistake, not a bug — say so plainly
            # instead of hiding it behind a generic 500.
            if isinstance(error, google_exceptions.NotFound) and "database" in str(error):
                app.logger.error("Firestore is not set up: %s", error)
                return jsonify({
                    "message": "Firestore isn't set up for this Firebase project yet. "
                               "Create the database in the Firebase console "
                               "(Build > Firestore Database > Create database), then retry.",
                }), 503
            raise

        return jsonify({"uid": user.uid, "profile": _derive(profile)}), 201

    # ---------- authenticated API ----------

    @app.get("/api/me")
    @require_auth
    def get_me():
        snapshot = db().collection(USERS_COLLECTION).document(g.uid).get()
        if not snapshot.exists:
            return jsonify({"message": "No profile found for this account."}), 404
        return jsonify({"uid": g.uid, "profile": _serialize(snapshot)})

    @app.patch("/api/me")
    @require_auth
    def update_me():
        data = request.get_json(silent=True) or {}

        doc_ref = db().collection(USERS_COLLECTION).document(g.uid)
        snapshot = doc_ref.get()
        if not snapshot.exists:
            return jsonify({"message": "No profile found for this account."}), 404

        # Only profile fields are editable here; email and password are managed
        # through Firebase Auth, not by writing to the document.
        editable = ("birthdate", "gender", "nationality", "affiliation", "instrument", "genre")
        updates = {field: data[field] for field in editable if field in data}
        if not updates:
            return jsonify({"message": "No editable fields were provided."}), 400

        errors = validators.validate_profile({**snapshot.to_dict(), **updates})
        errors = {field: message for field, message in errors.items() if field in updates}
        if errors:
            return jsonify({"message": "Please fix the highlighted fields.",
                            "errors": errors}), 400

        doc_ref.update({**updates, "updatedAt": firestore.SERVER_TIMESTAMP})
        return jsonify({"uid": g.uid, "profile": _serialize(doc_ref.get())})

    # ---------- score generation ----------

    @app.post("/api/compose")
    @require_auth
    def compose():
        """Generate a score from the compose form.

        Authenticated because every call spends money at OpenAI, and slow by
        nature — writing a dozen aligned parts takes the model a while, so the
        client is expected to sit on this request rather than poll.
        """
        data = request.get_json(silent=True) or {}

        errors = validators.validate_composition(data)
        if errors:
            return jsonify({"message": "Please fix the highlighted fields.",
                            "errors": errors}), 400

        # The client makes up an id and polls /api/compose/progress/<id> while it
        # waits, so a six-minute request can say what it is doing.
        request_id = str(data.get("requestId") or "")
        # "Let GPT choose": the ensemble is picked first, and from then on the
        # piece is written exactly as if the user had ticked those instruments.
        chosen_why = ""
        if choices.auto_instruments(data):
            data["instruments"], chosen_why = choices.choose_instruments(data)
        roster_size = sum(int(e.get("parts", 1)) for e in data["instruments"])
        brief = {
            "instruments": data["instruments"],
            "instrumentMode": data.get("instrumentMode") or "manual",
            "orchestraScale": data.get("orchestraScale") or "",
            "ensembleWhy": chosen_why,
            "timeSignature": data.get("timeSignature") or "",
            "keyRoot": data.get("keyRoot") or "",
            "keyMode": data.get("keyMode") or "",
            "length": data.get("length") or None,
            "ensembleGroup": data["ensembleGroup"],
            "level": data["level"],
            "mood": data["mood"],
            "conductor": data["conductor"],
            "notes": data.get("notes") or "",
            "mode": data.get("mode") or "light",
        }

        if brief["mode"] == "deep":
            # Deep composing can take most of an hour, longer than any proxy or
            # browser will hold a request open. It runs in the background and
            # the client collects it from /api/compose/result/<id>.
            if not request_id:
                return jsonify({"message": "A deep composition needs a request id."}), 400
            progress.start(request_id, roster_size,
                           deep.estimate_seconds(roster_size, data["level"]),
                           mode="deep", owner=g.uid)
            threading.Thread(target=_compose_in_background, daemon=True,
                             args=(app, request_id, g.uid, _display_name(), data, brief)
                             ).start()
            return jsonify({"requestId": request_id, "mode": "deep"}), 202

        progress.start(request_id, roster_size, progress.estimate_seconds(roster_size))

        try:
            score = composer.compose(
                data,
                report=lambda stage, done, total: progress.report(
                    request_id, stage, done, total),
            )
        except composer.ComposerError as error:
            # These messages are written to be shown to the user as-is: a missing
            # API key is a setup mistake and saying so beats a generic 500.
            app.logger.warning("Compose failed: %s", error)
            progress.finish(request_id, error=str(error))
            return jsonify({"message": str(error)}), error.status
        except Exception:
            progress.finish(request_id, error="Something went wrong on our end.")
            raise
        progress.finish(request_id)

        # Save before answering. A piece that reached the browser but not the
        # database is a piece the user loses by closing a tab, and it cost a
        # slow, paid model call to make.
        # Anything at all: a Firestore outage, a credential problem, a bug in
        # here. The music already exists and already cost a slow, paid call, so
        # it goes back to the browser either way — without an id it simply
        # can't be shared. Throwing a 500 would discard it instead.
        try:
            score_id = library.save(g.uid, _display_name(), score, brief)
        except Exception:
            app.logger.exception("Could not save the generated score")
            score_id = None

        return jsonify({"score": score, "scoreId": score_id, "request": brief}), 201

    @app.get("/api/compose/progress/<request_id>")
    @require_auth
    def compose_progress(request_id):
        """How far along a running generation is.

        404 before the generation has registered itself, or long after it
        finished — the client treats that as "no news" and keeps waiting rather
        than as an error.
        """
        state = progress.read(request_id)
        if state is None:
            return jsonify({"message": "No generation with that id."}), 404
        return jsonify(state)

    @app.get("/api/compose/result/<request_id>")
    @require_auth
    def compose_result(request_id):
        """A finished deep composition. 404 until it is ready, and to anyone
        but the person who asked for it."""
        result = progress.result(request_id, g.uid)
        if result is None:
            return jsonify({"message": "That piece isn't ready."}), 404
        return jsonify(result)

    @app.get("/api/compose/estimate")
    @require_auth
    def compose_estimate():
        """What to tell someone before they press the button."""
        parts = request.args.get("parts", type=int) or 1
        if request.args.get("mode") == "deep":
            estimate = deep.estimate_seconds(parts, request.args.get("level"))
        else:
            estimate = progress.estimate_seconds(parts)
        return jsonify({"parts": parts, **estimate})

    # ---------- the library and the gallery ----------

    @app.get("/api/scores")
    @require_auth
    def my_scores():
        """Everything this user has generated, newest first."""
        return jsonify({"scores": library.list_for_user(g.uid)})

    @app.get("/api/gallery")
    @require_auth
    def gallery():
        """The community feed, optionally narrowed to one level or ensemble.

        Comes back with facet counts as well as the pieces, so the filter can
        show how many sit behind each choice.
        """
        return jsonify(library.list_public(
            uid=g.uid,
            level=request.args.get("level") or None,
            ensemble=request.args.get("ensemble") or None,
        ))

    @app.get("/api/users/<author_uid>")
    @require_auth
    def author_page(author_uid):
        """Someone else's shelf — everything they have chosen to share."""
        return jsonify(library.list_by_author(author_uid, g.uid))

    @app.get("/api/me/likes")
    @require_auth
    def my_likes():
        return jsonify({"scores": library.list_liked(g.uid)})

    @app.get("/api/me/saves")
    @require_auth
    def my_saves():
        return jsonify({"scores": library.list_saved(g.uid)})

    @app.post("/api/scores/<score_id>/like")
    @require_auth
    def like_score(score_id):
        return jsonify(library.toggle_like(g.uid, score_id))

    @app.post("/api/scores/<score_id>/save")
    @require_auth
    def save_score(score_id):
        return jsonify(library.toggle_save(g.uid, score_id))

    @app.get("/api/scores/<score_id>/comments")
    @require_auth
    def get_comments(score_id):
        return jsonify({"comments": library.list_comments(score_id, g.uid)})

    @app.post("/api/scores/<score_id>/comments")
    @require_auth
    def add_comment(score_id):
        data = request.get_json(silent=True) or {}
        return jsonify(library.add_comment(
            g.uid, _display_name(), score_id, data.get("text")))

    @app.delete("/api/scores/<score_id>/comments/<comment_id>")
    @require_auth
    def remove_comment(score_id, comment_id):
        return jsonify(library.delete_comment(g.uid, score_id, comment_id))

    @app.get("/api/scores/<score_id>")
    @require_auth
    def get_score(score_id):
        """One saved score in full — the owner's, or anyone's shared piece."""
        return jsonify(library.get(score_id, g.uid))

    @app.get("/api/scores/<score_id>/musicxml")
    @require_auth
    def score_musicxml(score_id):
        """The piece as a MusicXML file, built from the compact score it is stored as.

        Only deep-composed pieces carry one (see deep.compose); a piece edited
        since loses it, because the edit rewrites the notation directly.
        """
        saved = library.get(score_id, g.uid)
        stored = (saved.get("score") or {}).get("compact")
        if not stored:
            return jsonify({"message": "MusicXML is available for deep-composed pieces "
                                       "that haven't been edited since. Download MIDI or "
                                       ".abc instead."}), 404
        roster = composer.build_roster(_brief_now(saved).get("instruments") or [])
        name = "".join(ch for ch in (stored.get("title") or "score")
                       if ch.isalnum() or ch in " -_").strip() or "score"
        return Response(musicxml.build(stored, roster),
                        mimetype="application/vnd.recordare.musicxml+xml",
                        headers={"Content-Disposition":
                                 f'attachment; filename="{name}.musicxml"'})

    @app.patch("/api/scores/<score_id>")
    @require_auth
    def update_score(score_id):
        """Share one piece, take it back, or reword its caption."""
        data = request.get_json(silent=True) or {}
        return jsonify(library.update(
            score_id, g.uid,
            visibility=data.get("visibility"),
            caption=data.get("caption"),
        ))

    @app.patch("/api/scores")
    @require_auth
    def update_all_scores():
        """Share, or unshare, the whole library in one go."""
        data = request.get_json(silent=True) or {}
        changed = library.set_all_visibility(g.uid, data.get("visibility"))
        return jsonify({"changed": changed, "scores": library.list_for_user(g.uid)})

    @app.post("/api/scores/<score_id>/revise")
    @require_auth
    def revise_score(score_id):
        """Change one thing about a piece, keeping the rest of it.

        Slow and paid for, like generation, but far cheaper than starting over:
        the model is handed the music it already wrote and returns only the
        lines it needed to touch.
        """
        data = request.get_json(silent=True) or {}
        saved = library.get(score_id, g.uid)
        if not saved.get("mine"):
            return jsonify({"message": "You can only edit your own pieces."}), 403

        try:
            # "Add a euphonium" is a new part, not a rewrite: hand it to the
            # feature that composes one against the score.
            asked = str(data.get("request") or "")
            instrument = addpart.asked_to_add(asked)
            if instrument:
                revised = addpart.add_part(saved["score"], saved["brief"], instrument,
                                           addpart.role_in(asked), asked)
            else:
                revised = composer.revise(saved["score"], _brief_now(saved), asked)
        except composer.ComposerError as error:
            app.logger.warning("Revision failed: %s", error)
            return jsonify({"message": str(error)}), error.status

        library.replace_score(score_id, g.uid, revised)
        return jsonify({
            "score": revised,
            "summary": revised.get("revisionSummary"),
            "changedPartIds": revised.get("changedPartIds") or [],
        })

    @app.post("/api/scores/<score_id>/add-part")
    @require_auth
    def add_part(score_id):
        """Add an instrument to a finished piece, composed against what is there.

        ``{"instrument": "Flute", "role": "melody" | "countermelody" | "harmony" |
        "bass" | "auto", "request": "optional words"}``. Like a revision, it can
        be undone, and only the owner can do it.
        """
        data = request.get_json(silent=True) or {}
        saved = library.get(score_id, g.uid)
        if not saved.get("mine"):
            return jsonify({"message": "You can only edit your own pieces."}), 403
        try:
            revised = addpart.add_part(saved["score"], saved["brief"],
                                       str(data.get("instrument") or ""),
                                       str(data.get("role") or "auto"),
                                       str(data.get("request") or ""))
        except composer.ComposerError as error:
            app.logger.warning("Adding a part failed: %s", error)
            return jsonify({"message": str(error)}), error.status

        library.replace_score(score_id, g.uid, revised)
        return jsonify({
            "score": revised,
            "summary": revised.get("revisionSummary"),
            "changedPartIds": revised.get("changedPartIds") or [],
        })

    @app.post("/api/scores/<score_id>/undo")
    @require_auth
    def undo_revision(score_id):
        """Put back the version from before the last change."""
        return jsonify({"score": library.undo(score_id, g.uid)})

    @app.delete("/api/scores/<score_id>")
    @require_auth
    def delete_score(score_id):
        library.delete(score_id, g.uid)
        return jsonify({"deleted": score_id})

    # ---------- errors ----------

    @app.errorhandler(library.LibraryError)
    def library_error(error):
        return jsonify({"message": str(error)}), error.status

    @app.errorhandler(404)
    def not_found(_error):
        if request.path.startswith("/api/"):
            return jsonify({"message": "Not found."}), 404
        # Any other path is a client-side route (/login, /signup, ...) — hand it
        # to React and let the router decide.
        return serve_spa()

    @app.errorhandler(Exception)
    def unhandled(error):
        # Let Flask's own 4xx/5xx responses (405, 413, ...) through untouched;
        # only genuine crashes become a generic 500.
        if isinstance(error, HTTPException):
            if request.path.startswith("/api/"):
                return jsonify({"message": error.description}), error.code
            return error
        app.logger.exception("Unhandled error on %s %s", request.method, request.path)
        return jsonify({"message": "Something went wrong on our end."}), 500


def serve_spa():
    """Return the built React app, or an actionable message if it isn't built.

    Forgetting `npm run build` otherwise shows up as a bare 404, which looks like
    a routing bug rather than a missing step.
    """
    if not (FRONTEND_DIR / "index.html").exists():
        return jsonify({
            "message": "The React app hasn't been built yet. Run `npm install && npm run build` "
                       "in frontend/, or use `npm run dev` for the Vite dev server on :5173.",
        }), 503
    return send_from_directory(FRONTEND_DIR, "index.html")


def _compose_in_background(app: Flask, request_id: str, uid: str, owner_name: str,
                           data: dict, brief: dict) -> None:
    """A deep composition, start to finish, outside any request.

    Saved to the library as soon as it exists, so the piece is kept even if
    nobody is still polling for it.
    """
    try:
        score = deep.compose(data, report=lambda stage, done, total: progress.report(
            request_id, stage, done, total))
    except composer.ComposerError as error:
        app.logger.warning("Deep compose failed: %s", error)
        progress.finish(request_id, error=str(error))
        return
    except Exception:                                   # noqa: BLE001
        app.logger.exception("Deep compose failed")
        progress.finish(request_id, error="Something went wrong on our end.")
        return
    # Where the time went, one line a piece, like the reference project's.
    app.logger.info("Deep piece done: %s", score.get("timings"))
    try:
        score_id = library.save(uid, owner_name, score, brief)
    except Exception:                                   # noqa: BLE001
        app.logger.exception("Could not save the generated score")
        score_id = None
    progress.finish(request_id, result={"score": score, "scoreId": score_id,
                                        "request": brief})


def _brief_now(saved: dict) -> dict:
    """The brief, with the instruments the piece has now — a part may have been added."""
    brief = dict(saved.get("brief") or {})
    instruments = (saved.get("score") or {}).get("instruments")
    if instruments:
        brief["instruments"] = instruments
    return brief


def _display_name() -> str:
    """What a shared piece is signed with.

    The local part of the email only. A public gallery is the wrong place to
    publish someone's full address, but a piece still needs an author.
    """
    email = (g.token or {}).get("email") or ""
    return email.split("@")[0] or "someone"


AFFILIATION_LABELS = {item["value"]: item["label"] for item in options.AFFILIATIONS}


def _derive(profile: dict) -> dict:
    """Add read-only fields the client shouldn't have to compute.

    Age comes from birthdate on every read, so it can never go stale.
    """
    return {
        **profile,
        "age": validators.age_from_birthdate(profile.get("birthdate")),
        "affiliationLabel": AFFILIATION_LABELS.get(profile.get("affiliation")),
    }


def _serialize(snapshot) -> dict:
    data = snapshot.to_dict() or {}
    for field in ("createdAt", "updatedAt"):
        value = data.get(field)
        if hasattr(value, "isoformat"):
            data[field] = value.isoformat()
    return _derive(data)


app = create_app()


if __name__ == "__main__":
    # The auto-reloader is off by default, and deliberately. Generation holds a
    # request open for minutes; if a file is touched during one, the reloader
    # restarts the interpreter mid-flight and the whole piece is lost with
    # "cannot schedule new futures after interpreter shutdown" — minutes of the
    # user's time and a paid model call, thrown away for an edit they did not
    # make. Set FLASK_RELOAD=1 when editing backend code and nothing is running.
    app.run(
        host=os.environ.get("HOST", "127.0.0.1"),
        port=int(os.environ.get("PORT", 5001)),
        debug=os.environ.get("FLASK_DEBUG", "1") == "1",
        use_reloader=os.environ.get("FLASK_RELOAD", "0") == "1",
        threaded=True,
    )
