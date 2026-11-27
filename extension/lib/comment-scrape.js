// chrome.scripting으로 cbox 댓글 페이지를 직접 스크랩.
// API 호출 없이 사용자의 로그인된 세션에서 렌더된 DOM을 읽는다.
//
// 동작:
//   1) cbox UI가 아직 안 떠있으면 플로팅 "댓글" 버튼 클릭 + 페이지 스크롤
//   2) .u_cbox_paginate 안의 .u_cbox_page 중 최대 data-param 값 = 마지막 페이지 N
//   3) 1 → N 순회. 각 페이지마다 li.u_cbox_comment를 파싱
//   4) 미답글 판정: replyLevel:1 + parentCommentNo===commentNo + 답글 없음
//      (답글 유무 = 로드된 답글 li OR 답글 카운트 배지 > 0 — cbox가 답글을 접어둘 때 대비)
//
// 반환: { ok, comments: [{commentNo, parentCommentNo, userName, contents, regTime, hasReplies, ...}], pages }
export function scrapeCommentsPageScript(myBlogId = '') {
  return new Promise(async (resolve) => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const log = { url: location.href.slice(0, 120) };

    // 답글 작성자가 "나"인지 — cbox의 mine 플래그가 답글에 항상 붙지 않아(빈틈),
    // 작성자 프로필 링크의 blogId가 내 blogId와 같은지로 보강한다.
    const myId = String(myBlogId || '').toLowerCase();
    function blogIdFromHref(href) {
      if (!href) return '';
      try {
        const u = new URL(href, 'https://blog.naver.com');
        const qid = u.searchParams.get('blogId');
        if (qid) return qid.toLowerCase();
        const seg = u.pathname.split('/').filter(Boolean);
        if (seg[0] && !seg[0].includes('.')) return seg[0].toLowerCase();
      } catch (_) {}
      return (href.match(/[?&]blogId=([^&#]+)/)?.[1] || '').toLowerCase();
    }
    function liAuthorIsMine(li) {
      if (!myId) return false;
      const href = li.querySelector('a.u_cbox_name')?.getAttribute('href') || '';
      return blogIdFromHref(href) === myId;
    }

    // 0) cbox 영역 보장 — 없으면 페이지 스크롤 + 플로팅 댓글 버튼 클릭
    function cboxReady() {
      return !!document.querySelector('li.u_cbox_comment');
    }
    // 댓글이 0개인 글: cbox 래퍼는 떠도 li.u_cbox_comment가 영영 안 생긴다. 로딩과 구별해
    // 즉시 빈 결과로 끝낸다 — 안 그러면 댓글 없는 글마다 최대 4.8초를 헛기다린다.
    function cboxLoadedEmpty() {
      const wrap = document.querySelector('.u_cbox, #cbox_module, .u_cbox_wrap, .area_comment');
      if (!wrap) return false;
      const cntEl = document.querySelector('.u_cbox_count, .u_cbox_comment_total, .u_cbox_info_main .u_cbox_count');
      if (!cntEl) return false;
      return parseInt((cntEl.textContent || '').replace(/[^\d]/g, ''), 10) === 0;
    }
    if (!cboxReady()) {
      // 35% 지점으로 점프 — 스크래퍼는 사람 흉내 불필요, 최대한 빠르게
      window.scrollTo({ top: Math.max(400, document.documentElement.scrollHeight * 0.35), behavior: 'instant' });
      await sleep(60);
      const fbtn = document.querySelector(
        '.area_comment a.btn_comment, a.btn_comment._floating_bottom_btn_comment, ' +
        'a.btn_comment[class*="floating"], [id^="btn_comment"]'
      );
      if (fbtn) { fbtn.click(); }
      for (let i = 0; i < 60; i++) {
        if (cboxReady()) break;
        if (cboxLoadedEmpty()) { resolve({ ...log, ok: true, comments: [], pages: 0 }); return; }
        await sleep(80);
      }
    }
    if (!cboxReady()) {
      if (cboxLoadedEmpty()) { resolve({ ...log, ok: true, comments: [], pages: 0 }); return; }
      resolve({ ...log, ok: false, reason: 'cbox-not-loaded' }); return;
    }

    // 1) 마지막 페이지 번호
    function getLastPage() {
      const pages = document.querySelectorAll('.u_cbox_paginate .u_cbox_page');
      let max = 1;
      for (const p of pages) {
        const n = Number(p.getAttribute('data-param'));
        if (n && n > max) max = n;
      }
      return max;
    }

    // 2) data-info 문자열 파서 — "key:'val',key2:val2" → {key, key2}
    function parseInfo(s) {
      const obj = {};
      const re = /(\w+)\s*:\s*('([^']*)'|"([^"]*)"|([^,}\s]+))/g;
      let m;
      while ((m = re.exec(s))) {
        obj[m[1]] = m[3] ?? m[4] ?? m[5];
      }
      return obj;
    }

    // 3) 현재 페이지의 모든 최상위 댓글 수집
    function collectCurrentPage() {
      const out = [];
      const lis = document.querySelectorAll('li.u_cbox_comment');
      for (const li of lis) {
        const info = parseInfo(li.getAttribute('data-info') || '');
        if (info.replyLevel !== '1') continue;          // 최상위 댓글만
        if (info.deleted === 'true') continue;
        if (info.commentNo !== info.parentCommentNo) continue;

        const replyUl = li.querySelector('.u_cbox_reply_area ul.u_cbox_list');
        const loadedReply = !!(replyUl && replyUl.querySelector('li'));
        // cbox는 답글 스레드를 접어두는(lazy)·다음 페이지로 미루는 경우가 많아 답글 li가 DOM에
        // 없을 수 있다. 그러면 이미 답글 단 댓글을 "미답글"로 오인 → 또 답글을 단다.
        // ⭐ 가장 신뢰도 높은 신호: cbox는 data-info에 답글 총수(replyAllCount)를 담아둔다.
        //    스레드를 펼치지 않아도 읽혀서 접힘/지연/페이지네이션과 무관하게 정확하다.
        const infoReplyCount = parseInt(
          info.replyAllCount ?? info.replyCount ?? info.replyCnt ?? info.reply_count ?? '0', 10,
        ) || 0;
        const badge = li.querySelector('.u_cbox_reply_cnt, .u_cbox_reply_em, .u_cbox_reply_total');
        const badgeCount = badge ? (parseInt((badge.textContent || '').replace(/[^\d]/g, ''), 10) || 0) : 0;
        // 로드된 답글 중 "내 답글(mine:true)"이 하나라도 있으면 확실한 답글 완료 신호.
        let hasMyReply = false;
        if (replyUl) {
          for (const r of replyUl.querySelectorAll('li')) {
            const ri = parseInfo(r.getAttribute('data-info') || '');
            if (ri.replyLevel === '1' || ri.deleted === 'true') continue;
            if (ri.mine === 'true' || liAuthorIsMine(r)) { hasMyReply = true; break; }
          }
        }
        const hasReplies = loadedReply || badgeCount > 0 || infoReplyCount > 0;

        const nick = li.querySelector('.u_cbox_nick')?.textContent?.trim() || '익명';
        const contents = li.querySelector('.u_cbox_contents')?.textContent?.trim() || '';
        // 시각: data-value(ISO)가 1순위, 없으면 화면 텍스트("2026.07.01. 22:00")로 폴백.
        const dateEl = li.querySelector('.u_cbox_date, .u_cbox_date_time, [class*="cbox_date"]');
        const regTime = dateEl?.getAttribute('data-value') || dateEl?.textContent?.trim() || '';
        // 작성자 블로그 URL — 이웃 답방에서 재활용
        const userHref = li.querySelector('a.u_cbox_name')?.getAttribute('href') || '';
        const userBlogUrl = userHref && userHref !== '#' ? userHref : '';

        out.push({
          commentNo: info.commentNo,
          parentCommentNo: info.parentCommentNo,
          userName: nick,
          userBlogUrl,
          contents,
          regTime,
          hasReplies,
          isMine: info.mine === 'true',
          hasMyReply,
          deleted: false,
          secret: info.secret === 'true',
        });
      }
      return out;
    }

    // 4) 특정 페이지로 이동 — data-param=N의 a.u_cbox_page 클릭 후 리스트 갱신 대기
    async function goToPage(n) {
      const cur = document.querySelector('.u_cbox_paginate strong.u_cbox_page');
      if (cur && cur.getAttribute('data-param') === String(n)) return true;
      const link = document.querySelector(`.u_cbox_paginate a.u_cbox_page[data-param="${n}"]`);
      if (!link) return false;
      const firstBefore = document.querySelector('li.u_cbox_comment')?.getAttribute('data-info') || '';
      link.click();
      for (let i = 0; i < 50; i++) {
        await sleep(60);
        const firstAfter = document.querySelector('li.u_cbox_comment')?.getAttribute('data-info') || '';
        const cur2 = document.querySelector('.u_cbox_paginate strong.u_cbox_page');
        if (cur2 && cur2.getAttribute('data-param') === String(n) && firstAfter && firstAfter !== firstBefore) {
          return true;
        }
      }
      return true;
    }

    const last = getLastPage();
    const all = [];
    const seen = new Set();
    await goToPage(1);
    await sleep(100);

    for (let p = 1; p <= last; p++) {
      if (p > 1) await goToPage(p);
      await sleep(100);
      const cur = collectCurrentPage();
      for (const c of cur) {
        if (seen.has(c.commentNo)) continue;
        seen.add(c.commentNo);
        all.push(c);
      }
    }

    resolve({ ...log, ok: true, comments: all, pages: last });
  });
}
