-- A small v1 snapshot with invented data. Entity IDs deliberately overlap.
CREATE TABLE projects (
    id INTEGER PRIMARY KEY, name TEXT, area TEXT, customer_id INTEGER, archived INTEGER DEFAULT 0,
    description TEXT DEFAULT 'Project description', created_at TEXT DEFAULT '2026-01-01', updated_at TEXT DEFAULT '2026-02-02'
);
CREATE TABLE tasks (
    id INTEGER PRIMARY KEY, title TEXT, notes TEXT DEFAULT '', status TEXT, area TEXT, project_id INTEGER,
    parent_id INTEGER, today_on TEXT DEFAULT '2026-02-02', completed_at TEXT, created_at TEXT DEFAULT '2026-01-01',
    updated_at TEXT DEFAULT '2026-02-02'
);
CREATE TABLE ideas (
    id INTEGER PRIMARY KEY, title TEXT, summary TEXT DEFAULT 'Idea summary', status TEXT, area TEXT, project_id INTEGER,
    customer_id INTEGER, created_at TEXT DEFAULT '2026-01-01', updated_at TEXT DEFAULT '2026-02-02'
);
CREATE TABLE blocks (
    id INTEGER PRIMARY KEY, task_id INTEGER, idea_id INTEGER, person_id INTEGER, position REAL, kind TEXT DEFAULT 'note',
    title TEXT DEFAULT '', body TEXT DEFAULT '', done INTEGER DEFAULT 0, done_at TEXT,
    created_at TEXT DEFAULT '2026-01-01', updated_at TEXT DEFAULT '2026-02-02',
    CHECK ((task_id IS NOT NULL) + (idea_id IS NOT NULL) + (person_id IS NOT NULL) = 1)
);
CREATE TABLE attachments (id INTEGER PRIMARY KEY, task_id INTEGER);
CREATE TABLE task_updates (task_id INTEGER, body TEXT);

INSERT INTO projects (id,name,area,customer_id,archived) VALUES
    (10,'Personal shelf','personal',NULL,0),(11,'Empty shelf','personal',NULL,1),
    (12,'Work shelf','work',NULL,0),(13,'Customer shelf','personal',99,0);
INSERT INTO tasks (id,title,notes,status,area,project_id,parent_id,completed_at) VALUES
    (10,'Child chore','Child notes','inbox','personal',10,20,NULL),
    (20,'Parent chore','Parent notes','waiting','personal',10,NULL,'2026-01-03'),
    (21,'Skip chore','','todo','personal',NULL,NULL,NULL),
    (22,'Sketch chore','Sketch notes','in_progress','personal',10,NULL,NULL),
    (23,'Finished chore','','done','personal',10,NULL,NULL),
    (24,'Cancelled chore','','cancelled','personal',10,NULL,NULL),
    (25,'Work ticket','','todo','work',NULL,NULL,NULL),
    (26,'Customer ticket','','todo','personal',13,NULL,NULL),
    (27,'Work project ticket','','todo','personal',12,NULL,NULL);
INSERT INTO ideas (id,title,status,area,project_id,customer_id) VALUES
    (22,'Seed sketch','open','personal',10,NULL),(23,'Promoted sketch','promoted','personal',NULL,NULL),
    (24,'Dropped sketch','dropped','personal',NULL,NULL),(25,'Work sketch','open','work',NULL,NULL),
    (26,'Customer sketch','open','personal',NULL,99),(27,'Project sketch','open','personal',13,NULL);
INSERT INTO blocks (id,task_id,idea_id,person_id,position,kind,title,body,done,done_at) VALUES
    (31,10,NULL,NULL,8.5,'subtask','Polish','Finish coat',1,'2026-01-31'),
    (32,10,NULL,NULL,1.25,'note','','Gather brushes',0,NULL),
    (33,NULL,22,NULL,1.5,'note','Diagram','Draw circles',0,NULL),
    (34,22,NULL,NULL,3.1,'note','','Sketch block',0,NULL),
    (35,21,NULL,NULL,1.2,'note','','Skipped block',0,NULL),
    (36,23,NULL,NULL,7.0,'note','','Closed block',0,NULL),
    (37,25,NULL,NULL,2.1,'note','','Work block',0,NULL),
    (38,NULL,NULL,11,2.1,'note','','Person block',0,NULL);
INSERT INTO attachments (task_id) VALUES (10),(21),(22),(23),(25),(26),(NULL);
INSERT INTO task_updates VALUES (10,'Invented historical change');
