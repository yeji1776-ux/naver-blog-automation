// 원격 브리지 스파이크 — 서비스워커(SW) 측 (Phase 0b).
// offscreen 문서가 WS로 받은 submit.job을 여기서 실제로 수행한다.
// chrome.tabs / chrome.scripting / chrome.debugger는 SW(및 확장 페이지)에서만 가능.
//
// 측정 대상: 페이지 내 타이핑(수십초~분) 동안 SW가 executeScript await를 유지하는가.
// keepalive(주기적 chrome API 호출)로 30s 유휴 종료를 막는다.

import {
  SPEED_PRESETS,
  installDialogHookPageScript,
  autoTypeMainCommentPageScript,
  autoTypeCommentReplyPageScript,
  autoTypeAbortPageScript,
} from '../lib/auto-type.js';
import { KEEPALIVE_INTERVAL_MS, isBridgeEnabled } from './bridge-config.js';

let runningTabId = null;
let keepAliveTimer = null;
let keepAliveRefs = 0;

function log(...a) { console.log('[bridge/sw]', ...a); }

// keepalive: 주기적 chrome API 호출로 SW 유휴 타이머를 리셋.
// 참조 카운트 — 제출·자동발견이 동시에 잡아도 마지막 사용자가 끝낼 때만 정지한다.
export function startKeepAlive() {
  keepAliveRefs++;
  if (keepAliveTimer) return;
  keepAliveTimer = setInterval(() => {
    chrome.runtime.getPlatformInfo(() => void chrome.runtime.lastError);
  }, KEEPALIVE_INTERVAL_MS);
}
export function stopKeepAlive() {
  keepAliveRefs = Math.max(0, keepAliveRefs - 1);
  if (keepAliveRefs > 0) return;
  if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
}

// ── offscreen 문서 보장 ─────────────────────────────────────────────
const OFFSCREEN_PATH = 'bridge/offscreen.html';

async function hasOffscreen() {
  try {
    if (chrome.runtime.getContexts) {
      const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      return ctx.length > 0;
    }
  } catch (_) {}
  return false;
}

export async function ensureOffscreen() {
  if (!(await isBridgeEnabled())) return;
  if (await hasOffscreen()) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['WORKERS'],
      justification: '로컬 자동화 서버와의 WebSocket 연결을 상주 유지(원격 제출 브리지)',
    });
    log('offscreen 문서 생성됨');
  } catch (e) {
    // 이미 존재 등은 무시
    if (!/single offscreen/i.test(e.message)) log('offscreen 생성 실패', e.message);
  }
}

// ── 탭 열기 (visitback.openPostTab와 동일 동작) ────────────────────
function openPostTab(url) {
  return new Promise((resolve) => {
    chrome.tabs.create({ url, active: true }, (tab) => {
      const tid = tab.id;
      const onUpd = (id, info) => {
        if (id !== tid) return;
        if (info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(onUpd);
          setTimeout(() => resolve(tab), 1500);
        }
      };
      chrome.tabs.onUpdated.addListener(onUpd);
      setTimeout(() => { chrome.tabs.onUpdated.removeListener(onUpd); resolve(tab); }, 12000);
    });
  });
}

// 댓글 cfg 구성 (visitback와 동일: 정상속도 ×1.4, 즉시 스크롤, 제출).
function buildCommentCfg(speed = 'normal') {
  const preset = SPEED_PRESETS[speed] || SPEED_PRESETS.normal;
  const cfg = { ...preset, submit: true, scrollMode: 'instant' };
  for (const k of ['minMs', 'maxMs', 'jamoMinMs', 'jamoMaxMs']) {
    if (cfg[k]) cfg[k] = Math.round(cfg[k] * 1.4);
  }
  return cfg;
}

// ── 실제 제출 ───────────────────────────────────────────────────────
// job: { jobId, feature:'comment-main'|'comment-reply', target:{url,blogId,logNo,commentNo}, text, speed? }
//  comment-main  = 상대 글에 메인 댓글(답방/지인·이웃 새글)
//  comment-reply = 내 글 댓글에 답글(commentNo 지정)
export async function runSubmit(job) {
  const url = job?.target?.url;
  const text = (job?.text || '').trim();
  if (!url) return { ok: false, reason: 'no-url' };
  if (!text) return { ok: false, reason: 'no-text' };
  const isReply = job.feature === 'comment-reply';
  if (isReply && !job?.target?.commentNo) return { ok: false, reason: 'no-commentNo' };

  const tab = await openPostTab(url);
  if (!tab?.id) return { ok: false, reason: 'tab-open-fail' };
  runningTabId = tab.id;
  const cfg = buildCommentCfg(job.speed);

  try {
    // 네이버 제한 alert 가로채기용 훅 먼저 주입.
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        world: 'MAIN',
        func: installDialogHookPageScript,
      });
    } catch (_) {}

    // 이 executeScript가 페이지 내 타이핑이 끝날 때까지(수십초~분) pending 유지.
    const results = await chrome.scripting.executeScript(
      isReply
        ? {
            target: { tabId: tab.id, allFrames: true },
            func: autoTypeCommentReplyPageScript,
            args: [String(job.target.commentNo), text, cfg, String(job.target.blogId || '')],
          }
        : {
            target: { tabId: tab.id, allFrames: true },
            func: autoTypeMainCommentPageScript,
            args: [text, cfg],
          }
    );

    const limited = results.find((x) => x.result?.limited);
    if (limited) {
      return {
        ok: false, reason: 'rate-limited',
        limited: true, hardLimit: !!limited.result?.hardLimit,
        limitMsg: limited.result?.limitMsg || '',
      };
    }
    const ok = results.find((x) => x.result?.ok);
    if (ok?.result?.submitted) {
      return { ok: true, submitted: true, submittedText: text };
    }
    const alreadyMine = results.some((x) => x.result?.alreadyMine);
    if (alreadyMine) return { ok: false, skipped: true, reason: 'already-mine' };

    const reasons = [...new Set(results.map((x) => x.result?.reason).filter(Boolean))];
    const meaningful = reasons.filter((r) => r !== 'comments-area-not-opened');
    return { ok: false, reason: meaningful[0] || reasons[0] || 'unknown' };
  } catch (e) {
    return { ok: false, reason: 'exception', detail: e.message };
  } finally {
    runningTabId = null;
  }
}

export async function cancelRunning() {
  if (!runningTabId) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: runningTabId, allFrames: true },
      func: autoTypeAbortPageScript,
    });
  } catch (_) {}
}

// ── 메시지 핸들러 (offscreen ↔ SW) ─────────────────────────────────
// background.js에서 이 핸들러를 등록한다.
export function handleBridgeMessage(msg, sender, sendResponse) {
  if (msg?.type === 'BRIDGE_SUBMIT') {
    startKeepAlive();
    runSubmit(msg.job)
      .then((r) => { log('runSubmit 결과', msg.job?.jobId, r); sendResponse(r); })
      .catch((e) => sendResponse({ ok: false, reason: 'handler-exception', detail: e.message }))
      .finally(() => stopKeepAlive());
    return true; // 비동기 응답
  }
  if (msg?.type === 'BRIDGE_CANCEL') {
    cancelRunning().finally(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
}
