import {
  getSettings, listStyleSamples,
  getReplyStore, setReplyStore, clearReplyStore,
  getBatchPacing,
  getSpamKeywords, setSpamKeywords, matchSpamKeyword,
} from '../lib/settings.js';
import { generate } from '../lib/gemini.js';
import { buildReplyToComment } from '../lib/prompts.js';
import {
  fetchRecentPosts, fetchPostInfo, postViewUrl,
} from '../lib/naver-scrape.js';
import { scrapeCommentsPageScript } from '../lib/comment-scrape.js';
import { SPEED_PRESETS, autoTypeCommentReplyPageScript, autoTypeAbortPageScript, installDialogHookPageScript } from '../lib/auto-type.js';
import { confirmDialog, promptDialog } from '../lib/ui-dialog.js';

const $ = (id) => document.getElementById(id);
const els = {
  fetchN: $('rp-fetch-n'),
  fetch: $('rp-fetch'),
  filterGroup: document.querySelector('.rp-filter-group'),
  collapseAll: $('rp-collapse-all'),
  genAll: $('rp-gen-all'),
  autoAll: $('rp-auto-all'),
  speed: $('rp-speed'),
  stop: $('rp-stop'),
  reset: $('rp-reset'),
  spamKw: $('rp-spam-kw'),
  status: $('rp-status'),
  posts: $('rp-posts'),
};

let autoTypeRunning = false;
let spamKeywords = [];   // 체험단/부업 등 자동 제외 키워드

// 스팸 자동 제외 여부 — spamOverride(사용자가 "답글 허용")가 있으면 제외 안 함.
function spamHitOf(c) { return c.spamOverride ? '' : matchSpamKeyword(c, spamKeywords); }
function isHiddenComment(c) { return !!c.excludedAt || !!spamHitOf(c); }

// UI state — 새로고침 시 휘발
let currentFilter = 'incomplete';  // 'all' | 'incomplete' | 'complete'
const collapsed = new Set();       // logNo 들 — 접힌 카드

// 댓글 타이핑만 20% 느리게 — 스크롤/대기 시간은 그대로 (자연스러운 속도감)
const COMMENT_TYPING_SCALE = 1.7;
function scaleTyping(preset) {
  return {
    ...preset,
    minMs:        Math.round(preset.minMs        * COMMENT_TYPING_SCALE),
    maxMs:        Math.round(preset.maxMs        * COMMENT_TYPING_SCALE),
    jamoMinMs:    Math.round(preset.jamoMinMs    * COMMENT_TYPING_SCALE),
    jamoMaxMs:    Math.round(preset.jamoMaxMs    * COMMENT_TYPING_SCALE),
    typoPauseMin: Math.round(preset.typoPauseMin * COMMENT_TYPING_SCALE),
    typoPauseMax: Math.round(preset.typoPauseMax * COMMENT_TYPING_SCALE),
    paraPauseMin: Math.round(preset.paraPauseMin * COMMENT_TYPING_SCALE),
    paraPauseMax: Math.round(preset.paraPauseMax * COMMENT_TYPING_SCALE),
  };
}

// ────────────────────────────────────────────────────────────
// 영구 저장 — state Map ↔ chrome.storage.local (reply_store_v1)
// ────────────────────────────────────────────────────────────
let saveTimer = null;
function persistStateSoon() {
  // 빠른 연속 변경(타이핑 등)에 대비해 디바운스
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(persistStateNow, 250);
}
async function persistStateNow() {
  saveTimer = null;
  const store = {};
  for (const [logNo, s] of state) {
    store[logNo] = {
      post: s.post,
      summary: s.summary,
      fetchedAt: s.fetchedAt || Date.now(),
      comments: s.comments.map(c => ({
        commentNo: c.commentNo,
        parentCommentNo: c.parentCommentNo,
        userName: c.userName,
        userBlogUrl: c.userBlogUrl,
        contents: c.contents,
        regTime: c.regTime,
        isReply: c.isReply,
        deleted: c.deleted,
        replyAllCount: c.replyAllCount,
        isMine: c.isMine,
        draft: c.draft || '',
        edited: c.edited || '',
        submittedAt: c.submittedAt || null,
        submittedText: c.submittedText || null,
        autoDone: c.autoDone || false,
        excludedAt: c.excludedAt || null,
        spamOverride: c.spamOverride || false,
      })),
    };
  }
  try { await setReplyStore(store); } catch (e) { console.warn('persist fail', e); }
}

// 스크랩 결과 + 기존 저장본 머지 — draft/edited/submitted* 보존
function mergeScrapedComments(existing, scraped) {
  const oldByNo = new Map((existing || []).map(c => [c.commentNo, c]));
  return scraped.map(c => {
    const old = oldByNo.get(c.commentNo);
    // 스크랩에서 "내 답글이 이미 달림"이 확인되면(hasMyReply) 완료로 굳혀 다시는 대상에 안 오르게 한다.
    // — 접힘/다음 페이지 답글을 못 보고 중복으로 또 다는 문제의 최종 방어선.
    const myReplyDetected = c.hasMyReply && !old?.submittedAt;
    return {
      commentNo: c.commentNo,
      parentCommentNo: c.parentCommentNo || c.commentNo,
      userName: c.userName,
      userBlogUrl: c.userBlogUrl || old?.userBlogUrl || '',
      contents: c.contents,
      regTime: c.regTime,
      isReply: false,
      deleted: false,
      replyAllCount: c.hasReplies ? 1 : (old?.submittedAt ? 1 : 0),
      isMine: c.isMine,
      draft: old?.draft || '',
      edited: old?.edited || '',
      submittedAt: old?.submittedAt || (myReplyDetected ? Date.now() : null),
      submittedText: old?.submittedText || (myReplyDetected ? '(이미 단 답글이 감지되어 완료 처리됨)' : null),
      // autoDone: 내가 도구로 직접 단 답글이 아니라 "이미 달려있던 답글이 감지돼" 완료 처리된 건.
      // 이웃 답방은 내가 실제로 답글 단 사람만 대상으로 삼아야 하므로 이 플래그로 구분한다.
      autoDone: old?.autoDone ?? (myReplyDetected ? true : false),
      excludedAt: old?.excludedAt || null,
      spamOverride: old?.spamOverride || false,
      generating: false,
    };
  });
}

async function loadStateFromStorage() {
  const store = await getReplyStore();
  state.clear();
  for (const logNo of Object.keys(store)) {
    const s = store[logNo];
    state.set(logNo, {
      post: s.post,
      summary: s.summary,
      fetchedAt: s.fetchedAt,
      comments: (s.comments || []).map(c => ({ ...c, generating: false })),
    });
  }
}

let apiKey = '';
let myBlogId = '';
let styleHint = '';   // 스타일 학습 글에서 추출한 톤 힌트
// 메모리 상태: postsState[logNo] = { post, summary, comments: [{commentNo, contents, userName, draft, edited}] }
const state = new Map();

