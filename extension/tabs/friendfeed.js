// 지인 새글 탭 — friends_v1 의 각 지인 RSS에서 최근 글을 가져와 카드로 보여준다.
// 이웃 새글 피드에 안 떠도 지인 글은 직접 폴링하므로 다 잡힌다. 새로 올라온 글 강조 + 댓글 생성·자동 등록.
//
// 데이터 흐름:
//   "조회" → listFriends() → 각 지인 fetchRecentPosts(blogId, 10)
//   → 이미 처리(댓글/건너뜀)한 글은 건너뛰고 "첫 미처리 글"을 활성 카드로 노출
//   → 직전 조회 대비 최신 logNo 바뀌면 "새 글"로 표시
//   → friend_feed_store_v1 머지 → 카드 렌더링
//
// ⚠️ RSS 단계에선 "내가 이미 댓글 달았는지" 알 수 없다(네이버 댓글은 글 페이지를 실제로 열어야 로드).
//    그래서 (a) 자동 댓글이 글을 열었을 때 mine:true(수동 포함)를 감지하면 그 글을 처리로 기록하고 다음 글로 넘어가고,
//         (b) 사용자가 "다른 글" 버튼으로 직접 넘길 수 있게 한다.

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
  listFriends,
  listStyleSamples,
  getBatchPacing,
  getFriendFeedStore, setFriendFeedStore, clearFriendFeedStore,
} from '../lib/settings.js';
import { fetchRecentPosts, fetchPostBody } from '../lib/naver-scrape.js';
import { confirmDialog } from '../lib/ui-dialog.js';
import { generate } from '../lib/gemini.js';
import { buildVisitComment, pickGenericVisitComment } from '../lib/prompts.js';

const RECENT_N = 10;   // 지인당 후보로 들고 있을 최근 글 개수

const $ = (id) => document.getElementById(id);
const els = {
  friendCount: $('ff-friend-count'),
  load: $('ff-load'),
  selectAll: $('ff-select-all'),
  selCount: $('ff-sel-count'),
  rangeFrom: $('ff-range-from'),
  rangeTo: $('ff-range-to'),
  rangePick: $('ff-range-pick'),
  rangeClear: $('ff-range-clear'),
  genType: $('ff-gen-type'),
  genSel: $('ff-gen-sel'),
  autoSel: $('ff-auto-sel'),
  speed: $('ff-speed'),
  stop: $('ff-stop'),
  reset: $('ff-reset'),
  status: $('ff-status'),
  list: $('ff-list'),
  filterGroup: document.querySelector('.rp-filter-group'),
};

// ─── state ───
// rows: blogId → row (지인 1명당 최근 글 후보 + 활성 글)
const rows = new Map();
let myBlogId = '';
let apiKey = '';
let styleHint = '';
let currentFilter = 'incomplete';
let running = false;
let runningTabId = null;
let saveTimer = null;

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
  await hydrateFromStore();
  try { els.friendCount.textContent = String((await listFriends()).filter(f => f.blogId).length); } catch (_) {}
  render();
})();

function buildStyleHint(samples) {
  const cut = (samples || []).slice(0, 2).map(s => (s.body || '').slice(0, 600)).filter(Boolean);
  return cut.length ? `## 내 평소 글의 말투 샘플\n${cut.join('\n---\n')}` : '';
}

