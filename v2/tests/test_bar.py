"""Widget contract. The JSON fixtures are actual v1 REST replies from an empty DB
after creating Fern Shelf and capturing 'Water the ferns #fern-shelf !now'.
"""
from dataclasses import replace
from datetime import date, datetime, timedelta, timezone
import json
from pathlib import Path
from zoneinfo import ZoneInfo

from fastapi.testclient import TestClient
import pytest

from todo_v2 import config
from todo_v2.alarm import override_date
from todo_v2.app import create_app


def recorded(name):
    return json.loads((Path(__file__).parent / "fixtures" / f"widget-v1-{name}.json").read_text())


@pytest.fixture
def clock():
    return [datetime(2026, 12, 5, 22, tzinfo=timezone.utc)]


@pytest.fixture
def client(tmp_path, clock):
    cfg = replace(config.load(), db_path=tmp_path / "bar.db", timezone="America/Detroit")
    with TestClient(create_app(cfg, clock=lambda: clock[0])) as client:
        yield client


def project(client, title="Fern Shelf"):
    response = client.post("/api/projects", json={"title": title})
    assert response.status_code == 201
    return response.json()["id"]


def add(client, text, **focus):
    response = client.post("/api/tasks/quick", json={"text": text, "source": "intake", **focus})
    assert response.status_code == 201
    return response.json()


def assert_work_rejected(client, text, **focus):
    tasks = client.get("/api/tasks").json()
    ideas = client.get("/api/ideas").json()
    response = client.post("/api/tasks/quick", json={"text": text, "source": "intake", **focus})
    assert response.status_code == 400
    assert response.json()["detail"] == "Work captures aren't stored in this app."
    assert client.get("/api/tasks").json() == tasks
    assert client.get("/api/ideas").json() == ideas


def bar(client, **params):
    response = client.get("/api/bar", params=params)
    assert response.status_code == 200
    return response.json()


def panel(state):
    """Read the chip, row captions, filter labels and count buttons as Widget.qml does."""
    current = next((t for t in state["tasks"] if t["status"] == "in_progress"), None)
    return {
        "chip": current["title"] if current else len(state["tasks"]),
        "date": date.fromisoformat(state["date"]),
        "rows": [(t["id"], t["title"], t["overdue"], t["due_on"], t["project"]) for t in state["tasks"]],
        "meetings": [(m["id"], m["customer_id"], m["customer"], m["title"], m["starts_at"], m["prep"])
                     for m in state["meetings"]],
        "filters": [(f["id"], f["name"], f["open"])
                    for kind in ("customers", "projects") for f in state["filters"][kind]],
        "counts": [state["counts"][key] for key in ("inbox", "review", "overdue")],
    }


def test_recorded_widget_contract(client):
    empty = bar(client)
    assert empty["tasks"] == empty["meetings"] == []
    assert empty["filters"] == {"projects": [], "customers": []}
    assert all(type(n) is int and n == 0 for n in empty["counts"].values())

    project(client)
    task = add(client, "Water the ferns #fern-shelf !now")
    quick = recorded("quick")
    for key in ("kind", "id", "title", "today", "status", "project"):
        assert type(task[key]) is type(quick[key])
        assert task[key] == quick[key]

    state, expected = bar(client), recorded("bar")
    expected.update(tz="America/Detroit", day=expected["date"])
    assert panel(state) == panel(expected)
    assert type(state["updated"]) is int
    # JSON comparison distinguishes booleans from numbers (Python equality does not).
    for payload in (state, expected):
        del payload["updated"]
    assert json.dumps(state, sort_keys=True) == json.dumps(expected, sort_keys=True)


def test_focus_counts_and_patch_refresh(client, monkeypatch):
    fern, other = project(client), project(client, "Paper Kites")
    task = add(client, "Fold the wings !t", project_id=other)
    active = add(client, "Mist the pots", area="personal", project_id=fern)
    assert_work_rejected(client, "Quick capture", area="work")
    assert (active["status"], active["project"]) == ("todo", "Fern Shelf")
    path = f'/api/tasks/{active["id"]}'
    assert client.patch(path, json={"status": "in_progress"}).status_code == 200

    for focus in ({}, {"area": "all"}, {"area": "personal"}):
        state = bar(client, **focus)
        assert [t["id"] for t in state["tasks"]] == [active["id"], task["id"]]
        assert state["tasks"][0]["today"] is False
        assert state["counts"] == dict(inbox=0, waiting=0, today=2, open=2, in_progress=1,
                                       overdue=0, review=0, done_today=0)
    state = bar(client, project_id=other)
    assert state["focus"]["project_id"] == other
    assert [t["id"] for t in state["tasks"]] == [task["id"]]
    assert state["counts"]["inbox"] == 0
    assert [p["open"] for p in state["filters"]["projects"]] == [1, 1]
    for scope in ({"area": "work"}, {"customer_id": 7}, {"customer_id": 7, "project_id": fern}):
        empty = bar(client, **scope)
        assert not empty["tasks"] and not any(empty["counts"].values())
        assert empty["filters"]["customers"] == []
    assert bar(client, area="work")["filters"]["projects"] == []

    assert client.patch(path, json={"status": "todo"}).status_code == 200
    assert [t["id"] for t in bar(client)["tasks"]] == [task["id"]]
    monkeypatch.setattr("todo_v2.tasks.now", lambda: "2026-12-06T04:10:00.000000Z")
    assert client.patch(f'/api/tasks/{task["id"]}', json={"status": "done"}).status_code == 200
    assert bar(client)["tasks"] == []
    assert bar(client)["counts"]["done_today"] == 1


