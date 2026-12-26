-- Persist image attachments on room messages as JSONB.

ALTER TABLE messages
    ADD COLUMN attachments JSONB NOT NULL DEFAULT '[]'::JSONB;
