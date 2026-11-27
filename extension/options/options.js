import { getTelegram, saveTelegram, findChatId, sendPlain } from '../lib/telegram.js';
import { getSettings, saveSettings, getBatchPacing, setBatchPacing, getHiddenTabs, setHiddenTabs } from '../lib/settings.js';
import { generate, USAGE_KEY } from '../lib/gemini.js';

// 설정 페이지 제목 옆 버전 표기
{
  const verEl = document.getElementById('opt-ver');
  if (verEl) verEl.textContent = 'v' + chrome.runtime.getManifest().version;
}

// 사이드패널 탭 정의 — sidepanel.html의 data-tab과 동일하게 유지할 것.
const TAB_DEFS = [
  { name: 'draft', label: '초안 작성' },
  { name: 'draftcheck', label: '초안 분석' },
  { name: 'analyze', label: '순위·진단' },
  { name: 'recover', label: '누락 복구' },
  { name: 'reply', label: '내 글 답글' },
  { name: 'overseas', label: '해외 포스팅' },
  { name: 'visitback', label: '이웃 답방' },
  { name: 'neighbor', label: '이웃 새글' },
  { name: 'friendfeed', label: '지인 새글' },
  { name: 'addneighbor', label: '이웃 추가' },
  { name: 'friends', label: '지인 관리' },
];

const $apiKey = document.getElementById('apiKey');
const $myBlogId = document.getElementById('myBlogId');
const $recentN = document.getElementById('recentN');
const $chunkSize = document.getElementById('chunkSize');
const $cooldownMin = document.getElementById('cooldownMin');
const $tabToggles = document.getElementById('tabToggles');
const $bridgeEnabled = document.getElementById('bridgeEnabled');
const $status = document.getElementById('status');

// 탭 체크박스 생성 — 체크 = 보임. data-tab 이름을 value로.
function buildTabToggles(hidden) {
  const hiddenSet = new Set(hidden);
  $tabToggles.innerHTML = '';
  for (const t of TAB_DEFS) {
    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = t.name;
    cb.checked = !hiddenSet.has(t.name);
    label.append(cb, document.createTextNode(t.label));
    $tabToggles.appendChild(label);
  }
}

function collectHiddenTabs() {
  // 체크 해제된 탭 = 숨김
  return Array.from($tabToggles.querySelectorAll('input[type="checkbox"]'))
    .filter(cb => !cb.checked)
    .map(cb => cb.value);
}

function setStatus(text, cls = '') {
  $status.textContent = text;
  $status.className = cls;
}

async function init() {
  const s = await getSettings();
  $apiKey.value = s.apiKey;
  $myBlogId.value = s.myBlogId;
  $recentN.value = s.recentN;
  const pacing = await getBatchPacing();
  $chunkSize.value = pacing.chunkSize;
  $cooldownMin.value = pacing.cooldownMin;
  buildTabToggles(await getHiddenTabs());
  $bridgeEnabled.checked = !!(await chrome.storage.local.get('spike_bridge_enabled')).spike_bridge_enabled;
  const tg = await getTelegram();
  $tgToken.value = tg.token;
  $tgChat.value = tg.chatId;
}

