-- Answers given from Today's "Waiting on your yes" cards. Append-only: the
-- newest row per decision is its current state, older rows are the trail.
CREATE TABLE decision_actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    decision_id TEXT NOT NULL CHECK (decision_id <> '' AND length(decision_id) <= 128),
    action TEXT NOT NULL CHECK (action IN ('move_forward', 'request_changes', 'drop')),
    note TEXT CHECK (note IS NULL OR length(note) <= 500),
    title TEXT NOT NULL CHECK (length(title) <= 1000),
    delivery TEXT NOT NULL CHECK (delivery IN ('delivered', 'not_configured', 'failed')),
    created_at TEXT NOT NULL
);
CREATE INDEX decision_actions_latest ON decision_actions(decision_id, id);
