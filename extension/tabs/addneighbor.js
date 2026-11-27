// 이웃 추가 탭 — 글 URL → 댓글자 수집 → 목록 표시.
// 각 댓글자의 "최신 게시글"을 RSS로 찾아 Gemini 댓글 생성 → 검토/수정 → 자동 댓글 등록.
// (이웃 새글 탭과 동일한 댓글 기계를 사용 — 선택 일괄 처리/묶음 휴식/네이버 제한 대응 포함)
// 이웃 신청: BuddyAddForm 탭을 열고 폼 스크립트 주입(서로이웃 라디오 → 메시지 → 신청)으로 자동 제출.
//   막히면(blocked/no-form) 기존 수동 1클릭 흐름(폼 열기 + 메시지 복사 + 완료 표시)으로 폴백.
// 받은 신청: 관리 페이지(admin.blog.naver.com) 탭을 스크랩해 목록을 보여주고 전체/개별 수락.

import {
  getSettings,
  getAddNeighborStore, setAddNeighborStore, clearAddNeighborStore,
  getAddNeighborMessage, setAddNeighborMessage,
  getAddNeighborDailyCount, bumpAddNeighborDailyCount,
  getAddNeighborRecvUrl, setAddNeighborRecvUrl,
  listStyleSamples,
  getBatchPacing,
} from '../lib/settings.js';
import {
  BLOG_HOME_URL,
  addNeighborFormGenericPageScript,
  locateAddBuddyButtonPageScript,
  scrapeReceivedRequestsPageScript,
  acceptReceivedRequestPageScript,
} from '../lib/add-neighbor.js';
import { scrapeCommentsPageScript } from '../lib/comment-scrape.js';
import { confirmDialog } from '../lib/ui-dialog.js';
import {
  SPEED_PRESETS,
  autoTypeMainCommentPageScript,
  assertTabOnPost,
  autoTypeAbortPageScript,
  installDialogHookPageScript,
} from '../lib/auto-type.js';
import { verifyPostTitle } from '../lib/naver-search.js';
import { fetchRecentPosts, fetchPostBody, postViewUrl } from '../lib/naver-scrape.js';
import { generate } from '../lib/gemini.js';
import { buildVisitComment } from '../lib/prompts.js';

const $ = (id) => document.getElementById(id);
const els = {
  url: $('an-url'),
  load: $('an-load'),
  message: $('an-message'),
  copyMsg: $('an-copy-msg'),
  reset: $('an-reset'),
  status: $('an-status'),
  list: $('an-list'),
  filterGroup: document.querySelector('.rp-filter-group'),
  selectAll: $('an-select-all'),
  selCount: $('an-sel-count'),
  rangeFrom: $('an-range-from'),
  rangeTo: $('an-range-to'),
  rangePick: $('an-range-pick'),
  rangeClear: $('an-range-clear'),
  genSel: $('an-gen-sel'),
  autoSel: $('an-auto-sel'),
  speed: $('an-speed'),
  dwell: $('an-dwell'),
  stop: $('an-stop'),
  reqSel: $('an-req-sel'),
  reqCap: $('an-req-cap'),
  reqToday: $('an-req-today'),
  reqDelay: $('an-req-delay'),
  recvLoad: $('an-recv-load'),
  recvAcceptAll: $('an-recv-accept-all'),
  recvStatus: $('an-recv-status'),
  recvList: $('an-recv-list'),
  diag: $('an-diag'),
};

// 자동 신청 진단 — 경로별 결과·프레임별 상태·폼 구조를 칸에 적는다 (클립보드는 포커스 없으면 실패하므로).
const diagLog = [];
function diag(label, obj) {
  const ts = new Date().toLocaleTimeString('ko-KR', { hour12: false });
  diagLog.push(`[${ts}] ${label}\n${typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1)}`);
  while (diagLog.length > 12) diagLog.shift();
  if (els.diag) {
    els.diag.value = diagLog.join('\n\n');
    els.diag.scrollTop = els.diag.scrollHeight;
  }
}

function dwellMs() { return Number(els.dwell?.value || 0); }

// rows: blogId → row
const rows = new Map();
let myBlogId = '';
let apiKey = '';
let styleHint = '';
let currentFilter = 'incomplete';
let saveTimer = null;
let sourceUrl = '';
let sourceTitle = '';
let running = false;
let runningTabId = null;

(async function init() {
  const s = await getSettings();
  myBlogId = s.myBlogId || '';
  apiKey = s.apiKey || '';
  if (myBlogId) {
    try {
      const samples = await listStyleSamples(myBlogId);
      styleHint = buildStyleHint(samples);
    } catch (_) {}
  }
  els.message.value = await getAddNeighborMessage();
  await hydrateFromStore();
  await refreshReqToday();
  try { const d = localStorage.getItem('an_req_delay'); if (d != null && els.reqDelay) els.reqDelay.value = d; } catch (_) {}
  render();
})();

async function refreshReqToday() {
  const n = await getAddNeighborDailyCount();
  if (els.reqToday) els.reqToday.textContent = `오늘 ${n}건`;
  return n;
}

function buildStyleHint(samples) {
  const cut = (samples || []).slice(0, 2).map(s => (s.body || '').slice(0, 600)).filter(Boolean);
  return cut.length ? `## 내 평소 글의 말투 샘플\n${cut.join('\n---\n')}` : '';
}

async function hydrateFromStore() {
  const store = await getAddNeighborStore();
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
      blogId, userName: r.userName || '',
      sourceUrl: r.sourceUrl || '',
      sourceTitle: r.sourceTitle || '',
      requestedAt: r.requestedAt || null,
      excludedAt: r.excludedAt || null,
      alreadyNeighborAt: r.alreadyNeighborAt || null,
      requestStatus: r.requestStatus || null,     // 'sent' | 'manual' | null
      requestReason: r.requestReason || null,     // 자동 신청 실패 사유
      // 최신글 댓글 관련
      latestLogNo: r.latestLogNo || '',
      latestTitle: r.latestTitle || '',
      latestLink: r.latestLink || '',
      latestBrief: r.latestBrief || '',
      draft: r.draft || '',
      edited: r.edited || '',
      commentSubmittedAt: r.commentSubmittedAt || null,
      commentSubmittedText: r.commentSubmittedText || null,
      commentAttemptedAt: r.commentAttemptedAt || null,
      commentReason: r.commentReason || null,
      commentSkippedAt: r.commentSkippedAt || null,
      commentSkipReason: r.commentSkipReason || null,
    };
  }
  try { await setAddNeighborStore(out); } catch (e) { console.warn('addNeighbor persist fail', e); }
}

function setStatus(t, cls = '') {
  els.status.textContent = t;
  els.status.className = `status ${cls}`;
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, ch => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[ch]));
}

function stripHtml(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}

