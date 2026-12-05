"""Read-only Todo v2 cutover checks. Run from the v2 development environment."""
import json
import os
import re
import sys

import httpx


COMMIT_SHA = re.compile(r"[a-fA-F0-9]{7,64}")


class CheckFailed(Exception):
    """Only verifier-authored messages may be displayed."""


def success(response):
    if not response.is_success:
        raise CheckFailed(f"HTTP {response.status_code}")
    return response


def health(client):
    data = success(client.get("/health")).json()
    if not isinstance(data, dict) or data.get("ok") is not True:
        raise CheckFailed("health is not ok")
    commit, schema = data.get("commit"), data.get("schema_version")
    if not isinstance(commit, str) or (commit != "dev" and not COMMIT_SHA.fullmatch(commit)):
        raise CheckFailed("missing or invalid commit")
    expected = os.getenv("TODO_V2_EXPECT_COMMIT")
    if expected is not None:
        if not COMMIT_SHA.fullmatch(expected):
            raise CheckFailed("TODO_V2_EXPECT_COMMIT requires 7 to 64 hexadecimal characters")
        reported = commit.lower()
        expected = expected.lower()
        if commit == "dev" or not (reported.startswith(expected) or expected.startswith(reported)):
            raise CheckFailed("reported commit does not match TODO_V2_EXPECT_COMMIT")
    if type(schema) is not int or schema < 0:
        raise CheckFailed("missing or invalid schema_version")
    return f"commit={commit} schema_version={schema}"


def count(client, collection):
    rows = success(client.get(f"/api/{collection}")).json()
    if not isinstance(rows, list):
        raise CheckFailed("expected a JSON array")
    expected = os.getenv(f"TODO_V2_EXPECT_{collection.upper()}")
    if expected is not None and (not expected.isascii() or not expected.isdecimal()):
        raise CheckFailed("expected count must be a nonnegative integer")
    if expected is not None and len(rows) != int(expected):
        raise CheckFailed(f"count={len(rows)} (expected {int(expected)})")
    return f"count={len(rows)}"


def anonymous(client):
    with client.stream("GET", "/mcp") as response:
        if response.status_code != 401:
            raise CheckFailed(f"expected HTTP 401, got {response.status_code}")
    return "HTTP 401"


def rpc_reply(response, request_id):
    if response.headers.get("content-type", "").partition(";")[0] == "text/event-stream":
        # An event can span data lines. Ignore unrelated notifications and keepalives.
        parts = []
        for line in response.iter_lines():
            if line.startswith("data:"):
                parts.append(line[5:].lstrip(" "))
            elif not line and parts:
                event = "\n".join(parts)
                parts.clear()
                if event.strip():
                    message = json.loads(event)
                    if isinstance(message, dict) and message.get("id") == request_id:
                        break
        else:
            raise CheckFailed("missing MCP response")
    else:
        response.read()
        message = response.json()
    if (not isinstance(message, dict) or message.get("id") != request_id
            or "error" in message or not isinstance(message.get("result"), dict)):
        raise CheckFailed("invalid MCP response")
    return message["result"]


def protocol_tools(client, headers):
    init = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
        "protocolVersion": "2025-06-18", "capabilities": {},
        "clientInfo": {"name": "todo-verify", "version": "1"},
    }}
    with client.stream("POST", "/mcp", headers=headers, json=init) as response:
        result = rpc_reply(success(response), 1)
        version = result.get("protocolVersion")
        if not isinstance(version, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", version):
            raise CheckFailed("invalid MCP protocol version")
        headers["MCP-Protocol-Version"] = version
        if session := response.headers.get("Mcp-Session-Id"):
            headers["Mcp-Session-Id"] = session
    success(client.post("/mcp", headers=headers, json={
        "jsonrpc": "2.0", "method": "notifications/initialized",
    }))
    with client.stream("POST", "/mcp", headers=headers, json={
        "jsonrpc": "2.0", "id": 2, "method": "tools/list",
    }) as response:
        return rpc_reply(success(response), 2)


def tools_list(client, token):
    if not token:
        raise CheckFailed("API_TOKEN is required")
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json, text/event-stream"}
    with client.stream("GET", "/mcp", headers=headers) as response:
        stream = response.headers.get("content-type", "").partition(";")[0] == "text/event-stream"
        protocol = response.status_code in (400, 405, 406) or (response.is_success and stream)
        if not protocol:
            success(response).read()
            data = response.json()
            if isinstance(data, dict):
                if "error" in data:
                    raise CheckFailed("MCP returned an error")
                data = data.get("result", data)
    if protocol:
        data = protocol_tools(client, headers)
    tools = data.get("tools") if isinstance(data, dict) else data
    if not isinstance(tools, list) or not tools or not all(
        isinstance(tool, dict) and isinstance(tool.get("name"), str) and tool["name"].strip()
        for tool in tools
    ):
        raise CheckFailed("expected a nonempty MCP tools list")
    return f"tools={len(tools)}"


def bar(client):
    data = success(client.get("/api/bar")).json()
    if not isinstance(data, (dict, list)):
        raise CheckFailed("expected a JSON object or array")
    return "JSON object" if isinstance(data, dict) else "JSON array"


def main(transport=None):
    try:
        url = httpx.URL(os.getenv("TODO_V2_VERIFY_URL", ""))
        if url.scheme not in ("http", "https") or not url.host or url.userinfo or url.query or url.fragment:
            raise ValueError
    except (httpx.InvalidURL, ValueError):
        print("FAIL TODO_V2_VERIFY_URL requires an HTTP(S) base URL without credentials, query or fragment")
        return 1
    token = os.getenv("API_TOKEN", "")

    def check(label, probe, *args):
        try:
            line = f"PASS {label} {probe(client, *args)}"
        except CheckFailed as exc:
            line = f"FAIL {label} {exc}"
        except (httpx.HTTPError, ValueError, RecursionError):
            # Transport exceptions and response bodies may carry private data.
            line = f"FAIL {label} request failed or invalid response"
        print(line.replace(token, "[redacted]") if token else line)
        return line.startswith("PASS ")

    with httpx.Client(base_url=url, trust_env=False, follow_redirects=False,
                      timeout=5, transport=transport) as client:
        results = [check("health", health)]
        for collection in ("projects", "tasks", "ideas"):
            results.append(check(collection, count, collection))
        results.extend([check("mcp anonymous", anonymous), check("mcp tools", tools_list, token),
                        check("bar", bar)])
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
