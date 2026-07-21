// 원격 브리지 스파이크 (Phase 0b) — 기본 OFF. isBridgeEnabled로 게이팅.
import { ensureOffscreen, handleBridgeMessage, startKeepAlive, stopKeepAlive } from './bridge/bridge-sw.js';
// 동기화 (Phase 2) — 확장 ↔ 서버.
import { initSync, syncTick, onStorageChanged } from './bridge/sync.js';
// 자동 발견 (Phase 3 무인화) — 주기 댓글 스크랩(답글) + 댓글자 답방.
import { discoverReply } from './bridge/discover-reply.js';
import { discoverVisitback } from './bridge/discover-visitback.js';
import { DISCOVER_INTERVAL_MIN } from './bridge/bridge-config.js';

// 답글 발견 → (그 결과로 채워진 reply_store에서) 답방 발견 순서로.
// 백그라운드 탭을 여닫는 장시간(수십초~분) 작업이라 MV3 SW가 도중에 죽지 않도록
// keepalive로 감싼다 — 그래야 setReplyStore/setVisitStore(저장)까지 완주해 동기화가 된다.
async function runAutoDiscovery() {
  startKeepAlive();
  try {
    await discoverReply();
    await discoverVisitback();
  } finally {
    stopKeepAlive();
  }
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
  // 브리지 메시지(offscreen → SW)는 비동기 응답이므로 true 반환.
  if (msg?.type === 'BRIDGE_SUBMIT' || msg?.type === 'BRIDGE_CANCEL') {
    return handleBridgeMessage(msg, sender, sendResponse);
  }
  return false;
});
