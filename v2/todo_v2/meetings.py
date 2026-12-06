"""Native meetings. All comparisons use fixed-width UTC timestamps."""
from contextlib import closing
from datetime import date, datetime, time, timezone
import sqlite3
from pathlib import Path
from typing import Annotated
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StringConstraints
from pydantic_core import MISSING

from .db import connect, now

Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
Location = Annotated[str, Field(max_length=200)]
Notes = Annotated[str, Field(max_length=4000)]
MeetingId = Annotated[int, Field(gt=0, le=2**63 - 1)]
COLUMNS = "id, title, start_at, end_at, all_day, location, notes, external_id, created_at, updated_at"


class MeetingRange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    start: str
    end: str


class CreateMeeting(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Title
    start_at: str
    end_at: str
    all_day: StrictBool = False
    location: Location | None = None
    notes: Notes | None = None
    external_id: str | None = None


class EditMeeting(CreateMeeting):
    title: Title = MISSING
    start_at: str = MISSING
    end_at: str = MISSING


class Meeting(CreateMeeting):
    all_day: bool
    id: int
    created_at: str
    updated_at: str


def instant(value: str, day_zone: ZoneInfo | None = None) -> str:
    try:
        if day_zone is None:
            stamp = datetime.fromisoformat(value)
            if stamp.tzinfo is None:
                raise ValueError
        else:
            day = date.fromisoformat(value)
            if day.isoformat() != value:
                raise ValueError
            stamp = datetime.combine(day, time.min, day_zone)
        return stamp.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
    except (ValueError, OverflowError):
        detail = "Use YYYY-MM-DD for all-day dates" if day_zone else "Use a timezone-aware ISO datetime"
        raise HTTPException(422, detail) from None


def check_range(start: str, end: str):
    if end <= start:
        raise HTTPException(422, "End must be after start")


def read_meetings(db_path: Path, start: str, end: str):
    start, end = instant(start), instant(end)
    check_range(start, end)
    with closing(connect(db_path)) as conn:
        rows = conn.execute(f"SELECT {COLUMNS} FROM meetings WHERE start_at < ? AND end_at > ? ORDER BY start_at, id",
                            (end, start))
        return [Meeting.model_validate(dict(row)) for row in rows]


def get(conn, meeting_id: int) -> Meeting:
    row = conn.execute(f"SELECT {COLUMNS} FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "Meeting not found")
    return Meeting.model_validate(dict(row))


def normalized_fields(body: CreateMeeting, zone: ZoneInfo, current: Meeting | None = None) -> dict:
    fields = body.model_dump(exclude_unset=current is not None)
    all_day = fields.get("all_day", current.all_day if current else False)
    if current and all_day != current.all_day and not {"start_at", "end_at"} <= fields.keys():
        raise HTTPException(422, "Supply both bounds when changing all_day")
    for key in ("start_at", "end_at"):
        if key in fields:
            fields[key] = instant(fields[key], zone if all_day else None)
    merged = current.model_dump() | fields if current else fields
    check_range(merged["start_at"], merged["end_at"])
    return fields


def update(conn, current: Meeting, fields: dict) -> Meeting:
    changes = {key: value for key, value in fields.items() if getattr(current, key) != value}
    if changes:
        # Keys come only from the validated input model; all values are bound.
        assignments = ", ".join(f"{key} = ?" for key in changes)
        try:
            conn.execute(f"UPDATE meetings SET {assignments}, updated_at = ? WHERE id = ?",
                         (*changes.values(), now(), current.id))
        except sqlite3.IntegrityError as exc:
            if exc.sqlite_errorcode == sqlite3.SQLITE_CONSTRAINT_UNIQUE:
                raise HTTPException(409, "External ID already belongs to another meeting") from exc
            raise
    return get(conn, current.id)


def save_meeting(db_path: Path, body: CreateMeeting, zone: ZoneInfo) -> tuple[Meeting, bool]:
    fields = normalized_fields(body, zone)
    with closing(connect(db_path)) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(f"SELECT {COLUMNS} FROM meetings WHERE external_id = ?", (body.external_id,)).fetchone()
        if row:
            return update(conn, Meeting.model_validate(dict(row)), fields), False
        stamp = now()
        cursor = conn.execute(
            "INSERT INTO meetings (title, start_at, end_at, all_day, location, notes, external_id, created_at, updated_at) "
            "VALUES (:title, :start_at, :end_at, :all_day, :location, :notes, :external_id, :stamp, :stamp)",
            {**fields, "stamp": stamp},
        )
        return get(conn, cursor.lastrowid), True


def edit_meeting(db_path: Path, meeting_id: int, body: EditMeeting, zone: ZoneInfo) -> Meeting:
    with closing(connect(db_path)) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        current = get(conn, meeting_id)
        return update(conn, current, normalized_fields(body, zone, current))


def remove_meeting(db_path: Path, meeting_id: int):
    with closing(connect(db_path)) as conn, conn:
        if not conn.execute("DELETE FROM meetings WHERE id = ?", (meeting_id,)).rowcount:
            raise HTTPException(404, "Meeting not found")


def router(db_path: Path, zone: ZoneInfo) -> APIRouter:
    api = APIRouter(prefix="/api/meetings", tags=["meetings"])

    @api.get("")
    def list_meetings(bounds: Annotated[MeetingRange, Query()]) -> list[Meeting]:
        return read_meetings(db_path, bounds.start, bounds.end)

    @api.post("", status_code=201, responses={200: {"model": Meeting}})
    def create_meeting(body: CreateMeeting, response: Response) -> Meeting:
        meeting, created = save_meeting(db_path, body, zone)
        response.status_code = 201 if created else 200
        return meeting

    @api.patch("/{meeting_id}")
    def patch_meeting(meeting_id: MeetingId, body: EditMeeting) -> Meeting:
        return edit_meeting(db_path, meeting_id, body, zone)

    @api.delete("/{meeting_id}", status_code=204)
    def delete_meeting(meeting_id: MeetingId):
        remove_meeting(db_path, meeting_id)
        return Response(status_code=204)

    return api
