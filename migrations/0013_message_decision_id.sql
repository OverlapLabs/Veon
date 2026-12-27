-- A confirmation belongs to one revision in this room. Repeated text cannot
-- identify older revisions reliably, so leave legacy messages unlinked.
ALTER TABLE decisions
    ADD CONSTRAINT decisions_room_id_id_key UNIQUE (room_id, id);

ALTER TABLE messages
    ADD COLUMN decision_id UUID,
    ADD CONSTRAINT messages_decision_kind CHECK (decision_id IS NULL OR kind = 'decision'),
    ADD CONSTRAINT messages_room_decision_fk FOREIGN KEY (room_id, decision_id)
        REFERENCES decisions (room_id, id);
