"""Tasks and their append-only history commit atomically in the configured v2 DB."""
from contextlib import closing
from collections.abc import Callable
import json
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, StrictBool, StringConstraints, field_validator

from .db import connect, now

TASK_COLUMNS = "id, title, notes, status, parent_id, project_id, created_at, updated_at, completed_at, today_on, agent, model"

Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
Slug = Annotated[str, StringConstraints(strict=True, pattern=r"^[a-z0-9-]{1,32}$")]
AttributionSlug = Annotated[Slug | None, BeforeValidator(
    lambda value: None if value == "" else value, json_schema_input_type=Slug | Literal[""] | None,
)]
Status = Literal["todo", "planning", "in_progress", "waiting", "done", "cancelled"]
Parent = Annotated[int, Field(strict=True, gt=0)]


class CreateTask(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Title
    notes: str = ""
    parent_id: Parent | None = None
    today: StrictBool = False


class EditTask(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent: AttributionSlug = None
    model: AttributionSlug = None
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
    agent: str | None
    model: str | None
    is_today: bool


class History(BaseModel):
    id: int
    task_id: int
    timestamp: str
    field: str
    old_value: str | None
    new_value: str | None


def get_task(conn, task_id: int, day: str) -> dict:
    row = conn.execute(f"SELECT {TASK_COLUMNS} FROM tasks WHERE id = ?", (task_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "Task not found")
    return {**dict(row), "is_today": row["today_on"] == day}


def record(conn, task_id, stamp, field, old, new):
    conn.execute(
        "INSERT INTO task_history (task_id, timestamp, field, old_value, new_value) VALUES (?, ?, ?, ?, ?)",
        (task_id, stamp, field, None if old is None else str(old), None if new is None else str(new)),
    )


def read_tasks(db_path: Path, day: str, *, status: list[Status] | None = None, today: bool | None = None,
               project_id: int | None = None, include_closed: bool = True, limit: int = -1) -> list[dict]:
    clauses, params = [], []
    if status is not None:
        clauses.append("status IN (" + ",".join("?" for _ in status) + ")")
        params.extend(status)
    elif not include_closed:
        clauses.append("status NOT IN ('done', 'cancelled')")
    if today is not None:
        clauses.append("today_on IS ?" if today else "today_on IS NOT ?")
        params.append(day)
    if project_id is not None:
        clauses.append("project_id = ?")
        params.append(project_id)
    where = " WHERE " + " AND ".join(clauses) if clauses else ""
    with closing(connect(db_path)) as conn:
        return [{**dict(row), "is_today": row["today_on"] == day} for row in conn.execute(
            f"SELECT {TASK_COLUMNS} FROM tasks" + where + " ORDER BY status IN ('done', 'cancelled'), id LIMIT ?", (*params, limit)
        )]


def insert_task(conn, body: CreateTask, day: str, *, status: Status = "todo", project_id: int | None = None,
                agent: str | None = None, model: str | None = None):
    """Insert the task and its initial history in the caller's write transaction."""
    stamp = now()
    today_on = day if body.today else None
    cursor = conn.execute(
        "INSERT INTO tasks (title, notes, parent_id, project_id, status, created_at, updated_at, today_on, agent, model) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (body.title, body.notes, body.parent_id, project_id, status, stamp, stamp, today_on, agent, model),
    )
    task = get_task(conn, cursor.lastrowid, day)
    record(conn, task["id"], stamp, "create", None, json.dumps(task))
    if body.today:
        record(conn, task["id"], stamp, "today_on", None, day)
    return task


def validate_parent(conn, parent_id: int | None, task_id: int, day: str):
    if parent_id is None:
        return
    get_task(conn, parent_id, day)  # A missing parent is 404, just like a missing task.
    ancestor = conn.execute(
        "WITH RECURSIVE ancestors(id, parent_id) AS ("
        "SELECT id, parent_id FROM tasks WHERE id = ? UNION "
        "SELECT t.id, t.parent_id FROM tasks t JOIN ancestors a ON t.id = a.parent_id) "
        "SELECT 1 FROM ancestors WHERE id = ?",
        (parent_id, task_id),
    ).fetchone()
    if ancestor:
        raise HTTPException(422, "A task cannot parent itself or one of its ancestors")


def edit(db_path: Path, task_id: int, body: EditTask, day: str):
    with closing(connect(db_path)) as conn, conn:
        # Serialize read/validate/write so concurrent parent edits cannot form a cycle
        # and history's old values always describe the row actually being changed.
        conn.execute("BEGIN IMMEDIATE")
        task = get_task(conn, task_id, day)
        fields = body.model_dump(exclude_unset=True)
        if "today" in fields:
            fields["today_on"] = day if fields.pop("today") else None
        changes = {key: value for key, value in fields.items()
                   if task[key] != value}
        if not changes:
            return task
        if "parent_id" in changes:
            validate_parent(conn, changes["parent_id"], task_id, day)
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
        return get_task(conn, task_id, day)


def router(db_path: Path, local_date: Callable[[], str]) -> APIRouter:
    api = APIRouter(prefix="/api/tasks", tags=["tasks"])

    @api.get("", response_model=list[Task])
    def list_tasks():
        return read_tasks(db_path, local_date())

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
            day = local_date()
            project_id = get_task(conn, body.parent_id, day)["project_id"] if body.parent_id is not None else None
            return insert_task(conn, body, day, project_id=project_id)

    @api.patch("/{task_id}", response_model=Task)
    def edit_task(task_id: int, body: EditTask):
        return edit(db_path, task_id, body, local_date())

    @api.post("/{task_id}/complete", response_model=Task)
    def complete_task(task_id: int):
        return edit(db_path, task_id, EditTask(status="done"), local_date())

    @api.post("/{task_id}/reopen", response_model=Task)
    def reopen_task(task_id: int):
        return edit(db_path, task_id, EditTask(status="todo"), local_date())

    @api.get("/{task_id}/history", response_model=list[History])
    def history(task_id: int):
        with closing(connect(db_path)) as conn:
            get_task(conn, task_id, local_date())
            return [dict(row) for row in conn.execute(
                "SELECT id, task_id, timestamp, field, old_value, new_value FROM task_history "
                "WHERE task_id = ? ORDER BY id", (task_id,),
            )]

    return api
