// queue_item CRUD.
import { getDb, now } from '../db.js';

// item: { id, feature, blogId, logNo, commentNo, targetUrl, userName, title, brief, source }
export function upsertNew(item) {
  const db = getDb();
  const t = now();
  // 이미 있으면(같은 id) 상태/초안은 건드리지 않고 discovery 메타만 최신화하지 않는다 —
  // 중복 발견 시 초안/승인 상태 보존이 목적. 신규만 삽입.
  const exists = db.prepare('SELECT 1 FROM queue_item WHERE id = ?').get(item.id);
  if (exists) return { inserted: false };
  db.prepare(`
    INSERT INTO queue_item
      (id, feature, blog_id, log_no, comment_no, target_url, user_name, title, brief, source_json, status, created_at, updated_at)
    VALUES
      (@id, @feature, @blogId, @logNo, @commentNo, @targetUrl, @userName, @title, @brief, @sourceJson, 'new', @t, @t)
  `).run({
    id: item.id,
    feature: item.feature,
    blogId: item.blogId ?? null,
    logNo: item.logNo ?? null,
    commentNo: item.commentNo ?? null,
    targetUrl: item.targetUrl ?? null,
    userName: item.userName ?? null,
    title: item.title ?? null,
    brief: item.brief ?? null,
    sourceJson: item.source ? JSON.stringify(item.source) : null,
    t,
  });
  return { inserted: true };
}

export function needingDraft(limit = 50, feature = null) {
  if (feature) {
    return getDb().prepare(`
      SELECT * FROM queue_item
      WHERE status = 'new' AND (draft IS NULL OR draft = '') AND feature = ?
      ORDER BY created_at ASC
      LIMIT ?
    `).all(feature, limit);
  }
  return getDb().prepare(`
    SELECT * FROM queue_item
    WHERE status = 'new' AND (draft IS NULL OR draft = '')
    ORDER BY created_at ASC
    LIMIT ?
  `).all(limit);
}

export function setDraft(id, draft, draftType) {
  getDb().prepare(`
    UPDATE queue_item SET draft = ?, draft_type = ?, status = 'drafted', updated_at = ?
    WHERE id = ?
  `).run(draft, draftType, now(), id);
}

export function setStatus(id, status, extra = {}) {
  const db = getDb();
  const fields = ['status = @status', 'updated_at = @t'];
  const params = { id, status, t: now() };
  if ('lastReason' in extra) { fields.push('last_reason = @lastReason'); params.lastReason = extra.lastReason; }
  if ('limited' in extra) { fields.push('limited = @limited'); params.limited = extra.limited ? 1 : 0; }
  if ('submittedText' in extra) { fields.push('submitted_text = @submittedText', 'submitted_at = @t'); params.submittedText = extra.submittedText; }
  db.prepare(`UPDATE queue_item SET ${fields.join(', ')} WHERE id = @id`).run(params);
}

export function byStatus(status, limit = 100) {
  return getDb().prepare('SELECT * FROM queue_item WHERE status = ? ORDER BY updated_at DESC LIMIT ?').all(status, limit);
}

export function getById(id) {
  return getDb().prepare('SELECT * FROM queue_item WHERE id = ?').get(id);
}

// 모바일 승인 대기 목록(초안 완료된 것). 최근 발견순.
export function forApproval(limit = 100) {
  return getDb().prepare(`
    SELECT * FROM queue_item WHERE status = 'drafted'
    ORDER BY created_at DESC LIMIT ?
  `).all(limit);
}

// 승인 대기 목록 — feature별 상한(각 최대 capPerFeature개)만 반환. 서비스 가볍게 유지용.
export function forApprovalCapped(capPerFeature = 100) {
  return getDb().prepare(`
    SELECT * FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY feature ORDER BY created_at DESC, id DESC) AS rn
      FROM queue_item WHERE status = 'drafted'
    ) WHERE rn <= ?
    ORDER BY created_at DESC
  `).all(capPerFeature);
}

// feature × status 별 개수. 웹앱 상한 안내/버전 표시용.
export function countByFeatureStatus() {
  const rows = getDb().prepare(`SELECT feature, status, COUNT(*) AS n FROM queue_item GROUP BY feature, status`).all();
  const out = {};
  for (const r of rows) { (out[r.feature] ||= {})[r.status] = r.n; }
  return out;
}

// 특정 feature의 승인대기(drafted) 개수 — 초안화 상한 판단용.
export function countDrafted(feature) {
  return getDb().prepare(`SELECT COUNT(*) AS n FROM queue_item WHERE feature = ? AND status = 'drafted'`).get(feature).n;
}

// 하레가 폰에서 승인 — edited(수정본) 저장 + status=approved.
export function approve(id, editedText) {
  const db = getDb();
  const row = db.prepare('SELECT draft FROM queue_item WHERE id = ?').get(id);
  if (!row) return false;
  const text = (editedText != null && editedText !== '') ? editedText : row.draft;
  db.prepare(`UPDATE queue_item SET edited = ?, status = 'approved', updated_at = ? WHERE id = ?`)
    .run(text, now(), id);
  return true;
}

// 제출 디스패처가 집어갈 다음 승인 항목(오래된 것부터, 1건).
export function nextApproved() {
  return getDb().prepare(`
    SELECT * FROM queue_item WHERE status = 'approved'
    ORDER BY updated_at ASC LIMIT 1
  `).get();
}

export function markSubmitting(id) { setStatus(id, 'submitting'); }
export function markDone(id, submittedText) { setStatus(id, 'done', { submittedText }); }
export function markFailed(id, reason, limited = false) { setStatus(id, 'failed', { lastReason: reason, limited }); }
// 제한(도배) 시 다시 승인 상태로 되돌려 나중에 재시도.
export function requeueApproved(id, reason) { setStatus(id, 'approved', { lastReason: reason, limited: true }); }

export function recent(limit = 50) {
  return getDb().prepare('SELECT * FROM queue_item ORDER BY updated_at DESC LIMIT ?').all(limit);
}

export function countByStatus() {
  const rows = getDb().prepare('SELECT status, COUNT(*) n FROM queue_item GROUP BY status').all();
  return Object.fromEntries(rows.map(r => [r.status, r.n]));
}

// 수집 초기화 — 해당 feature의 "미완료" 큐만 삭제(초안·new·승인대기 등).
// 이미 등록완료(done)·전송중(submitting)은 보존(기록/진행중 보호). 삭제 건수 반환.
// 주의: 확장 store는 그대로라, 다음 발견(찾기) 때 미답방/미답글 대상은 다시 수집된다.
export function deletePending(feature) {
  const info = getDb().prepare(
    `DELETE FROM queue_item WHERE feature = ? AND status NOT IN ('done','submitting')`
  ).run(feature);
  return info.changes;
}
