import { getHiddenTabs, HIDDEN_TABS_KEY } from '../lib/settings.js';

const TAB_PAGES = {
  draft: '../tabs/draft.html',
  analyze: '../tabs/analyze.html',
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

document.getElementById('open-options').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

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
