"""Exercise the mounted connector through ASGI, including its write boundary."""
import json
import secrets
from contextlib import closing
from dataclasses import replace
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from todo_v2 import config
from todo_v2.agent_work import AgentWork
from todo_v2.app import create_app
from todo_v2.db import connect

PERSONAL_READS = {"get_overview", "list_projects", "list_tasks", "get_task", "search_tasks",
         "list_ideas", "get_idea", "list_agent_work"}
PERSONAL_WRITES = {"capture_idea", "create_task", "update_task"}
READS = PERSONAL_READS | {"list_meetings"}
WRITES = PERSONAL_WRITES | {"create_meeting", "update_meeting", "delete_meeting"}
ACCEPT = {"Accept": "application/json, text/event-stream"}


def settings(tmp_path):
    return replace(config.load(), db_path=tmp_path / "tasks.db", frontend_dist=tmp_path / "dist")


@pytest.fixture
def clock():
    return [datetime(2026, 11, 28, 4, 59, tzinfo=timezone.utc)]


@pytest.fixture
def client(tmp_path, monkeypatch, clock):
    monkeypatch.setenv("API_TOKEN", secrets.token_urlsafe())
    cfg = replace(settings(tmp_path), timezone="America/Detroit")
    assert cfg.api_token and cfg.api_token not in repr(cfg)
    with TestClient(create_app(cfg, clock=lambda: clock[0])) as web:
        web.headers.update({**ACCEPT, "Authorization": f"Bearer {cfg.api_token}"})
        yield web


def rpc(client, method, **params):
    return client.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params})


def call(client, tool, **arguments):
    response = rpc(client, "tools/call", name=tool, arguments=arguments)
    assert response.status_code == 200
    result = response.json()["result"]
    assert not result["isError"]
    payload = result["structuredContent"]
    return payload["result"] if set(payload) == {"result"} else payload


def tool_error(client, tool, **arguments):
    response = rpc(client, "tools/call", name=tool, arguments=arguments)
    assert response.status_code == 200
    result = response.json()["result"]
    assert result["isError"] and result.get("structuredContent") is None
    return result["content"][0]["text"]


def test_requires_bearer(client):
    del client.headers["Authorization"]
    assert rpc(client, "tools/list").status_code == 401
    assert client.get("/mcp").status_code == 401
    assert client.delete("/mcp").status_code == 401
    client.headers["Authorization"] = f"Bearer {secrets.token_urlsafe()}"
    assert rpc(client, "tools/list").status_code == 401
    assert client.get("/api/tasks").status_code == 200


@pytest.mark.parametrize("blank", [None, " \t "], ids=["unset", "whitespace"])
def test_unconfigured_is_off(tmp_path, monkeypatch, blank):
    if blank is None:
        monkeypatch.delenv("API_TOKEN", raising=False)
    else:
        monkeypatch.setenv("API_TOKEN", blank)
    cfg = settings(tmp_path)
    cfg.frontend_dist.mkdir()
    (cfg.frontend_dist / "index.html").write_text("<title>Todo</title>")
    with TestClient(create_app(cfg), headers=ACCEPT) as web:
        assert "mcp_transport" not in web.app_state
        assert rpc(web, "tools/list").status_code == 401
        web.headers["Authorization"] = "Bearer "
        assert rpc(web, "tools/list").status_code == 401
        assert web.get("/mcp").status_code == 401
        assert web.get("/mcp/agent").status_code == 404
        assert web.get("/api/tasks").json() == []


