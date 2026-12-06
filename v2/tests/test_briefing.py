"""The production transport is exercised against an offline urllib handler."""
import io
import json
import logging
from email.message import Message
from pathlib import Path
from urllib.error import URLError
from urllib.request import HTTPSHandler, addinfourl, build_opener

import pytest
from fastapi.testclient import TestClient

from todo_v2 import briefing, config
from todo_v2.app import create_app

BASE = "https://briefing.example.invalid"


@pytest.fixture
def digest():
    return json.loads((Path(__file__).parent / "fixtures/morning.json").read_text())


class FakeHTTPS(HTTPSHandler):
    def __init__(self, digest):
        super().__init__()
        self.body = json.dumps(digest).encode()
        self.code = 200
        self.calls = []

    def https_open(self, request):
        self.calls.append((request.get_method(), request.full_url, request.timeout))
        if self.code == 0:
            raise URLError("Offline")
        headers = Message()
        if self.code == 302:
            headers["Location"] = BASE + "/different"
        reply = addinfourl(io.BytesIO(self.body), headers, request.full_url, self.code)
        reply.msg = "Mock response"
        return reply


@pytest.fixture
def upstream(monkeypatch, digest):
    fake = FakeHTTPS(digest)
    monkeypatch.setattr(briefing, "build_opener", lambda *args: build_opener(*args, fake))
    return fake


def test_route_get_only_and_fixed_path(monkeypatch, upstream):
    monkeypatch.setenv("TODO_V2_BRIEFING_URL", BASE + "/")
    client = TestClient(create_app())
    path = "/api/briefing/morning"
    result = client.get(path, params={"path": "/different", "date": "2000-01-01"})
    assert result.status_code == 200
    assert result.json()["status"] == "ok"
    assert result.json()["configured"]
    assert result.headers["cache-control"] == "no-store"
    assert client.post(path).status_code == 405
    assert client.get(path + "/different").status_code == 404
    assert upstream.calls == [("GET", BASE + path, 3)]


def test_unconfigured_no_request(upstream):
    assert config.load().briefing_url == ""
    assert TestClient(create_app()).get(briefing.PATH).json() == {
        "configured": False, "status": "unconfigured", "age": None, "fetched_at": None, "payload": None,
    }
    assert not upstream.calls


@pytest.mark.parametrize("code", [0, 302, 500])
def test_last_good_on_error_and_recovery(upstream, digest, code, caplog):
    caplog.set_level(logging.DEBUG)
    now = [100]
    reader = briefing.Briefing(BASE, clock=lambda: now[0])
    upstream.code = code
    assert reader.payload()["status"] == "unavailable"
    upstream.code = 200
    good = reader.payload()
    assert good["age"] == 0 and good["payload"] == digest
    now[0] += 95
    upstream.code = code
    assert reader.payload() == {**good, "status": "stale-cache", "age": 95}
    assert upstream.calls == [("GET", BASE + briefing.PATH, 3)] * 3
    upstream.code = 200
    assert reader.payload()["fetched_at"] != good["fetched_at"]
    for item in [*digest["alerts"], *digest["topics"][0]["stories"]]:
        for field in ["title", "summary", "link"]:
            if item[field]:
                assert item[field] not in caplog.text


@pytest.mark.parametrize("field,value", [
    ("schema", "other/2"), ("edition", {"date": "yesterday"}), ("decisions", {}),
    ("topics", [{"topic": "garden", "label": "Garden", "stories": [None]}]), ("sources", {"missing": None}),
    ("alerts", [{"id": "incomplete"}]), ("alerts_truncated", "false"),
    ("topics_truncated", "true"), ("topics_truncated", None),
])
def test_invalid_payload_preserves_cache(upstream, digest, field, value, caplog):
    caplog.set_level(logging.DEBUG)
    reader = briefing.Briefing(BASE, clock=lambda: 100)
    good = reader.payload()
    upstream.body = json.dumps({**digest, field: value}).encode()
    assert reader.payload() == {**good, "status": "stale-cache"}
    assert digest["alerts"][0]["title"] not in caplog.text
    upstream.body = b"not JSON"
    assert reader.payload()["payload"] == good["payload"]


