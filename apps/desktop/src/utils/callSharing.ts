import type { PublishContextRequest } from '../types/protocol';

// Construct a new allowlisted payload. Never spread a discovered session or a private L0 draft.
export function reviewedSummary(summary: string | null, question: string): PublishContextRequest | undefined {
  if (!summary?.trim()) return undefined;
  return {
    participant_id: '00000000-0000-0000-0000-000000000000',
    summary: summary.trim(), goal: question,
    findings: [], contracts: [], rejected_options: [], open_questions: [], assumptions: [],
    files: [], dirty_files: [],
  };
}
