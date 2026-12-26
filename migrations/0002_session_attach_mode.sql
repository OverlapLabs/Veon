-- Add optional session attach mode (continue_in_place vs fork_new_session) for agent participants.

ALTER TABLE room_participants
    ADD COLUMN attach_mode TEXT CHECK (
        attach_mode IS NULL OR attach_mode IN ('continue_in_place', 'fork_new_session')
    );
