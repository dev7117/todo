"""'Waiting on your yes': decisions from the Briefing feed, answered through an optional webhook.

`GET /api/decisions` reads the same Briefing snapshot as `/api/briefing/morning`
and returns only its decisions block, normalized for the visual cards and joined
with the latest answer recorded here. `POST /api/decisions/{id}/action` records
an answer in SQLite and, when `TODO_DECISION_WEBHOOK_URL` is set, forwards it as a
`todo.decision_action` event. The webhook token is sent only as a bearer header
and never logged or returned.
"""
from __future__ import annotations

import json
import logging
import re
import sqlite3
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, Request, build_opener

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from .agent_work import NoRedirects
from .briefing import Briefing
from .db import connect, now

log = logging.getLogger(__name__)

ACTIONS = ("move_forward", "request_changes", "drop")
NOTE_MAX = 500
TIMEOUT = 5
EVENT = "todo.decision_action"
DecisionId = Annotated[str, Field(strict=True, pattern=r"^[A-Za-z0-9_.:-]{1,128}$")]
Note = Annotated[str, StringConstraints(strip_whitespace=True, max_length=NOTE_MAX)]

MESSAGES = {
    "delivered": "Sent. {agent} has your answer.",
    "not_configured": "Recorded locally; decision webhook not configured.",
    "failed": "Recorded locally, but the decision webhook didn't answer. Try again.",
}


class ActionBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["move_forward", "request_changes", "drop"]
    note: Note | None = None


def safe_url(value: object) -> str | None:
    """An absolute http(s) URL without credentials, or None."""
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parts = urlsplit(value.strip())
    except ValueError:
        return None
    if parts.scheme not in {"http", "https"} or not parts.hostname or parts.username or parts.password:
        return None
    return parts.geturl()


def pr_number(item: dict) -> int | None:
    pr = item.get("pr")
    if isinstance(pr, int) and pr > 0:
        return pr
    if isinstance(pr, str) and (match := re.fullmatch(r"#?(\d{1,9})", pr.strip())):
        return int(match[1])
    url = safe_url(item.get("pr_url"))
    if url and (match := re.search(r"/pull/(\d{1,9})(?:[/?#]|$)", url)):
        return int(match[1])
    return None


def images(item: dict) -> list[dict]:
    result = []
    for image in item.get("images") or []:
        url, label = (image, None) if isinstance(image, str) else (image.get("url"), image.get("label"))
        if url := safe_url(url):
            result.append({"url": url, "label": label.strip()[:40] if isinstance(label, str) and label.strip() else None})
    return result[:4]


def text(value: object, limit: int = 80) -> str | None:
    return value.strip()[:limit] if isinstance(value, str) and value.strip() else None


def normalize(item: dict) -> dict:
    """One decision as the cards use it. Unsafe or malformed optional fields become null."""
    return {
        "id": item["id"], "key": item["key"], "title": item["title"],
        "link": safe_url(item.get("link")),
        "waiting_since": item.get("waiting_since"), "days_waiting": item.get("days_waiting"),
        "agent": text(item.get("agent"), 40), "project": text(item.get("project")),
        "pr_number": pr_number(item), "pr_url": safe_url(item.get("pr_url")),
        "before_image_url": safe_url(item.get("before_image_url")),
        "after_image_url": safe_url(item.get("after_image_url")),
        "images": images(item),
    }


def latest_actions(conn: sqlite3.Connection, ids: list[str]) -> dict[str, dict]:
    if not ids:
        return {}
    marks = ",".join("?" * len(ids))
    rows = conn.execute(
        f"SELECT decision_id, action, note, delivery, created_at FROM decision_actions "
        f"WHERE id IN (SELECT MAX(id) FROM decision_actions WHERE decision_id IN ({marks}) GROUP BY decision_id)",
        ids,
    ).fetchall()
    return {row["decision_id"]: answer(row["action"], row["note"], row["delivery"], row["created_at"]) for row in rows}


def answer(action: str, note: str | None, delivery: str, recorded_at: str, agent: str | None = None) -> dict:
    return {"action": action, "note": note, "delivery": delivery, "recorded_at": recorded_at,
            "message": MESSAGES[delivery].format(agent=agent or "The agent")}


def webhook_post(url: str, body: bytes, headers: dict[str, str]) -> int:
    request = Request(url, data=body, method="POST", headers=headers)
    # No proxies and no redirects: the bearer token only ever goes to the configured URL.
    with build_opener(ProxyHandler({}), NoRedirects()).open(request, timeout=TIMEOUT) as response:
        return response.status


def router(db_path: Path, briefing: Briefing, webhook_url: str, webhook_token: str,
           transport: Callable[[str, bytes, dict[str, str]], int] = webhook_post,
           stamp: Callable[[], str] = now) -> APIRouter:
    api = APIRouter(prefix="/api/decisions")

    @api.get("")
    def decisions() -> JSONResponse:
        snapshot = briefing.payload()
        digest = snapshot["payload"] or {}
        block = digest.get("decisions") or {}
        items = [normalize(item) for item in block.get("items", [])]
        with closing(connect(db_path)) as conn:
            answers = latest_actions(conn, [item["id"] for item in items])
        for item in items:
            item["answer"] = answers.get(item["id"])
            if item["answer"]:
                item["answer"]["message"] = MESSAGES[item["answer"]["delivery"]].format(agent=item["agent"] or "The agent")
        return JSONResponse({
            "status": snapshot["status"], "feed": block.get("feed"), "items": items,
            "truncated": bool(block.get("truncated")), "webhook_configured": bool(webhook_url),
        }, headers={"Cache-Control": "no-store"})

    @api.post("/{decision_id}/action")
    def act(decision_id: DecisionId, body: ActionBody) -> JSONResponse:
        found = briefing.decision(decision_id)
        if found is None:
            raise HTTPException(404, "Decision not found")
        item = normalize(found)
        note = body.note or None
        recorded_at = stamp()
        delivery = "not_configured"
        if webhook_url:
            event = {
                "event": EVENT, "action": body.action, "decision_id": item["id"], "title": item["title"],
                "agent": item["agent"], "pr_url": item["pr_url"], "note": note, "timestamp": recorded_at,
            }
            headers = {"Content-Type": "application/json", "Accept": "application/json",
                       "User-Agent": "todo-v2-decisions"}
            if webhook_token:
                headers["Authorization"] = "Bearer " + webhook_token
            delivery = "failed"
            if safe_url(webhook_url):
                try:
                    if 200 <= transport(webhook_url, json.dumps(event).encode(), headers) < 300:
                        delivery = "delivered"
                except Exception as error:  # noqa: BLE001 - any transport failure is reported the same way
                    # Error text can echo the URL; log only the failure type.
                    log.warning("Decision webhook delivery failed (%s)", type(error).__name__)
            else:
                log.warning("Decision webhook URL is not an absolute http(s) URL")
        with closing(connect(db_path)) as conn, conn:
            conn.execute(
                "INSERT INTO decision_actions (decision_id, action, note, title, delivery, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (item["id"], body.action, note, item["title"][:1000], delivery, recorded_at),
            )
        result = {"decision_id": item["id"], **answer(body.action, note, delivery, recorded_at, item["agent"])}
        return JSONResponse(result, status_code=502 if delivery == "failed" else 200)

    return api
