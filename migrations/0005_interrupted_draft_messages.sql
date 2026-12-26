-- Persist interrupted agent draft metadata so partial replies survive aborts and server restarts.

ALTER TABLE messages
    ADD COLUMN is_interrupted BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN abort_reason TEXT CHECK (
        abort_reason IS NULL OR abort_reason IN (
            'human_interrupt',
            'manual_stop',
            'lease_expired',
            'device_disconnected',
            'policy_blocked',
            'bridge_error'
        )
    );
