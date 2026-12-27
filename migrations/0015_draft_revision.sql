-- Optimistic concurrency for a draft. Published versions remain independent.
ALTER TABLE decisions ADD COLUMN draft_revision BIGINT NOT NULL DEFAULT 0
    CHECK (draft_revision BETWEEN 0 AND 4294967295);
