// 내 글 답글 자동 발견 (Phase 3 무인화) — 서비스워커에서 주기 실행.
// 하레가 확장 UI를 안 열어도, 스케줄로 내 최근 글의 댓글을 스크랩→reply_store_v1 갱신
// → onChanged → 동기화 → 서버가 queue_item 투영 → 초안 → 폰 승인.
// reply.js의 스크랩 로직을 헤드리스(SW 주도)로 복제. UI 의존성 없음.

import { getSettings, getReplyStore, setReplyStore } from '../lib/settings.js';
import { fetchRecentPosts, fetchPostInfo, postViewUrl } from '../lib/naver-scrape.js';
import { scrapeCommentsPageScript } from '../lib/comment-scrape.js';
import { isBridgeEnabled } from './bridge-config.js';
import { isDiscoverStopRequested } from './discover-control.js';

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

// ⚠️ cbox 댓글 위젯은 탭이 "화면에 보여야" 로드된다(IntersectionObserver). 배경(active:false)
//    탭에선 영영 안 떠서 스크랩이 빈 결과로 끝난다 — 최근글 댓글이 0개로 저장돼 컷오프('이후 댓글만')가
//    겉돌던 근본원인. 그래서 UI 탭(visitback.js)과 동일하게 작은 "포커스된 팝업 창" 하나를 띄우고,
//    그 안의 탭 하나를 글마다 이동시키며 스크랩한다(메인 창은 안 건드리고, 끝나면 팝업만 닫음).
function openScrapeWindow(firstUrl) {
  return new Promise((resolve) => chrome.windows.create(
    { url: firstUrl, focused: true, type: 'popup', width: 480, height: 680 },
    (w) => resolve(w),
  ));
}

function waitTabComplete(tabId, matchLogNo) {
  return new Promise((resolve) => {
    const fn = (id, info, tab) => {
      if (id !== tabId) return;
      const urlOk = !matchLogNo || (tab?.url || '').includes(`logNo=${matchLogNo}`);
      if (info.status === 'complete' && urlOk) { chrome.tabs.onUpdated.removeListener(fn); resolve(); }
    };
    chrome.tabs.onUpdated.addListener(fn);
    setTimeout(() => { chrome.tabs.onUpdated.removeListener(fn); resolve(); }, 15000);
  });
}

// 팝업 창의 탭을 해당 글로 이동 → cbox 렌더 대기 → 스크래퍼 주입(창 재사용).
// cbox는 보이게 된 뒤에도 렌더에 시간이 걸려 ok가 날 때까지 몇 번 재시도한다.
// 반환: 댓글 배열(성공, 0건이면 []) | null(cbox 끝내 못 뜸/오류 → 기존 댓글 보존 신호)
async function scrapeCommentsInWindowTab(tabId, myBlogId, logNo) {
  const url = postViewUrl(myBlogId, logNo);
  try {
    await new Promise((r) => chrome.tabs.update(tabId, { url }, () => r()));
    await waitTabComplete(tabId, logNo);
    for (let attempt = 0; attempt < 4; attempt++) {
      await new Promise((r) => setTimeout(r, attempt === 0 ? 900 : 700));
      const results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: scrapeCommentsPageScript,
        args: [myBlogId],
      });
      const ok = results.find((r) => r.result?.ok);
      if (ok) return ok.result.comments || [];
    }
    return null; // cbox 미로드 — 기존 댓글 덮어쓰지 않도록 null.
  } catch (e) {
    log('scrape 실패', logNo, e.message);
    return null;
  }
}

let running = false;

export async function discoverReply({ recentN } = {}) {
  if (!(await isBridgeEnabled())) return;
  if (running) { log('이미 실행 중 — 건너뜀'); return; }
  running = true;
  try {
    const s = await getSettings();
    const myBlogId = s.myBlogId;
    if (!myBlogId) { log('내 블로그 ID 미설정 — 건너뜀'); return; }
    const rn = Number(recentN) || Number(s.recentN) || 5;
    const posts = await fetchRecentPosts(myBlogId, rn);
    const store = await getReplyStore();
    let scrapedComments = 0;

    // cbox 로드용 포커스 팝업 창 하나 — 탭을 재사용해 글마다 이동하며 스크랩(끝나면 닫음).
    const firstUrl = `https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(myBlogId)}`;
    const win = await openScrapeWindow(firstUrl);
    const scrapeTabId = win?.tabs?.[0]?.id;
    if (!scrapeTabId) {
      log('스크랩 팝업 창 열기 실패 — 건너뜀');
      if (win?.id != null) { try { await chrome.windows.remove(win.id); } catch (_) {} }
      return;
    }
    try {
      for (const p of posts) {
        if (isDiscoverStopRequested()) { log('멈춤 요청 — 발견 중단(부분 저장)'); break; }
        if (!p.logNo) continue;
        const [info, comments] = await Promise.all([
          fetchPostInfo(myBlogId, p.logNo).catch(() => null),
          scrapeCommentsInWindowTab(scrapeTabId, myBlogId, p.logNo),
        ]);
        const prev = store[p.logNo];
        // 스크랩 실패(null)면 기존 댓글 보존(덮어쓰지 않음).
        const merged = comments === null
          ? (prev?.comments || [])
          : mergeScrapedComments(prev?.comments, comments);
        scrapedComments += (comments?.length || 0);
        store[p.logNo] = {
          post: { title: p.title, link: p.link, logNo: p.logNo },
          summary: `${p.title}\n\n${summarizeBody(info?.body || '')}`,
          fetchedAt: Date.now(),
          comments: merged,
        };
      }
    } finally {
      if (win?.id != null) { try { await chrome.windows.remove(win.id); } catch (_) {} }
    }
    await setReplyStore(store); // → onChanged → 동기화 → 서버 투영
    const stopped = isDiscoverStopRequested();
    log(`발견 ${stopped ? '중단' : '완료'}: 글 ${posts.length}개, 댓글 ${scrapedComments}개 → 저장/동기화`);
    return { posts: posts.length, comments: scrapedComments, stopped };
  } catch (e) {
    log('오류', e.message);
  } finally {
    running = false;
  }
}
