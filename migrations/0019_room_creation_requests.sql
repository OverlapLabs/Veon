-- A retry belongs to one creator. Existing rooms and older clients have no request ID.
ALTER TABLE rooms ADD COLUMN creation_id UUID;
CREATE UNIQUE INDEX rooms_creator_creation_id
    ON rooms (created_by, creation_id) WHERE creation_id IS NOT NULL;
