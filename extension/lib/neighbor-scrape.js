// 이웃 새글 페이지(section.blog.naver.com/BlogHome.naver) 스크래퍼.
// chrome.scripting.executeScript 로 page-context에 주입되므로 함수 내부에서 self-contained.

// ──────────────────────────────────────────────────────────────
// 1) 현재 페이지의 이웃새글 카드들을 추출
// ──────────────────────────────────────────────────────────────
export function scrapeNeighborFeedPageScript() {
  return new Promise(async (resolve) => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    // 이웃 새글 영역이 렌더될 때까지 폴링 (Angular 비동기 로딩)
    let container = null;
    for (let i = 0; i < 50; i++) {
      container = document.querySelector('section.wrap_thumbnail_post_list[data-post-type="buddy"] .list_post_article');
      if (container && container.querySelectorAll('.item').length > 0) break;
      await sleep(120);
    }
    if (!container) {
      resolve({ ok: false, reason: 'feed-not-found', posts: [] });
      return;
    }

    const cards = container.querySelectorAll('.item');
    const posts = [];

    for (const card of cards) {
      try {
        const authorA = card.querySelector('a.author');
        const blogId = (() => {
          const href = authorA?.getAttribute('href') || '';
          // https://blog.naver.com/<blogId>
          const m = href.match(/blog\.naver\.com\/([^/?#]+)/);
          return m ? m[1] : '';
        })();
        const userName = (card.querySelector('em.name_author')?.textContent || '').trim();
        const timeText = (card.querySelector('span.time')?.textContent || '').trim();

        const descA = card.querySelector('a.desc_inner');
        const postHref = descA?.getAttribute('href') || '';
        const logNo = (() => {
          // https://blog.naver.com/<blogId>/<logNo>
          const m = postHref.match(/blog\.naver\.com\/[^/]+\/(\d+)/);
          return m ? m[1] : '';
        })();
        const title = (card.querySelector('strong.title_post span')?.textContent
                    || card.querySelector('strong.title_post')?.textContent
                    || '').trim();
        const brief = (card.querySelector('a.text')?.textContent || '').trim();

        // 댓글 사용 가능 여부 — copen=1 링크 존재로 판단
        const commentLink = card.querySelector('a[href*="copen=1"]');
        const commentEnable = !!commentLink;
        const commentCount = parseInt((card.querySelector('.comments .reply em')?.textContent || '0').trim(), 10) || 0;

        if (!blogId || !logNo) continue; // 헤더/광고 등 비정형 카드 제외
        posts.push({
          blogId, userName, logNo, title, brief,
          link: postHref,
          time: timeText,
          commentEnable,
          commentCount,
        });
      } catch (e) {
        // 한 카드 파싱 실패는 무시하고 다음으로
      }
    }

    // 현재 페이지 번호 — strong (활성화된 페이지)
    const curPageText = (document.querySelector('.pagination strong')?.textContent || '').trim();
    const currentPage = parseInt(curPageText, 10) || 1;

    resolve({ ok: true, posts, currentPage, totalOnPage: posts.length });
  });
}

// ──────────────────────────────────────────────────────────────
// 2) 페이지네이션 — 다음 페이지로 이동 후 DOM 갱신 대기
//    targetPage 번호로 이동.
// ──────────────────────────────────────────────────────────────
export function gotoNeighborFeedPageScript(targetPage) {
  return new Promise(async (resolve) => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    function getCurrentPage() {
      const t = (document.querySelector('.pagination strong')?.textContent || '').trim();
      return parseInt(t, 10) || 0;
    }
    function getFirstLogNo() {
      const a = document.querySelector('section.wrap_thumbnail_post_list[data-post-type="buddy"] .item a.desc_inner');
      const m = a?.getAttribute('href')?.match(/\/(\d+)$/);
      return m ? m[1] : '';
    }

    const startPage = getCurrentPage();
    const startFirstLogNo = getFirstLogNo();
    if (startPage === targetPage) {
      resolve({ ok: true, currentPage: startPage, alreadyOnPage: true });
      return;
    }

    // 직접 페이지 링크가 있으면 클릭, 없으면 "다음" 그룹 버튼으로 이동 후 다시 찾기
    async function clickPageLink(n) {
      // strong은 현재 페이지, a는 다른 페이지
      const link = document.querySelector(`.pagination a[aria-label="${n}페이지"]`);
      if (link) { link.click(); return true; }
      return false;
    }
    async function clickNextGroup() {
      const nextBtn = document.querySelector('.pagination .button_next');
      if (nextBtn) { nextBtn.click(); return true; }
      return false;
    }

    // 페이지 그룹은 10개 단위 — 현재 페이지가 1-10이면 그룹 1, 11-20이면 그룹 2.
    const startGroup = Math.ceil(startPage / 10);
    const targetGroup = Math.ceil(targetPage / 10);
    const groupSteps = targetGroup - startGroup;

    // 그룹을 옮겨야 하면 "다음" 버튼 그만큼 클릭
    for (let g = 0; g < groupSteps; g++) {
      if (!await clickNextGroup()) {
        resolve({ ok: false, reason: 'next-group-not-found', currentPage: getCurrentPage() });
        return;
      }
      // 그룹 전환 후 DOM 갱신 대기 — pagination 페이지 라벨이 새 그룹 첫 페이지로 바뀜
      let groupChanged = false;
      for (let i = 0; i < 60; i++) {
        await sleep(100);
        const labels = [...document.querySelectorAll('.pagination a[aria-label$="페이지"]')];
        const nums = labels.map(a => parseInt(a.getAttribute('aria-label'), 10)).filter(Number.isFinite);
        if (nums.some(n => Math.ceil(n / 10) > startGroup + g)) { groupChanged = true; break; }
      }
      if (!groupChanged) {
        resolve({ ok: false, reason: 'group-change-timeout', currentPage: getCurrentPage() });
        return;
      }
    }

    if (!await clickPageLink(targetPage)) {
      resolve({ ok: false, reason: `page-link-${targetPage}-not-found`, currentPage: getCurrentPage() });
      return;
    }

    // 페이지 변경 감지: 첫 글의 logNo 가 바뀌거나 currentPage 가 target 가 되거나
    for (let i = 0; i < 80; i++) {
      await sleep(100);
      const cp = getCurrentPage();
      const fl = getFirstLogNo();
      if (cp === targetPage && fl && fl !== startFirstLogNo) {
        // DOM 갱신 안정화 짧게
        await sleep(150);
        resolve({ ok: true, currentPage: cp });
        return;
      }
    }
    resolve({ ok: false, reason: 'page-load-timeout', currentPage: getCurrentPage() });
  });
}
