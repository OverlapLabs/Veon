ALTER TABLE work_items
    ADD COLUMN IF NOT EXISTS source_assignment_id TEXT;

ALTER TABLE messages
    ADD COLUMN IF NOT EXISTS turn_context JSONB;
