import json

import httpx
import pytest

from scripts.verify import main, tools_list


ORIGIN = "http://127.0.0.1"
TOKEN = "ACCEPTANCE-credential"
PRIVATE = "ACCEPTANCE private row"


@pytest.fixture
def probe(monkeypatch, capsys):
    monkeypatch.setenv("TODO_V2_VERIFY_URL", ORIGIN)
    monkeypatch.setenv("API_TOKEN", TOKEN)
    for label in ("PROJECTS", "TASKS", "IDEAS", "COMMIT"):
        monkeypatch.delenv("TODO_V2_EXPECT_" + label, raising=False)

    def run(overrides=None):
        calls = []
        replies = {
            "/health": (200, {"ok": True, "commit": "abc1234", "schema_version": 31}),
            "/api/projects": (200, []),
            "/api/tasks": (200, [{"title": PRIVATE, "notes": TOKEN}]),
            "/api/ideas": (200, []),
            "anonymous": (401, {}),
            "tools": (200, {"result": {"tools": [{"name": "acceptance_read"}]}}),
            "/api/bar": (200, {"label": PRIVATE}),
        }
        replies.update(overrides or {})

        def handle(request):
            assert request.method == "GET" and not request.url.query
            key = request.url.path
            if key == "/mcp":
                key = "tools" if "Authorization" in request.headers else "anonymous"
            if key == "tools":
                assert request.headers["Authorization"] == f"Bearer {TOKEN}"
            else:
                assert "Authorization" not in request.headers
            calls.append(key)
            reply = replies[key]
            if isinstance(reply, Exception):
                raise reply
            status, body = reply
            if isinstance(body, bytes):
                return httpx.Response(status, content=body)
            return httpx.Response(status, json=body)

        code = main(httpx.MockTransport(handle))
        out, err = capsys.readouterr()
        assert TOKEN not in out + err and PRIVATE not in out + err and ORIGIN not in out + err
        return code, out, calls
    return run


def test_all_checks(monkeypatch, probe):
    monkeypatch.setenv("TODO_V2_EXPECT_TASKS", "1")
    code, out, calls = probe()
    assert code == 0
    assert calls == ["/health", "/api/projects", "/api/tasks", "/api/ideas", "anonymous", "tools", "/api/bar"]
    assert out.splitlines() == [
        "PASS health commit=abc1234 schema_version=31", "PASS projects count=0",
        "PASS tasks count=1", "PASS ideas count=0", "PASS mcp anonymous HTTP 401",
        "PASS mcp tools tools=1", "PASS bar JSON object",
    ]


@pytest.mark.parametrize(("key", "reply", "failed"), [
    ("/health", (503, TOKEN), "health"),
    ("/health", (200, {"ok": False}), "health"),
    ("/health", (200, {"ok": True, "schema_version": 9}), "health"),
    ("/health", (200, {"ok": True, "commit": "dev"}), "health"),
    ("/api/projects", (200, {"title": PRIVATE}), "projects"),
    ("/api/tasks", (503, TOKEN), "tasks"),
    ("/api/ideas", httpx.ConnectError(TOKEN + PRIVATE), "ideas"),
    ("anonymous", (200, {}), "mcp anonymous"),
    ("tools", (401, TOKEN), "mcp tools"),
    ("tools", (200, b"<html>"), "mcp tools"),
    ("tools", (200, {"result": {"capabilities": {"tools": {}}}}), "mcp tools"),
    ("tools", (200, {"tools": [{}]}), "mcp tools"),
    ("/api/bar", (404, {}), "bar"),
    ("/api/bar", (200, TOKEN), "bar"),
    ("/api/bar", (200, b"<html>"), "bar"),
])
def test_independent_failures(probe, key, reply, failed):
    code, out, calls = probe({key: reply})
    assert code == 1 and f"FAIL {failed} " in out
    assert out.count("PASS ") == 6 and len(calls) == 7


@pytest.mark.parametrize(("reported", "expected", "passes"), [
    ("dev", None, True),
    ("abcdef01" * 5, "ABCDEF0", True),
    ("ABCDEF01", "abcdef01" * 5, True),
    ("abcdef01" * 5, "abcdef02" * 5, False),
    ("abcdef01", "abcdef", False),
    ("abcdef01", "abcdefg", False),
    ("abcdef01", "", False),
    ("abcdef01", "dev", False),
    ("dev", "abcdef0", False),
])
def test_expected_commit(monkeypatch, probe, reported, expected, passes):
    if expected is not None:
        monkeypatch.setenv("TODO_V2_EXPECT_COMMIT", expected)
    code, out, _ = probe({"/health": (200, {"ok": True, "commit": reported, "schema_version": 31})})
    if passes:
        assert code == 0 and f"PASS health commit={reported} " in out
    else:
        assert code == 1 and "FAIL health " in out


def test_json_array_bar_and_direct_list(probe):
    assert probe({"/api/bar": (200, []), "tools": (200, [{"name": "acceptance_read"}])})[0] == 0


@pytest.mark.parametrize("value", ["invalid", "2"])
def test_expected_count_failure(monkeypatch, probe, value):
    monkeypatch.setenv("TODO_V2_EXPECT_TASKS", value)
    code, out, _ = probe()
    assert code == 1 and "FAIL tasks " in out


def test_missing_token(monkeypatch, probe):
    monkeypatch.delenv("API_TOKEN")
    code, out, calls = probe()
    assert code == 1 and "FAIL mcp tools API_TOKEN is required" in out and "tools" not in calls


@pytest.mark.parametrize("url", ["", ORIGIN + "?key=" + TOKEN])
def test_invalid_url(monkeypatch, probe, url):
    monkeypatch.setenv("TODO_V2_VERIFY_URL", url)
    code, out, calls = probe()
    assert code == 1 and "FAIL TODO_V2_VERIFY_URL" in out and not calls


@pytest.mark.parametrize("event_stream", [False, True])
def test_streamable_http_discovery(capsys, event_stream):
    methods = []

    def handle(request):
        assert request.url.path == "/mcp" and request.headers["Authorization"] == "Bearer " + TOKEN
        if request.method == "GET":
            return httpx.Response(405)
        assert request.method == "POST"
        rpc = json.loads(request.content)
        methods.append(rpc["method"])
        if rpc["method"] == "initialize":
            return httpx.Response(200, headers={"Mcp-Session-Id": "acceptance"}, json={
                "jsonrpc": "2.0", "id": rpc["id"], "result": {"protocolVersion": "2025-06-18"},
            })
        assert request.headers["Mcp-Session-Id"] == "acceptance"
        assert request.headers["MCP-Protocol-Version"] == "2025-06-18"
        if rpc["method"] == "notifications/initialized":
            return httpx.Response(202)
        assert rpc["method"] == "tools/list"
        message = {"jsonrpc": "2.0", "id": rpc["id"], "result": {"tools": [{"name": "acceptance_read"}]}}
        if event_stream:
            return httpx.Response(200, headers={"Content-Type": "text/event-stream"},
                                  text=": keepalive\n\ndata: " + json.dumps(message) + "\n\n")
        return httpx.Response(200, json=message)

    with httpx.Client(transport=httpx.MockTransport(handle), base_url=ORIGIN) as client:
        assert tools_list(client, TOKEN) == "tools=1"
    assert methods == ["initialize", "notifications/initialized", "tools/list"]
    assert capsys.readouterr() == ("", "")
