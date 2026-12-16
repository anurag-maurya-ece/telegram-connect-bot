ALTER TABLE tg_connect.sessions
    ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE tg_connect.queue
    ADD COLUMN IF NOT EXISTS ai_started_at TIMESTAMPTZ;
ALTER TABLE tg_connect.people
    ADD COLUMN IF NOT EXISTS share_due BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS tg_connect.share_receipts (
    uid BIGINT NOT NULL REFERENCES tg_connect.people ON DELETE CASCADE,
    group_id BIGINT NOT NULL,
    posted BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (uid, group_id)
);
ALTER TABLE tg_connect.share_receipts ENABLE ROW LEVEL SECURITY;
