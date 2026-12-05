"""Exercise the mounted connector through ASGI, including its write boundary."""
import json
import secrets
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

from todo_v2 import config
from todo_v2.agent_work import AgentWork
from todo_v2.app import create_app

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


def test_requires_bearer(client):
    del client.headers["Authorization"]
    assert rpc(client, "tools/list").status_code == 401
    assert client.get("/mcp").status_code == 401
    assert client.delete("/mcp").status_code == 401
    client.headers["Authorization"] = f"Bearer {secrets.token_urlsafe()}"
    assert rpc(client, "tools/list").status_code == 401
    assert client.get("/api/tasks").status_code == 200


def test_unconfigured_is_off(tmp_path, monkeypatch):
    monkeypatch.delenv("API_TOKEN", raising=False)
    cfg = settings(tmp_path)
    cfg.frontend_dist.mkdir()
    (cfg.frontend_dist / "index.html").write_text("<title>Todo</title>")
    with TestClient(create_app(cfg), headers=ACCEPT) as web:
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
    assert inputs["capture_idea"] == {"title", "summary"}
    assert "area" in inputs["list_tasks"]


def test_writes_and_reads(client, monkeypatch):
    project = client.post("/api/projects", json={"title": "Paper observatory"}).json()
    today = client.post("/api/tasks", json={"title": "Fold the dome", "today": True}).json()
    assert today["status"] == "todo"
    idea = call(client, "capture_idea", title="Prism lantern", summary="Try vellum panels")
    assert idea["status"] == "seed" and idea["summary"] == "Try vellum panels"
    assert call(client, "list_ideas") == client.get("/api/ideas").json() == [idea]
    assert call(client, "get_idea", idea_id=idea["id"]) == {**idea, "blocks": []}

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
        "projects": [project], "today": [today], "inbox": [task], "open_ideas": [idea],
        "counts": {"projects": 1, "today": 1, "inbox": 1, "open_ideas": 1},
    }

    def forbidden_poll(self):
        pytest.fail("Reading the snapshot must not poll")

    monkeypatch.setattr(AgentWork, "refresh", forbidden_poll)
    assert call(client, "list_agent_work") == client.get("/api/agent-work").json()