async function hydrateFromStore() {
  const store = await getFriendFeedStore();
  for (const [blogId, r] of Object.entries(store || {})) {
    const recentPosts = Array.isArray(r.recentPosts) && r.recentPosts.length
      ? r.recentPosts
      : (r.logNo ? [{ logNo: r.logNo, title: r.title, link: r.link, description: r.brief }] : []);
    const done = (r.done && typeof r.done === 'object') ? { ...r.done } : {};
    rows.set(blogId, {
      blogId,
      userName: r.userName || blogId,
      memo: r.memo || '',
      recentPosts,
      postIdx: Math.min(Math.max(r.postIdx || 0, 0), Math.max(recentPosts.length - 1, 0)),
      newestLogNo: r.newestLogNo || recentPosts[0]?.logNo || null,
      done,
      draft: r.draft || '', edited: r.edited || '', draftType: r.draftType || null,
      lastReason: r.lastReason || null,
      attemptedAt: r.attemptedAt || null,
      firstSeenAt: r.firstSeenAt || Date.now(),
      isNewPost: false, selected: false, generating: false,
    });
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
      blogId, userName: r.userName, memo: r.memo || '',
      recentPosts: r.recentPosts || [],
      postIdx: r.postIdx || 0,
      newestLogNo: r.newestLogNo || null,
      done: r.done || {},
      draft: r.draft || '', edited: r.edited || '', draftType: r.draftType || null,
      lastReason: r.lastReason || null,
      attemptedAt: r.attemptedAt || null,
      firstSeenAt: r.firstSeenAt || Date.now(),
    };
  }
  try { await setFriendFeedStore(out); } catch (e) { console.warn('friendfeed persist fail', e); }
}

function setStatus(t, cls = '') {
  els.status.textContent = t;
  els.status.className = `status ${cls}`;
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, ch => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[ch]));
}

// ─── 활성 글/처리상태 헬퍼 ───
function activePost(r) {
  if (!Array.isArray(r.recentPosts) || !r.recentPosts.length) return null;
  const i = Math.min(Math.max(r.postIdx || 0, 0), r.recentPosts.length - 1);
  return r.recentPosts[i];
}
function doneEntry(r) {
  const p = activePost(r);
  return p ? (r.done?.[p.logNo] || null) : null;
}
function isHandled(r) {
  return !!doneEntry(r);
}
function isActionable(r) {
  return !!activePost(r) && !isHandled(r);
}
function markDone(r, logNo, entry) {
  if (!logNo) return;
  r.done = r.done || {};
  r.done[String(logNo)] = { at: Date.now(), ...entry };
}
// 현재 활성 글 다음의 "미처리 글"로 인덱스를 넘긴다. 넘길 글이 있으면 true.
function advanceToNextUndone(r) {
  const posts = r.recentPosts || [];
  for (let i = (r.postIdx || 0) + 1; i < posts.length; i++) {
    if (!r.done?.[posts[i].logNo]) {
      r.postIdx = i;
      r.draft = ''; r.edited = ''; r.draftType = null; r.lastReason = null;
      return true;
    }
  }
  return false;
}

// ─── 조회: 지인별 RSS 최근 글 ───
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

