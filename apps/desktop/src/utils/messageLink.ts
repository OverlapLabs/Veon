import type { MessagePosition } from '../types/protocol';

export function messageLink({ room_id, seq }: MessagePosition) {
  return `veon://rooms/${room_id}/messages/${seq}`;
}

export function parseMessageLink(text: string): MessagePosition | null {
  const match = /^veon:\/\/rooms\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\/messages\/([1-9][0-9]{0,15})$/.exec(text.trim());
  return match && Number.isSafeInteger(Number(match[2])) ? { room_id: match[1], seq: Number(match[2]) } : null;
}
