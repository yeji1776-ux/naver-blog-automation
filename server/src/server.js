// 메인 서버 — REST(모바일 웹앱) + WS(확장 브리지) + cron 스케줄러.
// 인증은 앞단 Cloudflare Access가 담당(이 서버는 Tailscale 내부에서만 노출 전제).
import http from 'node:http';
import { config } from './config.js';
import { getDb } from './db/db.js';
import { buildApp } from './api/rest.js';
import { attachBridge } from './api/ws.js';
import { startScheduler } from './cron/scheduler.js';

getDb(); // 스키마 부트스트랩

const app = buildApp();
const server = http.createServer(app);
attachBridge(server); // ws://.../bridge 에 확장 연결

server.listen(config.port, () => {
  console.log(`하레 서버 실행 중`);
  console.log(`  웹앱/REST : http://127.0.0.1:${config.port}/`);
  console.log(`  확장 WS   : ws://127.0.0.1:${config.port}/bridge`);
  console.log(`  Gemini키  : ${config.geminiApiKey ? '설정됨' : '미설정(초안 생성 불가)'}`);
  console.log(`  텔레그램  : ${config.telegramBotToken ? '설정됨' : '미설정(콘솔 알림)'}`);
});

// cron 스케줄러 상주(발견→초안→알림). NO_CRON=1로 끌 수 있음.
if (process.env.NO_CRON !== '1') {
  try { startScheduler(); } catch (e) { console.warn('[cron] 시작 실패:', e.message); }
}

process.on('SIGINT', () => { console.log('\n종료'); process.exit(0); });