def test_unknown_fields_are_omitted_from_fresh_and_cached_payloads(monkeypatch, upstream, digest):
    extended = json.loads(upstream.body)
    edition = extended["edition"]
    edition.update(ingested_at="2026-12-05T12:00:00Z", replayed=True)
    decisions = extended["decisions"]
    topic = extended["topics"][0]
    for obj in (extended, edition, extended["sources"], decisions, decisions["items"][0],
                extended["alerts"][0], topic, topic["stories"][0]):
        obj["extra_field"] = {"revision": 2}
    upstream.body = json.dumps(extended).encode()

    monkeypatch.setenv("TODO_V2_BRIEFING_URL", BASE)
    client = TestClient(create_app())
    fresh = client.get(briefing.PATH).json()
    assert fresh["status"] == "ok"
    assert fresh["payload"] == digest
    upstream.code = 500
    cached = client.get(briefing.PATH).json()
    assert cached["status"] == "stale-cache"
    assert cached["payload"] == digest


@pytest.mark.parametrize("suffix", ["/other", "?path=other", "#fragment"])
def test_invalid_origin_makes_no_request(upstream, suffix):
    assert briefing.Briefing(BASE + suffix).payload()["status"] == "unavailable"
    assert not upstream.calls


def test_no_edition_and_optional_fields(upstream, digest):
    digest.update(edition=None, sources=dict(expected=[], received=[], invalid=[], missing=[]),
                  decisions=dict(feed="not_expected", items=[], truncated=False), topics=[])
    del digest["alerts"], digest["alerts_truncated"], digest["topics_truncated"]
    upstream.body = json.dumps(digest).encode()
    assert briefing.Briefing(BASE).payload()["payload"] == digest


@pytest.mark.parametrize("flag", [True, False, None], ids=["dropped", "complete", "absent"])
def test_topics_truncated(upstream, digest, flag):
    if flag is None:
        del digest["topics_truncated"]
    else:
        digest["topics_truncated"] = flag
    upstream.body = json.dumps(digest).encode()
    result = briefing.Briefing(BASE).payload()
    assert result["status"] == "ok"
    assert result["payload"] == digest
    assert briefing.Morning.model_validate_json(upstream.body, strict=True).topics_truncated is (flag is True)


def test_oversize_response_preserves_last_good_snapshot(upstream, digest):
    reader = briefing.Briefing(BASE, clock=lambda: 100)
    good = reader.payload()
    assert good["status"] == "ok"
    # A different, valid edition padded with legal JSON whitespace isolates the size limit.
    body = json.dumps({**digest, "topics": []}).encode()
    upstream.body = body.ljust(2 * 1024 * 1024 + 1)
    assert reader.payload() == {**good, "status": "stale-cache"}


def test_edition_without_topic_label_and_undated_decision(upstream, digest):
    del digest["topics"][0]["label"]
    digest["decisions"]["items"][0].update(waiting_since=None, days_waiting=None)
    upstream.body = json.dumps(digest).encode()
    assert briefing.Briefing(BASE).payload()["payload"] == digest


def test_patch_fixed_path_body_and_cache(monkeypatch, upstream):
    monkeypatch.setenv("TODO_V2_BRIEFING_URL", BASE)
    requests = []
    original = upstream.https_open

    def capture(request):
        requests.append(request)
        return original(request)

    upstream.https_open = capture
    client = TestClient(create_app())
    client.get(briefing.PATH)
    result = client.patch("/api/briefing/digests/kiln/state?url=https://other.example.invalid",
                          json={"read": True})
    assert result.status_code == 200
    request = requests[-1]
    assert request.full_url == BASE + "/api/briefing/digests/kiln/state"
    assert request.get_method() == "PATCH" and request.timeout == 3
    assert json.loads(request.data) == {"read": True}
    upstream.code = 500
    cached = client.get(briefing.PATH).json()["payload"]
    assert cached["alerts"][0]["read"] is True
    assert cached["decisions"]["items"]


