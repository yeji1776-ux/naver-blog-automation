// WS 브리지 서버 + 제출 디스패처.
// 확장(offscreen)이 /bridge로 붙으면, '승인(approved)'된 큐 항목을 하나씩 직렬로
// submit.job으로 보내고 결과로 큐 상태를 갱신한다. 도배 제한 시 백오프.
import { WebSocketServer } from 'ws';
import { config } from '../config.js';
import {
  nextApproved, markSubmitting, markDone, markFailed, requeueApproved, getById,
} from '../db/repos/queue.js';
import { notify } from '../notify/telegram.js';
import { kickDraft } from '../workers/draft-worker.js';

let extSocket = null;      // 현재 확장 연결(단일)
let busy = false;          // 제출 1건 진행 중
let pending = null;        // { jobId, id, timer }
let dayHardStopped = false; // 일일 하드리밋 도달 시 중단
// on-demand 발견 상태(웹앱 표시용). running: 진행중, last: 마지막 결과 요약.
let discover = { running: false, feature: null, startedAt: 0, timer: null, last: null };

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

// 웹앱 → 서버 → 확장: on-demand 발견 요청. 확장의 정본 발견 함수를 원격 실행시킨다.
// feature: 'reply' | 'visitback' | 'all'. 즉시 반환(발견은 확장에서 수 분 비동기 진행).
export function requestDiscover(feature = 'all', opts = {}) {
  if (!extSocket || extSocket.readyState !== 1) return { ok: false, reason: 'ext-disconnected' };
  if (discover.timer) clearTimeout(discover.timer);
  discover = {
    running: true, feature, startedAt: Date.now(), last: discover.last,
    // 안전장치: 확장이 결과를 안 돌려주면 6분 후 진행중 해제.
    timer: setTimeout(() => { discover = { ...discover, running: false, timer: null }; }, 6 * 60 * 1000),
  };
  if (!send({ type: 'discover.run', feature, opts })) {
    if (discover.timer) clearTimeout(discover.timer);
    discover = { ...discover, running: false, timer: null };
    return { ok: false, reason: 'send-failed' };
  }
  log(`→ discover.run (${feature})`);
  return { ok: true, feature };
}

// 웹앱 → 서버 → 확장: 진행 중 발견 멈춤 요청. 확장 발견 루프가 다음 반복에서 빠져나온다.
// (즉시 중단 아님 — 진행 중 항목 하나 끝난 뒤. 부분 결과는 저장됨.)
export function requestDiscoverStop() {
  if (!discover.running) return { ok: false, reason: 'not-running' };
  if (!extSocket || extSocket.readyState !== 1) return { ok: false, reason: 'ext-disconnected' };
  if (!send({ type: 'discover.stop' })) return { ok: false, reason: 'send-failed' };
  discover = { ...discover, stopping: true };
  log('→ discover.stop');
  return { ok: true };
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

// CF 터널을 거친 요청은 Cf-Ray 헤더가 붙는다. /bridge는 iMac 로컬 확장 전용이므로
// 터널(외부) 업그레이드는 거부 — 로컬 직결(확장)만 허용.
function isTunneled(req) {
  const h = req.headers || {};
  return !!(h['cf-ray'] || h['cf-connecting-ip']);
}

export function attachBridge(httpServer) {
  const wss = new WebSocketServer({
    server: httpServer,
    path: '/bridge',
    verifyClient: (info, cb) => {
      if (isTunneled(info.req)) { log('외부(터널) /bridge 접속 거부'); cb(false, 403, 'Forbidden'); return; }
      cb(true);
    },
  });
  wss.on('connection', (ws) => {
    log('확장 연결됨');
    extSocket = ws;
    ws.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === 'hello') { log('hello', msg.role); dayHardStopped = false; kickDispatch(); return; }
      if (msg.type === 'submit.ack') { log(`ack ${msg.jobId}`); return; }
      if (msg.type === 'submit.result') { onResult(msg); return; }
      if (msg.type === 'discover.ack') { log(`discover.ack (${msg.feature})`); return; }
      if (msg.type === 'discover.result') {
        if (discover.timer) clearTimeout(discover.timer);
        const r = msg.result || {};
        const summary = {
          at: Date.now(), feature: msg.feature, ok: !!msg.ok,
          reply: r.reply || null, visitback: r.visitback || null, reason: msg.reason || null,
        };
        log(`discover.result (${msg.feature})`, msg.ok ? 'ok' : `실패:${msg.reason || ''}`);
        discover = { running: false, feature: msg.feature, startedAt: discover.startedAt, timer: null, last: summary };
        // 발견으로 새로 생긴/기존에 밀린 'new' 항목을 초안화 → 웹앱 승인함에 등장.
        kickDraft();
        return;
      }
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
  return {
    connected: !!(extSocket && extSocket.readyState === 1), busy, dayHardStopped,
    discover: { running: discover.running, feature: discover.feature, stopping: !!discover.stopping, last: discover.last },
  };
}

export function resetDayStop() { dayHardStopped = false; }
