import { getSettings, saveSettings, getBatchPacing, setBatchPacing, getHiddenTabs, setHiddenTabs } from '../lib/settings.js';
import { generate } from '../lib/gemini.js';

// 사이드패널 탭 정의 — sidepanel.html의 data-tab과 동일하게 유지할 것.
const TAB_DEFS = [
  { name: 'draft', label: '초안 작성' },
  { name: 'analyze', label: '분석' },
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

init();
