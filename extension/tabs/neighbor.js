// 이웃 새글 탭 — section.blog.naver.com/BlogHome.naver 백그라운드 스크랩 → 카드 생성
// → Gemini 댓글 생성 → 새 탭에서 자동 등록.
//
// 데이터 흐름:
//   사용자 "조회" → 백그라운드 탭에서 BlogHome 열고 페이지 1...K 까지 순회 스크랩
//   → visit_store_v1 의 "오늘 답방 간 블로거" 자동 제외
//   → neighbor_store_v1 에 머지 → 카드 렌더링

import {
  SPEED_PRESETS,
  autoTypeMainCommentPageScript,
  assertTabOnPost,
  autoTypeAbortPageScript,
  watchTabOffPost,
  installDialogHookPageScript,
} from '../lib/auto-type.js';
import { verifyPostTitle } from '../lib/naver-search.js';
import {
  getSettings,
  getNeighborStore, setNeighborStore, clearNeighborStore,
  getVisitStore,
  getBatchPacing,
  subscribeFriendsMatcher,
  addFriend,
  getVisitVoiceSamples,
  addVisitVoiceSample,
} from '../lib/settings.js';
import { fetchPostBody } from '../lib/naver-scrape.js';
import { confirmDialog } from '../lib/ui-dialog.js';
import { generate } from '../lib/gemini.js';
import { buildVisitComment, pickGenericVisitComment, polishVisitComment, pickVisitEnding } from '../lib/prompts.js';
import {
  scrapeNeighborFeedPageScript,
  gotoNeighborFeedPageScript,
} from '../lib/neighbor-scrape.js';

const BLOG_HOME_URL = 'https://section.blog.naver.com/BlogHome.naver?directoryNo=0&currentPage=1&groupId=0';
const POSTS_PER_PAGE = 10;

const $ = (id) => document.getElementById(id);
const els = {
  count: $('nb-count'),
  load: $('nb-load'),
  selectAll: $('nb-select-all'),
  selCount: $('nb-sel-count'),
  rangeFrom: $('nb-range-from'),
  rangeTo: $('nb-range-to'),
  rangePick: $('nb-range-pick'),
  rangeClear: $('nb-range-clear'),
  genType: $('nb-gen-type'),
  genSel: $('nb-gen-sel'),
  autoSel: $('nb-auto-sel'),
  speed: $('nb-speed'),
  stop: $('nb-stop'),
  reset: $('nb-reset'),
  status: $('nb-status'),
  list: $('nb-list'),
  filterGroup: document.querySelector('.rp-filter-group'),
};

// ─── state ───
// rows: postKey ("blogId_logNo") → row
const rows = new Map();
const friendsMatcher = subscribeFriendsMatcher(() => { if (rows.size) render(); });
let myBlogId = '';
let apiKey = '';
let currentFilter = 'incomplete';
let running = false;
let runningTabId = null;
let saveTimer = null;

(async function init() {
  const s = await getSettings();
  myBlogId = s.myBlogId || '';
  apiKey = s.apiKey || '';
  await hydrateFromStore();
  render();
})();

async function hydrateFromStore() {
  const store = await getNeighborStore();
  for (const [key, r] of Object.entries(store || {})) {
    rows.set(key, { ...r, postKey: key, selected: false, generating: false });
  }
}

function persistSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(persistNow, 250);
}
async function persistNow() {
  saveTimer = null;
  const out = {};
  for (const [key, r] of rows) {
    out[key] = {
      postKey: key,
      blogId: r.blogId, userName: r.userName, logNo: r.logNo,
      title: r.title, brief: r.brief, link: r.link,
      addDateText: r.addDateText || '',
      commentEnable: r.commentEnable !== false,
      draft: r.draft || '', edited: r.edited || '',
      draftType: r.draftType || null,
      submittedAt: r.submittedAt || null,
      submittedText: r.submittedText || null,
      attemptedAt: r.attemptedAt || null,
      lastReason: r.lastReason || null,
      skippedAt: r.skippedAt || null,
      skipReason: r.skipReason || null,
      excludedAt: r.excludedAt || null,
      bloggerExcludedAt: r.bloggerExcludedAt || null,
      firstSeenAt: r.firstSeenAt || Date.now(),
    };
  }
  try { await setNeighborStore(out); } catch (e) { console.warn('neighbor persist fail', e); }
}

function setStatus(t, cls = '') {
  els.status.textContent = t;
  els.status.className = `status ${cls}`;
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, ch => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[ch]));
}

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