def test_tool_surface(client):
    tools = rpc(client, "tools/list").json()["result"]["tools"]
    assert {t["name"] for t in tools} == READS | WRITES
    assert {t["name"] for t in tools if not t["annotations"]["readOnlyHint"]} == WRITES
    assert all(t["inputSchema"]["additionalProperties"] is False for t in tools)
    assert next(t for t in tools if t["name"] == "get_overview")["description"] == (
        "Start here for projects, today's open tasks, Todo tasks not already on Today, and open ideas."
    )
    inputs = {t["name"]: set(t["inputSchema"]["properties"]) for t in tools}
    assert all({"area", "customer"} <= inputs[name] for name in PERSONAL_READS | PERSONAL_WRITES)
    assert next(t["description"] for t in tools if t["name"] == "create_task") == (
        "Capture a task in Todo. Optional agent and model record which bot and AI model are on it."
    )
    assert inputs["create_task"] == {"title", "notes", "area", "customer", "agent", "model"}
    assert inputs["update_task"] == {"task_id", "agent", "model", "area", "customer"}
    assert inputs["capture_idea"] == {"title", "summary", "blocks", "project", "area", "customer", "source"}
    assert inputs["list_tasks"] == {"status", "today", "project", "include_closed", "limit", "area", "customer", "assignee"}
    assert inputs["search_tasks"] == {"query", "include_closed", "area", "customer", "limit"}
    assert inputs["list_ideas"] == {"status", "query", "project", "area", "customer", "limit"}
    assert inputs["list_projects"] == {"include_archived", "area", "customer"}


def test_undeclared_arguments_fail_before_tools_run(client):
    required = {"update_task": {"task_id": 1}, "get_task": {"task_id": 1}, "search_tasks": {"query": "vellum"}, "get_idea": {"idea_id": 1},
                "create_task": {"title": "Paper pendulum"}, "capture_idea": {"title": "Folded sundial"}}
    for name in READS | WRITES:
        assert "projct" in tool_error(client, name, **required.get(name, {}), projct="Vellum")
    error = tool_error(client, "create_task", title="Paper pendulum", status="todo", today=True, project="Vellum")
    assert all(field in error for field in ("status", "today", "project"))
    assert "project_id" in tool_error(client, "list_ideas", project_id=1)
    assert "titel" in tool_error(client, "capture_idea", title="Folded sundial", blocks=[{"titel": "Sketch"}])
    assert client.get("/api/tasks").json() == client.get("/api/ideas").json() == []


def test_work_items_are_rejected_before_capture(client):
    for name in PERSONAL_WRITES:
        args = {"task_id": 1} if name == "update_task" else {"title": "Paper astrolabe"}
        for fields in ({"area": "work"}, {"area": "personal", "customer": "Paper fleet"}):
            assert "Work items aren't stored in this app." in tool_error(client, name, **args, **fields)
    assert client.get("/api/tasks").json() == client.get("/api/ideas").json() == []

    task = call(client, "create_task", title="Paper astrolabe", area="personal", customer="")
    idea = call(client, "capture_idea", title="Ribbon sextant", area="personal", customer="", source="sketchbook")
    assert task["status"] == "todo" and idea["status"] == "seed"
    required = {"get_task": {"task_id": task["id"]}, "get_idea": {"idea_id": idea["id"]},
                "search_tasks": {"query": "paper"}}
    for name in PERSONAL_READS:
        args = required.get(name, {})
        assert "Work items aren't stored in this app." in tool_error(client, name, area="work", **args)
        assert "Work items aren't stored in this app." in tool_error(client, name, customer="Paper fleet", **args)
        assert call(client, name, area="personal", customer="", **args) == call(client, name, **args)


@pytest.mark.parametrize("area", ["home", "", None])
def test_invalid_area_returns_no_tasks_and_creates_nothing(client, area):
    task = call(client, "create_task", title="Fold the paper compass")
    assert "Invalid area" in tool_error(client, "list_tasks", area=area)
    assert "Invalid area" in tool_error(client, "create_task", title="Cut the wax dial", area=area)
    assert call(client, "list_tasks", customer="", area="personal") == [task]


