// cron 스케줄러 — 지정 시간에 발견→초안 자동 실행.
// (제출은 아직 없음: 초안까지만 쌓고, 승인/제출은 이후 Phase에서 붙인다)
import cron from 'node-cron';
import { discoverFriendfeed } from '../workers/discover-friendfeed.js';
import { runDraftWorker } from '../workers/draft-worker.js';
import { notify } from '../notify/telegram.js';

export async function runPass({ silent = false } = {}) {
  const d = await discoverFriendfeed();
  console.log('[cron] 발견:', d);
  const g = await runDraftWorker();
  console.log('[cron] 초안:', g);
  if (!silent && g.drafted > 0) {
    await notify(`📝 방문 댓글 초안 ${g.drafted}건 대기 중. 폰에서 검수·승인해 주세요.`);
  }
  return { discover: d, draft: g };
}

// 기본: 매일 09:00. CRON 환경변수로 오버라이드.
export function startScheduler(expr = process.env.CRON || '0 9 * * *') {
  if (!cron.validate(expr)) throw new Error(`잘못된 cron 식: ${expr}`);
  console.log(`[cron] 스케줄 등록: "${expr}" (발견→초안)`);
  cron.schedule(expr, () => {
    runPass().catch((e) => console.error('[cron] 패스 오류:', e.message));
  });
}
