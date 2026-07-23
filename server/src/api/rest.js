// REST API + 모바일 웹앱 정적 서빙. 인증은 앞단 CF Access가 담당(여기선 무인증).
import express from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { forApprovalCapped, countByFeatureStatus, getById, approve, setStatus, setDraft, upsertNew, countByStatus, recent, deletePending } from '../db/repos/queue.js';
import { applyPush, pullSince, getSyncStore, serverWrite } from '../db/repos/sync.js';
import { addFriend, listFriends } from '../db/repos/friends.js';
import { fetchRecentPosts } from '../lib/naver-scrape.js';
import { kvSet, kvGet } from '../db/repos/kv.js';
import { kickDraft, draftVisitByType, DRAFT_CAP_PER_FEATURE } from '../workers/draft-worker.js';
import { kickDispatch, bridgeStatus, requestDiscover, requestDiscoverStop } from './ws.js';
import { discoverPreview } from '../lib/discover-preview.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(config.root, 'web');

// ── 인증 게이트 (모바일 웹앱) ───────────────────────────────────────
// CF 터널(외부) 접속에만 비밀번호를 요구한다. 로컬/확장(127.0.0.1 직결, Cf-Ray 없음)은 신뢰.
const AUTH_COOKIE = 'hb_auth';
const AUTH_TOKEN = config.appPassword
  ? crypto.createHash('sha256').update('hare-blog:' + config.appPassword).digest('hex')
  : '';