def test_writes_and_reads(client, monkeypatch):
    project = client.post("/api/projects", json={"title": "Paper observatory"}).json()
    project.pop("legacy_id")
    today = client.post("/api/tasks", json={"title": "Fold the dome", "today": True}).json()
    assert today["status"] == "todo"
    idea = call(client, "capture_idea", title="Prism lantern", summary="Try vellum panels")
    assert idea["status"] == "seed" and idea["summary"] == "Try vellum panels"
    assert idea["blocks"] == []
    assert call(client, "get_idea", idea_id=idea["id"]) == idea
    idea_row = {key: value for key, value in idea.items() if key != "blocks"}
    assert call(client, "list_ideas") == [idea_row]
    assert client.get("/api/ideas").json() == [{**idea_row, "legacy_id": None}]

    task = call(client, "create_task", title="Prism lantern frame", notes="Cut a paper ring")
    assert task["status"] == "todo" and task["project_id"] is None and task["parent_id"] is None
    assert task["today_on"] is None and not task["is_today"] and task["completed_at"] is None
    history = client.get(f"/api/tasks/{task['id']}/history").json()
    assert [h["field"] for h in history] == ["create"]
    assert json.loads(history[0]["new_value"]) == task
    assert call(client, "get_task", task_id=task["id"]) == task
    listed = client.get("/api/tasks").json()
    assert call(client, "list_tasks") == call(client, "list_tasks", area="personal") == listed
    hits = client.get("/api/search", params={"q": "prism lantern"}).json()["hits"]
    assert {hit["kind"] for hit in hits} == {"task", "idea"}
    assert call(client, "search_tasks", query="prism lantern") == [hit for hit in hits if hit["kind"] == "task"]
    assert call(client, "list_projects") == [project]
    assert call(client, "get_overview") == {
        "projects": [project], "today": [today], "todo": [task], "open_ideas": [idea_row],
        "counts": {"projects": 1, "today": 1, "todo": 1, "open_ideas": 1},
    }

    def forbidden_poll(self):
        pytest.fail("Reading the snapshot must not poll")

    monkeypatch.setattr(AgentWork, "refresh", forbidden_poll)
    assert call(client, "list_agent_work") == client.get("/api/agent-work").json()


def test_today_carryover_and_complement(client, clock):
    marked = client.post("/api/tasks", json={"title": "Print trail maps", "today": True}).json()
    unmarked = client.post("/api/tasks", json={"title": "Book a campsite"}).json()
    clock[0] += timedelta(days=7)
    future = client.post("/api/tasks", json={"title": "Pack lunch", "today": True}).json()
    clock[0] -= timedelta(days=7)

    for advance in (timedelta(minutes=1), timedelta(days=4)):
        clock[0] += advance
        assert call(client, "get_task", task_id=marked["id"]) == marked
        assert call(client, "list_tasks", today=True) == [marked]
        others = [unmarked, {**future, "is_today": False}]
        assert call(client, "list_tasks", today=False) == others
        overview = call(client, "get_overview")
        assert overview["today"] == [marked] and overview["todo"] == others


def test_task_and_project_filters(client):
    project = client.post("/api/projects", json={"title": "Ribbon planet"}).json()
    archive = client.post("/api/projects", json={"title": "Origami moon", "status": "archived"}).json()
    project.pop("legacy_id")
    archive.pop("legacy_id")
    assert call(client, "list_projects") == [project]
    assert call(client, "list_projects", include_archived=True) == [project, archive]
    overview = call(client, "get_overview")
    assert overview["projects"] == [project] and overview["counts"]["projects"] == 1

    def task(label, status, today=False, project_id=None):
        row = client.post("/api/tasks", json={"title": f"Ribbon {label}", "today": today}).json()
        return client.patch(f"/api/tasks/{row['id']}", json={"status": status, "project_id": project_id}).json()

    done = task("rudder", "done", True, project["id"])
    cancelled = task("compass", "cancelled")
    active = task("vane", "in_progress", True, project["id"])
    waiting = task("pennant", "waiting")
    assert call(client, "list_tasks", customer="", area="personal") == [active, waiting]
    assert call(client, "list_tasks", include_closed=True) == client.get("/api/tasks").json()
    assert call(client, "list_tasks", status=["done"], today=True, project="ribbon_planet", limit=1) == [done]
    assert call(client, "list_tasks", project=str(project["id"]), today=True) == [active]
    assert call(client, "list_tasks", status=["cancelled", "waiting"], include_closed=True, today=False) == [waiting, cancelled]
    assert call(client, "list_tasks", limit=1) == [active]
    assert call(client, "list_tasks", status=[]) == []
    assert call(client, "list_tasks", project=archive["title"]) == []
    assert "project" in tool_error(client, "list_tasks", project="Wax dial")
    assert "assignee" in tool_error(client, "list_tasks", assignee="me")

    search = {"query": "ribbon", "area": "personal"}
    assert {hit["id"] for hit in call(client, "search_tasks", **search)} == {active["id"], waiting["id"]}
    assert len(call(client, "search_tasks", **search, limit=1)) == 1
    assert {hit["id"] for hit in call(client, "search_tasks", **search, include_closed=True)} == {
        active["id"], waiting["id"], done["id"], cancelled["id"],
    }


