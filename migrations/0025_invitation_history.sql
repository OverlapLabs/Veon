-- Preserve each prior call ID for outcome lookup. A later invitation may not reuse its
-- opening brief, decline note or delivery receipt.
ALTER TABLE room_invitations DROP CONSTRAINT room_invitations_room_id_sender_id_recipient_id_key;
CREATE UNIQUE INDEX room_invitations_pending
    ON room_invitations (room_id, sender_id, recipient_id) WHERE state IN ('ringing', 'waiting');
