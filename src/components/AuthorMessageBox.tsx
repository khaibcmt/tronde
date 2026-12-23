import React, { useCallback, useEffect, useState } from 'react';
import {
  AuthorMessage,
  LS_LAST_SENT,
  MAX_CONTACT,
  MAX_MESSAGE,
  MAX_NAME,
  cooldownLeftMs,
  deleteAuthorMessage,
  fetchAuthorMessages,
  sendAuthorMessage,
  setAuthorMessageRead,
  validateAuthorMessage,
} from '../utils/authorMessages';

/**
 * Hộp nhắn tin cho tác giả: nút "Nhắn cho tác giả" cho mọi giáo viên;
 * nút "Hộp tin nhắn" + panel xem tin chỉ hiện khi đang ở quyền Admin
 * (2 lớp khoá hiện có). Không đụng đăng nhập/mở khoá.
 */

const overlayStyle: React.CSSProperties = {
  position: 'fixed', inset: 0, background: 'rgba(2,6,23,0.72)', zIndex: 999990,
  display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '14px',
  fontFamily: "'Times New Roman', Times, serif",
};
const cardStyle: React.CSSProperties = {
  background: 'linear-gradient(160deg, #111c33, #0b1220)', color: '#e2e8f0',
  width: '100%', maxWidth: '520px', borderRadius: '16px', border: '2px solid #6366f1',
  boxShadow: '0 18px 50px rgba(0,0,0,0.5)', maxHeight: '88vh', overflowY: 'auto', padding: '20px 22px',
};
const inputStyle: React.CSSProperties = {
  width: '100%', boxSizing: 'border-box', padding: '10px 12px', borderRadius: '9px',
  border: '1.5px solid #475569', background: '#0f172a', color: '#f8fafc', fontSize: '15px', fontWeight: 600,
  fontFamily: "'Times New Roman', Times, serif",
};
const labelStyle: React.CSSProperties = { display: 'block', fontSize: '13.5px', fontWeight: 800, margin: '10px 0 4px', color: '#c7d2fe' };
const primaryBtn: React.CSSProperties = {
  padding: '11px 18px', border: 0, borderRadius: '10px', background: 'linear-gradient(135deg,#2e9e4f,#15803d)',
  color: '#fff', fontWeight: 900, fontSize: '15px', cursor: 'pointer',
};
const ghostBtn: React.CSSProperties = {
  padding: '11px 16px', border: '1.5px solid #475569', borderRadius: '10px', background: 'transparent',
  color: '#cbd5e1', fontWeight: 800, fontSize: '14.5px', cursor: 'pointer',
};
const smallBtn: React.CSSProperties = {
  padding: '6px 12px', border: 0, borderRadius: '8px', color: '#fff', fontWeight: 800, fontSize: '13px', cursor: 'pointer',
};

interface Props {
  isAdmin: boolean;
  deviceId: string;
  userName?: string;
}

