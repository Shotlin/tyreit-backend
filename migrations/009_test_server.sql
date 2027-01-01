-- Running where there is no disk, no Redis and no always-on worker (the hosted test server).
ALTER TABLE files ADD COLUMN content bytea; -- null: the file is on disk
CREATE TABLE shared_counters (key text PRIMARY KEY, n int NOT NULL, until timestamptz NOT NULL);
CREATE TABLE job_clock (name text PRIMARY KEY, ran_at timestamptz NOT NULL);
