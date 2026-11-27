// 이웃 답방 탭 — commenter 수집 → 최신글 → Gemini 댓글 → 새 탭에서 자동 등록.
//
// 데이터 흐름:
//   답글 탭 (reply_store_v1) → commenter 추출 → fetchRecentPosts(blogId, 1)
//   각 commenter 1행씩 카드 — draft/edited/submittedAt 은 visit_store_v1 에 영구 저장.

import {
  SPEED_PRESETS,
  autoTypeMainCommentPageScript,
  assertTabOnPost,
  watchTabOffPost,
  autoTypeAbortPageScript,
  installDialogHookPageScript,
} from '../lib/auto-type.js';
import { verifyPostTitle } from '../lib/naver-search.js';
import {
  getSettings,
  getReplyStore,
  getVisitStore,
  setVisitStore,
  clearVisitStore,
  subscribeFriendsMatcher,
  addFriend,
  getBatchPacing,
  getVisitVoiceSamples,
  setVisitVoiceSamples,
  addVisitVoiceSample,
  DEFAULT_VISIT_VOICE,
} from '../lib/settings.js';
import { fetchRecentPosts, fetchPostBody } from '../lib/naver-scrape.js';
import { confirmDialog } from '../lib/ui-dialog.js';
import { generate } from '../lib/gemini.js';
import { buildVisitComment, pickGenericVisitComment, polishVisitComment, pickVisitEnding } from '../lib/prompts.js';
import { scrapeCommentsPageScript } from '../lib/comment-scrape.js';

const $ = (id) => document.getElementById(id);
const els = {
  mode: $('vb-mode'),
  scanNWrap: $('vb-scan-n-wrap'),
  scanN: $('vb-scan-n'),
  rangeFrom: $('vb-range-from'),
  rangeTo: $('vb-range-to'),
  rangePick: $('vb-range-pick'),
  rangeClear: $('vb-range-clear'),
  load: $('vb-load'),
  cutoff: $('vb-cutoff'),
  cutoffClear: $('vb-cutoff-clear'),
  cutoffLatest: $('vb-cutoff-latest'),
  cutoffUseLatest: $('vb-cutoff-use-latest'),
  selectAll: $('vb-select-all'),
  selCount: $('vb-sel-count'),
  genType: $('vb-gen-type'),
  genSel: $('vb-gen-sel'),
  autoSel: $('vb-auto-sel'),
  speed: $('vb-speed'),
  gap: $('vb-gap'),
  stop: $('vb-stop'),
  reset: $('vb-reset'),
  status: $('vb-status'),
  list: $('vb-list'),
  filterGroup: document.querySelector('.rp-filter-group'),
  recencyGroup: $('vb-recency-group'),
};

// ─── state ───
const rows = new Map();          // blogId → row { blogId, userName, fromPosts, submittedCount, latestPost, draft, edited, submittedAt, submittedText, attemptedAt, lastReason, generating, selected }
const friendsMatcher = subscribeFriendsMatcher(() => { if (rows.size) render(); });
let myBlogId = '';
let apiKey = '';
let currentFilter = 'incomplete';
let recencyFilter = 'all';   // all | none(미답방) | d1(어제) | d2plus(2일+)
// 댓글 컷오프 — 이 시각(ms) 이후에 달린 댓글자만 보이게. 리셋 후 예전 사람 재카운트 방지용.
// localStorage에 보존(리셋해도 안 날아감).
let commentCutoff = (() => {
  const v = Number(localStorage.getItem('vb_comment_cutoff'));
  return Number.isFinite(v) && v > 0 ? v : null;
})();
let running = false;
let runningTabId = null;
let saveTimer = null;
let lastScanAt = 0;   // 이번 세션 마지막 조회 시각 — 시각 미상이어도 방금 스캔한 사람은 안 숨기려고 사용.

// 생성된 댓글을 하레가 고쳐서 등록했으면, 고친 최종본이 하레 말투다 → 샘플에 쌓는다.
function learnVoiceFromEdit(title, draft, edited) {
  const e = String(edited || '').trim();
  if (!e || e === String(draft || '').trim()) return;
  addVisitVoiceSample({ title, text: e }).then(renderVoiceSamples).catch(() => {});
}

// ─── 내 댓글 말투 샘플 패널 ───
async function renderVoiceSamples() {
  const box = $('vb-voice-list');
  if (!box) return;
  const list = await getVisitVoiceSamples();
  const cnt = $('vb-voice-count');
  if (cnt) cnt.textContent = `(${list.length})`;
  box.innerHTML = list.map((x, i) => `
    <li style="display:flex;gap:6px;align-items:flex-start;padding:3px 0;border-bottom:1px solid #f4f4f5;">
      <span style="flex:1;min-width:0;"><span style="color:#a1a1aa;font-size:11px;">${escapeHtml(x.title || '')}</span><br>${escapeHtml(x.text)}</span>
      <button type="button" class="vb-voice-del" data-idx="${i}" style="border:none;background:none;color:#a1a1aa;cursor:pointer;">×</button>
    </li>`).join('');
}
$('vb-voice-list')?.addEventListener('click', async (e) => {
  const b = e.target.closest('.vb-voice-del');
  if (!b) return;
  const list = await getVisitVoiceSamples();
  list.splice(Number(b.dataset.idx), 1);
  await setVisitVoiceSamples(list);
  renderVoiceSamples();
});
$('vb-voice-add')?.addEventListener('click', async () => {
  const inp = $('vb-voice-new');
  const t = (inp?.value || '').trim();
  if (!t) return;
  await addVisitVoiceSample({ title: '직접 추가', text: t });
  inp.value = '';
  renderVoiceSamples();
});
$('vb-voice-reset')?.addEventListener('click', async () => {
  if (!(await confirmDialog('말투 샘플을 처음 6개로 되돌릴까요? (쌓인 샘플은 지워져요)', { danger: true, okText: '되돌리기' }))) return;
  await setVisitVoiceSamples(DEFAULT_VISIT_VOICE.map(x => ({ ...x, at: 0 })));
  renderVoiceSamples();
});

(async function init() {
  renderVoiceSamples();
  const s = await getSettings();
  myBlogId = s.myBlogId || '';
  apiKey = s.apiKey || '';
  syncCutoffInput();
  await hydrateFromStore();
  render();
})();

// commentCutoff(ms) ↔ datetime-local 입력값 동기화.
function syncCutoffInput() {
  if (!els.cutoff) return;
  if (commentCutoff) {
    const d = new Date(commentCutoff);
    const p = (n) => String(n).padStart(2, '0');
    els.cutoff.value = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  } else {
    els.cutoff.value = '';
  }
}

// 현재 목록에서 가장 최신 댓글 시각(ms). 없으면 null.
function latestCommentAtInRows() {
  let max = 0;
  for (const r of rows.values()) {
    if (r.excludedAt) continue;
    if (r.lastCommentAt && r.lastCommentAt > max) max = r.lastCommentAt;
  }
  return max || null;
}

// 컷오프 입력칸 옆에 "가장 최신 댓글 시각"을 보여주고, 그 이후로 옮기는 버튼 노출.
function updateCutoffInfo() {
  if (!els.cutoffLatest) return;
  const latest = latestCommentAtInRows();
  if (latest) {
    els.cutoffLatest.textContent = `· 조회된 최신 댓글: ${fmtCommentTime(latest)}`;
    if (els.cutoffUseLatest) els.cutoffUseLatest.hidden = false;
  } else {
    els.cutoffLatest.textContent = '';
    if (els.cutoffUseLatest) els.cutoffUseLatest.hidden = true;
  }
}

async function hydrateFromStore() {
  const store = await getVisitStore();
  for (const [blogId, r] of Object.entries(store || {})) {
    rows.set(blogId, { ...r, blogId, selected: false, generating: false });
  }
}
function persistSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(persistNow, 250);
}
async function persistNow() {
  saveTimer = null;
  const out = {};
  for (const [blogId, r] of rows) {
    out[blogId] = {
      blogId, userName: r.userName,
      fromPosts: r.fromPosts || [], submittedCount: r.submittedCount || 0,
      fromPostTitles: r.fromPostTitles || {},   // { logNo: 제목 } — 이 사람이 댓글 단 내 글
      commentAtByPost: r.commentAtByPost || {}, // { logNo: 댓글 단 시각(ms) }
      lastCommentAt: r.lastCommentAt || null,   // 이 사람이 마지막으로 댓글 단 시각(ms)
      lastSeenAt: r.lastSeenAt || null,          // 마지막으로 조회에 잡힌 시각
      firstSeenAt: r.firstSeenAt || null,        // 이 사람을 처음 수집한 시각(새 댓글자 판별용)
      latestPost: r.latestPost || null,
      draft: r.draft || '', edited: r.edited || '',
      submittedAt: r.submittedAt || null,
      submittedText: r.submittedText || null,
      submittedTextIsActual: r.submittedTextIsActual || false,  // 저장된 답방 텍스트가 실제 전송본인지
      answeredLink: r.answeredLink || null,
      answeredLogNo: r.answeredLogNo || null,     // 내가 답방 댓글 단 글의 logNo(견고한 완료 판정)
      attemptedAt: r.attemptedAt || null,
      lastReason: r.lastReason || null,
      skippedAt: r.skippedAt || null,
      skipReason: r.skipReason || null,
      recentPosts: r.recentPosts || [],
      latestPostIdx: r.latestPostIdx || 0,
      excludedAt: r.excludedAt || null,
    };
  }
  try { await setVisitStore(out); } catch (e) { console.warn('visit persist fail', e); }
}

function setStatus(t, cls = '') {
  els.status.textContent = t;
  els.status.className = `status ${cls}`;
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, ch => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[ch]));
}

// "오늘 답방했는지" — 로컬 자정 기준
function isToday(ts) {
  if (!ts) return false;
  const d = new Date(ts), n = new Date();
  return d.getFullYear() === n.getFullYear()
      && d.getMonth() === n.getMonth()
      && d.getDate() === n.getDate();
}
function daysAgoLabel(ts) {
  if (!ts) return '';
  const d = new Date(ts), n = new Date();
  const dayMs = 24 * 60 * 60 * 1000;
  const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.floor((start(n) - start(d)) / dayMs);
  if (diff <= 0) return '오늘';
  if (diff === 1) return '어제';
  return `${diff}일 전`;
}

