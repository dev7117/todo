"""Only synthesized snapshots enter the importer in these tests."""
from contextlib import closing
import hashlib
from pathlib import Path
import sqlite3
from unittest.mock import call, patch

import pytest
from fastapi.testclient import TestClient

from todo_v2 import config
from todo_v2.app import create_app
from todo_v2 import import_v1 as cli
from todo_v2 import migrate


@pytest.fixture
def databases(tmp_path, monkeypatch):
    directory = tmp_path / "legacy"
    directory.mkdir()
    source = directory / "invented #1?.db"
    with closing(sqlite3.connect(":memory:")) as conn, closing(sqlite3.connect(source)) as snapshot:
        conn.executescript((Path(__file__).parent / "fixtures" / "import-v1.sql").read_text())
        conn.backup(snapshot)
    dest = tmp_path / "v2.db"
    monkeypatch.setenv("TODO_V2_DB", str(dest))
    return source, dest


def invoke(source, mode, *extra):
    cli.main(["--from", str(source), mode, "--skip", "21", "--to-idea", "22", *extra])


def fingerprint(source):
    return {p.name: (hashlib.sha256(p.read_bytes()).digest(), p.stat().st_mtime_ns)
            for p in source.parent.iterdir()}


def rows(conn, sql):
    return conn.execute(sql).fetchall()


def test_dry_run_counts_and_source_checksum(databases, capsys):
    source, dest = databases
    before = fingerprint(source)
    invoke(source, "--dry-run")
    out = capsys.readouterr().out
    assert "Would import 13: projects=2, tasks=2, ideas=4, blocks=5" in out
    for count in ("closed tasks=2", "skipped attachments=4", "skipped tasks=1",
                  "excluded work/customer projects=2", "excluded work/customer tasks=3",
                  "excluded work/customer ideas=3"):
        assert count in out
    assert "tasks #22 -> ideas: Sketch chore" in out and "skip task #21: Skip chore" in out
    assert "Work ticket" not in out and "Customer sketch" not in out
    assert not dest.exists() and fingerprint(source) == before
    invoke(source, "--apply")
    assert fingerprint(source) == before
    assert len(before) == 1
    assert "Personal shelf" not in capsys.readouterr().out
    with cli.open_snapshot(source) as conn, pytest.raises(sqlite3.OperationalError, match="readonly"):
        conn.execute("DELETE FROM projects")
    assert fingerprint(source) == before


def test_immutable_backup_in_read_only_directory(databases):
    source, dest = databases
    source.chmod(0o444)
    source.parent.chmod(0o555)
    try:
        before = fingerprint(source)
        assert set(before) == {source.name}
        immutable_open = call(f"{source.resolve().as_uri()}?mode=ro&immutable=1", uri=True)
        for mode in ("--dry-run", "--apply"):
            with patch.object(sqlite3, "connect", wraps=sqlite3.connect) as connect:
                invoke(source, mode)
            assert immutable_open in connect.call_args_list
            assert fingerprint(source) == before
        with closing(sqlite3.connect(dest)) as conn:
            assert rows(conn, "SELECT count(*) FROM tasks") == [(2,)]
    finally:
        source.parent.chmod(0o755)
        source.chmod(0o644)


@pytest.mark.parametrize("suffix", ["-wal", "-shm", "-journal"])
def test_refuses_source_sidecars_before_opening_sqlite(databases, capsys, suffix):
    source, dest = databases
    cli.sidecar(source, suffix).touch()
    before = fingerprint(source)
    for mode in ("--dry-run", "--apply"):
        with patch.object(sqlite3, "connect") as connect, pytest.raises(SystemExit) as failure:
            invoke(source, mode)
        assert failure.value.code == 1
        assert "Make one first with sqlite3 .backup or sqlite3.Connection.backup()" in capsys.readouterr().err
        connect.assert_not_called()
        assert not dest.exists() and fingerprint(source) == before