function parseUrl(input) {
  if (!input) return { blogId: '', logNo: '' };
  try {
    const u = new URL(input.startsWith('//') ? 'https:' + input : input);
    const qb = u.searchParams.get('blogId');
    const ql = u.searchParams.get('logNo');
    if (qb && ql) return { blogId: qb, logNo: ql };
    const seg = u.pathname.split('/').filter(Boolean);
    if (seg.length >= 2 && /^\d+$/.test(seg[1])) return { blogId: seg[0], logNo: seg[1] };
  } catch (_) {}
  const m = input.match(/blog\.naver\.com\/([^/?#]+)\/(\d+)/);
  if (m) return { blogId: m[1], logNo: m[2] };
  return { blogId: '', logNo: '' };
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

// ─── 댓글자 수집 (백그라운드 탭) ───
async function openTabAndWait(url) {
  const tab = await new Promise(r => chrome.tabs.create({ url, active: false }, r));
  await new Promise((resolve) => {
    const fn = (id, info) => {
      if (id === tab.id && info.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(fn); resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(fn);
    setTimeout(() => { chrome.tabs.onUpdated.removeListener(fn); resolve(); }, 15000);
  });
  await new Promise(r => setTimeout(r, 900));
  return tab;
}

async function scrapeCommenters(blogId, logNo) {
  const url = `https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(blogId)}&logNo=${encodeURIComponent(logNo)}`;
  const tab = await openTabAndWait(url);
  if (!tab?.id) throw new Error('탭 열기 실패');
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: scrapeCommentsPageScript,
    });
    const ok = results.find(r => r.result?.ok);
    if (!ok) return { comments: [], title: '' };
    let title = '';
    try {
      const meta = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: () => ({ title: document.title || '' }),
      });
      title = meta.find(m => m.result?.title)?.result?.title || '';
    } catch (_) {}
    return { comments: ok.result.comments || [], title };
  } finally {
    if (tab?.id) { try { await chrome.tabs.remove(tab.id); } catch (_) {} }
  }
}

async function loadCommenters() {
  const input = (els.url.value || '').trim();
  const { blogId, logNo } = parseUrl(input);
  if (!blogId || !logNo) {
    setStatus('올바른 글 URL이 아닙니다 (예: https://blog.naver.com/blogId/123456)', 'err');
    return;
  }
  els.load.disabled = true;
  setStatus(`댓글 수집 중...`);
  try {
    const { comments, title } = await scrapeCommenters(blogId, logNo);
    sourceUrl = input;
    sourceTitle = title;
    const byBlog = new Map();
    for (const c of comments) {
      if (c.isReply || c.deleted || c.isMine) continue;
      const bid = blogIdFromUrl(c.userBlogUrl);
      if (!bid || bid === myBlogId || bid === blogId) continue;
      const cur = byBlog.get(bid) || { blogId: bid, userName: c.userName };
      cur.userName = c.userName || cur.userName;
      byBlog.set(bid, cur);
    }
    let merged = 0;
    for (const [bid, info] of byBlog) {
      const old = rows.get(bid);
      rows.set(bid, {
        ...old,
        blogId: bid,
        userName: info.userName || old?.userName || bid,
        sourceUrl, sourceTitle,
        requestedAt: old?.requestedAt || null,
        excludedAt: old?.excludedAt || null,
        alreadyNeighborAt: old?.alreadyNeighborAt || null,
        latestLogNo: old?.latestLogNo || '',
        latestTitle: old?.latestTitle || '',
        latestLink: old?.latestLink || '',
        latestBrief: old?.latestBrief || '',
        draft: old?.draft || '',
        edited: old?.edited || '',
        commentSubmittedAt: old?.commentSubmittedAt || null,
        commentSubmittedText: old?.commentSubmittedText || null,
        commentAttemptedAt: old?.commentAttemptedAt || null,
        commentReason: old?.commentReason || null,
        commentSkippedAt: old?.commentSkippedAt || null,
        commentSkipReason: old?.commentSkipReason || null,
        selected: false,
        generating: false,
      });
      merged++;
    }
    persistSoon();
    setStatus(`완료 — 댓글 ${comments.length}개에서 고유 댓글자 ${byBlog.size}명 (신규/갱신 ${merged})`, 'ok');
    render();
  } catch (e) {
    console.error(e);
    setStatus(`실패: ${e.message}`, 'err');
  } finally {
    els.load.disabled = false;
  }
}

// ─── 상태 판정 ───
function isRequested(r) { return !!r.requestedAt; }
function isExcluded(r) { return !!r.excludedAt; }
function isAlreadyNeighbor(r) { return !!r.alreadyNeighborAt; }
function isPending(r) { return !isRequested(r) && !isExcluded(r) && !isAlreadyNeighbor(r); }
function isCommented(r) { return !!r.commentSubmittedAt; }
// 최신글 댓글 일괄 작업 대상 — 미처리(이웃 미신청)이고 아직 댓글 안 단 사람
function isCommentActionable(r) { return isPending(r) && !isCommented(r); }

function visibleRows() {
  const all = Array.from(rows.values());
  if (currentFilter === 'excluded') return all.filter(isExcluded);
  if (currentFilter === 'already')  return all.filter(isAlreadyNeighbor);
  if (currentFilter === 'complete') return all.filter(r => isRequested(r) && !isExcluded(r) && !isAlreadyNeighbor(r));
  if (currentFilter === 'incomplete') return all.filter(isPending);
  return all;
}

function buildCard(r, idx) {
    const card = document.createElement('section');
    card.className = 'rp-post';
    if (isExcluded(r) || isAlreadyNeighbor(r)) card.style.opacity = '0.55';
    card.dataset.blogid = r.blogId;

    let tag = '';
    if (isExcluded(r)) {
      tag = r.requestStatus === 'refused'
        ? `<span class="rp-tag" style="background:#fef2f2;color:#b91c1c" title="${escapeHtml(r.requestReason || '')}">신청 불가</span>`
        : `<span class="rp-tag" style="background:#fef2f2;color:#b91c1c">제외됨</span>`;
    } else if (isAlreadyNeighbor(r)) {
      tag = `<span class="rp-tag" style="background:#f4f4f5;color:#52525b" title="${escapeHtml(new Date(r.alreadyNeighborAt).toLocaleString('ko-KR'))}">이미 이웃</span>`;
    } else if (isRequested(r)) {
      tag = `<span class="rp-tag submitted" title="${escapeHtml(new Date(r.requestedAt).toLocaleString('ko-KR'))}">✓ 신청 ${r.requestStatus === 'sent' ? '전송됨' : '완료'}</span>`;
    } else {
      tag = `<span class="rp-tag pending">미처리</span>`;
    }

    const pending = isPending(r);
    const commented = isCommented(r);
    const checkboxHtml = pending
      ? `<input type="checkbox" class="an-cb" ${r.selected ? 'checked' : ''} title="선택 — 자동 댓글/자동 신청 일괄 대상" />`
      : '';

    // ── 이웃 신청 액션 ──
    let actions = '';
    if (isExcluded(r)) {
      actions = `<button class="an-c-unexclude" type="button">제외 해제</button>`;
    } else if (isAlreadyNeighbor(r)) {
      actions = `
        <button class="an-c-unalready" type="button">이미 이웃 해제</button>
        <a class="rp-c-link" target="_blank" href="https://blog.naver.com/${escapeHtml(r.blogId)}">블로그 열기</a>
      `;
    } else if (isRequested(r)) {
      actions = `
        <button class="an-c-unrequest" type="button">완료 취소</button>
        <a class="rp-c-link" target="_blank" href="https://blog.naver.com/${escapeHtml(r.blogId)}">블로그 열기</a>
      `;
    } else {
      const buttonStyle = 'padding:4px 10px; font-size:11px; border:1px solid #d4d4d8; border-radius:4px; background:#fff; text-decoration:none; font-family:inherit; line-height:1.4; display:inline-block;';
      const failTag = r.requestReason
        ? `<span class="rp-tag" style="background:#fef2f2;color:#b91c1c" title="${escapeHtml(r.requestReason)}">자동 실패: ${escapeHtml(r.requestReason.slice(0, 28))}</span>`
        : '';
      actions = `
        <button class="an-c-autorequest" type="button" title="블로그를 열어 이웃추가 버튼을 누르고, 뜬 팝업에서 서로이웃 선택 → 메시지 → 신청까지 자동으로 보냅니다" style="${buttonStyle} background:#16a34a; color:#fff; border-color:#16a34a; font-weight:700;">⚡ 자동 신청</button>
        <button class="an-c-request" type="button" title="블로그를 열고 신청 메시지를 복사합니다 (이웃추가 → 붙여넣고 신청) · 완료로 표시됨" style="${buttonStyle} background:#2563eb; color:#fff; border-color:#2563eb; font-weight:700;">🤝 수동 신청</button>
        ${failTag}
        <a target="_blank" href="https://blog.naver.com/${escapeHtml(r.blogId)}" style="${buttonStyle} color:#2563eb;">블로그 열기</a>
        <button class="an-c-mark" type="button" title="신청 완료로만 표시(폼 안 열기)">완료 표시</button>
        <button class="an-c-already" type="button" title="이미 이웃 — 다음에 또 안 뜨게">이미 이웃</button>
        <button class="an-c-exclude" type="button" style="color:#b91c1c">제외</button>
      `;
    }

    // ── 최신글 댓글 블록 (미처리 행에만) ──
    let commentBlock = '';
    if (pending) {
      const text = r.edited || r.draft || '';
      if (commented) {
        commentBlock = `
          <div class="rp-c-submitted-block">
            <div class="rp-c-submitted-label">→ 단 댓글 (${escapeHtml(new Date(r.commentSubmittedAt).toLocaleString('ko-KR'))})${r.latestTitle ? ` · ${escapeHtml(r.latestTitle.slice(0, 30))}` : ''}</div>
            <div class="rp-c-submitted-text">${escapeHtml(r.commentSubmittedText || '')}</div>
            <div style="margin-top:6px;"><button class="an-c-recomment" type="button" style="font-size:11px;">댓글 다시 달기</button></div>
          </div>`;
      } else {
        let cTag = '';
        if (r.commentSkippedAt) {
          cTag = `<span class="rp-tag" style="background:#f4f4f5;color:#71717a">건너뜀: ${escapeHtml(r.commentSkipReason || '댓글창 없음')}</span>`;
        } else if (r.commentReason) {
          cTag = `<span class="rp-tag" style="background:#fef2f2;color:#b91c1c">실패: ${escapeHtml(r.commentReason)}</span>`;
        }
        const latestLink = r.latestLink
          ? `<a class="rp-c-link" target="_blank" href="${escapeHtml(r.latestLink)}">최신글 열기</a>`
          : '';
        commentBlock = `
          <div class="rp-c-actions" style="margin-top:8px;">
            <button class="an-c-gen" type="button">${r.draft ? '다시 생성' : '최신글 댓글'}</button>
            <button class="an-c-autotype" type="button" ${text ? '' : 'disabled'}>자동 댓글</button>
            <button class="an-c-copy" type="button" ${text ? '' : 'disabled'}>복사</button>
            ${latestLink}
            ${cTag}
          </div>
          ${r.latestTitle ? `<div style="color:#71717a;font-size:11px;margin-top:4px;">최신글: ${escapeHtml(r.latestTitle.slice(0, 60))}</div>` : ''}
          <textarea class="rp-c-draft" rows="3" placeholder="'최신글 댓글'을 누르면 이 사람의 최신글을 찾아 Gemini 초안을 만듭니다. 직접 편집 가능.">${escapeHtml(text)}</textarea>
        `;
      }
    }

    card.innerHTML = `
      <div class="rp-post-head">
        <span style="flex:0 0 auto; min-width:28px; color:#71717a; font-weight:600; font-size:11px; font-variant-numeric:tabular-nums;">${idx + 1}</span>
        ${checkboxHtml}
        <span class="rp-title" style="flex:0 0 auto; max-width:180px;">${escapeHtml(r.userName || r.blogId)}</span>
        <span style="color:#71717a; font-size:11px;">@${escapeHtml(r.blogId)}</span>
        <div class="rp-meta" style="margin-left:auto;">
          ${tag}
        </div>
      </div>
      ${commentBlock}
      <div class="rp-c-actions" style="margin-top:8px;">${actions}</div>
    `;
    return card;
}

function render() {
  const list = visibleRows();
  if (rows.size === 0) {
    els.list.innerHTML = '<div class="rp-empty">상단에 글 URL을 넣고 "댓글자 수집"을 눌러주세요.</div>';
    updateSelCount();
    return;
  }
  if (!list.length) {
    els.list.innerHTML = '<div class="rp-empty">필터 조건에 맞는 항목이 없습니다.</div>';
    updateSelCount();
    return;
  }
  const frag = document.createDocumentFragment();
  list.forEach((r, idx) => frag.appendChild(buildCard(r, idx)));
  els.list.innerHTML = '';
  els.list.appendChild(frag);
  updateSelCount();
}

// 배치 중에는 전체 render() 대신 바뀐 카드 한 장만 교체 — 사용자가 다른 카드를 클릭 중일 때 DOM이 통째로 날아가지 않게.
function updateCard(blogId) {
  const list = visibleRows();
  const idx = list.findIndex(r => r.blogId === blogId);
  const existing = els.list.querySelector(`.rp-post[data-blogid="${CSS.escape(blogId)}"]`);
  if (idx === -1) {           // 더 이상 현재 필터에 안 보이면 통째로 다시 그림
    render();
    return;
  }
  const fresh = buildCard(list[idx], idx);
  if (existing) existing.replaceWith(fresh); else render();
  updateSelCount();
}

function updateSelCount() {
  const all = Array.from(rows.values());
  const total = all.filter(isPending).length;
  const selReq = all.filter(r => r.selected && isPending(r)).length;
  const selCmt = all.filter(r => r.selected && isCommentActionable(r)).length;
  els.selCount.textContent = total ? `${selReq}/${total}` : '';
  els.selectAll.checked = false;
  els.genSel.disabled = selCmt === 0 || running;
  els.autoSel.disabled = selCmt === 0 || running;
  if (els.reqSel) els.reqSel.disabled = selReq === 0 || running;
}

// ─── Gemini 댓글 생성 (최신글 RSS 조회 포함) ───
async function ensureLatestPost(r) {
  if (r.latestLogNo) return true;
  const posts = await fetchRecentPosts(r.blogId, 1).catch(() => []);
  if (!posts.length || !posts[0].logNo) return false;
  const p = posts[0];
  r.latestLogNo = p.logNo;
  r.latestTitle = stripHtml(p.title) || '';
  r.latestLink = p.link || postViewUrl(r.blogId, p.logNo);
  r.latestBrief = stripHtml(p.description).slice(0, 600);
  return true;
}

async function generateForRow(blogId) {
  const r = rows.get(blogId);
  if (!r || r.generating) return { ok: false };
  if (!apiKey) { setStatus('Gemini API 키 미설정', 'err'); return { ok: false, reason: 'no-api-key' }; }
  r.generating = true;
  const card = els.list.querySelector(`.rp-post[data-blogid="${CSS.escape(blogId)}"]`);
  const btn = card?.querySelector('.an-c-gen');
  if (btn) { btn.disabled = true; btn.textContent = '생성 중...'; }
  try {
    const has = await ensureLatestPost(r);
    if (!has) {
      setStatus(`최신글을 찾지 못했습니다 (${r.userName || blogId}) — 비공개/글 없음일 수 있어요`, 'err');
      if (btn) btn.textContent = r.draft ? '다시 생성' : '최신글 댓글';
      return { ok: false, reason: 'no-post' };
    }
    let body = r.latestBrief || '';
    if (body.length < 100) {
      body = await fetchPostBody(r.blogId, r.latestLogNo).catch(() => '') || r.latestBrief || '';
    }
    const excerpt = `## 제목\n${r.latestTitle || ''}\n\n## 본문\n${(body || '').slice(0, 1800)}`;
    const p = buildVisitComment({ postExcerpt: excerpt });
    const sys = styleHint ? `${p.system}\n\n${styleHint}` : p.system;
    const text = (await generate({ apiKey, model: 'gemini-2.5-flash-lite', system: sys, user: p.user, temperature: 0.85 })).trim();
    r.draft = text;
    r.edited = '';
    r.commentReason = null;
    persistSoon();
    const ta = card?.querySelector('.rp-c-draft');
    if (ta) ta.value = text;
    const auto = card?.querySelector('.an-c-autotype');
    const copy = card?.querySelector('.an-c-copy');
    if (auto) auto.disabled = false;
    if (copy) copy.disabled = false;
    if (btn) btn.textContent = '다시 생성';
    return { ok: true };
  } catch (e) {
    console.error(e);
    setStatus(`생성 실패 (${r.userName || blogId}): ${e.message}`, 'err');
    if (btn) btn.textContent = r.draft ? '다시 생성' : '최신글 댓글';
    return { ok: false, reason: e.message };
  } finally {
    r.generating = false;
    if (btn) btn.disabled = false;
  }
}

// ─── 자동 댓글 (1개) ───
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

async function autoCommentOne(blogId, opts = {}) {
  const r = rows.get(blogId);
  if (!r) return { ok: false, reason: 'no-row' };
  const text = (r.edited || r.draft || '').trim();
  if (!text) return { ok: false, reason: 'no-draft' };
  const link = String(r.latestLink || '').trim();
  if (!link) return { ok: false, reason: 'no-link' };

  const tab = await openPostTab(link);
  if (!tab?.id) return { ok: false, reason: 'tab-open-fail' };
  runningTabId = tab.id;
  let submittedOk = false;
  const speedPreset = SPEED_PRESETS[els.speed.value] || SPEED_PRESETS.normal;
  const expectLogNo = (link.match(/[?&]logNo=(\d+)/i) || link.match(/blog\.naver\.com\/[^/?#]+\/(\d{6,})/i) || [])[1] || '';
  const cfg = { ...speedPreset, submit: true, scrollMode: 'instant', expectLogNo: expectLogNo || '' };
  // ⭐ 타이핑 시작 전 2중 확인 — 엉뚱한 글에 댓글이 달리는 사고 방지.
  //   (1) 탭 URL: 대상 글이 삭제되면 네이버가 alert 후 /PostList.naver(=최신글 본문 + 댓글창)로 갈아탄다.
  //   (2) 글 제목: 삭제된 글의 og:title은 글 제목이 아니라 "블로그이름 : 네이버 블로그"로 온다.
  //       제목까지 대조하면 URL만으로 못 잡는 경우도 걸러진다.
  //   둘 다 확장 쪽에서 판정한다 — 페이지 스크립트 안에서 하면 allFrames 주입 탓에
  //   프레임마다 결과가 달라 정상 글을 막는 사고가 난다(2026-09-13 경험).
  const onPost = await assertTabOnPost(tab.id, expectLogNo || null);
  if (!onPost.ok) {
    console.warn('[addneighbor] 대상 글 아님(URL) — 등록 중단', onPost);
    try { await chrome.tabs.remove(tab.id); } catch (_) {}
    runningTabId = null;
    return { ok: false, skipped: true, reason: 'post-deleted', detail: onPost };
  }
  const titleCheck = await verifyPostTitle({
    blogId: link.match(/blog\.naver\.com\/([^/?#]+)\//)?.[1] || r.blogId,
    logNo: expectLogNo || null,
    expectTitle: r.latestTitle || '',
  });
  if (!titleCheck.ok) {
    console.warn('[addneighbor] 대상 글 아님(제목) — 등록 중단', titleCheck);
    try { await chrome.tabs.remove(tab.id); } catch (_) {}
    runningTabId = null;
    return {
      ok: false, skipped: true,
      reason: titleCheck.reason === 'title-mismatch' ? 'title-mismatch' : 'post-deleted',
      detail: titleCheck,
    };
  }

  try {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        world: 'MAIN',
        func: installDialogHookPageScript,
      });
    } catch (_) {}
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: autoTypeMainCommentPageScript,
      args: [text, cfg],
    });
    // 댓글창 프레임이 대상 글이 아니었다(삭제 글 → 최신글로 갈아탐) — 등록 안 하고 다음으로.
    const offFrame = results.find(x => x.result?.offPost);
    if (offFrame) {
      console.warn('[auto] 댓글창 프레임이 대상 글 아님 — 등록 중단', offFrame.result);
      r.commentReason = '대상 글 삭제됨'; persistSoon();
      return { ok: false, skipped: true, reason: 'post-deleted', detail: offFrame.result };
    }
    const ok = results.find(x => x.result?.ok);
    const limited = results.find(x => x.result?.limited);
    if (limited) {
      r.commentAttemptedAt = Date.now();
      r.commentReason = '네이버 제한 — 잠시 후 재시도';
      persistSoon();
      return { ok: false, limited: true, hardLimit: !!limited.result?.hardLimit, reason: 'rate-limited' };
    }
    const allReasons = [...new Set(results.map(x => x.result?.reason).filter(Boolean))];
    const meaningful = allReasons.filter(rr => rr !== 'comments-area-not-opened');
    const reason = (meaningful[0] || allReasons[0] || 'unknown');
    r.commentAttemptedAt = Date.now();
    if (ok?.result?.submitted) {
      r.commentSubmittedAt = Date.now();
      r.commentSubmittedText = text;
      r.commentReason = null;
      r.commentSkippedAt = null;
      r.commentSkipReason = null;
      r.selected = false;
      submittedOk = true;
      persistSoon();
      return { ok: true };
    }
    const alreadyMine = results.some(x => x.result?.alreadyMine);
    if (alreadyMine) {
      r.commentSkippedAt = Date.now();
      r.commentSkipReason = '이미 내 댓글 있음';
      r.commentReason = null;
      persistSoon();
      return { ok: false, skipped: true, reason: 'already-mine' };
    }
    const allNoComments = allReasons.length === 1 && allReasons[0] === 'comments-area-not-opened';
    if (allNoComments) {
      r.commentSkippedAt = Date.now();
      r.commentSkipReason = '댓글창 없음';
      r.commentReason = null;
      persistSoon();
      return { ok: false, skipped: true, reason: 'no-comment-area' };
    }
    r.commentReason = ok?.result?.reason || reason;
    persistSoon();
    return { ok: false, reason: r.commentReason };
  } catch (e) {
    r.commentReason = e.message;
    persistSoon();
    return { ok: false, reason: e.message };
  } finally {
    if (opts.closeTab && tab?.id) {
      // 댓글이 등록됐고 대기 시간이 설정돼 있으면, 탭을 바로 닫지 않고 열어둠 —
      // 그동안 사용자가 이 글 창에서 직접 "이웃추가" 버튼을 눌러 신청할 수 있게.
      if (submittedOk && opts.dwellMs > 0) {
        const until = Date.now() + opts.dwellMs;
        try { await chrome.tabs.update(tab.id, { active: true }); } catch (_) {}
        while (running && Date.now() < until) {
          const left = Math.ceil((until - Date.now()) / 1000);
          setStatus(`✓ 댓글 완료 — 지금 이 창에서 이웃추가하세요 · ${left}s 후 다음`, 'ok');
          await interruptibleWait(1000);
        }
      }
      try { await chrome.tabs.remove(tab.id); } catch (_) {}
    }
    runningTabId = null;
  }
}

// ─── 서로이웃 자동 신청 ───
// BuddyAddForm 탭(활성)을 열고 폼 스크립트를 allFrames 로 주입. 폼이 있는 프레임의 결과만 취한다.
async function autoRequestOne(blogId) {
  const r = rows.get(blogId);
  if (!r) return { ok: false, status: 'failed', reason: 'no-row' };
  const message = (els.message.value || '').trim();
  diag(`▶ 자동 신청 시작 — ${r.userName || blogId} (@${blogId})`, { message: message.slice(0, 60) });
  // BuddyAddForm 직접 진입(PC)·모바일 BuddyAdd 둘 다 막힘(2026-10: 차단 페이지 / 빈 껍데기).
  // 블로그 홈에서 "이웃추가" 버튼을 진짜 마우스로 눌러 뜬 팝업(opener 있음)에만 폼이 나온다.
  const res = await runPopupRoute(blogId, message);
  console.log('[addneighbor] auto request', blogId, res);
  diag(`결과: ${res.status} — ${res.reason || ''}`, { steps: res.steps, attempts: res.attempts, frames: res.frames, debug: res.debug });

  if (res.ok && res.status === 'sent') {
    r.requestedAt = Date.now();
    r.requestStatus = 'sent';
    r.requestReason = null;
    r.selected = false;
    await bumpAddNeighborDailyCount();
    await refreshReqToday();
  } else if (res.status === 'already-neighbor') {
    r.alreadyNeighborAt = Date.now();
    r.requestReason = null;
    r.selected = false;
  } else if (res.status === 'refused') {
    // 상대가 신청을 막아둠(스팸 차단 등) — 다시 시도해도 안 되니 제외로 돌린다.
    r.excludedAt = Date.now();
    r.requestStatus = 'refused';
    r.requestReason = res.reason || '상대가 신청을 막아둠';
    r.selected = false;
  } else {
    r.requestReason = res.reason || res.status || 'unknown';
  }
  persistSoon();
  return res;
}

// ── chrome.debugger 헬퍼 (draft.js 와 같은 형태) ──
function dbgSend(tabId, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params || {}, (res) => {
      const e = chrome.runtime.lastError;
      if (e) reject(new Error(e.message)); else resolve(res);
    });
  });
}
function dbgAttach(tabId) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, '1.3', () => {
      const e = chrome.runtime.lastError;
      if (e) reject(new Error(e.message)); else resolve();
    });
  });
}
function dbgDetach(tabId) {
  return new Promise((resolve) => {
    try { chrome.debugger.detach({ tabId }, () => { void chrome.runtime.lastError; resolve(); }); }
    catch (_) { resolve(); }
  });
}
async function trustedClick(tabId, x, y) {
  await dbgAttach(tabId);
  try {
    await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await new Promise(r => setTimeout(r, 60 + Math.random() * 80));
    await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await new Promise(r => setTimeout(r, 50 + Math.random() * 70));
    await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  } finally {
    await dbgDetach(tabId);
  }
}

