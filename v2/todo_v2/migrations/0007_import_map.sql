ALTER TABLE tasks ADD COLUMN legacy_id INTEGER;

-- A converted task still has a v1 task identity, even if a v1 idea shares its ID.
CREATE TABLE import_map (
    source_kind TEXT NOT NULL,
    old_id INTEGER NOT NULL,
    target_kind TEXT NOT NULL,
    new_id INTEGER NOT NULL,
    PRIMARY KEY (source_kind, old_id),
    CHECK ((source_kind = target_kind AND source_kind IN ('projects', 'tasks', 'ideas', 'blocks'))
        OR (source_kind = 'tasks' AND target_kind = 'ideas'))
);
