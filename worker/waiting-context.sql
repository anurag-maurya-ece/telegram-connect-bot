ALTER TABLE tg_connect.queue
    ADD COLUMN IF NOT EXISTS ai_context_allowed BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS ai_context JSONB,
    ADD COLUMN IF NOT EXISTS ai_context_expires TIMESTAMPTZ;

GRANT UPDATE (ai_context, ai_context_expires) ON tg_connect.queue TO postgres;