async function loadFeed() {
  const friends = (await listFriends()).filter(f => f.blogId && f.blogId !== myBlogId);
  els.friendCount.textContent = String(friends.length);
  if (!friends.length) { setStatus('지인 명단이 비어있어요. "지인 관리" 탭에서 먼저 등록하세요.', 'err'); return; }

  els.load.disabled = true;
  setStatus(`지인 ${friends.length}명 최신글 확인 중...`);
  try {
    let done = 0, failed = 0, newCount = 0;
    await withConcurrency(friends, 4, async (f) => {
      let posts;
      try {
        posts = (await fetchRecentPosts(f.blogId, RECENT_N))
          .filter(p => p?.logNo)
          .map(p => ({ logNo: String(p.logNo), title: p.title || '', link: String(p.link || '').trim(), description: p.description || '' }));
      } catch (_) { failed++; return; }
      done++;
      if (!posts.length) return;   // 글 없음/비공개 등

      const old = rows.get(f.blogId);
      const newestLogNo = posts[0].logNo;
      const changed = !!old?.newestLogNo && String(old.newestLogNo) !== newestLogNo;
      const firstTime = !old;
      const isNewPost = firstTime || changed;
      if (isNewPost) newCount++;

      const done_ = (old?.done && typeof old.done === 'object') ? { ...old.done } : {};
      // 활성 인덱스 = 첫 미처리 글(이미 댓글/건너뜀한 글은 스킵). 모두 처리했으면 마지막 글 유지(완료로 표시).
      let idx = posts.findIndex(p => !done_[p.logNo]);
      if (idx < 0) idx = posts.length - 1;
      // 글이 그대로면(변화 없음) 사용자가 이미 넘겨둔 위치를 존중 — 단, 유효 범위로 clamp.
      if (old && !changed && !firstTime) {
        const prevActive = activePost(old);
        const keepIdx = prevActive ? posts.findIndex(p => p.logNo === prevActive.logNo) : -1;
        if (keepIdx >= 0) idx = keepIdx;
      }

      rows.set(f.blogId, {
        blogId: f.blogId,
        userName: f.nickname || old?.userName || f.blogId,
        memo: f.memo || old?.memo || '',
        recentPosts: posts,
        postIdx: idx,
        newestLogNo,
        done: done_,
        // 활성 글이 그대로면 초안 유지, 바뀌면 폐기.
        draft: (old && posts[idx]?.logNo === activePost(old)?.logNo) ? (old.draft || '') : '',
        edited: (old && posts[idx]?.logNo === activePost(old)?.logNo) ? (old.edited || '') : '',
        draftType: (old && posts[idx]?.logNo === activePost(old)?.logNo) ? (old.draftType || null) : null,
        lastReason: (old && posts[idx]?.logNo === activePost(old)?.logNo) ? (old.lastReason || null) : null,
        attemptedAt: old?.attemptedAt || null,
        isNewPost,
        firstSeenAt: old?.firstSeenAt || Date.now(),
        selected: false,
        generating: false,
      });
    });
    persistSoon();
    const note = newCount ? ` — 새 글 ${newCount}개` : ' — 새 글 없음';
    setStatus(`완료 · 지인 ${done}명 확인${failed ? ` (실패 ${failed})` : ''}${note}`, 'ok');
    render();
  } catch (e) {
    console.error(e);
    setStatus(`실패: ${e.message}`, 'err');
  } finally {
    els.load.disabled = false;
  }
}

// ─── 렌더 ───
function visibleRows() {
  const all = Array.from(rows.values());
  if (currentFilter === 'complete')   return all.filter(isHandled);
  if (currentFilter === 'incomplete') return all.filter(r => !isHandled(r));
  return all;
}

function sortForDisplay(list) {
  // 새 글을 위로, 그 안에서 최신 활성 logNo 순.
  list.sort((a, b) => {
    const an = a.isNewPost ? 1 : 0, bn = b.isNewPost ? 1 : 0;
    if (an !== bn) return bn - an;
    return Number(activePost(b)?.logNo || 0) - Number(activePost(a)?.logNo || 0);
  });
  return list;
}

