-- Persist the immutable decision source and bounded handoff context.

ALTER TABLE decisions
    ADD COLUMN source_message_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    ADD COLUMN selected_proposals JSONB NOT NULL DEFAULT '[]'::JSONB,
    ADD COLUMN discussion_summary TEXT NOT NULL DEFAULT '',
    ADD COLUMN agent_conclusions JSONB NOT NULL DEFAULT '[]'::JSONB,
    ADD COLUMN referenced_files JSONB NOT NULL DEFAULT '[]'::JSONB;