// cbox 댓글 시각(regTime) → ms 타임스탬프. 네이버가 시기·경로에 따라 다른 형식을 줌:
//  - ISO "2026-07-01T14:32:01+0900"  - epoch(초 또는 ms)  - 점표기 "2026.07.01. 22:00"
// 못 읽으면 null.
function parseRegTime(s) {
  if (s == null || s === '') return null;
  const str = String(s).trim();
  if (/^\d+$/.test(str)) {
    const n = Number(str);
    return n < 1e12 ? n * 1000 : n;   // 초 단위면 ms로 환산
  }
  const t = Date.parse(str);
  if (!Number.isNaN(t)) return t;
  // "2026.07.01. 22:00" / "2026-07-01 22:00" 류 폴백
  const m = str.match(/(\d{4})[.\-/]\s*(\d{1,2})[.\-/]\s*(\d{1,2})[.\s]*(?:(\d{1,2}):(\d{2}))?/);
  if (m) {
    return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)).getTime();
  }
  return null;
}
// "2026-07-01 14:32" 형식으로 표시.
function fmtCommentTime(ts) {
  if (ts == null) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function stripCdata(s) {
  return String(s || '').replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
}
// 이 블로거의 "현재 최신글"에 내가 이미 답방 댓글을 단 상태인지.
// 새 글이 올라오면 latestPost 가 바뀌어 다시 답방 대상이 됨.
// 판정은 logNo 우선(RSS 링크 포맷이 흔들려도 안 깨짐), 없으면 링크 문자열 폴백.
function isLatestAnswered(r) {
  if (!r?.latestPost) return false;
  if (r.answeredLogNo && r.latestPost.logNo) {
    return String(r.answeredLogNo) === String(r.latestPost.logNo);
  }
  if (!r.answeredLink || !r.latestPost.link) return false;
  return stripCdata(r.latestPost.link) === stripCdata(r.answeredLink);
}

function blogIdFromUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(url.startsWith('//') ? 'https:' + url : url, 'https://blog.naver.com');
    const qid = u.searchParams.get('blogId');
    if (qid) return qid;
    const seg = u.pathname.split('/').filter(Boolean);
    if (seg[0] && !seg[0].includes('.')) return seg[0];
  } catch (_) {}
  return url.match(/[?&]blogId=([^&#]+)/)?.[1] || '';
}

// ─── 수집 ───
// 내가 직접 단 답글이 아니라 "이미 달려있던 답글 감지"로 자동 완료된 항목의 안내 문구.
// (autoDone 플래그가 없는 기존 저장본 폴백용)
const AUTO_DONE_TEXTS = [
  '(이미 단 답글이 감지되어 완료 처리됨)',
  '(이미 단 답글이 있어 건너뜀)',
];
async function collectFromReplyStore(mode) {
  const store = await getReplyStore();
  const byBlogId = new Map();
  for (const [logNo, s] of Object.entries(store || {})) {
    for (const c of s.comments || []) {
      if (c.isReply || c.deleted || c.isMine) continue;
      // 답방은 내 글 답글을 "직접" 단 뒤에 가는 것이므로, 내가 도구로 답글 단 댓글자만 모은다.
      // autoDone = 이미 달려있던 답글이 감지돼 자동 완료 처리된 건 → 내가 이번에 단 게 아니므로 제외.
      // (기존 저장본엔 플래그가 없어 자동 완료 안내 문구로 폴백 판별)
      if (mode === 'A') {
        const autoDone = c.autoDone === true || AUTO_DONE_TEXTS.includes(c.submittedText);
        if (!c.submittedAt || autoDone) continue;
      }
      const blogId = blogIdFromUrl(c.userBlogUrl);
      if (!blogId || blogId === myBlogId) continue;
      const cur = byBlogId.get(blogId) || { blogId, userName: c.userName, fromPosts: new Set(), fromPostTitles: {}, commentAtByPost: {}, lastCommentAt: null, submittedCount: 0 };
      cur.fromPosts.add(logNo);
      cur.fromPostTitles[logNo] = s.post?.title || cur.fromPostTitles[logNo] || '(제목 없음)';
      const ct = parseRegTime(c.regTime);
      if (ct != null) {
        if (c.regTime) cur.commentAtByPost[logNo] = ct;
        if (!cur.lastCommentAt || ct > cur.lastCommentAt) cur.lastCommentAt = ct;
      }
      if (c.submittedAt) cur.submittedCount++;
      cur.userName = c.userName || cur.userName;
      byBlogId.set(blogId, cur);
    }
  }
  return Array.from(byBlogId.values()).map(x => ({ ...x, fromPosts: Array.from(x.fromPosts) }));
}

async function withConcurrency(items, n, worker) {
  const out = new Array(items.length);
  let idx = 0;
  async function loop() {
    while (idx < items.length) {
      const i = idx++;
      try { out[i] = await worker(items[i], i); } catch (e) { out[i] = { error: e.message }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, loop));
  return out;
}

// ─── 모드 B 전용: 내 게시글 fetch → 선택 패널 ───
async function startModeBFlow() {
  els.load.disabled = true;
  setStatus(`내 글 최근 ${els.scanN.value}개 가져오는 중...`);
  try {
    const n = Number(els.scanN.value) || 5;
    const posts = await fetchRecentPosts(myBlogId, n);
    const valid = posts.filter(p => p.logNo);
    if (!valid.length) { setStatus('가져온 글이 없습니다', 'err'); return; }
    renderPostSelectPanel(valid);
    setStatus(`${valid.length}개 글 — 댓글자 수집할 글을 선택하세요`, '');
  } catch (e) {
    setStatus(`실패: ${e.message}`, 'err');
  } finally {
    els.load.disabled = false;
  }
}

function renderPostSelectPanel(posts) {
  const liHtml = posts.map((p, i) => `
    <li>
      <label>
        <input type="checkbox" class="vb-sel-cb" data-logno="${escapeHtml(p.logNo)}" checked />
        <div class="info">
          <div class="t">${escapeHtml(p.title || '(제목 없음)')}</div>
          <span class="rp-sel-sub">${escapeHtml(p.logNo)}</span>
        </div>
      </label>
    </li>`).join('');

  els.list.innerHTML = `
    <div class="rp-select-panel">
      <div class="rp-select-bar">
        <button id="vb-sel-all" type="button">전체 선택</button>
        <button id="vb-sel-none" type="button">전체 해제</button>
        <span class="rp-sel-spacer"></span>
        <button id="vb-sel-cancel" type="button">취소</button>
        <button id="vb-sel-confirm" type="button" class="primary">선택한 글에서 댓글자 수집 (<span id="vb-sel-count">${posts.length}</span>)</button>
      </div>
      <ul class="rp-select-list">${liHtml}</ul>
    </div>`;

  const cbs = () => els.list.querySelectorAll('.vb-sel-cb');
  const update = () => {
    const n = [...cbs()].filter(c => c.checked).length;
    const cntEl = document.getElementById('vb-sel-count');
    if (cntEl) cntEl.textContent = n;
  };
  cbs().forEach(cb => cb.addEventListener('change', update));
  document.getElementById('vb-sel-all').addEventListener('click', () => { cbs().forEach(c => c.checked = true); update(); });
  document.getElementById('vb-sel-none').addEventListener('click', () => { cbs().forEach(c => c.checked = false); update(); });
  document.getElementById('vb-sel-cancel').addEventListener('click', () => { render(); setStatus('취소됨', ''); });
  document.getElementById('vb-sel-confirm').addEventListener('click', () => {
    const selected = [...cbs()].filter(c => c.checked).map(c => c.dataset.logno);
    if (!selected.length) { setStatus('선택된 글 없음', 'err'); return; }
    scrapeSelectedPostsForCommenters(selected, posts);
  });
}

// ⚠️ 네이버 댓글 위젯(cbox)은 탭이 "화면에 보여야" 로드된다. 백그라운드(안 보이는)
//    탭에선 IntersectionObserver가 안 걸려 영영 안 떠서 스크랩이 빈 결과로 끝난다
//    — 사용자가 탭을 일일이 눌러야 넘어가던 원인. 그래서 작은 "포커스된 팝업 창"
//    하나를 띄워 그 안의 탭을 글마다 이동시키며 스크랩한다. 메인 창은 건드리지 않고,
//    팝업은 focused라 cbox가 정상 로드된다. 끝나면 팝업만 닫는다.
async function openScrapeWindow() {
  const first = `https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(myBlogId)}`;
  return new Promise(r => chrome.windows.create(
    { url: first, focused: true, type: 'popup', width: 480, height: 680 },
    (w) => r(w),
  ));
}

function waitTabComplete(tabId, matchLogNo) {
  return new Promise((resolve) => {
    const fn = (id, info, tab) => {
      if (id !== tabId) return;
      const urlOk = !matchLogNo || (tab?.url || '').includes(`logNo=${matchLogNo}`);
      if (info.status === 'complete' && urlOk) {
        chrome.tabs.onUpdated.removeListener(fn); resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(fn);
    setTimeout(() => { chrome.tabs.onUpdated.removeListener(fn); resolve(); }, 15000);
  });
}

// 팝업 창의 탭 하나를 글로 이동시켜 cbox 스크랩. 재사용 → 창 하나로 여러 글 처리.
async function scrapeCommentsInTab(tabId, logNo) {
  const url = `https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(myBlogId)}&logNo=${encodeURIComponent(logNo)}`;
  try {
    await new Promise(r => chrome.tabs.update(tabId, { url }, () => r()));
    await waitTabComplete(tabId, logNo);
    // 렌더 지연(cbox가 늦게 뜸)은 스크립트 내부 폴링이 처리하므로 여기서 미리 길게 대기하지 않는다.
    // (과거 900ms 선대기 제거 — 글마다 ~1초 절약.) 재시도는 프레임 준비 안 됐을 때만 짧게.
    for (let attempt = 0; attempt < 3; attempt++) {
      const results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: scrapeCommentsPageScript,
      }).catch(() => null);
      const ok = results?.find(r => r.result?.ok);
      if (ok) return ok.result.comments || [];
      await new Promise(r => setTimeout(r, 300));
    }
    return [];
  } catch (e) {
    console.warn('scrape fail', logNo, e); return [];
  }
}

async function scrapeSelectedPostsForCommenters(selectedLogNos, postsMeta) {
  els.list.innerHTML = '<div class="rp-empty">선택한 글에서 댓글자 수집 중... (작은 팝업 창에서 자동으로 훑어요 — 클릭할 필요 없어요)</div>';
  setStatus(`댓글자 수집 중... (0/${selectedLogNos.length})`);
  const byBlogId = new Map();
  // cbox 로드를 위한 포커스된 팝업 창 하나 — 탭을 재사용해 글마다 이동하며 스크랩.
  const win = await openScrapeWindow();
  const scrapeTabId = win?.tabs?.[0]?.id;
  if (!scrapeTabId) { setStatus('스크랩 창을 열 수 없음', 'err'); render(); return; }
  try {
    let i = 0;
    for (const logNo of selectedLogNos) {
      i++;
      const meta = postsMeta.find(p => String(p.logNo) === String(logNo));
      setStatus(`댓글자 수집 (${i}/${selectedLogNos.length}) — "${(meta?.title || '').slice(0, 30)}"`);
      const comments = await scrapeCommentsInTab(scrapeTabId, logNo);
      for (const c of comments) {
        if (c.isReply || c.deleted || c.isMine) continue;
        const bid = blogIdFromUrl(c.userBlogUrl);
        if (!bid || bid === myBlogId) continue;
        const cur = byBlogId.get(bid) || { blogId: bid, userName: c.userName, fromPosts: new Set(), fromPostTitles: {}, commentAtByPost: {}, lastCommentAt: null, submittedCount: 0 };
        cur.fromPosts.add(logNo);
        cur.fromPostTitles[logNo] = meta?.title || cur.fromPostTitles[logNo] || '(제목 없음)';
        const ct = parseRegTime(c.regTime);
        if (ct != null) {
          cur.commentAtByPost[logNo] = ct;
          if (!cur.lastCommentAt || ct > cur.lastCommentAt) cur.lastCommentAt = ct;
        }
        cur.userName = c.userName || cur.userName;
        byBlogId.set(bid, cur);
      }
    }
  } finally {
    // 스크랩 팝업 닫기 — 메인 창은 그대로.
    if (win?.id != null) { try { await chrome.windows.remove(win.id); } catch (_) {} }
  }
  const fresh = Array.from(byBlogId.values()).map(x => ({ ...x, fromPosts: Array.from(x.fromPosts) }));
  if (!fresh.length) {
    setStatus('수집된 댓글자 없음', 'err'); render(); return;
  }
  setStatus(`${fresh.length}명 — 최신글 가져오는 중...`);
  await enrichAndMerge(fresh);
}

// commenter fresh 리스트를 RSS 최신글로 enrich 후 rows에 머지
async function enrichAndMerge(fresh) {
  lastScanAt = Date.now();   // 이번 조회 시각 — 아래 머지되는 사람 = "방금 스캔됨"
  const enriched = await withConcurrency(fresh, 5, async (c) => {
    try {
      const posts = await fetchRecentPosts(c.blogId, 1);
      return { ...c, latestPost: posts[0]?.logNo
        ? { logNo: posts[0].logNo, title: posts[0].title, link: posts[0].link }
        : null };
    } catch (e) {
      return { ...c, latestPost: null, _rssError: e.message };
    }
  });
  for (const r of enriched) {
    const old = rows.get(r.blogId);
    const isNew = !old;   // 이 blogId가 이번 스캔에서 처음 등장 → "새 댓글자"
    const newLatest = r.latestPost || old?.latestPost || null;
    // ⭐ 초안은 "그 글"을 읽고 쓴 것. 조회 사이 댓글자가 새 글을 올려 latestPost가 바뀌면,
    //    이전 글 기준 초안이 새 글에 그대로 등록되는 사고가 난다(글과 안 맞는 답방).
    //    draftForLogNo == 현재 최신글 logNo 일 때만 초안을 유지하고, 아니면 폐기한다.
    //    (라벨 없는 예전 초안(draftForLogNo 없음)도 안전하게 폐기 — 검증 불가는 버린다.)
    const draftValid = !!old?.draft
      && !!old?.draftForLogNo && !!newLatest?.logNo
      && String(old.draftForLogNo) === String(newLatest.logNo);
    rows.set(r.blogId, {
      ...old,
      blogId: r.blogId,
      userName: r.userName || old?.userName,
      fromPosts: r.fromPosts,
      // 출처 글 제목 — 예전에 봤던 글 + 이번 스캔 글 합집합
      fromPostTitles: { ...(old?.fromPostTitles || {}), ...(r.fromPostTitles || {}) },
      commentAtByPost: { ...(old?.commentAtByPost || {}), ...(r.commentAtByPost || {}) },
      lastCommentAt: Math.max(old?.lastCommentAt || 0, r.lastCommentAt || 0) || null,
      lastSeenAt: lastScanAt,   // 이번 조회에서 잡힌 사람 표시
      firstSeenAt: old?.firstSeenAt || Date.now(),
      submittedCount: r.submittedCount,
      latestPost: newLatest,
      draft: draftValid ? old.draft : '',
      edited: draftValid ? (old?.edited || '') : '',
      draftForLogNo: draftValid ? old.draftForLogNo : null,
      draftType: draftValid ? (old?.draftType || 'custom') : null,
      submittedAt: old?.submittedAt || null,
      submittedText: old?.submittedText || null,
      submittedTextIsActual: old?.submittedTextIsActual || false,
      answeredLink: old?.answeredLink || null,
      answeredLogNo: old?.answeredLogNo || null,
      attemptedAt: old?.attemptedAt || null,
      lastReason: old?.lastReason || null,
      skippedAt: old?.skippedAt || null,
      skipReason: old?.skipReason || null,
      recentPosts: old?.recentPosts || [],
      latestPostIdx: old?.latestPostIdx || 0,
      excludedAt: old?.excludedAt || null,
      isNew,
      selected: false,
      generating: false,
    });
  }
  persistSoon();
  const okLatest = enriched.filter(r => r.latestPost).length;
  setStatus(`완료 — ${enriched.length}명 (최신글 ${okLatest})`, okLatest === enriched.length ? 'ok' : '');
  render();
}

async function loadCommenters() {
  if (!myBlogId) { setStatus('설정에서 블로그 ID부터 등록', 'err'); return; }
  const mode = els.mode.value;
  if (mode === 'B') { await startModeBFlow(); return; }

  els.load.disabled = true;
  setStatus(`commenter 수집 중...`);
  try {
    const fresh = await collectFromReplyStore('A');
    if (!fresh.length) {
      setStatus('대상 없음 — 답글 탭에서 글 먼저 불러오기', 'err');
      render();
      return;
    }
    setStatus(`${fresh.length}명 — 최신글 가져오는 중...`);
    await enrichAndMerge(fresh);
  } catch (e) {
    console.error(e);
    setStatus(`실패: ${e.message}`, 'err');
  } finally {
    els.load.disabled = false;
  }
}

// ─── 렌더 ───
function isHandledToday(r) {
  // 오늘 답방했거나, 오늘 "댓글창 없음"으로 건너뛴 경우 — 둘 다 '오늘은 끝난 항목'.
  return isToday(r.submittedAt) || isToday(r.skippedAt);
}

// 마지막 답방으로부터 지난 일수. 답방 기록이 없으면(미답방) null.
function visitDaysAgo(r) {
  if (!r.submittedAt) return null;
  const d = new Date(r.submittedAt), n = new Date();
  const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  return Math.floor((start(n) - start(d)) / 86400000);
}
function matchRecency(r) {
  if (recencyFilter === 'all') return true;
  const d = visitDaysAgo(r);
  if (recencyFilter === 'none')   return d === null;
  if (recencyFilter === 'd1')     return d === 1;
  if (recencyFilter === 'd2plus') return d !== null && d >= 2;
  return true;
}

// 댓글 컷오프 통과 여부 — 설정된 시각 이후에 댓글 단 사람만.
// 시각을 아는 경우: 컷오프 이후면 통과.
// 시각을 모르는 경우: 방금(이번 세션 조회) 스캔된 사람이면 놓치지 않게 통과시키고,
//   그 외 예전 백로그는 숨긴다. (regTime 캡처가 실패해도 새 조회 결과가 사라지지 않게 하는 안전장치)
function passesCutoff(r) {
  if (!commentCutoff) return true;
  if (r.lastCommentAt != null) return r.lastCommentAt >= commentCutoff;
  return !!(lastScanAt && r.lastSeenAt === lastScanAt);
}

// 자동 답방이 "이 최신글엔 못 감"으로 넘어간 사유 — 다른 글로 답방 갈 후보.
const AUTO_SKIP_REASONS = ['이미 내 댓글 있음', '이미 답방한 글', '댓글창 없음'];
function isSkipped(r) {
  return !!r.skippedAt && AUTO_SKIP_REASONS.includes(r.skipReason);
}

function visibleRows() {
  const all = Array.from(rows.values());
  // 제외된 commenter는 '제외됨' 필터에서만 보임. 그 외 필터는 모두 가림.
  if (currentFilter === 'excluded')   return all.filter(r => r.excludedAt);
  // '건너뜀' = 이미 내 댓글이 있어 최신글 답방을 못 간 사람. 다른 글로 돌리라고 모아 보여줌.
  //   (컷오프와 무관하게 전부 — 예전에 넘어간 사람도 찾아 다른 글 답방 가려는 목적)
  if (currentFilter === 'skipped')    return all.filter(r => !r.excludedAt && isSkipped(r));
  const active = all.filter(r => !r.excludedAt && passesCutoff(r));
  // '완료' = 오늘 처리됨 또는 현재 최신글에 이미 답방함 / '미완료' = 그 외
  if (currentFilter === 'complete')   return active.filter(r => isHandledToday(r) || isLatestAnswered(r));
  // 미완료/전체에는 답방 경과일 서브필터(미답방·어제·2일+) 적용.
  if (currentFilter === 'incomplete') return active.filter(r => !isHandledToday(r) && !isLatestAnswered(r) && matchRecency(r));
  return active.filter(matchRecency);
}

// 댓글 단 시각 오래된순 정렬 — 먼저 댓글 단 이웃이 위로(오래된 댓글부터 답방). 시각 미상은 맨 뒤.
function byCommentAtAsc(a, b) {
  const ta = a.lastCommentAt, tb = b.lastCommentAt;
  if (ta == null && tb == null) return (a.userName || '').localeCompare(b.userName || '');
  if (ta == null) return 1;   // 시각 미상은 뒤로
  if (tb == null) return -1;
  if (ta !== tb) return ta - tb;
  return (a.userName || '').localeCompare(b.userName || '');
}

// 화면에 보이는 순서 그대로(지인 먼저 → 각 그룹 오래된순)의 행 배열.
// render()와 배치(생성·자동답방)가 같은 순서를 쓰게 해서 화면 번호와 실행 순서를 일치시킨다.
function orderedRows() {
  const list = visibleRows();
  const friends = list.filter(r => friendsMatcher.match({ blogId: r.blogId, nickname: r.userName })).sort(byCommentAtAsc);
  const others  = list.filter(r => !friendsMatcher.match({ blogId: r.blogId, nickname: r.userName })).sort(byCommentAtAsc);
  return [...friends, ...others];
}

// 서브필터 칩에 미완료(actionable) 항목 개수를 표시.
function updateRecencyCounts() {
  if (!els.recencyGroup) return;
  const base = Array.from(rows.values()).filter(isActionable);
  const c = { all: base.length, none: 0, d1: 0, d2plus: 0 };
  for (const r of base) {
    const d = visitDaysAgo(r);
    if (d === null) c.none++;
    else if (d === 1) c.d1++;
    else if (d >= 2) c.d2plus++;
  }
  const labels = { all: '전체', none: '미답방', d1: '어제 답방', d2plus: '2일+ 답방' };
  els.recencyGroup.querySelectorAll('.rp-filter-btn').forEach(b => {
    const k = b.dataset.recency;
    b.textContent = `${labels[k] || ''} ${c[k] ?? 0}`;
  });
}

function render() {
  updateCutoffInfo();
  const list = visibleRows();
  if (rows.size === 0) {
    els.list.innerHTML = '<div class="rp-empty">상단 "불러오기"를 눌러 시작하세요.</div>';
    updateSelCount();
    return;
  }
  if (!list.length) {
    // 컷오프 때문에 예전(시각 미상) 목록이 통째로 숨은 경우 안내.
    const hiddenByCutoff = commentCutoff && Array.from(rows.values()).some(r => !r.excludedAt && r.lastCommentAt == null);
    els.list.innerHTML = hiddenByCutoff
      ? `<div class="rp-empty">컷오프(${escapeHtml(fmtCommentTime(commentCutoff))} 이후)에 걸려 예전 목록이 숨겨졌어요.<br>상단 "조회"로 다시 스캔하면 댓글 시각이 채워져 컷오프 이후 사람만 떠요. (또는 "시각 리셋"으로 전체 보기)</div>`
      : '<div class="rp-empty">필터 조건에 맞는 항목이 없습니다.</div>';
    updateSelCount();
    return;
  }
  // '완료만'은 답방 우선순위(지인 먼저)가 의미 없고 "언제 댓글 달았나"를 보는 화면이라,
  // 그룹 나누지 않고 순수하게 댓글 단 시각순(오래된 먼저) 한 줄로 배치한다.
  // 그 외 필터는 지인/일반 분리 — 지인 카드는 위쪽 섹션으로. 각 그룹 안에서 오래된 댓글 먼저.
  const chronologicalOnly = currentFilter === 'complete';
  const friends = chronologicalOnly ? []
    : list.filter(r => friendsMatcher.match({ blogId: r.blogId, nickname: r.userName })).sort(byCommentAtAsc);
  const others = (chronologicalOnly ? list.slice()
    : list.filter(r => !friendsMatcher.match({ blogId: r.blogId, nickname: r.userName }))).sort(byCommentAtAsc);

  const frag = document.createDocumentFragment();

  // '건너뜀' 필터 상단 — 전원을 한 번에 다른 글로 돌리는 일괄 버튼.
  if (currentFilter === 'skipped' && list.length) {
    const bar = document.createElement('div');
    bar.style.cssText = 'display:flex; align-items:center; gap:10px; padding:8px 10px; background:#fffbeb; border:1px solid #fde68a; border-radius:8px; margin-bottom:4px;';
    bar.innerHTML = `<span style="font-size:12px; color:#92400e;">이미 내 댓글이 있어 최신글엔 못 간 <b>${list.length}명</b> — 한 번에 다른 글로 돌릴 수 있어요.</span>
      <button id="vb-rotate-all" type="button" class="primary" style="margin-left:auto;">전체 다른 글 찾기</button>`;
    frag.appendChild(bar);
  }

  const sectionHeader = (label, color) => {
    const h = document.createElement('div');
    h.style.cssText = `padding:6px 10px; font-size:11px; font-weight:700; color:${color}; background:${color === '#92400e' ? '#fef3c7' : '#f4f4f5'}; border-radius:6px; margin-top:6px;`;
    h.textContent = label;
    return h;
  };

  if (friends.length) frag.appendChild(sectionHeader(`★ 지인 (${friends.length})`, '#92400e'));
  let renderIdx = 0;
  const ordered = [...friends, ...others];
  for (let i = 0; i < ordered.length; i++) {
    if (friends.length && i === friends.length) {
      frag.appendChild(sectionHeader(`이웃 (${others.length})`, '#3f3f46'));
    }
    const r = ordered[i];
    const idx = renderIdx++;
    const isFriendRow = i < friends.length;
    const card = document.createElement('section');
    const submittedToday = isToday(r.submittedAt);
    const skippedToday = !submittedToday && isToday(r.skippedAt);
    const handledToday = submittedToday || skippedToday;
    const excluded = !!r.excludedAt;
    // 오늘 답방한 건 아니지만 현재 최신글엔 이미 답방을 끝낸 상태.
    const latestAnswered = !submittedToday && !excluded && isLatestAnswered(r);
    card.className = 'rp-post' + (submittedToday ? ' rp-comment-submitted' : '') + (excluded ? ' rp-excluded' : '');
    if (excluded) card.style.opacity = '0.55';
    card.dataset.blogid = r.blogId;
    const text = r.edited || r.draft || '';
    const latest = r.latestPost;
    // 답방 대상 글 제목 — 머리줄에 끼면 항상 잘려서, 아래 전용 줄에 full-width로 뺀다.
    const targetRow = `
      <div class="rp-target-post">
        <span class="rp-target-label">답방 글</span>
        ${latest?.link
          ? `<a href="${escapeHtml(latest.link)}" target="_blank" class="rp-target-title">${escapeHtml(latest.title || '(제목 없음)')}</a>`
          : `<span class="rp-target-none">최신글 RSS 없음</span>`}
      </div>`;
    let tag = '';
    if (excluded) {
      tag = `<span class="rp-tag" style="background:#fef2f2;color:#b91c1c">제외됨</span>`;
    } else if (submittedToday) {
      tag = `<span class="rp-tag submitted" title="${escapeHtml(new Date(r.submittedAt).toLocaleString('ko-KR'))}에 등록">✓ 오늘 답방</span>`;
    } else if (skippedToday) {
      tag = `<span class="rp-tag" style="background:#f4f4f5;color:#71717a" title="${escapeHtml(new Date(r.skippedAt).toLocaleString('ko-KR'))}">건너뜀: ${escapeHtml(r.skipReason || '댓글창 없음')}</span>`;
    } else if (latestAnswered) {
      tag = `<span class="rp-tag" style="background:#f4f4f5;color:#71717a">✓ 답방함</span>`;
    } else if (r.lastReason && (!r.submittedAt || r.attemptedAt > r.submittedAt)) {
      tag = `<span class="rp-tag" style="background:#fef2f2;color:#b91c1c">실패: ${escapeHtml(r.lastReason)}</span>`;
    } else if (r.submittedAt) {
      tag = `<span class="rp-tag" style="background:#f4f4f5;color:#71717a">${escapeHtml(daysAgoLabel(r.submittedAt))} 답방</span>`;
    } else {
      tag = `<span class="rp-tag pending">미답방</span>`;
    }
    const friendBadge = isFriendRow
      ? `<span class="rp-tag" style="background:#fef3c7; color:#92400e; font-weight:700">★ 지인</span>`
      : `<button class="vb-add-friend" type="button" title="이 사람을 지인 명단에 추가" style="padding:1px 6px; font-size:10px; background:transparent; color:#71717a; border:1px solid #d4d4d8; border-radius:4px; cursor:pointer;">+ 지인 등록</button>`;
    // "지난 스캔엔 없던 새 댓글자" 표시 — 아직 답방 안 갔고 제외도 아닌 경우.
    const newBadge = (r.isNew && !r.submittedAt && !r.excludedAt)
      ? `<span class="rp-tag" style="background:#dbeafe;color:#1d4ed8;font-weight:700" title="지난 스캔엔 없던 새 댓글자">🆕 새 댓글자</span>`
      : '';
    // 이 사람이 댓글 단 내 글 제목 — 답글을 안 달아도 "어느 댓글자에게 답방했는지" 연결.
    const srcTitles = (r.fromPosts || []).map(ln => r.fromPostTitles?.[ln]).filter(Boolean);
    const srcLabel = srcTitles.length
      ? `내 글 «${escapeHtml(srcTitles[0])}»${srcTitles.length > 1 ? ` 외 ${srcTitles.length - 1}개` : ''}에 댓글`
      : `내 글 ${r.fromPosts?.length || 0}개에 댓글`;
    // 툴팁 — 글 제목 + 그 글에 댓글 단 시각(있으면).
    const srcTitleAttr = escapeHtml((r.fromPosts || []).map(ln => {
      const t = r.fromPostTitles?.[ln];
      if (!t) return '';
      const at = fmtCommentTime(r.commentAtByPost?.[ln]);
      return at ? `${t} — ${at}` : t;
    }).filter(Boolean).join('\n'));
    // 이 사람이 내 글에 마지막으로 댓글 단 날짜·시각.
    const commentTimeStr = fmtCommentTime(r.lastCommentAt);
    const commentTimeCell = commentTimeStr
      ? `<span class="rp-tag" style="background:#f4f4f5;color:#52525b" title="이 사람이 내 글에 댓글 단 시각">🕒 ${escapeHtml(commentTimeStr)} 댓글</span>`
      : '';
    card.innerHTML = `
      <div class="rp-post-head">
        <span style="flex:0 0 auto; min-width:28px; color:#71717a; font-weight:600; font-size:11px; font-variant-numeric:tabular-nums;">${idx + 1}</span>
        <input type="checkbox" class="vb-cb" ${r.selected ? 'checked' : ''} ${(handledToday || excluded || latestAnswered) ? 'disabled' : ''} />
        <span class="rp-title" style="flex:0 0 auto; max-width:180px;">${escapeHtml(r.userName || r.blogId)}</span>
        <span style="color:#71717a; font-size:11px;">@${escapeHtml(r.blogId)}</span>
        ${friendBadge}
        ${newBadge}
        <div class="rp-meta">
          ${tag}
          ${commentTimeCell}
          <span style="color:#a1a1aa" title="${srcTitleAttr}">${srcLabel}${r.submittedCount ? ` · 답글 ${r.submittedCount}` : ''}</span>
        </div>
      </div>
      ${targetRow}
      ${submittedToday ? `
        <div class="rp-c-submitted-block">
          <div class="rp-c-submitted-label">→ ${r.submittedTextIsActual ? '실제로 전송된 답방 댓글' : '내가 보낸 답방 댓글 · 초안 기준'} (${escapeHtml(new Date(r.submittedAt).toLocaleString('ko-KR'))})</div>
          <div class="rp-c-submitted-text">${escapeHtml(r.submittedText || '')}</div>
          <div class="rp-c-actions" style="margin-top:8px;">
            ${(r.answeredLink || latest?.link) ? `<a class="rp-c-link" target="_blank" href="${escapeHtml(stripCdata(r.answeredLink || latest.link))}" title="실제로 등록된 댓글을 네이버에서 직접 확인하세요 (위 내용은 보내려던 초안이라 타이핑이 깨졌어도 그대로 보임)">네이버에서 실제 댓글 확인 ↗</a>` : ''}
          </div>
        </div>
      ` : excluded ? `
        <div class="rp-c-actions" style="margin-top:8px;">
          <button class="rp-c-unexclude" type="button">제외 해제</button>
          <span style="color:#a1a1aa; font-size:11px; margin-left:8px;">제외 시각: ${escapeHtml(new Date(r.excludedAt).toLocaleString('ko-KR'))}</span>
        </div>
      ` : latestAnswered ? `
        <div class="rp-c-submitted-block">
          <div class="rp-c-submitted-label">→ 이 최신글엔 이미 답방함 · 내가 단 시각: ${r.submittedAt ? `${escapeHtml(new Date(r.submittedAt).toLocaleString('ko-KR'))} (${escapeHtml(daysAgoLabel(r.submittedAt))})` : '기록 없음'} · 새 글 올라오면 다시 대상이 됩니다</div>
          ${r.submittedText ? `<div style="font-size:10px;color:#a1a1aa;margin-top:4px;">${r.submittedTextIsActual ? '실제로 전송된 댓글' : '초안 기준(실제 전송 내용은 아래 글에서 확인)'}</div><div class="rp-c-submitted-text">${escapeHtml(r.submittedText)}</div>` : ''}
          <div class="rp-c-actions" style="margin-top:8px;">
            <button class="rp-c-next-post" type="button" title="이 블로거의 다른 글로 바꿔서 답방">다른 글 찾기</button>
            ${latest?.link ? `<a class="rp-c-link" target="_blank" href="${escapeHtml(latest.link)}">글 열기</a>` : ''}
          </div>
        </div>
      ` : `
        <div class="rp-c-actions" style="margin-top:8px;">
          <button class="rp-c-gen" data-gtype="custom" type="button" ${!latest ? 'disabled' : ''} title="글 본문을 읽고 그 내용에 공감하는 맞춤 댓글">맞춤 댓글</button>
          <button class="rp-c-gen" data-gtype="generic" type="button" ${!latest ? 'disabled' : ''} title="글 내용과 무관한 일반 방문·안부 인사 (오늘 하루 잘 보내세요 류)">일반 인사</button>
          ${r.draft ? `<span class="rp-c-gtype" style="align-self:center;font-size:10px;color:#a1a1aa">${r.draftType === 'generic' ? '일반 인사' : '맞춤'} 초안</span>` : ''}
          <button class="rp-c-autotype" type="button" ${(text && latest) ? '' : 'disabled'}>자동 답방</button>
          <button class="rp-c-copy" type="button" ${text ? '' : 'disabled'}>복사</button>
          <button class="rp-c-next-post" type="button" title="이 블로거의 다른 최신 글로 바꿉니다 (기존 초안은 폐기)">다른 글 찾기</button>
          ${(skippedToday && r.skipReason === '이번만 제외')
            ? `<button class="rp-c-unskip" type="button" title="이번만 제외 되돌리기" style="margin-left:auto; color:#2563eb">되돌리기</button>`
            : `<button class="rp-c-skip" type="button" title="오늘 답방 대상에서만 빼기 (다음 스캔·내일 다시 등장)" style="margin-left:auto; color:#a16207">이번만 제외</button>`}
          <button class="rp-c-exclude" type="button" title="이 commenter를 목록에서 영구 제외" style="color:#b91c1c">제외</button>
          ${latest ? `<a class="rp-c-link" target="_blank" href="${escapeHtml(latest.link)}">글 열기</a>` : ''}
        </div>
        <textarea class="rp-c-draft" rows="3" placeholder="Gemini 댓글이 여기에 표시됩니다. 직접 편집 가능.">${escapeHtml(text)}</textarea>
      `}
    `;
    frag.appendChild(card);
  }
  els.list.innerHTML = '';
  els.list.appendChild(frag);
  els.list.querySelector('#vb-rotate-all')?.addEventListener('click', rotateAllSkipped);
  updateSelCount();
}

function isActionable(r) {
  return !r.excludedAt && passesCutoff(r) && !isHandledToday(r) && !isLatestAnswered(r);
}

function updateSelCount() {
  const total = Array.from(rows.values()).filter(isActionable).length;
  const sel = Array.from(rows.values()).filter(r => r.selected && isActionable(r)).length;
  els.selCount.textContent = total ? `${sel}/${total}` : '';
  // 전체 선택 체크박스는 "전체 선택/해제" 액션 토글로만 사용 — 현재 선택 상태를 반영하지 않음.
  els.selectAll.checked = false;
  els.genSel.disabled = sel === 0 || running;
  els.autoSel.disabled = sel === 0 || running;
  updateRecencyCounts();
}

// ─── 다른 글 찾기: 블로거의 RSS에서 다음 글로 순환 ───
// 한 명(row)을 다음 글로 돌리는 순수 로직 — UI(render/status) 없이 상태만 바꿈. bulk에서도 재사용.
// 성공하면 true, RSS에서 글을 못 가져오면 false.
async function rotateRowCore(r) {
  // 캐시가 충분치 않으면 한 번 더 RSS 받아옴 (최근 10개)
  if (!Array.isArray(r.recentPosts) || r.recentPosts.length < 2) {
    const posts = await fetchRecentPosts(r.blogId, 10);
    const slim = (posts || [])
      .filter(p => p?.logNo)
      .map(p => ({ logNo: p.logNo, title: p.title, link: p.link }));
    if (!slim.length) return false;
    r.recentPosts = slim;
    // 현재 latestPost 가 목록에 있으면 그 위치를 idx로 잡아 다음부터 시작
    const curIdx = r.latestPost?.logNo
      ? slim.findIndex(p => String(p.logNo) === String(r.latestPost.logNo))
      : -1;
    r.latestPostIdx = curIdx >= 0 ? curIdx : 0;
  }
  const nextIdx = ((r.latestPostIdx || 0) + 1) % r.recentPosts.length;
  r.latestPostIdx = nextIdx;
  r.latestPost = r.recentPosts[nextIdx];
  // 글이 바뀌었으니 기존 초안 폐기
  r.draft = '';
  r.edited = '';
  r.draftForLogNo = null;
  r.lastReason = null;
  // 다른 글로 돌렸으니 "건너뜀(이미 내 댓글 있음)" 상태 해제 — 새 글은 답방 대상.
  r.skippedAt = null;
  r.skipReason = null;
  return true;
}

async function rotateToNextPost(blogId, btn) {
  const r = rows.get(blogId);
  if (!r) return;
  const origLabel = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = '가져오는 중...'; }
  try {
    const ok = await rotateRowCore(r);
    if (!ok) {
      setStatus(`${r.userName || blogId}: RSS에서 글을 못 가져옴`, 'err');
      if (btn) { btn.disabled = false; btn.textContent = origLabel || '다른 글 찾기'; }
      return;
    }
    persistSoon();
    render();
    setStatus(`다른 글로 변경 — ${r.userName || blogId}: "${(r.latestPost.title || '').slice(0, 30)}"`, 'ok');
  } catch (e) {
    setStatus(`다른 글 찾기 실패: ${e.message}`, 'err');
    if (btn) { btn.disabled = false; btn.textContent = origLabel || '다른 글 찾기'; }
  }
}

// 건너뜀(이미 내 댓글 있음) 사람 전원을 한 번에 다음 글로 돌림 — 각자 미완료 답방 대상으로 재등장.
async function rotateAllSkipped() {
  const targets = Array.from(rows.values()).filter(r => !r.excludedAt && isSkipped(r));
  if (!targets.length) { setStatus('건너뜀 대상이 없습니다', ''); return; }
  const btn = els.list.querySelector('#vb-rotate-all');
  if (btn) { btn.disabled = true; btn.textContent = '다른 글 찾는 중...'; }
  let done = 0, fail = 0;
  await withConcurrency(targets, 5, async (r) => {
    try { (await rotateRowCore(r)) ? done++ : fail++; }
    catch (_) { fail++; }
    setStatus(`다른 글 찾는 중... (${done + fail}/${targets.length})`);
  });
  persistSoon();
  render();
  setStatus(`전체 다른 글로 변경 — ${done}명 완료${fail ? ` · 실패 ${fail}` : ''} · '미완료만'에서 답방하세요`, 'ok');
}

// ─── Gemini 댓글 생성 ───
// type: 'custom' = 글 본문을 읽고 맞춤 공감 댓글 / 'generic' = 본문 안 읽고 일반 방문·안부 인사.
const GEN_LABELS = { custom: '맞춤 댓글', generic: '일반 인사' };
async function generateForRow(blogId, type = 'custom') {
  const r = rows.get(blogId);
  if (!r || r.generating || !r.latestPost) return;
  // 일반 인사는 고정 문구라 AI가 필요 없다 — 키가 없어도 생성된다.
  if (!apiKey && type !== 'generic') { setStatus('Gemini API 키 미설정', 'err'); return; }
  r.generating = true;
  const card = els.list.querySelector(`.rp-post[data-blogid="${CSS.escape(blogId)}"]`);
  const btn = card?.querySelector(`.rp-c-gen[data-gtype="${type}"]`);
  if (btn) { btn.disabled = true; btn.textContent = '생성 중...'; }
  try {
    let p = null;
    let text = '';
    let ending = 'plain';
    if (type === 'generic') {
      // 일반 답방은 고정 인사 — AI를 부르지 않는다(즉시, 비용 0).
      // 완전 동일 문자열이 연속되지 않게 같은 톤의 변형을 돌려 쓴다.
      text = pickGenericVisitComment();
    } else {
      const body = await fetchPostBody(r.blogId, r.latestPost.logNo).catch(() => '');
      const excerpt = `## 제목\n${r.latestPost.title || ''}\n\n## 본문\n${(body || '').slice(0, 1800)}`;
      // styleHint(내 블로그 글 = 1인칭 맛집 후기)는 일부러 넣지 않는다.
      // 방문 댓글은 "남의 글을 읽은 방문자" 입장인데, 내 1인칭 경험담 톤을 샘플로 주면
      // 모델이 "저도 가봤어요/먹어봤어요"처럼 안 한 경험을 지어낸다.
      // 대신 하레가 남의 글에 실제로 단 댓글(방문자 시점)을 말투 샘플로 준다.
      ending = pickVisitEnding();
      p = buildVisitComment({ postExcerpt: excerpt, voiceSamples: await getVisitVoiceSamples().catch(() => []), ending });
    }
    if (!text) {
      // flash-lite는 샘플 문장을 주제와 상관없이 베끼는 일이 잦아(다운펌 글에 "마시고 싶다") 이웃 새글 탭처럼 flash를 쓴다.
      text = polishVisitComment(await generate({ apiKey, model: 'gemini-2.5-flash', system: p.system, user: p.user, temperature: 0.85, disableThinking: true }), ending);
    }
    r.draft = text;
    r.edited = '';
    r.draftForLogNo = r.latestPost.logNo;   // 이 초안이 어느 글 기준인지 기록 — 글 바뀌면 폐기 근거.
    r.draftType = type;                     // 어떤 유형으로 생성했는지 표시용.
    persistSoon();
    const ta = card?.querySelector('.rp-c-draft');
    if (ta) ta.value = text;
    const auto = card?.querySelector('.rp-c-autotype');
    const copy = card?.querySelector('.rp-c-copy');
    if (auto) auto.disabled = false;
    if (copy) copy.disabled = false;
  } catch (e) {
    console.error(e);
    setStatus(`생성 실패 (${r.userName || blogId}): ${e.message}`, 'err');
  } finally {
    r.generating = false;
    if (btn) { btn.disabled = false; btn.textContent = GEN_LABELS[type] || '생성'; }
  }
}

// ─── 자동 답방 (1명) ───
async function openPostTab(url) {
  return new Promise(resolve => {
    chrome.tabs.create({ url, active: true }, (tab) => {
      const tid = tab.id;
      const onUpd = (id, info) => {
        if (id !== tid) return;
        if (info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(onUpd);
          setTimeout(() => resolve(tab), 1500);
        }
      };
      chrome.tabs.onUpdated.addListener(onUpd);
      setTimeout(() => { chrome.tabs.onUpdated.removeListener(onUpd); resolve(tab); }, 12000);
    });
  });
}

// executeScript가 "Frame with ID 0 was removed" 등으로 던지는 건, 답방 글 페이지가
// (blog.naver.com PostView 프레임 스왑·리다이렉트로) 주입 도중 갈아엎여서다. 실제 실패가
// 아니라 타이밍 문제 → 탭이 다시 안정될 때까지 기다렸다 재시도한다.
const TRANSIENT_INJECT_RE = /Frame with ID .* was removed|frame was removed|No frame with (?:id|ID)|No tab with id|tab was closed|Cannot access|Tabs cannot be edited|Receiving end does not exist|Target closed/i;
async function execTypeWithRetry(tabId, text, cfg, tries = 3, watch = null) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    // 삭제 alert의 "확인"을 누르면 탭이 최신글로 갈아탄다. 그 상태로 재시도하면
    // 엉뚱한 글에 댓글이 달리므로, 매 시도 전에 대상 글 위인지 다시 본다.
    const off = watch?.left?.() || (await assertTabOnPost(tabId, watch?.expectLogNo).then(v => v.ok ? null : v));
    if (off) return { offPost: off };
    if (i > 0) {
      // 프레임 재로딩 대기 — complete 될 때까지(최대 15s) 기다렸다 살짝 더.
      await waitTabComplete(tabId).catch(() => {});
      await new Promise(res => setTimeout(res, 1200));
    }
    try {
      // 프레임이 새로 로드되면 훅도 날아가므로 매 시도마다 재주입(실패 무시).
      try {
        await chrome.scripting.executeScript({
          target: { tabId, allFrames: true }, world: 'MAIN', func: installDialogHookPageScript,
        });
      } catch (_) {}
      const results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true }, func: autoTypeMainCommentPageScript, args: [text, cfg],
      });
      const offAfter = watch?.left?.();
      if (offAfter) return { offPost: offAfter, results };
      return { results };
    } catch (e) {
      lastErr = e;
      if (!TRANSIENT_INJECT_RE.test(String(e?.message || e)) || i === tries - 1) throw e;
    }
  }
  throw lastErr;
}

