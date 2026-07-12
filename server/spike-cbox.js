// Phase 0a 스파이크 — cbox 댓글 API가 서버(Node)에서 fetch되는지 검증.
//
// 목적(플랜 최대 리스크 #1): 브라우저 없이 NID 쿠키만으로 apis.naver.com cbox가
// 댓글 JSON을 주는가? 쿠키가 아예 필요 없는가(공개 읽기)? 를 확정한다.
// 이 결과로 reply/visitback의 "발견" 단계를 서버로 옮길지, 확장에 남길지 결정된다.
//
// 사용법:
//   node spike-cbox.js "https://blog.naver.com/블로그ID/로그번호"
//   node spike-cbox.js 블로그ID 로그번호
//
// 쿠키(선택) — 아래 중 하나로 환경변수 지정:
//   NAVER_COOKIE="NID_AUT=xxx; NID_SES=yyy" node spike-cbox.js <url>
//   NID_AUT=xxx NID_SES=yyy node spike-cbox.js <url>
//
// 쿠키 얻는 법: 로그인된 네이버 탭 → 개발자도구 → Application → Cookies →
//   https://naver.com 의 NID_AUT, NID_SES 값 복사.

import {
  fetchPostInfo,
  fetchPostComments,
  pickUnanswered,
  probeCboxReachability,
} from './src/lib/naver-scrape.js';

