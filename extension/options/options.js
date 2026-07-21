import { getSettings, saveSettings, getBatchPacing, setBatchPacing, getHiddenTabs, setHiddenTabs } from '../lib/settings.js';
import { generate } from '../lib/gemini.js';

// 확장 버전 표기(형상관리) — manifest.json의 version이 정본. 웹앱/서버 버전과 별개로 관리.
{
  const el = document.getElementById('extVersion');
  if (el) el.textContent = '하레 블로그 도우미 v' + chrome.runtime.getManifest().version;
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
}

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
