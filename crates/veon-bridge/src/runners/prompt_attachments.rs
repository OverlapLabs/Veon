use std::fs;
use std::path::{Path, PathBuf};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use veon_protocol::{MessageAttachment, TurnStartPayload};

use crate::error::BridgeError;

pub(super) fn materialize_turn_images(
    req: &TurnStartPayload,
    workspace_root: &Path,
) -> Result<Vec<PathBuf>, BridgeError> {
    let attachment_relative_dir = Path::new(".veon")
        .join("rooms")
        .join(req.room_id.to_string())
        .join("attachments");
    let mut image_paths = Vec::new();
    let mut materialized_dir: Option<PathBuf> = None;

    for message in &req.discussion_messages {
        for (index, attachment) in message.attachments.iter().enumerate() {
            if attachment.data_base64.trim().is_empty() {
                continue;
            }
            let bytes = BASE64
                .decode(attachment.data_base64.trim())
                .map_err(|err| {
                    BridgeError::Internal(format!(
                        "decode image attachment '{}' failed: {err}",
                        attachment.file_name
                    ))
                })?;
            let canonical_dir = if let Some(dir) = materialized_dir.as_ref() {
                dir.clone()
            } else {
                let workspace_root = workspace_root.canonicalize()?;
                let attachment_dir = workspace_root.join(&attachment_relative_dir);
                fs::create_dir_all(&attachment_dir)?;
                let canonical_dir = attachment_dir.canonicalize()?;
                if !canonical_dir.starts_with(&workspace_root) {
                    return Err(BridgeError::SandboxDenied {
                        path: attachment_dir.clone(),
                        reason: "image attachment directory escapes the attached workspace"
                            .to_owned(),
                    });
                }
                materialized_dir = Some(canonical_dir.clone());
                canonical_dir
            };
            let file_name = format!(
                "{:06}-{:02}-{}",
                message.seq,
                index + 1,
                safe_attachment_name(&attachment.file_name, &attachment.mime_type)
            );
            let target = canonical_dir.join(file_name);
            let temporary = target.with_extension("tmp");
            fs::write(&temporary, bytes)?;
            fs::rename(&temporary, &target)?;
            image_paths.push(target);
        }
    }
    Ok(image_paths)
}

pub(super) fn format_attachment_summary(
    attachments: &[MessageAttachment],
    image_paths: &[PathBuf],
    image_index: &mut usize,
) -> Option<String> {
    if attachments.is_empty() {
        return None;
    }
    let items: Vec<String> = attachments
        .iter()
        .map(|att| {
            let dimensions = match (att.width, att.height) {
                (Some(w), Some(h)) => format!(", {w}x{h}"),
                _ => String::new(),
            };
            let path = if att.data_base64.trim().is_empty() {
                None
            } else {
                let current = image_paths.get(*image_index);
                *image_index += 1;
                current
            };
            match path {
                Some(path) => format!(
                    "{} ({}{}; visual input: @{})",
                    att.file_name,
                    att.mime_type,
                    dimensions,
                    path.display()
                ),
                None => format!("{} ({}{})", att.file_name, att.mime_type, dimensions),
            }
        })
        .collect();
    Some(format!("[attached images: {}]", items.join(", ")))
}

pub(super) fn safe_attachment_name(file_name: &str, mime_type: &str) -> String {
    let stem = Path::new(file_name)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("image");
    let mut safe = stem
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
                ch
            } else {
                '_'
            }
        })
        .collect::<String>();
    let lower = safe.to_ascii_lowercase();
    let blocked_name = lower.starts_with(".env")
        || matches!(
            lower.as_str(),
            "id_rsa"
                | "id_ed25519"
                | "credentials"
                | "credentials.json"
                | "npmrc"
                | ".npmrc"
                | ".netrc"
        );
    let blocked_extension = Path::new(&safe)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| matches!(extension.to_ascii_lowercase().as_str(), "pem" | "key"));
    if safe.is_empty() || safe == "." || safe == ".." || blocked_name || blocked_extension {
        safe.clear();
        safe.push_str("image");
        safe.push_str(match mime_type {
            "image/jpeg" => ".jpg",
            "image/webp" => ".webp",
            "image/gif" => ".gif",
            _ => ".png",
        });
    }
    if safe.len() > 180 {
        let ext = Path::new(&safe)
            .extension()
            .and_then(|e| e.to_str())
            .filter(|e| !e.is_empty() && e.len() <= 16)
            .map_or_else(
                || {
                    match mime_type {
                        "image/jpeg" => ".jpg",
                        "image/webp" => ".webp",
                        "image/gif" => ".gif",
                        _ => ".png",
                    }
                    .to_owned()
                },
                |e| format!(".{e}"),
            );
        let stem_budget = 180usize.saturating_sub(ext.len()).max(1);
        let stem_only = safe.strip_suffix(&ext).unwrap_or(&safe);
        let truncated_stem: String = stem_only.chars().take(stem_budget).collect();
        safe = format!("{truncated_stem}{ext}");
    }
    safe
}
