// WS 브리지 서버 + 제출 디스패처.
// 확장(offscreen)이 /bridge로 붙으면, '승인(approved)'된 큐 항목을 하나씩 직렬로
// submit.job으로 보내고 결과로 큐 상태를 갱신한다. 도배 제한 시 백오프.
import { WebSocketServer } from 'ws';
import { config } from '../config.js';
import {
  nextApproved, markSubmitting, markDone, markFailed, requeueApproved, getById,
} from '../db/repos/queue.js';
import { notify } from '../notify/telegram.js';

let extSocket = null;      // 현재 확장 연결(단일)
let busy = false;          // 제출 1건 진행 중
let pending = null;        // { jobId, id, timer }
let dayHardStopped = false; // 일일 하드리밋 도달 시 중단

function log(...a) { console.log('[ws]', ...a); }
function send(obj) {
  try { if (extSocket && extSocket.readyState === 1) extSocket.send(JSON.stringify(obj)); return true; }
  catch (_) { return false; }
}

function buildJob(row) {
  const jobId = `${row.id}#${Date.now()}`;
  const text = row.edited || row.draft || '';
  // 내 글 답글: 답글 버튼(commentNo)을 눌러 등록 → PostView 페이지에서 진행.
  if (row.feature === 'reply') {
    return {
      type: 'submit.job', jobId, feature: 'comment-reply',
      target: {
        url: `https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(row.blog_id)}&logNo=${encodeURIComponent(row.log_no)}`,
        blogId: row.blog_id, logNo: row.log_no, commentNo: row.comment_no,
      },
      text, speed: 'normal',
    };
  }
  // friendfeed / visitback / neighbor: 상대 글에 메인 댓글.
  return {
    type: 'submit.job', jobId, feature: 'comment-main',
    target: { url: row.target_url, blogId: row.blog_id, logNo: row.log_no },
    text, speed: 'normal',
  };
}

export function kickDispatch() {
  if (busy || dayHardStopped) return;
  if (!extSocket || extSocket.readyState !== 1) return;
  const row = nextApproved();
  if (!row) return;
  busy = true;
  markSubmitting(row.id);
  const job = buildJob(row);
  pending = {
    jobId: job.jobId,
    id: row.id,
    timer: setTimeout(() => onResult({ jobId: job.jobId, ok: false, reason: 'timeout' }), 6 * 60 * 1000),
  };
  log(`→ submit.job ${row.id} (${row.user_name || row.blog_id})`);
  if (!send(job)) { // 전송 실패 → 되돌림
    requeueApproved(row.id, '확장 연결 없음');
    finishJob();
  }
}

function finishJob() {
  if (pending?.timer) clearTimeout(pending.timer);
  pending = null;
  busy = false;
  // 페이싱 후 다음 항목.
  setTimeout(kickDispatch, config.submitGapMs);
}

function onResult(msg) {
  if (!pending || msg.jobId !== pending.jobId) return; // 짝 안 맞는 결과 무시
  const id = pending.id;
  const row = getById(id);
  const who = row?.user_name || row?.blog_id || id;
  if (msg.ok && msg.submitted) {
    markDone(id, msg.submittedText || row?.edited || row?.draft || '');
    log(`✅ done ${id}`);
  } else if (msg.limited || msg.hardLimit) {
    requeueApproved(id, `네이버 제한: ${msg.limitMsg || ''}`);
    log(`🟡 limited ${id} (hard=${!!msg.hardLimit})`);
    if (msg.hardLimit) {
      dayHardStopped = true;
      notify(`⛔ 네이버 일일 제한 도달 — 오늘 제출 중단.\n마지막: ${who}\n${msg.limitMsg || ''}`);
    }
  } else if (msg.skipped) {
    markDone(id, ''); // 이미 내 댓글 등 → 완료로 간주
    log(`⏭️ skipped ${id} (${msg.reason})`);
  } else {
    markFailed(id, msg.reason || 'unknown');
    log(`❌ failed ${id} (${msg.reason})`);
  }
  finishJob();
}

export function attachBridge(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: '/bridge' });
  wss.on('connection', (ws) => {
    log('확장 연결됨');
    extSocket = ws;
    ws.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === 'hello') { log('hello', msg.role); dayHardStopped = false; kickDispatch(); return; }
      if (msg.type === 'submit.ack') { log(`ack ${msg.jobId}`); return; }
      if (msg.type === 'submit.result') { onResult(msg); return; }
      if (msg.type === 'pong') return;
    });
    ws.on('close', () => {
      log('확장 끊김');
      if (extSocket === ws) extSocket = null;
      // 진행 중이던 건은 되돌려 재연결 시 재시도.
      if (pending) { requeueApproved(pending.id, '제출 중 확장 끊김'); finishJobSilent(); }
    });
    ws.on('error', () => { try { ws.close(); } catch (_) {} });
  });
  return wss;
}

function finishJobSilent() {
  if (pending?.timer) clearTimeout(pending.timer);
  pending = null;
  busy = false;
}

export function bridgeStatus() {
  return { connected: !!(extSocket && extSocket.readyState === 1), busy, dayHardStopped };
}

export function resetDayStop() { dayHardStopped = false; }