// ─── 백그라운드 탭으로 BlogHome 스크랩 (페이지네이션) ───
async function openBlogHomeTab() {
  const tab = await new Promise(r => chrome.tabs.create({ url: BLOG_HOME_URL, active: false }, r));
  // load complete 대기
  await new Promise((resolve) => {
    const fn = (id, info) => {
      if (id === tab.id && info.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(fn); resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(fn);
    setTimeout(() => { chrome.tabs.onUpdated.removeListener(fn); resolve(); }, 15000);
  });
  // Angular 초기 렌더 안정화
  await new Promise(r => setTimeout(r, 1200));
  return tab;
}

async function execScript(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: false },
    func, args,
  });
  return results[0]?.result;
}

async function scrapeNeighborFeed(targetCount) {
  const pagesNeeded = Math.ceil(targetCount / POSTS_PER_PAGE);
  setStatus(`이웃 새글 페이지 열기...`);
  const tab = await openBlogHomeTab();
  if (!tab?.id) throw new Error('탭을 열지 못했습니다');

  const all = []; // 순서 유지
  const seenKey = new Set();
  try {
    for (let p = 1; p <= pagesNeeded; p++) {
      if (p > 1) {
        setStatus(`페이지 ${p} 로 이동...`);
        const navRes = await execScript(tab.id, gotoNeighborFeedPageScript, [p]);
        if (!navRes?.ok) {
          console.warn('[neighbor] goto page failed', p, navRes);
          setStatus(`페이지 ${p} 이동 실패 (${navRes?.reason || 'unknown'}) — 거기서 멈춤`, 'err');
          break;
        }
      }
      setStatus(`페이지 ${p} 스크랩 중...`);
      const scrapeRes = await execScript(tab.id, scrapeNeighborFeedPageScript);
      if (!scrapeRes?.ok) {
        console.warn('[neighbor] scrape failed', p, scrapeRes);
        setStatus(`페이지 ${p} 스크랩 실패 — 거기서 멈춤`, 'err');
        break;
      }
      for (const post of scrapeRes.posts || []) {
        const key = `${post.blogId}_${post.logNo}`;
        if (seenKey.has(key)) continue;
        seenKey.add(key);
        all.push(post);
        if (all.length >= targetCount) break;
      }
      if (all.length >= targetCount) break;
    }
  } finally {
    if (tab?.id) { try { await chrome.tabs.remove(tab.id); } catch (_) {} }
  }
  return all.slice(0, targetCount);
}

// ─── 답방한 블로거 자동 제외 (오늘 한정) ───
async function getTodayVisitedBlogIds() {
  const store = await getVisitStore();
  const set = new Set();
  for (const [blogId, r] of Object.entries(store || {})) {
    if (isToday(r.submittedAt)) set.add(blogId);
  }
  return set;
}

// ─── 로드 메인 ───
async function loadFeed() {
  if (!myBlogId) { setStatus('설정에서 블로그 ID부터 등록', 'err'); return; }
  const targetCount = Number(els.count.value) || 30;

  els.load.disabled = true;
  try {
    const posts = await scrapeNeighborFeed(targetCount);
    if (!posts.length) { setStatus('수집된 글이 없습니다', 'err'); return; }
    const visitedToday = await getTodayVisitedBlogIds();
    let skippedVisited = 0, skippedDupBlogger = 0, mergedCount = 0;
    const bloggerSeen = new Set(); // 이번 배치에서 등록된 blogId — 같은 블로거 1글만

    for (const p of posts) {
      // 내 글은 제외
      if (p.blogId === myBlogId) continue;
      // 오늘 답방 간 블로거는 자동 제외
      if (visitedToday.has(p.blogId)) { skippedVisited++; continue; }
      // 같은 블로거의 2번째 이상 글은 자동 제외 (한 사람에게 여러 번 댓글 방지).
      // posts 는 피드 시간 정렬(최신 → 과거)이므로 첫 등장 = 가장 최신.
      if (bloggerSeen.has(p.blogId)) { skippedDupBlogger++; continue; }
      bloggerSeen.add(p.blogId);
      const key = `${p.blogId}_${p.logNo}`;
      const old = rows.get(key);
      rows.set(key, {
        ...old,
        postKey: key,
        blogId: p.blogId,
        userName: p.userName || old?.userName || p.blogId,
        logNo: p.logNo,
        title: p.title || old?.title || '',
        brief: p.brief || old?.brief || '',
        link: p.link || old?.link || '',
        addDateText: p.time || old?.addDateText || '',
        commentEnable: p.commentEnable !== false,
        draft: old?.draft || '',
        edited: old?.edited || '',
        draftType: old?.draftType || null,
        submittedAt: old?.submittedAt || null,
        submittedText: old?.submittedText || null,
        attemptedAt: old?.attemptedAt || null,
        lastReason: old?.lastReason || null,
        skippedAt: old?.skippedAt || null,
        skipReason: old?.skipReason || null,
        excludedAt: old?.excludedAt || null,
        bloggerExcludedAt: old?.bloggerExcludedAt || null,
        firstSeenAt: old?.firstSeenAt || Date.now(),
        selected: false,
        generating: false,
      });
      mergedCount++;
    }
    persistSoon();
    const notes = [];
    if (skippedVisited) notes.push(`오늘 답방 완료 ${skippedVisited}`);
    if (skippedDupBlogger) notes.push(`같은 블로거 중복 ${skippedDupBlogger}`);
    const note = notes.length ? ` (자동 제외: ${notes.join(', ')})` : '';
    setStatus(`완료 — ${posts.length}개 수집, ${mergedCount}개 신규/갱신${note}`, 'ok');
    render();
  } catch (e) {
    console.error(e);
    setStatus(`실패: ${e.message}`, 'err');
  } finally {
    els.load.disabled = false;
  }
}

