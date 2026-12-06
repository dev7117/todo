"""Task API contract and persistence across independent app lifespans."""
from dataclasses import replace
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from todo_v2 import config, migrate
from todo_v2.app import create_app


@pytest.fixture
def cfg(tmp_path: Path):
    return replace(config.load(), db_path=tmp_path / "tasks.db", frontend_dist=tmp_path / "dist")


@pytest.fixture
def client(cfg):
    with TestClient(create_app(cfg)) as client:
        yield client


def test_storage_only_column_stays_out_of_task_payloads_and_history(client, cfg):
    from contextlib import closing
    import json
    from todo_v2.db import connect

    response = client.post("/api/tasks", json={"title": "Fold the paper sails", "today": True})
    assert response.status_code == 201
    created = response.json()
    assert "legacy_id" not in created
    path = f'/api/tasks/{created["id"]}'
    with closing(connect(cfg.db_path)) as conn, conn:
        conn.execute("UPDATE tasks SET legacy_id = 73 WHERE id = ?", (created["id"],))

    project_id = client.post("/api/projects", json={"title": "Paper Fleet"}).json()["id"]
    response = client.patch(path, json={"project_id": project_id})
    assert response.status_code == 200
    edited = response.json()
    assert "legacy_id" not in edited
    assert client.get("/api/tasks").json() == [edited]
    assert client.get("/api/tasks/today").json() == [edited]
    assert client.get(f"/api/projects/{project_id}").json()["tasks"] == [edited]

    history = client.get(path + "/history").json()
    assert [entry["field"] for entry in history] == ["create", "today_on", "project_id"]
    assert all("legacy_id" not in entry for entry in history)
    assert json.loads(history[0]["new_value"]) == created


def test_round_trip(client):
    assert client.get("/api/tasks").json() == []
    response = client.post("/api/tasks", json={"title": "  Pick up oat milk  "})
    assert response.status_code == 201
    task = response.json()
    path = f'/api/tasks/{task["id"]}'
    assert task["title"] == "Pick up oat milk"
    assert task["notes"] == ""
    assert task["status"] == "todo"
    assert task["completed_at"] is None
    assert task["created_at"] == task["updated_at"]

    edited = client.patch(path, json={"title": "Pick up groceries", "notes": "Oat milk and apples"})
    assert edited.status_code == 200
    edited = edited.json()
    assert (edited["title"], edited["notes"]) == ("Pick up groceries", "Oat milk and apples")
    assert edited["created_at"] == task["created_at"]
    assert edited["updated_at"] >= task["updated_at"]
    assert client.patch(path, json={"title": "Shop on Friday"}).json()["notes"] == "Oat milk and apples"
    assert client.patch(path, json={"notes": ""}).json()["title"] == "Shop on Friday"
    assert client.patch(path, json={}).status_code == 200

    other = client.post("/api/tasks", json={"title": "Finish the tax packet"}).json()
    completed = client.post(path + "/complete")
    assert completed.status_code == 200
    completed = completed.json()
    assert completed["status"] == "done"
    assert completed["completed_at"] == completed["updated_at"]
    assert client.post(path + "/complete").json() == completed
    assert [row["id"] for row in client.get("/api/tasks").json()] == [other["id"], task["id"]]
    assert client.patch(path, json={"notes": "Receipt saved"}).json()["completed_at"] == completed["completed_at"]

    reopened = client.post(path + "/reopen")
    assert reopened.status_code == 200
    reopened = reopened.json()
    assert reopened["status"] == "todo"
    assert reopened["completed_at"] is None
    assert reopened["notes"] == "Receipt saved"
    assert client.post(path + "/reopen").json() == reopened


@pytest.mark.parametrize("title", ["", "   ", "\t\n", "\u2003", None])
def test_invalid_title_rejected_on_create_and_edit(client, title):
    assert client.post("/api/tasks", json={"title": title}).status_code == 422
    task = client.post("/api/tasks", json={"title": "Book a haircut"}).json()
    assert client.patch(f'/api/tasks/{task["id"]}', json={"title": title}).status_code == 422
    assert client.get("/api/tasks").json() == [task]


def test_missing_title_and_unsupported_fields(client):
    assert client.post("/api/tasks", json={"notes": "No title"}).status_code == 422
    assert client.post("/api/tasks", json={"title": "Task", "status": "done"}).status_code == 422
    task = client.post("/api/tasks", json={"title": "Book a haircut"}).json()
    assert client.patch(f'/api/tasks/{task["id"]}', json={"unknown": "value"}).status_code == 422