async function autoVisitOne(blogId, opts = {}) {
  const r = rows.get(blogId);
  if (!r || !r.latestPost) return { ok: false, reason: 'no-latest' };
  const text = (r.edited || r.draft || '').trim();
  if (!text) return { ok: false, reason: 'no-draft' };

  const cleanLink = String(r.latestPost.link || '').replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
  // logNo가 비면 삭제 검사(URL·제목)가 통째로 생략돼 엉뚱한 글에 댓글이 달린다 → 링크에서 뽑아 보강.
  const curLogNo = r.latestPost.logNo
    || (cleanLink.match(/[?&]logNo=(\d+)/i) || cleanLink.match(/blog\.naver\.com\/[^/?#]+\/(\d{6,})/i) || [])[1]
    || '';
  // ⭐ 최종 안전장치: 초안이 다른 글(logNo) 기준인데 최신글이 바뀐 경우 — 절대 그대로 등록하지 않는다.
  //    (조회 사이 새 글 발행 등으로 초안↔최신글이 어긋난 상태. 글과 안 맞는 답방 사고 방지.)
  if (r.draftForLogNo && curLogNo && String(r.draftForLogNo) !== String(curLogNo)) {
    r.draft = '';
    r.edited = '';
    r.draftForLogNo = null;
    r.lastReason = '초안이 이전 글 기준 — 다시 생성 필요';
    persistSoon();
    return { ok: false, reason: 'draft-stale' };
  }
  // 이미 이 글에 답방한 적 있으면(logNo 우선, 링크 폴백) 탭도 열지 않고 즉시 스킵 — 중복 댓글 방지.
  const alreadyThis = (curLogNo && r.answeredLogNo && String(curLogNo) === String(r.answeredLogNo))
                   || (cleanLink && r.answeredLink === cleanLink);
  if (alreadyThis) {
    r.skippedAt = Date.now();
    r.skipReason = '이미 답방한 글';
    r.lastReason = null;
    persistSoon();
    return { ok: false, skipped: true, reason: 'already-answered' };
  }
  const tab = await openPostTab(cleanLink);
  if (!tab?.id) return { ok: false, reason: 'tab-open-fail' };
  runningTabId = tab.id;
  const speedPreset = SPEED_PRESETS[els.speed.value] || SPEED_PRESETS.normal;
  const cfg = { ...speedPreset, submit: true, scrollMode: 'instant', expectLogNo: curLogNo || '' };
  // ⭐ 타이핑 시작 전 2중 확인 — 엉뚱한 글에 댓글이 달리는 사고 방지.
  //   (1) 탭 URL: 대상 글이 삭제되면 네이버가 alert 후 /PostList.naver(=최신글 본문 + 댓글창)로 갈아탄다.
  //   (2) 글 제목: 삭제된 글의 og:title은 글 제목이 아니라 "블로그이름 : 네이버 블로그"로 온다.
  //       제목까지 대조하면 URL만으로 못 잡는 경우도 걸러진다.
  //   둘 다 확장 쪽에서 판정한다 — 페이지 스크립트 안에서 하면 allFrames 주입 탓에
  //   프레임마다 결과가 달라 정상 글을 막는 사고가 난다(2026-09-13 경험).
  const onPost = await assertTabOnPost(tab.id, curLogNo || null);
  if (!onPost.ok) {
    console.warn('[visitback] 대상 글 아님(URL) — 등록 중단', onPost);
    try { await chrome.tabs.remove(tab.id); } catch (_) {}
    runningTabId = null;
    // 왜 막혔는지 카드에 남긴다 — 오탐이면 URL을 보고 바로 알 수 있게.
    r.skippedAt = Date.now();
    r.skipReason = `대상 글 아님(${onPost.reason}) — ${String(onPost.url || '').slice(0, 90)}`;
    r.lastReason = null;
    persistSoon();
    return { ok: false, skipped: true, reason: 'post-deleted', detail: onPost };
  }
  const titleCheck = await verifyPostTitle({
    blogId: cleanLink.match(/blog\.naver\.com\/([^/?#]+)\//)?.[1] || blogId,
    logNo: curLogNo || null,
    expectTitle: r.latestPost?.title || '',
  });
  if (!titleCheck.ok) {
    console.warn('[visitback] 대상 글 아님(제목) — 등록 중단', titleCheck);
    try { await chrome.tabs.remove(tab.id); } catch (_) {}
    runningTabId = null;
    r.skippedAt = Date.now();
    r.skipReason = titleCheck.reason === 'title-mismatch'
      ? `제목 불일치 — 페이지: "${String(titleCheck.title || '').slice(0, 40)}" / 기대: "${String(titleCheck.expect || '').slice(0, 40)}"`
      : `삭제·비공개 글로 보임 — 제목이 "${String(titleCheck.title || '').slice(0, 40)}"`;
    r.lastReason = null;
    persistSoon();
    return {
      ok: false, skipped: true,
      reason: titleCheck.reason === 'title-mismatch' ? 'title-mismatch' : 'post-deleted',
      detail: titleCheck,
    };
  }

  // 삭제 alert의 "확인"을 누르는 순간 탭이 최신글로 갈아탄다 → 그때 타이핑을 즉시 끊는다.
  const watch = watchTabOffPost(tab.id, curLogNo || null, () => {
    chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true }, func: autoTypeAbortPageScript,
    }).catch(() => {});
  });

  // 댓글 타이핑을 좀 더 천천히 (사람처럼)
  for (const k of ['minMs', 'maxMs', 'jamoMinMs', 'jamoMaxMs']) {
    if (cfg[k]) cfg[k] = Math.round(cfg[k] * 1.4);
  }
  try {
    // 다이얼로그 후킹 주입 + 타이핑 실행 — 프레임이 갈아엎여도 재시도로 살림.
    const exec = await execTypeWithRetry(tab.id, text, cfg, 3, watch);
    if (exec.offPost) {
      // 타이핑 도중/직전에 대상 글을 벗어났다 = 삭제된 글. 등록하지 않고 다음 사람으로.
      console.warn('[visitback] 대상 글 이탈 — 등록 중단', exec.offPost);
      r.skippedAt = Date.now();
      r.skipReason = '대상 글 삭제됨';
      r.lastReason = null;
      persistSoon();
      return { ok: false, skipped: true, reason: 'post-deleted', detail: exec.offPost };
    }
    const results = exec.results || [];
    // 댓글창이 열린 프레임 주소가 대상 글이 아님 — 탭 주소는 그대로인데 안쪽 프레임만
    // 최신글(PostList)로 갈아탄 경우. 탭 감시로는 못 잡는다.
    const offFrame = results.find(x => x.result?.offPost);
    if (offFrame) {
      console.warn('[visitback] 댓글창 프레임이 대상 글 아님 — 등록 중단', offFrame.result);
      r.skippedAt = Date.now();
      r.skipReason = `대상 글 삭제됨 — ${String(offFrame.result?.url || '').slice(0, 90)}`;
      r.lastReason = null;
      persistSoon();
      return { ok: false, skipped: true, reason: 'post-deleted', detail: offFrame.result };
    }
    const ok = results.find(x => x.result?.ok);
    // 네이버 제한(분당/일일/도배) 감지 — 헛등록 막고 호출부에서 백오프하게 신호.
    const limited = results.find(x => x.result?.limited);
    if (limited) {
      r.attemptedAt = Date.now();
      r.lastReason = '네이버 제한 — 잠시 후 재시도';
      persistSoon();
      return { ok: false, limited: true, hardLimit: !!limited.result?.hardLimit, reason: 'rate-limited', limitMsg: limited.result?.limitMsg || '' };
    }
    // 프레임마다 같은 reason을 뱉어 길게 늘어지는 걸 막기 위해 dedupe.
    // 그리고 'comments-area-not-opened' 같은 "프레임에 폼이 없어서" 사유는 우선순위 낮춤 —
    // 메인 프레임에서 실제 시도하다 실패한 사유(main-comment-form-not-found 등)를 먼저 보이게.
    const allReasons = [...new Set(results.map(x => x.result?.reason).filter(Boolean))];
    const meaningful = allReasons.filter(r => r !== 'comments-area-not-opened');
    const reason = (meaningful[0] || allReasons[0] || 'unknown');
    r.attemptedAt = Date.now();
    if (ok?.result?.submitted) {
      r.submittedAt = Date.now();
      // 실제 입력창에 들어간 내용(= 네이버에 그대로 올라가는 것)을 우선 기록. 타이핑이
      // 깨졌으면 그 깨진 내용이 그대로 남아 사고를 바로 확인 가능. 캡처 실패 시에만 초안 폴백.
      const actual = (typeof ok?.result?.content === 'string' && ok.result.content.trim()) ? ok.result.content : null;
      r.submittedText = actual || text;
      r.submittedTextIsActual = !!actual;   // true=실제 전송본, false=초안(옛 기록/캡처실패)
      r.answeredLink = cleanLink;
      r.answeredLogNo = curLogNo || null;
      r.lastReason = null;
      r.skippedAt = null;
      r.skipReason = null;
      persistSoon();
      learnVoiceFromEdit(r.latestPost?.title, r.draft, r.edited);
      return { ok: true };
    }
    // 이 글에 이미 내 댓글이 있다 → 등록하지 않고 "답방한 글"로 기록. 다음부터 탭도 안 연다.
    const alreadyMine = results.some(x => x.result?.alreadyMine);
    if (alreadyMine) {
      r.answeredLink = cleanLink;
      r.answeredLogNo = curLogNo || null;
      r.skippedAt = Date.now();
      r.skipReason = '이미 내 댓글 있음';
      r.lastReason = null;
      persistSoon();
      return { ok: false, skipped: true, reason: 'already-mine' };
    }
    // 모든 프레임이 'comments-area-not-opened'만 뱉었다 → 이 글에는 댓글창 자체가 없다고 판단.
    // 실패로 누적하지 않고 "오늘은 건너뜀"으로 마킹해 다음 대상으로 진행.
    const allNoComments = allReasons.length === 1 && allReasons[0] === 'comments-area-not-opened';
    if (allNoComments) {
      r.skippedAt = Date.now();
      r.skipReason = '댓글창 없음';
      r.lastReason = null;
      persistSoon();
      return { ok: false, skipped: true, reason: 'no-comment-area' };
    }
    r.lastReason = ok?.result?.reason || reason;
    // 등록까지 못 간 경우엔 프레임별 결과를 전부 남긴다. "댓글은 써졌는데 등록이 안 눌렸다"
    // 류의 문제는 어느 프레임이 무슨 사유를 뱉었는지 봐야 원인이 잡힌다.
    console.warn('[visitback] 등록 실패 — 프레임별 결과',
      { blogId, expectLogNo: curLogNo, reason: r.lastReason },
      results.map((x) => x.result));
    persistSoon();
    return { ok: false, reason: r.lastReason };
  } catch (e) {
    const msg = String(e?.message || e);
    // 프레임 스왑/리다이렉트로 재시도까지 실패한 경우 — 원문 에러 대신 이해되는 문구로.
    const transient = TRANSIENT_INJECT_RE.test(msg);
    r.lastReason = transient ? '페이지가 새로고침돼 실패 — 다시 시도하세요' : msg;
    persistSoon();
    return { ok: false, reason: r.lastReason, retriable: transient };
  } finally {
    watch.stop();
    // 답방 후 탭 닫기 (옵션) — 등록 결과를 눈으로 확인할 수 있게 10초 두고 닫는다.
    //   ⚠️ 이 패널 탭은 답방 탭에 포커스를 뺏겨 백그라운드가 되면 setTimeout이 조여져
    //   (throttling) 대기가 수십 초~몇 분이 된다. 그래서 대기는 조여지지 않는 "포커스된
    //   답방 탭 안"에서 재우고(executeScript의 promise는 이벤트로 깨어나 throttling 무관),
    //   그게 끝나면 패널에서 탭을 닫는다.
    if (opts.closeTab && tab?.id) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => new Promise(r => setTimeout(r, 10000)),
        });
      } catch (_) { /* 탭이 이미 닫혔거나 주입 실패 — 그냥 닫기로 진행 */ }
      try { await chrome.tabs.remove(tab.id); } catch (_) {}
    }
    runningTabId = null;
  }
}

