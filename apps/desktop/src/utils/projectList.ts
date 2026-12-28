import type { Project } from '../types/protocol';
import { later } from './timestamp.ts';

// PATCH can return nanoseconds. PostgreSQL reads the same revision back in microseconds.
function precision(timestamp: string) {
  return timestamp.replace(/(\.\d{6})\d+/, '$1');
}

export function newestProject(current: Project | undefined, incoming: Project) {
  return current?.id === incoming.id && later(precision(current.updated_at), precision(incoming.updated_at))
    ? current : incoming;
}

export function updateProjectRow(list: Project[], incoming: Project) {
  const current = list.find((p) => p.id === incoming.id);
  if (!current) return [incoming, ...list];
  const next = newestProject(current, incoming);
  return list.map((p) => p.id === incoming.id ? next : p);
}

export function refreshProjectRows(before: Project[], current: Project[], response: Project[]) {
  const known = new Set([...before, ...response].map((p) => p.id));
  const active = new Map(current.map((p) => [p.id, p]));
  // Keep creations made during the request. Older missing rows may have been revoked.
  return [...current.filter((p) => !known.has(p.id)), ...response.map((p) => newestProject(active.get(p.id), p))];
}