@pytest.mark.parametrize("method,suffix,body", [
    ("PATCH", "", {"title": "Missing"}), ("PATCH", "", {}),
    ("GET", "/history", None), ("POST", "/complete", None), ("POST", "/reopen", None),
])
def test_missing_task_is_404(client, method, suffix, body):
    assert client.request(method, "/api/tasks/999" + suffix, json=body).status_code == 404


def test_tasks_survive_restart(cfg):
    with TestClient(create_app(cfg)) as client:
        task = client.post("/api/tasks", json={"title": "Email the dentist", "notes": "Confirm Thursday"}).json()
        path = f'/api/tasks/{task["id"]}'
        assert client.patch(path, json={"title": "Confirm the appointment"}).status_code == 200
        assert client.post(path + "/complete").status_code == 200
        client.post("/api/tasks", json={"title": "Finish the tax packet"})
        child = client.post("/api/tasks", json={"title": "Find last year's receipts", "parent_id": task["id"]}).json()
        before = client.get("/api/tasks").json()
        history = client.get(path + "/history").json()
    with TestClient(create_app(cfg)) as client:
        assert client.get("/api/tasks").json() == before
        assert client.get(path + "/history").json() == history
        assert next(row for row in before if row["id"] == child["id"])["parent_id"] == task["id"]
        assert client.get("/health").json()["schema_version"] == migrate.discover()[-1].version
        assert client.post(path + "/reopen").json()["completed_at"] is None


