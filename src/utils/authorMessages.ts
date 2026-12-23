/**
 * HỘP NHẮN TIN CHO TÁC GIẢ — Tronde/Edumix 2025 (thầy duyệt 23/12/2026).
 * Giáo viên gửi góp ý/báo lỗi về Firebase edumaster-online hiện có
 * (node tronde_author_messages); thầy xem trong panel Admin 2 lớp sẵn có.
 * Chỉ kèm phiên bản app + thông tin máy cơ bản — KHÔNG gửi nội dung đề thi.
 * Không đụng đăng nhập/mở khoá/khoá lưu trữ cũ.
 */
import { defaultFetch, fbGet, fbPatch, fbPut, fbUrl } from './teacherLicense';

export const APP_VERSION = 'Bản V1.2 · 10:39';
export const MESSAGES_NODE = 'tronde_author_messages';
export const LS_LAST_SENT = 'tronde_author_msg_last';
export const SEND_COOLDOWN_MS = 60 * 1000;
export const MAX_NAME = 80;
export const MAX_CONTACT = 30;
export const MAX_MESSAGE = 1000;

export interface AuthorMessage {
  id: string;
  name: string;
  contact: string;
  message: string;
  at: number;
  read: boolean;
  appVersion: string;
  deviceId: string;
  ua: string;
  screen: string;
  lang: string;
}

export function validateAuthorMessage(name: string, contact: string, message: string): string | null {
  if (!name.trim()) return 'Thầy cô điền họ tên nhé.';
  if (name.trim().length > MAX_NAME) return `Họ tên tối đa ${MAX_NAME} ký tự nhé.`;
  if (contact.trim().length > MAX_CONTACT) return `Điện thoại/Zalo tối đa ${MAX_CONTACT} ký tự nhé.`;
  if (message.trim().length < 5) return 'Thầy cô ghi nội dung góp ý/báo lỗi nhé.';
  if (message.trim().length > MAX_MESSAGE) return `Nội dung tối đa ${MAX_MESSAGE} ký tự nhé.`;
  return null;
}

/** Còn phải chờ bao lâu (ms) trước lần gửi kế tiếp trên máy này. */
export function cooldownLeftMs(lastSentAt: number, now: number): number {
  const left = SEND_COOLDOWN_MS - (now - (lastSentAt || 0));
  return left > 0 ? left : 0;
}

export async function sendAuthorMessage(input: {
  name: string;
  contact: string;
  message: string;
  deviceId: string;
}): Promise<string> {
  const now = Date.now();
  const id = now.toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const record: Omit<AuthorMessage, 'id'> = {
    name: input.name.trim().slice(0, MAX_NAME),
    contact: input.contact.trim().slice(0, MAX_CONTACT),
    message: input.message.trim().slice(0, MAX_MESSAGE),
    at: now,
    read: false,
    appVersion: APP_VERSION,
    deviceId: input.deviceId || '',
    ua: ((navigator as any)?.userAgent || '').slice(0, 140),
    screen: `${window.screen?.width || 0}x${window.screen?.height || 0}`,
    lang: navigator.language || '',
  };
  await fbPut(defaultFetch, `${MESSAGES_NODE}/${id}`, record);
  try { localStorage.setItem(LS_LAST_SENT, String(now)); } catch { /* bỏ qua */ }
  return id;
}

export async function fetchAuthorMessages(): Promise<AuthorMessage[]> {
  const raw = await fbGet(defaultFetch, MESSAGES_NODE);
  if (!raw || typeof raw !== 'object') return [];
  return Object.keys(raw)
    .map((id) => ({ id, ...(raw[id] || {}) } as AuthorMessage))
    .sort((a, b) => (b.at || 0) - (a.at || 0));
}

export async function setAuthorMessageRead(id: string, read: boolean): Promise<void> {
  await fbPatch(defaultFetch, `${MESSAGES_NODE}/${id}`, { read });
}

export async function deleteAuthorMessage(id: string): Promise<void> {
  const res = await defaultFetch(fbUrl(`${MESSAGES_NODE}/${id}`), { method: 'DELETE' });
  if (!res.ok) throw new Error('FB DELETE ' + id + ' -> ' + res.status);
}
