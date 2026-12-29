ALTER TABLE room_participants
    DROP CONSTRAINT room_participants_adapter_kind_check,
    ADD CONSTRAINT room_participants_adapter_kind_check
        CHECK (adapter_kind IN ('claude_code', 'codex', 'cursor', 'antigravity', 'open_code', 'custom', 'grok_build'));