def test_all_statuses_and_history(client):
    import json
    import re

    task = client.post("/api/tasks", json={"title": "Plan Sunday meals"}).json()
    path = f'/api/tasks/{task["id"]}'
    history = client.get(path + "/history").json()
    assert len(history) == 1
    assert history[0]["field"] == "create"
    assert history[0]["old_value"] is None
    assert json.loads(history[0]["new_value"]) == task
    assert history[0]["timestamp"] == task["created_at"]
    edited = client.patch(path, json={"title": "Plan next week's meals", "notes": "Check the pantry first"}).json()
    history = client.get(path + "/history").json()
    assert [(h["field"], h["old_value"], h["new_value"]) for h in history[1:]] == [
        ("title", task["title"], edited["title"]), ("notes", "", edited["notes"]),
    ]
    assert all(h["timestamp"] == edited["updated_at"] for h in history[1:])
    old_status = "todo"
    for status in ("planning", "todo", "in_progress", "waiting", "done", "cancelled"):
        response = client.patch(path, json={"status": status})
        assert response.status_code == 200
        changed = response.json()
        assert changed["status"] == status
        assert changed["completed_at"] == (changed["updated_at"] if status == "done" else None)
        history = client.get(path + "/history").json()
        last = history[-1]
        assert (last["field"], last["old_value"], last["new_value"]) == ("status", old_status, status)
        assert last["timestamp"] == changed["updated_at"]
        assert client.patch(path, json={"status": status}).json() == changed
        assert client.patch(path, json={"title": changed["title"], "notes": changed["notes"]}).json() == changed
        assert client.patch(path, json={}).json() == changed
        assert client.get(path + "/history").json() == history
        old_status = status
    assert [h["id"] for h in history] == sorted(h["id"] for h in history)
    assert all(re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z", h["timestamp"]) for h in history)
    assert client.post(path + "/reopen").json()["status"] == "todo"
    assert client.post(path + "/complete").json()["status"] == "done"
    history = client.get(path + "/history").json()
    assert client.post(path + "/complete").status_code == 200
    assert client.get(path + "/history").json() == history
    assert [h["new_value"] for h in history[-2:]] == ["todo", "done"]


@pytest.mark.parametrize("body", [
    {"status": "open"}, {"status": "inbox"}, {"status": "unknown"}, {"status": ""}, {"status": None},
    {"notes": None}, {"parent_id": 1.5}, {"parent_id": True}, {"parent_id": 0},
])
def test_invalid_patch_is_atomic(client, body):
    task = client.post("/api/tasks", json={"title": "Book a haircut"}).json()
    path = f'/api/tasks/{task["id"]}'
    history = client.get(path + "/history").json()
    assert client.patch(path, json=body).status_code == 422
    assert client.get("/api/tasks").json() == [task]
    assert client.get(path + "/history").json() == history


def test_parenting_and_cycles(client):
    parent = client.post("/api/tasks", json={"title": "Finish the tax packet"}).json()
    child = client.post("/api/tasks", json={"title": "Collect receipts", "parent_id": parent["id"]}).json()
    grandchild = client.post("/api/tasks", json={"title": "Find the donation receipt", "parent_id": child["id"]}).json()
    assert child["parent_id"] == parent["id"]
    assert grandchild["parent_id"] == child["id"]
    path = f'/api/tasks/{parent["id"]}'
    before = client.get("/api/tasks").json()
    history = client.get(path + "/history").json()
    for invalid in (parent["id"], child["id"], grandchild["id"]):
        assert client.patch(path, json={"parent_id": invalid, "title": "Must not persist"}).status_code == 422
    assert client.patch(path, json={"parent_id": 999}).status_code == 404
    assert client.post("/api/tasks", json={"title": "Orphan", "parent_id": 999}).status_code == 404
    assert client.get("/api/tasks").json() == before
    assert client.get(path + "/history").json() == history
    path = f'/api/tasks/{grandchild["id"]}'
    assert client.patch(path, json={"parent_id": parent["id"]}).json()["parent_id"] == parent["id"]
    assert client.patch(path, json={"parent_id": None}).json()["parent_id"] is None
    changes = client.get(path + "/history").json()[1:]
    assert [(h["field"], h["old_value"], h["new_value"]) for h in changes] == [
        ("parent_id", str(child["id"]), str(parent["id"])), ("parent_id", str(parent["id"]), None),
    ]


def test_active_first_and_stable_within_groups(client):
    ids = []
    statuses = ["done", "waiting", "cancelled", "planning", "in_progress", "todo"]
    for status in statuses:
        task = client.post("/api/tasks", json={"title": f"Plan a {status} errand"}).json()
        ids.append(task["id"])
        client.patch(f'/api/tasks/{task["id"]}', json={"status": status})
    assert [task["id"] for task in client.get("/api/tasks").json()] == [ids[i] for i in (1, 3, 4, 5, 0, 2)]
    assert client.get("/api/items").status_code == 404


def test_concurrent_parent_edits_cannot_create_a_cycle(client):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    first = client.post("/api/tasks", json={"title": "Plan the garden"}).json()
    second = client.post("/api/tasks", json={"title": "Order seeds"}).json()
    ready = Barrier(2)

    def parent(task, other):
        ready.wait(timeout=5)
        return client.patch(f'/api/tasks/{task["id"]}', json={"parent_id": other["id"]})

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(parent, first, second), pool.submit(parent, second, first)]
        assert sorted(f.result().status_code for f in futures) == [200, 422]
    rows = client.get("/api/tasks").json()
    assert sum(row["parent_id"] is not None for row in rows) == 1
    histories = [client.get(f'/api/tasks/{row["id"]}/history').json() for row in rows]
    assert sum(h["field"] == "parent_id" for history in histories for h in history) == 1


def test_failed_write_rolls_back_history(client, cfg):
    from contextlib import closing
    import sqlite3
    from todo_v2.db import connect

    task = client.post("/api/tasks", json={"title": "Plan the garden"}).json()
    path = f'/api/tasks/{task["id"]}'
    history = client.get(path + "/history").json()
    with closing(connect(cfg.db_path)) as conn:
        conn.executescript("CREATE TRIGGER reject_task_update BEFORE UPDATE ON tasks "
                           "BEGIN SELECT RAISE(ABORT, 'Write failed'); END;")
    with pytest.raises(sqlite3.IntegrityError, match="Write failed"):
        client.patch(path, json={"title": "Order seeds", "status": "waiting"})
    assert client.get("/api/tasks").json() == [task]
    assert client.get(path + "/history").json() == history