def test_mapping_parents_blocks_today_and_history(databases):
    source, dest = databases
    invoke(source, "--apply")
    with closing(sqlite3.connect(dest)) as conn:
        assert rows(conn, "SELECT legacy_id,title,status,description FROM projects ORDER BY legacy_id") == [
            (10,"Personal shelf","active","Project description"), (11,"Empty shelf","archived","Project description")]
        assert rows(conn, """
            SELECT t.legacy_id,t.title,t.notes,t.status,p.legacy_id,parent.legacy_id,t.today_on,
                   t.created_at,t.updated_at,t.completed_at FROM tasks t JOIN projects p ON p.id=t.project_id
            LEFT JOIN tasks parent ON parent.id=t.parent_id ORDER BY t.legacy_id
        """) == [(10,"Child chore","Child notes","todo",10,20,None,"2026-01-01","2026-02-02",None),
                 (20,"Parent chore","Parent notes","waiting",10,None,None,"2026-01-01","2026-02-02","2026-01-03")]
        assert rows(conn, "SELECT legacy_id FROM tasks ORDER BY legacy_id") == [(10,), (20,)]
        assert rows(conn, """
            SELECT t.legacy_id,h.field,h.new_value FROM task_history h JOIN tasks t ON t.id=h.task_id
            ORDER BY t.legacy_id
        """) == [(10,"create","from v1 #10"), (20,"create","from v1 #20")]
        assert rows(conn, """
            SELECT m.source_kind,m.old_id,i.legacy_id,i.title,i.status,p.legacy_id,i.summary
            FROM import_map m JOIN ideas i ON m.target_kind='ideas' AND m.new_id=i.id
            LEFT JOIN projects p ON p.id=i.project_id ORDER BY i.title
        """) == [("ideas",24,24,"Dropped sketch","dropped",None,"Idea summary"),
                 ("ideas",23,23,"Promoted sketch","promoted",None,"Idea summary"),
                 ("ideas",22,22,"Seed sketch","seed",10,"Idea summary"),
                 ("tasks",22,22,"Sketch chore","seed",10,"")]
        assert rows(conn, """
            SELECT t.legacy_id,b.position,b.kind,b.body,b.done,b.done_at FROM blocks b
            JOIN tasks t ON b.task_id=t.id ORDER BY b.position
        """) == [(10,0,"note","Gather brushes",0,None), (10,1,"subtask","## Polish\nFinish coat",1,"2026-01-31")]
        assert rows(conn, """
            SELECT i.title,b.position,b.body FROM blocks b JOIN ideas i ON b.idea_id=i.id ORDER BY i.title,b.position
        """) == [("Seed sketch",0,"## Diagram\nDraw circles"), ("Sketch chore",0,"Sketch notes"),
                 ("Sketch chore",1,"Sketch block")]
        assert rows(conn, "SELECT count(*) FROM sqlite_master WHERE name='attachments'") == [(0,)]
        assert rows(conn, "PRAGMA foreign_key_check") == []
        assert rows(conn, "SELECT count(*) FROM blocks_fts WHERE blocks_fts MATCH 'Polish'") == [(1,)]


