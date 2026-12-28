-- Preserve only outcomes that were actually observed. Older explicit responses
-- do not tell us whether a file or the original session ever received the work.
ALTER TABLE decision_acks ADD COLUMN delivery JSONB;
UPDATE decision_acks
SET delivery = jsonb_build_object('status', status, 'detail', detail, 'updated_at', updated_at)
WHERE status IN ('delivered', 'failed');