@pytest.mark.parametrize("body", [
    {"read": False}, {"read": 1}, {"read": "true"}, {},
    {"read": True, "saved": True}, {"read": True, "url": BASE},
    {"read": True, "path": "/different"},
])
def test_patch_rejects_other_fields(monkeypatch, upstream, body):
    monkeypatch.setenv("TODO_V2_BRIEFING_URL", BASE)
    assert TestClient(create_app()).patch("/api/briefing/digests/kiln/state", json=body).status_code == 422
    assert upstream.calls == []


@pytest.mark.parametrize("item_id", ["bad.id", "bad%20id", "bad%3Fid", "bad%23id", "bad%0Aid", "x" * 129])
def test_patch_rejects_unsafe_id(monkeypatch, upstream, item_id):
    monkeypatch.setenv("TODO_V2_BRIEFING_URL", BASE)
    result = TestClient(create_app()).patch(f"/api/briefing/digests/{item_id}/state", json={"read": True})
    assert result.status_code == 422
    assert upstream.calls == []


@pytest.mark.parametrize("code", [0, 302, 500])
def test_patch_failure_is_safe_and_does_not_follow_redirect(monkeypatch, upstream, code):
    monkeypatch.setenv("TODO_V2_BRIEFING_URL", BASE)
    upstream.code = code
    result = TestClient(create_app()).patch("/api/briefing/digests/kiln/state", json={"read": True})
    assert result.status_code == 502
    assert result.json() == {"detail": "Could not mark Briefing item read"}
    assert upstream.calls == [("PATCH", BASE + "/api/briefing/digests/kiln/state", 3)]


def test_patch_unconfigured(upstream):
    client = TestClient(create_app())
    assert client.patch("/api/briefing/digests/kiln/state", json={"read": True}).status_code == 503
    assert upstream.calls == []


def test_section_partial_failure_and_payload(monkeypatch, upstream):
    monkeypatch.setenv("TODO_V2_BRIEFING_URL", BASE)
    original = upstream.https_open
    bodies = []

    def partial(request):
        bodies.append(json.loads(request.data))
        upstream.code = 500 if "/bridge/" in request.full_url else 200
        return original(request)

    upstream.https_open = partial
    result = TestClient(create_app()).post("/api/briefing/read-section",
        json={"section": "alerts", "ids": ["kiln", "bridge", "press"]})
    assert result.status_code == 200
    assert result.json() == {"succeeded": ["kiln", "press"], "failed": ["bridge"]}
    assert bodies == [{"read": True}] * 3


@pytest.mark.parametrize("section,count,status", [("alerts", 10, 200), ("alerts", 11, 422),
                                                  ("field", 6, 200), ("field", 7, 422)])
def test_section_caps(monkeypatch, upstream, section, count, status):
    monkeypatch.setenv("TODO_V2_BRIEFING_URL", BASE)
    response = TestClient(create_app()).post("/api/briefing/read-section",
        json={"section": section, "ids": [f"story-{i}" for i in range(count)]})
    assert response.status_code == status
    assert len(upstream.calls) == (count if status == 200 else 0)


@pytest.mark.parametrize("extra", [{"ids": ["bad.id"]}, {"ids": ["kiln", "kiln"]},
                                   {"ids": []}, {"url": BASE}, {"read": False}])
def test_section_validates_entire_request_before_writes(monkeypatch, upstream, extra):
    monkeypatch.setenv("TODO_V2_BRIEFING_URL", BASE)
    result = TestClient(create_app()).post("/api/briefing/read-section",
        json={"section": "alerts", "ids": ["kiln"], **extra})
    assert result.status_code == 422
    assert upstream.calls == []


@pytest.mark.parametrize("count", [None, 0, 7])
def test_optional_read_count_and_write_cache(upstream, digest, count):
    if count is not None:
        digest["read_count"] = count
    upstream.body = json.dumps(digest).encode()
    reader = briefing.Briefing(BASE)
    assert reader.payload()["payload"] == digest
    reader.mark_read("kiln")
    reader.mark_read("kiln")
    upstream.code = 500
    result = reader.payload()["payload"]
    if count is None:
        assert "read_count" not in result
    else:
        assert result["read_count"] == count + 1
