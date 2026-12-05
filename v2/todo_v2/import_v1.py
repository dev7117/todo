"""Import personal records from a stable v1 SQLite snapshot into TODO_V2_DB."""
import argparse
from collections import Counter
from contextlib import closing, contextmanager, ExitStack
from itertools import chain
from pathlib import Path
import shutil
import sqlite3
from tempfile import TemporaryDirectory

from . import config, migrate
from .db import connect, now


def sidecar(path, suffix):
    return path.with_name(path.name + suffix)


def signature(path):
    info = path.stat()
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


@contextmanager
def open_snapshot(path):
    """Read the main file immutably, or read committed WAL frames from a private copy."""
    path = path.resolve(strict=True)
    wal = sidecar(path, "-wal")
    with ExitStack() as stack:
        mode = "mode=ro&immutable=1"
        if wal.exists():
            # Even a mode=ro WAL reader can create or modify the shared-memory index.
            # Let SQLite rebuild that index beside a private copy of the stable snapshot.
            before = signature(path), signature(wal)
            copy = Path(stack.enter_context(TemporaryDirectory())) / "snapshot.db"
            shutil.copyfile(path, copy)
            shutil.copyfile(wal, sidecar(copy, "-wal"))
            if before != (signature(path), signature(wal)):
                raise ValueError("Snapshot changed while copying its WAL")
            path = copy
            mode = "mode=ro"
        elif sidecar(path, "-journal").exists():
            raise ValueError("Snapshot has a rollback journal and may need recovery")
        conn = stack.enter_context(closing(sqlite3.connect(f"{path.as_uri()}?{mode}", uri=True)))
        conn.row_factory = sqlite3.Row
        conn.execute("BEGIN")
        yield conn


def check_destination(source, destination):
    # SQLite can write to any of the target's sidecars. Protect aliases and hard links too.
    suffixes = ("", "-wal", "-shm", "-journal")
    protected = [sidecar(source.resolve(), suffix) for suffix in suffixes]
    for suffix in suffixes:
        target = sidecar(destination.resolve(), suffix)
        for path in protected:
            if target.resolve() == path.resolve() or (target.exists() and path.exists() and target.samefile(path)):
                raise ValueError("Source and destination database files overlap")


def has_column(conn, table, column):
    return any(row["name"] == column for row in conn.execute(f"PRAGMA table_info({table})"))


