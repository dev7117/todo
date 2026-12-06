CREATE TABLE meetings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL CHECK (title <> '' AND length(title) <= 200),
    -- All-day bounds are calendar dates; timed bounds are fixed-width UTC timestamps.
    start_at TEXT NOT NULL,
    end_at TEXT NOT NULL CHECK (end_at > start_at),
    all_day INTEGER NOT NULL DEFAULT 0 CHECK (all_day IN (0, 1)),
    location TEXT CHECK (length(location) <= 200),
    notes TEXT CHECK (length(notes) <= 4000),
    external_id TEXT UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX meetings_range ON meetings(all_day, start_at, end_at);
