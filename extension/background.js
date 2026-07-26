// 원격 브리지 스파이크 (Phase 0b) — 기본 OFF. isBridgeEnabled로 게이팅.
import { ensureOffscreen, handleBridgeMessage, startKeepAlive, stopKeepAlive } from './bridge/bridge-sw.js';
// 동기화 (Phase 2) — 확장 ↔ 서버.
import { initSync, syncTick, onStorageChanged } from './bridge/sync.js';
// 발견(댓글 스크랩 답글 + 댓글자 답방) — 웹앱 '찾기' on-demand 요청 때만 실행(자동 주기 없음).
import { discoverReply } from './bridge/discover-reply.js';
import { discoverVisitback } from './bridge/discover-visitback.js';
import { clearDiscoverStop, requestDiscoverStop } from './bridge/discover-control.js';

// 발견 실행 — feature: 'reply' | 'visitback' | 'all'.
// 확장의 기존 발견 함수(정본)를 그대로 호출하되, 백그라운드 탭을 여닫는 장시간 작업이라
// MV3 SW가 도중에 죽지 않도록 keepalive로 감싼다(setReplyStore/setVisitStore까지 완주 보장).
// 'all'은 답글→답방 순서(답방은 답글이 채운 reply_store를 읽으므로).
async function runDiscovery(feature = 'all', opts = {}) {
  clearDiscoverStop();   // 새 발견 시작 시 이전 멈춤요청 해제
  startKeepAlive();
  const out = {};
  const { mode, scanN, commentCutoff } = opts || {};
  try {
    // 답방 단독이라도 scanN이 오면 내 글 댓글을 먼저 새로 스크랩(최신 댓글자 반영).
    const doReply = feature === 'reply' || feature === 'all' || (feature === 'visitback' && scanN);
    if (doReply) out.reply = await discoverReply({ recentN: scanN });
    if (feature === 'visitback' || feature === 'all') out.visitback = await discoverVisitback({ mode, commentCutoff });
  } finally {
    stopKeepAlive();
  }
  return out;
}

// 액션 아이콘 클릭 시 사이드 패널 열기
chrome.runtime.onInstalled.addListener(async () => {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    console.log('[하레] installed (side panel mode)');
  } catch (e) {
    console.warn('[하레] sidePanel.setPanelBehavior failed', e);
  }
  ensureOffscreen();
  // 발견은 on-demand(웹앱 '찾기') 전용 — 무인화 30분 auto-discover 알람은 제거했다.
  // install/update/리로드는 잔존 auto-discover 알람을 정리할 정당한 시점.
  chrome.alarms?.create('bridge-ensure', { periodInMinutes: 1 });
  chrome.alarms?.clear('auto-discover');
});

// Chrome 시작 시에도 동일 동작 보장
chrome.runtime.onStartup?.addListener(async () => {
  try { await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }); } catch (_) {}
  ensureOffscreen();
});

// SW가 깨어날 때마다 offscreen 문서 재보장 + 동기화 시작(브리지 ON일 때만).
ensureOffscreen();
initSync();

// storage 변경 → 서버로 push(에코가드 내장).
chrome.storage.onChanged.addListener(onStorageChanged);

// alarms로 주기적 재보장 + 동기화 틱(pull + 쿠키 릴레이). 발견은 여기서 자동 실행하지 않는다
// — 웹앱 '찾기'(on-demand)로만 돈다. (과거 무인화 auto-discover 알람은 제거·정리)
// ⚠️ 이미 있으면 재생성 금지 — create()는 같은 이름 알람을 '교체'(스케줄 리셋)한다.
function ensureAlarm(name, opts) {
  chrome.alarms?.get(name, (a) => { if (!a) chrome.alarms.create(name, opts); });
}
ensureAlarm('bridge-ensure', { periodInMinutes: 1 });
chrome.alarms?.clear('auto-discover'); // 코드에서 제거된 잔존 알람 정리(옛 설치분 대응)
chrome.alarms?.onAlarm.addListener((a) => {
  if (a.name === 'bridge-ensure') { ensureOffscreen(); initSync(); syncTick(); }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'PING') {
    sendResponse({ ok: true, ts: Date.now() });
    return;
  }
  // 옵션에서 "서버 연동" 저장 시 즉시 브리지/동기화/발견 반영.
  if (msg?.type === 'BRIDGE_REINIT') {
    ensureOffscreen(); initSync(); syncTick();
    sendResponse?.({ ok: true });
    return false;
  }
  // 웹앱 → 서버 → offscreen(WS) → 여기: on-demand 발견 요청. 정본 발견 함수를 실행하고 결과 회신.
  if (msg?.type === 'BRIDGE_DISCOVER') {
    runDiscovery(msg.feature, msg.opts)
      .then((r) => sendResponse?.({ ok: true, result: r }))
      .catch((e) => sendResponse?.({ ok: false, reason: e.message }));
    return true; // 비동기 응답
  }
  // 웹앱 → 서버 → offscreen(WS discover.stop) → 여기: 진행 중 발견에 멈춤 요청.
  if (msg?.type === 'BRIDGE_DISCOVER_STOP') {
    requestDiscoverStop();
    sendResponse?.({ ok: true });
    return false;
  }
  // 브리지 메시지(offscreen → SW)는 비동기 응답이므로 true 반환.
  if (msg?.type === 'BRIDGE_SUBMIT' || msg?.type === 'BRIDGE_CANCEL') {
    return handleBridgeMessage(msg, sender, sendResponse);
  }
  return false;
});
