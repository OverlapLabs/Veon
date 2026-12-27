-- System-created reviews follow one withdrawn upstream contract until the
-- dependency is removed or a replacement is explicitly adopted. Handwritten
-- blockers, including older records of uncertain origin, stay independent.
ALTER TABLE checkpoints ADD COLUMN upstream_review_for UUID;
