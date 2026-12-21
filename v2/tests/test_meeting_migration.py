"""Migrate an invented schema-nine database and an independent copy with foreign keys enabled."""
from contextlib import closing
from pathlib import Path
import re
import shutil

from todo_v2 import meetings, migrate
from todo_v2.db import connect

LATEST = migrate.discover()[-1].version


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
        assert result.applied == list(range(10, LATEST + 1)) and result.schema_version == LATEST
        with closing(connect(result.backup, read_only=True)) as backup:
            assert migrate.schema_version(backup) == 9
            assert not backup.execute("SELECT 1 FROM sqlite_schema WHERE name='meetings'").fetchall()
        with closing(connect(db)) as conn:
            assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
            assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
            assert conn.execute("PRAGMA user_version").fetchone()[0] == LATEST
            assert tuple(conn.execute("SELECT id, title, created_at, updated_at FROM projects").fetchone()) == (
                1, "Paper studio", "a", "b")
            assert tuple(conn.execute("SELECT title, project_id, agent, model, created_at, updated_at FROM tasks").fetchone()) == (
                "Fold the sail", 1, "kite", "paper", "a", "b")
            assert conn.execute("SELECT id FROM meetings").fetchall() == []
            assert [row["name"] for row in conn.execute("PRAGMA index_info(meetings_range)")] == ["all_day", "start_at", "end_at"]
        reopened = migrate.migrate(db)
        assert reopened.applied == [] and reopened.schema_version == LATEST and reopened.backup is None


def test_meeting_sql_uses_explicit_columns():
    for path in (Path(meetings.__file__), migrate.MIGRATIONS_DIR / "0010_meetings.sql",
                 migrate.MIGRATIONS_DIR / "0011_meeting_hidden.sql"):
        assert not re.search(r"\b(?:SELECT\s+\*|RETURNING\b)", path.read_text(), re.IGNORECASE)


def test_hidden_schema_ten_upgrade_preserves_rows_and_defaults(tmp_path):
    db = tmp_path / "ten.db"
    with closing(connect(db)) as conn, conn:
        for migration in migrate.discover()[:10]:
            migrate._apply(conn, migration)
        conn.execute("INSERT INTO meetings (title, start_at, end_at, created_at, updated_at) "
                     "VALUES ('Paper workshop', '2040-01-10T15:00:00.000000Z', '2040-01-10T16:00:00.000000Z', 'a', 'b')")
    result = migrate.migrate(db)
    assert result.applied == list(range(11, LATEST + 1)) and result.schema_version == LATEST
    assert [m.version for m in migrate.discover()] == list(range(1, LATEST + 1)) and LATEST >= 11
    with closing(connect(result.backup, read_only=True)) as backup:
        assert migrate.schema_version(backup) == 10
        assert "hidden" not in [r["name"] for r in backup.execute("PRAGMA table_info(meetings)")]
    with closing(connect(db)) as conn:
        row = meetings.get(conn, 1)
        assert row.hidden is False
        assert (row.title, row.created_at, row.updated_at) == ("Paper workshop", "a", "b")
        assert conn.execute("PRAGMA user_version").fetchone()[0] == LATEST
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        hidden = next(r for r in conn.execute("PRAGMA table_info(meetings)") if r["name"] == "hidden")
        assert hidden["notnull"] == 1 and hidden["dflt_value"] == "0"
    assert migrate.migrate(db).applied == []
