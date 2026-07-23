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

// 서비스 버전 — iMac 서버/기능 변경 시 여기서 올린다. 웹앱·/api/status에 표기돼
// 어떤 버전이 도는지(업그레이드 헷갈림 방지) 확인 가능.
export const APP_VERSION = '1.7.0';

export const config = {
  root: ROOT,
  version: APP_VERSION,
  dbPath: process.env.DB_PATH || path.join(ROOT, 'data', 'app.db'),

  // Gemini (초안 생성). draft 단계에서만 필요.
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite',

  // 자동 초안화에서 '내 글 답글'을 포함할지. 기본 false — 답방만 자동 생성(토큰 절약).
  // 답글은 웹앱 '새 답글 찾기'를 눌러 명시 요청할 때만 초안 생성한다.
  // 다시 자동 생성하려면 AUTO_DRAFT_REPLY=1.
  autoDraftReply: ['1', 'true', 'yes'].includes(String(process.env.AUTO_DRAFT_REPLY || '').toLowerCase()),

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

  // 모바일 웹앱 비밀번호. CF 터널(외부) 접속에만 요구하고, 로컬/확장(127.0.0.1 직결)은 무인증.
  // 비워두면 게이트 OFF(무인증) — 외부 노출 시엔 반드시 설정할 것.
  appPassword: process.env.APP_PASSWORD || '',
};

export function requireGemini() {
  if (!config.geminiApiKey) {
    throw new Error('GEMINI_API_KEY 미설정 (.env 또는 환경변수). 초안 생성 불가.');
  }
}
