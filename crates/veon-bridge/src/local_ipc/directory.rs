use crate::BridgeError;
use std::collections::HashMap;
use std::fmt::Write as _;
use veon_protocol::UserId;

/// Resolve personal aliases locally. Never send an alias or the alias map to the directory.
pub fn directory_path<S: std::hash::BuildHasher>(
    raw: &str,
    aliases: &HashMap<UserId, Vec<String>, S>,
) -> Result<String, BridgeError> {
    let q = raw.trim().to_lowercase();
    if q.is_empty() {
        return Ok("/api/v1/people".to_owned());
    }
    if !q.starts_with('@') {
        let mut ids = aliases
            .iter()
            .filter(|(_, names)| names.iter().any(|s| s.to_lowercase().contains(&q)))
            .map(|(id, _)| id.to_string())
            .collect::<Vec<_>>();
        if ids.len() > 50 {
            return Err(BridgeError::Internal(
                "匹配的别名太多，请补充姓名或账号".into(),
            ));
        }
        if !ids.is_empty() {
            ids.sort();
            return Ok(format!("/api/v1/people?ids={}", ids.join(",")));
        }
    }
    let mut path = String::from("/api/v1/people?q=");
    for byte in q.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            path.push(char::from(*byte));
        } else {
            let _ = write!(path, "%{byte:02X}");
        }
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keeps_aliases_local_and_encodes_remote_queries() -> Result<(), BridgeError> {
        let first = UserId::new();
        let second = UserId::new();
        let aliases = HashMap::from([
            (first, vec!["阿周".to_owned()]),
            (second, vec!["阿周二".to_owned()]),
        ]);
        let path = directory_path("阿周", &aliases)?;
        assert!(path.contains(&first.to_string()) && path.contains(&second.to_string()));
        assert!(!path.contains("阿周") && !path.contains("q="));
        assert_eq!(
            directory_path(" @Q&Ids ", &aliases)?,
            "/api/v1/people?q=%40q%26ids"
        );
        Ok(())
    }
}
