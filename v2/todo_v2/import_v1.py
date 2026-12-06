"""Import personal records from a single-file v1 SQLite snapshot into TODO_V2_DB.

Cutover step B2: stop v1, then use sqlite3 .backup or Connection.backup() on the
stopped database to create a container-readable snapshot under /data. Pass that
snapshot file to --from. The importer refuses directories and snapshots with SQLite sidecars.
"""
import argparse
from collections import Counter
from contextlib import closing, contextmanager, ExitStack
from itertools import chain
from os.path import lexists
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory

from . import config, migrate
from .db import connect, now


def sidecar(path, suffix):
    return path.with_name(path.name + suffix)


SIDECARS = ("-wal", "-shm", "-journal")
ENTITY_KINDS = ("projects", "tasks", "ideas")
EXCLUSION_REASONS = ("work area", "customer", "work project")
CLOSED_TASK_STATUSES = ("done", "cancelled")


@contextmanager
def open_snapshot(path):
    """Read a prebuilt single-file backup. Immutable SQLite reads ignore journals."""
    resolved = path.resolve()
    if not resolved.is_file() or any(
        lexists(sidecar(base, suffix)) for base in {path, resolved} for suffix in SIDECARS
    ):
        raise ValueError("Expected a single-file v1 snapshot. Make one first with sqlite3 .backup "
                         "or sqlite3.Connection.backup().")
    with closing(sqlite3.connect(f"{resolved.as_uri()}?mode=ro&immutable=1", uri=True)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("BEGIN")
        yield conn


def check_destination(source, destination):
    # SQLite can write to any of the target's sidecars. Protect aliases and hard links too.
    suffixes = ("", *SIDECARS)
    protected = [sidecar(source.resolve(), suffix) for suffix in suffixes]
    for suffix in suffixes:
        target = sidecar(destination.resolve(), suffix)
        for path in protected:
            if target.resolve() == path.resolve() or (target.exists() and path.exists() and target.samefile(path)):
                raise ValueError("Source and destination database files overlap")


def has_column(conn, table, column):
    return any(row["name"] == column for row in conn.execute(f"PRAGMA table_info({table})"))


def guard_existing(conn, dry_run, allow_existing):
    if allow_existing and not dry_run:
        return
    tables = {name for name, in conn.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
    unmapped = []
    for kind in ENTITY_KINDS:
        if kind not in tables:
            continue
        query = f"SELECT count(*) FROM {kind}"
        params = ()
        if "import_map" in tables:
            query += " WHERE id NOT IN (SELECT new_id FROM import_map WHERE target_kind=?)"
            params = (kind,)
        count = conn.execute(query, params).fetchone()[0]
        if count:
            unmapped.append(f"{kind}={count}")
    if unmapped:
        message = f"Destination has unmapped records ({', '.join(unmapped)}). Apply requires --allow-existing."
        if not dry_run:
            raise ValueError(message)
        print(f"Warning: {message}", file=sys.stderr)


class Importer:
    def __init__(self, source, dest, preview):
        self.source = source
        self.dest = dest
        self.preview = preview
        self.counts = Counter()
        self.exclusions = Counter()
        self.source_projects = {row["id"]: row for row in source.execute("SELECT id, area, customer_id FROM projects")}
        mappings = dest.execute("SELECT source_kind, old_id, target_kind, new_id FROM import_map")
        self.mapping = {(kind, old): (target, new) for kind, old, target, new in mappings}

    def exclusion_reason(self, row):
        # First match wins, so work-area counts include work rows that also have a customer.
        if row["area"] != "personal":
            return "work area"
        if row["customer_id"] is not None:
            return "customer"
        if "project_id" in row.keys() and row["project_id"] is not None:
            project = self.source_projects.get(row["project_id"])
            if project is None:
                raise ValueError(f"Missing v1 project #{row['project_id']} referenced by row #{row['id']}")
            if project["customer_id"] is not None:
                return "customer"
            if project["area"] != "personal":
                return "work project"
        return None

    def candidates(self, kind, query):
        for row in self.source.execute(query):
            reason = self.exclusion_reason(row)
            if reason is None:
                yield row
                continue
            if kind == "projects":
                closed = row["archived"]
            elif kind == "tasks":
                closed = row["status"] in CLOSED_TASK_STATUSES
            else:
                closed = row["status"] in ("promoted", "dropped")
            self.exclusions[kind, reason, "closed" if closed else "open"] += 1

    def record(self, source_kind, old, target_kind, new):
        self.dest.execute("INSERT INTO import_map (source_kind, old_id, target_kind, new_id) VALUES (?,?,?,?)",
                          (source_kind, old, target_kind, new))
        self.mapping[source_kind, old] = target_kind, new

    def require_personal(self, kind, row):
        # Guard each write path independently of the report's candidate selection.
        if self.exclusion_reason(row) is not None:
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
            if row["status"] not in statuses:
                raise ValueError(f"Unknown v1 idea status {row['status']!r} for idea #{row['id']}")
            if ("ideas", row["id"]) not in self.mapping:
                self.idea("ideas", row, row["summary"], statuses[row["status"]])
            self.blocks("idea_id", row["id"], "idea_id", self.mapping["ideas", row["id"]][1])

    def validate_task_options(self, tasks, skip, to_idea):
        eligible = {old for old, row in tasks.items() if row["status"] not in CLOSED_TASK_STATUSES}
        errors = []
        for flag, selected in (("--skip", skip), ("--to-idea", to_idea)):
            invalid = selected - eligible
            if invalid:
                errors.append(f"{flag}: {', '.join(map(str, sorted(invalid)))}")
        if errors:
            raise ValueError("Expected open personal task IDs without a customer. Invalid " + "; ".join(errors))
        for old in sorted(to_idea):
            mapped = self.mapping.get(("tasks", old))
            if mapped:
                print(f"Warning: --to-idea task #{old} already imported into {mapped[0]}.", file=sys.stderr)

    def tasks(self, skip, to_idea):
        customer = "t.customer_id" if has_column(self.source, "tasks", "customer_id") else "NULL AS customer_id"
        attachments = {}
        if has_column(self.source, "attachments", "task_id"):
            attachments = dict(self.source.execute("SELECT task_id, count(*) FROM attachments GROUP BY task_id"))
        candidates = self.candidates("tasks", f"""
            SELECT t.id, t.area, {customer}, t.project_id, t.parent_id, t.title, t.notes, t.status, t.created_at,
                   t.updated_at, t.completed_at,
                   (p.id IS NOT NULL AND p.project_id IS NOT t.project_id) AS parent_project_differs
            FROM tasks t LEFT JOIN tasks p ON p.id=t.parent_id ORDER BY t.id
        """)
        tasks = {row["id"]: row for row in candidates}
        self.validate_task_options(tasks, skip, to_idea)
        children = []
        stamp = now()
        for old, row in tasks.items():
            self.require_personal("tasks", row)
            if self.preview and row["parent_project_differs"]:
                print(f"Task #{old} has a different project from parent #{row['parent_id']}.")
            self.counts["skipped attachments"] += attachments.get(old, 0)
            if row["status"] in CLOSED_TASK_STATUSES:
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
                        children.append((new, row))
            target, new = self.mapping["tasks", old]
            self.blocks("task_id", old, "task_id" if target == "tasks" else "idea_id", new)

        # Resolve the parent after every new task/idea ID is known. Only new children
        # receive links, so a later delta preserves edits made to existing v2 tasks.
        for new, child in children:
            old_parent = child["parent_id"]
            parent = tasks.get(old_parent)
            if parent is None:
                reason = "outside the import scope"
            elif parent["status"] in CLOSED_TASK_STATUSES:
                reason = "closed"
            elif old_parent in skip:
                reason = "skipped"
            else:
                kind, mapped_parent = self.mapping["tasks", old_parent]
                if kind == "tasks":
                    self.dest.execute("UPDATE tasks SET parent_id=? WHERE id=?", (mapped_parent, new))
                    continue
                reason = "converted to an idea"
            if self.preview:
                print(f"Task #{child['id']} becomes top-level because parent #{old_parent} is {reason}.")

    def convert_task(self, row):
        new = self.idea("tasks", row, "", "seed")
        self.dest.execute("""
            INSERT INTO blocks (idea_id, kind, body, position, created_at, updated_at)
            VALUES (?, 'note', ?, 0, ?, ?)
        """, (new, row["notes"], row["created_at"], row["updated_at"]))
        self.counts["blocks"] += 1

    def insert_task(self, row, stamp):
        status = "todo" if row["status"] == "inbox" else row["status"]
        new = self.entity("tasks", row, "tasks", """
            INSERT INTO tasks (legacy_id,title,notes,status,project_id,created_at,updated_at,completed_at)
            VALUES (?,?,?,?,?,?,?,?)
        """, (row["id"], row["title"], row["notes"], status, self.project_id(row),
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
            # Only subtasks carry completion in v2. Older v1 rows may lack the
            # completion time, so use the block's own last update as a fallback.
            done = row["kind"] == "subtask" and row["done"]
            done_at = (row["done_at"] or row["updated_at"]) if done else None
            new = self.dest.execute(f"""
                INSERT INTO blocks ({target_column},kind,body,position,done,done_at,created_at,updated_at)
                VALUES (?,?,?,?,?,?,?,?)
            """, (new_owner, row["kind"], body, position, done, done_at,
                  row["created_at"], row["updated_at"])).lastrowid
            self.record("blocks", row["id"], "blocks", new)
            position += 1
            self.counts["blocks"] += 1


def run(source, destination, dry_run, skip, to_idea, allow_existing=False):
    check_destination(source, destination)
    with ExitStack() as stack:
        src = stack.enter_context(open_snapshot(source))
        if dry_run:
            # Exercise exactly the same constraints, maps and FTS triggers as apply.
            scratch = Path(stack.enter_context(TemporaryDirectory())) / "preview.db"
            if destination.exists():
                # The v2 database can be live. Its backup must include committed WAL frames.
                uri = f"{destination.resolve().as_uri()}?mode=ro"
                with closing(sqlite3.connect(uri, uri=True)) as existing, closing(sqlite3.connect(scratch)) as copy:
                    existing.backup(copy)
            destination = scratch
        elif destination.exists() and not allow_existing:
            # Refuse before migrating a populated older database. The check below
            # also covers current schemas and runs under the import's write lock.
            uri = f"{destination.resolve().as_uri()}?mode=ro"
            with closing(sqlite3.connect(uri, uri=True)) as existing:
                if migrate.schema_version(existing) < migrate.discover()[-1].version:
                    guard_existing(existing, dry_run, allow_existing)
        destination.parent.mkdir(parents=True, exist_ok=True)
        migrate.migrate(destination)
        with closing(connect(destination)) as dest, dest:
            dest.execute("BEGIN IMMEDIATE")
            guard_existing(dest, dry_run, allow_existing)
            importer = Importer(src, dest, dry_run)
            importer.projects()
            importer.tasks(skip, to_idea)
            importer.ideas()
        counts = importer.counts
        kinds = ("projects", "tasks", "ideas", "blocks")
        print(f"{'Would import' if dry_run else 'Imported'} {sum(counts[k] for k in kinds)}: "
              + ", ".join(f"{k}={counts[k]}" for k in kinds))
        for key in ("closed tasks", "skipped tasks", "skipped attachments"):
            print(f"{key}={counts[key]}")
        for kind in ENTITY_KINDS:
            total = 0
            for reason in EXCLUSION_REASONS:
                opened = importer.exclusions[kind, reason, "open"]
                closed = importer.exclusions[kind, reason, "closed"]
                total += opened + closed
                print(f"excluded {kind}: {reason}: open={opened} closed={closed}")
            print(f"excluded work/customer {kind}={total}")


def ids(value):
    result = []
    for part in value.split(","):
        try:
            result.append(int(part))
        except ValueError:
            raise argparse.ArgumentTypeError(f"invalid task ID {part!r}; expected an integer") from None
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--from", dest="source", type=Path, required=True,
                        help="single-file v1 snapshot made beforehand with sqlite3 .backup or Connection.backup()")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--apply", action="store_true")
    parser.add_argument("--skip", action="extend", type=ids, nargs="+", default=[], metavar="IDS",
                        help="v1 task IDs separated by spaces or commas")
    parser.add_argument("--to-idea", action="extend", type=ids, nargs="+", default=[], metavar="IDS",
                        help="v1 task IDs separated by spaces or commas")
    parser.add_argument("--allow-existing", action="store_true",
                        help="allow apply alongside existing unmapped v2 projects, tasks or ideas")
    args = parser.parse_args(argv)
    skip = set(chain.from_iterable(args.skip))
    to_idea = set(chain.from_iterable(args.to_idea))
    if skip & to_idea:
        parser.error(f"--skip and --to-idea overlap: {sorted(skip & to_idea)}")
    try:
        run(args.source, config.load().db_path, args.dry_run, skip, to_idea, args.allow_existing)
    except OSError:
        parser.exit(1, "Cannot access snapshot or destination database files\n")
    except (sqlite3.Error, ValueError) as exc:
        parser.exit(1, f"Import failed: {exc}\n")


if __name__ == "__main__":
    main()
