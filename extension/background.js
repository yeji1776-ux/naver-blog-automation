// 원격 브리지 스파이크 (Phase 0b) — 기본 OFF. isBridgeEnabled로 게이팅.
import { ensureOffscreen, handleBridgeMessage, startKeepAlive, stopKeepAlive } from './bridge/bridge-sw.js';
// 동기화 (Phase 2) — 확장 ↔ 서버.
import { initSync, syncTick, onStorageChanged } from './bridge/sync.js';
// 자동 발견 (Phase 3 무인화) — 주기 댓글 스크랩(답글) + 댓글자 답방.
import { discoverReply } from './bridge/discover-reply.js';
import { discoverVisitback } from './bridge/discover-visitback.js';
import { clearDiscoverStop, requestDiscoverStop } from './bridge/discover-control.js';
import { DISCOVER_INTERVAL_MIN } from './bridge/bridge-config.js';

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
// 주기 알람용 — 둘 다.
async function runAutoDiscovery() { return runDiscovery('all'); }

// 액션 아이콘 클릭 시 사이드 패널 열기
chrome.runtime.onInstalled.addListener(async () => {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    console.log('[하레] installed (side panel mode)');
  } catch (e) {
    console.warn('[하레] sidePanel.setPanelBehavior failed', e);
  }
  ensureOffscreen();
  // 설치/업데이트/리로드 시 알람을 깨끗이 재설정 — 과거의 starved(밀린) auto-discover 알람을 제거하고
  // 정상 스케줄로 새로 건다. (여기선 재생성이 맞음: install/update가 리셋의 정당한 시점)
  chrome.alarms?.create('bridge-ensure', { periodInMinutes: 1 });
  chrome.alarms?.create('auto-discover', { periodInMinutes: DISCOVER_INTERVAL_MIN });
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

// alarms로 주기적 재보장 + 동기화 틱(pull + 쿠키 릴레이) + 자동 발견.
// ⚠️ 이미 있으면 재생성 금지 — create()는 같은 이름 알람을 '교체'(스케줄 리셋)한다.
// SW가 bridge-ensure(1분)로 매분 깨어 이 top-level이 재실행되면 auto-discover(30분)가
// 매번 30분 뒤로 밀려 영원히 fire되지 않는다(발견이 7/14 이후 멈춘 근본원인). 없을 때만 생성.
function ensureAlarm(name, opts) {
  chrome.alarms?.get(name, (a) => { if (!a) chrome.alarms.create(name, opts); });
}
ensureAlarm('bridge-ensure', { periodInMinutes: 1 });
ensureAlarm('auto-discover', { periodInMinutes: DISCOVER_INTERVAL_MIN });
chrome.alarms?.onAlarm.addListener((a) => {
  if (a.name === 'bridge-ensure') { ensureOffscreen(); initSync(); syncTick(); }
  else if (a.name === 'auto-discover') { runAutoDiscovery(); }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'PING') {
    sendResponse({ ok: true, ts: Date.now() });
    return;
  }
  // 옵션에서 "서버 연동" 저장 시 즉시 브리지/동기화/발견 반영.
  if (msg?.type === 'BRIDGE_REINIT') {
    ensureOffscreen(); initSync(); syncTick(); runAutoDiscovery();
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