// openerTabId 가 homeTabId 인 새 탭(팝업)을 기다린다. 못 받으면 null.
function waitPopupFrom(homeTabId, ms) {
  return new Promise(resolve => {
    let done = false;
    const finish = (t) => {
      if (done) return; done = true;
      chrome.tabs.onCreated.removeListener(onCreated);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve(t);
    };
    const onCreated = (t) => { if (t.openerTabId === homeTabId) finish(t); };
    // openerTabId 가 안 붙는 경우 대비: 이웃추가 폼 URL 로 로드되는 새 탭이면 채택
    const onUpdated = (id, info, t) => {
      if (id === homeTabId) return;
      if (/BuddyAdd/i.test(info.url || t?.url || t?.pendingUrl || '')) finish(t);
    };
    chrome.tabs.onCreated.addListener(onCreated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    setTimeout(() => finish(null), ms);
  });
}

// 팝업의 네이티브 alert/confirm 을 잡는다. 네이티브 다이얼로그는 렌더러를 멈춰 주입 스크립트도 같이 멈춘다
// (예: "블로그 주인이 설정한 스팸 차단에 의해 서로이웃 신청을 할 수 없습니다." → 확인 누르면 팝업이 스스로 닫힘).
//   ① 새 문서가 뜨기 전에 alert/confirm 을 덮어써서 창을 안 띄우고 문구를 바인딩(hareAlert)으로 보낸다.
//   ② 그래도 뜬 다이얼로그는 Page.javascriptDialogOpening 으로 받아 자동 확인.
async function watchDialogs(tabId) {
  const messages = [];
  const methods = [];
  let events = 0;
  let detachReason = '';
  const onEvent = (src, method, params) => {
    if (src.tabId !== tabId) return;
    events++;
    if (methods.length < 8 && !methods.includes(method)) methods.push(method);
    if (method === 'Runtime.bindingCalled' && params?.name === 'hareAlert') {
      messages.push(String(params.payload || ''));
    } else if (method === 'Page.javascriptDialogOpening') {
      messages.push(String(params?.message || ''));
      chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept: true }, () => { void chrome.runtime.lastError; });
    }
  };
  const onDetach = (src, reason) => { if (src.tabId === tabId) detachReason = reason || 'detached'; };
  chrome.debugger.onEvent.addListener(onEvent);
  chrome.debugger.onDetach.addListener(onDetach);
  const cleanup = () => {
    chrome.debugger.onEvent.removeListener(onEvent);
    chrome.debugger.onDetach.removeListener(onDetach);
  };
  const override = `(() => {
    const send = (m) => { try { window.hareAlert(String(m == null ? '' : m)); } catch (_) {} };
    try { window.alert = function (m) { send(m); }; } catch (_) {}
    try { window.confirm = function (m) { send(m); return true; }; } catch (_) {}
  })();`;
  try {
    await dbgAttach(tabId);
    await dbgSend(tabId, 'Page.enable');
    await dbgSend(tabId, 'Runtime.enable');
    await dbgSend(tabId, 'Runtime.addBinding', { name: 'hareAlert' });
    await dbgSend(tabId, 'Page.addScriptToEvaluateOnNewDocument', { source: override });
    try { await dbgSend(tabId, 'Runtime.evaluate', { expression: override }); } catch (_) {}
    // 붙기 전에 이미 떠 있던 alert 는 이벤트가 안 온다 — 열린 게 있으면 닫기만 성공한다(문구는 모름).
    try { await dbgSend(tabId, 'Page.handleJavaScriptDialog', { accept: true }); messages.push('(붙기 전 뜬 alert — 문구 미확인)'); }
    catch (_) { /* 열린 alert 없음 */ }
  } catch (e) {
    cleanup();
    return { messages, error: e.message, info: () => `alert 감시 실패: ${e.message}`, stop: async () => {} };
  }
  return {
    messages,
    info: () => `디버거 이벤트 ${events}건 [${methods.join(', ')}]${detachReason ? ' · 분리됨: ' + detachReason : ''}`,
    stop: async () => { cleanup(); await dbgDetach(tabId); },
  };
}