def test_idempotent_apply_and_delta(databases, capsys):
    source, dest = databases
    migrate.migrate(dest)
    # Keep v2 open so the first apply leaves its committed import map in the WAL.
    with closing(sqlite3.connect(dest)) as reader:
        reader.execute("SELECT count(*) FROM import_map").fetchone()
        invoke(source, "--apply")
        capsys.readouterr()
        invoke(source, "--dry-run")
        assert "Would import 0:" in capsys.readouterr().out
        before = list(reader.iterdump())
        assert rows(reader, "SELECT source_kind,target_kind,count(*) FROM import_map GROUP BY 1,2 ORDER BY 1,2") == [
            ("blocks","blocks",4), ("ideas","ideas",3), ("projects","projects",2), ("tasks","ideas",1), ("tasks","tasks",2)]
    invoke(source, "--apply")
    assert "Imported 0:" in capsys.readouterr().out
    with closing(sqlite3.connect(dest)) as conn:
        assert list(conn.iterdump()) == before
    with closing(sqlite3.connect(source)) as conn, conn:
        conn.execute("INSERT INTO tasks (title,status,area,project_id,parent_id) VALUES ('Delta chore','inbox','personal',10,20)")
        conn.execute("INSERT INTO blocks (task_id,position,body) VALUES (22,5.5,'Later note'),(10,1.5,'Middle note')")
    # Conversion is sticky even if a later invocation omits --to-idea.
    cli.main(["--from", str(source), "--apply", "--skip", "21"])
    assert "Imported 3: projects=0, tasks=1, ideas=0, blocks=2" in capsys.readouterr().out
    with closing(sqlite3.connect(dest)) as conn:
        assert rows(conn, """
            SELECT p.legacy_id, parent.legacy_id, child.status FROM tasks child JOIN projects p ON p.id=child.project_id
            JOIN tasks parent ON parent.id=child.parent_id WHERE child.title='Delta chore'
        """) == [(10,20,"todo")]
        assert rows(conn, "SELECT i.title FROM ideas i JOIN blocks b ON b.idea_id=i.id WHERE b.body='Later note'") == [
            ("Sketch chore",)]
        assert rows(conn, """
            SELECT b.position,b.body FROM blocks b JOIN tasks t ON t.id=b.task_id
            WHERE t.legacy_id=10 ORDER BY b.position
        """) == [(0, "Gather brushes"), (1, "Middle note"), (2, "## Polish\nFinish coat")]


@pytest.mark.parametrize("task", [25,26,27,28])
def test_scope_guard_rolls_back_attempted_work_write(databases, monkeypatch, task, capsys):
    source, dest = databases
    migrate.migrate(dest)
    with closing(sqlite3.connect(source)) as conn, conn:
        conn.execute("ALTER TABLE tasks ADD COLUMN customer_id INTEGER")
        conn.execute("INSERT INTO tasks (id,title,status,area,customer_id) VALUES (28,'Customer chore','todo','personal',99)")
    select = cli.Importer.candidates
    def leak_candidate(self, kind, query):
        yield from select(self, kind, query)
        if kind == "tasks":
            yield next(row for row in self.source.execute(query) if row["id"] == task)
    monkeypatch.setattr(cli.Importer, "candidates", leak_candidate)
    with pytest.raises(SystemExit):
        invoke(source, "--apply")
    assert "Refusing out-of-scope" in capsys.readouterr().err
    with closing(sqlite3.connect(dest)) as conn:
        for table in ("projects","tasks","ideas","blocks","task_history","import_map"):
            assert rows(conn, f"SELECT count(*) FROM {table}") == [(0,)]


def test_refuses_source_and_sidecar_aliases(databases, monkeypatch, capsys):
    source, dest = databases
    dest.hardlink_to(source)
    before = fingerprint(source)
    for alias in (source, dest, cli.sidecar(source, "-wal")):
        monkeypatch.setenv("TODO_V2_DB", str(alias))
        with pytest.raises(SystemExit):
            invoke(source, "--apply")
        assert "overlap" in capsys.readouterr().err
    assert fingerprint(source) == before


@pytest.mark.parametrize("kind", ["projects", "tasks", "ideas"])
def test_unmapped_destination_requires_opt_in(databases, capsys, kind):
    source, dest = databases
    invoke(source, "--apply")
    with closing(sqlite3.connect(dest)) as conn, conn:
        conn.execute(f"INSERT INTO {kind} (title,created_at,updated_at) VALUES ('Local record','first','last')")
    with closing(sqlite3.connect(source)) as conn, conn:
        conn.execute("INSERT INTO tasks (title,status,area) VALUES ('Extra chore','todo','personal')")
    capsys.readouterr()
    invoke(source, "--dry-run")
    preview = capsys.readouterr()
    assert "Would import 1:" in preview.out
    assert f"Warning: Destination has unmapped records ({kind}=1)" in preview.err
    with pytest.raises(SystemExit):
        invoke(source, "--apply")
    assert "--allow-existing" in capsys.readouterr().err
    with closing(sqlite3.connect(dest)) as conn:
        assert rows(conn, "SELECT count(*) FROM tasks WHERE title='Extra chore'") == [(0,)]
    invoke(source, "--apply", "--allow-existing")
    assert "Imported 1:" in capsys.readouterr().out
    with closing(sqlite3.connect(dest)) as conn:
        assert rows(conn, f"SELECT count(*) FROM {kind} WHERE title='Local record'") == [(1,)]


