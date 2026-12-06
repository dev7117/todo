"""Migrate an invented schema-nine database and an independent copy with foreign keys enabled."""
from contextlib import closing
from pathlib import Path
import re
import shutil

from todo_v2 import meetings, migrate
from todo_v2.db import connect


def test_meetings_schema_nine_upgrade_and_reopen(tmp_path):
    source = tmp_path / "nine.db"
    with closing(connect(source)) as conn, conn:
        for migration in migrate.discover()[:9]:
            migrate._apply(conn, migration)
        conn.execute("INSERT INTO projects (id, title, created_at, updated_at) VALUES (1, 'Paper studio', 'a', 'b')")
        conn.execute("INSERT INTO tasks (title, project_id, agent, model, created_at, updated_at) "
                     "VALUES ('Fold the sail', 1, 'kite', 'paper', 'a', 'b')")
    copy = tmp_path / "nine-copy.db"
    shutil.copyfile(source, copy)
    for db in (source, copy):
        result = migrate.migrate(db)
        assert result.applied == [10] and result.schema_version == 10
        with closing(connect(result.backup, read_only=True)) as backup:
            assert migrate.schema_version(backup) == 9
            assert not backup.execute("SELECT 1 FROM sqlite_schema WHERE name='meetings'").fetchall()
        with closing(connect(db)) as conn:
            assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
            assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
            assert conn.execute("PRAGMA user_version").fetchone()[0] == 10
            assert tuple(conn.execute("SELECT id, title, created_at, updated_at FROM projects").fetchone()) == (
                1, "Paper studio", "a", "b")
            assert tuple(conn.execute("SELECT title, project_id, agent, model, created_at, updated_at FROM tasks").fetchone()) == (
                "Fold the sail", 1, "kite", "paper", "a", "b")
            assert conn.execute("SELECT id FROM meetings").fetchall() == []
            assert [row["name"] for row in conn.execute("PRAGMA index_info(meetings_range)")] == ["all_day", "start_at", "end_at"]
        reopened = migrate.migrate(db)
        assert reopened.applied == [] and reopened.schema_version == 10 and reopened.backup is None


def test_meeting_sql_uses_explicit_columns():
    for path in (Path(meetings.__file__), migrate.MIGRATIONS_DIR / "0010_meetings.sql"):
        assert not re.search(r"\b(?:SELECT\s+\*|RETURNING\b)", path.read_text(), re.IGNORECASE)
