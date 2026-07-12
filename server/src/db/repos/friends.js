// friends CRUD. (동기화 Phase에서 확장 friends_v1 ↔ 이 테이블 미러링)
import { getDb, now } from '../db.js';

export function addFriend(blogId, nickname = '', memo = '') {
  getDb().prepare(`
    INSERT INTO friends (blog_id, nickname, memo, added_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(blog_id) DO UPDATE SET nickname = excluded.nickname, memo = excluded.memo
  `).run(blogId, nickname, memo, now());
}

export function listFriends() {
  return getDb().prepare('SELECT * FROM friends ORDER BY added_at ASC').all();
}

export function removeFriend(blogId) {
  getDb().prepare('DELETE FROM friends WHERE blog_id = ?').run(blogId);
}