// alert 문구 → 결과 분류. 해당 없으면 null.
function classifyDialog(msgs) {
  const m = msgs.join(' / ');
  if (!m) return null;
  // 상대 서로이웃 5,000명 꽉 참 — "초과" 문구 때문에 blocked(배치 정지)로 오분류되지 않게 먼저.
  if (/(5,?000|오천)\s*명|이웃\s*수.{0,12}(초과|최대|가득|넘)|최대\s*(인원|이웃\s*수)/.test(m)) return { ok: false, status: 'refused', reason: `상대 서로이웃 5,000명 꽉 참 (${m})` };
  if (/스팸\s*차단|신청을\s*할\s*수\s*없|신청할\s*수\s*없|받지\s*않/.test(m)) return { ok: false, status: 'refused', reason: m };
  if (/한도|초과|제한된|잠시\s*후/.test(m)) return { ok: false, status: 'blocked', reason: m };
  if (/이미\s*(서로)?이웃|서로이웃입니다/.test(m)) return { ok: false, status: 'already-neighbor', reason: m };
  if (/신청하였습니다|신청되었습니다/.test(m)) return { ok: true, status: 'sent', reason: m };
  return null;
}

async function runPopupRoute(blogId, message) {
  const steps = [];
  const home = await openPostTab(BLOG_HOME_URL(blogId));
  if (!home?.id) return { ok: false, status: 'failed', reason: 'tab-open-fail', steps };
  runningTabId = home.id;
  let popup = null;
  let dialogs = null;
  try {
    const [loc] = await chrome.scripting.executeScript({
      target: { tabId: home.id },
      func: locateAddBuddyButtonPageScript,
    });
    const b = loc?.result || {};
    steps.push(`버튼: ${b.ok ? `"${b.label}" (${b.x},${b.y}) ${b.inFrame ? 'iframe' : 'top'} ${b.cls || ''}` : b.reason}`);
    if (!b.ok) return { ok: false, status: 'no-form', reason: b.reason, steps, debug: b.debug };
    // 이미 이웃이면 버튼 글자가 "이웃"/"서로이웃" 으로 바뀐다 ("추가" 없음)
    if (b.label && !/추가/.test(b.label) && /이웃/.test(b.label)) {
      return { ok: false, status: 'already-neighbor', reason: `버튼이 "${b.label}"`, steps };
    }

    const popupWait = waitPopupFrom(home.id, 7000);
    try { await trustedClick(home.id, b.x, b.y); }
    catch (e) { steps.push(`클릭 실패: ${e.message}`); return { ok: false, status: 'failed', reason: `debugger 클릭 실패: ${e.message}`, steps }; }
    popup = await popupWait;
    steps.push(popup ? `팝업 탭 ${popup.id} ${(popup.pendingUrl || popup.url || '').slice(0, 80)}` : '팝업 안 뜸 → 같은 탭 레이어 확인');

    // 팝업이 안 뜨면 같은 탭 안 레이어형 폼일 수 있다
    const target = popup?.id || home.id;
    dialogs = await watchDialogs(target);
    if (dialogs.error) steps.push(`alert 감시 실패: ${dialogs.error}`);
    if (popup?.id) {
      // 팝업은 about:blank 로 먼저 열린 뒤 폼 URL 로 이동한다 — 그 사이에 주입하면 결과가 날아감.
      const url = await waitTabUrl(popup.id, /BuddyAdd|blog\.naver\.com/i, 10000);
      steps.push(`팝업 URL: ${(url || '(안 바뀜)').slice(0, 100)}`);
    }
    await waitTabSettled(target, 8000);
    await new Promise(r => setTimeout(r, 600));
    // 열리자마자 alert(스팸 차단 등)로 끝난 경우 — 폼 주입 없이 바로 다음 사람
    const early = classifyDialog(dialogs.messages);
    if (early) { steps.push(`alert: ${dialogs.messages.join(' / ')}`); return { ...early, steps }; }
    let res;
    try { res = await injectFormLoop(target, message); }
    catch (e) {
      if (/No tab with id/i.test(e.message)) throw e;   // 팝업이 닫힘 → 바깥에서 분류
      res = { ok: false, status: 'failed', reason: e.message };
    }
    // 제출 직후 alert 로 결과가 오는 경우(한도 초과 등)도 alert 문구가 우선
    if (dialogs.messages.length) steps.push(`alert: ${dialogs.messages.join(' / ')}`);
    steps.push(dialogs.info());
    const late = classifyDialog(dialogs.messages);
    if (late && !(res.ok && late.ok)) res = { ...res, ...late };
    res.steps = steps;
    return res;
  } catch (e) {
    if (dialogs) {
      if (dialogs.messages.length) steps.push(`alert: ${dialogs.messages.join(' / ')}`);
      steps.push(dialogs.info());
    }
    const byDialog = dialogs && classifyDialog(dialogs.messages);
    if (byDialog) return { ...byDialog, steps };
    // 폼도 못 띄우고 팝업이 스스로 닫힘 = 신청 불가 안내(alert) 후 닫힌 것 — 다음 사람으로.
    if (popup?.id && /No tab with id/i.test(e.message)) {
      return { ok: false, status: 'refused', reason: '팝업이 스스로 닫힘(신청 불가 안내로 추정)', steps };
    }
    return { ok: false, status: 'failed', reason: e.message, steps };
  } finally {
    if (dialogs) await dialogs.stop();
    if (popup?.id) { try { await chrome.tabs.remove(popup.id); } catch (_) {} }
    try { await chrome.tabs.remove(home.id); } catch (_) {}
    runningTabId = null;
  }
}

