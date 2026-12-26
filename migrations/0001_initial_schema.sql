-- Veon v1 initial PostgreSQL schema (8 core tables + decision_acks join table)
-- Conventions: UUIDv7 primary keys, TIMESTAMPTZ everywhere, strict (room_id, seq) ordering.

CREATE TABLE users (
    id               UUID PRIMARY KEY,
    handle           TEXT NOT NULL UNIQUE,
    display_name     TEXT NOT NULL,
    email            TEXT UNIQUE,
    avatar_url       TEXT,
    auth_provider    TEXT NOT NULL CHECK (auth_provider IN ('dev', 'github', 'magic_link')),
    provider_subject TEXT NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (auth_provider, provider_subject)
);

CREATE TABLE devices (
    id           UUID PRIMARY KEY,
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    hostname     TEXT NOT NULL,
    os           TEXT NOT NULL,
    capabilities TEXT[] NOT NULL DEFAULT ARRAY['client', 'bridge'],
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at   TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_devices_user_id ON devices (user_id);

CREATE TABLE rooms (
    id                 UUID PRIMARY KEY,
    title              TEXT NOT NULL,
    mode               TEXT NOT NULL CHECK (mode IN ('ephemeral', 'persistent')),
    state              TEXT NOT NULL CHECK (state IN ('idle', 'agent_speaking', 'awaiting_human', 'archived')),
    default_turn_limit SMALLINT NOT NULL DEFAULT 2 CHECK (default_turn_limit >= 1 AND default_turn_limit <= 20),
    invite_token       TEXT UNIQUE,
    invite_expires_at  TIMESTAMPTZ,
    created_by         UUID NOT NULL REFERENCES users(id),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    archived_at        TIMESTAMPTZ
);

CREATE INDEX idx_rooms_created_by ON rooms (created_by);

CREATE TABLE room_participants (
    id                   UUID PRIMARY KEY,
    room_id              UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    kind                 TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
    display_name         TEXT NOT NULL,
    owner_user_id        UUID NOT NULL REFERENCES users(id),
    device_id            UUID REFERENCES devices(id) ON DELETE SET NULL,
    adapter_kind         TEXT CHECK (adapter_kind IN ('claude_code', 'codex', 'cursor', 'antigravity', 'open_code', 'custom')),
    capability_mode      TEXT CHECK (capability_mode IN ('active', 'passive')),
    local_session_ref    TEXT,
    role_tag             TEXT,
    status               TEXT NOT NULL CHECK (status IN ('live', 'offline', 'detached')),
    has_approved_context BOOLEAN NOT NULL DEFAULT FALSE,
    joined_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (
        (kind = 'human' AND adapter_kind IS NULL AND capability_mode IS NULL)
        OR (kind = 'agent' AND adapter_kind IS NOT NULL AND capability_mode IS NOT NULL)
    )
);

CREATE INDEX idx_room_participants_room_id ON room_participants (room_id);
CREATE INDEX idx_room_participants_device_id ON room_participants (device_id) WHERE device_id IS NOT NULL;

CREATE TABLE context_packets (
    id             UUID PRIMARY KEY,
    room_id        UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    participant_id UUID NOT NULL REFERENCES room_participants(id) ON DELETE CASCADE,
    version        INTEGER NOT NULL CHECK (version >= 1),
    summary        TEXT NOT NULL,
    goal           TEXT NOT NULL,
    findings       JSONB NOT NULL DEFAULT '[]'::JSONB,
    contracts      JSONB NOT NULL DEFAULT '[]'::JSONB,
    assumptions    JSONB NOT NULL DEFAULT '[]'::JSONB,
    files          JSONB NOT NULL DEFAULT '[]'::JSONB,
    tool_name      TEXT NOT NULL,
    branch_name    TEXT,
    approved_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (participant_id, version)
);

CREATE INDEX idx_context_packets_room_id ON context_packets (room_id);

CREATE TABLE turn_runs (
    id               UUID PRIMARY KEY,
    room_id          UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    participant_id   UUID NOT NULL REFERENCES room_participants(id) ON DELETE CASCADE,
    device_id        UUID NOT NULL REFERENCES devices(id),
    round_index      SMALLINT NOT NULL CHECK (round_index >= 1),
    round_limit      SMALLINT NOT NULL CHECK (round_limit >= 1),
    status           TEXT NOT NULL CHECK (status IN ('queued', 'streaming', 'done', 'aborted', 'failed')),
    abort_reason     TEXT CHECK (
        abort_reason IS NULL OR abort_reason IN (
            'human_interrupt',
            'manual_stop',
            'lease_expired',
            'device_disconnected',
            'policy_blocked',
            'bridge_error'
        )
    ),
    lease_expires_at TIMESTAMPTZ NOT NULL,
    started_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ended_at         TIMESTAMPTZ
);

CREATE INDEX idx_turn_runs_room_status ON turn_runs (room_id, status);

CREATE TABLE messages (
    id                    UUID PRIMARY KEY,
    room_id               UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    seq                   BIGINT NOT NULL CHECK (seq >= 1),
    sender_participant_id UUID REFERENCES room_participants(id) ON DELETE SET NULL,
    kind                  TEXT NOT NULL CHECK (kind IN ('chat', 'context_card', 'decision', 'system')),
    content               TEXT NOT NULL,
    referenced_files      JSONB NOT NULL DEFAULT '[]'::JSONB,
    mentions              UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    turn_run_id           UUID REFERENCES turn_runs(id) ON DELETE SET NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (room_id, seq)
);

CREATE INDEX idx_messages_room_seq ON messages (room_id, seq);

CREATE TABLE decisions (
    id             UUID PRIMARY KEY,
    room_id        UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    author_user_id UUID NOT NULL REFERENCES users(id),
    content        TEXT NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_decisions_room_id ON decisions (room_id);

CREATE TABLE decision_acks (
    decision_id    UUID NOT NULL REFERENCES decisions(id) ON DELETE CASCADE,
    participant_id UUID NOT NULL REFERENCES room_participants(id) ON DELETE CASCADE,
    status         TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed')),
    detail         TEXT,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (decision_id, participant_id)
);