// ─── 배치 ───
function humanGapMs() {
  // 사용자가 고정 지연을 골랐으면 그 값(±2초 흔들기)을 쓰고, '기본'이면 속도별 랜덤 범위.
  const fixed = parseInt(els.gap?.value, 10);
  if (Number.isFinite(fixed) && fixed > 0) return fixed + Math.floor(Math.random() * 2000);
  const mode = els.speed.value || 'normal';
  const ranges = { slow: [5500, 12000], normal: [4000, 9000], fast: [2200, 5000] };
  const [lo, hi] = ranges[mode] || ranges.normal;
  return lo + Math.floor(Math.random() * (hi - lo));
}

// running이 false가 되면 즉시 깨어나는 대기 — 중지 버튼 반응성 확보.
function interruptibleWait(ms) {
  return new Promise(resolve => {
    const step = 200;
    let elapsed = 0;
    const tick = () => {
      if (!running || elapsed >= ms) return resolve();
      elapsed += step;
      setTimeout(tick, step);
    };
    setTimeout(tick, step);
  });
}

// ─── 백그라운드 일시정지 ───
// 다른 앱/창으로 전환해 Chrome 창이 가려지면(macOS occlusion·최소화) 이 패널과
// 답방 탭이 모두 hidden 상태가 되고, Chrome이 백그라운드 타이머를 분당 1회 수준으로
// 조인다. 그러면 한 글자씩 치는 타자가 사실상 멈춰 댓글이 반쯤 입력된 채 정지할 수 있다.
// 그래서 "대상과 대상 사이"에서 화면이 다시 보일 때까지 대기했다가 자동 재개한다.
// (event 기반이라 setTimeout과 달리 백그라운드에서도 복귀 즉시 깨어난다.)
function isHidden() { return document.hidden === true; }
function waitUntilVisible() {
  if (!isHidden()) return Promise.resolve();
  return new Promise(resolve => {
    const onVis = () => {
      if (!document.hidden) {
        document.removeEventListener('visibilitychange', onVis);
        resolve();
      }
    };
    document.addEventListener('visibilitychange', onVis);
  });
}

