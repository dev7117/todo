"""Native meetings use local dates for all-day events and UTC instants for timed events."""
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
COLUMNS = "id, title, start_at, end_at, all_day, location, notes, external_id, created_at, updated_at, hidden"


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


class PostMeeting(CreateMeeting):
    # SQLite owns these three fields. The read-only hidden field is not accepted.
    id: MeetingId = Field(default=MISSING, exclude=True)
    created_at: str = Field(default=MISSING, exclude=True)
    updated_at: str = Field(default=MISSING, exclude=True)


class EditMeeting(CreateMeeting):
    title: Title = MISSING
    start_at: str = MISSING
    end_at: str = MISSING


class MeetingVisibility(BaseModel):
    model_config = ConfigDict(extra="forbid")
    hidden: StrictBool


class Meeting(CreateMeeting):
    hidden: bool
    all_day: bool
    id: int
    created_at: str
    updated_at: str


def instant(value: str) -> str:
    try:
        stamp = datetime.fromisoformat(value)
        if stamp.tzinfo is None:
            raise ValueError
        return stamp.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
    except (ValueError, OverflowError):
        raise HTTPException(422, "Use a timezone-aware ISO datetime") from None


def calendar_date(value: str) -> str:
    try:
        if date.fromisoformat(value).isoformat() != value:
            raise ValueError
        return value
    except ValueError:
        raise HTTPException(422, "Use YYYY-MM-DD for all-day dates") from None


def check_range(start: str, end: str):
    if end <= start:
        raise HTTPException(422, "End must be after start")


def read_meetings(db_path: Path, start: str, end: str, zone: ZoneInfo):
    start, end = instant(start), instant(end)
    check_range(start, end)
    first, last = datetime.fromisoformat(start), datetime.fromisoformat(end)
    # A local midnight is less than one day from UTC midnight. Narrow the indexed
    # date scan before comparing candidate meetings at their exact zoned midnights.
    first_day = date.fromordinal(max(date.min.toordinal(), first.toordinal() - 1))
    last_day = date.fromordinal(min(date.max.toordinal(), last.toordinal() + 1))
    with closing(connect(db_path)) as conn:
        rows = conn.execute(
            f"SELECT {COLUMNS} FROM meetings WHERE (all_day = 0 AND start_at < ? AND end_at > ?) "
            "OR (all_day = 1 AND start_at <= ? AND end_at >= ?)",
            (end, start, last_day.isoformat(), first_day.isoformat()),
        )
        matches = []
        for row in rows:
            if row["all_day"]:
                begins = datetime.combine(date.fromisoformat(row["start_at"]), time.min, zone)
                ends = datetime.combine(date.fromisoformat(row["end_at"]), time.min, zone)
                if begins >= last or ends <= first:
                    continue
            else:
                begins = datetime.fromisoformat(row["start_at"])
            # Use elapsed time so a repeated local midnight ties with its UTC instant.
            matches.append((begins - first, row["id"], Meeting.model_validate(dict(row))))
    return [meeting for _, _, meeting in sorted(matches)]


def get(conn, meeting_id: int) -> Meeting:
    row = conn.execute(f"SELECT {COLUMNS} FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "Meeting not found")
    return Meeting.model_validate(dict(row))


def normalized_fields(body: CreateMeeting, current: Meeting | None = None) -> dict:
    fields = body.model_dump(exclude_unset=current is not None)
    all_day = fields.get("all_day", current.all_day if current else False)
    if current and all_day != current.all_day and not {"start_at", "end_at"} <= fields.keys():
        raise HTTPException(422, "Supply both bounds when changing all_day")
    for key in ("start_at", "end_at"):
        if key in fields:
            fields[key] = calendar_date(fields[key]) if all_day else instant(fields[key])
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


def save_meeting(db_path: Path, body: CreateMeeting) -> tuple[Meeting, bool]:
    fields = normalized_fields(body)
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


def edit_meeting(db_path: Path, meeting_id: int, body: EditMeeting) -> Meeting:
    with closing(connect(db_path)) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        current = get(conn, meeting_id)
        return update(conn, current, normalized_fields(body, current))


def set_visibility(db_path: Path, meeting_id: int, body: MeetingVisibility) -> Meeting:
    with closing(connect(db_path)) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        return update(conn, get(conn, meeting_id), body.model_dump())


def remove_meeting(db_path: Path, meeting_id: int):
    with closing(connect(db_path)) as conn, conn:
        if not conn.execute("DELETE FROM meetings WHERE id = ?", (meeting_id,)).rowcount:
            raise HTTPException(404, "Meeting not found")


def router(db_path: Path, zone: ZoneInfo) -> APIRouter:
    api = APIRouter(prefix="/api/meetings", tags=["meetings"])

    @api.get("")
    def list_meetings(bounds: Annotated[MeetingRange, Query()]) -> list[Meeting]:
        return read_meetings(db_path, bounds.start, bounds.end, zone)

    @api.post("", status_code=201, responses={200: {"model": Meeting}})
    def create_meeting(body: PostMeeting, response: Response) -> Meeting:
        meeting, created = save_meeting(db_path, body)
        response.status_code = 201 if created else 200
        return meeting

    @api.patch("/{meeting_id}")
    def patch_meeting(meeting_id: MeetingId, body: MeetingVisibility | EditMeeting) -> Meeting:
        if isinstance(body, MeetingVisibility):
            return set_visibility(db_path, meeting_id, body)
        return edit_meeting(db_path, meeting_id, body)

    @api.delete("/{meeting_id}", status_code=204)
    def delete_meeting(meeting_id: MeetingId):
        remove_meeting(db_path, meeting_id)
        return Response(status_code=204)

    return api
