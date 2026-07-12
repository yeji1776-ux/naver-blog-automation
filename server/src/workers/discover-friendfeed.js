// friendfeed 발견 워커 — 친구 목록의 최근 글을 RSS로 훑어 큐에 신규 등록.
// (완전 서버측: 공개 RSS만 사용, cbox/쿠키 불필요)
import { listFriends } from '../db/repos/friends.js';
import { upsertNew } from '../db/repos/queue.js';
import { fetchRecentPosts } from '../lib/naver-scrape.js';
import { config } from '../config.js';

function cleanCdata(s) {
  return String(s || '').replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
}

// 지연(친구 RSS 연속 호출 완화).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function discoverFriendfeed({ recentN = config.friendfeedRecentN } = {}) {
  const friends = listFriends();
  let inserted = 0, scanned = 0, friendsWithError = 0;
  for (const f of friends) {
    try {
      const posts = await fetchRecentPosts(f.blog_id, recentN);
      for (const p of posts) {
        if (!p.logNo) continue;
        scanned++;
        const link = cleanCdata(p.link);
        const res = upsertNew({
          id: `friend:${f.blog_id}:${p.logNo}`,
          feature: 'friendfeed',
          blogId: f.blog_id,
          logNo: p.logNo,
          targetUrl: link,
          userName: f.nickname || f.blog_id,
          title: cleanCdata(p.title),
          brief: cleanCdata(p.description),
          source: { link, from: 'rss' },
        });
        if (res.inserted) inserted++;
      }
    } catch (e) {
      friendsWithError++;
      console.warn(`[discover] ${f.blog_id} 실패: ${e.message}`);
    }
    await sleep(300);
  }
  return { friends: friends.length, scanned, inserted, friendsWithError };
}
