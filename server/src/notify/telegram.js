// 텔레그램 알림 (알림 전용). 토큰/챗ID 없으면 콘솔로만 출력.
import { config } from '../config.js';

export async function notify(text) {
  if (!config.telegramBotToken || !config.telegramChatId) {
    console.log('[notify]', text);
    return { ok: false, reason: 'no-telegram-config' };
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: config.telegramChatId, text, disable_web_page_preview: true }),
    });
    const j = await res.json().catch(() => ({}));
    if (!j.ok) console.warn('[notify] 텔레그램 실패:', j.description || res.status);
    return { ok: !!j.ok };
  } catch (e) {
    console.warn('[notify] 텔레그램 오류:', e.message);
    return { ok: false, reason: e.message };
  }
}