// 탭 URL 이 re 에 맞을 때까지 폴링. 맞으면 그 URL, 시간 초과면 마지막 URL(또는 '').
async function waitTabUrl(tabId, re, ms) {
  const until = Date.now() + ms;
  let last = '';
  while (Date.now() < until) {
    try {
      const t = await chrome.tabs.get(tabId);
      last = t.url || t.pendingUrl || '';
      if (re.test(last) && t.status === 'complete') return last;
    } catch (_) { return last; }
    await new Promise(r => setTimeout(r, 250));
  }
  return last;
}

// 폼 스크립트를 allFrames 로 주입. "다음" 클릭으로 문서가 바뀌면 스크립트가 죽으므로
// (executeScript reject 또는 next-clicked) 로드 후 재주입 — 최대 3회.
async function injectFormLoop(tabId, message) {
  const inject = async () => {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: addNeighborFormGenericPageScript,
      args: [message, { submitDelayMs: Number(els.reqDelay?.value ?? 5000) }],
    });
    lastRaw = results.map(x => `frame${x.frameId}: ${x.result ? x.result.status : 'null'}${x.error ? ' err=' + (x.error.message || x.error) : ''}`);
    const found = results.map(x => x.result).filter(Boolean);
    // 프레임별 우선순위: 성공 > 이미이웃/제한 > 2단계 전환 > no-form(디버그 포함) > no-page
    const rank = { sent: 0, 'already-neighbor': 1, self: 1, blocked: 1, refused: 1, 'next-clicked': 2, 'submit-failed': 3, 'no-form': 4, 'no-page': 5 };
    found.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9));
    // 결과가 비면 주입 도중 문서가 바뀐 것(about:blank → 폼, 또는 "다음" 후 전환) — 재주입 대상
    const best = found[0] || { ok: false, status: 'next-clicked', reason: '결과 없음(문서 전환 중)' };
    best.frames = found.map(f => `${f.status}${f.reason ? ' — ' + f.reason : ''} @ ${(f.url || '').slice(0, 80)}`);
    return best;
  };
  let res = null;
  let lastRaw = [];
  const attempts = [];
  // 진단: 탭 상태 + 탐침 주입(주입 자체가 되는지)
  const probe = async () => {
    let tabInfo = '';
    try { const t = await chrome.tabs.get(tabId); tabInfo = `${t.status} ${(t.url || t.pendingUrl || '').slice(0, 70)} "${(t.title || '').slice(0, 30)}"`; }
    catch (e) { tabInfo = `탭 없음: ${e.message}`; }
    let probeInfo = '';
    try {
      const pr = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => `${location.href.slice(0, 60)} ready=${document.readyState} len=${(document.body?.innerText || '').length} radio=${document.querySelectorAll('input[type=radio]').length} ta=${document.querySelectorAll('textarea').length}`,
      });
      probeInfo = pr.map(x => x.result ?? `null${x.error ? ' err=' + (x.error.message || x.error) : ''}`).join(' | ');
    } catch (e) { probeInfo = `탐침 실패: ${e.message}`; }
    return `탭[${tabInfo}] 탐침[${probeInfo}]`;
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    const before = await probe();
    lastRaw = [];
    try { res = await inject(); }
    catch (e) {
      if (!/frame|navigat|removed|context|unload/i.test(e.message)) throw e;
      res = { ok: false, status: 'next-clicked', reason: e.message };
    }
    attempts.push(`${attempt + 1}: ${res.status}${res.reason ? ' — ' + res.reason : ''} · 주입결과[${lastRaw.join(' | ')}] · 전 ${before}`);
    if (res.status !== 'next-clicked') break;
    await waitTabSettled(tabId, 8000);
    await new Promise(r => setTimeout(r, 800));
  }
  if (res.status === 'next-clicked') res = { ok: false, status: 'no-form', reason: '2단계(메시지 입력) 화면이 안 뜸' };
  res.attempts = attempts;
  return res;
}

