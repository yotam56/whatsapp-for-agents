import { createHash } from 'node:crypto';
import { BridgeError } from './errors.js';

export function normalizeJid(value) {
  const raw = typeof value === 'string' ? value : value?._serialized;
  if (typeof raw !== 'string' || !raw) return null;
  return raw.replace(/@s\.whatsapp\.net$/i, '@c.us');
}

export function chatType(id) {
  if (typeof id !== 'string') return null;
  if (id.endsWith('@c.us') || id.endsWith('@lid')) return 'direct';
  if (id.endsWith('@g.us')) return 'group';
  if (id.endsWith('@broadcast')) return 'broadcast';
  if (id.endsWith('@newsletter')) return 'newsletter';
  return null;
}

export function isIgnoredChat(id) {
  const type = chatType(id);
  return type === 'broadcast' || type === 'newsletter';
}

export function parseChatId(input) {
  const bad = () => new BridgeError('invalid_target',
    'Chat id must be digits, or a valid @c.us, @lid or @g.us id.');
  if (typeof input !== 'string') throw bad();
  const value = normalizeJid(input);
  if (/^\+?\d{5,20}$/.test(value)) return `${value.replace('+', '')}@c.us`;
  if (/^\d+@(?:c\.us|lid)$/.test(value)) return value;
  if (/^\d[\d-]*@g\.us$/.test(value)) return value;
  throw bad();
}

// Same normalisation as 0.2: strip the true_/false_ prefix and trailing participant suffix.
export function messageKey(chat, id) {
  if (id.startsWith(`${chat}\x1f`)) return id;
  const prefix = /^(?:true|false)_[^_]+_(.+)$/.exec(id);
  const bare = prefix ? prefix[1].replace(/_[a-z0-9.:-]+@(?:c\.us|s\.whatsapp\.net|lid)$/i, '') : id;
  return `${chat}\x1f${bare}`;
}

export const eventIdFor = key =>
  `evt_${createHash('sha256').update(key).digest('hex').slice(0, 24)}`;

export const normalizeText = text =>
  String(text).replace(/\r\n/g, '\n').replace(/[​﻿]/g, '').trim();

export const textHash = text =>
  createHash('sha256').update(normalizeText(text)).digest('hex');

export const codePointLength = text => [...String(text)].length;
