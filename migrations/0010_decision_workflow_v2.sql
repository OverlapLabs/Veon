-- Phase 1-3 v2 decision workflow, room mode cleanup, dormancy, governance, and patch rollback.

ALTER TABLE rooms DROP CONSTRAINT rooms_mode_check;
UPDATE rooms
SET mode = CASE
    WHEN work_item_id IS NOT NULL THEN 'work_item'
    ELSE 'standalone'
END;
ALTER TABLE rooms
    ADD CONSTRAINT rooms_mode_check
    CHECK (mode IN ('standalone', 'work_item'));

ALTER TABLE rooms
    ADD COLUMN dri_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN governance_policy JSONB NOT NULL DEFAULT '{}'::JSONB;

UPDATE rooms SET dri_user_id = created_by WHERE dri_user_id IS NULL;

ALTER TABLE room_participants DROP CONSTRAINT room_participants_status_check;
ALTER TABLE room_participants
    ADD CONSTRAINT room_participants_status_check
    CHECK (status IN ('live', 'offline', 'dormant', 'detached'));

ALTER TABLE checkpoints
    ADD COLUMN boundary_seq BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN ai_provenance JSONB;

ALTER TABLE decisions
    ADD COLUMN title TEXT NOT NULL DEFAULT '',
    ADD COLUMN decision_kind TEXT NOT NULL DEFAULT 'implementation'
        CHECK (decision_kind IN ('implementation', 'api_contract', 'architecture_migration')),
    ADD COLUMN required_approver_user_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    ADD COLUMN approved_by_user_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    ADD COLUMN confirmed_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN confirmed_at TIMESTAMPTZ,
    ADD COLUMN emergency_override BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN emergency_reason TEXT,
    ADD COLUMN evidences JSONB NOT NULL DEFAULT '[]'::JSONB;

ALTER TABLE roadmap_patches
    ADD COLUMN previous_milestones JSONB,
    ADD COLUMN previous_work_items JSONB,
    ADD COLUMN rolled_back_at TIMESTAMPTZ;
