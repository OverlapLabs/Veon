-- Persist the last message provided at dispatch, not the later reply anchor.
-- Existing messages keep their old cursor behavior.
ALTER TABLE messages
    ADD COLUMN turn_input_seq BIGINT,
    ADD CONSTRAINT messages_turn_input_range CHECK (
        turn_input_seq IS NULL OR
        (turn_run_id IS NOT NULL AND turn_input_seq >= 0 AND turn_input_seq < seq)
    );