function viaTunnel(req) {
  const h = req.headers || {};
  return !!(h['cf-ray'] || h['cf-connecting-ip']);
}
function parseCookies(req) {
  const out = {};
  const raw = req.headers?.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function isAuthed(req) {
  return !!AUTH_TOKEN && parseCookies(req)[AUTH_COOKIE] === AUTH_TOKEN;
}

const LOGIN_HTML = `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>하레 승인함 · 로그인</title>
<style>body{font-family:-apple-system,system-ui,"Apple SD Gothic Neo",sans-serif;background:#f0f9ff;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
.box{background:#fff;padding:28px 24px;border-radius:18px;box-shadow:0 8px 30px rgba(2,132,199,.15);width:min(90vw,320px);text-align:center}
h1{font-size:19px;margin:0 0 4px;color:#0c4a6e}p{color:#64748b;font-size:13px;margin:0 0 18px}
input{width:100%;box-sizing:border-box;padding:12px;font-size:20px;text-align:center;letter-spacing:.25em;border:1px solid #bae6fd;border-radius:12px;margin-bottom:12px}
button{width:100%;padding:12px;font-size:15px;font-weight:600;color:#fff;background:#0ea5e9;border:0;border-radius:12px}
.err{color:#e11d48;font-size:13px;min-height:18px;margin-top:8px}</style></head>
<body><form class="box" onsubmit="return go(event)">
<h1>하레 승인함</h1><p>비밀번호를 입력해 주세요</p>
<input id="pw" type="password" inputmode="text" autocomplete="current-password" autofocus>
<button type="submit">들어가기</button><div class="err" id="err"></div>
<script>async function go(e){e.preventDefault();var pw=document.getElementById('pw').value;
var r=await fetch('/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:pw})});
if(r.ok){location.replace('/')}else{document.getElementById('err').textContent='비밀번호가 틀렸어요';document.getElementById('pw').value=''}return false}</script>
</form></body></html>`;

export function buildApp() {
  const app = express();
  app.use(express.json({ limit: '25mb' })); // 초기 동기화 import는 확장 저장소 전체라 클 수 있음

  // 로그인 — 올바른 비밀번호면 인증 쿠키 발급(외부 접속용).
  app.post('/api/login', (req, res) => {
    if (!config.appPassword) return res.json({ ok: true });
    if (String(req.body?.password || '') !== config.appPassword) {
      return res.status(401).json({ error: 'bad-password' });
    }
    res.setHeader('Set-Cookie',
      `${AUTH_COOKIE}=${AUTH_TOKEN}; HttpOnly; Path=/; Max-Age=15552000; SameSite=Lax`);
    res.json({ ok: true });
  });

  // 인증 게이트 — CF 터널(외부) 접속에만 비밀번호 요구. 로컬/확장(직결)은 통과.
  app.use((req, res, next) => {
    if (!config.appPassword) return next();      // 게이트 OFF(비번 미설정)
    if (!viaTunnel(req)) return next();           // 로컬/확장 신뢰
    if (req.path === '/api/login' || isAuthed(req)) return next();
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'auth-required' });
    res.status(401).type('html').send(LOGIN_HTML);  // 웹앱 페이지 → 로그인 화면
  });

  // 상태 요약 (+ 버전, feature별 개수, 상한값)
  app.get('/api/status', (_req, res) => {
    res.json({
      version: config.version,
      counts: countByStatus(),
      features: countByFeatureStatus(),
      draftCap: DRAFT_CAP_PER_FEATURE,
      bridge: bridgeStatus(),
    });
  });

  // 웹앱 → on-demand 발견 요청. body: { feature: 'reply'|'visitback'|'all' }
  // 확장의 정본 발견 함수를 WS로 원격 실행시킨다(발견은 확장에서 수 분 비동기 진행 →
  // 완료 시 push → 자동 초안화 → 이 큐에 등장). 연결 없으면 503.
  app.post('/api/discover', (req, res) => {
    const feature = ['reply', 'visitback', 'all'].includes(req.body?.feature) ? req.body.feature : 'all';
    // 발견 옵션(확장으로 전달): mode(전 댓글자/답글단사람) · scanN(내 글 최근 몇 개 새로 스캔) · commentCutoff(이후 댓글만).
    const opts = {
      mode: ['all', 'replied'].includes(req.body?.mode) ? req.body.mode : undefined,
      scanN: Number(req.body?.scanN) || undefined,
      commentCutoff: Number(req.body?.commentCutoff) || undefined,
    };
    // 이미 쌓인 해당 feature의 'new' 백로그를 즉시 초안화 시작(발견 완료를 안 기다리고).
    kickDraft(feature === 'all' ? null : feature);
    const r = requestDiscover(feature, opts); // 새 발견도 요청(완료 시 또 초안화).
    if (!r.ok) return res.status(r.reason === 'ext-disconnected' ? 503 : 500).json(r);
    res.json(r);
  });

  // 웹앱 확인 모달용 — 발견 '대상 수' 미리보기(확장 왕복 없이 서버 미러 reply_store에서 계산).
  // body: { feature, mode, commentCutoff }. 마지막 동기화 기준 추정치(실제는 스캔으로 더 늘 수 있음).
  app.post('/api/discover/preview', (req, res) => {
    const feature = ['reply', 'visitback', 'all'].includes(req.body?.feature) ? req.body.feature : 'all';
    const opts = {
      mode: ['all', 'replied'].includes(req.body?.mode) ? req.body.mode : 'all',
      scanN: Number(req.body?.scanN) || undefined,
      commentCutoff: Number(req.body?.commentCutoff) || undefined,
    };
    try {
      res.json({ ok: true, feature, ...discoverPreview(feature, opts) });
    } catch (e) {
      res.status(500).json({ ok: false, reason: e.message });
    }
  });

  // 웹앱 → 진행 중 발견 멈춤. 확장 루프가 진행 중 항목 하나 끝낸 뒤 중단(부분 결과 저장).
  app.post('/api/discover/stop', (_req, res) => {
    const r = requestDiscoverStop();
    if (!r.ok) return res.status(r.reason === 'not-running' ? 409 : 503).json(r);
    res.json(r);
  });

  // 승인 대기(초안 완료) 목록 — feature별 상한(각 최대 DRAFT_CAP_PER_FEATURE개)만.
  app.get('/api/queue', (_req, res) => {
    const rows = forApprovalCapped(DRAFT_CAP_PER_FEATURE).map(toClient);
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

  // 웹앱 → feature별 수집 초기화(미완료 큐 비우기). body: { feature: 'reply'|'visitback' }
  // done/submitting은 보존. 확장 store는 안 건드리므로 다음 '찾기' 때 다시 수집될 수 있음.
  app.post('/api/queue/reset', (req, res) => {
    const feature = req.body?.feature;
    if (!['reply', 'visitback'].includes(feature)) return res.status(400).json({ error: 'bad-feature' });
    const deleted = deletePending(feature);
    res.json({ ok: true, deleted });
  });

  // 답방 대상 영구 제외 — 확장 visitback_store_v1[blogId].excludedAt로 write-back(→다음 발견에서도 제외).
  // queue_item은 skipped 처리해 승인 목록에서 즉시 제거. 확장은 syncTick(~1분)에 pull 반영.
  app.post('/api/item/:id/exclude', (req, res) => {
    const row = getById(req.params.id);
    if (!row) return res.status(404).json({ error: 'not-found' });
    if (row.feature === 'visitback' && row.blog_id) {
      const store = getSyncStore('visitback_store_v1') || {};
      const prev = store[row.blog_id] || { blogId: row.blog_id, userName: row.user_name || row.blog_id };
      store[row.blog_id] = { ...prev, excludedAt: Date.now() };
      serverWrite('visitback_store_v1', store);
    }
    setStatus(req.params.id, 'skipped', { lastReason: '제외(영구)' });
    res.json({ ok: true });
  });

  // 초안 재생성 — type: 'custom'(글 읽고 공감) | 'generic'(일반 인사). visitback/friendfeed.
  app.post('/api/item/:id/redraft', async (req, res) => {
    const row = getById(req.params.id);
    if (!row) return res.status(404).json({ error: 'not-found' });
    if (!['visitback', 'friendfeed'].includes(row.feature)) return res.status(400).json({ error: 'bad-feature' });
    const type = req.body?.type === 'generic' ? 'generic' : 'custom';
    try {
      const out = (await draftVisitByType(row, type) || '').trim();
      if (!out) return res.status(502).json({ error: 'empty-draft' });
      setDraft(row.id, out, type);
      res.json({ ok: true, draft: out, type });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // 지인 등록 — friends 테이블 + 확장 friends_v1 write-back(→확장 지인목록에도 반영).
  app.post('/api/item/:id/friend', (req, res) => {
    const row = getById(req.params.id);
    if (!row) return res.status(404).json({ error: 'not-found' });
    if (!row.blog_id) return res.status(400).json({ error: 'no-blog-id' });
    addFriend(row.blog_id, row.user_name || '', '');
    const friends = listFriends().map((f) => ({ blogId: f.blog_id, nickname: f.nickname || '', memo: f.memo || '' }));
    serverWrite('friends_v1', friends);
    res.json({ ok: true });
  });

  // 다른 글 찾기 — 답방 대상의 '최신글' 대신 다른 최근글로 순환(상대 RSS 최근 10개에서 다음 글).
  // 새 글로 queue_item 생성 + 재초안, 기존 항목은 skipped. 확장 store latestPost도 write-back.
  app.post('/api/item/:id/retarget', async (req, res) => {
    const row = getById(req.params.id);
    if (!row) return res.status(404).json({ error: 'not-found' });
    if (row.feature !== 'visitback' || !row.blog_id) return res.status(400).json({ error: 'bad-feature' });
    try {
      const posts = (await fetchRecentPosts(row.blog_id, 10)).filter((p) => p.logNo);
      if (posts.length < 2) return res.status(409).json({ error: 'no-other-post' });
      const curIdx = posts.findIndex((p) => String(p.logNo) === String(row.log_no));
      const next = posts[(curIdx + 1 + posts.length) % posts.length]; // 못 찾으면(-1) 최신글(0)로
      if (String(next.logNo) === String(row.log_no)) return res.status(409).json({ error: 'no-other-post' });
      const link = String(next.link || '').replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
      const newId = `visit:${row.blog_id}:${next.logNo}`;
      upsertNew({
        id: newId, feature: 'visitback', blogId: row.blog_id, logNo: String(next.logNo),
        targetUrl: link, userName: row.user_name, title: next.title || '', source: { link },
      });
      if (newId !== row.id) setStatus(row.id, 'skipped', { lastReason: '다른 글로 이동' });
      // 확장 store latestPost 갱신(이전 초안 폐기) — write-back.
      const store = getSyncStore('visitback_store_v1') || {};
      const prev = store[row.blog_id] || { blogId: row.blog_id, userName: row.user_name || row.blog_id };
      store[row.blog_id] = { ...prev, latestPost: { logNo: String(next.logNo), title: next.title || '', link }, draft: '', edited: '', draftForLogNo: null };
      serverWrite('visitback_store_v1', store);
      // 새 대상 초안 생성.
      const out = (await draftVisitByType(getById(newId), 'custom') || '').trim();
      if (out) setDraft(newId, out, 'custom');
      res.json({ ok: true, newId, logNo: String(next.logNo), title: next.title || '', drafted: !!out });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // 답방 맥락(정확도 판단용) — 이 사람이 '내 어떤 글에 언제' 댓글을 달았는지.
  // visitback_store_v1[blogId]의 fromPosts/fromPostTitles/commentAtByPost + reply_store 링크.
  app.get('/api/item/:id/context', (req, res) => {
    const row = getById(req.params.id);
    if (!row) return res.status(404).json({ error: 'not-found' });
    if (row.feature !== 'visitback' || !row.blog_id) return res.json({ posts: [] });
    const e = (getSyncStore('visitback_store_v1') || {})[row.blog_id] || {};
    const reply = getSyncStore('reply_store_v1') || {};
    const titles = e.fromPostTitles || {};
    const ats = e.commentAtByPost || {};
    const logNos = (e.fromPosts && e.fromPosts.length) ? e.fromPosts : Object.keys(titles);
    const posts = logNos.map((ln) => {
      const link = String(reply[ln]?.post?.link || '').replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
      return { logNo: String(ln), title: titles[ln] || reply[ln]?.post?.title || '(제목 없음)', commentAt: ats[ln] || null, url: link || null };
    }).sort((a, b) => (b.commentAt || 0) - (a.commentAt || 0));
    res.json({ posts, lastCommentAt: e.lastCommentAt || null, userName: e.userName || row.user_name || row.blog_id });
  });

  // ── 동기화 (확장 ↔ 서버) ──────────────────────────────
  // 확장 → 서버 push. body: { records: [{ store, value, updatedAt }] }
  app.post('/api/sync/push', (req, res) => {
    const records = Array.isArray(req.body?.records) ? req.body.records : [];
    const { applied, projectedNew } = applyPush(records);
    res.json({ ok: true, applied, projectedNew });
    // 새 큐 항목이 생겼으면(reply/visitback 등) 대기 초안을 비동기로 소진(중복 실행 방지 내장).
    if (projectedNew > 0) kickDraft();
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
