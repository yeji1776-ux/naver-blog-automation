// Phase 1 서버 뼈대 CLI (제출 제외).
//   node src/cli.js add-friend <blogId> [nickname]
//   node src/cli.js list-friends
//   node src/cli.js remove-friend <blogId>
//   node src/cli.js discover          # 친구 최근 글 → 큐 신규 등록
//   node src/cli.js draft             # 'new' 큐 → Gemini 초안
//   node src/cli.js run               # discover + draft 한 번
//   node src/cli.js queue [status]    # 큐 조회 (기본 전체 최근)
//   node src/cli.js serve             # cron 스케줄러 상주
import { addFriend, listFriends, removeFriend } from './db/repos/friends.js';
import { recent, byStatus, countByStatus } from './db/repos/queue.js';
import { discoverFriendfeed } from './workers/discover-friendfeed.js';
import { runDraftWorker } from './workers/draft-worker.js';
import { runPass, startScheduler } from './cron/scheduler.js';

function preview(s, n = 50) {
  return String(s || '').replace(/\s+/g, ' ').slice(0, n);
}

function printQueue(rows) {
  if (!rows.length) { console.log('(큐 비어 있음)'); return; }
  for (const r of rows) {
    console.log(`- [${r.status}] ${r.feature} | ${r.user_name || r.blog_id}`);
    console.log(`    제목: ${preview(r.title, 60)}`);
    if (r.draft) console.log(`    초안: ${preview(r.draft, 80)}`);
    console.log(`    ${r.target_url || ''}`);
  }
  console.log(`\n합계: ${rows.length}건  |  상태별:`, countByStatus());
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case 'add-friend': {
      if (!args[0]) return console.error('사용법: add-friend <blogId> [nickname]');
      addFriend(args[0], args[1] || '');
      console.log(`친구 추가: ${args[0]} ${args[1] || ''}`);
      break;
    }
    case 'list-friends': {
      const fs = listFriends();
      if (!fs.length) console.log('(친구 없음) add-friend로 추가하세요.');
      for (const f of fs) console.log(`- ${f.blog_id}  ${f.nickname || ''}`);
      break;
    }
    case 'remove-friend': {
      if (!args[0]) return console.error('사용법: remove-friend <blogId>');
      removeFriend(args[0]);
      console.log(`삭제: ${args[0]}`);
      break;
    }
    case 'discover': {
      console.log('발견 중…');
      console.log(await discoverFriendfeed());
      break;
    }
    case 'draft': {
      console.log('초안 생성 중…');
      console.log(await runDraftWorker());
      break;
    }
    case 'run': {
      console.log('발견 + 초안 한 번 실행…');
      console.log(await runPass());
      break;
    }
    case 'queue': {
      const status = args[0];
      printQueue(status ? byStatus(status) : recent(100));
      break;
    }
    case 'serve': {
      startScheduler();
      console.log('스케줄러 상주 중. Ctrl+C로 종료.');
      // 프로세스 유지
      setInterval(() => {}, 1 << 30);
      break;
    }
    default:
      console.log(`알 수 없는 명령: ${cmd || '(없음)'}
사용 가능: add-friend, list-friends, remove-friend, discover, draft, run, queue, serve`);
  }
}

main().catch((e) => { console.error('오류:', e.message); process.exit(1); });
