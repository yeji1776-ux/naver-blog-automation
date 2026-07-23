// 초안 워커 — 'new' 큐 항목에 Gemini 초안 생성.
//  friendfeed/visitback = 방문 댓글(buildVisitComment, 본문 읽고 공감)
//  reply              = 내 글 답글(buildReplyToComment, 댓글에 답)
// ⚠️ 방문 댓글엔 하레 1인칭 후기 말투 샘플 미주입(안 한 경험 지어냄 방지).
import { needingDraft, setDraft, setStatus, countDrafted } from '../db/repos/queue.js';
import { fetchPostBody } from '../lib/naver-scrape.js';
import { buildVisitComment, buildVisitCommentGeneric, buildReplyToComment } from '../lib/prompts.js';
import { generate } from '../lib/gemini.js';
import { config, requireGemini } from '../config.js';
import { notify } from '../notify/telegram.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseSource(row) {
  try { return row.source_json ? JSON.parse(row.source_json) : {}; } catch { return {}; }
}

async function draftVisit(row) {
  // 방문 댓글: 본문 읽고 공감 (friendfeed / visitback 공통)
  let body = row.brief || '';
  if (body.length < 100 && row.blog_id && row.log_no) {
    body = (await fetchPostBody(row.blog_id, row.log_no).catch(() => '')) || row.brief || '';
  }
  const excerpt = `## 제목\n${row.title || ''}\n\n## 본문\n${(body || '').slice(0, 1800)}`;
  const p = buildVisitComment({ postExcerpt: excerpt });
  return runGemini(p, 0.85);
}

// 특정 생성유형으로 방문 댓글 재생성 — type: 'custom'(본문 읽고 공감) | 'generic'(일반 인사).
// 웹앱 카드의 '맞춤 다시'/'일반 인사' 버튼이 호출한다.
export async function draftVisitByType(row, type = 'custom') {
  if (type === 'generic') {
    const p = buildVisitCommentGeneric({ postTitle: row.title || '' });
    return runGemini(p, 0.95);
  }
  return draftVisit(row);
}

async function draftReply(row) {
  // 내 글 답글: postSummary + 댓글 원문
  const src = parseSource(row);
  const p = buildReplyToComment({
    postSummary: src.postSummary || row.title || '',
    commentText: src.commentText || row.brief || '',
  });
  return runGemini(p, 0.8);
}

async function runGemini(p, temperature) {
  return (await generate({
    apiKey: config.geminiApiKey, model: config.geminiModel,
    system: p.system, user: p.user, temperature,
  })).trim();
}

const DRAFTERS = {
  friendfeed: draftVisit,
  visitback: draftVisit,
  reply: draftReply,
};

export async function runDraftWorker({ limit = 50, feature = null } = {}) {
  requireGemini();
  let rows = needingDraft(limit, feature).filter((r) => DRAFTERS[r.feature]);
  // 자동(feature 미지정) 초안화에선 답글 제외 — 토큰 절약. 답글은 명시 요청(feature:'reply') 때만.
  if (feature === null && !config.autoDraftReply) rows = rows.filter((r) => r.feature !== 'reply');
  let drafted = 0, failed = 0;
  for (const row of rows) {
    try {
      const out = await DRAFTERS[row.feature](row);
      if (out) { setDraft(row.id, out, row.feature === 'reply' ? 'reply' : 'custom'); drafted++; }
      else { setStatus(row.id, 'new', { lastReason: '빈 초안' }); failed++; }
    } catch (e) {
      setStatus(row.id, 'new', { lastReason: `생성 실패: ${e.message}` });
      failed++;
      console.warn(`[draft] ${row.id} 실패: ${e.message}`);
    }
    await sleep(500);
  }
  return { candidates: rows.length, drafted, failed };
}

// 서비스 가볍게 — feature별 "승인대기(drafted)" 상한. 초과분은 'new'로 남겨두고 초안화 보류.
// (남편이 일부러 제한 — 이 값을 올리거나 없애면 나머지도 초안화됨. 웹앱에 안내 문구 표시.)
export const DRAFT_CAP_PER_FEATURE = 100;

// 상한 적용 대상(현재 활성 feature). null(전체) 요청 시 이 순서로 소진(답방 우선).
// 답글은 기본적으로 자동 초안화에서 제외(토큰 절약) — config.autoDraftReply=true면 포함.
// (웹앱 '새 답글 찾기'는 kickDraft('reply')로 명시 요청하므로 이 목록과 무관하게 항상 동작.)
const ACTIVE_FEATURES = config.autoDraftReply ? ['visitback', 'reply'] : ['visitback'];

// 한 feature의 'new'를 상한까지만 초안화(50개씩 배치). drafted가 이미 상한이면 아무것도 안 함.
async function drainFeature(feature) {
  let total = 0;
  while (true) {
    const room = DRAFT_CAP_PER_FEATURE - countDrafted(feature);
    if (room <= 0) break;                            // 상한 도달 — 나머지는 'new'로 보류
    const g = await runDraftWorker({ limit: Math.min(50, room), feature });
    total += g.drafted;
    if (g.drafted === 0) break;                      // 더 만들 것 없음
  }
  return total;
}

// 대기 'new'를 초안화(상한 준수). 동시 실행 방지(진행 중이면 요청을 모아 뒤이어 처리).
// feature 지정 시 그것 먼저, null=전체(활성 feature 답방→댓글 순). push·발견완료 양쪽 호출.
let _drafting = false;
const _pending = new Set();
export async function kickDraft(feature = null) {
  _pending.add(feature);
  if (_drafting) return { deferred: true };
  _drafting = true;
  let total = 0;
  try {
    while (_pending.size) {
      const reqs = [..._pending];
      _pending.clear();
      const order = [];
      for (const f of reqs) if (f && !order.includes(f)) order.push(f);          // 구체 요청 우선
      if (reqs.includes(null)) for (const f of ACTIVE_FEATURES) if (!order.includes(f)) order.push(f);
      for (const f of order) total += await drainFeature(f);
    }
    if (total > 0) await notify(`📝 새 초안 ${total}건 대기 중. 폰에서 검수·승인해 주세요.`);
  } catch (e) {
    console.warn('[draft] kickDraft 실패:', e.message);
  } finally {
    _drafting = false;
  }
  return { drafted: total };
}
