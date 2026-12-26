-- Keep verification evidence attached to the work item so verified progress is auditable.

ALTER TABLE work_items
    ADD COLUMN verification_evidences JSONB NOT NULL DEFAULT '[]'::JSONB;
