// REST API + 모바일 웹앱 정적 서빙. 인증은 앞단 CF Access가 담당(여기선 무인증).
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { forApproval, getById, approve, setStatus, countByStatus, recent } from '../db/repos/queue.js';
import { applyPush, pullSince } from '../db/repos/sync.js';
import { kvSet, kvGet } from '../db/repos/kv.js';
import { runDraftWorker } from '../workers/draft-worker.js';
import { notify } from '../notify/telegram.js';
import { kickDispatch, bridgeStatus } from './ws.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(config.root, 'web');

export function buildApp() {
  const app = express();
  app.use(express.json({ limit: '25mb' })); // 초기 동기화 import는 확장 저장소 전체라 클 수 있음

  // 상태 요약
  app.get('/api/status', (_req, res) => {
    res.json({ counts: countByStatus(), bridge: bridgeStatus() });
  });

  // 승인 대기(초안 완료) 목록
  app.get('/api/queue', (_req, res) => {
    const rows = forApproval(200).map(toClient);
    res.json({ items: rows });
  });

  // 최근 전체(디버그)
  app.get('/api/queue/all', (_req, res) => {
    res.json({ items: recent(200).map(toClient) });
  });

  // 단건
  app.get('/api/item/:id', (req, res) => {
    const row = getById(req.params.id);
    if (!row) return res.status(404).json({ error: 'not-found' });
    res.json(toClient(row));
  });

  // 승인(+수정본). 승인 즉시 제출 디스패처 kick.
  app.post('/api/item/:id/approve', (req, res) => {
    const ok = approve(req.params.id, req.body?.text);
    if (!ok) return res.status(404).json({ error: 'not-found' });
    kickDispatch();
    res.json({ ok: true });
  });

  // 건너뛰기
  app.post('/api/item/:id/skip', (req, res) => {
    const row = getById(req.params.id);
    if (!row) return res.status(404).json({ error: 'not-found' });
    setStatus(req.params.id, 'skipped', { lastReason: req.body?.reason || '사용자 건너뜀' });
    res.json({ ok: true });
  });

  // 일괄/선택 승인. body: { items: [{ id, text }] }  (text는 수정본, 없으면 초안)
  app.post('/api/queue/approve-batch', (req, res) => {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    let approved = 0;
    for (const it of items) if (it?.id && approve(it.id, it.text)) approved++;
    if (approved) kickDispatch();
    res.json({ ok: true, approved });
  });

  // 일괄/선택 건너뛰기. body: { ids: [...] }
  app.post('/api/queue/skip-batch', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    let skipped = 0;
    for (const id of ids) if (getById(id)) { setStatus(id, 'skipped', { lastReason: '일괄 건너뜀' }); skipped++; }
    res.json({ ok: true, skipped });
  });

  // ── 동기화 (확장 ↔ 서버) ──────────────────────────────
  // 확장 → 서버 push. body: { records: [{ store, value, updatedAt }] }
  app.post('/api/sync/push', (req, res) => {
    const records = Array.isArray(req.body?.records) ? req.body.records : [];
    const { applied, projectedNew } = applyPush(records);
    res.json({ ok: true, applied, projectedNew });
    // 새 큐 항목이 생겼으면(reply/visitback 등) 초안 생성을 비동기로 트리거.
    if (projectedNew > 0) {
      runDraftWorker()
        .then((r) => { if (r.drafted > 0) notify(`📝 새 초안 ${r.drafted}건 대기 중. 폰에서 검수·승인해 주세요.`); })
        .catch((e) => console.warn('[draft trigger]', e.message));
    }
  });

  // 서버 → 확장 pull. ?since=<updatedAt cursor>
  app.get('/api/sync/pull', (req, res) => {
    const since = Number(req.query.since || 0);
    res.json(pullSince(since));
  });

  // 확장이 라이브 NID 쿠키를 릴레이(만료 대응). body: { cookie }
  app.post('/api/sync/cookie', (req, res) => {
    const cookie = String(req.body?.cookie || '').trim();
    if (!cookie) return res.status(400).json({ error: 'no-cookie' });
    kvSet('naver_cookie', cookie);
    res.json({ ok: true });
  });
  app.get('/api/sync/cookie/status', (_req, res) => {
    const c = kvGet('naver_cookie');
    res.json({ hasCookie: !!c?.value, updatedAt: c?.updatedAt || null });
  });

  // 웹앱 정적 파일
  app.use('/', express.static(WEB_DIR));
  return app;
}

// DB row → 클라이언트 표현(snake→camel, 필요한 것만).
function toClient(r) {
  return {
    id: r.id, feature: r.feature, userName: r.user_name, title: r.title,
    brief: r.brief, targetUrl: r.target_url,
    draft: r.draft, edited: r.edited, draftType: r.draft_type,
    status: r.status, lastReason: r.last_reason,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