@pytest.mark.parametrize("mode", ["--dry-run", "--apply"])
def test_task_options_only_accept_open_personal_ids(databases, capsys, mode):
    source, dest = databases
    migrate.migrate(dest)
    with pytest.raises(SystemExit):
        cli.main(["--from", str(source), mode, "--skip", "23,25,90", "--to-idea", "24,26,27,91"])
    err = capsys.readouterr().err
    assert "--skip: 23, 25, 90" in err
    assert "--to-idea: 24, 26, 27, 91" in err
    with pytest.raises(SystemExit):
        cli.main(["--from", str(source), mode, "--to-idea", "2x"])
    assert "invalid task ID '2x'" in capsys.readouterr().err
    with closing(sqlite3.connect(dest)) as conn:
        for kind in ("projects", "tasks", "ideas", "import_map"):
            assert rows(conn, f"SELECT count(*) FROM {kind}") == [(0,)]


def test_to_idea_warns_for_both_previously_imported_kinds(databases, capsys):
    source, _ = databases
    invoke(source, "--apply")
    capsys.readouterr()
    for mode in ("--dry-run", "--apply"):
        invoke(source, mode, "--to-idea", "10")
        output = capsys.readouterr()
        assert "--to-idea task #10 already imported into tasks" in output.err
        assert "--to-idea task #22 already imported into ideas" in output.err
        assert "projects=0, tasks=0, ideas=0, blocks=0" in output.out


def test_exclusion_reason_and_status_totals(databases, capsys):
    source, _ = databases
    with closing(sqlite3.connect(source)) as conn, conn:
        conn.execute("ALTER TABLE tasks ADD COLUMN customer_id INTEGER")
        conn.executemany("""
            INSERT INTO tasks (title,status,area,project_id,customer_id) VALUES ('Excluded chore',?,?,?,?)
        """, [("done","work",13,99), ("cancelled","personal",None,99), ("done","personal",12,None)])
        conn.execute("UPDATE projects SET archived=1 WHERE id=13")
        conn.execute("UPDATE ideas SET status='dropped' WHERE id=25")
    invoke(source, "--dry-run")
    lines = capsys.readouterr().out.splitlines()
    # Each row contributes to precisely one cell even when several reasons match.
    expected = {
        "projects": [(1,0), (0,1), (0,0)],
        "tasks": [(1,1), (1,1), (1,1)],
        "ideas": [(0,1), (2,0), (0,0)],
    }
    for kind, counts in expected.items():
        total = 0
        for reason, (opened, closed) in zip(("work area", "customer", "work project"), counts):
            assert f"excluded {kind}: {reason}: open={opened} closed={closed}" in lines
            total += opened + closed
        assert f"excluded work/customer {kind}={total}" in lines


