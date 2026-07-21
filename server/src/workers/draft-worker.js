// 초안 워커 — 'new' 큐 항목에 Gemini 초안 생성.
//  friendfeed/visitback = 방문 댓글(buildVisitComment, 본문 읽고 공감)
//  reply              = 내 글 답글(buildReplyToComment, 댓글에 답)
// ⚠️ 방문 댓글엔 하레 1인칭 후기 말투 샘플 미주입(안 한 경험 지어냄 방지).
import { needingDraft, setDraft, setStatus } from '../db/repos/queue.js';
import { fetchPostBody } from '../lib/naver-scrape.js';
import { buildVisitComment, buildReplyToComment } from '../lib/prompts.js';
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
  const rows = needingDraft(limit, feature).filter((r) => DRAFTERS[r.feature]);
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

// 한 feature의 대기 'new'를 50개씩 배치로 전부 소진.
async function drainFeature(feature) {
  let total = 0, again = true;
  while (again) {
    again = false;
    const g = await runDraftWorker({ limit: 50, feature });
    total += g.drafted;
    if (g.candidates >= 50 && g.drafted > 0) again = true; // 상한만큼 찼으면 더 남았을 수 있음
  }
  return total;
}

// 대기 중인 'new' 항목을 초안화. 동시 실행 방지(진행 중이면 요청을 모아 뒤이어 처리).
// feature 지정(예: 'visitback') 시 그 feature를 먼저 소진 → reply 백로그에 막히지 않게.
// null = 전체 소진. push(신규)와 on-demand 발견 완료 둘 다에서 호출.
let _drafting = false;
const _pending = new Set();
export async function kickDraft(feature = null) {
  _pending.add(feature);
  if (_drafting) return { deferred: true };
  _drafting = true;
  let total = 0;
  try {
    while (_pending.size) {
      const feats = [..._pending];
      _pending.clear();
      // 구체 feature 우선 소진, 그다음 전체(null).
      for (const f of feats.filter((x) => x !== null)) total += await drainFeature(f);
      if (feats.includes(null)) total += await drainFeature(null);
    }
    if (total > 0) await notify(`📝 새 초안 ${total}건 대기 중. 폰에서 검수·승인해 주세요.`);
  } catch (e) {
    console.warn('[draft] kickDraft 실패:', e.message);
  } finally {
    _drafting = false;
  }
  return { drafted: total };
}