def test_tools_expose_only_public_columns(client, tmp_path):
    db_path = settings(tmp_path).db_path
    with closing(connect(db_path)) as conn, conn:
        if "legacy_id" not in {row["name"] for row in conn.execute("PRAGMA table_info(tasks)")}:
            conn.execute("ALTER TABLE tasks ADD COLUMN legacy_id INTEGER")
    task = call(client, "create_task", title="Pleated thimble")
    project = client.post("/api/projects", json={"title": "Balsa gliders"}).json()
    idea = call(client, "capture_idea", title="Paper keel", project=str(project["id"]))
    assert "legacy_id" not in task
    assert "legacy_id" not in idea
    with closing(connect(db_path)) as conn, conn:
        conn.execute("UPDATE tasks SET legacy_id = ? WHERE id = ?", (73, task["id"]))
        conn.execute("UPDATE projects SET legacy_id = ? WHERE id = ?", (74, project["id"]))
        conn.execute("UPDATE ideas SET legacy_id = ? WHERE id = ?", (75, idea["id"]))
    today = client.patch(f"/api/tasks/{task['id']}", json={"today": True}).json()
    assert "legacy_id" not in today
    assert call(client, "get_task", task_id=task["id"]) == today
    assert call(client, "list_tasks") == [today]
    overview = call(client, "get_overview")
    assert overview["today"] == [today]
    assert overview["todo"] == []
    assert call(client, "get_idea", idea_id=idea["id"]) == idea
    idea.pop("blocks")
    project.pop("legacy_id")
    assert call(client, "list_ideas") == overview["open_ideas"] == [idea]
    assert call(client, "list_projects") == overview["projects"] == [project]
    assert client.get("/api/ideas").json() == [{**idea, "legacy_id": 75}]
    assert client.get("/api/projects").json() == [{**project, "legacy_id": 74}]
    hit, = call(client, "search_tasks", query="pleated")
    assert hit["id"] == task["id"] and "legacy_id" not in hit


def test_idea_capture_and_filters(client):
    project = client.post("/api/projects", json={"title": "Wax boats"}).json()
    idea = call(client, "capture_idea", title="Ribbon mast", summary="A folding sail", project=str(project["id"]),
                blocks=[{"title": "Rigging", "body": "Tie a loop"}, {"body": "Thread the clasp"}, {"title": "Sketch"}],
                customer="", area="personal", source="sketchbook")
    assert idea["project_id"] == project["id"] and idea["status"] == "seed"
    expected = [(0, "note", "## Rigging\nTie a loop"), (1, "note", "Thread the clasp"), (2, "note", "## Sketch")]
    assert [(b["position"], b["kind"], b["body"]) for b in idea["blocks"]] == expected
    assert call(client, "get_idea", idea_id=idea["id"]) == idea
    assert [b["body"] for b in client.get(f"/api/ideas/{idea['id']}/blocks").json()] == [b[2] for b in expected]

    by_status = {}
    for status in ("exploring", "parked", "promoted", "dropped"):
        row = client.post("/api/ideas", json={"title": f"Paper keel {status}", "status": status}).json()
        by_status[status] = row["id"]

    def ids(**filters):
        return [i["id"] for i in call(client, "list_ideas", **filters)]

    assert ids() == [idea["id"], by_status["exploring"], by_status["parked"]]
    assert ids(status=None) == [idea["id"], *by_status.values()]
    for status, idea_id in by_status.items():
        assert ids(status=status) == [idea_id]
    assert ids(project="wax boats", query="CLASP sail rigging mas", area="personal", customer="") == [idea["id"]]
    assert ids(project=str(project["id"]), query="clasp sail keel") == []
    assert ids(query="keel", project="Wax boats") == []
    assert len(ids(status=None, query="keel", limit=1)) == 1
    assert "project" in tool_error(client, "list_ideas", project="Tin wake")
    assert "project" in tool_error(client, "capture_idea", title="Folded wake", project="Tin wake")
    assert len(ids(status=None)) == 5
    assert "title" in tool_error(client, "create_task", title="  ")
    assert call(client, "list_tasks", include_closed=True) == []