// ─── 렌더 ───
// 이 글에 이미 내 댓글을 남겼으면(날짜 무관) 영구 완료 — 같은 글 재댓글 방지.
// 건너뜀은 오늘 것만 완료로 본다(댓글창 없음 등은 다음날 다시 시도할 수 있게).
function isHandled(r) {
  return !!r.submittedAt || isToday(r.skippedAt);
}
function isExcluded(r) {
  return !!(r.excludedAt || r.bloggerExcludedAt);
}
function isActionable(r) {
  return !isExcluded(r) && !isHandled(r) && r.commentEnable !== false;
}

// 블로거 단위 제외 — 같은 blogId 가진 모든 row 에 마킹
function applyBloggerExclusion(blogId, ts) {
  for (const r of rows.values()) {
    if (r.blogId === blogId) r.bloggerExcludedAt = ts;
  }
}

function visibleRows() {
  const all = Array.from(rows.values());
  if (currentFilter === 'excluded') return all.filter(isExcluded);
  const active = all.filter(r => !isExcluded(r));
  if (currentFilter === 'complete')   return active.filter(isHandled);
  if (currentFilter === 'incomplete') return active.filter(r => !isHandled(r));
  return active;
}

function render() {
  const list = visibleRows();
  if (rows.size === 0) {
    els.list.innerHTML = '<div class="rp-empty">상단 "조회"를 눌러 시작하세요.</div>';
    updateSelCount();
    return;
  }
  if (!list.length) {
    els.list.innerHTML = '<div class="rp-empty">필터 조건에 맞는 항목이 없습니다.</div>';
    updateSelCount();
    return;
  }
  // 지인/일반 분리 — 지인 글은 위쪽 섹션으로
  const friends = list.filter(r => friendsMatcher.match({ blogId: r.blogId, nickname: r.userName }));
  const others = list.filter(r => !friendsMatcher.match({ blogId: r.blogId, nickname: r.userName }));

  const frag = document.createDocumentFragment();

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
    const postExcluded = !!r.excludedAt;
    const bloggerExcluded = !!r.bloggerExcludedAt;
    const excluded = postExcluded || bloggerExcluded;
    const commentDisabled = r.commentEnable === false;

    card.className = 'rp-post' + (submittedToday ? ' rp-comment-submitted' : '');
    if (excluded) card.style.opacity = '0.55';
    card.dataset.postkey = r.postKey;

    const text = r.edited || r.draft || '';
    let tag = '';
    if (excluded) {
      tag = `<span class="rp-tag" style="background:#fef2f2;color:#b91c1c">제외됨${bloggerExcluded ? ' (블로거)' : ''}</span>`;
    } else if (commentDisabled) {
      tag = `<span class="rp-tag" style="background:#f4f4f5;color:#71717a">댓글 닫힘</span>`;
    } else if (submittedToday) {
      tag = `<span class="rp-tag submitted" title="${escapeHtml(new Date(r.submittedAt).toLocaleString('ko-KR'))}에 등록">✓ 오늘 댓글 완료</span>`;
    } else if (skippedToday) {
      tag = `<span class="rp-tag" style="background:#f4f4f5;color:#71717a">건너뜀: ${escapeHtml(r.skipReason || '댓글창 없음')}</span>`;
    } else if (r.lastReason && (!r.submittedAt || r.attemptedAt > r.submittedAt)) {
      tag = `<span class="rp-tag" style="background:#fef2f2;color:#b91c1c">실패: ${escapeHtml(r.lastReason)}</span>`;
    } else if (r.submittedAt) {
      tag = `<span class="rp-tag" style="background:#f4f4f5;color:#71717a">${escapeHtml(daysAgoLabel(r.submittedAt))} 댓글</span>`;
    } else {
      tag = `<span class="rp-tag pending">미댓글</span>`;
    }

    const friendBadge = isFriendRow
      ? `<span class="rp-tag" style="background:#fef3c7; color:#92400e; font-weight:700">★ 지인</span>`
      : `<button class="nb-add-friend" type="button" title="이 사람을 지인 명단에 추가" style="padding:1px 6px; font-size:10px; background:transparent; color:#71717a; border:1px solid #d4d4d8; border-radius:4px; cursor:pointer;">+ 지인 등록</button>`;

    card.innerHTML = `
      <div class="rp-post-head">
        <span style="flex:0 0 auto; min-width:28px; color:#71717a; font-weight:600; font-size:11px; font-variant-numeric:tabular-nums;">${idx + 1}</span>
        <input type="checkbox" class="nb-cb" ${r.selected ? 'checked' : ''} ${(handledToday || excluded || commentDisabled) ? 'disabled' : ''} />
        <span class="rp-title" style="flex:0 0 auto; max-width:180px;">${escapeHtml(r.userName || r.blogId)}</span>
        <span style="color:#71717a; font-size:11px;">@${escapeHtml(r.blogId)}</span>
        ${friendBadge}
        <a href="${escapeHtml(r.link)}" target="_blank" class="rp-title">${escapeHtml(r.title || '(제목 없음)')}</a>
        <div class="rp-meta">
          ${tag}
          <span style="color:#a1a1aa">${escapeHtml(r.addDateText || '')}</span>
        </div>
      </div>
      ${r.brief ? `<div class="rp-c-body" style="color:#52525b;font-size:12px;margin-top:4px;">${escapeHtml(r.brief.slice(0, 200))}${r.brief.length > 200 ? '...' : ''}</div>` : ''}
      ${submittedToday ? `
        <div class="rp-c-submitted-block">
          <div class="rp-c-submitted-label">→ 내가 단 댓글 (${escapeHtml(new Date(r.submittedAt).toLocaleString('ko-KR'))})</div>
          <div class="rp-c-submitted-text">${escapeHtml(r.submittedText || '')}</div>
        </div>
      ` : excluded ? `
        <div class="rp-c-actions" style="margin-top:8px;">
          <button class="rp-c-unexclude" type="button">제외 해제</button>
          ${bloggerExcluded ? `<span style="color:#a1a1aa; font-size:11px; margin-left:8px;">블로거 단위 제외</span>` : ''}
        </div>
      ` : commentDisabled ? `
        <div class="rp-c-actions" style="margin-top:8px;">
          <span style="color:#a1a1aa; font-size:12px;">이 글은 댓글 기능이 닫혀있어 작업할 수 없습니다.</span>
          <button class="rp-c-exclude" type="button" style="margin-left:auto; color:#b91c1c">제외</button>
        </div>
      ` : `
        <div class="rp-c-actions" style="margin-top:8px;">
          <button class="rp-c-gen" data-gtype="custom" type="button" title="글 본문을 읽고 그 내용에 공감하는 맞춤 댓글">맞춤 댓글</button>
          <button class="rp-c-gen" data-gtype="generic" type="button" title="글 내용과 무관한 일반 방문·안부 인사 (오늘 하루 잘 보내세요 류)">일반 인사</button>
          ${r.draft ? `<span class="rp-c-gtype" style="align-self:center;font-size:10px;color:#a1a1aa">${r.draftType === 'generic' ? '일반 인사' : '맞춤'} 초안</span>` : ''}
          <button class="rp-c-autotype" type="button" ${text ? '' : 'disabled'}>자동 댓글</button>
          <button class="rp-c-copy" type="button" ${text ? '' : 'disabled'}>복사</button>
          <button class="rp-c-exclude" type="button" title="이 글만 영구 제외" style="color:#b91c1c">글 제외</button>
          <button class="rp-c-exclude-blogger" type="button" title="이 블로거의 모든 글을 영구 제외" style="color:#b91c1c">블로거 제외</button>
          <a class="rp-c-link" target="_blank" href="${escapeHtml(r.link)}">글 열기</a>
        </div>
        <textarea class="rp-c-draft" rows="3" placeholder="Gemini 댓글이 여기에 표시됩니다. 직접 편집 가능.">${escapeHtml(text)}</textarea>
      `}
    `;
    frag.appendChild(card);
  }
  els.list.innerHTML = '';
  els.list.appendChild(frag);
  updateSelCount();
}

