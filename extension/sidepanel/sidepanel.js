import { getHiddenTabs, HIDDEN_TABS_KEY, hasSettingsPassword, setSettingsPassword, verifySettingsPassword } from '../lib/settings.js';
import { promptDialog, confirmDialog } from '../lib/ui-dialog.js';

// 헤더에 확장 버전 표기 (재로드 시 최신 반영 확인용)
{
  const verEl = document.getElementById('sp-ver');
  if (verEl) verEl.textContent = 'v' + chrome.runtime.getManifest().version;
}

const TAB_PAGES = {
  draft: '../tabs/draft.html',
  draftcheck: '../tabs/draftcheck.html',
  analyze: '../tabs/analyze.html',
  recover: '../tabs/recover.html',
  reply: '../tabs/reply.html',
  overseas: '../tabs/overseas.html',
  visitback: '../tabs/visitback.html',
  neighbor: '../tabs/neighbor.html',
  friendfeed: '../tabs/friendfeed.html',
  addneighbor: '../tabs/addneighbor.html',
  friends: '../tabs/friends.html',
};

const container = document.getElementById('sp-frames');
const tabs = document.querySelectorAll('.sp-tab');
// 탭별 iframe을 한 번 만들면 계속 살려둔다. (src 교체 X → 백그라운드에서도 작업 유지)
const frames = {};

function ensureFrame(name) {
  if (frames[name]) return frames[name];
  const f = document.createElement('iframe');
  f.src = TAB_PAGES[name];
  f.allow = 'microphone';   // 초안 탭 음성 메모(녹음)용 — 없으면 iframe에서 getUserMedia가 막힘
  f.dataset.tab = name;
  f.className = 'hidden';
  container.appendChild(f);
  frames[name] = f;
  return f;
}

function showTab(name) {
  if (!name || !TAB_PAGES[name]) return;
  ensureFrame(name);
  Object.entries(frames).forEach(([n, f]) => {
    f.classList.toggle('hidden', n !== name);
  });
  tabs.forEach(b => b.classList.toggle('active', b.dataset.tab === name));
}

tabs.forEach(btn => {
  btn.addEventListener('click', () => showTab(btn.dataset.tab));
});

// 탭(iframe) 안에서 다른 탭으로 넘기기 — 예: 순위·진단의 주제 추천 → 초안 작성.
window.addEventListener('message', (e) => {
  const d = e.data;
  if (d && d.type === 'hare:showTab' && typeof d.tab === 'string') showTab(d.tab);
});

// 설정 진입 잠금 — 비밀번호를 입력해야 옵션 페이지가 열린다.
// 최초 1회는 비밀번호를 새로 설정(설정 안 하면 진입 차단), 이후엔 입력·검증.
let settingsUnlocking = false;
async function openSettingsGuarded() {
  if (settingsUnlocking) return;
  settingsUnlocking = true;
  try {
    const has = await hasSettingsPassword();
    if (!has) {
      // 아직 비밀번호가 없음 → 새로 설정
      const set = await confirmDialog(
        '설정에 비밀번호 잠금을 걸어요.\n지금 사용할 비밀번호를 등록하면, 이후 설정을 열 때마다 입력해야 합니다.',
        { okText: '비밀번호 설정', cancelText: '취소' }
      );
      if (!set) return;
      const pw = await promptDialog('새 비밀번호를 입력하세요.', '', { password: true, okText: '다음' });
      if (pw == null) return;
      if (!pw.trim()) { await confirmDialog('비밀번호가 비어 있어 설정하지 않았습니다.', { okText: '확인', cancelText: '닫기' }); return; }
      const pw2 = await promptDialog('확인을 위해 한 번 더 입력하세요.', '', { password: true, okText: '설정' });
      if (pw2 == null) return;
      if (pw !== pw2) { await confirmDialog('두 비밀번호가 일치하지 않습니다. 다시 시도하세요.', { okText: '확인', cancelText: '닫기' }); return; }
      await setSettingsPassword(pw);
      chrome.runtime.openOptionsPage();
      return;
    }
    // 비밀번호가 있음 → 입력받아 검증
    const input = await promptDialog('설정 비밀번호를 입력하세요.', '', { password: true, okText: '열기' });
    if (input == null) return;
    const ok = await verifySettingsPassword(input);
    if (ok) {
      chrome.runtime.openOptionsPage();
    } else {
      await confirmDialog('비밀번호가 올바르지 않습니다.', { okText: '확인', cancelText: '닫기' });
    }
  } finally {
    settingsUnlocking = false;
  }
}

document.getElementById('open-options').addEventListener('click', openSettingsGuarded);

// 네이버 서치어드바이저 문의 바로가기 — 새 탭으로 연다.
document.getElementById('open-searchadvisor').addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://help.naver.com/inquiry/input.help?categoryNo=17727&serviceNo=30010&lang=ko' });
});

function firstVisibleTab(hiddenSet) {
  const btn = Array.from(tabs).find(b => !hiddenSet.has(b.dataset.tab));
  return btn ? btn.dataset.tab : null;
}

// 설정에서 숨긴 탭은 버튼을 감춘다. 활성 탭이 숨겨지면 첫 보이는 탭으로 전환.
function applyHiddenTabs(hidden) {
  const hiddenSet = new Set(hidden || []);
  let activeHidden = false;
  tabs.forEach(btn => {
    const hide = hiddenSet.has(btn.dataset.tab);
    btn.style.display = hide ? 'none' : '';
    if (hide && btn.classList.contains('active')) activeHidden = true;
  });
  if (activeHidden) {
    const next = firstVisibleTab(hiddenSet);
    if (next) showTab(next);
  }
}

// 설정 변경 시 즉시 반영 (옵션 페이지에서 저장하면 사이드패널이 살아있어도 바로 적용)
if (chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[HIDDEN_TABS_KEY]) {
      applyHiddenTabs(changes[HIDDEN_TABS_KEY].newValue || []);
    }
  });
}

// 시작 — 숨김 설정을 먼저 읽고, 보이는 첫 탭을 연다(기본 draft, 숨겨졌으면 다음 탭).
(async () => {
  const hidden = await getHiddenTabs();
  const hiddenSet = new Set(hidden);
  showTab(hiddenSet.has('draft') ? (firstVisibleTab(hiddenSet) || 'draft') : 'draft');
  applyHiddenTabs(hidden);
})();
