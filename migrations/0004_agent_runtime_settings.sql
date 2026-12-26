-- Persist the two small per-agent runtime controls exposed by the desktop member card.

ALTER TABLE room_participants
    ADD COLUMN model TEXT,
    ADD COLUMN reasoning_effort TEXT;
