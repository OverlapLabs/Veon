use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Maximum number of image attachments allowed on a single room message.
pub const MAX_MESSAGE_ATTACHMENTS: usize = 4;

/// Maximum decoded byte size for a single image attachment (2 MiB).
pub const MAX_IMAGE_ATTACHMENT_BYTES: usize = 2 * 1024 * 1024;

/// Maximum total decoded byte size across all attachments on a single message (6 MiB).
pub const MAX_TOTAL_ATTACHMENT_BYTES: usize = 6 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct MessageAttachment {
    pub file_name: String,
    pub mime_type: String,
    pub data_base64: String,
    #[ts(type = "number")]
    pub size_bytes: u64,
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
}

/// Validates image attachments before accepting or persisting a room message.
pub fn validate_message_attachments(attachments: &[MessageAttachment]) -> Result<(), String> {
    if attachments.len() > MAX_MESSAGE_ATTACHMENTS {
        return Err(format!(
            "too many attachments: maximum {MAX_MESSAGE_ATTACHMENTS} allowed"
        ));
    }

    let mut total_bytes: usize = 0;
    for (index, attachment) in attachments.iter().enumerate() {
        let label = format!("attachment {}", index + 1);
        if !matches!(
            attachment.mime_type.as_str(),
            "image/png" | "image/jpeg" | "image/webp" | "image/gif"
        ) {
            return Err(format!(
                "{label}: unsupported mime_type '{}'",
                attachment.mime_type
            ));
        }

        if attachment.file_name.trim().is_empty() || attachment.file_name.chars().count() > 255 {
            return Err(format!(
                "{label}: file_name must be non-empty and at most 255 characters"
            ));
        }

        let decoded_len = validated_base64_decoded_len(&attachment.data_base64)
            .map_err(|reason| format!("{label}: {reason}"))?;
        if decoded_len == 0 || decoded_len > MAX_IMAGE_ATTACHMENT_BYTES {
            return Err(format!(
                "{label}: decoded size {decoded_len} exceeds limit {MAX_IMAGE_ATTACHMENT_BYTES}"
            ));
        }

        let expected_size =
            u64::try_from(decoded_len).map_err(|_| format!("{label}: decoded size overflow"))?;
        if attachment.size_bytes != expected_size {
            return Err(format!(
                "{label}: size_bytes ({}) does not match decoded base64 length ({expected_size})",
                attachment.size_bytes
            ));
        }

        total_bytes = total_bytes
            .checked_add(decoded_len)
            .ok_or_else(|| format!("{label}: total attachment size overflow"))?;
        if total_bytes > MAX_TOTAL_ATTACHMENT_BYTES {
            return Err(format!(
                "total attachment size {total_bytes} exceeds limit {MAX_TOTAL_ATTACHMENT_BYTES}"
            ));
        }
    }

    Ok(())
}

fn validated_base64_decoded_len(data: &str) -> Result<usize, &'static str> {
    let bytes = data.as_bytes();
    if bytes.is_empty() || bytes.len() % 4 != 0 {
        return Err("data_base64 must be non-empty with length divisible by 4");
    }

    let len = bytes.len();
    let padding = match (bytes[len - 2], bytes[len - 1]) {
        (b'=', b'=') => 2,
        (b'=', _) => return Err("data_base64 has invalid padding"),
        (_, b'=') => 1,
        _ => 0,
    };

    if !bytes[..len - padding]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'+' || *b == b'/')
    {
        return Err("data_base64 contains invalid characters or misplaced padding");
    }

    Ok((len / 4) * 3 - padding)
}

#[cfg(test)]
mod tests {
    use chrono::Utc;

    use super::*;
    use crate::domain::{MessageKind, RoomMessage};
    use crate::ids::{MessageId, RoomId};
    use crate::ws::MessageSendPayload;

    fn sample_attachment() -> MessageAttachment {
        MessageAttachment {
            file_name: "screenshot.png".to_owned(),
            mime_type: "image/png".to_owned(),
            data_base64: "AAAA".to_owned(),
            size_bytes: 3,
            width: Some(1280),
            height: Some(720),
        }
    }

    #[test]
    fn validate_message_attachments_accepts_valid_images() {
        assert!(validate_message_attachments(&[]).is_ok());
        let attachments = vec![
            sample_attachment(),
            MessageAttachment {
                file_name: "photo.jpg".to_owned(),
                mime_type: "image/jpeg".to_owned(),
                data_base64: "AAA=".to_owned(),
                size_bytes: 2,
                width: None,
                height: None,
            },
            MessageAttachment {
                file_name: "anim.gif".to_owned(),
                mime_type: "image/gif".to_owned(),
                data_base64: "AA==".to_owned(),
                size_bytes: 1,
                width: Some(1),
                height: Some(1),
            },
            MessageAttachment {
                file_name: "clip.webp".to_owned(),
                mime_type: "image/webp".to_owned(),
                data_base64: "AQIDBA==".to_owned(),
                size_bytes: 4,
                width: None,
                height: None,
            },
        ];
        assert!(validate_message_attachments(&attachments).is_ok());
    }