class Importer:
    def __init__(self, source, dest, preview):
        self.source = source
        self.dest = dest
        self.preview = preview
        self.counts = Counter()
        self.personal_projects = set()
        mappings = dest.execute("SELECT source_kind, old_id, target_kind, new_id FROM import_map")
        self.mapping = {(kind, old): (target, new) for kind, old, target, new in mappings}

    def personal(self, row):
        return (row["area"] == "personal" and row["customer_id"] is None
                and ("project_id" not in row.keys() or row["project_id"] is None
                     or row["project_id"] in self.personal_projects))

    def candidates(self, kind, query):
        for row in self.source.execute(query):
            if self.personal(row):
                yield row
            else:
                self.counts[f"excluded work/customer {kind}"] += 1

    def record(self, source_kind, old, target_kind, new):
        self.dest.execute("INSERT INTO import_map (source_kind, old_id, target_kind, new_id) VALUES (?,?,?,?)",
                          (source_kind, old, target_kind, new))
        self.mapping[source_kind, old] = target_kind, new

    def require_personal(self, kind, row):
        # Guard each write path independently of the report's candidate selection.
        if not self.personal(row):
            raise ValueError(f"Refusing out-of-scope {kind} #{row['id']}")

    def entity(self, kind, row, target, sql, values):
        new = self.dest.execute(sql, values).lastrowid
        self.record(kind, row["id"], target, new)
        self.counts[target] += 1
        if self.preview:
            print(f"{kind} #{row['id']} -> {target}: {row['title']}")
        return new

    def project_id(self, row):
        if row["project_id"] is not None:
            return self.mapping["projects", row["project_id"]][1]
        return None

    def projects(self):
        for row in self.candidates("projects", """
            SELECT id, area, customer_id, name AS title, description, archived, created_at, updated_at
            FROM projects ORDER BY id
        """):
            self.require_personal("projects", row)
            self.personal_projects.add(row["id"])
            if ("projects", row["id"]) not in self.mapping:
                self.entity("projects", row, "projects", """
                    INSERT INTO projects (legacy_id,title,description,status,created_at,updated_at)
                    VALUES (?,?,?,?,?,?)
                """, (row["id"], row["title"], row["description"], "archived" if row["archived"] else "active",
                      row["created_at"], row["updated_at"]))

    def idea(self, kind, row, summary, status):
        return self.entity(kind, row, "ideas", """
            INSERT INTO ideas (legacy_id,title,summary,status,project_id,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?)
        """, (row["id"], row["title"], summary, status, self.project_id(row), row["created_at"], row["updated_at"]))

    def ideas(self):
        statuses = {"open": "seed", "promoted": "promoted", "dropped": "dropped"}
        for row in self.candidates("ideas", """
            SELECT id, area, customer_id, project_id, title, summary, status, created_at, updated_at
            FROM ideas ORDER BY id
        """):
            self.require_personal("ideas", row)
            if ("ideas", row["id"]) not in self.mapping:
                self.idea("ideas", row, row["summary"], statuses[row["status"]])
            self.blocks("idea_id", row["id"], "idea_id", self.mapping["ideas", row["id"]][1])

    def tasks(self, skip, to_idea):
        customer = "customer_id" if has_column(self.source, "tasks", "customer_id") else "NULL AS customer_id"
        attachments = {}
        if has_column(self.source, "attachments", "task_id"):
            attachments = dict(self.source.execute("SELECT task_id, count(*) FROM attachments GROUP BY task_id"))
        parents = []
        personal_tasks = set()
        stamp = now()
        for row in self.candidates("tasks", f"""
            SELECT id, area, {customer}, project_id, parent_id, title, notes, status, created_at,
                   updated_at, completed_at FROM tasks ORDER BY id
        """):
            self.require_personal("tasks", row)
            old = row["id"]
            personal_tasks.add(old)
            self.counts["skipped attachments"] += attachments.get(old, 0)
            if row["status"] in ("done", "cancelled"):
                self.counts["closed tasks"] += 1
                continue
            if old in skip:
                self.counts["skipped tasks"] += 1
                if self.preview:
                    print(f"skip task #{old}: {row['title']}")
                continue
            if ("tasks", old) not in self.mapping:
                if old in to_idea:
                    self.convert_task(row)
                else:
                    new = self.insert_task(row, stamp)
                    if row["parent_id"] is not None:
                        parents.append((new, row["parent_id"]))
            target, new = self.mapping["tasks", old]
            self.blocks("task_id", old, "task_id" if target == "tasks" else "idea_id", new)

        # All newly allocated task IDs are known, including parents sorted after a child.
        for child, old_parent in parents:
            parent = self.mapping.get(("tasks", old_parent))
            if old_parent in personal_tasks and parent and parent[0] == "tasks":
                self.dest.execute("UPDATE tasks SET parent_id=? WHERE id=?", (parent[1], child))

    def convert_task(self, row):
        new = self.idea("tasks", row, "", "seed")
        self.dest.execute("""
            INSERT INTO blocks (idea_id, kind, body, position, created_at, updated_at)
            VALUES (?, 'note', ?, 0, ?, ?)
        """, (new, row["notes"], row["created_at"], row["updated_at"]))
        self.counts["blocks"] += 1

    def insert_task(self, row, stamp):
        new = self.entity("tasks", row, "tasks", """
            INSERT INTO tasks (legacy_id,title,notes,status,project_id,created_at,updated_at,completed_at)
            VALUES (?,?,?,?,?,?,?,?)
        """, (row["id"], row["title"], row["notes"], row["status"], self.project_id(row),
              row["created_at"], row["updated_at"], row["completed_at"]))
        self.dest.execute("""
            INSERT INTO task_history (task_id,timestamp,field,new_value) VALUES (?,?,'create',?)
        """, (new, stamp, f"from v1 #{row['id']}"))
        return new

    def blocks(self, source_column, old_owner, target_column, new_owner):
        rows = self.source.execute(f"""
            SELECT id, kind, title, body, done, done_at, created_at, updated_at FROM blocks
            WHERE {source_column}=? AND person_id IS NULL ORDER BY position, id
        """, (old_owner,))
        pending = []
        for row in rows:
            mapped = self.mapping.get(("blocks", row["id"]))
            if mapped is None:
                pending.append(row)
            elif pending:
                anchor = self.dest.execute(
                    f"SELECT position FROM blocks WHERE {target_column}=? AND id=?", (new_owner, mapped[1])
                ).fetchone()
                if anchor is not None:
                    self.insert_blocks(target_column, new_owner, pending, anchor["position"])
                    pending.clear()
        if pending:
            self.insert_blocks(target_column, new_owner, pending)

    def insert_blocks(self, target_column, new_owner, pending, position=None):
        if position is None:
            position = self.dest.execute(
                f"SELECT coalesce(max(position)+1,0) FROM blocks WHERE {target_column}=?", (new_owner,)
            ).fetchone()[0]
        else:
            # Make room for a delta before its next mapped sibling. Moving the tail
            # backwards keeps the unique owner/position index valid throughout.
            tail = self.dest.execute(
                f"SELECT id FROM blocks WHERE {target_column}=? AND position>=? ORDER BY position DESC",
                (new_owner, position),
            ).fetchall()
            self.dest.executemany("UPDATE blocks SET position=position+? WHERE id=?",
                                  [(len(pending), item["id"]) for item in tail])
        for row in pending:
            title = row["title"].strip()
            body = (f"## {title}\n" if title else "") + row["body"]
            new = self.dest.execute(f"""
                INSERT INTO blocks ({target_column},kind,body,position,done,done_at,created_at,updated_at)
                VALUES (?,?,?,?,?,?,?,?)
            """, (new_owner, row["kind"], body, position, row["done"], row["done_at"],
                  row["created_at"], row["updated_at"])).lastrowid
            self.record("blocks", row["id"], "blocks", new)
            position += 1
            self.counts["blocks"] += 1