def test_parent_outcomes_and_project_differences_are_preview_only(databases, capsys):
    source, dest = databases
    with closing(sqlite3.connect(source)) as conn, conn:
        conn.executemany("""
            INSERT INTO tasks (id,title,status,area,project_id,parent_id)
            VALUES (?,'Extra child','todo','personal',11,?)
        """, [(40,23), (41,21), (42,22), (43,20)])
    invoke(source, "--dry-run")
    output = capsys.readouterr()
    for child, parent, reason in [(40,23,"closed"), (41,21,"skipped"), (42,22,"converted to an idea")]:
        assert f"Task #{child} becomes top-level because parent #{parent} is {reason}." in output.out
    assert "Task #43 has a different project from parent #20." in output.out
    assert output.err == ""
    invoke(source, "--apply")
    applied = capsys.readouterr()
    assert "parent #" not in applied.out + applied.err
    with closing(sqlite3.connect(dest)) as conn:
        assert rows(conn, """
            SELECT t.legacy_id,p.legacy_id,project.legacy_id FROM tasks t
            LEFT JOIN tasks p ON p.id=t.parent_id JOIN projects project ON project.id=t.project_id
            WHERE t.legacy_id>=40 ORDER BY t.legacy_id
        """) == [(40,None,11), (41,None,11), (42,None,11), (43,20,11)]


def test_done_block_without_timestamp_uses_last_update(databases):
    source, dest = databases
    with closing(sqlite3.connect(source)) as conn, conn:
        conn.execute("UPDATE blocks SET done=1,done_at=NULL WHERE id IN (31,32)")
    invoke(source, "--apply")
    with closing(sqlite3.connect(dest)) as conn:
        assert rows(conn, "SELECT done_at,updated_at FROM blocks WHERE done=1") == [("2026-02-02","2026-02-02")]
        assert rows(conn, "SELECT DISTINCT done,done_at FROM blocks WHERE kind='note'") == [(0,None)]


@pytest.mark.parametrize("mode", ["--dry-run", "--apply"])
def test_unknown_idea_status_names_source_id(databases, capsys, mode):
    source, _ = databases
    with closing(sqlite3.connect(source)) as conn, conn:
        conn.execute("UPDATE ideas SET status='unexpected' WHERE id=22")
    with pytest.raises(SystemExit):
        invoke(source, mode)
    assert "Unknown v1 idea status 'unexpected' for idea #22" in capsys.readouterr().err


@pytest.mark.parametrize("version", [6, 7])
def test_refusal_precedes_migration_of_populated_destination(databases, capsys, version):
    source, dest = databases
    with closing(sqlite3.connect(dest)) as conn:
        for migration in migrate.discover()[:version]:
            migrate._apply(conn, migration)
        conn.execute("INSERT INTO tasks (title,created_at,updated_at) VALUES ('Local chore','first','last')")
        conn.commit()
    with pytest.raises(SystemExit):
        invoke(source, "--apply")
    assert "--allow-existing" in capsys.readouterr().err
    with closing(sqlite3.connect(dest)) as conn:
        assert migrate.schema_version(conn) == version
        assert rows(conn, "SELECT count(*) FROM tasks") == [(1,)]
    assert not list(dest.parent.glob("*.bak"))


def test_task_api_and_history_omit_legacy_id(databases):
    source, dest = databases
    invoke(source, "--apply")
    with closing(sqlite3.connect(dest)) as conn:
        task, project = rows(conn, "SELECT id,project_id FROM tasks WHERE legacy_id=10")[0]
    with TestClient(create_app(config.load())) as client:
        def checked(response):
            response.raise_for_status()
            return response.json()

        listed = checked(client.get("/api/tasks"))
        assert len(listed) == 2 and all("legacy_id" not in row for row in listed)
        changed = checked(client.patch(f"/api/tasks/{task}", json={"today": True}))
        assert changed["id"] == task and "legacy_id" not in changed
        assert checked(client.get("/api/tasks/today")) == [changed]
        nested = checked(client.get(f"/api/projects/{project}"))["tasks"]
        assert changed in nested and all("legacy_id" not in row for row in nested)
        history = checked(client.get(f"/api/tasks/{task}/history"))
        assert history[0]["new_value"] == "from v1 #10"
        assert "legacy_id" not in str(history)
        created = checked(client.post("/api/tasks", json={"title": "New chore"}))
        assert "legacy_id" not in created
        history = checked(client.get(f"/api/tasks/{created['id']}/history"))
        assert "legacy_id" not in str(history)