function setStatus(text, cls = '') {
  els.status.textContent = text;
  els.status.className = `status ${cls}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function fmtRegTime(s) {
  if (!s) return '';
  // cbox regTime은 보통 "2024-05-20T14:32:01+0900" 또는 epoch
  if (/^\d+$/.test(String(s))) return new Date(Number(s)).toLocaleString('ko-KR');
  const d = new Date(s);
  return isNaN(d) ? String(s) : d.toLocaleString('ko-KR');
}

function summarizeBody(body, max = 1200) {
  if (!body) return '';
  const s = body.replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function buildStyleHint(samples) {
  // 답글은 길지 않으니 1~2개 글의 도입부만 톤 학습용으로 발췌.
  const cut = samples.slice(0, 2).map(s => (s.body || '').slice(0, 600)).filter(Boolean);
  return cut.length ? `## 내 평소 글의 말투 샘플\n${cut.join('\n---\n')}` : '';
}

async function loadPosts() {
  if (!myBlogId) { setStatus('설정에서 블로그 ID부터 등록하세요', 'err'); return; }
  if (!apiKey) { setStatus('설정에서 Gemini API 키부터 등록하세요', 'err'); return; }

  els.fetch.disabled = true;
  els.posts.innerHTML = '<div class="rp-empty">최근 글 가져오는 중...</div>';
  try {
    const raw = els.fetchN.value;
    const n = raw === 'all' ? Infinity : (Number(raw) || 5);
    setStatus(`최근 글 ${raw === 'all' ? '전체' : n + '개'} 가져오는 중...`);
    const posts = await fetchRecentPosts(myBlogId, n);
    const valid = posts.filter(p => p.logNo);
    if (!valid.length) { setStatus('가져온 글이 없습니다', 'err'); render(); return; }
    renderSelectPanel(valid);
    setStatus(`${valid.length}개 글 — 댓글을 가져올 글을 선택하세요`, '');
  } catch (err) {
    console.error(err);
    setStatus(`실패: ${err.message}`, 'err');
    render();
  } finally {
    els.fetch.disabled = false;
  }
}

function renderSelectPanel(posts) {
  const rows = posts.map((p, i) => {
    const has = state.has(p.logNo);
    const submitted = has ? state.get(p.logNo).comments.filter(c => c.submittedAt).length : 0;
    const pending = has ? pickUnansweredFromState(state.get(p.logNo).comments).length : 0;
    const subInfo = has
      ? `<span class="rp-sel-sub">${pending > 0 ? `미답글 ${pending}` : '미답글 없음'}${submitted > 0 ? ` · 등록 ${submitted}` : ''} (저장됨)</span>`
      : `<span class="rp-sel-sub">처음 스캔</span>`;
    return `<li>
      <label>
        <input type="checkbox" class="rp-sel-cb" data-logno="${escapeHtml(p.logNo)}" data-idx="${i}" checked />
        <div class="info">
          <div class="t">${escapeHtml(p.title || '(제목 없음)')}</div>
          ${subInfo}
        </div>
      </label>
    </li>`;
  }).join('');

  els.posts.innerHTML = `
    <div class="rp-select-panel">
      <div class="rp-select-bar">
        <button id="rp-sel-all" type="button">전체 선택</button>
        <button id="rp-sel-none" type="button">전체 해제</button>
        <button id="rp-sel-only-new" type="button">처음 글만</button>
        <span class="rp-sel-spacer"></span>
        <button id="rp-sel-cancel" type="button">취소</button>
        <button id="rp-sel-confirm" type="button" class="primary">선택한 글 댓글 불러오기 (<span id="rp-sel-count">${posts.length}</span>)</button>
      </div>
      <ul class="rp-select-list">${rows}</ul>
    </div>`;

  const cbs = () => els.posts.querySelectorAll('.rp-sel-cb');
  const countEl = () => document.getElementById('rp-sel-count');
  const updateCount = () => {
    const n = [...cbs()].filter(c => c.checked).length;
    if (countEl()) countEl().textContent = n;
  };
  els.posts.querySelectorAll('.rp-sel-cb').forEach(cb => cb.addEventListener('change', updateCount));
  document.getElementById('rp-sel-all').addEventListener('click', () => { cbs().forEach(c => c.checked = true); updateCount(); });
  document.getElementById('rp-sel-none').addEventListener('click', () => { cbs().forEach(c => c.checked = false); updateCount(); });
  document.getElementById('rp-sel-only-new').addEventListener('click', () => {
    // 저장 안 된 글(처음 스캔)만 체크
    cbs().forEach(c => { c.checked = !state.has(c.dataset.logno); });
    updateCount();
  });
  document.getElementById('rp-sel-cancel').addEventListener('click', () => {
    render();
    setStatus('취소됨', '');
  });
  document.getElementById('rp-sel-confirm').addEventListener('click', () => {
    const selectedLogNos = new Set([...cbs()].filter(c => c.checked).map(c => c.dataset.logno));
    if (!selectedLogNos.size) { setStatus('선택된 글이 없습니다', 'err'); return; }
    const selected = posts.filter(p => selectedLogNos.has(String(p.logNo)));
    scrapeSelectedPosts(selected);
  });
}