async function runBatchGenerate() {
  const targets = orderedRows().filter(r => r.selected && isActionable(r) && r.latestPost);
  if (!targets.length) return;
  const type = els.genType?.value === 'generic' ? 'generic' : 'custom';
  const typeLabel = GEN_LABELS[type];
  running = true;
  els.stop.hidden = false;
  updateSelCount();
  setStatus(`${typeLabel} 생성 ${targets.length}건...`);
  try {
    let i = 0;
    await withConcurrency(targets, 4, async (r) => {
      if (!running) return;   // 중지 시 남은 생성 건 건너뜀
      await generateForRow(r.blogId, type);
      i++;
      setStatus(`${typeLabel} 생성 (${i}/${targets.length})`);
    });
    setStatus(running ? `${typeLabel} 생성 완료 (${targets.length})` : `${typeLabel} 생성 중지됨 (${i}/${targets.length})`, running ? 'ok' : '');
    render();
  } finally {
    running = false;
    els.stop.hidden = true;
    updateSelCount();
  }
}

async function runBatchAutoVisit() {
  const targets = orderedRows().filter(r => r.selected && isActionable(r) && r.latestPost && (r.edited || r.draft));
  if (!targets.length) { setStatus('생성된 댓글 초안이 있는 선택 항목이 없음', 'err'); return; }
  if (!(await confirmDialog(`${targets.length}명에게 차례로 답방 댓글을 자동 등록합니다.\n글마다 새 탭 열림 → 스크롤 → 댓글 입력 → 등록 → 다음.\n취소: 상단 "중지" 버튼.`, { okText: '자동 답방' }))) return;

  running = true;
  els.stop.hidden = false;
  updateSelCount();
  const { chunkSize, cooldownMin } = await getBatchPacing();
  let done = 0, failed = 0, skipped = 0, limitStop = false;
  let backoffStreak = 0;   // 연속 제한 횟수 — 너무 자주 막히면 중단
  let sinceRest = 0;       // 마지막 휴식 이후 등록한 수
  try {
    for (let i = 0; i < targets.length; i++) {
      if (!running) break;   // 중지 버튼 → 다음 대상으로 넘어가지 않음
      // 백그라운드(창 가려짐)면 새 대상을 시작하지 않고 화면 복귀까지 대기 —
      // 타자가 멈춰 댓글이 반쯤 입력된 채 정지하는 사고를 막는다.
      if (isHidden()) {
        setStatus(`⏸ 일시정지 — 브라우저가 백그라운드입니다. 화면으로 돌아오면 자동 재개 (${i + 1}/${targets.length} 대기 중)`, '');
        await waitUntilVisible();
        if (!running) break;
        setStatus(`▶ 재개 — 자동 답방 계속 (${i + 1}/${targets.length})`, 'ok');
      }
      const r = targets[i];
      setStatus(`자동 답방 (${i + 1}/${targets.length}) — ${r.userName || r.blogId} · 이번 ${done}건`);
      const res = await autoVisitOne(r.blogId, { closeTab: true });
      // 하드 한도(하루/총량 도달) → 백오프해도 안 풀리므로 즉시 중단.
      if (res.limited && res.hardLimit) { limitStop = 'hard'; break; }
      // 일시적 제한 → 백오프 후 같은 대상 재시도(같은 i 유지).
      if (res.limited) {
        backoffStreak++;
        if (backoffStreak > 3) { limitStop = 'repeat'; break; }   // 백오프해도 계속 막히면 중단
        const waitMs = 60000 + backoffStreak * 30000;   // 90s → 120s → 150s
        const until = Date.now() + waitMs;
        while (running && Date.now() < until) {
          const left = Math.ceil((until - Date.now()) / 1000);
          setStatus(`네이버 제한 감지 — ${left}s 대기 후 재시도 (${i + 1}/${targets.length})`, 'err');
          await interruptibleWait(1000);
        }
        if (!running) break;
        i--;            // 같은 대상 다시 시도
        continue;
      }
      backoffStreak = 0;
      if (res.ok) { done++; sinceRest++; }
      else if (res.skipped) skipped++;
      else failed++;
      render();
      if (!running) break;
      // 묶음 휴식 — chunkSize개 등록할 때마다 cooldownMin분 쉬어 단기 제한 회피.
      if (chunkSize > 0 && sinceRest >= chunkSize && i < targets.length - 1) {
        const until = Date.now() + cooldownMin * 60000;
        while (running && Date.now() < until) {
          const left = Math.ceil((until - Date.now()) / 1000);
          setStatus(`${done}개 등록 후 휴식 — ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} 후 재개`, '');
          await interruptibleWait(1000);
        }
        sinceRest = 0;
        if (!running) break;
      }
      if (i < targets.length - 1) {
        setStatus(`(${i + 1}/${targets.length}) 다음까지 잠시 대기...`);
        await interruptibleWait(humanGapMs());
      }
    }
    const skipMsg = skipped ? ` / 건너뜀 ${skipped}` : '';
    const head = limitStop === 'hard' ? '네이버 하루 한도 도달 — 자동 정지 (내일 다시 시도하세요)'
               : limitStop === 'repeat' ? '네이버 제한 반복 — 자동 정지 (잠시 후 다시 시도하세요)'
               : running ? '자동 답방 완료' : '자동 답방 중지됨';
    setStatus(`${head} — 성공 ${done} / 실패 ${failed}${skipMsg}`, (running && !limitStop && failed === 0) ? 'ok' : '');
  } finally {
    running = false;
    els.stop.hidden = true;
    updateSelCount();
  }
}

