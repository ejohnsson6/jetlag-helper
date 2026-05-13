"""Jet Lag: Hide and Seek helper — Flask backend.

Serves an interactive Leaflet map and persists the seeker's running list of
question constraints (radar / thermometer / polygon) to a JSON file so a
session can survive restarts and be reloaded later.
"""

from __future__ import annotations

import json
import os
import uuid
from pathlib import Path

from flask import Flask, jsonify, request, send_from_directory


BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
DATA_DIR.mkdir(exist_ok=True)


def state_path(session_id: str) -> Path:
    safe = "".join(c for c in session_id if c.isalnum() or c in "-_")
    if not safe:
        safe = "default"
    return DATA_DIR / f"{safe}.json"


def empty_state() -> dict:
    return {"constraints": [], "view": None}


def load_state(session_id: str) -> dict:
    p = state_path(session_id)
    if not p.exists():
        return empty_state()
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return empty_state()


def save_state(session_id: str, state: dict) -> None:
    p = state_path(session_id)
    p.write_text(json.dumps(state, indent=2), encoding="utf-8")


app = Flask(__name__, static_folder="static", template_folder="templates")


@app.route("/")
def index():
    return send_from_directory("templates", "index.html")


@app.get("/api/state")
def get_state():
    session_id = request.args.get("session", "default")
    return jsonify(load_state(session_id))


@app.put("/api/state")
def put_state():
    session_id = request.args.get("session", "default")
    body = request.get_json(silent=True) or {}
    constraints = body.get("constraints", [])
    view = body.get("view")
    for c in constraints:
        if "id" not in c:
            c["id"] = uuid.uuid4().hex[:8]
    save_state(session_id, {"constraints": constraints, "view": view})
    return jsonify({"ok": True})


@app.delete("/api/state")
def reset_state():
    session_id = request.args.get("session", "default")
    save_state(session_id, empty_state())
    return jsonify({"ok": True})


if __name__ == "__main__":
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "5000"))
    app.run(host=host, port=port, debug=True)
