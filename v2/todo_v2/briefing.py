"""Read one Briefing edition on demand. Only validated snapshots enter the cache."""
from __future__ import annotations

import threading
import time
from datetime import date, datetime
from typing import Annotated, Literal
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, Request, build_opener

from pydantic import BaseModel, ConfigDict, Field

from .agent_work import NoRedirects, iso

PATH = "/api/briefing/morning"
TIMEOUT = 3
MAX_BYTES = 2 * 1024 * 1024


class Edition(BaseModel):
    model_config = ConfigDict(extra="forbid")
    date: date


class Sources(BaseModel):
    expected: list[str]
    received: list[str]
    missing: list[str]
    invalid: list[str]


class Item(BaseModel):
    id: str
    title: str
    link: str | None


class Decision(Item):
    key: str
    waiting_since: date | None
    days_waiting: Annotated[int, Field(ge=0)] | None


class Decisions(BaseModel):
    feed: Literal["received", "missing", "not_expected"]
    items: list[Decision]
    truncated: bool


class Story(Item):
    summary: str
    sources: list[str]
    read: bool
    saved: bool


class Alert(Story):
    topic: str


class Topic(BaseModel):
    topic: str
    label: str | None = None
    stories: list[Story] = Field(min_length=1)
    truncated: bool


class Morning(BaseModel):
    version: Literal["briefing-morning/1"] = Field(alias="schema")
    generated_at: datetime
    edition: Edition | None
    sources: Sources
    decisions: Decisions
    alerts: list[Alert] = Field(default_factory=list)
    alerts_truncated: bool = False
    topics: list[Topic]
    topics_truncated: bool = False


def briefing_get(url: str) -> bytes:
    request = Request(url, headers={"Accept": "application/json"}, method="GET")
    with build_opener(ProxyHandler({}), NoRedirects()).open(request, timeout=TIMEOUT) as response:
        if response.status != 200:
            raise ValueError("Unexpected Briefing status")
        body = response.read(MAX_BYTES + 1)
        if len(body) > MAX_BYTES:
            raise ValueError("Briefing response too large")
        return body


class Briefing:
    def __init__(self, base: str, transport=briefing_get, clock=time.time):
        self.base = base
        self.transport = transport
        self.clock = clock
        self.lock = threading.Lock()
        self.snapshot = None
        self.fetched_at = None

    def payload(self) -> dict:
        with self.lock:
            status = "unconfigured"
            if self.base:
                try:
                    origin = urlsplit(self.base)
                    if (origin.scheme not in {"http", "https"} or not origin.hostname or
                            origin.username is not None or origin.password is not None or
                            origin.path not in {"", "/"} or origin.query or origin.fragment):
                        raise ValueError("Invalid Briefing origin")
                    body = self.transport(origin._replace(path=PATH).geturl())
                    parsed = Morning.model_validate_json(body, strict=True)
                    self.snapshot = parsed.model_dump(mode="json", by_alias=True, exclude_unset=True)
                    self.fetched_at = self.clock()
                    status = "ok"
                except Exception:
                    # Transport and validation errors can include the origin or digest text.
                    status = "stale-cache" if self.snapshot is not None else "unavailable"
            when = self.fetched_at
            return {"configured": bool(self.base), "status": status, "payload": self.snapshot,
                    "fetched_at": iso(when) if when is not None else None,
                    "age": max(0, int(self.clock() - when)) if when is not None else None}
