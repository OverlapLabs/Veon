use std::path::{Component, Path, PathBuf};

use crate::error::BridgeError;

const DENIED_FILENAMES: &[&str] = &[
    ".env",
    ".env.local",
    ".env.production",
    ".env.development",
    "id_rsa",
    "id_ed25519",
    "credentials",
    "credentials.json",
    "npmrc",
    ".npmrc",
    ".netrc",
];

const DENIED_SEGMENTS: &[&str] = &[".ssh", ".aws", ".gnupg", ".kube"];

/// Enforces Veon's hard L2 security boundary during group A2A turns:
/// - Always strictly Read-Only (no file edits, no mutating shell commands).
/// - File access confined within the attached session's workspace root.
/// - Sensitive secret files and credential directories denied unconditionally.
#[derive(Debug, Clone)]
pub struct ReadOnlySandboxPolicy {
    workspace_root: PathBuf,
}

impl ReadOnlySandboxPolicy {
    pub fn new(workspace_root: PathBuf) -> Result<Self, BridgeError> {
        let canonical =
            workspace_root
                .canonicalize()
                .map_err(|err| BridgeError::SandboxDenied {
                    path: workspace_root,
                    reason: format!("workspace root is not accessible: {err}"),
                })?;
        Ok(Self {
            workspace_root: canonical,
        })
    }

    pub fn workspace_root(&self) -> &Path {
        &self.workspace_root
    }

    /// Validates that a requested file path is inside `workspace_root` and not a sensitive secret path.
    pub fn validate_read_path(&self, candidate: &Path) -> Result<PathBuf, BridgeError> {
        let resolved = if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            self.workspace_root.join(candidate)
        };

        let normalized = normalize_lexical(&resolved);
        if !normalized.starts_with(&self.workspace_root) {
            return Err(BridgeError::SandboxDenied {
                path: candidate.to_path_buf(),
                reason: "path escapes attached workspace root".to_owned(),
            });
        }

        for component in normalized.components() {
            if let Component::Normal(part) = component {
                let name = part.to_string_lossy();
                if DENIED_SEGMENTS.iter().any(|&seg| seg == name) {
                    return Err(BridgeError::SandboxDenied {
                        path: candidate.to_path_buf(),
                        reason: format!("access to credential directory '{name}' is blocked"),
                    });
                }
            }
        }

        let has_blocked_ext = normalized
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pem") || ext.eq_ignore_ascii_case("key"));

        if let Some(file_name) = normalized.file_name().and_then(|n| n.to_str()) {
            let lower = file_name.to_ascii_lowercase();
            if lower.starts_with(".env")
                || DENIED_FILENAMES.iter().any(|&denied| denied == lower)
                || has_blocked_ext
            {
                return Err(BridgeError::SandboxDenied {
                    path: candidate.to_path_buf(),
                    reason: format!("reading sensitive file '{file_name}' is blocked in group A2A"),
                });
            }
        }

        // If the file exists on disk, also canonicalize to defend against symlinks escaping root.
        if normalized.exists() {
            let real = normalized.canonicalize()?;
            if !real.starts_with(&self.workspace_root) {
                return Err(BridgeError::SandboxDenied {
                    path: candidate.to_path_buf(),
                    reason: "symlink target escapes attached workspace root".to_owned(),
                });
            }
            return Ok(real);
        }

        Ok(normalized)
    }
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn allows_source_files_inside_workspace_and_blocks_escapes_and_secrets()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let src_dir = dir.path().join("src");
        fs::create_dir_all(&src_dir)?;
        let api_file = src_dir.join("feed.ts");
        fs::write(&api_file, "export const limit = 20;")?;

        let policy = ReadOnlySandboxPolicy::new(dir.path().to_path_buf())?;
        assert!(policy.validate_read_path(Path::new("src/feed.ts")).is_ok());
        assert!(
            policy
                .validate_read_path(Path::new("../outside.txt"))
                .is_err()
        );
        assert!(policy.validate_read_path(Path::new(".env")).is_err());
        assert!(
            policy
                .validate_read_path(Path::new(".env.production"))
                .is_err()
        );
        assert!(
            policy
                .validate_read_path(Path::new("certs/server.pem"))
                .is_err()
        );
        assert!(
            policy
                .validate_read_path(Path::new(".ssh/id_ed25519"))
                .is_err()
        );
        Ok(())
    }
}
