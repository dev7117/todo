"""Tasks and their append-only history commit atomically in the configured v2 DB."""
from contextlib import closing
from collections.abc import Callable
import json
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StringConstraints, field_validator

from .db import connect, now

TASK_COLUMNS = "id, title, notes, status, parent_id, project_id, created_at, updated_at, completed_at, today_on"

Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
Status = Literal["inbox", "todo", "in_progress", "waiting", "done", "cancelled"]
Parent = Annotated[int, Field(strict=True, gt=0)]


class CreateTask(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Title
    notes: str = ""
    parent_id: Parent | None = None
    today: StrictBool = False


class EditTask(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Title | None = None
    notes: str | None = None
    status: Status | None = None
    parent_id: Parent | None = None
    project_id: Parent | None = None
    today: StrictBool | None = None

    @field_validator("title", "notes", "status", "today")
    @classmethod
    def cannot_be_null(cls, value):
        # Omission leaves a field alone; parent_id and project_id may explicitly be null.
        if value is None:
            raise ValueError("Field must not be null")
        return value


class Task(BaseModel):
    id: int
    title: str
    notes: str
    status: Status
    parent_id: int | None
    project_id: int | None
    created_at: str
    updated_at: str
    completed_at: str | None
    today_on: str | None
    is_today: bool


class History(BaseModel):
    id: int
    task_id: int
    timestamp: str
    field: str
    old_value: str | None
    new_value: str | None


def record(conn, task_id, stamp, field, old, new):
    conn.execute(
        "INSERT INTO task_history (task_id, timestamp, field, old_value, new_value) VALUES (?, ?, ?, ?, ?)",
        (task_id, stamp, field, None if old is None else str(old), None if new is None else str(new)),
    )


def insert_task(conn, body: CreateTask, day: str, *, status: Status = "todo", project_id: int | None = None):
    """Insert the task and its initial history in the caller's write transaction."""
    stamp = now()
    today_on = day if body.today else None
    row = conn.execute(
        "INSERT INTO tasks (title, notes, parent_id, project_id, status, created_at, updated_at, today_on) "
        f"VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING {TASK_COLUMNS}",
        (body.title, body.notes, body.parent_id, project_id, status, stamp, stamp, today_on),
    ).fetchone()
    task = {**dict(row), "is_today": body.today}
    record(conn, task["id"], stamp, "create", None, json.dumps(task))
    if body.today:
        record(conn, task["id"], stamp, "today_on", None, day)
    return task


def router(db_path: Path, local_date: Callable[[], str]) -> APIRouter:
    api = APIRouter(prefix="/api/tasks", tags=["tasks"])

    def get(conn, task_id: int) -> dict:
        row = conn.execute(f"SELECT {TASK_COLUMNS} FROM tasks WHERE id = ?", (task_id,)).fetchone()
        if row is None:
            raise HTTPException(404, "Task not found")
        return {**dict(row), "is_today": row["today_on"] == local_date()}

    def validate_parent(conn, parent_id: int | None, task_id: int | None = None):
        if parent_id is None:
            return
        get(conn, parent_id)  # A missing parent is 404, just like a missing task.
        if task_id is not None:
            ancestor = conn.execute(
                "WITH RECURSIVE ancestors(id, parent_id) AS ("
                "SELECT id, parent_id FROM tasks WHERE id = ? UNION "
                "SELECT t.id, t.parent_id FROM tasks t JOIN ancestors a ON t.id = a.parent_id) "
                "SELECT 1 FROM ancestors WHERE id = ?",
                (parent_id, task_id),
            ).fetchone()
            if ancestor:
                raise HTTPException(422, "A task cannot parent itself or one of its ancestors")

    @api.get("", response_model=list[Task])
    def list_tasks():
        with closing(connect(db_path)) as conn:
            day = local_date()
            return [{**dict(row), "is_today": row["today_on"] == day} for row in conn.execute(
                f"SELECT {TASK_COLUMNS} FROM tasks ORDER BY status IN ('done', 'cancelled'), id"
            )]

    @api.get("/today", response_model=list[Task])
    def today_tasks():
        # A read only: never clear yesterday's stored date or write audit history.
        with closing(connect(db_path)) as conn:
            return [{**dict(row), "is_today": True} for row in conn.execute(
                f"SELECT {TASK_COLUMNS} FROM tasks WHERE today_on = ? AND status NOT IN ('done', 'cancelled') ORDER BY id",
                (local_date(),),
            )]

    @api.post("", status_code=201, response_model=Task)
    def create_task(body: CreateTask):
        with closing(connect(db_path)) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            # Read and inherit inside the creation transaction, so the snapshot
            # and initial history agree even if the parent is reassigned concurrently.
            project_id = get(conn, body.parent_id)["project_id"] if body.parent_id is not None else None
            return insert_task(conn, body, local_date(), project_id=project_id)

    def edit(task_id: int, body: EditTask):
        with closing(connect(db_path)) as conn, conn:
            # Serialize read/validate/write so concurrent parent edits cannot form a cycle
            # and history's old values always describe the row actually being changed.
            conn.execute("BEGIN IMMEDIATE")
            task = get(conn, task_id)
            fields = body.model_dump(exclude_unset=True)
            if "today" in fields:
                fields["today_on"] = local_date() if fields.pop("today") else None
            changes = {key: value for key, value in fields.items()
                       if task[key] != value}
            if not changes:
                return task
            if "parent_id" in changes:
                validate_parent(conn, changes["parent_id"], task_id)
            if "project_id" in changes and changes["project_id"] is not None:
                if conn.execute("SELECT 1 FROM projects WHERE id = ?", (changes["project_id"],)).fetchone() is None:
                    raise HTTPException(422, "Project not found")
            stamp = now()
            for field, value in changes.items():
                record(conn, task_id, stamp, field, task[field], value)
            if "status" in changes:
                changes["completed_at"] = stamp if changes["status"] == "done" else None
            # Column names come only from the validated model and the derived timestamp.
            assignments = ", ".join(f"{key} = ?" for key in changes)
            conn.execute(
                f"UPDATE tasks SET {assignments}, updated_at = ? WHERE id = ?",
                (*changes.values(), stamp, task_id),
            )
            if "project_id" in changes:
                project_id = changes["project_id"]
                # Traverse even through children already assigned to the destination.
                moved = conn.execute(
                    "WITH RECURSIVE descendants(id, project_id) AS ("
                    "SELECT id, project_id FROM tasks WHERE parent_id = ? UNION ALL "
                    "SELECT t.id, t.project_id FROM tasks t JOIN descendants d ON t.parent_id = d.id) "
                    "SELECT id, project_id FROM descendants WHERE project_id IS NOT ?",
                    (task_id, project_id),
                ).fetchall()
                for child in moved:
                    record(conn, child["id"], stamp, "project_id", child["project_id"], project_id)
                    conn.execute("UPDATE tasks SET project_id = ?, updated_at = ? WHERE id = ?",
                                 (project_id, stamp, child["id"]))
            return get(conn, task_id)

    @api.patch("/{task_id}", response_model=Task)
    def edit_task(task_id: int, body: EditTask):
        return edit(task_id, body)

    @api.post("/{task_id}/complete", response_model=Task)
    def complete_task(task_id: int):
        return edit(task_id, EditTask(status="done"))

    @api.post("/{task_id}/reopen", response_model=Task)
    def reopen_task(task_id: int):
        return edit(task_id, EditTask(status="todo"))

    @api.get("/{task_id}/history", response_model=list[History])
    def history(task_id: int):
        with closing(connect(db_path)) as conn:
            get(conn, task_id)
            return [dict(row) for row in conn.execute(
                "SELECT id, task_id, timestamp, field, old_value, new_value FROM task_history "
                "WHERE task_id = ? ORDER BY id", (task_id,),
            )]

    return api
