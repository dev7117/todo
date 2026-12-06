"""Read-only bot roster derived from recent task activity."""
from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path

from .db import connect


_RECENT = """
    SELECT agent, MAX(updated_at) AS last_touched_at
    FROM tasks
    WHERE trim(agent) <> '' AND julianday(updated_at) BETWEEN julianday(?) AND julianday(?)
    GROUP BY agent
"""


def window(now: datetime) -> tuple[str, str]:
    return (now - timedelta(days=30)).isoformat(), now.isoformat()


def recent_slugs(path: Path, now: datetime) -> set[str]:
    with closing(connect(path, read_only=True)) as conn:
        return {row["agent"] for row in conn.execute(_RECENT, window(now))}


def cards(path: Path, now: datetime) -> list[dict]:
    # The window selects bots. An older task still belongs on its bot's card
    # for as long as it is in progress or waiting.
    query = f"""
        WITH recent AS ({_RECENT})
        SELECT recent.agent, recent.last_touched_at, t.id, t.title, t.status, t.model, t.project_id,
               parent.title AS parent_title
        FROM recent LEFT JOIN tasks t ON t.agent = recent.agent AND t.status IN ('in_progress', 'waiting')
        LEFT JOIN tasks parent ON parent.id = t.parent_id
        ORDER BY recent.agent, t.updated_at DESC, t.id
    """
    by_agent = {}
    with closing(connect(path, read_only=True)) as conn:
        for row in conn.execute(query, window(now)):
            bot = by_agent.setdefault(row["agent"], {
                "agent": row["agent"], "last_touched_at": row["last_touched_at"], "tasks": [],
            })
            if row["id"] is not None:
                bot["tasks"].append({key: row[key] for key in ("id", "title", "status", "model", "project_id", "parent_title")})
    return list(by_agent.values())
