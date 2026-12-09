-- Authoritative schema (PostgreSQL). The dev server (services/api/db.js) applies the SQLite equivalent.
-- Every user-owned table carries user_id; enable row-level security in Postgres:
--   ALTER TABLE tasks ENABLE ROW LEVEL SECURITY; CREATE POLICY own ON tasks USING (user_id = current_setting('app.user_id'));
CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at BIGINT NOT NULL);
CREATE TABLE devices (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at BIGINT NOT NULL, revoked_at BIGINT);
CREATE TABLE tasks (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), project_id TEXT, dot_id TEXT, goal TEXT NOT NULL, status TEXT NOT NULL, runtime TEXT NOT NULL DEFAULT 'browser', result TEXT, error TEXT, checkpoint JSONB, version INT NOT NULL DEFAULT 1, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL);
CREATE TABLE task_dependencies (task_id TEXT NOT NULL REFERENCES tasks(id), depends_on TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY (task_id, depends_on));
CREATE TABLE agent_events (id BIGSERIAL PRIMARY KEY, user_id TEXT NOT NULL, task_id TEXT NOT NULL, type TEXT NOT NULL, data JSONB, at BIGINT NOT NULL);
CREATE TABLE dots (id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, body JSONB NOT NULL, updated_at BIGINT NOT NULL, PRIMARY KEY (user_id, id));
CREATE TABLE memories (id TEXT NOT NULL, user_id TEXT NOT NULL, type TEXT NOT NULL, content TEXT NOT NULL, confidence REAL, scope TEXT, provenance JSONB, expires_at BIGINT, status TEXT NOT NULL DEFAULT 'active', created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, PRIMARY KEY (user_id, id));
CREATE TABLE approvals (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, task_id TEXT NOT NULL, reason TEXT NOT NULL, risk_level TEXT NOT NULL, status TEXT NOT NULL, decided_at BIGINT, created_at BIGINT NOT NULL);
CREATE TABLE idempotency (user_id TEXT NOT NULL, key TEXT NOT NULL, status INT NOT NULL, body TEXT NOT NULL, created_at BIGINT NOT NULL, PRIMARY KEY (user_id, key));
CREATE TABLE audit_events (id BIGSERIAL PRIMARY KEY, user_id TEXT, device_id TEXT, action TEXT NOT NULL, target TEXT, at BIGINT NOT NULL);
