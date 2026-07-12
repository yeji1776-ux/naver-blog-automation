// Phase 0b 스파이크 — 제출 브리지 WS 서버(측정 하네스).
//
// 목적(플랜 리스크 #2): 서버→WS→offscreen→SW→executeScript 경로로 단일 댓글 제출이
// end-to-end로 완주하는가? 페이지 내 타이핑(수십초~분) 동안 MV3 서비스워커가
// 살아남는가(keepalive 유효성)? 를 실측한다.
//
// 실행:
//   npm install            # 최초 1회 (ws)
//   node spike-submit-server.js "https://blog.naver.com/내블로그ID/로그번호" "테스트 댓글입니다"
//
// 그다음 iMac Chrome에서 확장(feat/remote-bridge-spike 브랜치)을 로드하고
// SW 콘솔에서:  chrome.storage.local.set({ spike_bridge_enabled: true })  후 확장 리로드.
// 확장이 이 서버에 붙으면 자동으로 submit.job을 보낸다.
//
// ⚠️ 안전: 반드시 "본인 블로그 글"을 대상으로 테스트하세요(자기 글에 자기 댓글 = 안전).

import { WebSocketServer } from 'ws';

const PORT = 8787;
const HOST = '127.0.0.1';

const url = process.argv[2];
const text = process.argv[3] || '테스트 댓글입니다 :)';
if (!url) {
  console.error('사용법: node spike-submit-server.js "<본인 블로그 글 URL>" "<댓글 텍스트>"');
  process.exit(1);
}

const wss = new WebSocketServer({ host: HOST, port: PORT });
console.log(`제출 브리지 스파이크 서버 대기 중 → ws://${HOST}:${PORT}`);
console.log(`대상 URL: ${url}`);
console.log(`댓글    : ${text}`);
console.log('확장(스파이크 브랜치)이 붙으면 자동으로 job을 보냅니다. Ctrl+C로 종료.\n');

let jobSeq = 0;
const pending = new Map(); // jobId -> { t0, tAck }

function nowStr() { return new Date().toISOString().slice(11, 23); }

wss.on('connection', (ws, req) => {
  console.log(`[${nowStr()}] 클라이언트 접속 (${req.socket.remoteAddress})`);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (_) { return; }

    if (msg.type === 'hello') {
      console.log(`[${nowStr()}] hello role=${msg.role}`);
      // 확장이 붙으면 즉시 job 전송.
      const jobId = `spike-${++jobSeq}`;
      pending.set(jobId, { t0: Date.now() });
      const job = { type: 'submit.job', jobId, feature: 'comment-main', target: { url }, text, speed: 'normal' };
      ws.send(JSON.stringify(job));
      console.log(`[${nowStr()}] → submit.job 전송 (${jobId})`);
      return;
    }

    if (msg.type === 'submit.ack') {
      const p = pending.get(msg.jobId);
      if (p) p.tAck = Date.now();
      console.log(`[${nowStr()}] ← ack (${msg.jobId})`);
      return;
    }

    if (msg.type === 'submit.result') {
      const p = pending.get(msg.jobId) || {};
      const total = p.t0 ? Date.now() - p.t0 : null;
      console.log(`[${nowStr()}] ← result (${msg.jobId})`);
      console.log('   결과:', JSON.stringify({
        ok: msg.ok, submitted: msg.submitted, reason: msg.reason,
        limited: msg.limited, hardLimit: msg.hardLimit, skipped: msg.skipped, detail: msg.detail,
      }));
      console.log(`   확장측 소요: ${msg.elapsedMs}ms | 서버 왕복 총: ${total}ms`);
      console.log('\n──────── 판정 ────────');
      if (msg.ok && msg.submitted) {
        console.log('✅ end-to-end 제출 성공 → 브리지(offscreen+SW keepalive) 아키텍처 유효.');
      } else if (msg.reason === 'sw-port-closed' || msg.reason === 'sw-timeout') {
        console.log('❌ 제출 도중 SW가 종료됨 → keepalive 부족. native messaging host 폴백 검토.');
      } else if (msg.reason === 'rate-limited') {
        console.log('🟡 네이버 제한 감지(정상 경로). 제한 신호가 서버까지 잘 전달됨 — 다른 글로 재시도.');
      } else {
        console.log(`🟡 제출 미완(reason=${msg.reason}). 경로는 동작, 대상/폼 이슈 가능 — 로그 확인.`);
      }
      pending.delete(msg.jobId);
      return;
    }

    if (msg.type === 'pong') return;
  });

  ws.on('close', () => console.log(`[${nowStr()}] 클라이언트 끊김`));
  ws.on('error', (e) => console.log(`[${nowStr()}] WS 오류: ${e.message}`));
});

wss.on('error', (e) => {
  console.error('서버 오류:', e.message);
  if (e.code === 'EADDRINUSE') console.error(`포트 ${PORT} 사용 중 — 다른 프로세스 종료 후 재시도.`);
  process.exit(1);
});
