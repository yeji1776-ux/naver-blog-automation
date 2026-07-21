// 텔레그램 알림 (알림 전용). 토큰/챗ID 없으면 콘솔로만 출력.
// TELEGRAM_CHAT_ID 는 `chatId` 또는 포럼 토픽용 `chatId:threadId` 형식을 지원한다.
// 예: -1003679807228:2699 → 그룹 -1003679807228 의 토픽(thread) 2699 로 전송.
import { config } from '../config.js';

// `-100…:2699` 를 { chatId:'-100…', threadId:2699 } 로 파싱.
// chat_id 자체가 음수(-100…)라 첫 '-'는 무시하고 뒤쪽 ':<숫자>' 만 스레드로 본다.
export function parseTelegramTarget(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const i = s.lastIndexOf(':');
  if (i > 0) {
    const thread = s.slice(i + 1);
    if (/^\d+$/.test(thread)) return { chatId: s.slice(0, i), threadId: Number(thread) };
  }
  return { chatId: s, threadId: null };
}

export async function notify(text) {
  if (!config.telegramBotToken || !config.telegramChatId) {
    console.log('[notify]', text);
    return { ok: false, reason: 'no-telegram-config' };
  }
  const target = parseTelegramTarget(config.telegramChatId);
  try {
    const body = { chat_id: target.chatId, text, disable_web_page_preview: true };
    if (target.threadId != null) body.message_thread_id = target.threadId;
    const res = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await res.json().catch(() => ({}));
    if (!j.ok) console.warn('[notify] 텔레그램 실패:', j.description || res.status);
    return { ok: !!j.ok };
  } catch (e) {
    console.warn('[notify] 텔레그램 오류:', e.message);
    return { ok: false, reason: e.message };
  }
}
