use super::MountSessionArgs;
use veon_bridge::capture_workspace_git_state;
use veon_protocol::{ParticipantId, PublishContextRequest};

fn normalize_excluded_path(path: &str) -> String {
    path.trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .to_owned()
}

fn filter_excluded_paths(paths: Vec<String>, excluded: &[String]) -> Vec<String> {
    if excluded.is_empty() {
        return paths;
    }
    let blocked: std::collections::HashSet<String> = excluded
        .iter()
        .map(|item| normalize_excluded_path(item))
        .filter(|item| !item.is_empty())
        .collect();
    paths
        .into_iter()
        .filter(|item| !blocked.contains(&normalize_excluded_path(item)))
        .collect()
}

pub(super) fn build_mount_context(
    participant_id: ParticipantId,
    workspace_path: &std::path::Path,
    args: MountSessionArgs,
) -> PublishContextRequest {
    let chat_only = args.adapter_kind == veon_protocol::AdapterKind::GrokBuild
        && args.workspace_root.trim().is_empty();
    let git = if !chat_only && (args.head_commit.is_none() || args.repo_identifier.is_none()) {
        Some(capture_workspace_git_state(workspace_path))
    } else {
        None
    };
    let raw_dirty_files = if args.dirty_files.is_empty()
        && !args.dirty_files_reviewed
        && args.excluded_files.is_empty()
    {
        git.as_ref()
            .map_or_else(Vec::new, |g| g.dirty_files.clone())
    } else {
        args.dirty_files
    };
    let files = filter_excluded_paths(args.files, &args.excluded_files);
    let dirty_files = filter_excluded_paths(raw_dirty_files, &args.excluded_files);
    PublishContextRequest {
        participant_id,
        expected_version: None,
        summary: args.summary,
        goal: args.goal,
        findings: args.findings,
        contracts: args.contracts,
        rejected_options: args.rejected_options,
        open_questions: args.open_questions,
        assumptions: args.assumptions,
        files,
        tool_name: None,
        branch_name: args
            .branch_name
            .or_else(|| git.as_ref().and_then(|g| g.branch_name.clone())),
        repo_identifier: args
            .repo_identifier
            .or_else(|| git.as_ref().and_then(|g| g.repo_identifier.clone())),
        head_commit: args
            .head_commit
            .or_else(|| git.as_ref().and_then(|g| g.head_commit.clone())),
        dirty_files,
        local_session_ref: args.local_session_ref,
        source_session_updated_at: args.source_session_updated_at,
        last_handoff_at: None,
        test_status: args.test_status,
        build_status: args.build_status,
        captured_at: None,
    }
}
