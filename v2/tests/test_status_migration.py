"""Migrate a copy of an invented schema-7 database with task references and FTS data."""
from contextlib import closing
import shutil

import pytest

from todo_v2 import migrate
from todo_v2.db import connect


@pytest.fixture
def schema_seven(tmp_path):
    path = tmp_path / "schema-seven.db"
    with closing(connect(path)) as conn, conn:
        for migration in migrate.discover()[:7]:
            migrate._apply(conn, migration)
        conn.executescript("""
            INSERT INTO projects (id, title, created_at, updated_at) VALUES (7, 'Kite fair', 'first', 'last');
            INSERT INTO tasks (id, title, notes, status, parent_id, created_at, updated_at,
                               completed_at, project_id, today_on, legacy_id) VALUES
                (3, 'Cut stencils', 'Use card', 'inbox', NULL, 'first', 'last', NULL, 7, '2026-01-10', 81),
                (5, 'Fold sails', '', 'inbox', 3, 'first', 'last', NULL, 7, NULL, 82),
                (8, 'Gather twine', '', 'done', NULL, 'first', 'last', 'last', NULL, NULL, NULL);
            INSERT INTO task_history (task_id, timestamp, field, old_value, new_value)
                VALUES (3, 'last', 'status', 'waiting', 'inbox');
            INSERT INTO blocks (task_id, kind, body, position, created_at, updated_at)
                VALUES (5, 'note', 'Fold twice', 0, 'first', 'last');
        """)
    return path


def test_status_rebuild_preserves_tasks_and_appends_only_moves(schema_seven, tmp_path):
    db = tmp_path / "migrated.db"
    shutil.copyfile(schema_seven, db)
    tasks = ("SELECT id, title, notes, status, parent_id, project_id, created_at, updated_at, "
             "completed_at, today_on, legacy_id FROM tasks ORDER BY id")
    history = "SELECT id, task_id, timestamp, field, old_value, new_value FROM task_history ORDER BY id"
    with closing(connect(db)) as conn:
        assert migrate.schema_version(conn) == 7
        before = [dict(row) for row in conn.execute(tasks)]
        original_history = conn.execute(history).fetchall()
        schema = """SELECT name, sql FROM sqlite_schema WHERE
                    (type = 'index' AND tbl_name = 'tasks') OR name GLOB 'tasks_fts_*' AND type = 'trigger'
                    ORDER BY name"""
        indexes_and_triggers = conn.execute(schema).fetchall()
    through_eight = tmp_path / "through-eight"
    through_eight.mkdir()
    for migration in migrate.discover()[:8]:
        shutil.copyfile(migration.path, through_eight / migration.path.name)
    result = migrate.migrate(db, through_eight)
    assert result.applied == [8] and result.backup is not None
    with closing(connect(db)) as conn, conn:
        assert [dict(row) for row in conn.execute(tasks)] == [
            {**row, "status": "todo"} if row["status"] == "inbox" else row for row in before
        ]
        entries = conn.execute(history).fetchall()
        assert entries[:len(original_history)] == original_history
        assert [(e["task_id"], e["field"], e["old_value"], e["new_value"]) for e in entries[len(original_history):]] == [
            (3, "status", "inbox", "todo"), (5, "status", "inbox", "todo"),
        ]
        assert conn.execute(schema).fetchall() == indexes_and_triggers
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
        assert conn.execute("SELECT task_id FROM blocks WHERE body='Fold twice'").fetchone()[0] == 5
        match = "SELECT rowid FROM tasks_fts WHERE tasks_fts MATCH ?"
        assert conn.execute(match, ("stencils",)).fetchone()[0] == 3
        conn.execute("UPDATE tasks SET title='Cut pennants' WHERE id=3")
        assert conn.execute(match, ("pennants",)).fetchone()[0] == 3
        assert conn.execute(match, ("stencils",)).fetchall() == []
    assert migrate.migrate(db, through_eight) == migrate.MigrationResult([], 8, None)
    with closing(connect(db)) as conn:
        assert conn.execute(history).fetchall() == entries