@pytest.mark.parametrize(("name", "arguments", "default", "maximum"), [
    ("list_tasks", {}, 100, 500), ("list_ideas", {}, 50, 500), ("search_tasks", {"query": "vellum"}, 10, 50),
])
def test_limit_contract(client, name, arguments, default, maximum):
    tools = rpc(client, "tools/list").json()["result"]["tools"]
    limit = next(t for t in tools if t["name"] == name)["inputSchema"]["properties"]["limit"]
    assert (limit["minimum"], limit["default"], limit["maximum"]) == (1, default, maximum)
    for invalid in (0, maximum + 1):
        assert "limit" in tool_error(client, name, limit=invalid, **arguments)


def test_task_attribution(client):
    task = call(client, "create_task", title="Fold the cloud sail", agent="paper-finch-1", model="a" * 32)
    args = {"task_id": task["id"]}
    assert (task["agent"], task["model"]) == ("paper-finch-1", "a" * 32)
    assert call(client, "update_task", **args) == task
    updated = call(client, "update_task", **args, agent="paper-quill", model="7" * 32)
    assert (updated["agent"], updated["model"]) == ("paper-quill", "7" * 32)
    for field in ("agent", "model"):
        for slug in ("Quill", "paper finch", "q" * 33):
            assert field in tool_error(client, "update_task", **args, **{field: slug})
            assert field in tool_error(client, "create_task", title="Cloud spool", **{field: slug})
    assert "status" in tool_error(client, "update_task", **args, agent=None, status="done")
    for scope in ({"area": "work"}, {"customer": "Cloud loom"}):
        assert "Work items" in tool_error(client, "update_task", **args, agent=None, **scope)
    for invalid_id in ("1", True, 0):
        assert "task_id" in tool_error(client, "update_task", task_id=invalid_id, agent=None)
    assert call(client, "get_task", **args) == updated
    for clear in (None, ""):
        fresh = call(client, "create_task", title="Paper loom", agent=clear, model=clear)
        assert (fresh["agent"], fresh["model"]) == (None, None)
        assigned = call(client, "update_task", **args, agent="paper-quill", model="null")
        assert (assigned["agent"], assigned["model"]) == ("paper-quill", "null")
        cleared = call(client, "update_task", **args, agent=clear)
        assert (cleared["agent"], cleared["model"]) == (None, "null")
        assert call(client, "update_task", **args, model=clear)["model"] is None
    del client.headers["Authorization"]
    assert rpc(client, "tools/call", name="update_task", arguments={**args, "agent": "atlas"}).status_code == 401


def test_meeting_tool_schemas_and_auth(client):
    tools = {t["name"]: t["inputSchema"] for t in rpc(client, "tools/list").json()["result"]["tools"]}
    required = {"create_meeting": {"title", "start_at", "end_at"}, "list_meetings": {"start", "end"},
                "update_meeting": {"meeting_id"}, "delete_meeting": {"meeting_id"}}
    for name, fields in required.items():
        assert tools[name]["additionalProperties"] is False
        assert set(tools[name]["required"]) == fields
        assert tool_error(client, name)
    del client.headers["Authorization"]
    for name in required:
        assert rpc(client, "tools/call", name=name, arguments={}).status_code == 401


