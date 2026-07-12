// 내 글 답글 자동 발견 (Phase 3 무인화) — 서비스워커에서 주기 실행.
// 하레가 확장 UI를 안 열어도, 스케줄로 내 최근 글의 댓글을 스크랩→reply_store_v1 갱신
// → onChanged → 동기화 → 서버가 queue_item 투영 → 초안 → 폰 승인.
// reply.js의 스크랩 로직을 헤드리스(SW 주도)로 복제. UI 의존성 없음.

import { getSettings, getReplyStore, setReplyStore } from '../lib/settings.js';
import { fetchRecentPosts, fetchPostInfo, postViewUrl } from '../lib/naver-scrape.js';
import { scrapeCommentsPageScript } from '../lib/comment-scrape.js';
import { isBridgeEnabled } from './bridge-config.js';

function log(...a) { console.log('[discover-reply]', ...a); }

function summarizeBody(body) {
  return String(body || '').replace(/\s+/g, ' ').trim().slice(0, 1200);
}

// reply.js:mergeScrapedComments와 동일 — 초안/제출 상태 보존, 이미 달린 답글 완료처리.
function mergeScrapedComments(existing, scraped) {
  const oldByNo = new Map((existing || []).map((c) => [c.commentNo, c]));
  return scraped.map((c) => {
    const old = oldByNo.get(c.commentNo);
    const myReplyDetected = c.hasMyReply && !old?.submittedAt;
    return {
      commentNo: c.commentNo,
      parentCommentNo: c.parentCommentNo || c.commentNo,
      userName: c.userName,
      userBlogUrl: c.userBlogUrl || old?.userBlogUrl || '',
      contents: c.contents,
      regTime: c.regTime,
      isReply: false,
      deleted: false,
      replyAllCount: c.hasReplies ? 1 : (old?.submittedAt ? 1 : 0),
      isMine: c.isMine,
      draft: old?.draft || '',
      edited: old?.edited || '',
      submittedAt: old?.submittedAt || (myReplyDetected ? Date.now() : null),
      submittedText: old?.submittedText || (myReplyDetected ? '(이미 단 답글 감지)' : null),
      autoDone: old?.autoDone ?? (myReplyDetected ? true : false),
      excludedAt: old?.excludedAt || null,
      spamOverride: old?.spamOverride || false,
      generating: false,
    };
  });
}

// 백그라운드 탭으로 PostView 로드 → cbox 스크래퍼 주입 → 댓글 수집 → 탭 닫기.
async function scrapeCommentsViaTab(myBlogId, logNo) {
  const url = postViewUrl(myBlogId, logNo);
  let tab = null;
  try {
    tab = await new Promise((r) => chrome.tabs.create({ url, active: false }, r));
    await new Promise((resolve) => {
      const fn = (id, info) => {
        if (id === tab.id && info.status === 'complete') { chrome.tabs.onUpdated.removeListener(fn); resolve(); }
      };
      chrome.tabs.onUpdated.addListener(fn);
      setTimeout(() => { chrome.tabs.onUpdated.removeListener(fn); resolve(); }, 15000);
    });
    await new Promise((r) => setTimeout(r, 800));
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: scrapeCommentsPageScript,
      args: [myBlogId],
    });
    const ok = results.find((r) => r.result?.ok);
    return ok?.result?.comments || [];
  } catch (e) {
    log('scrape 실패', logNo, e.message);
    return [];
  } finally {
    if (tab?.id) { try { await chrome.tabs.remove(tab.id); } catch (_) {} }
  }
}

let running = false;

export async function discoverReply() {
  if (!(await isBridgeEnabled())) return;
  if (running) { log('이미 실행 중 — 건너뜀'); return; }
  running = true;
  try {
    const s = await getSettings();
    const myBlogId = s.myBlogId;
    if (!myBlogId) { log('내 블로그 ID 미설정 — 건너뜀'); return; }
    const recentN = Number(s.recentN) || 5;
    const posts = await fetchRecentPosts(myBlogId, recentN);
    const store = await getReplyStore();
    let scrapedComments = 0;
    for (const p of posts) {
      if (!p.logNo) continue;
      const [info, comments] = await Promise.all([
        fetchPostInfo(myBlogId, p.logNo).catch(() => null),
        scrapeCommentsViaTab(myBlogId, p.logNo),
      ]);
      scrapedComments += comments.length;
      const prev = store[p.logNo];
      store[p.logNo] = {
        post: { title: p.title, link: p.link, logNo: p.logNo },
        summary: `${p.title}\n\n${summarizeBody(info?.body || '')}`,
        fetchedAt: Date.now(),
        comments: mergeScrapedComments(prev?.comments, comments),
      };
    }
    await setReplyStore(store); // → onChanged → 동기화 → 서버 투영
    log(`발견 완료: 글 ${posts.length}개, 댓글 ${scrapedComments}개 → 저장/동기화`);
    return { posts: posts.length, comments: scrapedComments };
  } catch (e) {
    log('오류', e.message);
  } finally {
    running = false;
  }
}
