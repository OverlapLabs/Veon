-- Delivery and verification already have their own per-session and per-decision records.
UPDATE decisions SET status = 'confirmed' WHERE status IN ('handed_off', 'verified');
ALTER TABLE decisions DROP CONSTRAINT decisions_status_check;
ALTER TABLE decisions ADD CONSTRAINT decisions_status_check
    CHECK (status IN ('draft', 'confirmed', 'superseded'));
