ALTER TABLE context_packets
    ADD COLUMN IF NOT EXISTS rejected_options JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS open_questions JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS source_session_updated_at TIMESTAMPTZ;