// 탭이 로딩 중이면 complete 될 때까지(최대 ms) 대기. 이미 complete면 바로 반환.
function waitTabSettled(tabId, ms) {
  return new Promise(resolve => {
    let done = false;
    const finish = () => { if (done) return; done = true; chrome.tabs.onUpdated.removeListener(onUpd); resolve(); };
    const onUpd = (id, info) => { if (id === tabId && info.status === 'complete') finish(); };
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.get(tabId, (t) => { if (!chrome.runtime.lastError && t?.status === 'complete') setTimeout(finish, 300); });
    setTimeout(finish, ms);
  });
}

function describeRequestResult(r, res) {
  const who = r.userName || r.blogId;
  if (res.ok) return `서로이웃 신청 전송 — ${who}`;
  if (res.status === 'already-neighbor') return `이미 이웃 — ${who}`;
  if (res.status === 'refused') return `신청 불가 — ${who} (${res.reason || '상대가 막아둠'}) · 제외 처리`;
  if (res.status === 'blocked') return `네이버 제한 — ${who} (${res.reason || ''})`;
  if (res.status === 'no-page') return `차단 페이지 — ${who} ("페이지 주소를 확인" 화면) · 진단 칸 확인`;
  if (res.status === 'no-form') return `폼을 못 찾음 — ${who} · 아래 "자동 신청 진단" 칸 확인 (${res.reason || ''})`;
  return `자동 신청 실패 — ${who} (${res.reason || res.status})`;
}

async function runBatchAutoRequest() {
  const targets = Array.from(rows.values()).filter(r => r.selected && isPending(r));
  if (!targets.length) { setStatus('선택된 미처리 항목이 없음', 'err'); return; }
  const cap = Math.max(1, Number(els.reqCap?.value || 30));
  const today = await refreshReqToday();
  if (today >= cap) { setStatus(`오늘 자동 신청 한도(${cap}) 도달 — 내일 다시`, 'err'); return; }
  const room = Math.min(targets.length, cap - today);
  if (!(await confirmDialog(`${room}명에게 차례로 서로이웃 신청을 자동 전송합니다.\n(오늘 한도 ${cap}건 중 ${today}건 사용)\n사람마다 블로그 열림 → 이웃추가 클릭 → 팝업에서 서로이웃·메시지·신청 → 닫기.\n(클릭 순간 상단에 "디버깅 중" 막대가 잠깐 뜹니다)\n취소: "중지" 버튼.`, { okText: '자동 신청' }))) return;

  running = true; els.stop.hidden = false; updateSelCount();
  let done = 0, failed = 0, already = 0, refused = 0, stop = null;
  try {
    for (let i = 0; i < room; i++) {
      if (!running) break;
      const r = targets[i];
      setStatus(`자동 신청 (${i + 1}/${room}) — ${r.userName || r.blogId} · 이번 ${done}건`);
      const res = await autoRequestOne(r.blogId);
      updateCard(r.blogId);
      if (res.ok) done++;
      else if (res.status === 'already-neighbor') already++;
      else if (res.status === 'refused') refused++;
      else if (res.status === 'blocked') { stop = 'blocked'; break; }
      else {
        failed++;
        // 폼 구조를 못 찾는 건 네이버 쪽 변경이라 계속 돌려봐야 소용없다 — 연속 3회면 중단
        if ((res.status === 'no-form' || res.status === 'no-page') && failed >= 3 && done === 0) { stop = 'no-form'; break; }
      }
      if (i < room - 1) {
        setStatus(`(${i + 1}/${room}) 다음까지 잠시 대기...`);
        await interruptibleWait(humanGapMs());
      }
    }
    const head = stop === 'blocked' ? '네이버 제한 감지 — 자동 정지 (잠시 후/내일 다시)'
               : stop === 'no-form' ? '폼을 계속 못 찾음 — 자동 정지 (네이버 폼이 바뀌었을 수 있음, "수동 신청" 사용)'
               : running ? '자동 신청 완료' : '자동 신청 중지됨';
    setStatus(`${head} — 전송 ${done} / 이미 이웃 ${already} / 신청 불가 ${refused} / 실패 ${failed}`, (running && !stop && failed === 0) ? 'ok' : '');
  } finally {
    running = false; els.stop.hidden = true; updateSelCount();
  }
}

// ─── 받은 서로이웃 신청 수락 ───
// 관리 페이지 URL은 네이버가 바꾸므로 못 박지 않는다: 사용자가 그 페이지를 열어둔 탭을 찾아 스크랩하고,
// 성공한 URL을 기억해 다음부터는 바로 연다.
let recvTabId = null;
let recvItems = [];

function setRecvStatus(t, cls = '') {
  if (!els.recvStatus) return;
  els.recvStatus.textContent = t;
  els.recvStatus.className = `status ${cls}`;
}

async function findRecvTab() {
  const tabs = await chrome.tabs.query({ url: ['https://admin.blog.naver.com/*', 'https://blog.naver.com/*'] });
  const hit = tabs.find(t => /admin\.blog\.naver\.com/.test(t.url || '') && /buddy|Buddy|neighbor/i.test(t.url || ''))
           || tabs.find(t => /admin\.blog\.naver\.com/.test(t.url || ''));
  return hit || null;
}

async function loadReceived() {
  setRecvStatus('받은 신청 페이지 찾는 중...');
  let tab = await findRecvTab();
  if (!tab) {
    const saved = await getAddNeighborRecvUrl();
    if (saved) {
      tab = await openPostTab(saved);
    } else {
      const url = myBlogId ? `https://admin.blog.naver.com/${encodeURIComponent(myBlogId)}` : 'https://admin.blog.naver.com/';
      try { chrome.tabs.create({ url, active: true }); } catch (_) {}
      setRecvStatus('관리 페이지를 열었어요 — 기본설정 → 열린이웃 → 서로이웃 신청 화면으로 이동한 뒤 다시 "받은 신청 불러오기"를 누르세요', 'err');
      return;
    }
  }
  recvTabId = tab.id;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: scrapeReceivedRequestsPageScript,
    });
    const found = results.map(x => x.result).filter(Boolean);
    const okRes = found.find(x => x.ok);
    if (!okRes) {
      const dbg = found[0]?.debug;
      console.warn('[addneighbor] received scrape fail', found);
      setRecvStatus(`"수락" 버튼이 있는 목록을 못 찾음 — 그 탭이 서로이웃 신청 화면인지 확인하세요 (${(tab.url || '').slice(0, 60)})`, 'err');
      if (dbg) console.log('[addneighbor] body preview:', dbg);
      recvItems = [];
      renderReceived();
      return;
    }
    recvItems = okRes.items;
    await setAddNeighborRecvUrl(tab.url || '');
    setRecvStatus(recvItems.length ? `받은 신청 ${recvItems.length}건` : '받은 신청 없음', recvItems.length ? 'ok' : '');
    renderReceived();
  } catch (e) {
    setRecvStatus(`불러오기 실패: ${e.message}`, 'err');
  }
}

