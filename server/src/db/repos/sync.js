// 동기화 레코드 저장 + LWW + 알려진 store의 typed 투영.
import { getDb, now } from '../db.js';
import { addFriend, listFriends, removeFriend } from './friends.js';
import { upsertNew } from './queue.js';

// 확장 → 서버 push 적용. records: [{ store, value, updatedAt }]
// LWW: 들어온 updatedAt이 기존보다 클 때만 반영(에코/구버전 무시). 반영된 store 목록 반환.
export function applyPush(records = []) {
  const db = getDb();
  const applied = [];
  let projectedNew = 0;
  const upsert = db.prepare(`
    INSERT INTO sync_record (store, value_json, updated_at, origin)
    VALUES (@store, @value, @updatedAt, 'ext')
    ON CONFLICT(store) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at, origin='ext'
    WHERE excluded.updated_at > sync_record.updated_at
  `);
  const getExisting = db.prepare('SELECT updated_at FROM sync_record WHERE store = ?');
  const tx = db.transaction((recs) => {
    for (const r of recs) {
      if (!r || !r.store) continue;
      const prev = getExisting.get(r.store);
      if (prev && r.updatedAt <= prev.updated_at) continue; // 오래됨 → 무시
      upsert.run({ store: r.store, value: JSON.stringify(r.value ?? null), updatedAt: r.updatedAt || now() });
      applied.push(r.store);
      projectedNew += project(r.store, r.value) || 0;
    }
  });
  tx(records);
  return { applied, projectedNew };
}

function cleanCdata(s) {
  return String(s || '').replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
}
// 링크에서 blogId 추출: blog.naver.com/{blogId}/{logNo} 또는 ?blogId=...
function parseBlogId(link) {
  const s = String(link || '');
  return s.match(/[?&]blogId=([^&]+)/)?.[1]
      || s.match(/blog\.naver\.com\/([^/?#]+)\/\d+/)?.[1]
      || null;
}

// 알려진 store를 typed 테이블/큐로 투영. 새로 만든 queue_item 수 반환.
function project(store, value) {
  if (store === 'friends_v1' && Array.isArray(value)) {
    const incoming = new Map(value.map((f) => [f.blogId, f]));
    for (const f of value) if (f?.blogId) addFriend(f.blogId, f.nickname || '', f.memo || '');
    for (const f of listFriends()) if (!incoming.has(f.blog_id)) removeFriend(f.blog_id);
    return 0;
  }

  // 내 글 답글: reply_store_v1 = { [logNo]: { post{title,link,logNo}, summary, comments:[...] } }
  if (store === 'reply_store_v1' && value && typeof value === 'object') {
    let n = 0;
    for (const [logNo, post] of Object.entries(value)) {
      const comments = post?.comments;
      if (!Array.isArray(comments)) continue;
      const link = cleanCdata(post.post?.link);
      const blogId = parseBlogId(link);
      const postSummary = post.summary || post.post?.title || '';
      for (const c of comments) {
        // "답글 필요" 핵심 조건(확장 reply.js와 동일 골격)
        if (c.isReply || c.deleted || c.isMine) continue;
        if (Number(c.replyAllCount) > 0) continue;
        if (c.submittedAt || c.excludedAt) continue;
        if (!c.contents) continue;
        const r = upsertNew({
          id: `reply:${logNo}:${c.commentNo}`,
          feature: 'reply', blogId, logNo: String(logNo), commentNo: String(c.commentNo),
          targetUrl: link, userName: c.userName, title: post.post?.title || '',
          brief: c.contents,
          source: { postSummary, commentText: c.contents, myBlogId: blogId },
        });
        if (r.inserted) n++;
      }
    }
    return n;
  }

  // 답방: visitback_store_v1 = { [blogId]: { userName, latestPost{logNo,title,link}, answeredLogNo, excludedAt, ... } }
  if (store === 'visitback_store_v1' && value && typeof value === 'object') {
    let n = 0;
    for (const [blogId, row] of Object.entries(value)) {
      const lp = row?.latestPost;
      if (!lp?.logNo || !lp.link) continue;
      if (row.excludedAt) continue;
      if (row.answeredLogNo && String(row.answeredLogNo) === String(lp.logNo)) continue; // 이미 답방한 글
      const r = upsertNew({
        id: `visit:${blogId}:${lp.logNo}`,
        feature: 'visitback', blogId, logNo: String(lp.logNo),
        targetUrl: cleanCdata(lp.link), userName: row.userName || blogId, title: lp.title || '',
        source: { link: cleanCdata(lp.link) },
      });
      if (r.inserted) n++;
    }
    return n;
  }

  return 0;
}

// 서버 → 확장 pull. cursor(updated_at) 이후 server-origin 레코드만.
// (서버가 확장 store를 수정하는 경우 — 예: 완료상태 역투영. Phase3에서 활용)
export function pullSince(cursor = 0) {
  const rows = getDb().prepare(`
    SELECT store, value_json, updated_at FROM sync_record
    WHERE updated_at > ? AND origin = 'server'
    ORDER BY updated_at ASC LIMIT 500
  `).all(cursor);
  const records = rows.map((r) => ({ store: r.store, value: safeParse(r.value_json), updatedAt: r.updated_at }));
  const maxCursor = rows.length ? rows[rows.length - 1].updated_at : cursor;
  return { records, cursor: maxCursor };
}

// 특정 store의 현재 값(JSON 파싱)을 반환. 없으면 null.
// (웹앱 '제외'/'지인' write-back의 read-modify-write용 — sync_record가 확장 store의 정본 미러.)
export function getSyncStore(store) {
  const row = getDb().prepare('SELECT value_json FROM sync_record WHERE store = ?').get(store);
  return row ? safeParse(row.value_json) : null;
}

// 서버가 확장 store를 수정(역투영)할 때 사용 — origin='server'로 기록.
export function serverWrite(store, value) {
  getDb().prepare(`
    INSERT INTO sync_record (store, value_json, updated_at, origin)
    VALUES (?, ?, ?, 'server')
    ON CONFLICT(store) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at, origin='server'
  `).run(store, JSON.stringify(value ?? null), now());
}

function safeParse(s) { try { return JSON.parse(s); } catch { return null; } }