async function scrapeSelectedPosts(posts) {
  els.fetch.disabled = true;
  els.genAll.disabled = true;
  els.autoAll.disabled = true;
  els.posts.innerHTML = '<div class="rp-empty">선택한 글 댓글 수집 중...</div>';

  try {
    // 동시 처리 — 글 N개를 한 줄로 줄세우면 너무 오래걸려서 3개씩 병렬로 백그라운드 탭 띄움.
    // (4~5개 이상 동시는 네이버에서 throttle/순간 부하 → 오히려 느려질 수 있음)
    const CONCURRENCY = 3;
    const tasks = posts.filter(p => p.logNo);
    let done = 0;
    setStatus(`글별 댓글 수집 중... (0/${tasks.length}) — 동시 ${Math.min(CONCURRENCY, tasks.length)}개 처리`);

    let idx = 0;
    async function workerLoop() {
      while (idx < tasks.length) {
        const my = idx++;
        const p = tasks[my];
        try {
          // 본문 fetch와 댓글 스크랩을 한 글 안에서는 병렬로 — 본문은 RSS-like fetch, 댓글은 탭
          const [info, commentsAll] = await Promise.all([
            fetchPostInfo(myBlogId, p.logNo).catch(() => null),
            scrapeCommentsViaTab(p.logNo).catch(e => { console.warn('scrape fail', p.logNo, e); return []; }),
          ]);
          const body = info?.body || '';
          const prev = state.get(p.logNo);
          state.set(p.logNo, {
            post: p,
            summary: `${p.title}\n\n${summarizeBody(body)}`,
            fetchedAt: Date.now(),
            comments: mergeScrapedComments(prev?.comments, commentsAll),
          });
          persistStateSoon();
        } catch (e) {
          console.warn('post load failed', p.logNo, e);
        } finally {
          done++;
          setStatus(`글별 댓글 수집 중... (${done}/${tasks.length}) — "${(p.title || '').slice(0, 30)}"`);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, workerLoop));

    render();
    const totalUnanswered = [...state.values()].reduce(
      (sum, s) => sum + pickUnansweredFromState(s.comments).length, 0,
    );
    setStatus(`완료 — 미답글 ${totalUnanswered}개`, 'ok');
    els.genAll.disabled = totalUnanswered === 0;
    els.autoAll.disabled = totalUnanswered === 0;
  } catch (err) {
    console.error(err);
    setStatus(`실패: ${err.message}`, 'err');
  } finally {
    els.fetch.disabled = false;
  }
}

function pickUnansweredFromState(comments) {
  return comments.filter(c => !c.isReply && !c.deleted && !c.isMine && c.replyAllCount === 0 && !c.submittedAt && !isHiddenComment(c));
}

// 백그라운드 탭을 열어 PostView를 로드 → cbox 스크래퍼 주입 → 댓글 수집 → 탭 닫기
async function scrapeCommentsViaTab(logNo) {
  const url = postViewUrl(myBlogId, logNo);
  let tab = null;
  try {
    tab = await new Promise(r => chrome.tabs.create({ url, active: false }, r));
    // load complete 대기
    await new Promise((resolve) => {
      const fn = (id, info) => {
        if (id === tab.id && info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(fn);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(fn);
      setTimeout(() => { chrome.tabs.onUpdated.removeListener(fn); resolve(); }, 15000);
    });
    // 페이지 렌더 안정화 잠깐
    await new Promise(r => setTimeout(r, 800));
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: scrapeCommentsPageScript,
      args: [myBlogId],
    });
    const ok = results.find(r => r.result?.ok);
    if (!ok) {
      console.warn('[scrape] no result', logNo, results.map(r => r.result));
      return [];
    }
    console.log(`[scrape] ${logNo}: ${ok.result.comments.length}개 (페이지 ${ok.result.pages})`);
    return ok.result.comments;
  } catch (e) {
    console.warn('scrapeCommentsViaTab fail', logNo, e);
    return [];
  } finally {
    if (tab?.id) { try { await chrome.tabs.remove(tab.id); } catch (_) {} }
  }
}

function render() {
  if (state.size === 0) {
    els.posts.innerHTML = '<div class="rp-empty">불러온 글이 없습니다.</div>';
    return;
  }
  const filter = currentFilter;   // 'all' | 'incomplete' | 'complete'
  const frag = document.createDocumentFragment();

  // 표시 여부 — '완료' = 내가 답글 등록한 항목(submittedAt)
  //              '미완료' = submittedAt 없음 + 남이 단 답글도 없음
  //              '제외됨' = 스팸 키워드 매칭 또는 수동 제외
  const shouldShow = (c) => {
    if (c.isReply || c.deleted || c.isMine) return false;
    if (filter === 'excluded')   return isHiddenComment(c);
    if (isHiddenComment(c)) return false;   // 일반 필터에선 제외 항목 숨김
    if (filter === 'complete')   return !!c.submittedAt;
    if (filter === 'incomplete') return !c.submittedAt && !(c.replyAllCount > 0);
    return true; // 'all'
  };

  for (const [logNo, s] of state) {
    const visible = s.comments.filter(shouldShow);

    const card = document.createElement('section');
    card.className = 'rp-post';
    card.dataset.logno = logNo;

    const unansweredCount = pickUnansweredFromState(s.comments).length;
    const submittedCount = s.comments.filter(c => c.submittedAt).length;
    const totalTop = s.comments.filter(c => !c.isReply && !c.deleted && !c.isMine).length;

    const isCollapsed = collapsed.has(logNo);
    if (isCollapsed) card.classList.add('rp-collapsed');
    card.innerHTML = `
      <div class="rp-post-head">
        <button class="rp-toggle" type="button" aria-label="접기/펴기" title="접기/펴기">${isCollapsed ? '▶' : '▼'}</button>
        <a href="${escapeHtml(postViewUrl(myBlogId, logNo))}" target="_blank" class="rp-title">${escapeHtml(s.post.title || '(제목 없음)')}</a>
        <div class="rp-meta">
          미답글 ${unansweredCount} / 등록 ${submittedCount} / 댓글 ${totalTop}
          <button class="rp-gen-post" type="button" ${unansweredCount === 0 ? 'disabled' : ''}>이 글 답글 모두 생성</button>
          <button class="rp-auto-post" type="button" ${unansweredCount === 0 ? 'disabled' : ''}>이 글 자동 등록</button>
        </div>
      </div>
      <ul class="rp-comments"${isCollapsed ? ' hidden' : ''}>
        ${visible.length === 0 ? '<li class="rp-empty">표시할 댓글이 없습니다.</li>' : ''}
      </ul>
    `;
    const ul = card.querySelector('.rp-comments');
    for (const c of visible) {
      const li = document.createElement('li');
      const spamKw = spamHitOf(c);
      const hidden = isHiddenComment(c);
      li.className = 'rp-comment' + (c.submittedAt ? ' rp-comment-submitted' : '') + (hidden ? ' rp-excluded' : '');
      li.dataset.commentNo = c.commentNo;
      let tag;
      if (hidden) {
        const label = c.excludedAt ? '제외됨' : `스팸: ${spamKw}`;
        tag = `<span class="rp-tag" style="background:#fef2f2;color:#b91c1c">${escapeHtml(label)}</span>`;
      } else if (c.submittedAt) {
        tag = `<span class="rp-tag submitted" title="${fmtRegTime(c.submittedAt)}에 등록">✓ 답글 등록됨</span>`;
      } else if (c.replyAllCount > 0) {
        tag = `<span class="rp-tag answered">답글 ${c.replyAllCount}</span>`;
      } else {
        tag = `<span class="rp-tag pending">미답글</span>`;
      }
      if (hidden) {
        li.style.opacity = '0.6';
        const unbtn = c.excludedAt
          ? `<button class="rp-c-unexclude" type="button">제외 해제</button>`
          : `<button class="rp-c-spam-allow" type="button" title="이 댓글은 스팸 아님 — 답글 대상에 포함">답글 허용</button>`;
        li.innerHTML = `
          <div class="rp-c-head">
            <span class="rp-c-user">${escapeHtml(c.userName)}</span>
            ${tag}
            <span class="rp-c-time">${escapeHtml(fmtRegTime(c.regTime))}</span>
          </div>
          <div class="rp-c-body">${escapeHtml(c.contents)}</div>
          <div class="rp-c-actions">${unbtn}</div>
        `;
      } else if (c.submittedAt) {
        // 등록 완료 — 내가 단 답글 본문을 보여주고 액션은 숨김
        li.innerHTML = `
          <div class="rp-c-head">
            <span class="rp-c-user">${escapeHtml(c.userName)}</span>
            ${tag}
            <span class="rp-c-time">${escapeHtml(fmtRegTime(c.regTime))}</span>
          </div>
          <div class="rp-c-body">${escapeHtml(c.contents)}</div>
          <div class="rp-c-submitted-block">
            <div class="rp-c-submitted-label">→ 내가 단 답글 (${escapeHtml(fmtRegTime(c.submittedAt))})</div>
            <div class="rp-c-submitted-text">${escapeHtml(c.submittedText || '')}</div>
          </div>
        `;
      } else {
        li.innerHTML = `
          <div class="rp-c-head">
            <span class="rp-c-user">${escapeHtml(c.userName)}</span>
            ${tag}
            <span class="rp-c-time">${escapeHtml(fmtRegTime(c.regTime))}</span>
          </div>
          <div class="rp-c-body">${escapeHtml(c.contents)}</div>
          <div class="rp-c-actions">
            <button class="rp-c-gen" type="button">${c.draft ? '다시 생성' : 'Gemini 답글'}</button>
            <button class="rp-c-autotype" type="button" ${c.draft || c.edited ? '' : 'disabled'}>자동 입력</button>
            <button class="rp-c-copy" type="button" ${c.draft || c.edited ? '' : 'disabled'}>복사</button>
            <a class="rp-c-link" target="_blank" href="${escapeHtml(postViewUrl(myBlogId, logNo))}#comment${escapeHtml(c.commentNo)}">글에서 열기</a>
            <button class="rp-c-exclude" type="button" title="이 댓글 영구 제외 (답글 안 달기)" style="margin-left:auto; color:#b91c1c">제외</button>
          </div>
          <textarea class="rp-c-draft" rows="3" placeholder="Gemini 답글이 여기에 표시됩니다. 직접 편집 가능.">${escapeHtml(c.edited || c.draft || '')}</textarea>
        `;
      }
      ul.appendChild(li);
    }

    frag.appendChild(card);
  }
  els.posts.innerHTML = '';
  els.posts.appendChild(frag);
}

async function generateOne(logNo, commentNo) {
  const s = state.get(logNo);
  if (!s) return { ok: false, reason: 'no-post-state' };
  const c = s.comments.find(x => x.commentNo === commentNo);
  if (!c) return { ok: false, reason: 'no-comment' };
  if (c.generating) return { ok: false, reason: 'already-generating' };
  c.generating = true;
  const li = els.posts.querySelector(`.rp-post[data-logno="${logNo}"] .rp-comment[data-comment-no="${commentNo}"]`);
  const btn = li?.querySelector('.rp-c-gen');
  if (btn) { btn.disabled = true; btn.textContent = '생성 중...'; }
  try {
    const p = buildReplyToComment({ postSummary: s.summary, commentText: c.contents });
    const sys = styleHint ? `${p.system}\n\n${styleHint}` : p.system;
    const text = (await generate({ apiKey, model: 'gemini-2.5-flash-lite', system: sys, user: p.user, temperature: 0.8 })).trim();
    c.draft = text;
    c.edited = '';
    persistStateSoon();
    const ta = li?.querySelector('.rp-c-draft');
    if (ta) ta.value = text;
    const copyBtn = li?.querySelector('.rp-c-copy');
    if (copyBtn) copyBtn.disabled = false;
    const autoBtn = li?.querySelector('.rp-c-autotype');
    if (autoBtn) autoBtn.disabled = false;
    if (btn) btn.textContent = '다시 생성';
    return { ok: true };
  } catch (e) {
    console.error('[gen] fail', logNo, commentNo, e);
    if (btn) btn.textContent = 'Gemini 답글';
    // 카드에 표시 — placeholder 옆에 작은 경고
    const ta = li?.querySelector('.rp-c-draft');
    if (ta) {
      ta.placeholder = `[실패: ${e.message.slice(0, 80)}] — 다시 생성 버튼으로 재시도`;
      ta.style.borderColor = '#fca5a5';
    }
    return { ok: false, reason: e.message };
  } finally {
    c.generating = false;
    if (btn) btn.disabled = false;
  }
}

// 동시 N개씩 처리 — 유료 티어 가정. RPM 한도가 충분하므로 4로 유지.
// generateOne 실패는 throw하지 않고 호출자가 결과 알 수 있도록 ok flag 반환.
const GEN_CONCURRENCY = 4;
async function runGenBatch(targets, statusLabel) {
  let idx = 0, ok = 0, fail = 0;
  const failures = []; // { logNo, commentNo, userName, reason }
  async function worker() {
    while (idx < targets.length) {
      const i = idx++;
      const t = targets[i];
      const res = await generateOne(t.logNo, t.commentNo);
      if (res?.ok) ok++;
      else { fail++; failures.push({ ...t, reason: res?.reason || 'unknown' }); }
      setStatus(`${statusLabel} (${ok + fail}/${targets.length}) — 성공 ${ok}${fail ? ` / 실패 ${fail}` : ''}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(GEN_CONCURRENCY, targets.length) }, worker));
  return { ok, fail, failures };
}

function reportGenResult(label, total, ok, fail, failures) {
  if (fail === 0) {
    setStatus(`${label} 완료 — ${ok}개 성공`, 'ok');
    return;
  }
  // 실패 사유 요약 — 동일 사유 카운트
  const reasonCount = {};
  for (const f of failures) {
    const key = (f.reason || '').slice(0, 80);
    reasonCount[key] = (reasonCount[key] || 0) + 1;
  }
  const topReason = Object.entries(reasonCount).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  setStatus(
    `${label} 완료 — 성공 ${ok} / 실패 ${fail} — 실패한 카드의 "Gemini 답글" 버튼으로 개별 재시도 가능 (${topReason})`,
    'err',
  );
  console.warn('[generate] failures:', failures);
}

async function generateAllForPost(logNo) {
  const s = state.get(logNo);
  if (!s) return;
  const targets = pickUnansweredFromState(s.comments)
    .filter(c => !c.draft)
    .map(c => ({ logNo, commentNo: c.commentNo, userName: c.userName }));
  if (!targets.length) return;
  const { ok, fail, failures } = await runGenBatch(targets, '이 글 생성 중...');
  reportGenResult('이 글 답글 생성', targets.length, ok, fail, failures);
}

async function generateAll() {
  els.genAll.disabled = true;
  try {
    const allTargets = [];
    for (const [logNo, s] of state) {
      for (const c of pickUnansweredFromState(s.comments)) {
        if (!c.draft) allTargets.push({ logNo, commentNo: c.commentNo, userName: c.userName });
      }
    }
    if (!allTargets.length) { setStatus('생성할 답글이 없습니다', 'ok'); return; }
    const { ok, fail, failures } = await runGenBatch(allTargets, '전체 생성 중...');
    reportGenResult('전체 답글 생성', allTargets.length, ok, fail, failures);
  } finally {
    els.genAll.disabled = false;
  }
}

// 이벤트 위임 — 동적 카드에 한 번에 처리
els.posts.addEventListener('click', async (e) => {
  const target = e.target;
  const card = target.closest('.rp-post');
  if (!card) return;
  const logNo = card.dataset.logno;
  const commentEl = target.closest('.rp-comment');
  const commentNo = commentEl?.dataset.commentNo;

  const findComment = () => state.get(logNo)?.comments.find(x => x.commentNo === commentNo);

  if (target.classList.contains('rp-c-exclude') && commentNo) {
    const c = findComment();
    if (c) { c.excludedAt = Date.now(); persistStateSoon(); render(); setStatus(`제외됨 — ${c.userName}`, ''); }
  } else if (target.classList.contains('rp-c-unexclude') && commentNo) {
    const c = findComment();
    if (c) { c.excludedAt = null; persistStateSoon(); render(); setStatus(`제외 해제 — ${c.userName}`, 'ok'); }
  } else if (target.classList.contains('rp-c-spam-allow') && commentNo) {
    const c = findComment();
    if (c) { c.spamOverride = true; persistStateSoon(); render(); setStatus(`답글 대상에 포함 — ${c.userName}`, 'ok'); }
  } else if (target.classList.contains('rp-c-gen') && commentNo) {
    await generateOne(logNo, commentNo);
  } else if (target.classList.contains('rp-c-copy') && commentNo) {
    const ta = commentEl.querySelector('.rp-c-draft');
    const text = (ta?.value || '').trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setStatus('클립보드 복사됨', 'ok');
    } catch (err) {
      setStatus(`복사 실패: ${err.message}`, 'err');
    }
  } else if (target.classList.contains('rp-c-autotype') && commentNo) {
    const ta = commentEl.querySelector('.rp-c-draft');
    const text = (ta?.value || '').trim();
    if (!text) { setStatus('답글이 비어있습니다', 'err'); return; }
    await autoTypeReply(logNo, commentNo, text, target);
  } else if (target.classList.contains('rp-gen-post')) {
    target.disabled = true;
    try { await generateAllForPost(logNo); } finally { target.disabled = false; }
  } else if (target.classList.contains('rp-auto-post')) {
    target.disabled = true;
    try { await autoTypeAllForPost(logNo); } finally { target.disabled = false; }
  } else if (target.classList.contains('rp-toggle') || target.classList.contains('rp-title')) {
    // 카드 접기/펴기 — 제목 클릭 시에도 동작. 단, 제목은 새 탭 열기와 겹치니 토글 버튼만 막아둠
    if (target.classList.contains('rp-toggle')) {
      if (collapsed.has(logNo)) collapsed.delete(logNo); else collapsed.add(logNo);
      render();
    }
  }
});

// 편집 동기화 — 사용자가 textarea 수정하면 state에 반영
els.posts.addEventListener('input', (e) => {
  const ta = e.target.closest?.('.rp-c-draft');
  if (!ta) return;
  const card = ta.closest('.rp-post');
  const commentEl = ta.closest('.rp-comment');
  if (!card || !commentEl) return;
  const s = state.get(card.dataset.logno);
  const c = s?.comments.find(x => x.commentNo === commentEl.dataset.commentNo);
  if (c) { c.edited = ta.value; persistStateSoon(); }
});

els.fetch.addEventListener('click', loadPosts);
els.genAll.addEventListener('click', generateAll);

// 필터 버튼
els.filterGroup?.addEventListener('click', (e) => {
  const btn = e.target.closest('.rp-filter-btn');
  if (!btn) return;
  currentFilter = btn.dataset.filter;
  els.filterGroup.querySelectorAll('.rp-filter-btn').forEach(b => b.classList.toggle('active', b === btn));
  render();
});

// 전체 접기/펴기
els.collapseAll?.addEventListener('click', () => {
  const anyOpen = Array.from(state.keys()).some(k => !collapsed.has(k));
  if (anyOpen) {
    for (const k of state.keys()) collapsed.add(k);
    els.collapseAll.textContent = '⇅ 전체 펴기';
  } else {
    collapsed.clear();
    els.collapseAll.textContent = '⇅ 전체 접기';
  }
  render();
});

// ────────────────────────────────────────────────────────────
// 자동 입력 — cbox 댓글의 "답글" 버튼을 눌러 열린 textarea에 타이핑.
// 대상 페이지: blog.naver.com/PostView.naver?blogId=...&logNo=...
// ────────────────────────────────────────────────────────────
async function findPostTab(logNo) {
  // match pattern은 query string의 와일드카드를 지원 안 함 → 호스트로 모은 뒤 코드로 필터.
  // 우리가 여는 탭은 PostView.naver?...&logNo=... 형태뿐이다. 이것만 정확히 재사용하고,
  // 그 외(블로거가 보고 있던 블로그 홈/피드 등)는 절대 잡지 않는다.
  // 예전엔 url.includes(logNo) 같은 느슨한 폴백이 있어 엉뚱한 탭을 잡아 입력이 조용히 실패했다.
  const tabs = await chrome.tabs.query({ url: ['https://blog.naver.com/PostView.naver*'] });
  const ln = String(logNo);
  return tabs.find(t => (t.url || '').includes(`logNo=${ln}`)) || null;
}

async function openPostTab(logNo) {
  const url = postViewUrl(myBlogId, logNo);
  return new Promise(resolve => {
    chrome.tabs.create({ url, active: true }, (tab) => {
      // 댓글 영역 로딩 대기
      const tid = tab.id;
      const onUpd = (id, info) => {
        if (id !== tid) return;
        if (info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(onUpd);
          // 댓글 영역 렌더링까지 살짝 더 기다림
          setTimeout(() => resolve(tab), 1500);
        }
      };
      chrome.tabs.onUpdated.addListener(onUpd);
      setTimeout(() => { chrome.tabs.onUpdated.removeListener(onUpd); resolve(tab); }, 8000);
    });
  });
}

// 한 댓글에 대해 자동입력+등록 실행. 탭 준비/확인 다이얼로그는 호출부 책임.
// returns { ok, submitted, typed, reason }
async function runAutoTypeOnce(tab, logNo, commentNo, text, opts = {}) {
  const speed = { ...scaleTyping(SPEED_PRESETS[els.speed.value] || SPEED_PRESETS.normal), submit: true };
  if (opts.scrollMode) speed.scrollMode = opts.scrollMode;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      world: 'MAIN',
      func: installDialogHookPageScript,
    });
  } catch (_) {}
  // 페이지 스크립트가 어떤 이유로든 끝나지 않으면(주입 실패·예외·무한 대기) await가
  // 영원히 매달려 자동입력 상태가 박히고 UI가 멈춘다. 타임아웃으로 항상 빠져나오게 한다.
  const EXEC_TIMEOUT_MS = 180000;   // 긴 글 한글 타자 + 등록 검증 여유분
  let results;
  try {
    results = await Promise.race([
      chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: autoTypeCommentReplyPageScript,
        args: [String(commentNo), text, speed, myBlogId],
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), EXEC_TIMEOUT_MS)),
    ]);
  } catch (e) {
    // 멈춤/실패 — 페이지에 중단 신호를 보내고 실패로 마무리(호출부 finally가 상태를 푼다).
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: autoTypeAbortPageScript,
      });
    } catch (_) {}
    return { ok: false, reason: e.message === 'timeout' ? '시간 초과(페이지 무응답)' : `주입 실패: ${e.message}` };
  }
  console.log('[reply autotype]', logNo, commentNo, results.map(r => r.result));
  const limited = results.find(r => r.result?.limited);
  if (limited) return { ok: false, limited: true, hardLimit: !!limited.result?.hardLimit, reason: 'rate-limited', limitMsg: limited.result?.limitMsg || '' };
  const alreadyMine = results.find(r => r.result?.alreadyMine);
  if (alreadyMine) return { ok: false, alreadyMine: true, reason: 'already-mine' };
  const ok = results.find(r => r.result?.ok);
  if (ok) return ok.result;
  const reasons = results.map(r => r.result?.reason).filter(Boolean).join(', ');
  return { ok: false, reason: reasons || 'no-target' };
}

// 글 탭을 준비한다 — 우리가 연 PostView 탭이 있으면 활성화(창도 앞으로), 없으면 새로 열고 로드 대기.
async function prepareTab(logNo) {
  let tab = await findPostTab(logNo);
  if (tab) {
    try {
      await chrome.tabs.update(tab.id, { active: true });
      if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
    } catch (_) {}
    setStatus(`글 ${logNo} 탭 활성화 — 자동 입력 준비 중...`);
    return tab;
  }
  setStatus(`글 ${logNo} 새 탭에서 여는 중...`);
  tab = await openPostTab(logNo);
  return tab;
}

function markSubmitted(logNo, commentNo, text) {
  const s = state.get(logNo);
  const c = s?.comments.find(x => x.commentNo === commentNo);
  if (c) {
    c.replyAllCount = 1;
    c.submittedAt = Date.now();
    c.submittedText = text || c.edited || c.draft || '';
    c.autoDone = false;   // 내가 직접 등록한 답글 — 이웃 답방 대상.
    persistStateSoon();
  }
}

// 페이지에서 "이미 내 답글 있음"이 확인된 경우 — 등록하지 않았으니 일일 카운트는 올리지 않고,
// 답글 완료 상태로만 표시해 다시 대상에 오르지 않게 한다.
function markAlreadyMine(logNo, commentNo) {
  const s = state.get(logNo);
  const c = s?.comments.find(x => x.commentNo === commentNo);
  if (c) {
    c.replyAllCount = Math.max(1, c.replyAllCount || 0);
    if (!c.submittedAt) {
      c.submittedAt = Date.now();
      c.submittedText = c.submittedText || '(이미 단 답글이 있어 건너뜀)';
      c.autoDone = true;   // 내가 직접 단 게 아니라 기존 답글 감지로 완료 처리 — 답방 대상 아님.
    }
    persistStateSoon();
  }
}

async function autoTypeReply(logNo, commentNo, text, srcBtn) {
  if (autoTypeRunning) { setStatus('이미 자동 입력 중입니다', 'err'); return; }

  const speedBase = scaleTyping(SPEED_PRESETS[els.speed.value] || SPEED_PRESETS.normal);
  const eta = Math.round(Array.from(text).length * ((speedBase.minMs + speedBase.maxMs) / 2) / 1000) + 4;
  // 확인은 반드시 탭을 열기 전에 — 탭을 먼저 열면 새 탭으로 포커스가 옮겨가 다이얼로그가 막힐 수 있다.
  // (이웃 답방·배치는 원래 확인을 먼저 해서 정상 동작했고, 단일만 순서가 거꾸로라 안 됐다.)
  if (!(await confirmDialog(`사람처럼 스크롤 → 댓글창 진입 → 답글 ${text.length}자 입력 → 자동 등록 (예상 ${eta}초).\n\n취소: 상단 "중지" 버튼.`, { okText: '자동 입력' }))) return;

  autoTypeRunning = true;
  els.stop.hidden = false;
  if (srcBtn) { srcBtn.disabled = true; srcBtn.textContent = '입력 중...'; }
  setStatus('자동 입력 진행 중...');

  try {
    const tab = await prepareTab(logNo);
    if (!tab) { setStatus('탭을 열 수 없습니다', 'err'); return; }
    const r = await runAutoTypeOnce(tab, logNo, commentNo, text, { scrollMode: 'instant' });
    if (r.alreadyMine) {
      setStatus('이미 단 답글이 있어 건너뜀 (중복 방지)', '');
      markAlreadyMine(logNo, commentNo);
      render();
    } else if (r.ok && r.submitted) {
      setStatus(`완료: ${r.typed}자 입력 후 등록됨`, 'ok');
      markSubmitted(logNo, commentNo, text);
      render();
    } else if (r.ok) {
      setStatus(`입력 ${r.typed}자 완료, 등록 실패 (${r.reason || '버튼'}) — 직접 눌러주세요`, 'err');
    } else {
      setStatus(`자동 입력 실패: ${r.reason || 'no-target'}`, 'err');
    }
  } catch (err) {
    console.error(err);
    setStatus(`실패: ${err.message}`, 'err');
  } finally {
    autoTypeRunning = false;
    els.stop.hidden = true;
    if (srcBtn) { srcBtn.disabled = false; srcBtn.textContent = '자동 입력'; }
  }
}

// 댓글 간 짧은 간격 — speed에 따라 조정
function humanGap(min, max) {
  const mode = els.speed.value || 'normal';
  // 속도별 기본값 (min, max ms)
  const defaults = {
    slow:   [2500, 5000],
    normal: [1500, 3500],
    fast:   [900, 2000],
  };
  const [d1, d2] = defaults[mode] || defaults.normal;
  const lo = min ?? d1;
  const hi = max ?? d2;
  const ms = lo + Math.floor(Math.random() * (hi - lo));
  // autoTypeRunning이 false가 되면(중지) 즉시 깨어남.
  return new Promise(resolve => {
    const step = 200;
    let elapsed = 0;
    const tick = () => {
      if (!autoTypeRunning || elapsed >= ms) return resolve();
      elapsed += step;
      setTimeout(tick, step);
    };
    setTimeout(tick, Math.min(step, ms));
  });
}

function targetsForPost(logNo) {
  const s = state.get(logNo);
  if (!s) return [];
  return pickUnansweredFromState(s.comments)
    .map(c => ({ commentNo: c.commentNo, text: (c.edited || c.draft || '').trim() }))
    .filter(t => t.text);
}

async function autoTypeAllForPost(logNo) {
  if (autoTypeRunning) { setStatus('이미 자동 입력 중입니다', 'err'); return; }
  const targets = targetsForPost(logNo);
  if (!targets.length) { setStatus('답글 초안이 있는 미답글이 없습니다 (먼저 Gemini 답글 생성)', 'err'); return; }

  if (!(await confirmDialog(`이 글의 답글 ${targets.length}개를 사람처럼 차례대로 자동 등록합니다.\n\n글마다 스크롤 → 댓글창 진입 → 답글 입력 → 등록 → 다음 답글까지 자연 간격.\n취소: 상단 "중지" 버튼.`, { okText: '자동 등록' }))) return;

  const tab = await prepareTab(logNo);
  if (!tab) { setStatus('탭을 열 수 없습니다', 'err'); return; }

  autoTypeRunning = true;
  els.stop.hidden = false;
  const { chunkSize, cooldownMin } = await getBatchPacing();
  let done = 0, failed = 0, skipped = 0, limitStop = false, backoffStreak = 0, sinceRest = 0;
  const reasonTally = {};
  const bumpReason = (k) => { if (k) reasonTally[k] = (reasonTally[k] || 0) + 1; };
  const topReason = () => Object.entries(reasonTally).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  try {
    for (let i = 0; i < targets.length; i++) {
      if (!autoTypeRunning) break;
      const t = targets[i];
      setStatus(`자동 등록 (${i + 1}/${targets.length}) · 이번 ${done}건`);
      const r = await runAutoTypeOnce(tab, logNo, t.commentNo, t.text, { scrollMode: 'instant' });
      if (r.limited && r.hardLimit) { limitStop = 'hard'; break; }
      if (r.limited) {
        backoffStreak++;
        if (backoffStreak > 3) { limitStop = 'repeat'; break; }
        const waitMs = 60000 + backoffStreak * 30000;
        const until = Date.now() + waitMs;
        while (autoTypeRunning && Date.now() < until) {
          setStatus(`네이버 제한 감지 — ${Math.ceil((until - Date.now()) / 1000)}s 대기 후 재시도 (${i + 1}/${targets.length})`, 'err');
          await humanGap(1000, 1000);
        }
        if (!autoTypeRunning) break;
        i--;
        continue;
      }
      backoffStreak = 0;
      if (r.alreadyMine) {
        markAlreadyMine(logNo, t.commentNo);   // 이미 내 답글 있음 → 중복 등록 안 함
        skipped++; bumpReason('이미 답글 있음');
        render();
      } else if (r.ok && r.submitted) {
        markSubmitted(logNo, t.commentNo, t.text);
        done++; sinceRest++;
        render();
      } else {
        failed++; bumpReason(r.reason || 'unknown');
        console.warn('autotype fail', t.commentNo, r);
      }
      if (!autoTypeRunning) break;
      // 묶음 휴식 — chunkSize개 등록할 때마다 cooldownMin분 쉼.
      if (chunkSize > 0 && sinceRest >= chunkSize && i < targets.length - 1) {
        const until = Date.now() + cooldownMin * 60000;
        while (autoTypeRunning && Date.now() < until) {
          const left = Math.ceil((until - Date.now()) / 1000);
          setStatus(`${done}개 등록 후 휴식 — ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} 후 재개`, '');
          await humanGap(1000, 1000);
        }
        sinceRest = 0;
        if (!autoTypeRunning) break;
      }
      // 마지막이 아니면 사람처럼 간격
      if (i < targets.length - 1) {
        setStatus(`(${i + 1}/${targets.length}) 완료, 잠시 대기...`);
        await humanGap();
      }
    }
    const head = limitStop === 'hard' ? '네이버 하루 한도 도달 — 자동 정지 (내일 다시 시도하세요)'
               : limitStop === 'repeat' ? '네이버 제한 반복 — 자동 정지 (잠시 후 다시 시도하세요)'
               : autoTypeRunning ? '이 글 완료' : '중지됨';
    const why = topReason() ? ` · 사유: ${topReason()}` : '';
    setStatus(`${head} — 성공 ${done} / 실패 ${failed}${skipped ? ` / 건너뜀 ${skipped}` : ''}${why}`, (autoTypeRunning && !limitStop && failed === 0) ? 'ok' : '');
  } finally {
    autoTypeRunning = false;
    els.stop.hidden = true;
  }
}

async function autoTypeAll() {
  if (autoTypeRunning) { setStatus('이미 자동 입력 중입니다', 'err'); return; }
  // 글별로 묶기 — 글 단위로 탭 전환 후 일괄 처리
  const groups = [];
  for (const logNo of state.keys()) {
    const ts = targetsForPost(logNo);
    if (ts.length) groups.push({ logNo, targets: ts });
  }
  if (!groups.length) { setStatus('답글 초안이 있는 미답글이 없습니다', 'err'); return; }
  const total = groups.reduce((a, g) => a + g.targets.length, 0);

  if (!(await confirmDialog(`총 ${groups.length}개 글에 걸쳐 답글 ${total}개를 사람처럼 차례로 자동 등록합니다.\n\n각 글: 새 탭(필요시) → 스크롤 → 댓글창 진입 → 답글들 차례로 등록 → 다음 글.\n취소: 상단 "중지" 버튼.`, { okText: '자동 등록' }))) return;

  autoTypeRunning = true;
  els.stop.hidden = false;
  const { chunkSize, cooldownMin } = await getBatchPacing();
  let done = 0, failed = 0, skipped = 0, limitStop = false, backoffStreak = 0, sinceRest = 0;
  const reasonTally = {};
  const bumpReason = (k) => { if (k) reasonTally[k] = (reasonTally[k] || 0) + 1; };
  const topReason = () => Object.entries(reasonTally).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  try {
    for (let gi = 0; gi < groups.length; gi++) {
      if (!autoTypeRunning) break;
      const g = groups[gi];
      setStatus(`글 ${gi + 1}/${groups.length} 준비 중... · 이번 ${done}건`);
      const tab = await prepareTab(g.logNo);
      if (!tab) { failed += g.targets.length; bumpReason('탭 열기 실패'); continue; }
      // 글 진입 후 잠시 (탭 전환 직후 즉시 스크롤하면 사람 같지 않음)
      await new Promise(r => setTimeout(r, 1500 + Math.random() * 1200));

      for (let i = 0; i < g.targets.length; i++) {
        if (!autoTypeRunning) break;
        const t = g.targets[i];
        setStatus(`글 ${gi + 1}/${groups.length} — 답글 ${i + 1}/${g.targets.length} · 이번 ${done}건`);
        const r = await runAutoTypeOnce(tab, g.logNo, t.commentNo, t.text, { scrollMode: 'instant' });
        if (r.limited && r.hardLimit) { limitStop = 'hard'; break; }
        if (r.limited) {
          backoffStreak++;
          if (backoffStreak > 3) { limitStop = 'repeat'; break; }
          const waitMs = 60000 + backoffStreak * 30000;
          const until = Date.now() + waitMs;
          while (autoTypeRunning && Date.now() < until) {
            setStatus(`네이버 제한 감지 — ${Math.ceil((until - Date.now()) / 1000)}s 대기 후 재시도 (글 ${gi + 1}/${groups.length})`, 'err');
            await humanGap(1000, 1000);
          }
          if (!autoTypeRunning) break;
          i--;
          continue;
        }
        backoffStreak = 0;
        if (r.alreadyMine) { markAlreadyMine(g.logNo, t.commentNo); skipped++; bumpReason('이미 답글 있음'); render(); }
        else if (r.ok && r.submitted) { markSubmitted(g.logNo, t.commentNo, t.text); done++; sinceRest++; render(); }
        else { failed++; bumpReason(r.reason || 'unknown'); console.warn('autotype fail', g.logNo, t.commentNo, r); }
        if (!autoTypeRunning) break;
        // 묶음 휴식 — chunkSize개 등록할 때마다 cooldownMin분 쉼(글 경계 넘어 누적).
        if (chunkSize > 0 && sinceRest >= chunkSize) {
          const until = Date.now() + cooldownMin * 60000;
          while (autoTypeRunning && Date.now() < until) {
            const left = Math.ceil((until - Date.now()) / 1000);
            setStatus(`${done}개 등록 후 휴식 — ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} 후 재개`, '');
            await humanGap(1000, 1000);
          }
          sinceRest = 0;
          if (!autoTypeRunning) break;
        }
        if (i < g.targets.length - 1) await humanGap();
      }
      if (!autoTypeRunning || limitStop) break;
      // 다음 글 전 살짝 더 긴 간격 (탭 전환 후 안정화 시간)
      if (gi < groups.length - 1) {
        const mode = els.speed.value || 'normal';
        const ranges = { slow: [4000, 8000], normal: [3000, 6000], fast: [1600, 3200] };
        const [lo, hi] = ranges[mode] || ranges.normal;
        await humanGap(lo, hi);
      }
    }
    const head = limitStop === 'hard' ? '네이버 하루 한도 도달 — 자동 정지 (내일 다시 시도하세요)'
               : limitStop === 'repeat' ? '네이버 제한 반복 — 자동 정지 (잠시 후 다시 시도하세요)'
               : autoTypeRunning ? '전체 완료' : '중지됨';
    const why = topReason() ? ` · 사유: ${topReason()}` : '';
    setStatus(`${head} — 성공 ${done} / 실패 ${failed}${skipped ? ` / 건너뜀 ${skipped}` : ''}${why}`, (autoTypeRunning && !limitStop && failed === 0) ? 'ok' : '');
  } finally {
    autoTypeRunning = false;
    els.stop.hidden = true;
  }
}

els.autoAll.addEventListener('click', autoTypeAll);

els.reset.addEventListener('click', async () => {
  const submittedCount = [...state.values()].reduce((s, p) =>
    s + (p.comments?.filter(c => c.submittedAt).length || 0), 0);
  const msg = submittedCount > 0
    ? `저장된 모든 댓글/답글 기록을 삭제합니다.\n\n⚠️ 등록 완료된 답글 ${submittedCount}건의 기록도 사라져 이웃 답방에서 사용할 수 없게 됩니다.\n\n계속할까요?`
    : '저장된 모든 댓글/답글 기록을 삭제합니다. 계속할까요?';
  if (!(await confirmDialog(msg, { danger: true, okText: '삭제' }))) return;
  await clearReplyStore();
  state.clear();
  render();
  els.genAll.disabled = true;
  els.autoAll.disabled = true;
  setStatus('리셋 완료', 'ok');
});

els.stop.addEventListener('click', async () => {
  autoTypeRunning = false;   // 배치 루프 중단 — 다음 답글/글로 넘어가지 않음
  setStatus('중지 신호 전송 중...', 'err');
  try {
    const tabs = await chrome.tabs.query({ url: 'https://*.naver.com/*' });
    await Promise.all(tabs.map(t => chrome.scripting.executeScript({
      target: { tabId: t.id, allFrames: true },
      func: autoTypeAbortPageScript,
    }).catch(() => null)));
    setStatus('중지됨', 'err');
  } catch (e) {
    setStatus(`중지 실패: ${e.message}`, 'err');
  }
});

// 스팸 키워드 편집 — 쉼표로 구분. 빈 값으로 저장하면 자동 필터 끔.
els.spamKw?.addEventListener('click', async () => {
  const cur = spamKeywords.join(', ');
  const input = await promptDialog('스팸/광고 댓글 자동 제외 키워드 (쉼표로 구분)\n— 본문이나 닉네임에 포함되면 답글 대상에서 빠집니다.', cur);
  if (input === null) return;
  const list = input.split(',').map(s => s.trim()).filter(Boolean);
  await setSpamKeywords(list);
  spamKeywords = await getSpamKeywords();
  render();
  setStatus(`스팸 키워드 ${spamKeywords.length}개 적용됨`, 'ok');
});

async function init() {
  const s = await getSettings();
  myBlogId = s.myBlogId;
  apiKey = s.apiKey;
  spamKeywords = await getSpamKeywords();
  if (!myBlogId) setStatus('설정에서 블로그 ID를 먼저 등록하세요', 'err');
  else if (!apiKey) setStatus('설정에서 Gemini API 키를 먼저 등록하세요', 'err');
  const samples = myBlogId ? await listStyleSamples(myBlogId) : [];
  styleHint = buildStyleHint(samples);
  // 저장된 댓글/답글 기록 복원
  await loadStateFromStorage();
  if (state.size > 0) {
    const total = [...state.values()].reduce((s, p) => s + (p.comments?.length || 0), 0);
    const submitted = [...state.values()].reduce((s, p) =>
      s + (p.comments?.filter(c => c.submittedAt).length || 0), 0);
    const unanswered = [...state.values()].reduce((s, p) => s + pickUnansweredFromState(p.comments).length, 0);
    render();
    els.genAll.disabled = unanswered === 0;
    els.autoAll.disabled = unanswered === 0;
    setStatus(`복원됨 — 댓글 ${total} / 미답글 ${unanswered} / 등록 ${submitted}`, 'ok');
  }
}
init();