function renderReceived() {
  if (!els.recvList) return;
  if (!recvItems.length) { els.recvList.innerHTML = ''; els.recvAcceptAll.disabled = true; return; }
  els.recvAcceptAll.disabled = running;
  els.recvList.innerHTML = recvItems.map(it => `
    <div class="an-recv-row" data-idx="${it.idx}" style="display:flex; align-items:center; gap:8px; padding:4px 0; border-top:1px solid #f4f4f5; font-size:12px;">
      <span style="font-weight:600; max-width:140px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(it.userName || it.blogId || '?')}</span>
      ${it.blogId ? `<a target="_blank" href="https://blog.naver.com/${escapeHtml(it.blogId)}" style="color:#71717a;">@${escapeHtml(it.blogId)}</a>` : ''}
      <span style="flex:1; color:#52525b; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(it.message || '')}">${escapeHtml(it.message || '')}</span>
      ${it.done ? `<span class="rp-tag ${it.done === 'accepted' ? 'submitted' : ''}" style="${it.done === 'accepted' ? '' : 'background:#fef2f2;color:#b91c1c'}">${it.done === 'accepted' ? '✓ 수락' : escapeHtml(it.reason || '실패')}</span>`
                : `<button class="an-recv-accept" type="button" style="font-size:11px;">수락</button>`}
    </div>`).join('');
}

async function acceptReceivedOne(it) {
  if (!recvTabId) return { ok: false, reason: 'no-tab' };
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: recvTabId, allFrames: true },
      func: acceptReceivedRequestPageScript,
      args: [it.idx],
    });
    const found = results.map(x => x.result).filter(Boolean);
    const res = found.find(x => x.status !== 'no-button') || found[0] || { ok: false, status: 'failed', reason: '결과 없음' };
    it.done = res.ok ? 'accepted' : 'failed';
    it.reason = res.reason || res.status;
    return res;
  } catch (e) {
    it.done = 'failed'; it.reason = e.message;
    return { ok: false, status: 'failed', reason: e.message };
  }
}

async function runAcceptAll() {
  const targets = recvItems.filter(it => !it.done);
  if (!targets.length) { setRecvStatus('수락할 항목 없음', 'err'); return; }
  if (!(await confirmDialog(`받은 서로이웃 신청 ${targets.length}건을 모두 수락합니다.`, { okText: '전체 수락' }))) return;
  running = true; els.stop.hidden = false; updateSelCount(); renderReceived();
  let done = 0, failed = 0;
  try {
    for (let i = 0; i < targets.length; i++) {
      if (!running) break;
      const it = targets[i];
      setRecvStatus(`수락 중 (${i + 1}/${targets.length}) — ${it.userName || it.blogId}`);
      const res = await acceptReceivedOne(it);
      renderReceived();
      if (res.ok) done++;
      else if (res.status === 'blocked') { setRecvStatus(`네이버 제한 — 정지 (${res.reason || ''})`, 'err'); failed++; break; }
      else failed++;
      if (i < targets.length - 1) await interruptibleWait(1500 + Math.random() * 2500);
    }
    setRecvStatus(`${running ? '전체 수락 완료' : '중지됨'} — 수락 ${done} / 실패 ${failed}`, failed ? '' : 'ok');
  } finally {
    running = false; els.stop.hidden = true; updateSelCount(); renderReceived();
  }
}

// ─── 배치 유틸 ───
function humanGapMs() {
  const mode = els.speed.value || 'normal';
  const ranges = { slow: [5500, 12000], normal: [4000, 9000], fast: [2200, 5000] };
  const [lo, hi] = ranges[mode] || ranges.normal;
  return lo + Math.floor(Math.random() * (hi - lo));
}

function interruptibleWait(ms) {
  return new Promise(resolve => {
    const step = 200;
    let elapsed = 0;
    const tick = () => {
      if (!running || elapsed >= ms) return resolve();
      elapsed += step;
      setTimeout(tick, step);
    };
    setTimeout(tick, Math.min(step, ms));
  });
}

async function withConcurrency(items, n, worker) {
  let idx = 0;
  async function loop() {
    while (idx < items.length) {
      const i = idx++;
      try { await worker(items[i], i); } catch (_) {}
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, loop));
}

async function runBatchGenerate() {
  const targets = Array.from(rows.values()).filter(r => r.selected && isCommentActionable(r));
  if (!targets.length) return;
  running = true; els.stop.hidden = false; updateSelCount();
  setStatus(`Gemini 생성 ${targets.length}건...`);
  try {
    let i = 0, ok = 0, fail = 0;
    await withConcurrency(targets, 2, async (r) => {
      if (!running) return;
      const res = await generateForRow(r.blogId);
      if (res?.ok) ok++; else fail++;
      i++;
      setStatus(`Gemini 생성 (${i}/${targets.length}) — 성공 ${ok}${fail ? ` / 실패 ${fail}` : ''}`);
    });
    setStatus(`${running ? '생성 완료' : '생성 중지됨'} — 성공 ${ok}${fail ? ` / 실패 ${fail}` : ''}`, (running && fail === 0) ? 'ok' : '');
    render();
  } finally {
    running = false; els.stop.hidden = true; updateSelCount();
  }
}

