"""Upgrade a copy of an invented schema-eight fixture and compare every seeded row."""
from contextlib import closing
import shutil
import sqlite3

import pytest

from todo_v2 import migrate
from todo_v2.db import connect


@pytest.fixture
def schema_eight(tmp_path):
    source = tmp_path / "schema-eight.db"
    with closing(connect(source)) as conn:
        for migration in migrate.discover()[:8]:
            migrate._apply(conn, migration)
        conn.executescript("""
            INSERT INTO projects (id,title,created_at,updated_at) VALUES (1,'Kite atlas','a','b');
            INSERT INTO tasks (id,title,notes,status,parent_id,project_id,created_at,updated_at,
                               completed_at,today_on,legacy_id) VALUES
              (2,'Fold the sail','Pleat twice','done',NULL,1,'a','b','b','2026-03-15',72),
              (3,'Cut the spar','','planning',2,1,'a','a',NULL,NULL,NULL);
            INSERT INTO task_history (id,task_id,timestamp,field,old_value,new_value) VALUES
              (4,2,'b','status','waiting','done'), (9,3,'a','parent_id',NULL,'2');
            INSERT INTO blocks (task_id,kind,body,position,created_at,updated_at)
              VALUES (3,'note','Use the paper gauge',0,'a','b');
            INSERT INTO ideas (title,project_id,created_at,updated_at) VALUES ('Cloud reel',1,'a','a');
            INSERT INTO import_map VALUES ('tasks',72,'tasks',2);
        """)
    return source


def test_schema_eight_copy(schema_eight, tmp_path):
    db = tmp_path / "copy.db"
    shutil.copyfile(schema_eight, db)
    tables = ("projects", "tasks", "ideas", "blocks", "import_map", "task_history")
    with closing(connect(db)) as conn:
        queries = []
        for table in tables:
            columns = ", ".join(row["name"] for row in conn.execute(f"PRAGMA table_info({table})"))
            queries.append(f"SELECT {columns} FROM {table} ORDER BY rowid")
        before = [conn.execute(query).fetchall() for query in queries]
        assert all(before)

    through_nine = tmp_path / "through-nine"
    through_nine.mkdir()
    for migration in migrate.discover()[:9]:
        shutil.copyfile(migration.path, through_nine / migration.path.name)
    result = migrate.migrate(db, through_nine)
    assert result.applied == [9] and list(tmp_path.glob("*.bak")) == [result.backup]
    for original in (schema_eight, result.backup):
        with closing(connect(original)) as conn:
            assert migrate.schema_version(conn) == 8
            assert [conn.execute(query).fetchall() for query in queries] == before
    with closing(connect(db)) as conn:
        assert [conn.execute(query).fetchall() for query in queries] == before
        assert all(tuple(row) == (None, None) for row in conn.execute("SELECT agent, model FROM tasks"))
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
        for statement in ("UPDATE task_history SET old_value=NULL", "DELETE FROM task_history"):
            with pytest.raises(sqlite3.IntegrityError, match="append-only"):
                conn.execute(statement)
