// 서버 설정 — 환경변수(+선택적 .env) 로드. 외부 의존성 없이 .env를 간단 파싱.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// .env 최소 파서 (dotenv 의존성 회피). KEY=VALUE 줄만 처리, # 주석/빈줄 무시.
function loadDotEnv() {
  const p = path.join(ROOT, '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf('=');
    if (i < 0) continue;
    const k = s.slice(0, i).trim();
    let v = s.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}
loadDotEnv();

export const config = {
  root: ROOT,
  dbPath: process.env.DB_PATH || path.join(ROOT, 'data', 'app.db'),

  // Gemini (초안 생성). draft 단계에서만 필요.
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite',

  // 하레 블로그(스타일/본인 식별용). 현 Phase1에선 필수 아님.
  myBlogId: process.env.MY_BLOG_ID || '',

  // 친구별 최근 글 몇 개까지 훑을지.
  friendfeedRecentN: Number(process.env.FRIENDFEED_RECENT_N || 3),

  // 네이버 NID 쿠키(cbox 등 인증 필요 시). Phase1 friendfeed는 공개 RSS라 불필요.
  naverCookie: process.env.NAVER_COOKIE ||
    ([process.env.NID_AUT && `NID_AUT=${process.env.NID_AUT}`,
      process.env.NID_SES && `NID_SES=${process.env.NID_SES}`].filter(Boolean).join('; ') || null),

  // HTTP(REST+웹앱) + WS(확장 브리지) 서버 포트. 인증은 앞단 CF Access가 담당.
  port: Number(process.env.PORT || 8788),
  // 제출 간 최소 간격(ms) — 도배 방지 페이싱.
  submitGapMs: Number(process.env.SUBMIT_GAP_MS || 45000),

  // 텔레그램 알림(선택). 없으면 콘솔로만.
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  telegramChatId: process.env.TELEGRAM_CHAT_ID || '',
};

export function requireGemini() {
  if (!config.geminiApiKey) {
    throw new Error('GEMINI_API_KEY 미설정 (.env 또는 환경변수). 초안 생성 불가.');
  }
}
