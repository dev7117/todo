"""Native meetings through the REST surface, with invented dates and titles."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from threading import Barrier

import pytest
from fastapi.testclient import TestClient

from todo_v2 import config
from todo_v2.app import create_app

API = "/api/meetings"
TIMED = {"title": "Design review", "start_at": "2040-01-10T10:00:00-05:00",
         "end_at": "2040-01-10T11:00:00-05:00"}
BOUNDS = {"start": TIMED["start_at"], "end": TIMED["end_at"]}
DAY = {"title": "Sprint planning", "all_day": True, "start_at": "2040-03-11", "end_at": "2040-03-12"}


@pytest.fixture
def client(tmp_path):
    cfg = replace(config.load(), db_path=tmp_path / "meetings.db", timezone="America/Detroit")
    with TestClient(create_app(cfg)) as web:
        yield web


def test_rest_crud(client):
    body = {**TIMED, "title": "  Design review ", "notes": "Paper samples", "location": "Studio"}
    response = client.post(API, json=body)
    assert response.status_code == 201
    row = response.json()
    assert row == {**body, "id": 1, "title": "Design review", "start_at": "2040-01-10T15:00:00.000000Z",
                   "end_at": "2040-01-10T16:00:00.000000Z", "all_day": False, "hidden": False, "external_id": None,
                   "created_at": row["created_at"], "updated_at": row["created_at"]}
    assert row["created_at"].endswith("Z")
    path = f"{API}/{row['id']}"
    patch = {"end_at": "2040-01-10T16:30Z", "location": None}
    changed = client.patch(path, json=patch).json()
    assert changed["updated_at"] > row["updated_at"]
    assert changed == {**row, "location": None, "end_at": "2040-01-10T16:30:00.000000Z", "updated_at": changed["updated_at"]}
    assert client.patch(path, json=patch).json() == changed
    assert client.get(API, params=BOUNDS).json() == [changed]
    assert client.delete(path).status_code == 204
    assert client.get(API, params=BOUNDS).json() == []


def test_external_id_upsert_and_conflict(client):
    body = {**TIMED, "external_id": "paper-planning", "location": "Studio"}
    first = client.post(API, json=body)
    assert first.status_code == 201
    changed = client.post(API, json={**TIMED, "external_id": body["external_id"], "title": "Team lunch"})
    assert changed.status_code == 200
    row = changed.json()
    assert (row["id"], row["created_at"]) == (first.json()["id"], first.json()["created_at"])
    assert row["title"] == "Team lunch" and row["location"] is None
    assert client.get(API, params=BOUNDS).json() == [row]
    second, third = (client.post(API, json=TIMED).json() for _ in range(2))
    assert len({row["id"], second["id"], third["id"]}) == 3
    path = f"{API}/{second['id']}"
    assert client.patch(path, json={"title": "Conflict", "external_id": body["external_id"]}).status_code == 409
    assert client.get(API, params=BOUNDS).json() == [row, second, third]
    assert client.patch(f"{API}/{row['id']}", json={"external_id": None}).json()["external_id"] is None
    assert client.patch(path, json={"external_id": body["external_id"]}).json()["external_id"] == body["external_id"]


def test_concurrent_external_id_retries_create_one_row(client):
    ready = Barrier(2)
    body = {**TIMED, "external_id": "paper-planning"}

    def submit():
        ready.wait(timeout=5)
        return client.post(API, json=body)

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(submit) for _ in range(2)]
        responses = [future.result() for future in futures]
    assert sorted(response.status_code for response in responses) == [200, 201]
    assert responses[0].json() == responses[1].json()
    assert client.get(API, params=BOUNDS).json() == [responses[0].json()]


@pytest.mark.parametrize("change", [
    {"end_at": TIMED["start_at"]}, {"end_at": "2040-01-10T14:59Z"}, {"start_at": "2040-01-10T10:00"},
    {"start_at": None}, {"title": None}, {"title": "  "}, {"title": "a" * 201}, {"all_day": "true"},
    {"location": "a" * 201}, {"notes": "a" * 4001}, {"attendees": []},
])
def test_invalid_create_and_patch(client, change):
    assert client.post(API, json={**TIMED, **change}).status_code == 422
    row = client.post(API, json=TIMED).json()
    assert client.patch(f"{API}/{row['id']}", json=change).status_code == 422
    assert client.get(API, params=BOUNDS).json() == [row]


def test_field_length_limits(client):
    body = {**TIMED, "title": " " + "a" * 200 + " ", "notes": "n" * 4000, "location": "r" * 200}
    row = client.post(API, json=body).json()
    assert (row["title"], row["notes"], row["location"]) == (body["title"].strip(), body["notes"], body["location"])


@pytest.mark.parametrize(("meeting_id", "expected"), [("missing", 422), (0, 422), (2**63, 422), (777, 404)])
def test_bad_ids(client, meeting_id, expected):
    assert client.patch(f"{API}/{meeting_id}", json={}).status_code == expected
    assert client.delete(f"{API}/{meeting_id}").status_code == expected


@pytest.mark.parametrize("params", [
    {}, {"start": BOUNDS["start"]}, {"end": BOUNDS["end"]}, {**BOUNDS, "until": "extra"},
    {**BOUNDS, "end": BOUNDS["start"]}, {**BOUNDS, "end": "2040-01-10"}, {**BOUNDS, "start": "bad"},
])
def test_invalid_list_range(client, params):
    assert client.get(API, params=params).status_code == 422


def test_range_overlap_and_sort(client):
    cases = [
        ("Touch end", "16:00", "17:00"), ("Inside one", "15:10", "15:50"), ("After", "17:00", "18:00"),
        ("Before", "11:00", "12:00"), ("Straddle start", "14:30", "15:30"), ("Touch start", "14:00", "15:00"),
        ("Cover both", "13:00", "17:00"), ("Inside two", "15:10", "15:40"), ("Straddle end", "15:30", "17:00"),
    ]
    for title, start, end in cases:
        body = {"title": title, "start_at": f"2040-01-10T{start}Z", "end_at": f"2040-01-10T{end}Z"}
        assert client.post(API, json=body).status_code == 201
    rows = client.get(API, params=BOUNDS).json()
    assert [r["title"] for r in rows] == ["Cover both", "Straddle start", "Inside one", "Inside two", "Straddle end"]


def test_all_day_dst_and_partial_updates(client):
    row = client.post(API, json=DAY).json()
    assert (row["start_at"], row["end_at"]) == (DAY["start_at"], DAY["end_at"])

    def listed(start, end):
        return client.get(API, params={"start": start, "end": end}).json()

    assert listed("2040-03-11T00:00Z", "2040-03-11T05:00Z") == []
    assert listed("2040-03-12T03:59Z", "2040-03-12T04:00Z") == [row]
    assert listed("2040-03-12T04:00Z", "2040-03-12T05:00Z") == []
    path = f"{API}/{row['id']}"
    assert client.patch(path, json={"all_day": False}).status_code == 422
    assert client.patch(path, json={"end_at": "2040-03-11"}).status_code == 422
    later = client.patch(path, json={"end_at": "2040-03-13"}).json()
    assert (later["start_at"], later["end_at"]) == (row["start_at"], "2040-03-13")
    timed = client.patch(path, json={**TIMED, "all_day": False}).json()
    assert timed["all_day"] is False
    assert client.patch(path, json=DAY).json()["start_at"] == row["start_at"]


def test_all_day_list_patch_and_repost(client):
    body = {**DAY, "external_id": "paper-planning"}
    created = client.post(API, json=body)
    assert created.status_code == 201
    bounds = {"start": "2040-03-11T00:00Z", "end": "2040-03-12T00:00Z"}
    listed, = client.get(API, params=bounds).json()
    assert listed == created.json()
    patch = {"start_at": listed["start_at"], "end_at": listed["end_at"], "location": "Studio"}
    changed = client.patch(f"{API}/{listed['id']}", json=patch).json()
    assert changed["location"] == "Studio"
    replay = client.post(API, json={k: v for k, v in listed.items() if k != "hidden"})
    assert replay.status_code == 200
    row = replay.json()
    assert (row["start_at"], row["end_at"]) == (DAY["start_at"], DAY["end_at"])
    assert row == {**listed, "updated_at": row["updated_at"]}
    assert row["updated_at"] != listed["updated_at"]
    assert client.get(API, params=bounds).json() == [row]

    # Metadata from another copy cannot set the database ID or audit fields.
    copied = client.post(API, json={**{k: v for k, v in listed.items() if k != "hidden"}, "id": 991, "created_at": "ignored", "external_id": None})
    assert copied.status_code == 201
    assert copied.json()["id"] not in (991, listed["id"])
    assert copied.json()["created_at"] != "ignored"


def test_all_day_dates_survive_timezone_change(tmp_path, monkeypatch):
    db = tmp_path / "zone.db"
    early = {"start": "2040-03-11T05:00Z", "end": "2040-03-11T08:00Z"}
    late = {"start": "2040-03-12T04:00Z", "end": "2040-03-12T07:00Z"}
    monkeypatch.setenv("TODO_V2_TZ", "America/Detroit")
    with TestClient(create_app(replace(config.load(), db_path=db))) as client:
        saved = client.post(API, json=DAY).json()
        assert client.get(API, params=early).json() == [saved]
        assert client.get(API, params=late).json() == []
    monkeypatch.setenv("TODO_V2_TZ", "America/Los_Angeles")
    with TestClient(create_app(replace(config.load(), db_path=db))) as client:
        assert client.get(API, params=early).json() == []
        listed, = client.get(API, params=late).json()
        assert listed == saved
        assert (listed["start_at"], listed["end_at"]) == (DAY["start_at"], DAY["end_at"])


def test_mixed_meetings_sort_by_instant_then_id(client):
    bounds = {"start": "2040-03-11T00:00Z", "end": "2040-03-12T00:00Z"}
    def timed(start):
        return client.post(API, json={**TIMED, "start_at": start, "end_at": bounds["end"]}).json()
    later = timed("2040-03-11T06:00Z")
    tied = timed("2040-03-11T05:00Z")
    day = client.post(API, json=DAY).json()
    earlier = timed("2040-03-11T04:00Z")
    assert client.get(API, params=bounds).json() == [earlier, tied, day, later]


@pytest.mark.parametrize("change", [
    {"end_at": DAY["start_at"]}, {"end_at": "2040-03-10"}, {"end_at": "2040-02-30"},
    {"start_at": "20400311"}, {"end_at": "2040-03-12T00:00Z"}, {"all_day": False},
])
def test_invalid_all_day_bounds(client, change):
    assert client.post(API, json={**DAY, **change}).status_code == 422


def test_hidden_patch_list_and_upsert_preserve_visibility(client):
    body = {**TIMED, "external_id": "paper-review"}
    original = client.post(API, json=body).json()
    path = f"{API}/{original['id']}"
    assert original["hidden"] is False
    hidden = client.patch(path, json={"hidden": True})
    assert hidden.status_code == 200 and hidden.json()["hidden"] is True
    assert client.patch(path, json={"hidden": True}).json() == hidden.json()
    assert client.get(API, params=BOUNDS).json() == [hidden.json()]
    replacement = client.post(API, json={**body, "title": "Sprint planning"})
    assert replacement.status_code == 200 and replacement.json()["hidden"] is True
    assert client.patch(path, json={"notes": "Paper samples"}).json()["hidden"] is True
    assert client.post(API, json={**body, "hidden": False}).status_code == 422
    assert client.post(API, json={**TIMED, "hidden": True}).status_code == 422
    assert client.get(API, params=BOUNDS).json()[0]["hidden"] is True
    restored = client.patch(path, json={"hidden": False})
    assert restored.status_code == 200 and restored.json()["hidden"] is False
    assert client.patch(f"{API}/999", json={"hidden": True}).status_code == 404


@pytest.mark.parametrize("body", [
    {"hidden": value} for value in (None, 0, 1, "true", "false", [], {})
] + [{"hidden": True, "title": "Design review"}, {"hidden": False, "extra": True}])
def test_hidden_patch_strict_boolean_and_no_extra_fields(client, body):
    row = client.post(API, json=TIMED).json()
    assert client.patch(f"{API}/{row['id']}", json=body).status_code == 422
    assert client.get(API, params=BOUNDS).json() == [row]


def test_visibility_schema_requires_hidden():
    from pydantic import ValidationError
    from todo_v2.meetings import MeetingVisibility
    with pytest.raises(ValidationError):
        MeetingVisibility.model_validate({})
