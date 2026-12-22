"""Decisions feed and the decision-action webhook proxy, fully offline."""
import json
import logging
import sqlite3
from contextlib import closing
from pathlib import Path
from urllib.error import HTTPError, URLError

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from todo_v2 import config, decisions, migrate
from todo_v2.app import create_app
from todo_v2.briefing import Briefing
from todo_v2.db import connect

BASE = "https://briefing.example.invalid"
HOOK = "https://hooks.example.invalid/todo"
TOKEN = "hook-secret-value"
STAMP = "2026-12-21T13:40:00.000000Z"


@pytest.fixture
def digest():
    digest = json.loads((Path(__file__).parent / "fixtures/morning.json").read_text())
    digest["decisions"]["items"][0].update({
        "agent": "Shipwright", "project": "Todo", "pr": 184,
        "pr_url": "https://github.example.invalid/acme/todo/pull/184",
        "before_image_url": "https://images.example.invalid/before.png",
        "after_image_url": "https://images.example.invalid/after.png",
    })
    digest["decisions"]["items"][1].update({
        "agent": "Scout", "pr_url": "https://github.example.invalid/acme/deck/pull/72",
        "images": ["https://images.example.invalid/one.png", {"url": "javascript:alert(1)", "label": "Bad"},
                   {"url": "https://images.example.invalid/two.png", "label": "Phone"}],
    })
    return digest


class Hook:
    def __init__(self, result=200):
        self.result = result
        self.calls = []

    def __call__(self, url, body, headers):
        self.calls.append((url, json.loads(body), headers))
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


def build(tmp_path, digest, hook=None, url=HOOK, token=TOKEN):
    db = tmp_path / "todo.db"
    migrate.migrate(db)
    feed = Briefing(BASE, transport=lambda _: json.dumps(digest).encode())
    app = FastAPI()
    app.include_router(decisions.router(db, feed, url, token, transport=hook or Hook(), stamp=lambda: STAMP))
    return TestClient(app), db


def test_feed_normalizes_optional_visuals_and_metadata(tmp_path, digest):
    client, _ = build(tmp_path, digest)
    body = client.get("/api/decisions").json()
    assert body["status"] == "ok" and body["feed"] == "received" and body["truncated"] is False
    assert body["webhook_configured"] is True
    first, second, plain = body["items"]
    assert first == {
        "id": "decision-paper", "key": "paper", "title": "Approve the field guide paper sample", "link": None,
        "waiting_since": "2026-12-02", "days_waiting": 3, "agent": "Shipwright", "project": "Todo",
        "pr_number": 184, "pr_url": "https://github.example.invalid/acme/todo/pull/184",
        "before_image_url": "https://images.example.invalid/before.png",
        "after_image_url": "https://images.example.invalid/after.png", "images": [], "answer": None,
    }
    # The PR number comes from the URL; the unsafe image is dropped.
    assert second["pr_number"] == 72
    assert second["images"] == [{"url": "https://images.example.invalid/one.png", "label": None},
                                {"url": "https://images.example.invalid/two.png", "label": "Phone"}]
    assert plain["agent"] is None and plain["images"] == [] and plain["before_image_url"] is None


def test_unconfigured_briefing_returns_an_empty_feed(tmp_path):
    db = tmp_path / "todo.db"
    migrate.migrate(db)
    app = FastAPI()
    app.include_router(decisions.router(db, Briefing(""), "", ""))
    body = TestClient(app).get("/api/decisions").json()
    assert body == {"status": "unconfigured", "feed": None, "items": [], "truncated": False, "webhook_configured": False}


def test_configured_success_posts_the_event_with_bearer_token(tmp_path, digest):
    hook = Hook(202)
    client, _ = build(tmp_path, digest, hook)
    result = client.post("/api/decisions/decision-paper/action", json={"action": "move_forward"})
    assert result.status_code == 200
    assert result.json() == {"decision_id": "decision-paper", "action": "move_forward", "note": None,
                             "delivery": "delivered", "recorded_at": STAMP,
                             "message": "Sent. Shipwright has your answer."}
    [(url, event, headers)] = hook.calls
    assert url == HOOK
    assert event == {"event": "todo.decision_action", "action": "move_forward", "decision_id": "decision-paper",
                     "title": "Approve the field guide paper sample", "agent": "Shipwright",
                     "pr_url": "https://github.example.invalid/acme/todo/pull/184", "note": None, "timestamp": STAMP}
    assert headers["Authorization"] == "Bearer " + TOKEN
    assert headers["Content-Type"] == "application/json"
    assert TOKEN not in result.text


def test_no_token_sends_no_authorization_header(tmp_path, digest):
    hook = Hook()
    client, _ = build(tmp_path, digest, hook, token="")
    note = "  Tighten the spacing on the folded layout.  "
    result = client.post("/api/decisions/decision-venue/action", json={"action": "request_changes", "note": note})
    assert result.json()["delivery"] == "delivered" and result.json()["note"] == note.strip()
    [(_, event, headers)] = hook.calls
    assert "Authorization" not in headers and event["note"] == note.strip() and event["action"] == "request_changes"