def test_project_move_and_clear_recount_and_audit_the_whole_subtree(client):
    source, destination = [
        client.post("/api/projects", json={"title": title}).json()["id"]
        for title in ("Workshop planning", "Workshop delivery")
    ]

    def add(title, parent=None):
        response = client.post("/api/tasks", json={"title": title, "parent_id": parent})
        assert response.status_code == 201
        return response.json()["id"]

    def assign(task_id, project_id):
        response = client.patch(f"/api/tasks/{task_id}", json={"project_id": project_id})
        assert response.status_code == 200
        return response.json()["updated_at"]

    def progress_counts():
        projects = {p["id"]: p["progress"] for p in client.get("/api/projects").json()}
        return [(projects[p]["done"], projects[p]["total"]) for p in (source, destination)]

    def history(task_id):
        return client.get(f"/api/tasks/{task_id}/history").json()

    parent = add("Prepare the materials")
    assign(parent, source)
    child = add("Assemble the kits", parent)
    grandchild = add("Print the handouts", child)
    sibling = add("Pack the markers", parent)
    client.post(f"/api/tasks/{grandchild}/complete").raise_for_status()
    assign(add("Confirm the venue"), source)
    delivered = add("Book the instructor")
    assign(delivered, destination)
    client.post(f"/api/tasks/{delivered}/complete").raise_for_status()
    assert progress_counts() == [(1, 3), (1, 1)]

    subtree = [parent, child, grandchild, sibling]
    for old, new, counts in [
        (source, destination, [(0, 1), (2, 3)]),
        (destination, None, [(0, 1), (1, 1)]),
    ]:
        before = {task_id: history(task_id) for task_id in subtree}
        stamp = assign(parent, new)
        tasks = {t["id"]: t for t in client.get("/api/tasks").json()}
        for task_id in subtree:
            assert tasks[task_id]["project_id"] == new
            assert tasks[task_id]["updated_at"] == stamp
            after = history(task_id)
            assert after[:-1] == before[task_id]
            entry = after[-1]
            assert (entry["field"], entry["old_value"], entry["new_value"], entry["timestamp"]) == (
                "project_id", str(old), None if new is None else str(new), stamp,
            )
        assert progress_counts() == counts


def test_project_move_traverses_an_already_assigned_child(client):
    destination = client.post("/api/projects", json={"title": "Spring planting"}).json()["id"]
    parent = client.post("/api/tasks", json={"title": "Prepare the garden"}).json()["id"]
    child = client.post("/api/tasks", json={"title": "Sow the seeds", "parent_id": parent}).json()["id"]
    child_path = f"/api/tasks/{child}"
    assigned = client.patch(child_path, json={"project_id": destination}).json()
    grandchild = client.post("/api/tasks", json={"title": "Label the trays", "parent_id": child}).json()["id"]
    client.patch(f"/api/tasks/{grandchild}", json={"project_id": None}).raise_for_status()
    before = client.get(child_path + "/history").json()
    client.patch(f"/api/tasks/{parent}", json={"project_id": destination}).raise_for_status()
    rows = {t["id"]: t for t in client.get("/api/tasks").json()}
    assert rows[grandchild]["project_id"] == destination
    assert rows[child] == assigned
    assert client.get(child_path + "/history").json() == before


@pytest.mark.parametrize("clear", [None, ""])
def test_attribution_history(client, clear):
    task = client.post("/api/tasks", json={"title": "Fold the cobalt sails"}).json()
    path = f'/api/tasks/{task["id"]}'
    assert (task["agent"], task["model"]) == (None, None)
    pair = {"agent": "cobalt-kite-7", "model": "a" * 32}
    saved = client.patch(path, json=pair).json()
    assert (saved["agent"], saved["model"]) == tuple(pair.values())
    assert client.patch(path, json=pair).json() == saved
    assert client.patch(path, json={"agent": clear}).json()["model"] == pair["model"]
    cleared = client.patch(path, json={"model": clear}).json()
    assert (cleared["agent"], cleared["model"]) == (None, None)
    history = client.get(path + "/history").json()
    assert [(h["field"], h["old_value"], h["new_value"]) for h in history[1:]] == [
        ("agent", None, pair["agent"]), ("model", None, pair["model"]),
        ("agent", pair["agent"], None), ("model", pair["model"], None),
    ]
    assert client.patch(path, json={"model": "null"}).json()["model"] == "null"


@pytest.mark.parametrize("field", ["agent", "model"])
@pytest.mark.parametrize("invalid", ["Cobalt", "cloud sail", "a" * 33, "kite\n"])
def test_invalid_attribution_is_atomic(client, field, invalid):
    task = client.post("/api/tasks", json={"title": "Trace the kite"}).json()
    path = f'/api/tasks/{task["id"]}'
    response = client.patch(path, json={"agent": "j", "model": "7", field: invalid})
    assert response.status_code == 422
    assert response.json()["detail"][0]["loc"] == ["body", field]
    assert client.get("/api/tasks").json() == [task]
    assert len(client.get(path + "/history").json()) == 1