// ─── 이벤트 ───
function syncModeUI() {
  els.scanNWrap.hidden = els.mode.value !== 'B';
}
els.mode.addEventListener('change', syncModeUI);
syncModeUI();

els.load.addEventListener('click', loadCommenters);

// 댓글 컷오프 — 이 시각 이후 댓글자만. localStorage에 보존.
els.cutoff?.addEventListener('change', () => {
  const v = els.cutoff.value;
  const ms = v ? new Date(v).getTime() : NaN;
  if (Number.isFinite(ms) && ms > 0) {
    commentCutoff = ms;
    localStorage.setItem('vb_comment_cutoff', String(ms));
    setStatus(`컷오프 적용 — ${fmtCommentTime(ms)} 이후 댓글자만 표시 · 시각 미상인 예전 목록은 숨김 (조회로 다시 채워짐)`, 'ok');
  } else {
    commentCutoff = null;
    localStorage.removeItem('vb_comment_cutoff');
    setStatus('컷오프 해제 — 전체 표시', '');
  }
  render();
});
els.cutoffClear?.addEventListener('click', () => {
  commentCutoff = null;
  localStorage.removeItem('vb_comment_cutoff');
  syncCutoffInput();
  setStatus('컷오프 해제 — 전체 표시', '');
  render();
});
// "↑ 이 이후로" — 조회된 최신 댓글 '다음 분'으로 컷오프를 옮김 → 다음 조회부턴 새 댓글만.
els.cutoffUseLatest?.addEventListener('click', () => {
  const latest = latestCommentAtInRows();
  if (!latest) { setStatus('조회된 댓글 시각이 없습니다 — 먼저 조회하세요', 'err'); return; }
  const nextMinute = Math.ceil((latest + 1) / 60000) * 60000;   // 최신 댓글의 다음 분 경계
  commentCutoff = nextMinute;
  localStorage.setItem('vb_comment_cutoff', String(nextMinute));
  syncCutoffInput();
  setStatus(`컷오프를 ${fmtCommentTime(nextMinute)} 이후로 옮김 — 다음 "조회"부터 새 댓글만 잡혀요`, 'ok');
  render();
});

