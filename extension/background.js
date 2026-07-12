// 원격 브리지 스파이크 (Phase 0b) — 기본 OFF. isBridgeEnabled로 게이팅.
import { ensureOffscreen, handleBridgeMessage } from './bridge/bridge-sw.js';
// 동기화 (Phase 2) — 확장 ↔ 서버.
import { initSync, syncTick, onStorageChanged } from './bridge/sync.js';
// 자동 발견 (Phase 3 무인화) — 주기 댓글 스크랩(답글) + 댓글자 답방.
import { discoverReply } from './bridge/discover-reply.js';
import { discoverVisitback } from './bridge/discover-visitback.js';
import { DISCOVER_INTERVAL_MIN } from './bridge/bridge-config.js';

// 답글 발견 → (그 결과로 채워진 reply_store에서) 답방 발견 순서로.
async function runAutoDiscovery() {
  await discoverReply();
  await discoverVisitback();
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
chrome.alarms?.create('bridge-ensure', { periodInMinutes: 1 });
chrome.alarms?.create('auto-discover', { periodInMinutes: DISCOVER_INTERVAL_MIN });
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
  // 브리지 메시지(offscreen → SW)는 비동기 응답이므로 true 반환.
  if (msg?.type === 'BRIDGE_SUBMIT' || msg?.type === 'BRIDGE_CANCEL') {
    return handleBridgeMessage(msg, sender, sendResponse);
  }
  return false;
});
