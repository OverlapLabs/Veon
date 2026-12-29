-- Do not store a second copy of submitted text or local session metadata.
CREATE TABLE call_dispatches (
    room_id UUID PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
    request_digest BYTEA NOT NULL CHECK (octet_length(request_digest) = 32),
    invitation_ids UUID[] NOT NULL CHECK (cardinality(invitation_ids) > 0)
);