// ── 텔레그램 ──
const $tgToken = document.getElementById('tgToken');
const $tgChat = document.getElementById('tgChat');
// 토큰을 채팅 ID 칸에 붙여넣는 실수 → 위 칸으로 옮긴다
function fixTgFields() {
  const v = $tgChat.value.replace(/\s+/g, '');
  if (/^\d+:[\w-]+$/.test(v)) { $tgToken.value = v; $tgChat.value = ''; return true; }
  $tgToken.value = $tgToken.value.replace(/\s+/g, '');
  return false;
}
$tgChat.addEventListener('change', () => { if (fixTgFields()) tgStatus('토큰을 위 칸으로 옮겼어요 — 이제 "채팅 ID 찾기"를 누르세요', true); });
const tgStatus = (t, ok) => { const el = document.getElementById('tgStatus'); el.textContent = t; el.style.color = ok === false ? '#dc2626' : ok ? '#16a34a' : ''; };
document.getElementById('tgFind').addEventListener('click', async () => {
  fixTgFields();
  const token = $tgToken.value.trim();
  if (!token) { tgStatus('봇 토큰부터 넣으세요', false); return; }
  try {
    tgStatus('찾는 중...');
    const r = await findChatId(token);
    if (!r) { tgStatus('대화가 없어요 — 텔레그램에서 내 봇에게 아무 메시지나 보낸 뒤 다시 누르세요', false); return; }
    $tgChat.value = r.chatId;
    await saveTelegram({ token, chatId: r.chatId });
    tgStatus(`찾았어요 (${r.name || r.chatId}) — 저장됨`, true);
  } catch (e) { tgStatus(e.message, false); }
});
document.getElementById('tgTest').addEventListener('click', async () => {
  try {
    fixTgFields();
    await saveTelegram({ token: $tgToken.value, chatId: $tgChat.value });
    await sendPlain('하레 블로그 도우미 연결 확인 ✅');
    tgStatus('보냈어요 — 폰 텔레그램을 확인하세요', true);
  } catch (e) { tgStatus(e.message, false); }
});

document.getElementById('save').addEventListener('click', async () => {
  const hidden = collectHiddenTabs();
  // 모든 탭을 숨기면 사이드패널이 빈 화면이 된다 — 최소 1개는 남긴다.
  if (hidden.length >= TAB_DEFS.length) {
    setStatus('탭을 최소 1개는 보이게 두세요 (전부 숨길 수 없습니다)', 'err');
    return;
  }
  await saveSettings({
    apiKey: $apiKey.value.trim(),
    myBlogId: $myBlogId.value.trim(),
    recentN: $recentN.value,
  });
  await setBatchPacing({ chunkSize: $chunkSize.value, cooldownMin: $cooldownMin.value });
  await setHiddenTabs(hidden);
  await saveTelegram({ token: $tgToken.value, chatId: $tgChat.value });
  // 서버 연동 토글 저장 + 백그라운드에 즉시 반영 요청.
  await chrome.storage.local.set({ spike_bridge_enabled: $bridgeEnabled.checked });
  try { chrome.runtime.sendMessage({ type: 'BRIDGE_REINIT' }, () => void chrome.runtime.lastError); } catch (_) {}
  const pacing = await getBatchPacing();
  const restMsg = pacing.chunkSize > 0 ? `${pacing.chunkSize}개마다 ${pacing.cooldownMin}분 휴식` : '휴식 없음';
  const tabMsg = hidden.length ? ` · 숨긴 탭 ${hidden.length}개` : '';
  const bridgeMsg = $bridgeEnabled.checked ? ' · 서버 연동 ON' : '';
  setStatus(`저장됨 — ${restMsg}${tabMsg}${bridgeMsg}`, 'ok');
});

document.getElementById('test').addEventListener('click', async () => {
  setStatus('호출 중...');
  try {
    const apiKey = $apiKey.value.trim();
    if (!apiKey) throw new Error('API 키를 먼저 입력하세요');
    const text = await generate({
      apiKey,
      system: '한 단어로만 답하라.',
      user: '안녕이라고 답해줘',
    });
    setStatus(`OK: ${text.slice(0, 60)}`, 'ok');
  } catch (e) {
    setStatus(`실패: ${e.message}`, 'err');
  }
});

// ── 백업 내보내기 / 가져오기 ───────────────────────────────────
const $backupStatus = document.getElementById('backupStatus');
function setBackupStatus(text, cls = '') { $backupStatus.textContent = text; $backupStatus.className = cls; }

// 파일명용 타임스탬프 (YYYYMMDD-HHMM)
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