async function runBatchAutoComment() {
  const targets = Array.from(rows.values()).filter(r => r.selected && isCommentActionable(r) && (r.edited || r.draft));
  if (!targets.length) { setStatus('생성된 댓글 초안이 있는 선택 항목이 없음', 'err'); return; }
  if (!(await confirmDialog(`${targets.length}명의 최신글에 차례로 댓글을 자동 등록합니다.\n사람마다 새 탭 열림 → 스크롤 → 댓글 입력 → 등록 → 다음.\n취소: "중지" 버튼.`, { okText: '자동 등록' }))) return;

  running = true; els.stop.hidden = false; updateSelCount();
  const { chunkSize, cooldownMin } = await getBatchPacing();
  let done = 0, failed = 0, skipped = 0, limitStop = false;
  let backoffStreak = 0;
  let sinceRest = 0;
  try {
    for (let i = 0; i < targets.length; i++) {
      if (!running) break;
      const r = targets[i];
      setStatus(`자동 댓글 (${i + 1}/${targets.length}) — ${r.userName || r.blogId}: ${(r.latestTitle || '').slice(0, 30)} · 이번 ${done}건`);
      const res = await autoCommentOne(r.blogId, { closeTab: true, dwellMs: dwellMs() });
      if (res.limited && res.hardLimit) { limitStop = 'hard'; break; }
      if (res.limited) {
        backoffStreak++;
        if (backoffStreak > 3) { limitStop = 'repeat'; break; }
        const waitMs = 60000 + backoffStreak * 30000;
        const until = Date.now() + waitMs;
        while (running && Date.now() < until) {
          const left = Math.ceil((until - Date.now()) / 1000);
          setStatus(`네이버 제한 감지 — ${left}s 대기 후 재시도 (${i + 1}/${targets.length})`, 'err');
          await interruptibleWait(1000);
        }
        if (!running) break;
        i--;
        continue;
      }
      backoffStreak = 0;
      if (res.ok) { done++; sinceRest++; }
      else if (res.skipped) skipped++;
      else failed++;
      updateCard(r.blogId);   // 전체 render() 대신 해당 카드만 — 사용자의 수동 클릭과 충돌 방지
      if (!running) break;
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
               : running ? '자동 댓글 완료 — 이제 "블로그 열기"로 이웃추가하고 "신청 완료" 누르세요'
               : '자동 댓글 중지됨';
    setStatus(`${head} — 성공 ${done} / 실패 ${failed}${skipMsg}`, (running && !limitStop && failed === 0) ? 'ok' : '');
  } finally {
    running = false; els.stop.hidden = true; updateSelCount();
  }
}

// ─── 이벤트 ───
els.load.addEventListener('click', loadCommenters);

els.copyMsg.addEventListener('click', async () => {
  const msg = (els.message.value || '').trim();
  if (!msg) { setStatus('메시지가 비어있습니다', 'err'); return; }
  try {
    await navigator.clipboard.writeText(msg);
    await setAddNeighborMessage(msg);
    setStatus('메시지 복사됨 — 네이버 이웃추가 폼에 붙여넣으세요', 'ok');
  } catch (e) {
    setStatus(`복사 실패: ${e.message}`, 'err');
  }
});
els.message.addEventListener('blur', async () => {
  await setAddNeighborMessage(els.message.value || '');
});
// blur 만으로는 상자에 커서를 둔 채 확장을 새로고침하면 저장이 안 된다 — 입력 즉시(디바운스) 저장.
let msgSaveTimer = null;
els.message.addEventListener('input', () => {
  clearTimeout(msgSaveTimer);
  msgSaveTimer = setTimeout(() => setAddNeighborMessage(els.message.value || ''), 400);
});

els.list.addEventListener('click', async (e) => {
  const t = e.target;
  const card = t.closest('.rp-post');
  if (!card) return;
  const blogId = card.dataset.blogid;
  const r = rows.get(blogId);
  if (!r) return;

  // ── 최신글 댓글 ──
  if (t.classList.contains('an-cb')) {
    r.selected = t.checked;
    updateSelCount();
    return;
  }
  if (t.classList.contains('an-c-gen')) {
    await generateForRow(blogId);
    return;
  }
  if (t.classList.contains('an-c-copy')) {
    const ta = card.querySelector('.rp-c-draft');
    const text = (ta?.value || '').trim();
    if (!text) return;
    try { await navigator.clipboard.writeText(text); setStatus('복사됨', 'ok'); }
    catch (err) { setStatus(`복사 실패: ${err.message}`, 'err'); }
    return;
  }
  if (t.classList.contains('an-c-autotype')) {
    if (running) { setStatus('이미 실행 중', 'err'); return; }
    const ta = card.querySelector('.rp-c-draft');
    const text = (ta?.value || '').trim();
    if (!text) { setStatus('댓글이 비어있음', 'err'); return; }
    r.edited = text;
    running = true; els.stop.hidden = false; updateSelCount();
    setStatus(`자동 댓글 중 — ${r.userName || blogId}`);
    try {
      const res = await autoCommentOne(blogId);
      const msg = res.ok ? `완료 — ${r.userName || blogId} · 이제 이웃추가하세요`
                 : res.skipped ? `건너뜀 — ${r.userName || blogId} (${res.reason === 'already-mine' ? '이미 내 댓글 있음' : '댓글창 없음'})`
                 : `실패: ${res.reason}`;
      setStatus(msg, res.ok ? 'ok' : res.skipped ? '' : 'err');
      render();
    } finally {
      running = false; els.stop.hidden = true; updateSelCount();
    }
    return;
  }
  if (t.classList.contains('an-c-recomment')) {
    r.commentSubmittedAt = null;
    r.commentSubmittedText = null;
    r.commentSkippedAt = null;
    r.commentSkipReason = null;
    r.commentReason = null;
    persistSoon();
    render();
    return;
  }

  // ── 이웃 신청: 폼 바로 열기 + 메시지 복사 + 완료 표시 (한 번에) ──
  // 네이버는 신청 제출 자체를 자동화로 막으므로, 최대한 빠른 '수동 1클릭' 흐름으로.
  //   BuddyAddForm 직행 → 붙여넣기(Cmd/Ctrl+V) → 신청. 폼 열면 낙관적으로 완료 표시(완료 취소 가능).
  if (t.classList.contains('an-c-request')) {
    const msg = (els.message.value || '').trim();
    if (msg) { try { await navigator.clipboard.writeText(msg); } catch (_) {} }
    // 폼 URL 직접 진입은 차단 페이지가 뜨므로(2026-10) 블로그 홈을 연다 — 거기서 "이웃추가" 클릭.
    const url = BLOG_HOME_URL(r.blogId);
    try { chrome.tabs.create({ url, active: true }); } catch (_) { window.open(url, '_blank'); }
    r.requestedAt = Date.now();
    r.requestStatus = 'manual';
    r.selected = false;
    persistSoon();
    updateCard(blogId);
    setStatus(`블로그 열림 · 메시지 복사됨 — "이웃추가" 누르고 붙여넣어 신청하세요 (${r.userName || blogId})`, 'ok');
    return;
  }
  if (t.classList.contains('an-c-autorequest')) {
    if (running) { setStatus('이미 실행 중', 'err'); return; }
    running = true; els.stop.hidden = false; updateSelCount();
    setStatus(`자동 신청 중 — ${r.userName || blogId}`);
    try {
      const res = await autoRequestOne(blogId);
      setStatus(describeRequestResult(r, res), res.ok ? 'ok' : res.status === 'already-neighbor' ? '' : 'err');
      updateCard(blogId);
    } finally {
      running = false; els.stop.hidden = true; updateSelCount();
    }
    return;
  }

  // ── 이웃 신청 상태 ── (배치 중에도 카드 단위 갱신으로 충돌 방지)
  if (t.classList.contains('an-c-mark')) {
    r.requestedAt = Date.now();
    r.selected = false;
    persistSoon();
    updateCard(blogId);
    setStatus(`신청 완료 표시 — ${r.userName || blogId}`, 'ok');
  } else if (t.classList.contains('an-c-unrequest')) {
    r.requestedAt = null;
    r.requestStatus = null;
    persistSoon();
    updateCard(blogId);
  } else if (t.classList.contains('an-c-exclude')) {
    r.excludedAt = Date.now();
    r.selected = false;
    persistSoon();
    updateCard(blogId);
  } else if (t.classList.contains('an-c-unexclude')) {
    r.excludedAt = null;
    persistSoon();
    updateCard(blogId);
  } else if (t.classList.contains('an-c-already')) {
    r.alreadyNeighborAt = Date.now();
    r.selected = false;
    persistSoon();
    updateCard(blogId);
    setStatus(`이미 이웃으로 기억 — ${r.userName || blogId}`, 'ok');
  } else if (t.classList.contains('an-c-unalready')) {
    r.alreadyNeighborAt = null;
    persistSoon();
    updateCard(blogId);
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
  const auto = card.querySelector('.an-c-autotype');
  const copy = card.querySelector('.an-c-copy');
  const filled = !!ta.value.trim();
  if (auto) auto.disabled = !filled;
  if (copy) copy.disabled = !filled;
  persistSoon();
});

els.selectAll.addEventListener('change', () => {
  const want = els.selectAll.checked;
  for (const r of rows.values()) {
    if (isPending(r)) r.selected = want;
  }
  render();
});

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
  for (const r of rows.values()) r.selected = false;
  let n = 0;
  for (let i = from - 1; i <= to - 1 && i < list.length; i++) {
    const r = list[i];
    if (!isPending(r)) continue;
    r.selected = true; n++;
  }
  setStatus(`${from}~${to}번 중 ${n}명 선택`, n > 0 ? 'ok' : 'err');
  render();
});

els.rangeClear.addEventListener('click', () => {
  for (const r of rows.values()) r.selected = false;
  els.rangeFrom.value = '';
  els.rangeTo.value = '';
  setStatus('선택 해제', '');
  render();
});

els.genSel.addEventListener('click', runBatchGenerate);
els.autoSel.addEventListener('click', runBatchAutoComment);
els.reqSel?.addEventListener('click', runBatchAutoRequest);
els.reqDelay?.addEventListener('change', () => { try { localStorage.setItem('an_req_delay', els.reqDelay.value); } catch (_) {} });
els.recvLoad?.addEventListener('click', loadReceived);
els.recvAcceptAll?.addEventListener('click', runAcceptAll);
els.recvList?.addEventListener('click', async (e) => {
  const btn = e.target.closest('.an-recv-accept');
  if (!btn) return;
  if (running) { setRecvStatus('이미 실행 중', 'err'); return; }
  const idx = Number(btn.closest('.an-recv-row')?.dataset.idx);
  const it = recvItems.find(x => x.idx === idx);
  if (!it) return;
  running = true; els.stop.hidden = false; updateSelCount();
  try {
    const res = await acceptReceivedOne(it);
    setRecvStatus(res.ok ? `수락 — ${it.userName || it.blogId}` : `실패 — ${it.userName || it.blogId} (${res.reason || res.status})`, res.ok ? 'ok' : 'err');
    renderReceived();
  } finally {
    running = false; els.stop.hidden = true; updateSelCount();
  }
});

els.stop.addEventListener('click', async () => {
  running = false;
  setStatus('중지 요청됨 — 진행 중인 작업 마무리 후 정지합니다', '');
  if (runningTabId) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: runningTabId, allFrames: true },
        func: autoTypeAbortPageScript,
      });
    } catch (e) { console.warn('abort fail', e); }
  }
});

els.filterGroup?.addEventListener('click', (e) => {
  const btn = e.target.closest('.rp-filter-btn');
  if (!btn) return;
  currentFilter = btn.dataset.filter;
  els.filterGroup.querySelectorAll('.rp-filter-btn').forEach(b => b.classList.toggle('active', b === btn));
  render();
});

els.reset.addEventListener('click', async () => {
  if (!(await confirmDialog('이웃 추가 기록을 모두 삭제합니다.', { danger: true, okText: '삭제' }))) return;
  await clearAddNeighborStore();
  rows.clear();
  setStatus('리셋 완료', 'ok');
  render();
});
