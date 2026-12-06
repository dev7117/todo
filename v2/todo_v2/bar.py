"""The desktop widget's v1 REST contract, backed by the personal v2 tracker."""
from collections.abc import Callable
from contextlib import closing
from datetime import date, datetime, timedelta
from pathlib import Path
import re
from time import time_ns
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from . import ideas, tasks
from .alarm import alarm_day
from .db import connect


class Capture(BaseModel):
    text: str
    source: str = "app"
    notes: str = ""
    area: str | None = None
    project_id: int | None = None


def project_key(text: str) -> str:
    return re.sub(r"[-_\s]+", " ", text).strip().casefold()


def due_token(value: str, day: date) -> bool:
    if value in {"today", "tod", "tomorrow", "tom", "tmr", "week", "nextweek"}:
        return True
    if value.startswith(("mon", "tue", "wed", "thu", "fri", "sat", "sun")):
        return True
    try:
        if re.fullmatch(r"\d{1,2}/\d{1,2}", value):
            month, number = map(int, value.split("/"))
            date(day.year, month, number)
        else:
            date.fromisoformat(value)
        return True
    except ValueError:
        return False


def capture(conn, body: Capture, day: str) -> dict:
    tokens = body.text.split()
    if body.area == "work" or any(token.casefold() in {"@work", "@w"} for token in tokens):
        raise HTTPException(400, "Work captures aren't stored in this app.")

    words = []
    project = None
    explicit_area = False
    today = doing = idea = False
    names = {}
    if "#" in body.text:
        for row in conn.execute("SELECT id, title FROM projects ORDER BY id"):
            names.setdefault(project_key(row["title"]), row)

    for word in tokens:
        prefix, value = word[0], word[1:].casefold()
        if prefix == "#" and value and project_key(value) in names:
            project = names[project_key(value)]
        elif prefix == "@" and value in {"p", "personal", "home"}:
            explicit_area = True
        elif prefix == "!" and value in {"t", "today"}:
            today = True
        elif prefix == "!" and value in {"now", "doing"}:
            doing = today = True
        elif prefix == "!" and value in {"idea", "i"}:
            idea = True
        elif prefix == "!" and value in {"high", "hi", "3", "med", "medium", "2", "low", "lo", "1"}:
            continue
        elif prefix == "^" and due_token(value, date.fromisoformat(day)):
            continue
        else:
            words.append(word)

    title = " ".join(words)
    if not title:
        raise HTTPException(400, "Type what needs doing")
    if project is None and not explicit_area and body.project_id is not None:
        project = conn.execute("SELECT id, title FROM projects WHERE id = ?", (body.project_id,)).fetchone()
        if project is None:
            raise HTTPException(422, "Project not found")

    project_id = project["id"] if project else None
    display = project["title"] if project else None
    if idea:
        row = ideas.insert_idea(conn, ideas.CreateIdea(title=title, summary=body.notes, project_id=project_id))
        return {"kind": "idea", "id": row["id"], "title": title, "customer": None, "project": display}

    status = "in_progress" if doing else "todo"
    task = tasks.insert_task(conn, tasks.CreateTask(title=title, notes=body.notes, today=today),
                             day, status=status, project_id=project_id)
    return {"kind": "task", "id": task["id"], "title": title, "today": today, "status": status, "project": display}


def router(db_path: Path, local_now: Callable[[], datetime], zone: ZoneInfo) -> APIRouter:
    api = APIRouter(prefix="/api", tags=["bar"])

    @api.post("/tasks/quick", status_code=201)
    def quick(body: Capture):
        with closing(connect(db_path)) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            return capture(conn, body, local_now().date().isoformat())

    @api.get("/bar")
    def bar(area: str | None = None, project_id: int | None = None, customer_id: int | None = None):
        now = local_now()
        day = now.date().isoformat()
        start = datetime.combine(date.fromisoformat(day), datetime.min.time(), zone)
        scope = "WHERE :visible AND (:project IS NULL OR t.project_id = :project)"
        params = {"visible": area != "work" and customer_id is None, "project": project_id,
                  "day": day, "start": start.timestamp(), "end": (start + timedelta(days=1)).timestamp()}
        with closing(connect(db_path, read_only=True)) as conn:
            conn.execute("BEGIN")  # The list, counts and picker describe the same poll.
            rows = conn.execute(f"""
                SELECT t.id, t.title, t.status, p.title AS project, t.today_on
                FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
                {scope} AND t.status NOT IN ('done', 'cancelled')
                  AND (t.today_on <= :day OR t.status = 'in_progress')
                ORDER BY t.status = 'in_progress' DESC, t.id
            """, params)
            items = [{"id": r["id"], "title": r["title"], "status": r["status"], "project": r["project"],
                      "area": "personal", "customer": None, "overdue": False, "due_on": None, "priority": 0,
                      "today": r["today_on"] is not None and r["today_on"] <= day} for r in rows]
            counts = dict(conn.execute(f"""
                SELECT 0 AS inbox,
                       count(*) FILTER (WHERE status = 'waiting') AS waiting,
                       count(*) FILTER (WHERE status = 'in_progress') AS in_progress,
                       count(*) FILTER (WHERE status NOT IN ('done', 'cancelled')) AS open,
                       count(*) FILTER (WHERE today_on IS NOT NULL AND status = 'done'
                         AND unixepoch(completed_at) >= :start AND unixepoch(completed_at) < :end) AS done_today
                FROM tasks t {scope}
            """, params).fetchone())
            projects = [dict(row) for row in conn.execute("""
                SELECT p.id, p.title AS name, 'personal' AS area, NULL AS customer_id, count(t.id) AS open
                FROM projects p LEFT JOIN tasks t ON t.project_id = p.id AND t.status NOT IN ('done', 'cancelled')
                WHERE p.status != 'archived' AND :visible_area
                GROUP BY p.id ORDER BY p.title COLLATE NOCASE, p.id
            """, {"visible_area": area != "work"})]
        return {"date": day, "day": alarm_day(now).isoformat(), "tz": zone.key, "updated": time_ns() // 1_000_000,
                "focus": {"area": area, "project_id": project_id, "customer_id": customer_id},
                "counts": {**counts, "today": len(items), "overdue": 0, "review": 0},
                "tasks": items, "meetings": [], "filters": {"customers": [], "projects": projects}}

    return api
