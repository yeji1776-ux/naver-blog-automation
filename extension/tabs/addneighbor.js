// 이웃 추가 탭 — 글 URL → 댓글자 수집 → 목록 표시.
// 각 댓글자의 "최신 게시글"을 RSS로 찾아 Gemini 댓글 생성 → 검토/수정 → 자동 댓글 등록.
// (이웃 새글 탭과 동일한 댓글 기계를 사용 — 선택 일괄 처리/묶음 휴식/네이버 제한 대응 포함)
// 이웃 신청 자체는 네이버 보안(referer/opener)으로 막혀 수동 — "블로그 열기" + 메시지 복사 후 "신청 완료" 표시.

import {
  getSettings,
  getAddNeighborStore, setAddNeighborStore, clearAddNeighborStore,
  getAddNeighborMessage, setAddNeighborMessage,
  listStyleSamples,
  getBatchPacing,
} from '../lib/settings.js';
import { scrapeCommentsPageScript } from '../lib/comment-scrape.js';
import { confirmDialog } from '../lib/ui-dialog.js';
import {
  SPEED_PRESETS,
  autoTypeMainCommentPageScript,
  autoTypeAbortPageScript,
  installDialogHookPageScript,
} from '../lib/auto-type.js';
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
};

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
  render();
})();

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
      tag = `<span class="rp-tag" style="background:#fef2f2;color:#b91c1c">제외됨</span>`;
    } else if (isAlreadyNeighbor(r)) {
      tag = `<span class="rp-tag" style="background:#f4f4f5;color:#52525b" title="${escapeHtml(new Date(r.alreadyNeighborAt).toLocaleString('ko-KR'))}">이미 이웃</span>`;
    } else if (isRequested(r)) {
      tag = `<span class="rp-tag submitted" title="${escapeHtml(new Date(r.requestedAt).toLocaleString('ko-KR'))}">✓ 신청 완료</span>`;
    } else {
      tag = `<span class="rp-tag pending">미처리</span>`;
    }

    const pending = isPending(r);
    const commented = isCommented(r);
    const checkboxHtml = (pending && !commented)
      ? `<input type="checkbox" class="an-cb" ${r.selected ? 'checked' : ''} />`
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
      actions = `
        <a target="_blank" href="https://blog.naver.com/${escapeHtml(r.blogId)}" style="${buttonStyle} color:#2563eb; font-weight:600;">블로그 열기</a>
        <button class="an-c-mark" type="button" title="신청 완료로 표시">신청 완료</button>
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
  const total = Array.from(rows.values()).filter(isCommentActionable).length;
  const sel = Array.from(rows.values()).filter(r => r.selected && isCommentActionable(r)).length;
  els.selCount.textContent = total ? `${sel}/${total}` : '';
  els.selectAll.checked = false;
  els.genSel.disabled = sel === 0 || running;
  els.autoSel.disabled = sel === 0 || running;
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
  const cfg = { ...speedPreset, submit: true, scrollMode: 'instant' };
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

  // ── 이웃 신청 상태 ── (배치 중에도 카드 단위 갱신으로 충돌 방지)
  if (t.classList.contains('an-c-mark')) {
    r.requestedAt = Date.now();
    r.selected = false;
    persistSoon();
    updateCard(blogId);
    setStatus(`신청 완료 표시 — ${r.userName || blogId}`, 'ok');
  } else if (t.classList.contains('an-c-unrequest')) {
    r.requestedAt = null;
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
    if (isCommentActionable(r)) r.selected = want;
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
    if (!isCommentActionable(r)) continue;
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