def test_unconfigured_webhook_records_locally_and_persists(tmp_path, digest):
    hook = Hook()
    client, _ = build(tmp_path, digest, hook, url="", token=TOKEN)
    result = client.post("/api/decisions/decision-map/action", json={"action": "drop"})
    assert result.status_code == 200
    assert result.json()["delivery"] == "not_configured"
    assert result.json()["message"] == "Recorded locally; decision webhook not configured."
    assert hook.calls == []
    items = {item["id"]: item for item in client.get("/api/decisions").json()["items"]}
    assert items["decision-map"]["answer"] == {"action": "drop", "note": None, "delivery": "not_configured",
                                               "recorded_at": STAMP, "message": "Recorded locally; decision webhook not configured."}
    assert items["decision-paper"]["answer"] is None


@pytest.mark.parametrize("failure", [URLError("down " + HOOK), HTTPError(HOOK, 500, "boom", {}, None), TimeoutError(), 500])
def test_upstream_failure_is_reported_recorded_and_never_logs_secrets(tmp_path, digest, failure, caplog):
    caplog.set_level(logging.DEBUG)
    hook = Hook(failure)
    client, _ = build(tmp_path, digest, hook)
    result = client.post("/api/decisions/decision-paper/action", json={"action": "move_forward"})
    assert result.status_code == 502
    assert result.json()["delivery"] == "failed"
    assert "Try again" in result.json()["message"]
    assert TOKEN not in caplog.text and HOOK not in caplog.text and TOKEN not in result.text
    assert client.get("/api/decisions").json()["items"][0]["answer"]["delivery"] == "failed"
    # A retry that succeeds becomes the latest answer.
    hook.result = 200
    assert client.post("/api/decisions/decision-paper/action", json={"action": "move_forward"}).json()["delivery"] == "delivered"
    assert client.get("/api/decisions").json()["items"][0]["answer"]["delivery"] == "delivered"


def test_invalid_url_setting_fails_without_a_request(tmp_path, digest):
    hook = Hook()
    client, _ = build(tmp_path, digest, hook, url="file:///etc/passwd")
    assert client.post("/api/decisions/decision-paper/action", json={"action": "drop"}).json()["delivery"] == "failed"
    assert hook.calls == []


@pytest.mark.parametrize("body", [
    {"action": "merge"}, {"action": "MOVE_FORWARD"}, {}, {"action": "drop", "note": "x" * 501},
    {"action": "drop", "extra": True}, {"action": "drop", "note": 5}, {"action": ["drop"]},
])
def test_invalid_action_and_note_are_rejected(tmp_path, digest, body):
    hook = Hook()
    client, _ = build(tmp_path, digest, hook)
    assert client.post("/api/decisions/decision-paper/action", json=body).status_code == 422
    assert hook.calls == []


def test_note_at_the_limit_is_accepted(tmp_path, digest):
    client, _ = build(tmp_path, digest)
    result = client.post("/api/decisions/decision-paper/action", json={"action": "request_changes", "note": "y" * 500})
    assert result.status_code == 200 and len(result.json()["note"]) == 500


def test_unknown_or_malformed_decision_ids(tmp_path, digest):
    hook = Hook()
    client, _ = build(tmp_path, digest, hook)
    assert client.post("/api/decisions/not-in-feed/action", json={"action": "drop"}).status_code == 404
    assert client.post("/api/decisions/bad%20id/action", json={"action": "drop"}).status_code == 422
    assert hook.calls == []


def test_app_reads_webhook_settings_from_the_environment(monkeypatch, tmp_path):
    monkeypatch.setenv("TODO_V2_DB", str(tmp_path / "app.db"))
    monkeypatch.setenv("TODO_DECISION_WEBHOOK_URL", HOOK)
    monkeypatch.setenv("TODO_DECISION_WEBHOOK_TOKEN", TOKEN)
    cfg = config.load()
    assert (cfg.decision_webhook_url, cfg.decision_webhook_token) == (HOOK, TOKEN)
    assert TOKEN not in repr(cfg) and HOOK not in repr(cfg)
    with TestClient(create_app(cfg)) as client:
        body = client.get("/api/decisions").json()
        assert body["webhook_configured"] is True and body["items"] == []
        # Briefing is unconfigured, so there is nothing to answer.
        assert client.post("/api/decisions/decision-paper/action", json={"action": "drop"}).status_code == 404


def test_migration_constraints(tmp_path):
    db = tmp_path / "todo.db"
    migrate.migrate(db)
    with closing(connect(db)) as conn:
        for row in [("d", "merge", None, "t", "delivered"), ("d", "drop", "x" * 501, "t", "delivered"),
                    ("d", "drop", None, "t", "sent"), ("", "drop", None, "t", "failed")]:
            with pytest.raises(sqlite3.IntegrityError):
                conn.execute("INSERT INTO decision_actions (decision_id, action, note, title, delivery, created_at) "
                             "VALUES (?, ?, ?, ?, ?, 'now')", row)
