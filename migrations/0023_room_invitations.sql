-- Directed invitations never expose or depend on a room's transferable code.
CREATE TABLE room_invitations (
    id UUID PRIMARY KEY,
    room_id UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    room_title TEXT NOT NULL,
    sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sender_name TEXT NOT NULL,
    recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    CHECK (sender_id <> recipient_id),
    UNIQUE (room_id, sender_id, recipient_id)
);
CREATE INDEX room_invitations_incoming ON room_invitations (recipient_id, expires_at);
CREATE INDEX room_invitations_outgoing ON room_invitations (sender_id, expires_at);