function updateSelCount() {
  const total = Array.from(rows.values()).filter(isActionable).length;
  const sel = Array.from(rows.values()).filter(r => r.selected && isActionable(r)).length;
  els.selCount.textContent = total ? `${sel}/${total}` : '';
  els.selectAll.checked = false;
  els.genSel.disabled = sel === 0 || running;
  els.autoSel.disabled = sel === 0 || running;
}

// ─── Gemini 댓글 생성 ───
// type: 'custom' = 글 본문을 읽고 맞춤 공감 댓글 / 'generic' = 본문 안 읽고 일반 방문·안부 인사.
const GEN_LABELS = { custom: '맞춤 댓글', generic: '일반 인사' };
async function generateForRow(postKey, type = 'custom') {
  const r = rows.get(postKey);
  if (!r || r.generating) return;
  // 일반 인사는 고정 문구라 AI가 필요 없다 — 키가 없어도 생성된다.
  if (!apiKey && type !== 'generic') { setStatus('Gemini API 키 미설정', 'err'); return; }
  r.generating = true;
  const card = els.list.querySelector(`.rp-post[data-postkey="${CSS.escape(postKey)}"]`);
  const btn = card?.querySelector(`.rp-c-gen[data-gtype="${type}"]`);
  if (btn) { btn.disabled = true; btn.textContent = '생성 중...'; }
  try {
    let p, temperature, model;
    let text = '';
    let ending = 'plain';
    if (type === 'generic') {
      // 일반 인사는 고정 문구 — AI를 부르지 않는다(즉시, 비용 0).
      // 같은 톤의 변형을 돌려 써 완전 동일 문자열이 연속되지 않게 한다(cbox 도배 감지 회피).
      text = pickGenericVisitComment();
    } else {
      // brief 이 있으면 그것 + 제목으로 충분 (RSS 본문 fetch 안 함 — 빠름)
      // 더 풍부한 컨텍스트가 필요하면 본문 fetch 시도
      let body = r.brief || '';
      if (body.length < 100) {
        body = await fetchPostBody(r.blogId, r.logNo).catch(() => '') || r.brief || '';
      }
      const excerpt = `## 제목\n${r.title || ''}\n\n## 본문\n${(body || '').slice(0, 1800)}`;
      // styleHint(하레 1인칭 후기 말투 샘플)는 넣지 않는다 — 남의 글에 안 한 경험을 지어내게 만들던 원인.
      // 대신 하레가 남의 글에 실제로 단 댓글(방문자 시점, 답방 탭과 공유)을 말투 샘플로 준다.
      ending = pickVisitEnding();
      p = buildVisitComment({ postExcerpt: excerpt, voiceSamples: await getVisitVoiceSamples().catch(() => []), ending });
      temperature = 0.85;
      // 맞춤 댓글은 본문에서 메인 주제 vs 곁가지를 구분하는 독해가 필요.
      // flash-lite는 이 구분을 자주 놓쳐(반찬 등 곁가지만 짚음) flash로 올린다.
      model = 'gemini-2.5-flash';
    }
    if (!text) {
      text = p ? polishVisitComment(await generate({ apiKey, model, system: p.system, user: p.user, temperature, disableThinking: true }), ending) : text;
    }
    r.draft = text;
    r.edited = '';
    r.draftType = type;
    persistSoon();
    const ta = card?.querySelector('.rp-c-draft');
    if (ta) ta.value = text;
    const auto = card?.querySelector('.rp-c-autotype');
    const copy = card?.querySelector('.rp-c-copy');
    if (auto) auto.disabled = false;
    if (copy) copy.disabled = false;
    return { ok: true };
  } catch (e) {
    console.error(e);
    setStatus(`생성 실패 (${r.userName || postKey}): ${e.message}`, 'err');
    return { ok: false, reason: e.message };
  } finally {
    r.generating = false;
    if (btn) { btn.disabled = false; btn.textContent = GEN_LABELS[type] || '생성'; }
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

async function autoCommentOne(postKey, opts = {}) {
  const r = rows.get(postKey);
  if (!r) return { ok: false, reason: 'no-row' };
  const text = (r.edited || r.draft || '').trim();
  if (!text) return { ok: false, reason: 'no-draft' };

  const link = String(r.link || '').trim();
  const tab = await openPostTab(link);
  if (!tab?.id) return { ok: false, reason: 'tab-open-fail' };
  runningTabId = tab.id;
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
    console.warn('[neighbor] 대상 글 아님(URL) — 등록 중단', onPost);
    try { await chrome.tabs.remove(tab.id); } catch (_) {}
    runningTabId = null;
    return { ok: false, skipped: true, reason: 'post-deleted', detail: onPost };
  }
  const titleCheck = await verifyPostTitle({
    blogId: link.match(/blog\.naver\.com\/([^/?#]+)\//)?.[1] || r.blogId,
    logNo: expectLogNo || null,
    expectTitle: r.title || '',
  });
  if (!titleCheck.ok) {
    console.warn('[neighbor] 대상 글 아님(제목) — 등록 중단', titleCheck);
    try { await chrome.tabs.remove(tab.id); } catch (_) {}
    runningTabId = null;
    return {
      ok: false, skipped: true,
      reason: titleCheck.reason === 'title-mismatch' ? 'title-mismatch' : 'post-deleted',
      detail: titleCheck,
    };
  }

  // 삭제된 글은 alert('게시물이 삭제되었거나…')가 떠 있는 동안 리다이렉트가 미뤄진다.
  // 하레가 "확인"을 누르면 그때 최신글(/PostList.naver)로 갈아타므로, 탭이 대상 글을
  // 벗어나는 순간을 감시해 타이핑을 끊는다(엉뚱한 새 글에 댓글 다는 사고 방지).
  const watch = watchTabOffPost(tab.id, expectLogNo || null, () => {
    chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true }, func: autoTypeAbortPageScript,
    }).catch(() => {});
  });

  try {
    if (watch.left()) {
      console.warn('[auto] 대상 글 이탈 — 등록 중단', watch.left());
      return { ok: false, skipped: true, reason: 'post-deleted', detail: watch.left() };
    }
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
    if (watch.left()) {
      console.warn('[auto] 타이핑 중 대상 글 이탈 — 등록 중단', watch.left());
      return { ok: false, skipped: true, reason: 'post-deleted', detail: watch.left() };
    }
    // 댓글창 프레임이 대상 글이 아니었다(삭제 글 → 최신글로 갈아탐) — 등록 안 하고 다음으로.
    const offFrame = results.find(x => x.result?.offPost);
    if (offFrame) {
      console.warn('[auto] 댓글창 프레임이 대상 글 아님 — 등록 중단', offFrame.result);
      r.skippedAt = Date.now(); r.skipReason = '대상 글 삭제됨'; r.lastReason = null; persistSoon();
      return { ok: false, skipped: true, reason: 'post-deleted', detail: offFrame.result };
    }
    const ok = results.find(x => x.result?.ok);
    const limited = results.find(x => x.result?.limited);
    if (limited) {
      r.attemptedAt = Date.now();
      r.lastReason = '네이버 제한 — 잠시 후 재시도';
      persistSoon();
      return { ok: false, limited: true, hardLimit: !!limited.result?.hardLimit, reason: 'rate-limited', limitMsg: limited.result?.limitMsg || '' };
    }
    const allReasons = [...new Set(results.map(x => x.result?.reason).filter(Boolean))];
    const meaningful = allReasons.filter(rr => rr !== 'comments-area-not-opened');
    const reason = (meaningful[0] || allReasons[0] || 'unknown');
    r.attemptedAt = Date.now();
    if (ok?.result?.submitted) {
      r.submittedAt = Date.now();
      r.submittedText = text;
      r.lastReason = null;
      r.skippedAt = null;
      r.skipReason = null;
      persistSoon();
      // 고쳐서 등록한 댓글 = 하레 말투 → 샘플에 쌓는다(답방 탭과 공유).
      const ed = String(r.edited || '').trim();
      if (ed && ed !== String(r.draft || '').trim()) addVisitVoiceSample({ title: r.title, text: ed }).catch(() => {});
      return { ok: true };
    }
    // 이미 이 글에 내 댓글이 있으면 등록하지 않고 건너뜀.
    const alreadyMine = results.some(x => x.result?.alreadyMine);
    if (alreadyMine) {
      r.skippedAt = Date.now();
      r.skipReason = '이미 내 댓글 있음';
      r.lastReason = null;
      persistSoon();
      return { ok: false, skipped: true, reason: 'already-mine' };
    }
    const allNoComments = allReasons.length === 1 && allReasons[0] === 'comments-area-not-opened';
    if (allNoComments) {
      r.skippedAt = Date.now();
      r.skipReason = '댓글창 없음';
      r.lastReason = null;
      persistSoon();
      return { ok: false, skipped: true, reason: 'no-comment-area' };
    }
    r.lastReason = ok?.result?.reason || reason;
    persistSoon();
    return { ok: false, reason: r.lastReason };
  } catch (e) {
    r.lastReason = e.message;
    persistSoon();
    return { ok: false, reason: e.message };
  } finally {
    watch.stop();
    // 배치 모드면 다음 글로 넘어가기 전에 탭 닫기 (안 그러면 탭이 계속 쌓임).
    // 단일 실행은 사용자가 결과 확인할 수 있게 유지.
    if (opts.closeTab && tab?.id) { try { await chrome.tabs.remove(tab.id); } catch (_) {} }
    runningTabId = null;
  }
}

// ─── 배치 ───
function humanGapMs() {
  const mode = els.speed.value || 'normal';
  const ranges = { slow: [5500, 12000], normal: [4000, 9000], fast: [2200, 5000] };
  const [lo, hi] = ranges[mode] || ranges.normal;
  return lo + Math.floor(Math.random() * (hi - lo));
}

// running이 false가 되면(중지) 즉시 깨어나는 대기.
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

async function runBatchGenerate() {
  const targets = Array.from(rows.values()).filter(r => r.selected && isActionable(r));
  if (!targets.length) return;
  const type = els.genType?.value === 'generic' ? 'generic' : 'custom';
  const typeLabel = GEN_LABELS[type];
  running = true; els.stop.hidden = false; updateSelCount();
  setStatus(`${typeLabel} 생성 ${targets.length}건...`);
  try {
    let i = 0, ok = 0, fail = 0;
    await withConcurrency(targets, 2, async (r) => {
      if (!running) return;   // 중지 시 남은 생성 건 건너뜀
      const res = await generateForRow(r.postKey, type);
      if (res?.ok) ok++; else fail++;
      i++;
      setStatus(`${typeLabel} 생성 (${i}/${targets.length}) — 성공 ${ok}${fail ? ` / 실패 ${fail}` : ''}`);
    });
    setStatus(`${running ? typeLabel + ' 생성 완료' : '생성 중지됨'} — 성공 ${ok}${fail ? ` / 실패 ${fail}` : ''}`, (running && fail === 0) ? 'ok' : '');
    render();
  } finally {
    running = false; els.stop.hidden = true; updateSelCount();
  }
}

async function runBatchAutoComment() {
  const targets = Array.from(rows.values()).filter(r => r.selected && isActionable(r) && (r.edited || r.draft));
  if (!targets.length) { setStatus('생성된 댓글 초안이 있는 선택 항목이 없음', 'err'); return; }
  if (!(await confirmDialog(`${targets.length}개 글에 차례로 댓글을 자동 등록합니다.\n글마다 새 탭 열림 → 스크롤 → 댓글 입력 → 등록 → 다음.\n취소: 상단 "중지" 버튼.`, { okText: '자동 등록' }))) return;

  running = true; els.stop.hidden = false; updateSelCount();
  const { chunkSize, cooldownMin } = await getBatchPacing();
  let done = 0, failed = 0, skipped = 0, limitStop = false;
  let backoffStreak = 0;
  let sinceRest = 0;
  try {
    for (let i = 0; i < targets.length; i++) {
      if (!running) break;
      const r = targets[i];
      setStatus(`자동 댓글 (${i + 1}/${targets.length}) — ${r.userName || r.blogId}: ${(r.title || '').slice(0, 30)} · 이번 ${done}건`);
      const res = await autoCommentOne(r.postKey, { closeTab: true });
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
               : running ? '자동 댓글 완료' : '자동 댓글 중지됨';
    setStatus(`${head} — 성공 ${done} / 실패 ${failed}${skipMsg}`, (running && !limitStop && failed === 0) ? 'ok' : '');
  } finally {
    running = false; els.stop.hidden = true; updateSelCount();
  }
}

// ─── 이벤트 ───
els.load.addEventListener('click', loadFeed);

els.list.addEventListener('click', async (e) => {
  const t = e.target;
  const card = t.closest('.rp-post');
  if (!card) return;
  const postKey = card.dataset.postkey;
  const r = rows.get(postKey);
  if (!r) return;

  if (t.classList.contains('nb-cb')) {
    r.selected = t.checked;
    updateSelCount();
  } else if (t.classList.contains('nb-add-friend')) {
    try {
      await addFriend({ blogId: r.blogId, nickname: r.userName || '', memo: '' });
      setStatus(`"${r.userName || r.blogId}" 지인으로 추가됨`, 'ok');
      // subscribeFriendsMatcher onChange → 자동 re-render
    } catch (err) { setStatus(`지인 추가 실패: ${err.message}`, 'err'); }
  } else if (t.classList.contains('rp-c-gen')) {
    await generateForRow(postKey, t.dataset.gtype || 'custom');
    render();
  } else if (t.classList.contains('rp-c-copy')) {
    const ta = card.querySelector('.rp-c-draft');
    const text = (ta?.value || '').trim();
    if (!text) return;
    try { await navigator.clipboard.writeText(text); setStatus('복사됨', 'ok'); }
    catch (err) { setStatus(`복사 실패: ${err.message}`, 'err'); }
  } else if (t.classList.contains('rp-c-exclude')) {
    if (!(await confirmDialog(`이 글을 영구 제외합니다. "제외됨" 필터에서 "제외 해제"로 되돌릴 수 있어요.`, { danger: true, okText: '제외' }))) return;
    r.excludedAt = Date.now();
    r.selected = false;
    persistSoon();
    render();
    setStatus('글 제외됨', '');
  } else if (t.classList.contains('rp-c-exclude-blogger')) {
    if (!(await confirmDialog(`${r.userName || r.blogId} 블로거의 모든 글을 영구 제외합니다. 향후 조회에서도 같은 블로거는 자동 제외돼요. 되돌리려면 "제외됨" 필터에서.`, { danger: true, okText: '제외' }))) return;
    applyBloggerExclusion(r.blogId, Date.now());
    persistSoon();
    render();
    setStatus(`블로거 제외 — ${r.userName || r.blogId}`, '');
  } else if (t.classList.contains('rp-c-unexclude')) {
    const wasBlogger = !!r.bloggerExcludedAt;
    if (wasBlogger) {
      // 블로거 단위 제외 해제 — 같은 blogId 전체 풀기
      for (const rr of rows.values()) {
        if (rr.blogId === r.blogId) rr.bloggerExcludedAt = null;
      }
    } else {
      r.excludedAt = null;
    }
    persistSoon();
    render();
    setStatus(`제외 해제 — ${r.userName || r.blogId}`, 'ok');
  } else if (t.classList.contains('rp-c-autotype')) {
    if (running) { setStatus('이미 실행 중', 'err'); return; }
    const ta = card.querySelector('.rp-c-draft');
    const text = (ta?.value || '').trim();
    if (!text) { setStatus('댓글이 비어있음', 'err'); return; }
    r.edited = text;
    running = true; els.stop.hidden = false; updateSelCount();
    setStatus(`자동 댓글 중 — ${r.userName || r.blogId}`);
    try {
      const res = await autoCommentOne(postKey);
      const msg = res.ok ? `완료 — ${r.userName || r.blogId}`
                 : res.skipped ? `건너뜀 — ${r.userName || r.blogId} (댓글창 없음)`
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
  const r = rows.get(card.dataset.postkey);
  if (!r) return;
  r.edited = ta.value;
  const auto = card.querySelector('.rp-c-autotype');
  const copy = card.querySelector('.rp-c-copy');
  const filled = !!ta.value.trim();
  if (auto) auto.disabled = !filled;
  if (copy) copy.disabled = !filled;
  persistSoon();
});

els.selectAll.addEventListener('change', () => {
  const want = els.selectAll.checked;
  for (const r of rows.values()) {
    if (isActionable(r)) r.selected = want;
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
    if (!isActionable(r)) continue;
    r.selected = true; n++;
  }
  setStatus(`${from}~${to}번 중 ${n}개 선택`, n > 0 ? 'ok' : 'err');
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

els.genSel.addEventListener('click', runBatchGenerate);
els.autoSel.addEventListener('click', runBatchAutoComment);

els.stop.addEventListener('click', async () => {
  running = false;   // 배치 루프 중단 — 다음 글로 넘어가지 않음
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

els.reset.addEventListener('click', async () => {
  if (!(await confirmDialog('이웃 새글 저장 데이터를 모두 삭제합니다. (답방/답글 탭 데이터는 유지됨)', { danger: true, okText: '삭제' }))) return;
  await clearNeighborStore();
  rows.clear();
  setStatus('리셋 완료', 'ok');
  render();
});