    #[test]
    fn validate_message_attachments_rejects_invalid_cases() {
        // Empty base64
        let mut empty_b64 = sample_attachment();
        empty_b64.data_base64.clear();
        empty_b64.size_bytes = 0;
        assert!(validate_message_attachments(&[empty_b64]).is_err());

        // Wrong mime and SVG rejected
        for mime in ["image/svg+xml", "application/pdf", "text/plain", ""] {
            let mut bad_mime = sample_attachment();
            bad_mime.mime_type = mime.to_owned();
            assert!(validate_message_attachments(&[bad_mime]).is_err());
        }

        // Empty or too-long file name
        let mut empty_name = sample_attachment();
        empty_name.file_name = "   ".to_owned();
        assert!(validate_message_attachments(&[empty_name]).is_err());

        let mut long_name = sample_attachment();
        long_name.file_name = "a".repeat(256);
        assert!(validate_message_attachments(&[long_name]).is_err());

        // Bad base64: wrong length, bad chars, bad padding
        for bad in ["AAA", "AA!A", "AA=A", "====", "A===", "=AAA", "AA-_"] {
            let mut att = sample_attachment();
            att.data_base64 = bad.to_owned();
            assert!(validate_message_attachments(&[att]).is_err());
        }

        // Size mismatch
        let mut mismatch = sample_attachment();
        mismatch.size_bytes = 4;
        assert!(validate_message_attachments(&[mismatch]).is_err());

        // More than MAX_MESSAGE_ATTACHMENTS
        let too_many = vec![sample_attachment(); MAX_MESSAGE_ATTACHMENTS + 1];
        assert!(validate_message_attachments(&too_many).is_err());

        // Single attachment exceeds MAX_IMAGE_ATTACHMENT_BYTES (2 MiB + 1 byte)
        let over_single_bytes = MAX_IMAGE_ATTACHMENT_BYTES + 1;
        let groups = over_single_bytes.div_ceil(3);
        let pad = (3 - (over_single_bytes % 3)) % 3;
        let mut over_b64 = "A".repeat(groups * 4 - pad);
        over_b64.push_str(&"=".repeat(pad));
        let over_single = MessageAttachment {
            file_name: "huge.png".to_owned(),
            mime_type: "image/png".to_owned(),
            data_base64: over_b64,
            size_bytes: over_single_bytes as u64,
            width: None,
            height: None,
        };
        assert!(validate_message_attachments(&[over_single]).is_err());

        // Total exceeds MAX_TOTAL_ATTACHMENT_BYTES (4 * 2 MiB = 8 MiB > 6 MiB)
        let max_single_bytes = MAX_IMAGE_ATTACHMENT_BYTES;
        let groups = max_single_bytes.div_ceil(3);
        let pad = (3 - (max_single_bytes % 3)) % 3;
        let mut max_b64 = "A".repeat(groups * 4 - pad);
        max_b64.push_str(&"=".repeat(pad));
        let max_att = MessageAttachment {
            file_name: "two_mib.png".to_owned(),
            mime_type: "image/png".to_owned(),
            data_base64: max_b64,
            size_bytes: max_single_bytes as u64,
            width: None,
            height: None,
        };
        assert!(validate_message_attachments(std::slice::from_ref(&max_att)).is_ok());
        assert!(
            validate_message_attachments(&[
                max_att.clone(),
                max_att.clone(),
                max_att.clone(),
                max_att
            ])
            .is_err()
        );
    }

    #[test]
    fn message_attachments_serde_roundtrip_and_backwards_compat() -> Result<(), serde_json::Error> {
        let room_id = RoomId::new();
        let send_payload = MessageSendPayload {
            room_id,
            content: "look at this".to_owned(),
            mentions: Vec::new(),
            attachments: vec![sample_attachment()],
            reply_to_seq: None,
        };
        let send_json = serde_json::to_string(&send_payload)?;
        let decoded_send: MessageSendPayload = serde_json::from_str(&send_json)?;
        assert_eq!(decoded_send, send_payload);

        let legacy_send_json =
            format!(r#"{{"room_id":"{room_id}","content":"legacy","mentions":[]}}"#);
        let legacy_send: MessageSendPayload = serde_json::from_str(&legacy_send_json)?;
        assert_eq!(legacy_send.attachments, Vec::<MessageAttachment>::new());

        let msg = RoomMessage {
            id: MessageId::new(),
            room_id,
            seq: 7,
            sender_participant_id: None,
            kind: MessageKind::Chat,
            content: String::new(),
            attachments: vec![sample_attachment()],
            referenced_files: Vec::new(),
            mentions: Vec::new(),
            turn_run_id: None,
            reply_to_seq: None,
            turn_input_seq: None,
            decision_id: None,
            is_interrupted: false,
            abort_reason: None,
            turn_context: None,
            created_at: Utc::now(),
        };
        let msg_json = serde_json::to_string(&msg)?;
        let decoded_msg: RoomMessage = serde_json::from_str(&msg_json)?;
        assert_eq!(decoded_msg, msg);
        assert!(serde_json::to_value(&msg)?.get("decision_id").is_none());

        let legacy_msg_json = format!(
            r#"{{
                "id":"{}",
                "room_id":"{room_id}",
                "seq":1,
                "sender_participant_id":null,
                "kind":"chat",
                "content":"old",
                "referenced_files":[],
                "mentions":[],
                "turn_run_id":null,
                "created_at":"2026-01-01T00:00:00Z"
            }}"#,
            MessageId::new()
        );
        let legacy_msg: RoomMessage = serde_json::from_str(&legacy_msg_json)?;
        assert_eq!(legacy_msg.attachments, Vec::<MessageAttachment>::new());
        assert_eq!(legacy_msg.decision_id, None);
        Ok(())
    }
}
