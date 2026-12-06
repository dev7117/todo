-- foreign_keys=OFF
CREATE TABLE tasks_new (
    id           INTEGER PRIMARY KEY,
    title        TEXT NOT NULL CHECK (length(trim(title)) > 0),
    notes        TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL DEFAULT 'todo'
                 CHECK (status IN ('todo', 'planning', 'in_progress', 'waiting', 'done', 'cancelled')),
    parent_id    INTEGER REFERENCES tasks_new(id) CHECK (parent_id != id),
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    completed_at TEXT,
    project_id   INTEGER REFERENCES projects(id) ON DELETE SET NULL,
    today_on     TEXT,
    legacy_id    INTEGER
);

INSERT INTO tasks_new (id, title, notes, status, parent_id, created_at, updated_at, completed_at, project_id, today_on, legacy_id)
SELECT id, title, notes, CASE status WHEN 'inbox' THEN 'todo' ELSE status END,
       parent_id, created_at, updated_at, completed_at, project_id, today_on, legacy_id
FROM tasks;
INSERT INTO task_history (task_id, timestamp, field, old_value, new_value)
SELECT id, strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'), 'status', 'inbox', 'todo'
FROM tasks WHERE status = 'inbox';

DROP TABLE tasks;
ALTER TABLE tasks_new RENAME TO tasks;
CREATE INDEX tasks_parent_id ON tasks(parent_id);
CREATE INDEX tasks_project_id ON tasks(project_id);
CREATE INDEX tasks_today_on ON tasks(today_on);

CREATE TRIGGER tasks_fts_insert AFTER INSERT ON tasks BEGIN
    INSERT INTO tasks_fts(rowid, title, notes) VALUES (new.id, new.title, new.notes);
END;
CREATE TRIGGER tasks_fts_delete AFTER DELETE ON tasks BEGIN
    INSERT INTO tasks_fts(tasks_fts, rowid, title, notes) VALUES ('delete', old.id, old.title, old.notes);
END;
CREATE TRIGGER tasks_fts_update AFTER UPDATE ON tasks BEGIN
    INSERT INTO tasks_fts(tasks_fts, rowid, title, notes) VALUES ('delete', old.id, old.title, old.notes);
    INSERT INTO tasks_fts(rowid, title, notes) VALUES (new.id, new.title, new.notes);
END;
INSERT INTO tasks_fts(tasks_fts) VALUES ('rebuild');
