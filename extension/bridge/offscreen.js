// 원격 브리지 스파이크 — offscreen 문서 (Phase 0b).
// 역할:
//  1) iMac 서버와 WebSocket을 상주 유지 (server→ext 즉시 push).
//  2) submit.job을 받으면 서비스워커(SW)로 넘겨 실제 제출을 수행시키고,
//     그 결과(또는 SW 종료 감지)를 서버로 돌려준다.
// 왜 offscreen인가: MV3 SW는 유휴 30s면 죽어 WS가 끊긴다. offscreen 문서는
// 자동 종료 타이머가 없어 WS를 계속 붙든다. 단 chrome.scripting/debugger는
// offscreen에서 못 쓰므로, 그 호출은 SW에 위임한다.

import { BRIDGE_WS_URL } from './bridge-config.js';

let ws = null;
let reconnectTimer = null;
let reconnectDelay = 1000;

function log(...a) { console.log('[bridge/offscreen]', ...a); }

function send(obj) {
  try { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }
  catch (e) { log('send fail', e.message); }
}

// SW로 제출 job 위임. SW가 job 도중 죽으면 sendMessage 콜백에 lastError가 잡힌다
// → 이것이 "MV3 SW가 분 단위 제출을 버티는가"의 측정 신호.
function delegateToSW(message) {
  return new Promise((resolve) => {
    let settled = false;
    chrome.runtime.sendMessage(message, (resp) => {
      settled = true;
      const err = chrome.runtime.lastError;
      if (err) { resolve({ ok: false, reason: 'sw-port-closed', detail: err.message }); return; }
      resolve(resp || { ok: false, reason: 'no-response' });
    });
    // 안전장치: SW가 조용히 사라져 콜백이 영영 안 오는 경우 대비 타임아웃(6분).
    setTimeout(() => { if (!settled) resolve({ ok: false, reason: 'sw-timeout' }); }, 360000);
  });
}

async function onMessage(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch (_) { return; }

  if (msg.type === 'submit.job') {
    const t0 = performance.now();
    log('submit.job 수신', msg.jobId, msg.target?.url);
    send({ type: 'submit.ack', jobId: msg.jobId });
    const result = await delegateToSW({ type: 'BRIDGE_SUBMIT', job: msg });
    const elapsedMs = Math.round(performance.now() - t0);
    log('submit 완료', msg.jobId, result, `${elapsedMs}ms`);
    send({ type: 'submit.result', jobId: msg.jobId, elapsedMs, ...result });
    return;
  }

  if (msg.type === 'submit.cancel') {
    chrome.runtime.sendMessage({ type: 'BRIDGE_CANCEL', jobId: msg.jobId }, () => void chrome.runtime.lastError);
    return;
  }

  // 웹앱 → 서버 → 여기: on-demand 발견. SW에 위임(정본 발견 함수 실행) 후 결과를 서버로 회신.
  if (msg.type === 'discover.run') {
    const feature = msg.feature || 'all';
    log('discover.run 수신', feature);
    send({ type: 'discover.ack', feature });
    const result = await delegateToSW({ type: 'BRIDGE_DISCOVER', feature, opts: msg.opts || {} });
    log('discover 완료', feature, result);
    send({ type: 'discover.result', feature, ...result });
    return;
  }

  if (msg.type === 'discover.stop') {
    log('discover.stop 수신 — 발견 중단 요청');
    chrome.runtime.sendMessage({ type: 'BRIDGE_DISCOVER_STOP' }, () => void chrome.runtime.lastError);
    return;
  }

  if (msg.type === 'ping') { send({ type: 'pong', t: msg.t }); return; }
}

function connect() {
  clearTimeout(reconnectTimer);
  log('WS 연결 시도', BRIDGE_WS_URL);
  try { ws = new WebSocket(BRIDGE_WS_URL); }
  catch (e) { log('WS 생성 실패', e.message); scheduleReconnect(); return; }

  ws.onopen = () => {
    reconnectDelay = 1000;
    log('WS 연결됨');
    send({ type: 'hello', role: 'extension', ua: navigator.userAgent });
  };
  ws.onmessage = (ev) => onMessage(ev.data);
  ws.onclose = () => { log('WS 끊김'); scheduleReconnect(); };
  ws.onerror = () => { try { ws.close(); } catch (_) {} };
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 15000);
}

connect();
