-- Veon Call M1: call state machine, opening brief payload, opening_card messages, and same-server directory search.

ALTER TABLE room_invitations
    ADD COLUMN state TEXT NOT NULL DEFAULT 'ringing'
        CHECK (state IN ('ringing', 'joined', 'waiting', 'forwarded', 'declined', 'cancelled', 'expired')),
    ADD COLUMN sender_agent_label TEXT,
    ADD COLUMN opening_brief JSONB,
    ADD COLUMN forwarded_to_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN decline_note TEXT,
    ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX idx_room_invitations_cooldown
    ON room_invitations (sender_id, recipient_id, updated_at DESC)
    WHERE state IN ('declined', 'waiting');

ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_kind_check;
ALTER TABLE messages ADD CONSTRAINT messages_kind_check
    CHECK (kind IN ('chat', 'context_card', 'opening_card', 'decision', 'system'));

CREATE INDEX IF NOT EXISTS idx_users_handle_lower ON users (LOWER(handle));
CREATE INDEX IF NOT EXISTS idx_users_display_name_lower ON users (LOWER(display_name));
