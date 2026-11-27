// 텔레그램 봇으로 폰에 보내기 — 리뷰(구글·네이버·카카오맵·캐치테이블 등)를 폰에서 복사해 각 앱에 올리려고.
// 봇 토큰(@BotFather)과 내 채팅 ID만 있으면 되고 서버는 필요 없다.
const KEY_TOKEN = 'tg_bot_token';
const KEY_CHAT = 'tg_chat_id';
const MAX_LEN = 3900;   // 텔레그램 메시지 한도 4096자 — 태그 여유를 둔다

export async function getTelegram() {
  const d = await chrome.storage.local.get([KEY_TOKEN, KEY_CHAT]);
  return { token: d[KEY_TOKEN] || '', chatId: d[KEY_CHAT] || '' };
}

export async function saveTelegram({ token, chatId }) {
  await chrome.storage.local.set({ [KEY_TOKEN]: (token || '').trim().replace(/^bot/, ''), [KEY_CHAT]: String(chatId || '').trim() });
}

async function call(token, method, body) {
  // 토큰의 ":"를 인코딩하면(%3A) 텔레그램이 404 Not Found를 준다 — 그대로 붙인다
  if (!/^\d+:[\w-]+$/.test(token)) throw new Error('봇 토큰 형식이 아니에요 — @BotFather가 준 "123456789:ABC..." 전체를 붙여넣으세요');
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`텔레그램 ${method} 실패: ${data.description || res.status}`);
  return data.result;
}

// 봇에게 아무 메시지나 보낸 뒤 호출 → 가장 최근 대화의 채팅 ID
export async function findChatId(token) {
  const updates = await call(token, 'getUpdates', {});
  for (let i = updates.length - 1; i >= 0; i--) {
    const chat = updates[i]?.message?.chat;
    if (chat?.id) return { chatId: String(chat.id), name: chat.first_name || chat.username || '' };
  }
  return null;
}

// 채팅 ID는 숫자(개인 대화). 텔레그램 아이디(@사용자명)로는 봇이 보낼 수 없다.
function checkChatId(chatId) {
  if (!/^-?\d+$/.test(chatId)) throw new Error('채팅 ID는 숫자예요(텔레그램 아이디 아님) — 봇에게 메시지를 보낸 뒤 "채팅 ID 찾기"를 누르세요');
}

const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

// 제목(굵게) + 본문(코드 블록 — 폰 텔레그램에서 복사 버튼 한 번으로 복사). 길면 나눠 보낸다.
export async function sendCopyable({ heading, text }) {
  const { token, chatId } = await getTelegram();
  if (!token || !chatId) throw new Error('설정에서 텔레그램 봇 토큰·채팅 ID를 먼저 등록하세요');
  checkChatId(chatId);
  const body = String(text || '').trim();
  const chunks = [];
  for (let i = 0; i < body.length; i += MAX_LEN) chunks.push(body.slice(i, i + MAX_LEN));
  if (!chunks.length) chunks.push('');
  for (let i = 0; i < chunks.length; i++) {
    const head = heading ? `<b>${esc(heading)}</b>${chunks.length > 1 ? ` (${i + 1}/${chunks.length})` : ''}\n` : '';
    await call(token, 'sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text: `${head}<pre>${esc(chunks[i])}</pre>`,
      disable_web_page_preview: true,
    });
  }
}

export async function sendPlain(text) {
  const { token, chatId } = await getTelegram();
  if (!token || !chatId) throw new Error('설정에서 텔레그램 봇 토큰·채팅 ID를 먼저 등록하세요');
  checkChatId(chatId);
  await call(token, 'sendMessage', { chat_id: chatId, text: String(text || '').slice(0, 4000), disable_web_page_preview: true });
}