function render() {
  const list = sortForDisplay(visibleRows());
  if (rows.size === 0) {
    els.list.innerHTML = '<div class="rp-empty">상단 "조회"를 눌러 지인들의 최신글을 불러오세요. (지인은 "지인 관리" 탭에서 등록)</div>';
    updateSelCount();
    return;
  }
  if (!list.length) {
    els.list.innerHTML = '<div class="rp-empty">필터 조건에 맞는 항목이 없습니다.</div>';
    updateSelCount();
    return;
  }

  const frag = document.createDocumentFragment();
  for (let idx = 0; idx < list.length; idx++) {
    const r = list[idx];
    const post = activePost(r);
    if (!post) continue;
    const card = document.createElement('section');
    const entry = r.done?.[post.logNo] || null;
    const submittedThis = entry?.type === 'submitted';
    const skippedThis = entry?.type === 'skipped';
    const handled = !!entry;
    const hasMore = (r.recentPosts || []).some((p, i) => i > (r.postIdx || 0) && !r.done?.[p.logNo]);

    card.className = 'rp-post' + (submittedThis ? ' rp-comment-submitted' : '');
    card.dataset.blogid = r.blogId;

    const text = r.edited || r.draft || '';
    let tag = '';
    if (submittedThis) {
      tag = `<span class="rp-tag submitted" title="${escapeHtml(new Date(entry.at).toLocaleString('ko-KR'))}에 등록">✓ 댓글 완료</span>`;
    } else if (skippedThis) {
      tag = `<span class="rp-tag" style="background:#f4f4f5;color:#71717a">${escapeHtml(entry.reason || '건너뜀')}</span>`;
    } else if (r.lastReason) {
      tag = `<span class="rp-tag" style="background:#fef2f2;color:#b91c1c">실패: ${escapeHtml(r.lastReason)}</span>`;
    } else {
      tag = `<span class="rp-tag pending">미댓글</span>`;
    }
    const newBadge = (r.isNewPost && !handled && String(post.logNo) === String(r.newestLogNo))
      ? `<span class="rp-tag" style="background:#dbeafe;color:#1d4ed8;font-weight:700" title="직전 조회 대비 새로 올라온 글">🆕 새 글</span>`
      : '';
    const postNoLabel = (r.recentPosts || []).length > 1
      ? `<span style="color:#a1a1aa;font-size:10px;" title="이 지인의 최근 글 중 ${(r.postIdx||0)+1}번째를 보는 중">${(r.postIdx || 0) + 1}/${r.recentPosts.length}</span>`
      : '';

    card.innerHTML = `
      <div class="rp-post-head">
        <span style="flex:0 0 auto; min-width:28px; color:#71717a; font-weight:600; font-size:11px; font-variant-numeric:tabular-nums;">${idx + 1}</span>
        <input type="checkbox" class="ff-cb" ${r.selected ? 'checked' : ''} ${handled ? 'disabled' : ''} />
        <span class="rp-tag" style="background:#fef3c7; color:#92400e; font-weight:700">★ 지인</span>
        <span class="rp-title" style="flex:0 0 auto; max-width:150px;">${escapeHtml(r.userName || r.blogId)}</span>
        <span style="color:#71717a; font-size:11px;">@${escapeHtml(r.blogId)}</span>
        <a href="${escapeHtml(post.link)}" target="_blank" class="rp-title">${escapeHtml(post.title || '(제목 없음)')}</a>
        <div class="rp-meta">
          ${postNoLabel}
          ${newBadge}
          ${tag}
        </div>
      </div>
      ${r.memo ? `<div style="color:#a1a1aa;font-size:11px;margin-top:2px;">📝 ${escapeHtml(r.memo)}</div>` : ''}
      ${post.description ? `<div class="rp-c-body" style="color:#52525b;font-size:12px;margin-top:4px;">${escapeHtml(post.description.slice(0, 200))}${post.description.length > 200 ? '...' : ''}</div>` : ''}
      ${submittedThis ? `
        <div class="rp-c-submitted-block">
          <div class="rp-c-submitted-label">→ 내가 단 댓글 (${escapeHtml(new Date(entry.at).toLocaleString('ko-KR'))})</div>
          <div class="rp-c-submitted-text">${escapeHtml(entry.text || '')}</div>
        </div>
        ${hasMore ? `<div class="rp-c-actions" style="margin-top:8px;"><button class="rp-c-next-post" type="button" title="이 지인의 다음(이전) 글을 불러옵니다">다른 글 →</button></div>` : ''}
      ` : skippedThis ? `
        <div class="rp-c-actions" style="margin-top:8px;">
          <span style="color:#a1a1aa; font-size:12px;">${escapeHtml(entry.reason || '건너뜀')}</span>
          ${hasMore ? `<button class="rp-c-next-post" type="button" title="이 지인의 다음(이전) 글을 불러옵니다" style="margin-left:8px;">다른 글 →</button>` : ''}
          <button class="rp-c-retry" type="button" style="margin-left:8px;">이 글 다시</button>
          <a class="rp-c-link" target="_blank" href="${escapeHtml(post.link)}" style="margin-left:auto;">글 열기</a>
        </div>
      ` : `
        <div class="rp-c-actions" style="margin-top:8px;">
          <button class="rp-c-gen" data-gtype="custom" type="button" title="글 본문을 읽고 그 내용에 공감하는 맞춤 댓글">맞춤 댓글</button>
          <button class="rp-c-gen" data-gtype="generic" type="button" title="글 내용과 무관한 일반 방문·안부 인사 (오늘 하루 잘 보내세요 류)">일반 인사</button>
          ${r.draft ? `<span class="rp-c-gtype" style="align-self:center;font-size:10px;color:#a1a1aa">${r.draftType === 'generic' ? '일반 인사' : '맞춤'} 초안</span>` : ''}
          <button class="rp-c-autotype" type="button" ${text ? '' : 'disabled'}>자동 댓글</button>
          <button class="rp-c-copy" type="button" ${text ? '' : 'disabled'}>복사</button>
          <button class="rp-c-next-post" type="button" title="이미 댓글 단 글이면 넘기고, 이 지인의 다음(이전) 글을 불러옵니다">다른 글 →</button>
          <a class="rp-c-link" target="_blank" href="${escapeHtml(post.link)}">글 열기</a>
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

// ─── "다른 글" — 이 글은 넘기고 이 지인의 다음(이전) 글로 ───
async function rotateToNextPost(blogId, btn, { markCurrentSkipped = false } = {}) {
  const r = rows.get(blogId);
  if (!r) return;
  const origLabel = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = '가져오는 중...'; }
  try {
    // 후보가 부족하면 RSS 한 번 더(최근 10개).
    if (!Array.isArray(r.recentPosts) || r.recentPosts.length < 2) {
      try {
        const posts = (await fetchRecentPosts(r.blogId, RECENT_N))
          .filter(p => p?.logNo)
          .map(p => ({ logNo: String(p.logNo), title: p.title || '', link: String(p.link || '').trim(), description: p.description || '' }));
        if (posts.length) {
          const curLogNo = activePost(r)?.logNo;
          r.recentPosts = posts;
          const curIdx = curLogNo ? posts.findIndex(p => p.logNo === String(curLogNo)) : -1;
          r.postIdx = curIdx >= 0 ? curIdx : 0;
        }
      } catch (_) {}
    }
    const cur = activePost(r);
    if (markCurrentSkipped && cur) markDone(r, cur.logNo, { type: 'skipped', reason: '넘어감' });
    const moved = advanceToNextUndone(r);
    if (!moved) {
      // 넘길 미처리 글이 더 없음.
      if (markCurrentSkipped) { persistSoon(); render(); }
      setStatus(`${r.userName || blogId}: 최근 ${(r.recentPosts || []).length}개 중 더 볼 글이 없어요`, '');
      return;
    }
    persistSoon();
    render();
    const np = activePost(r);
    setStatus(`다른 글로 변경 — ${r.userName || blogId}: "${(np?.title || '').slice(0, 30)}"`, 'ok');
  } catch (e) {
    setStatus(`다른 글 찾기 실패: ${e.message}`, 'err');
    if (btn) { btn.disabled = false; btn.textContent = origLabel || '다른 글 →'; }
  }
}

// ─── Gemini 댓글 생성 ───
// type: 'custom' = 글 본문을 읽고 맞춤 공감 댓글 / 'generic' = 본문 안 읽고 일반 방문·안부 인사.
const GEN_LABELS = { custom: '맞춤 댓글', generic: '일반 인사' };
async function generateForRow(blogId, type = 'custom') {
  const r = rows.get(blogId);
  if (!r || r.generating) return;
  const post = activePost(r);
  if (!post) return;
  // 일반 인사는 고정 문구라 AI가 필요 없다 — 키가 없어도 생성된다.
  if (!apiKey && type !== 'generic') { setStatus('Gemini API 키 미설정', 'err'); return; }
  r.generating = true;
  const card = els.list.querySelector(`.rp-post[data-blogid="${CSS.escape(blogId)}"]`);
  const btn = card?.querySelector(`.rp-c-gen[data-gtype="${type}"]`);
  if (btn) { btn.disabled = true; btn.textContent = '생성 중...'; }
  try {
    let p, temperature;
    let out = '';
    if (type === 'generic') {
      // 일반 인사는 고정 문구 — AI를 부르지 않는다(즉시, 비용 0).
      // 같은 톤의 변형을 돌려 써 완전 동일 문자열이 연속되지 않게 한다(cbox 도배 감지 회피).
      out = pickGenericVisitComment();
    } else {
      let body = post.description || '';
      if (body.length < 100) {
        body = await fetchPostBody(r.blogId, post.logNo).catch(() => '') || post.description || '';
      }
      const excerpt = `## 제목\n${post.title || ''}\n\n## 본문\n${(body || '').slice(0, 1800)}`;
      const built = buildVisitComment({ postExcerpt: excerpt });
      built.system = styleHint ? `${built.system}\n\n${styleHint}` : built.system;
      p = built;
      temperature = 0.85;
    }
    if (!out) {
      out = (await generate({ apiKey, model: 'gemini-2.5-flash-lite', system: p.system, user: p.user, temperature })).trim();
    }
    r.draft = out;
    r.edited = '';
    r.draftType = type;
    persistSoon();
    const ta = card?.querySelector('.rp-c-draft');
    if (ta) ta.value = out;
    const auto = card?.querySelector('.rp-c-autotype');
    const copy = card?.querySelector('.rp-c-copy');
    if (auto) auto.disabled = false;
    if (copy) copy.disabled = false;
    return { ok: true };
  } catch (e) {
    console.error(e);
    setStatus(`생성 실패 (${r.userName || blogId}): ${e.message}`, 'err');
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

async function autoCommentOne(blogId, opts = {}) {
  const r = rows.get(blogId);
  if (!r) return { ok: false, reason: 'no-row' };
  const post = activePost(r);
  if (!post) return { ok: false, reason: 'no-post' };
  const text = (r.edited || r.draft || '').trim();
  if (!text) return { ok: false, reason: 'no-draft' };
  const link = String(post.link || '').trim();
  // logNo가 비면 삭제 검사가 생략된다 → 링크에서 뽑아 보강.
  const curLogNo = post.logNo || (link.match(/[?&]logNo=(\d+)/i) || link.match(/blog\.naver\.com\/[^/?#]+\/(\d{6,})/i) || [])[1] || '';
  const tab = await openPostTab(link);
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
    console.warn('[friendfeed] 대상 글 아님(URL) — 등록 중단', onPost);
    try { await chrome.tabs.remove(tab.id); } catch (_) {}
    runningTabId = null;
    return { ok: false, skipped: true, reason: 'post-deleted', detail: onPost };
  }
  const titleCheck = await verifyPostTitle({
    blogId: link.match(/blog\.naver\.com\/([^/?#]+)\//)?.[1] || r.blogId,
    logNo: curLogNo || null,
    expectTitle: post.title || '',
  });
  if (!titleCheck.ok) {
    console.warn('[friendfeed] 대상 글 아님(제목) — 등록 중단', titleCheck);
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
  const watch = watchTabOffPost(tab.id, curLogNo || null, () => {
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
      markDone(r, curLogNo, { type: 'skipped', reason: '대상 글 삭제됨' }); r.lastReason = null; persistSoon();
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
      markDone(r, curLogNo, { type: 'submitted', text });
      r.lastReason = null;
      persistSoon();
      return { ok: true };
    }
    // 이미 이 글에 내 댓글이 있으면(수동 포함) 등록하지 않고 처리로 기록 → 다음 글로 넘어감.
    const alreadyMine = results.some(x => x.result?.alreadyMine);
    if (alreadyMine) {
      markDone(r, curLogNo, { type: 'skipped', reason: '이미 내 댓글 있음' });
      r.lastReason = null;
      const advanced = advanceToNextUndone(r);   // 이미 댓글단 글 → 다음(이전) 글 불러오기
      persistSoon();
      return { ok: false, skipped: true, reason: 'already-mine', advanced };
    }
    const allNoComments = allReasons.length === 1 && allReasons[0] === 'comments-area-not-opened';
    if (allNoComments) {
      markDone(r, curLogNo, { type: 'skipped', reason: '댓글창 없음' });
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
      if (!running) return;
      const res = await generateForRow(r.blogId, type);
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
  if (!(await confirmDialog(`${targets.length}개 글에 차례로 댓글을 자동 등록합니다.\n글마다 새 탭 열림 → 스크롤 → 댓글 입력 → 등록 → 다음.\n이미 내 댓글이 있는 글은 자동으로 건너뜁니다.\n취소: 상단 "중지" 버튼.`, { okText: '자동 등록' }))) return;

  running = true; els.stop.hidden = false; updateSelCount();
  const { chunkSize, cooldownMin } = await getBatchPacing();
  let done = 0, failed = 0, skipped = 0, limitStop = false;
  let backoffStreak = 0;
  let sinceRest = 0;
  try {
    for (let i = 0; i < targets.length; i++) {
      if (!running) break;
      const r = targets[i];
      const post = activePost(r);
      setStatus(`자동 댓글 (${i + 1}/${targets.length}) — ${r.userName || r.blogId}: ${(post?.title || '').slice(0, 30)} · 이번 ${done}건`);
      const res = await autoCommentOne(r.blogId, { closeTab: true });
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
  const blogId = card.dataset.blogid;
  const r = rows.get(blogId);
  if (!r) return;

  if (t.classList.contains('ff-cb')) {
    r.selected = t.checked;
    updateSelCount();
  } else if (t.classList.contains('rp-c-gen')) {
    await generateForRow(blogId, t.dataset.gtype || 'custom');
    render();
  } else if (t.classList.contains('rp-c-next-post')) {
    // 미댓글 카드에서 누르면 "이 글은 이미 처리한 것으로 치고" 다음 글로. (이미 완료/건너뜀 카드면 그냥 다음 글로)
    const alreadyHandled = isHandled(r);
    await rotateToNextPost(blogId, t, { markCurrentSkipped: !alreadyHandled });
  } else if (t.classList.contains('rp-c-copy')) {
    const ta = card.querySelector('.rp-c-draft');
    const text = (ta?.value || '').trim();
    if (!text) return;
    try { await navigator.clipboard.writeText(text); setStatus('복사됨', 'ok'); }
    catch (err) { setStatus(`복사 실패: ${err.message}`, 'err'); }
  } else if (t.classList.contains('rp-c-retry')) {
    // 건너뜀 상태 해제 → 이 글 다시 미완료로.
    const post = activePost(r);
    if (post && r.done?.[post.logNo]) { delete r.done[post.logNo]; r.lastReason = null; persistSoon(); render(); }
  } else if (t.classList.contains('rp-c-autotype')) {
    if (running) { setStatus('이미 실행 중', 'err'); return; }
    const ta = card.querySelector('.rp-c-draft');
    const text = (ta?.value || '').trim();
    if (!text) { setStatus('댓글이 비어있음', 'err'); return; }
    r.edited = text;
    running = true; els.stop.hidden = false; updateSelCount();
    setStatus(`자동 댓글 중 — ${r.userName || r.blogId}`);
    try {
      const res = await autoCommentOne(blogId);
      const msg = res.ok ? `완료 — ${r.userName || r.blogId}`
                 : res.reason === 'already-mine' ? `이미 내 댓글 있음 — ${r.userName || r.blogId}${res.advanced ? ' · 다음 글로 넘어감' : ' · 더 볼 글 없음'}`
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
  const r = rows.get(card.dataset.blogid);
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
  const list = sortForDisplay(visibleRows());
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

els.reset.addEventListener('click', async () => {
  if (!(await confirmDialog('지인 새글 저장 데이터를 모두 삭제합니다. (지인 명단·다른 탭 데이터는 유지됨)', { danger: true, okText: '삭제' }))) return;
  await clearFriendFeedStore();
  rows.clear();
  setStatus('리셋 완료', 'ok');
  render();
});
