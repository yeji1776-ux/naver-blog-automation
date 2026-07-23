// 답방 자동 발견 (Phase 3 무인화) — discover-reply가 채운 reply_store에서
// 내 글 댓글자들을 모아, 각자 RSS 최신글을 가져와 visitback_store_v1을 갱신한다.
// → onChanged → 동기화 → 서버가 visit queue_item 투영 → 초안 → 폰 승인.
// visitback.js의 collectFromReplyStore + enrichment 로직을 헤드리스로 복제.

import { getSettings, getReplyStore, getVisitStore, setVisitStore } from '../lib/settings.js';
import { fetchRecentPosts } from '../lib/naver-scrape.js';
import { isBridgeEnabled } from './bridge-config.js';
import { isDiscoverStopRequested } from './discover-control.js';

function log(...a) { console.log('[discover-visitback]', ...a); }

// visitback.js:blogIdFromUrl 복제.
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

// cbox 댓글 시각 → ms. 네이버가 형식을 섞어 준다:
//  ISO "2026-07-01T14:32:01+0900" · epoch(초/ms) · 점표기 "2026.07.01. 22:00" · "2026-07-01 22:00"
// 점표기를 못 읽으면 컷오프('이후 댓글만')에서 해당 댓글자가 lastCommentAt=null로 탈락하므로
// UI 탭(visitback.js:parseRegTime)과 동일하게 폴백까지 처리한다.
function parseRegTime(s) {
  if (s == null || s === '') return null;
  const str = String(s).trim();
  if (/^\d+$/.test(str)) { const n = Number(str); return n < 1e12 ? n * 1000 : n; }
  const t = Date.parse(str);
  if (!Number.isNaN(t)) return t;
  const m = str.match(/(\d{4})[.\-/]\s*(\d{1,2})[.\-/]\s*(\d{1,2})[.\s]*(?:(\d{1,2}):(\d{2}))?/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)).getTime();
  return null;
}

function stripCdata(s) {
  return String(s || '').replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
}

// reply_store에서 내 글에 댓글 단 사람들을 blogId별로 모은다(내 댓글·답글·삭제 제외).
function collectCommenters(replyStore, myBlogId, mode = 'all') {
  const byBlogId = new Map();
  for (const [logNo, s] of Object.entries(replyStore || {})) {
    for (const c of s.comments || []) {
      if (c.isReply || c.deleted || c.isMine) continue;
      if (mode === 'replied' && (!c.submittedAt || c.autoDone)) continue; // '답글 단 사람만'
      const blogId = blogIdFromUrl(c.userBlogUrl);
      if (!blogId || blogId === myBlogId) continue;
      const cur = byBlogId.get(blogId) || {
        blogId, userName: c.userName, fromPosts: new Set(), fromPostTitles: {},
        commentAtByPost: {}, lastCommentAt: null,
      };
      cur.fromPosts.add(logNo);
      cur.fromPostTitles[logNo] = s.post?.title || cur.fromPostTitles[logNo] || '(제목 없음)';
      const ct = parseRegTime(c.regTime);
      if (ct != null) {
        cur.commentAtByPost[logNo] = ct;
        if (!cur.lastCommentAt || ct > cur.lastCommentAt) cur.lastCommentAt = ct;
      }
      cur.userName = c.userName || cur.userName;
      byBlogId.set(blogId, cur);
    }
  }
  return Array.from(byBlogId.values()).map((x) => ({ ...x, fromPosts: Array.from(x.fromPosts) }));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let running = false;

export async function discoverVisitback({ maxCommenters = 40, mode = 'all', commentCutoff = 0 } = {}) {
  if (!(await isBridgeEnabled())) return;
  if (running) { log('이미 실행 중 — 건너뜀'); return; }
  running = true;
  try {
    const s = await getSettings();
    const myBlogId = s.myBlogId;
    if (!myBlogId) { log('내 블로그 ID 미설정 — 건너뜀'); return; }

    const replyStore = await getReplyStore();
    let commenters = collectCommenters(replyStore, myBlogId, mode);
    // 이후 댓글만(컷오프) — 마지막 댓글 시각이 기준 이후인 사람만.
    if (commentCutoff) commenters = commenters.filter((c) => (c.lastCommentAt || 0) >= commentCutoff);
    // 최근 댓글자 우선, 상한.
    commenters.sort((a, b) => (b.lastCommentAt || 0) - (a.lastCommentAt || 0));
    commenters = commenters.slice(0, maxCommenters);
    if (!commenters.length) { log('댓글자 없음 — 건너뜀'); return; }

    const store = await getVisitStore();
    const nowMs = Date.now();
    let enriched = 0;
    for (const cm of commenters) {
      if (isDiscoverStopRequested()) { log('멈춤 요청 — 발견 중단(부분 저장)'); break; }
      let latestPost = null;
      try {
        const posts = await fetchRecentPosts(cm.blogId, 1);
        const p = posts[0];
        if (p?.logNo) latestPost = { logNo: p.logNo, title: p.title, link: stripCdata(p.link) };
      } catch (e) { log('RSS 실패', cm.blogId, e.message); }
      await sleep(200);
      if (latestPost) enriched++;

      const prev = store[cm.blogId] || {};
      store[cm.blogId] = {
        ...prev,
        blogId: cm.blogId,
        userName: cm.userName || prev.userName,
        fromPosts: cm.fromPosts,
        fromPostTitles: cm.fromPostTitles,
        commentAtByPost: cm.commentAtByPost,
        lastCommentAt: cm.lastCommentAt || prev.lastCommentAt || null,
        firstSeenAt: prev.firstSeenAt || nowMs,
        lastSeenAt: nowMs,
        latestPost: latestPost || prev.latestPost || null,
        // 초안·제출·답방 상태는 보존
        draft: prev.draft || '',
        edited: prev.edited || '',
        draftForLogNo: prev.draftForLogNo ?? null,
        draftType: prev.draftType ?? null,
        submittedAt: prev.submittedAt ?? null,
        submittedText: prev.submittedText ?? null,
        answeredLogNo: prev.answeredLogNo ?? null,
        answeredLink: prev.answeredLink ?? null,
        excludedAt: prev.excludedAt ?? null,
      };
    }
    await setVisitStore(store); // → onChanged → 동기화 → 서버 투영
    const stopped = isDiscoverStopRequested();
    log(`발견 ${stopped ? '중단' : '완료'}: 댓글자 ${commenters.length}명, 최신글 ${enriched}건 → 저장/동기화`);
    return { commenters: commenters.length, enriched, stopped };
  } catch (e) {
    log('오류', e.message);
  } finally {
    running = false;
  }
}
