"""Exercise the mounted connector through ASGI, including its write boundary."""
import json
import secrets
from contextlib import closing
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

from todo_v2 import config
from todo_v2.agent_work import AgentWork
from todo_v2.app import create_app
from todo_v2.db import connect

READS = {"get_overview", "list_projects", "list_tasks", "get_task", "search_tasks",
         "list_ideas", "get_idea", "list_agent_work"}
WRITES = {"capture_idea", "create_task"}
ACCEPT = {"Accept": "application/json, text/event-stream"}


def settings(tmp_path):
    return replace(config.load(), db_path=tmp_path / "tasks.db", frontend_dist=tmp_path / "dist")


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("API_TOKEN", secrets.token_urlsafe())
    cfg = settings(tmp_path)
    assert cfg.api_token and cfg.api_token not in repr(cfg)
    with TestClient(create_app(cfg)) as web:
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
    inputs = {t["name"]: set(t["inputSchema"]["properties"]) for t in tools}
    assert inputs["create_task"] == {"title", "notes"}
    assert inputs["capture_idea"] == {"title", "summary", "blocks", "project", "area", "customer", "source"}
    assert inputs["list_tasks"] == {"status", "today", "project", "include_closed", "limit", "area", "customer", "assignee"}
    assert inputs["search_tasks"] == {"query", "include_closed", "area", "limit"}
    assert inputs["list_ideas"] == {"status", "query", "project", "area", "customer", "limit"}
    assert inputs["list_projects"] == {"include_archived"}


def test_writes_and_reads(client, monkeypatch):
    project = client.post("/api/projects", json={"title": "Paper observatory"}).json()
    today = client.post("/api/tasks", json={"title": "Fold the dome", "today": True}).json()
    assert today["status"] == "todo"
    idea = call(client, "capture_idea", title="Prism lantern", summary="Try vellum panels")
    assert idea["status"] == "seed" and idea["summary"] == "Try vellum panels"
    assert idea["blocks"] == []
    assert call(client, "get_idea", idea_id=idea["id"]) == idea
    idea_row = {key: value for key, value in idea.items() if key != "blocks"}
    assert call(client, "list_ideas") == client.get("/api/ideas").json() == [idea_row]

    task = call(client, "create_task", title="Prism lantern frame", notes="Cut a paper ring")
    assert task["status"] == "inbox" and task["project_id"] is None and task["parent_id"] is None
    assert task["today_on"] is None and not task["is_today"] and task["completed_at"] is None
    history = client.get(f"/api/tasks/{task['id']}/history").json()
    assert [h["field"] for h in history] == ["create"]
    assert json.loads(history[0]["new_value"]) == task
    assert call(client, "get_task", task_id=task["id"]) == task
    listed = client.get("/api/tasks").json()
    assert call(client, "list_tasks") == call(client, "list_tasks", area="work") == listed
    hits = client.get("/api/search", params={"q": "prism lantern"}).json()["hits"]
    assert {hit["kind"] for hit in hits} == {"task", "idea"}
    assert call(client, "search_tasks", query="prism lantern") == [hit for hit in hits if hit["kind"] == "task"]
    assert call(client, "list_projects") == [project]
    assert call(client, "get_overview") == {
        "projects": [project], "today": [today], "inbox": [task], "open_ideas": [idea_row],
        "counts": {"projects": 1, "today": 1, "inbox": 1, "open_ideas": 1},
    }

    def forbidden_poll(self):
        pytest.fail("Reading the snapshot must not poll")

    monkeypatch.setattr(AgentWork, "refresh", forbidden_poll)
    assert call(client, "list_agent_work") == client.get("/api/agent-work").json()


def test_task_and_project_filters(client):
    project = client.post("/api/projects", json={"title": "Ribbon planet"}).json()
    archive = client.post("/api/projects", json={"title": "Origami moon", "status": "archived"}).json()
    assert call(client, "list_projects") == [project]
    assert call(client, "list_projects", include_archived=True) == [project, archive]

    def task(label, status, today=False, project_id=None):
        row = client.post("/api/tasks", json={"title": f"Ribbon {label}", "today": today}).json()
        return client.patch(f"/api/tasks/{row['id']}", json={"status": status, "project_id": project_id}).json()

    done = task("rudder", "done", True, project["id"])
    cancelled = task("compass", "cancelled")
    active = task("vane", "in_progress", True, project["id"])
    waiting = task("pennant", "waiting")
    assert call(client, "list_tasks", customer="unused", area="personal") == [active, waiting]
    assert call(client, "list_tasks", include_closed=True) == client.get("/api/tasks").json()
    assert call(client, "list_tasks", status=["done"], today=True, project="ribbon_planet", limit=1) == [done]
    assert call(client, "list_tasks", project=str(project["id"]), today=True) == [active]
    assert call(client, "list_tasks", status=["cancelled", "waiting"], include_closed=True, today=False) == [waiting, cancelled]
    assert call(client, "list_tasks", limit=1) == [active]
    assert call(client, "list_tasks", status=[]) == []
    assert call(client, "list_tasks", project=archive["title"]) == []
    assert "project" in tool_error(client, "list_tasks", project="Wax dial")
    assert "assignee" in tool_error(client, "list_tasks", assignee="me")

    search = {"query": "ribbon", "area": "work"}
    assert {hit["id"] for hit in call(client, "search_tasks", **search)} == {active["id"], waiting["id"]}
    assert len(call(client, "search_tasks", **search, limit=1)) == 1
    assert {hit["id"] for hit in call(client, "search_tasks", **search, include_closed=True)} == {
        active["id"], waiting["id"], done["id"], cancelled["id"],
    }


def test_task_tools_expose_only_public_columns(client, tmp_path):
    db_path = settings(tmp_path).db_path
    with closing(connect(db_path)) as conn, conn:
        if "legacy_id" not in {row["name"] for row in conn.execute("PRAGMA table_info(tasks)")}:
            conn.execute("ALTER TABLE tasks ADD COLUMN legacy_id INTEGER")
    task = call(client, "create_task", title="Pleated thimble")
    assert "legacy_id" not in task
    with closing(connect(db_path)) as conn, conn:
        conn.execute("UPDATE tasks SET legacy_id = ? WHERE id = ?", (73, task["id"]))
    today = client.patch(f"/api/tasks/{task['id']}", json={"today": True}).json()
    assert "legacy_id" not in today
    assert call(client, "get_task", task_id=task["id"]) == today
    assert call(client, "list_tasks") == [today]
    overview = call(client, "get_overview")
    assert overview["today"] == overview["inbox"] == [today]
    hit, = call(client, "search_tasks", query="pleated")
    assert hit["id"] == task["id"] and "legacy_id" not in hit


def test_idea_capture_and_filters(client):
    project = client.post("/api/projects", json={"title": "Wax boats"}).json()
    idea = call(client, "capture_idea", title="Ribbon mast", summary="A folding sail", project=str(project["id"]),
                blocks=[{"title": "Rigging", "body": "Tie a loop"}, {"body": "Thread the clasp"}, {"title": "Sketch"}],
                customer="unused", area="work", source="sketchbook")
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
    assert ids(project="wax boats", query="CLASP sail rigging mas", area="personal", customer="unused") == [idea["id"]]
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
