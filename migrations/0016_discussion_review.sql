-- Keep an unfinished review anchored to the discussion that its editor actually saw.
ALTER TABLE decisions ADD COLUMN discussion_review JSONB;
