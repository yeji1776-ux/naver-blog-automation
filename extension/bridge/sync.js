// 확장 ↔ 서버 동기화 (Phase 2). 서비스워커에서 구동.
// - 초기: chrome.storage.local 전체를 서버로 push(import).
// - 지속: storage.onChanged → 바뀐 키만 push. 주기적으로 서버 pull → 로컬 반영.
// - 에코가드: 서버에서 받아 쓴 값이 onChanged로 되튕겨 재push되는 것 차단.
//   (서버 LWW가 최종 안전망 — 같은 updatedAt이면 무시하므로 에코는 무해)
// - NID 쿠키 릴레이: 확장의 라이브 네이버 쿠키를 서버로 보냄(만료 대응).
// 게이팅: spike_bridge_enabled=false면 아무것도 안 함.

import { SYNC_HTTP_URL, isBridgeEnabled } from './bridge-config.js';

const CURSOR_KEY = '__sync_cursor';
// 동기화 제외: 비밀값·로컬 제어·내부 메타 + 서버가 안 쓰는 큰 로컬 전용 스토어(용량 절약).
const NO_SYNC = new Set([
  'gemini_api_key', 'spike_bridge_enabled', CURSOR_KEY,
  'style_store_v2',        // 스타일 학습 샘플(큼, 방문댓글엔 미사용)
  'analysis_history_v1',   // 분석 이력(큼, 로컬 전용)
  'gemini_usage_v1',       // Gemini 사용량 계측(로컬 전용, 호출마다 바뀜)
]);

// 서버에서 방금 써넣은 값 기억(에코 판별). store → JSON 문자열.
const lastAppliedFromServer = new Map();

let started = false;
let pushTimer = null;
const dirtyKeys = new Set();

function log(...a) { console.log('[sync]', ...a); }

async function post(path, body) {
  const res = await fetch(`${SYNC_HTTP_URL}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path} ${res.status}`);
  return res.json();
}

// ── 초기 전체 import ────────────────────────────────────────────────
export async function importAllToServer() {
  const all = await chrome.storage.local.get(null);
  const now = Date.now();
  const records = Object.entries(all)
    .filter(([k]) => !NO_SYNC.has(k))
    .map(([store, value]) => ({ store, value, updatedAt: now }));
  if (!records.length) return { applied: [] };
  const r = await post('/api/sync/push', { records });
  log(`초기 import ${records.length}건 → 적용 ${r.applied?.length ?? 0}`);
  return r;
}

// ── 변경분 push (디바운스) ──────────────────────────────────────────
function schedulePush() {
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(flushPush, 1500);
}

async function flushPush() {
  pushTimer = null;
  if (!dirtyKeys.size) return;
  const keys = [...dirtyKeys]; dirtyKeys.clear();
  const vals = await chrome.storage.local.get(keys);
  const now = Date.now();
  const records = keys.map((store) => ({ store, value: vals[store] ?? null, updatedAt: now }));
  try { await post('/api/sync/push', { records }); log('push', keys.join(',')); }
  catch (e) { log('push 실패, 재큐', e.message); keys.forEach((k) => dirtyKeys.add(k)); schedulePush(); }
}

// storage 변경 핸들러 — background에서 등록.
export function onStorageChanged(changes, area) {
  if (area !== 'local') return;
  for (const [key, { newValue }] of Object.entries(changes)) {
    if (NO_SYNC.has(key)) continue;
    // 에코가드: 서버에서 방금 받아 쓴 값과 같으면 재push하지 않음.
    const applied = lastAppliedFromServer.get(key);
    const nv = JSON.stringify(newValue ?? null);
    if (applied !== undefined && applied === nv) { lastAppliedFromServer.delete(key); continue; }
    dirtyKeys.add(key);
  }
  if (dirtyKeys.size) schedulePush();
}

// ── 서버 → 로컬 pull ────────────────────────────────────────────────
export async function pullFromServer() {
  const cur = (await chrome.storage.local.get(CURSOR_KEY))[CURSOR_KEY] || 0;
  const res = await fetch(`${SYNC_HTTP_URL}/api/sync/pull?since=${cur}`);
  if (!res.ok) throw new Error(`pull ${res.status}`);
  const { records, cursor } = await res.json();
  if (records?.length) {
    const patch = {};
    for (const r of records) {
      patch[r.store] = r.value;
      lastAppliedFromServer.set(r.store, JSON.stringify(r.value ?? null)); // 에코가드 등록
    }
    await chrome.storage.local.set(patch);
    log(`pull 반영 ${records.length}건`);
  }
  if (cursor && cursor !== cur) await chrome.storage.local.set({ [CURSOR_KEY]: cursor });
  return { count: records?.length || 0 };
}

// ── NID 쿠키 릴레이 ─────────────────────────────────────────────────
export async function relayNaverCookie() {
  if (!chrome.cookies) return;
  try {
    const parts = [];
    for (const name of ['NID_AUT', 'NID_SES']) {
      const c = await chrome.cookies.get({ url: 'https://www.naver.com', name });
      if (c?.value) parts.push(`${name}=${c.value}`);
    }
    if (parts.length < 2) { log('네이버 쿠키 없음(로그인 필요)'); return; }
    await post('/api/sync/cookie', { cookie: parts.join('; ') });
    log('NID 쿠키 릴레이 완료');
  } catch (e) { log('쿠키 릴레이 실패', e.message); }
}

// ── 초기화 / 주기 틱 ────────────────────────────────────────────────
export async function initSync() {
  if (!(await isBridgeEnabled())) return;
  if (started) return;
  started = true;
  log('동기화 시작');
  try { await importAllToServer(); } catch (e) { log('초기 import 실패', e.message); }
  try { await pullFromServer(); } catch (e) { log('초기 pull 실패', e.message); }
  await relayNaverCookie();
}

// alarm 등에서 주기 호출.
export async function syncTick() {
  if (!(await isBridgeEnabled())) return;
  try { await pullFromServer(); } catch (e) { log('pull 실패', e.message); }
  await relayNaverCookie();
}