document.getElementById('exportBtn').addEventListener('click', async () => {
  try {
    const all = await chrome.storage.local.get(null);
    const includeKey = document.getElementById('exportKey').checked;
    if (!includeKey) delete all.gemini_api_key; // 기본은 API 키 제외(파일 유출 대비)
    const json = JSON.stringify(all);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `harenote-backup-${stamp()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const n = Object.keys(all).length;
    const size = (json.length / 1024 / 1024).toFixed(2);
    setBackupStatus(`내보냄 — 스토어 ${n}개, ${size}MB${includeKey ? ' (API 키 포함)' : ' (API 키 제외)'}`, 'ok');
  } catch (e) {
    setBackupStatus(`내보내기 실패: ${e.message}`, 'err');
  }
});

document.getElementById('importBtn').addEventListener('click', () => {
  document.getElementById('importFile').click();
});

document.getElementById('importFile').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = ''; // 같은 파일 다시 선택 가능하게 초기화
  if (!file) return;
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('올바른 백업 파일이 아닙니다.');
    const keys = Object.keys(data);
    if (!keys.length) throw new Error('빈 파일입니다.');

    // 미리보기 요약(주요 스토어 개수)
    const cnt = (v) => Array.isArray(v) ? v.length : (v && typeof v === 'object' ? Object.keys(v).length : 1);
    const summary = [
      `답방 ${cnt(data.visitback_store_v1 || {})}`,
      `답글 ${cnt(data.reply_store_v1 || {})}글`,
      `초안 ${cnt(data.draft_inputs_v1 || [])}`,
      `분석 ${cnt(data.analysis_history_v1 || [])}`,
    ].join(' / ');
    const ok = confirm(`이 파일의 스토어 ${keys.length}개를 현재 저장소에 덮어씁니다.\n(${summary})\n\n계속할까요?`);
    if (!ok) { setBackupStatus('가져오기 취소됨.', ''); return; }

    await chrome.storage.local.set(data);
    setBackupStatus(`복원 완료 — 스토어 ${keys.length}개. 사이드패널을 닫았다 다시 열면 반영됩니다.`, 'ok');
  } catch (err) {
    setBackupStatus(`가져오기 실패: ${err.message}`, 'err');
  }
});

init();

// ── 설정 잠금 (비밀번호) ────────────────────────────────────────
import('../lib/settings.js').then(({ hasSettingsPassword, setSettingsPassword, clearSettingsPassword }) => {
  const $pwState = document.getElementById('pwState');
  const $pwNew = document.getElementById('pwNew');
  const $pwNew2 = document.getElementById('pwNew2');
  const $pwSet = document.getElementById('pwSet');
  const $pwClear = document.getElementById('pwClear');
  const $pwStatus = document.getElementById('pwStatus');
  if (!$pwState) return;

  const setPwStatus = (msg, cls = '') => { $pwStatus.textContent = msg; $pwStatus.style.color = cls === 'err' ? '#dc2626' : cls === 'ok' ? '#16a34a' : '#71717a'; };

  async function refreshState() {
    const has = await hasSettingsPassword();
    $pwState.textContent = has ? '🔒 잠금 설정됨 — 설정 진입 시 비밀번호를 물어봅니다.' : '🔓 잠금 없음 — 아무나 설정을 열 수 있습니다.';
    $pwState.style.color = has ? '#16a34a' : '#a1a1aa';
    $pwClear.disabled = !has;
  }

  $pwSet.addEventListener('click', async () => {
    const a = $pwNew.value, b = $pwNew2.value;
    if (!a.trim()) { setPwStatus('비밀번호를 입력하세요.', 'err'); return; }
    if (a !== b) { setPwStatus('두 비밀번호가 일치하지 않습니다.', 'err'); return; }
    await setSettingsPassword(a);
    $pwNew.value = ''; $pwNew2.value = '';
    setPwStatus('비밀번호를 저장했습니다.', 'ok');
    refreshState();
  });

  $pwClear.addEventListener('click', async () => {
    if (!confirm('설정 잠금을 해제할까요? 이후 비밀번호 없이 설정을 열 수 있습니다.')) return;
    await clearSettingsPassword();
    $pwNew.value = ''; $pwNew2.value = '';
    setPwStatus('잠금을 해제했습니다.', 'ok');
    refreshState();
  });

  refreshState();
});

// ── 손님 모드 토글 ─────────────────────────────────────────────
import('../lib/settings.js').then(({ getGuestMode, setGuestMode }) => {
  const $guest = document.getElementById('guestMode');
  if (!$guest) return;
  getGuestMode().then((on) => { $guest.checked = !!on; }).catch(() => {});
  $guest.addEventListener('change', async () => {
    await setGuestMode($guest.checked);
  });
});

// ── Gemini 사용량 ──────────────────────────────────────────────
const USAGE_PRICE = {   // 달러 / 100만 토큰 (thinking은 출력 단가)
  'gemini-2.5-flash': { in: 0.30, out: 2.50 },
  'gemini-2.5-flash-lite': { in: 0.10, out: 0.40 },
  'gemini-2.0-flash': { in: 0.10, out: 0.40 },
};
const USAGE_LABELS = { draft: '초안 작성', draftcheck: '초안 분석', analyze: '순위·진단', recover: '누락 복구', reply: '내 글 답글', overseas: '해외 포스팅', visitback: '이웃 답방', neighbor: '이웃 새글', friendfeed: '친구 새글', addneighbor: '서이추', options: '설정', etc: '기타' };
async function renderUsage() {
  const out = document.getElementById('usageOut');
  if (!out) return;
  const days = Number(document.getElementById('usageRange')?.value || 7);
  const all = (await chrome.storage.local.get(USAGE_KEY))[USAGE_KEY] || {};
  const keys = Object.keys(all).sort().slice(-days);
  const agg = {};
  for (const d of keys) for (const [k, v] of Object.entries(all[d])) {
    const [label, model] = k.split('|');
    const p = USAGE_PRICE[model] || USAGE_PRICE['gemini-2.5-flash'];
    const a = agg[label] ||= { calls: 0, in: 0, out: 0, think: 0, cost: 0 };
    a.calls += v.calls; a.in += v.in; a.out += v.out; a.think += v.think;
    a.cost += (v.in * p.in + (v.out + v.think) * p.out) / 1e6;
  }
  const rows = Object.entries(agg).sort((x, y) => y[1].cost - x[1].cost);
  if (!rows.length) { out.textContent = '아직 기록이 없어요. (이 기능을 넣은 뒤부터 쌓여요)'; return; }
  const fmt = (n) => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);
  const total = rows.reduce((t, [, a]) => t + a.cost, 0);
  out.innerHTML = `<table style="border-collapse:collapse;width:100%;">
    <tr style="text-align:left;color:#71717a;"><th>기능</th><th>호출</th><th>입력</th><th>출력</th><th>thinking</th><th>예상 $</th></tr>
    ${rows.map(([l, a]) => `<tr style="border-top:1px solid #f4f4f5;"><td>${USAGE_LABELS[l] || l}</td><td>${a.calls}</td><td>${fmt(a.in)}</td><td>${fmt(a.out)}</td><td>${fmt(a.think)}</td><td>$${a.cost.toFixed(3)}</td></tr>`).join('')}
    <tr style="border-top:2px solid #e4e4e7;font-weight:600;"><td>합계</td><td colspan="4"></td><td>$${total.toFixed(3)} (약 ${Math.round(total * 1450).toLocaleString()}원)</td></tr>
  </table>`;
}
document.getElementById('usageRange')?.addEventListener('change', renderUsage);
document.getElementById('usageRefresh')?.addEventListener('click', renderUsage);
document.getElementById('usageClear')?.addEventListener('click', async () => {
  await chrome.storage.local.remove(USAGE_KEY);
  renderUsage();
});
renderUsage();
