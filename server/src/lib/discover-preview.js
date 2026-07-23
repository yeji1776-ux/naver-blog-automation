// 발견 '대상 수' 미리보기 — 웹앱 확인 모달용.
// 확장을 왕복하지 않고, 서버가 미러하는 reply_store_v1(sync_record)에서 바로 센다.
// 필터 골격은 확장 discover-visitback.js:collectCommenters / db/repos/sync.js:project(reply)와 일치.
// ⚠️ '마지막 동기화 기준' 추정치 — 실제 발견은 RSS/스크랩으로 더 찾을 수 있다(특히 scanN).
import { getSyncStore } from '../db/repos/sync.js';

// 확장 discoverVisitback maxCommenters 기본값과 일치(변경 시 함께 맞출 것).
const VISITBACK_MAX = 40;

// 확장 discover-visitback.js:blogIdFromUrl 이식.
function blogIdFromUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(url.startsWith('//') ? 'https:' + url : url, 'https://blog.naver.com');
    const qid = u.searchParams.get('blogId');
    if (qid) return qid;
    const seg = u.pathname.split('/').filter(Boolean);
    if (seg[0] && !seg[0].includes('.')) return seg[0];
  } catch (_) {}
  return (url.match(/[?&]blogId=([^&#]+)/) || [])[1] || '';
}

// 확장 discover-visitback.js:parseRegTime 이식 — ISO/epoch/점표기("2026.07.01. 22:00") 모두 처리.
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

// reply_store의 글은 전부 '내 글'이므로, 아무 글 링크에서 내 blogId를 유도한다.
function deriveMyBlogId(replyStore) {
  for (const post of Object.values(replyStore || {})) {
    const id = blogIdFromUrl(post?.post?.link);
    if (id) return id;
  }
  return '';
}

// 답방 대상 수 — 확장 collectCommenters(mode) + 컷오프 + 상한과 동일.
function countVisitback(replyStore, { mode = 'all', commentCutoff = 0 } = {}) {
  const myBlogId = deriveMyBlogId(replyStore);
  const lastByBlogId = new Map(); // 댓글자 blogId → 마지막 댓글 시각
  for (const s of Object.values(replyStore || {})) {
    for (const c of s?.comments || []) {
      if (c.isReply || c.deleted || c.isMine) continue;
      if (mode === 'replied' && (!c.submittedAt || c.autoDone)) continue; // '답글 단 사람만'
      const blogId = blogIdFromUrl(c.userBlogUrl);
      if (!blogId || blogId === myBlogId) continue;
      const ct = parseRegTime(c.regTime) || 0;
      lastByBlogId.set(blogId, Math.max(ct, lastByBlogId.get(blogId) || 0));
    }
  }
  let total = 0;
  for (const last of lastByBlogId.values()) {
    if (commentCutoff && last < commentCutoff) continue;
    total++;
  }
  return { commenters: Math.min(total, VISITBACK_MAX), total, mode };
}

// 답글 필요 수 — db/repos/sync.js:project(reply_store_v1)의 필터와 동일.
function countReply(replyStore) {
  let pending = 0;
  for (const s of Object.values(replyStore || {})) {
    const comments = s?.comments;
    if (!Array.isArray(comments)) continue;
    for (const c of comments) {
      if (c.isReply || c.deleted || c.isMine) continue;
      if (Number(c.replyAllCount) > 0) continue;
      if (c.submittedAt || c.excludedAt) continue;
      if (!c.contents) continue;
      pending++;
    }
  }
  return { pending };
}

// feature: 'reply' | 'visitback' | 'all'. opts: { mode, scanN, commentCutoff }.
export function discoverPreview(feature = 'all', opts = {}) {
  const replyStore = getSyncStore('reply_store_v1') || {};
  const synced = Object.keys(replyStore).length > 0; // 한 번이라도 동기화됐는지
  const counts = {};
  if (feature === 'reply' || feature === 'all') counts.reply = countReply(replyStore);
  if (feature === 'visitback' || feature === 'all') counts.visitback = countVisitback(replyStore, opts);
  return { synced, counts };
}
