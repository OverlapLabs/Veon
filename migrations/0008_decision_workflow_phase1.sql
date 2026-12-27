-- Phase 1 decision workflow contracts, code-state freshness, and context checkpoints.

ALTER TABLE context_packets
    ADD COLUMN repo_identifier TEXT,
    ADD COLUMN head_commit TEXT,
    ADD COLUMN dirty_files JSONB NOT NULL DEFAULT '[]'::JSONB,
    ADD COLUMN local_session_ref TEXT,
    ADD COLUMN last_handoff_at TIMESTAMPTZ,
    ADD COLUMN test_status TEXT,
    ADD COLUMN build_status TEXT,
    ADD COLUMN captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE decisions
    ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    ADD COLUMN status TEXT NOT NULL DEFAULT 'confirmed'
        CHECK (status IN ('draft', 'confirmed', 'handed_off', 'verified', 'superseded')),
    ADD COLUMN rejected_options JSONB NOT NULL DEFAULT '[]'::JSONB,
    ADD COLUMN agent_actions JSONB NOT NULL DEFAULT '[]'::JSONB,
    ADD COLUMN source_checkpoint_id UUID,
    ADD COLUMN evidence_refs UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    ADD COLUMN ai_provenance JSONB,
    ADD COLUMN supersedes_decision_id UUID REFERENCES decisions(id),
    ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'unknown'
        CHECK (verification_status IN ('unknown', 'pending', 'verified', 'failed'));

ALTER TABLE decision_acks DROP CONSTRAINT decision_acks_status_check;
ALTER TABLE decision_acks
    ADD CONSTRAINT decision_acks_status_check
    CHECK (status IN ('pending', 'delivered', 'adopted', 'rejected', 'failed'));

CREATE TABLE checkpoints (
    id                 UUID PRIMARY KEY,
    room_id            UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    round_id           INTEGER NOT NULL CHECK (round_id >= 0),
    kind               TEXT NOT NULL CHECK (
        kind IN ('decision', 'handoff', 'scope_change', 'manual_checkpoint', 'artifact', 'blocked')
    ),
    title              TEXT NOT NULL,
    summary            TEXT NOT NULL,
    source_message_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    resets_context     BOOLEAN NOT NULL,
    resolved_at        TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_checkpoints_room_created_at ON checkpoints (room_id, created_at);
ALTER TABLE decisions
    ADD CONSTRAINT decisions_source_checkpoint_fk
    FOREIGN KEY (source_checkpoint_id) REFERENCES checkpoints(id);

CREATE TABLE projects (
    id           UUID PRIMARY KEY,
    name         TEXT NOT NULL,
    repository   TEXT,
    created_by   UUID NOT NULL REFERENCES users(id),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE milestones (
    id             UUID PRIMARY KEY,
    project_id     UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title          TEXT NOT NULL,
    target_outcome TEXT NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE work_items (
    id                    UUID PRIMARY KEY,
    project_id            UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    milestone_id          UUID REFERENCES milestones(id) ON DELETE SET NULL,
    title                 TEXT NOT NULL,
    target_outcome        TEXT NOT NULL,
    acceptance_criteria   JSONB NOT NULL DEFAULT '[]'::JSONB,
    status                TEXT NOT NULL DEFAULT 'backlog'
        CHECK (status IN ('backlog', 'ready', 'in_progress', 'in_review', 'blocked', 'verified', 'cancelled')),
    owner_user_id         UUID REFERENCES users(id) ON DELETE SET NULL,
    linked_decision_ids   UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    task_room_id          UUID REFERENCES rooms(id) ON DELETE SET NULL,
    deliverables          UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    effort_estimate       TEXT,
    uncertainty           TEXT NOT NULL DEFAULT 'medium' CHECK (uncertainty IN ('low', 'medium', 'high')),
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE work_item_dependencies (
    work_item_id           UUID NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
    depends_on_work_item_id UUID NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
    PRIMARY KEY (work_item_id, depends_on_work_item_id),
    CHECK (work_item_id <> depends_on_work_item_id)
);

CREATE TABLE evidences (
    id                  UUID PRIMARY KEY,
    kind                TEXT NOT NULL,
    reference           TEXT NOT NULL,
    summary             TEXT NOT NULL,
    verification_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (verification_status IN ('unknown', 'pending', 'verified', 'failed')),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE roadmap_patches (
    id                 UUID PRIMARY KEY,
    project_id         UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    source_decision_id UUID NOT NULL REFERENCES decisions(id),
    operations         JSONB NOT NULL,
    ai_provenance      JSONB,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE rooms
    ADD COLUMN project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    ADD COLUMN work_item_id UUID REFERENCES work_items(id) ON DELETE SET NULL;