els.list.addEventListener('click', async (e) => {
  const t = e.target;
  const card = t.closest('.rp-post');
  if (!card) return;
  const blogId = card.dataset.blogid;
  const r = rows.get(blogId);
  if (!r) return;

  if (t.classList.contains('vb-cb')) {
    r.selected = t.checked;
    updateSelCount();
  } else if (t.classList.contains('vb-add-friend')) {
    try {
      await addFriend({ blogId: r.blogId, nickname: r.userName || '', memo: '' });
      setStatus(`"${r.userName || r.blogId}" 지인으로 추가됨`, 'ok');
      // subscribeFriendsMatcher onChange → 자동 re-render
    } catch (err) { setStatus(`지인 추가 실패: ${err.message}`, 'err'); }
  } else if (t.classList.contains('rp-c-gen')) {
    await generateForRow(blogId, t.dataset.gtype || 'custom');
    render();
  } else if (t.classList.contains('rp-c-copy')) {
    const ta = card.querySelector('.rp-c-draft');
    const text = (ta?.value || '').trim();
    if (!text) return;
    try { await navigator.clipboard.writeText(text); setStatus('복사됨', 'ok'); }
    catch (err) { setStatus(`복사 실패: ${err.message}`, 'err'); }
  } else if (t.classList.contains('rp-c-next-post')) {
    await rotateToNextPost(blogId, t);
  } else if (t.classList.contains('rp-c-exclude')) {
    if (!(await confirmDialog(`${r.userName || blogId} 을(를) 답방 목록에서 영구 제외합니다.\n나중에 카드에서 "제외 해제"로 되돌릴 수 있어요.`, { danger: true, okText: '제외' }))) return;
    r.excludedAt = Date.now();
    r.selected = false;
    persistSoon();
    render();
    setStatus(`제외됨 — ${r.userName || blogId}`, '');
  } else if (t.classList.contains('rp-c-unexclude')) {
    r.excludedAt = null;
    persistSoon();
    render();
    setStatus(`제외 해제 — ${r.userName || blogId}`, 'ok');
  } else if (t.classList.contains('rp-c-skip')) {
    // 이번만 제외 — 오늘 답방 대상에서만 뺀다(영구 제외 아님). 다음 스캔·내일 다시 등장.
    r.skippedAt = Date.now();
    r.skipReason = '이번만 제외';
    r.selected = false;
    persistSoon();
    render();
    setStatus(`이번만 제외 — ${r.userName || blogId} (다음에 다시 나와요)`, '');
  } else if (t.classList.contains('rp-c-unskip')) {
    r.skippedAt = null;
    r.skipReason = null;
    persistSoon();
    render();
    setStatus(`되돌림 — ${r.userName || blogId}`, 'ok');
  } else if (t.classList.contains('rp-c-autotype')) {
    if (running) { setStatus('이미 실행 중', 'err'); return; }
    const ta = card.querySelector('.rp-c-draft');
    const text = (ta?.value || '').trim();
    if (!text) { setStatus('댓글이 비어있음', 'err'); return; }
    r.edited = text;
    running = true; els.stop.hidden = false; updateSelCount();
    setStatus(`자동 답방 중 — ${r.userName || blogId}`);
    try {
      const res = await autoVisitOne(blogId);
      const skipLabel = res.reason === 'post-deleted' ? '대상 글 삭제됨'
                      : res.reason === 'title-mismatch' ? '글 제목이 달라요 — 다시 조회하세요'
                      : res.reason === 'already-mine' ? '이미 내 댓글 있음'
                      : res.reason === 'already-answered' ? '이미 답방한 글'
                      : '댓글창 없음';
      const msg = res.ok ? `완료 — ${r.userName || blogId}`
                 : res.limited ? `네이버 제한 — 잠시 후 다시 시도하세요${res.limitMsg ? ` (${res.limitMsg})` : ''}`
                 : res.skipped ? `건너뜀 — ${r.userName || blogId} (${skipLabel})`
                 : `실패: ${res.reason}`;
      setStatus(msg, res.ok ? 'ok' : res.skipped ? '' : 'err');
      render();
    } finally {
      running = false; els.stop.hidden = true; updateSelCount();
    }
  }
});