def test_bar_carries_unfinished_today_only(client, clock):
    old = add(client, "Water the ferns !today")
    cancelled = add(client, "Move the tray !t")
    client.patch(f'/api/tasks/{cancelled["id"]}', json={"status": "cancelled"})
    clock[0] += timedelta(days=2)
    add(client, "Turn the pots !t")
    clock[0] -= timedelta(days=1)
    assert [t["id"] for t in client.get("/api/tasks/today").json()] == [old["id"]]
    for _ in range(2):
        assert [t["id"] for t in bar(client)["tasks"]] == [old["id"]]


def test_project_tokens_ideas_and_focus_precedence(client):
    fern, other = project(client), project(client, "Paper Kites")
    task = add(client, "File #unknown #FERN_shelf ^fri !3 @helper @p",
               project_id=other)
    assert (task["title"], task["status"], task["project"]) == ("File #unknown @helper", "todo", "Fern Shelf")
    assert_work_rejected(client, "Leave !unknown ^noday @work", project_id=fern)
    for text in ("Sketch a planter !idea", "Sketch a planter #fern-shelf !i"):
        idea = add(client, text, project_id=fern)
        assert (idea["kind"], idea["project"], idea["customer"]) == ("idea", "Fern Shelf", None)
        saved = client.get(f'/api/ideas/{idea["id"]}').json()
        assert (saved["title"], saved["project_id"]) == ("Sketch a planter", fern)
    assert len(client.get("/api/tasks").json()) == 1
    assert not bar(client)["tasks"]


@pytest.mark.parametrize("text", ["@work", "@w", "Fold the wings @W !today", "Sketch a planter !idea @Work @p"])
def test_work_tokens_rejected(client, text):
    assert_work_rejected(client, text)
    assert_work_rejected(client, text, area="personal", project_id=project(client))


@pytest.mark.parametrize("text", ["", "Sketch a planter #fern-shelf @p !idea"])
def test_work_focus_rejected_even_with_empty_title_or_personal_tokens(client, text):
    assert_work_rejected(client, text, area="work", project_id=project(client))


@pytest.mark.parametrize("area", ["@p", "@personal", "@home"])
def test_personal_token_overrides_widget_project(client, area):
    task = add(client, f"Turn the pots {area}", project_id=project(client))
    assert (task["title"], task["status"], task["project"]) == ("Turn the pots", "todo", None)


def test_unknown_mention_stays_in_title(client):
    text = "email @bob about X"
    assert add(client, text)["title"] == text


@pytest.mark.parametrize("text", ["", " \t ", "!now #fern-shelf ^tomorrow !low"])
def test_empty_capture_has_widget_detail(client, text):
    project(client)
    response = client.post("/api/tasks/quick", json={"text": text, "source": "intake"})
    assert response.status_code == 400
    assert response.json()["detail"] == "Type what needs doing"
    assert bar(client)["counts"]["open"] == 0


@pytest.mark.parametrize("zone,instant,expected", [
    ("America/Detroit", "2040-01-12T08:30:00Z", "2040-01-11"),
    ("UTC", "2040-01-12T08:30:00Z", "2040-01-12"),
    ("America/Detroit", "2040-01-12T08:59:00Z", "2040-01-11"),
    ("America/Detroit", "2040-01-12T09:00:00Z", "2040-01-12"),
    ("America/Detroit", "2040-03-11T07:59:00Z", "2040-03-10"),
    ("America/Detroit", "2040-03-11T08:00:00Z", "2040-03-11"),
], ids=["detroit-before-dawn", "utc-same-instant", "0359", "0400", "spring-forward-0359", "spring-forward-0400"])
def test_bar_day_and_zone_follow_alarm_reset(tmp_path, monkeypatch, zone, instant, expected):
    monkeypatch.setenv("TODO_V2_TZ", zone)
    cfg = replace(config.load(), db_path=tmp_path / "bar.db")
    now = datetime.fromisoformat(instant)
    with TestClient(create_app(cfg, clock=lambda: now)) as client:
        state = bar(client)
    local = now.astimezone(ZoneInfo(zone))
    assert (state["date"], state["day"], state["tz"]) == (local.date().isoformat(), expected, zone)
    assert date.fromisoformat(state["day"]) + timedelta(days=1) == override_date(local)
