"""Read one Briefing edition on demand. Only validated snapshots enter the cache."""
from __future__ import annotations

import threading
import time
from datetime import date, datetime
from typing import Annotated, Literal
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, Request, build_opener

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .agent_work import NoRedirects, iso

PATH = "/api/briefing/morning"
TIMEOUT = 3
MAX_BYTES = 2 * 1024 * 1024
SafeId = Annotated[str, Field(strict=True, pattern=r"^[A-Za-z0-9_-]{1,128}$")]


class ReadState(BaseModel):
    model_config = ConfigDict(extra="forbid")
    read: bool = Field(strict=True)

    @field_validator("read")
    @classmethod
    def only_read(cls, value):
        if value is not True:
            raise ValueError("Only marking read is supported")
        return value


class ReadSection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    section: str = Field(strict=True, min_length=1, max_length=128)
    ids: list[SafeId] = Field(min_length=1, max_length=10)

    @model_validator(mode="after")
    def capped(self):
        if len(self.ids) > (10 if self.section == "alerts" else 6) or len(set(self.ids)) != len(self.ids):
            raise ValueError("Invalid section item count")
        return self


class Edition(BaseModel):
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


class DecisionImage(BaseModel):
    url: str
    label: str | None = None


class Decision(Item):
    key: str
    waiting_since: date | None
    days_waiting: Annotated[int, Field(ge=0)] | None
    # Optional context for a visual decision card. Every field may be absent;
    # unexpected shapes stay lenient so one odd card never drops the edition.
    agent: str | None = None
    project: str | None = None
    pr: int | str | None = None
    pr_url: str | None = None
    before_image_url: str | None = None
    after_image_url: str | None = None
    images: list[str | DecisionImage] | None = None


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
    read_count: int = Field(default=0, ge=0)


def briefing_get(url: str) -> bytes:
    request = Request(url, headers={"Accept": "application/json"}, method="GET")
    with build_opener(ProxyHandler({}), NoRedirects()).open(request, timeout=TIMEOUT) as response:
        if response.status != 200:
            raise ValueError("Unexpected Briefing status")
        body = response.read(MAX_BYTES + 1)
        if len(body) > MAX_BYTES:
            raise ValueError("Briefing response too large")
        return body


def briefing_patch(url: str) -> None:
    request = Request(url, data=b'{"read": true}', method="PATCH",
                      headers={"Accept": "application/json", "Content-Type": "application/json"})
    with build_opener(ProxyHandler({}), NoRedirects()).open(request, timeout=TIMEOUT) as response:
        if response.status not in {200, 204}:
            raise ValueError("Unexpected Briefing status")


def origin_url(base: str, path: str) -> str:
    origin = urlsplit(base)
    if (origin.scheme not in {"http", "https"} or not origin.hostname or
            origin.username is not None or origin.password is not None or
            origin.path not in {"", "/"} or origin.query or origin.fragment):
        raise ValueError("Invalid Briefing origin")
    return origin._replace(path=path).geturl()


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
                    body = self.transport(origin_url(self.base, PATH))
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

    def decision(self, decision_id: str) -> dict | None:
        """The cached decision with this ID, reading Briefing once if nothing is cached yet."""
        if self.snapshot is None:
            self.payload()
        with self.lock:
            items = (self.snapshot or {}).get("decisions", {}).get("items", [])
            return next((dict(item) for item in items if item["id"] == decision_id), None)

    def mark_read(self, item_id: str) -> None:
        if not self.base:
            raise HTTPException(503, "Briefing not configured")
        with self.lock:
            try:
                briefing_patch(origin_url(self.base, f"/api/briefing/digests/{item_id}/state"))
            except Exception:
                raise HTTPException(502, "Could not mark Briefing item read") from None
            # Keep successful writes in the fallback snapshot too.
            if self.snapshot:
                items = [*self.snapshot.get("alerts", []),
                         *(s for t in self.snapshot["topics"] for s in t["stories"])]
                unread = any(s["id"] == item_id and not s["read"] for s in items)
                for item in items:
                    if item["id"] == item_id:
                        item["read"] = True
                if unread and "read_count" in self.snapshot:
                    self.snapshot["read_count"] += 1

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/api/briefing")

        @router.patch("/digests/{item_id}/state")
        def mark_read(item_id: SafeId, state: ReadState) -> dict:
            self.mark_read(item_id)
            return {"read": True}

        @router.post("/read-section")
        def read_section(section: ReadSection) -> dict:
            succeeded, failed = [], []
            for item_id in section.ids:
                try:
                    self.mark_read(item_id)
                    succeeded.append(item_id)
                except HTTPException:
                    failed.append(item_id)
            return {"succeeded": succeeded, "failed": failed}

        return router