els.list.addEventListener('input', (e) => {
  const ta = e.target.closest?.('.rp-c-draft');
  if (!ta) return;
  const card = ta.closest('.rp-post');
  if (!card) return;
  const r = rows.get(card.dataset.blogid);
  if (!r) return;
  r.edited = ta.value;
  // 직접 입력한 초안도 현재 글에 묶어 둔다 — 다른 글로 바뀌면 폐기·차단 대상이 되도록.
  if (ta.value.trim() && r.latestPost?.logNo && !r.draftForLogNo) r.draftForLogNo = r.latestPost.logNo;
  const auto = card.querySelector('.rp-c-autotype');
  const copy = card.querySelector('.rp-c-copy');
  const filled = !!ta.value.trim();
  if (auto) auto.disabled = !filled || !r.latestPost;
  if (copy) copy.disabled = !filled;
  persistSoon();
});

els.selectAll.addEventListener('change', () => {
  const want = els.selectAll.checked;
  // 현재 필터(미완료/미답방 등)로 보이는 항목만 선택 — "미답방만 선택" 등이 가능하도록.
  const visible = new Set(visibleRows());
  for (const r of rows.values()) {
    if (visible.has(r) && isActionable(r)) r.selected = want;
  }
  render();
});

// 범위 체크 — 현재 보이는(filter 적용 후) 카드 인덱스 기준 from~to만 체크
els.rangePick.addEventListener('click', () => {
  const list = visibleRows();
  if (!list.length) { setStatus('표시 중인 카드가 없음', 'err'); return; }
  const rawFrom = els.rangeFrom.value.trim();
  const rawTo = els.rangeTo.value.trim();
  if (!rawFrom || !rawTo) {
    setStatus(`시작/끝 번호를 모두 입력하세요 (1 ~ ${list.length} 범위)`, 'err');
    return;
  }
  const from = Math.max(1, Number(rawFrom));
  const to = Math.min(list.length, Number(rawTo));
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) {
    setStatus(`범위가 잘못됨 (${rawFrom} ~ ${rawTo})`, 'err');
    return;
  }
  // 새 범위 선택 → 기존 선택은 모두 해제
  for (const r of rows.values()) r.selected = false;
  let n = 0;
  for (let i = from - 1; i <= to - 1 && i < list.length; i++) {
    const r = list[i];
    if (!isActionable(r)) continue;
    r.selected = true; n++;
  }
  setStatus(`${from}~${to}번 중 ${n}명 선택 — 이제 "선택 Gemini 생성" → "선택 자동 답방" 진행`, n > 0 ? 'ok' : 'err');
  render();
});

els.rangeClear.addEventListener('click', () => {
  for (const r of rows.values()) r.selected = false;
  els.rangeFrom.value = '';
  els.rangeTo.value = '';
  setStatus('선택 해제', '');
  render();
});

els.filterGroup?.addEventListener('click', (e) => {
  const btn = e.target.closest('.rp-filter-btn');
  if (!btn) return;
  currentFilter = btn.dataset.filter;
  els.filterGroup.querySelectorAll('.rp-filter-btn').forEach(b => b.classList.toggle('active', b === btn));
  render();
});

els.recencyGroup?.addEventListener('click', (e) => {
  const btn = e.target.closest('.rp-filter-btn');
  if (!btn) return;
  recencyFilter = btn.dataset.recency;
  els.recencyGroup.querySelectorAll('.rp-filter-btn').forEach(b => b.classList.toggle('active', b === btn));
  render();
});

els.genSel.addEventListener('click', runBatchGenerate);
els.autoSel.addEventListener('click', runBatchAutoVisit);

els.stop.addEventListener('click', async () => {
  // 1) 배치 루프 중단 플래그 — 다음 대상으로 넘어가지 않게.
  running = false;
  setStatus('중지 요청됨 — 진행 중인 작업 마무리 후 정지합니다', '');
  // 2) 현재 타이핑 중인 탭이 있으면 즉시 중단 신호.
  if (runningTabId) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: runningTabId, allFrames: true },
        func: autoTypeAbortPageScript,
      });
    } catch (e) { console.warn('abort fail', e); }
  }
});

els.reset.addEventListener('click', async () => {
  if (!(await confirmDialog('불러온 이웃 답방 목록을 모두 삭제합니다.\n\n· 답글 탭 데이터는 유지됨\n· 컷오프 시각도 유지됨 (지우려면 컷오프 옆 "시각 리셋" 버튼)', { danger: true, okText: '삭제' }))) return;
  await clearVisitStore();
  rows.clear();
  // commentCutoff / localStorage 'vb_comment_cutoff' 는 일부러 건드리지 않음 — 시각은 기억.
  setStatus(commentCutoff ? `리셋 완료 — 컷오프(${fmtCommentTime(commentCutoff)} 이후) 유지됨` : '리셋 완료', 'ok');
  render();
});