function parseTarget(argv) {
  const args = argv.slice(2).filter((a) => !a.startsWith('-'));
  if (args.length >= 2 && /^\d+$/.test(args[1])) {
    return { blogId: args[0], logNo: args[1] };
  }
  const url = args[0];
  if (!url) return null;
  // PostView.naver?blogId=X&logNo=Y
  const qBlog = url.match(/[?&]blogId=([^&]+)/)?.[1];
  const qLog = url.match(/[?&]logNo=(\d+)/)?.[1];
  if (qBlog && qLog) return { blogId: decodeURIComponent(qBlog), logNo: qLog };
  // blog.naver.com/{blogId}/{logNo}
  const m = url.match(/naver\.com\/([^/?#]+)\/(\d{6,})/);
  if (m) return { blogId: m[1], logNo: m[2] };
  return null;
}

function resolveCookie() {
  if (process.env.NAVER_COOKIE) return process.env.NAVER_COOKIE.trim();
  const parts = [];
  if (process.env.NID_AUT) parts.push(`NID_AUT=${process.env.NID_AUT}`);
  if (process.env.NID_SES) parts.push(`NID_SES=${process.env.NID_SES}`);
  return parts.length ? parts.join('; ') : null;
}

function summarize(label, comments) {
  const unanswered = pickUnanswered(comments);
  console.log(`\n=== ${label} ===`);
  console.log(`  전체 댓글(+답글): ${comments.length}`);
  console.log(`  미답글 최상위: ${unanswered.length}`);
  for (const c of unanswered.slice(0, 5)) {
    const text = c.contents.replace(/\n/g, ' ').slice(0, 40);
    console.log(`   - [${c.userName}] ${text}${c.contents.length > 40 ? '…' : ''}`);
  }
  return unanswered.length;
}

async function tryComments(label, meta, target, cookie) {
  try {
    const comments = await fetchPostComments({
      blogId: target.blogId,
      logNo: target.logNo,
      objectId: meta.objectId,
      useridno: meta.useridno,
      categoryNo: meta.categoryNo,
      cookie,
    });
    return summarize(label, comments);
  } catch (e) {
    console.log(`\n=== ${label} ===`);
    console.log(`  ❌ 실패: ${e.message}`);
    return null;
  }
}

async function main() {
  const target = parseTarget(process.argv);
  if (!target) {
    console.error('사용법: node spike-cbox.js "<블로그 글 URL>"  또는  node spike-cbox.js <블로그ID> <로그번호>');
    process.exit(1);
  }
  const cookie = resolveCookie();
  console.log(`대상: blogId=${target.blogId} logNo=${target.logNo}`);
  console.log(`쿠키: ${cookie ? '있음(' + cookie.slice(0, 24) + '…)' : '없음'}`);

  console.log('\n[1] 글 메타/본문 추출 (공개 fetch)…');
  const meta = await fetchPostInfo(target.blogId, target.logNo);
  console.log(`  objectId=${meta.objectId} useridno=${meta.useridno} categoryNo=${meta.categoryNo}`);
  console.log(`  본문 길이: ${meta.body?.length || 0}자  미리보기: ${(meta.body || '').slice(0, 60).replace(/\n/g, ' ')}…`);
  if (!meta.objectId) {
    console.error('\n❌ objectId 추출 실패 — cbox 호출 불가. HTML 구조 변경 가능성.');
    process.exit(2);
  }

  // 도달성 우선 판별 — "차단됨"과 "티켓 불일치(리스트 없음)"를 구분한다.
  console.log('\n[2] cbox 서버 도달성 판별 (raw 1회)…');
  const probe = await probeCboxReachability({
    blogId: target.blogId, logNo: target.logNo,
    objectId: meta.objectId, useridno: meta.useridno, categoryNo: meta.categoryNo,
    cookie,
  });
  console.log(`  status=${probe.status} kind=${probe.kind} reachable=${probe.reachable}  note=${probe.note}`);

  console.log('\n[3] cbox 댓글 호출 — 쿠키 없이(공개 읽기)');
  const noCookieCount = await tryComments('쿠키 없음', meta, target, null);

  let withCookieCount = null;
  if (cookie) {
    console.log('\n[4] cbox 댓글 호출 — 쿠키 포함(비밀댓글/전체상태 확인)');
    withCookieCount = await tryComments('쿠키 포함', meta, target, cookie);
  } else {
    console.log('\n[4] 쿠키 미제공 — 쿠키 포함 비교는 건너뜀 (NAVER_COOKIE 또는 NID_AUT/NID_SES 설정 시 실행)');
  }

  console.log('\n──────── 결론 ────────');
  const gotList = noCookieCount != null || withCookieCount != null;
  if (gotList) {
    console.log('✅ cbox 댓글 리스트를 서버에서 획득 → reply/visitback 발견을 서버로 이전 가능.');
    if (noCookieCount == null && withCookieCount != null) {
      console.log('   쿠키 없이는 실패, 쿠키 포함 성공 → NID 쿠키 필수(확장 릴레이 필요).');
    } else if (withCookieCount != null && noCookieCount != null && withCookieCount > noCookieCount) {
      console.log('ℹ️ 쿠키 포함 시 미답글이 더 잡힘 → 비밀댓글용 NID 쿠키 릴레이 권장.');
    }
  } else if (probe.kind === 'policy-blocked') {
    console.log('⛔ cbox가 정책(code 3300)으로 서버 읽기를 차단 — 티켓/풀/경로는 맞음(blog/blogid).');
    console.log('   쿠키·헤더·referer 무엇을 해도 안 풀림(브라우저 밖 스크립트 차단).');
    console.log('   → 결론: reply/visitback "댓글 발견"은 서버로 못 옮김. 확장(브라우저 DOM 스크랩)에 남기고');
    console.log('     발견 결과만 동기화로 서버 큐에 push. (friendfeed는 공개 RSS라 서버측 그대로 가능)');
  } else if (probe.reachable) {
    console.log('🟡 서버 도달은 성공, 다만 댓글 리스트 미획득(티켓/objectId 설정 문제 가능). 재검증 필요.');
  } else {
    console.log(`❌ 서버 도달 실패(kind=${probe.kind}) → cbox 서버 fetch 불가. 발견 단계는 확장(브라우저)에 남겨야 함.`);
    console.log('   (동적 토큰/TLS 지문 등 브라우저 전용 신호가 필요할 수 있음)');
  }
}

main().catch((e) => {
  console.error('스파이크 오류:', e);
  process.exit(1);
});