def run(source, destination, dry_run, skip, to_idea):
    check_destination(source, destination)
    with ExitStack() as stack:
        src = stack.enter_context(open_snapshot(source))
        if dry_run:
            # Exercise exactly the same constraints, maps and FTS triggers as apply.
            scratch = Path(stack.enter_context(TemporaryDirectory())) / "preview.db"
            if destination.exists():
                with open_snapshot(destination) as existing, closing(sqlite3.connect(scratch)) as copy:
                    existing.backup(copy)
            destination = scratch
        destination.parent.mkdir(parents=True, exist_ok=True)
        migrate.migrate(destination)
        with closing(connect(destination)) as dest, dest:
            dest.execute("BEGIN IMMEDIATE")
            importer = Importer(src, dest, dry_run)
            importer.projects()
            importer.tasks(skip, to_idea)
            importer.ideas()
        counts = importer.counts
        kinds = ("projects", "tasks", "ideas", "blocks")
        print(f"{'Would import' if dry_run else 'Imported'} {sum(counts[k] for k in kinds)}: "
              + ", ".join(f"{k}={counts[k]}" for k in kinds))
        for key in ("closed tasks", "skipped tasks", "skipped attachments", "excluded work/customer projects",
                    "excluded work/customer tasks", "excluded work/customer ideas"):
            print(f"{key}={counts[key]}")


def ids(value):
    try:
        return [int(part) for part in value.split(",")]
    except ValueError:
        raise argparse.ArgumentTypeError("expected comma-separated integer task IDs") from None


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--from", dest="source", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--apply", action="store_true")
    parser.add_argument("--skip", action="extend", type=ids, nargs="+", default=[], metavar="IDS",
                        help="v1 task IDs separated by spaces or commas")
    parser.add_argument("--to-idea", action="extend", type=ids, nargs="+", default=[], metavar="IDS",
                        help="v1 task IDs separated by spaces or commas")
    args = parser.parse_args(argv)
    skip = set(chain.from_iterable(args.skip))
    to_idea = set(chain.from_iterable(args.to_idea))
    if skip & to_idea:
        parser.error("--skip and --to-idea overlap")
    try:
        run(args.source, config.load().db_path, args.dry_run, skip, to_idea)
    except OSError:
        parser.exit(1, "Cannot access snapshot or destination database files\n")
    except (sqlite3.Error, ValueError) as exc:
        parser.exit(1, f"Import failed: {exc}\n")


if __name__ == "__main__":
    main()