def test_meeting_tools_round_trip(client):
    body = {"title": "Design review", "start_at": "2040-01-10", "end_at": "2040-01-11", "all_day": True,
            "external_id": "null", "notes": "[]"}
    first = call(client, "create_meeting", **body)
    assert first["created"] is True
    row = first["meeting"]
    assert (row["notes"], row["external_id"]) == ("[]", "null")
    changed = call(client, "create_meeting", **{**body, "title": "Sprint planning"})
    assert changed["created"] is False and changed["meeting"]["id"] == row["id"]
    bounds = {"start": "2040-01-10T12:00Z", "end": "2040-01-10T15:00Z"}
    listed, = call(client, "list_meetings", **bounds)
    assert listed == changed["meeting"]
    assert (listed["start_at"], listed["end_at"]) == (body["start_at"], body["end_at"])
    key = {"meeting_id": row["id"]}
    updated = call(client, "update_meeting", **key, location="Studio", notes=None)
    assert updated["location"] == "Studio" and updated["notes"] is None and updated["external_id"] == "null"
    assert client.get("/api/meetings", params=bounds).json() == [updated]
    replay = call(client, "create_meeting", **{k: v for k, v in listed.items() if k != "hidden"})
    assert replay["created"] is False
    assert replay["meeting"] == {**listed, "updated_at": replay["meeting"]["updated_at"]}
    assert call(client, "list_meetings", **bounds) == [replay["meeting"]]
    assert "End must be after start" in tool_error(client, "update_meeting", **key, end_at=body["start_at"])
    for bad_id in ("1", True, 0):
        assert "meeting_id" in tool_error(client, "delete_meeting", meeting_id=bad_id)
    assert call(client, "delete_meeting", **key) == {"id": row["id"]}
    assert "Meeting not found" in tool_error(client, "update_meeting", **key, title="Design review")
    assert "Meeting not found" in tool_error(client, "delete_meeting", **key)
    assert call(client, "list_meetings", **bounds) == []
    body.pop("external_id")
    copies = [call(client, "create_meeting", **body) for _ in range(2)]
    assert all(copy["created"] for copy in copies)
    assert copies[0]["meeting"]["id"] != copies[1]["meeting"]["id"]


def test_meeting_hidden_is_read_only_and_survives_sync(client):
    body = {"title": "Design review", "start_at": "2040-01-10T15:00Z", "end_at": "2040-01-10T16:00Z",
            "external_id": "paper-review"}
    row = call(client, "create_meeting", **body)["meeting"]
    assert row["hidden"] is False
    hidden = client.patch(f"/api/meetings/{row['id']}", json={"hidden": True}).json()
    bounds = {"start": body["start_at"], "end": body["end_at"]}
    assert call(client, "list_meetings", **bounds) == [hidden]
    upsert = call(client, "create_meeting", **{**body, "title": "Sprint planning"})
    assert upsert["created"] is False and upsert["meeting"]["hidden"] is True
    updated = call(client, "update_meeting", meeting_id=row["id"], notes="Paper samples")
    assert updated["hidden"] is True
    for value in (True, False):
        assert "Unknown arguments" in tool_error(client, "create_meeting", **body, hidden=value)
        assert "Unknown arguments" in tool_error(client, "update_meeting", meeting_id=row["id"], hidden=value)
    assert call(client, "list_meetings", **bounds) == [updated]
    assert client.get("/api/meetings", params=bounds).json() == [updated]
    tools = {t["name"]: t["inputSchema"] for t in rpc(client, "tools/list").json()["result"]["tools"]}
    for name in ("create_meeting", "update_meeting"):
        assert "hidden" not in tools[name]["properties"]
    assert not any("hide" in name for name in tools)
