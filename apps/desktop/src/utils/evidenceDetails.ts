import type { EvidenceRecord, ParticipantSummary, ProjectMember } from '../types/protocol';

type Person = Pick<ProjectMember, 'user_id' | 'display_name'> |
  Pick<ParticipantSummary, 'kind' | 'owner_user_id' | 'display_name'>;

const kinds = new Map([
  ['test', '测试记录'], ['test_pass', '测试记录'],
  ['build', '构建记录'], ['build_pass', '构建记录'],
  ['commit', '代码提交'], ['pr', '合并请求'], ['pr_merged', '合并请求'],
  ['artifact', '交付物'], ['prod_verified', '线上验证'],
]);

const signed = /^(.*) \(([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\)$/is;

export function evidenceDetails(ev: EvidenceRecord, people: readonly Person[]) {
  const kind = ev.kind.trim().toLowerCase();
  const ref = ev.reference.trim();
  // A project receipt deliberately carries neither a source reference nor a reviewer.
  if (ev.kind === '验收记录' && (!ref || ref === `evidence:${ev.id}`)) {
    return { label: '验收回执', reference: '' };
  }
  if (kind !== 'human_signoff') {
    return { label: kinds.get(kind) ?? ev.kind, reference: ref };
  }
  const match = ref.match(signed);
  const legacyId = ref.startsWith('user:') ? ref.slice(5) : undefined;
  const person = legacyId && people.find((p) => 'user_id' in p
    ? p.user_id === legacyId : p.kind === 'human' && p.owner_user_id === legacyId);
  // Retain the name at signing time. An old user:ID may outlive room membership.
  const name = match?.[1].trim() || (person && person.display_name);
  return {
    label: name ? `人工验收 · ${name}` : '人工验收',
    reference: match || legacyId ? '' : ref,
  };
}
