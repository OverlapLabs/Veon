-- Anchor completed and interrupted agent replies to their triggering message sequence.

ALTER TABLE messages
    ADD COLUMN reply_to_seq BIGINT;
