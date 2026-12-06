ALTER TABLE tasks ADD COLUMN agent TEXT;
ALTER TABLE tasks ADD COLUMN model TEXT;

CREATE TABLE task_history_attribution (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id),
    timestamp TEXT NOT NULL,
    field TEXT NOT NULL CHECK (field IN ('create', 'title', 'notes', 'status', 'parent_id', 'project_id', 'blocks', 'today_on', 'agent', 'model')),
    old_value TEXT,
    new_value TEXT
);
INSERT INTO task_history_attribution (id, task_id, timestamp, field, old_value, new_value)
SELECT id, task_id, timestamp, field, old_value, new_value FROM task_history;
DROP TABLE task_history;
ALTER TABLE task_history_attribution RENAME TO task_history;
CREATE INDEX task_history_task_id ON task_history(task_id, id);
CREATE TRIGGER task_history_no_update BEFORE UPDATE ON task_history
BEGIN SELECT RAISE(ABORT, 'Task history is append-only'); END;
CREATE TRIGGER task_history_no_delete BEFORE DELETE ON task_history
BEGIN SELECT RAISE(ABORT, 'Task history is append-only'); END;