export function AuthorMessageBox({ isAdmin, deviceId, userName }: Props) {
  const [showSend, setShowSend] = useState(false);
  const [name, setName] = useState('');
  const [contact, setContact] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);

  const [showInbox, setShowInbox] = useState(false);
  const [messages, setMessages] = useState<AuthorMessage[]>([]);
  const [inboxBusy, setInboxBusy] = useState(false);
  const [inboxError, setInboxError] = useState('');
  const [unread, setUnread] = useState(0);

  const refreshUnread = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const list = await fetchAuthorMessages();
      setUnread(list.filter((m) => !m.read).length);
    } catch { /* lỗi mạng: giữ nguyên, không chặn app */ }
  }, [isAdmin]);

  useEffect(() => { refreshUnread(); }, [refreshUnread]);

  const openSend = () => {
    setError('');
    setSent(false);
    if (!name && userName) setName(userName);
    setShowSend(true);
  };

  const submit = async () => {
    const err = validateAuthorMessage(name, contact, message);
    if (err) { setError(err); return; }
    let last = 0;
    try { last = +(localStorage.getItem(LS_LAST_SENT) || 0) || 0; } catch { last = 0; }
    const left = cooldownLeftMs(last, Date.now());
    if (left > 0) {
      setError(`Thầy cô vừa gửi xong, chờ ${Math.ceil(left / 1000)} giây nữa rồi gửi tiếp nhé.`);
      return;
    }
    setBusy(true);
    setError('');
    try {
      await sendAuthorMessage({ name, contact, message, deviceId });
      setSent(true);
      setMessage('');
      refreshUnread();
    } catch {
      setError('Gửi chưa được — kiểm tra mạng rồi thử lại nhé.');
    }
    setBusy(false);
  };

  const loadInbox = useCallback(async () => {
    setInboxBusy(true);
    setInboxError('');
    try {
      const list = await fetchAuthorMessages();
      setMessages(list);
      setUnread(list.filter((m) => !m.read).length);
    } catch {
      setInboxError('Chưa tải được tin nhắn — kiểm tra mạng rồi thử lại.');
    }
    setInboxBusy(false);
  }, []);

  const openInbox = () => {
    setShowInbox(true);
    loadInbox();
  };

  const toggleRead = async (m: AuthorMessage) => {
    setInboxBusy(true);
    try {
      await setAuthorMessageRead(m.id, !m.read);
      await loadInbox();
    } catch {
      setInboxError('Đổi trạng thái chưa được — thử lại nhé.');
      setInboxBusy(false);
    }
  };

  const remove = async (m: AuthorMessage) => {
    if (!window.confirm('Xoá tin nhắn này?')) return;
    setInboxBusy(true);
    try {
      await deleteAuthorMessage(m.id);
      await loadInbox();
    } catch {
      setInboxError('Xoá chưa được — thử lại nhé.');
      setInboxBusy(false);
    }
  };

  const fmtTime = (ts: number) => {
    if (!ts) return '';
    try { return new Date(ts).toLocaleString('vi-VN'); } catch { return ''; }
  };

  return (
    <>
      <button
        type="button"
        onClick={openSend}
        className="px-3 py-1 rounded-xl text-xs font-black text-white btn-3d-indigo flex items-center gap-1.5 cursor-pointer shadow-2xs"
        title="Gửi góp ý hoặc báo lỗi cho tác giả"
      >
        <i className="fa-solid fa-envelope text-emerald-300" />
        <span>Nhắn cho tác giả</span>
      </button>

      {isAdmin && (
        <button
          type="button"
          onClick={openInbox}
          className="px-3 py-1 rounded-xl text-xs font-black text-white btn-3d-indigo flex items-center gap-1.5 cursor-pointer shadow-2xs"
          title="Panel Admin: tin nhắn giáo viên gửi cho tác giả"
        >
          <i className="fa-solid fa-inbox text-amber-300" />
          <span>Hộp tin nhắn{unread > 0 ? ` (${unread} mới)` : ''}</span>
        </button>
      )}

      {showSend && (
        <div style={overlayStyle} onClick={(e) => { if (e.target === e.currentTarget) setShowSend(false); }}>
          <div style={cardStyle}>
            <div style={{ textAlign: 'center', fontSize: '19px', fontWeight: 900, color: '#facc15' }}>💌 NHẮN CHO TÁC GIẢ</div>
            {sent ? (
              <>
                <p style={{ fontSize: '15.5px', fontWeight: 700, textAlign: 'center', margin: '16px 0 4px', lineHeight: 1.6 }}>
                  ✅ Đã gửi! Cảm ơn thầy cô đã góp ý.
                </p>
                <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '14px' }}>
                  <button type="button" style={primaryBtn} onClick={() => setShowSend(false)}>Đóng</button>
                </div>
              </>
            ) : (
              <>
                <label style={labelStyle}>Họ tên</label>
                <input style={inputStyle} value={name} maxLength={MAX_NAME} autoFocus
                  onChange={(e) => setName(e.target.value)} placeholder="Họ tên thầy cô" />
                <label style={labelStyle}>Điện thoại/Zalo (không bắt buộc)</label>
                <input style={inputStyle} value={contact} maxLength={MAX_CONTACT}
                  onChange={(e) => setContact(e.target.value)} placeholder="Để tác giả liên hệ lại khi cần" />
                <label style={labelStyle}>Nội dung góp ý/báo lỗi</label>
                <textarea style={{ ...inputStyle, minHeight: '110px', resize: 'vertical' }} value={message} maxLength={MAX_MESSAGE}
                  onChange={(e) => setMessage(e.target.value)}
                  placeholder="Ví dụ: file đề của em tải lên mất Phần I..." />
                <div style={{ fontSize: '12px', color: '#94a3b8', textAlign: 'right', marginTop: '3px' }}>
                  {message.length}/{MAX_MESSAGE}
                </div>
                {error && <p style={{ color: '#fca5a5', fontWeight: 700, fontSize: '14px', margin: '8px 0 0' }}>{error}</p>}
                <div style={{ display: 'flex', gap: '10px', marginTop: '14px', justifyContent: 'flex-end' }}>
                  <button type="button" style={ghostBtn} onClick={() => setShowSend(false)}>Huỷ</button>
                  <button type="button" style={primaryBtn} disabled={busy} onClick={submit}>
                    {busy ? '⏳ Đang gửi...' : '📩 Gửi tin'}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {showInbox && isAdmin && (
        <div style={overlayStyle} onClick={(e) => { if (e.target === e.currentTarget) setShowInbox(false); }}>
          <div style={{ ...cardStyle, maxWidth: '640px' }}>
            <div style={{ fontSize: '19px', fontWeight: 900, color: '#facc15' }}>
              📬 HỘP TIN NHẮN (Admin){unread > 0 ? ` — ${unread} tin mới` : ''}
            </div>
            {inboxError && <p style={{ color: '#fca5a5', fontWeight: 700, fontSize: '14px', margin: '10px 0 0' }}>{inboxError}</p>}
            {inboxBusy && <p style={{ fontSize: '14.5px', margin: '12px 0 0' }}>⏳ Đang tải...</p>}
            {!inboxBusy && messages.length === 0 && !inboxError && (
              <p style={{ fontSize: '14.5px', color: '#94a3b8', margin: '12px 0 0' }}>Chưa có tin nhắn nào.</p>
            )}
            <div style={{ marginTop: '10px' }}>
              {messages.map((m) => (
                <div key={m.id} style={{
                  border: m.read ? '1.5px solid #334155' : '2px solid #facc15',
                  borderRadius: '10px', padding: '9px 12px', margin: '7px 0', fontSize: '14px', lineHeight: 1.55,
                  opacity: m.read ? 0.75 : 1,
                }}>
                  <b>{m.name || '?'}</b>
                  {m.contact ? <> • 📱 {m.contact}</> : null}
                  {' • '}{fmtTime(m.at)}
                  {!m.read && <span style={{ color: '#facc15', fontWeight: 900 }}> • MỚI</span>}
                  <div style={{ whiteSpace: 'pre-wrap', margin: '4px 0' }}>{m.message}</div>
                  <div style={{ fontSize: '12px', color: '#94a3b8' }}>
                    {m.appVersion || ''}{m.deviceId ? ` • ${m.deviceId}` : ''}{m.screen ? ` • ${m.screen}` : ''}
                  </div>
                  <div style={{ display: 'flex', gap: '8px', marginTop: '7px' }}>
                    <button type="button" disabled={inboxBusy} onClick={() => toggleRead(m)}
                      style={{ ...smallBtn, background: m.read ? '#475569' : '#2e9e4f' }}>
                      {m.read ? 'Đánh dấu chưa đọc' : '✔️ Đã đọc'}
                    </button>
                    <button type="button" disabled={inboxBusy} onClick={() => remove(m)}
                      style={{ ...smallBtn, background: '#dc2626' }}>
                      🗑️ Xoá
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', gap: '10px', marginTop: '14px', justifyContent: 'flex-end' }}>
              <button type="button" style={ghostBtn} onClick={loadInbox}>↻ Tải lại</button>
              <button type="button" style={ghostBtn} onClick={() => setShowInbox(false)}>Đóng</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
