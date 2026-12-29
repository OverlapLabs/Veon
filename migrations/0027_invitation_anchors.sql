ALTER TABLE room_invitations ADD COLUMN source_seq BIGINT CHECK (source_seq > 0);

-- Before personal invitation notes, only new discussions had a brief.
UPDATE room_invitations i
SET source_seq = (SELECT MIN(m.seq) FROM messages m
                  WHERE m.room_id = i.room_id AND m.kind = 'opening_card')
WHERE i.opening_brief IS NOT NULL;
