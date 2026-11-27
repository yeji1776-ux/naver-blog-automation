// 네이버 블로그 데이터 수집 유틸.

const RSS_URL = (blogId) => `https://rss.blog.naver.com/${encodeURIComponent(blogId)}.xml`;
const POST_VIEW_URL = (blogId, logNo) =>
  `https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(blogId)}&logNo=${encodeURIComponent(logNo)}`;

export function postViewUrl(blogId, logNo) {
  return POST_VIEW_URL(blogId, logNo);
}

export async function fetchRecentPosts(blogId, n = 5) {
  const res = await fetch(RSS_URL(blogId), { credentials: 'omit' });
  if (!res.ok) throw new Error(`RSS ${res.status}`);
  const xml = await res.text();
  const items = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = itemRe.exec(xml)) && items.length < n) {
    const block = m[1];
    const link = unwrapCdata(pickTag(block, 'link'));
    const title = unwrapCdata(pickTag(block, 'title'));
    const description = unwrapCdata(pickTag(block, 'description'));
    const logNo = link?.match(/logNo=([0-9]+)/)?.[1] ||
                  link?.match(/\/(\d{10,})(?:[?#]|$)/)?.[1];
    items.push({ title, link, logNo, description });
  }
  return items;
}

// 전체 글 목록 — PostTitleListAsync API로 페이지네이션해 가져온다(최근순).
// 응답은 JSON, title은 보통 percent-encoded. 실패 시 빈 배열.
const POST_LIST_ASYNC = (blogId, page, countPerPage = 30) =>
  `https://blog.naver.com/PostTitleListAsync.naver?blogId=${encodeURIComponent(blogId)}&viewdate=&currentPage=${page}&categoryNo=0&parentCategoryNo=&countPerPage=${countPerPage}`;

export async function fetchAllPostList(blogId, { max = 200 } = {}) {
  const out = [];
  const COUNT = 30;
  for (let page = 1; page <= 30 && out.length < max; page++) {
    let res;
    try { res = await fetch(POST_LIST_ASYNC(blogId, page, COUNT), { credentials: 'omit' }); }
    catch (_) { break; }
    if (!res.ok) break;
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); }
    catch (_) { try { data = JSON.parse(text.replace(/\\'/g, "'")); } catch (_) { break; } }
    const list = Array.isArray(data?.postList) ? data.postList : [];
    if (!list.length) break;
    for (const p of list) {
      const logNo = String(p.logNo || '').match(/\d+/)?.[0];
      if (!logNo) continue;
      let title = String(p.title || '');
      try { title = decodeURIComponent(title.replace(/\+/g, ' ')); } catch (_) { /* 원문 유지 */ }
      // categoryNo·addDate·searchYn(검색허용)·commentCount도 함께 넘긴다(카테고리 분포·검색설정 진단용).
      out.push({
        logNo,
        title: title.trim(),
        categoryNo: String(p.categoryNo || ''),
        addDate: String(p.addDate || '').trim(),
        commentCount: parseInt(p.commentCount, 10) || 0,
        searchYn: String(p.searchYn) !== 'false', // false면 검색 노출 자체가 꺼진 글
      });
    }
    const total = parseInt(data?.totalCount, 10) || 0;
    if (total && out.length >= total) break;
    if (list.length < COUNT) break;
  }
  return out.slice(0, max);
}

// 카테고리 목록 — categoryNo → categoryName 매핑.
// m.blog의 category-list JSON API는 Referer 헤더를 요구하는데(브라우저 fetch는 금지헤더라 못 붙임 → 403),
// 데스크탑 PostList.naver HTML은 카테고리 트리를 `categoryNo=NN...>이름<` 링크로 담고 User-Agent만으로 열린다.
const CATEGORY_PAGE_URL = (blogId) =>
  `https://blog.naver.com/PostList.naver?blogId=${encodeURIComponent(blogId)}&categoryNo=0&from=postList`;

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').trim();
}

export async function fetchCategoryList(blogId) {
  const map = {};
  try {
    const res = await fetch(CATEGORY_PAGE_URL(blogId), { credentials: 'omit' });
    if (!res.ok) return map;
    const html = await res.text();
    // 진짜 카테고리 링크만 채택한다.
    // 예전엔 `categoryNo=N...>이름<` 을 통째로 긁어, 상단 "블로그" 메뉴 링크
    // (categoryNo=4를 달고 있음)를 카테고리 4의 이름으로 오인 → 최다 카테고리가
    // 전부 "블로그"로 표시되는 버그가 있었다. 아래 두 패턴만 쓴다:
    //   1) 상단 카테고리 메뉴: _param(false|category|N|순서)">이름<
    //   2) 사이드바 카테고리:  parentCategoryNo=N" ...>이름<
    // "블로그/프롤로그" 메뉴는 _param(false|blog|)·(false|prologue|)라 여기에 안 걸린다.
    const patterns = [
      /_param\(false\|category\|(\d+)\|\d+\)">([^<]{1,40})</g,
      /parentCategoryNo=(\d+)"[^>]*>([^<]{1,40})</g,
    ];
    for (const re of patterns) {
      let m;
      while ((m = re.exec(html))) {
        const no = m[1];
        const name = decodeEntities(m[2]);
        if (no === '0' || !name || /^\d+$/.test(name)) continue; // 전체보기·숫자(페이지네이션)만 제외
        if (!map[no]) map[no] = name; // 첫 등장(권위 있는 링크) 이름만 사용
      }
    }
  } catch (_) { /* 실패 시 빈 맵 — 이름 대신 번호로 폴백 */ }
  return map;
}

// 일별 방문자수 — NVisitorgp4Ajax.naver는 최근 5일치를 XML로 준다.
// <visitorcnt id="YYYYMMDD" cnt="283" /> → { 'YYYYMMDD': 283 }. 실패 시 빈 객체.
const VISITOR_URL = (blogId) =>
  `https://blog.naver.com/NVisitorgp4Ajax.naver?blogId=${encodeURIComponent(blogId)}`;

export async function fetchVisitorCounts(blogId) {
  const out = {};
  try {
    const res = await fetch(VISITOR_URL(blogId), { credentials: 'omit' });
    if (!res.ok) return out;
    const xml = await res.text();
    const re = /<visitorcnt\s+id="(\d{8})"\s+cnt="(\d+)"\s*\/>/g;
    let m;
    while ((m = re.exec(xml))) out[m[1]] = parseInt(m[2], 10);
  } catch (_) { /* 실패 시 빈 객체 */ }
  return out;
}

function pickTag(block, tag) {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`);
  return block.match(re)?.[1]?.trim() || '';
}
function unwrapCdata(s) {
  return s?.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim() || '';
}

export async function fetchPostBody(blogId, logNo) {
  const res = await fetch(POST_VIEW_URL(blogId, logNo), { credentials: 'omit' });
  if (!res.ok) throw new Error(`PostView ${res.status}`);
  const html = await res.text();
  return extractBodyFromHtml(html);
}

// 본문 + cbox 메타(objectId, useridno, categoryNo)를 추출.
// PostView.naver(데스크탑)에 inline 데이터가 부족할 수 있어 모바일 페이지를 폴백으로 사용.
const MOBILE_POST_URL = (blogId, logNo) =>
  `https://m.blog.naver.com/PostView.naver?blogId=${encodeURIComponent(blogId)}&logNo=${encodeURIComponent(logNo)}`;

export async function fetchPostInfo(blogId, logNo) {
  // 1) 데스크탑 본문 페이지
  const desktopRes = await fetch(POST_VIEW_URL(blogId, logNo), { credentials: 'omit' });
  if (!desktopRes.ok) throw new Error(`PostView ${desktopRes.status}`);
  const desktopHtml = await desktopRes.text();
  const body = extractBodyFromHtml(desktopHtml);

  // 메타 추출 — 데스크탑 먼저, 부족하면 모바일 페이지로 보강
  let meta = extractCboxMeta(desktopHtml, logNo);
  if (!meta.objectId) {
    try {
      const mobileRes = await fetch(MOBILE_POST_URL(blogId, logNo), { credentials: 'omit' });
      if (mobileRes.ok) {
        const mobileHtml = await mobileRes.text();
        const m2 = extractCboxMeta(mobileHtml, logNo);
        meta = {
          objectId: meta.objectId || m2.objectId,
          useridno: meta.useridno || m2.useridno,
          categoryNo: meta.categoryNo || m2.categoryNo,
        };
        if (!meta.objectId) {
          // 디버그 — HTML 어떤 키워드가 들어있는지 힌트
          console.warn('[extractCboxMeta] mobile html keywords:', {
            logNo,
            hasObjectId: /objectId/.test(mobileHtml),
            hasUseridno: /useridno/.test(mobileHtml),
            hasCategoryNo: /categoryNo/.test(mobileHtml),
            hasUnderscoreLogNo: new RegExp(`_${logNo}`).test(mobileHtml),
            mobileSample: extractContextAroundLogNo(mobileHtml, logNo),
          });
        }
      }
    } catch (e) {
      console.warn('mobile fetch failed', logNo, e);
    }
  }

  return { body, ...meta };
}

// 디버그용 — logNo 주변 ±80자 발췌
function extractContextAroundLogNo(html, logNo) {
  const i = html.indexOf(String(logNo));
  if (i < 0) return null;
  return html.slice(Math.max(0, i - 80), Math.min(html.length, i + 80));
}

function extractCboxMeta(html, logNo) {
  const ln = String(logNo);
  let objectId = null;

  // 1순위: `\d+_\d+_${logNo}` 패턴 직접 매칭 — naver objectId의 보편 구조
  const triple = html.match(new RegExp(`([0-9]{4,}_[0-9]+_${ln})`));
  if (triple) objectId = triple[1];

  // 2순위: 명시적 objectId 표기 (single quote, double quote, JSON)
  if (!objectId) {
    const m = html.match(/objectId\s*[:=]\s*["']([\d_]+)["']/)
           || html.match(/"objectId"\s*:\s*"([\d_]+)"/);
    if (m && m[1].includes(ln)) objectId = m[1];
  }

  // useridno: 여러 명명규칙 (g_useridno, useridno, blogNo, ownerNo 등)
  let useridno = null;
  const userPats = [
    /g_useridno\s*=\s*["']?(\d+)["']?/,
    /useridno\s*[:=]\s*["']?(\d+)["']?/i,
    /"useridno"\s*:\s*"?(\d+)"?/i,
    /blogNo\s*[:=]\s*["']?(\d+)["']?/,
    /ownerNo\s*[:=]\s*["']?(\d+)["']?/,
  ];
  for (const re of userPats) {
    const m = html.match(re);
    if (m) { useridno = m[1]; break; }
  }

  // categoryNo: 여러 패턴
  let categoryNo = null;
  const catPats = [
    /g_categoryNo\s*=\s*["']?(\d+)["']?/,
    /categoryNo\s*[:=]\s*["']?(\d+)["']?/i,
    /"categoryNo"\s*:\s*"?(\d+)"?/i,
    /[?&]categoryNo=(\d+)/,
  ];
  for (const re of catPats) {
    const m = html.match(re);
    if (m) { categoryNo = m[1]; break; }
  }

  // objectId 폴백 조립
  if (!objectId) {
    if (useridno && categoryNo) objectId = `${useridno}_${categoryNo}_${logNo}`;
    // useridno만 있고 categoryNo가 없으면 categoryNo=0으로 시도 (전체글)
    else if (useridno) objectId = `${useridno}_0_${logNo}`;
  }

  return { objectId, useridno, categoryNo };
}

// 본문 컨테이너 div를 "여는 태그 ~ 짝이 맞는 닫는 태그"까지 깊이 추적해 통째로 추출.
// 이전엔 비탐욕 정규식(`([\s\S]*?)</div></div>`)으로 잘랐는데, 스마트에디터 ONE은
// 본문 전체가 깊게 중첩돼 있어 첫 `</div></div>`가 본문 시작 전(첫 컴포넌트가 이미지면
// 텍스트가 없는 지점)에서 끊겼다. 그러면 body가 빈 문자열로 나와 Gemini가 제목만 보고
// 본문에 없는 내용을 지어내던 버그가 있었다 → 균형 매칭으로 전체 컨테이너를 잡는다.
function extractBalancedDiv(html, selectorRe) {
  const open = selectorRe.exec(html);
  if (!open) return null;
  const tagRe = /<(\/?)div\b[^>]*>/gi;
  tagRe.lastIndex = open.index + open[0].length;
  let depth = 1, m;
  while ((m = tagRe.exec(html))) {
    depth += m[1] === '/' ? -1 : 1;
    if (depth === 0) return html.slice(open.index + open[0].length, m.index);
  }
  return html.slice(open.index + open[0].length);
}

export function extractBodyFromHtml(html) {
  const selectors = [
    /<div[^>]+class="[^"]*se-main-container[^"]*"[^>]*>/i,
    /<div[^>]+id="post-view\d+"[^>]*>/i,
    /<div[^>]+id="postViewArea"[^>]*>/i,
    /<div[^>]+class="[^"]*post_ct[^"]*"[^>]*>/i,
  ];
  for (const re of selectors) {
    const raw = extractBalancedDiv(html, re);
    if (raw == null) continue;
    const text = htmlToText(raw).trim();
    // 컨테이너는 찾았지만 텍스트가 거의 없으면(이미지뿐 등) 다음 후보로.
    if (text.length >= 20) return text;
  }
  return htmlToText(html).slice(0, 4000).trim();
}

// 네이버 블로그 댓글 — cbox(공식 댓글 박스) JSON API.
// 응답: { result: { commentList: [{ commentNo, parentCommentNo, contents, userName, userIdNo, regTime, replyAllCount, deleted, ... }] } }
// 답글은 parentCommentNo !== commentNo. 미답글 최상위 = parent===self && replyAllCount===0 && !deleted.
const CBOX_URL = 'https://apis.naver.com/commentBox/cbox/web_naver_list_jsonp.json';

export async function fetchPostComments({ blogId, logNo, objectId, useridno, categoryNo, pageSize = 100 } = {}) {
  if (!objectId) throw new Error('cbox objectId가 없음 (useridno/categoryNo 추출 실패)');
  const groupId = useridno || blogId;
  // ticket × pool 조합 brute force — naver가 시기에 따라 다른 값을 씀
  const tickets = ['blog', 'naverPost', 'naver_blog'];
  const pools = ['cbox5', 'cbox4', 'cbox6', 'cbox7'];
  let lastErr;
  let lastJson;
  for (const ticket of tickets) {
    for (const pool of pools) {
      try {
        const params = new URLSearchParams({
          ticket,
          pool,
          lang: 'ko',
          country: 'KR',
          objectId,
          groupId: String(groupId),
          page: '1',
          pageSize: String(pageSize),
          indexSize: '10',
          listType: 'OBJECT',
          sort: 'NEW',
          replyPageSize: '50',
          moveToParentComment: 'false',
          includeAllStatus: 'true',
          useAltSort: 'true',
          _callback: 'cb',
          _: String(Date.now()),
        });
        if (categoryNo) params.set('categoryId', categoryNo);
        const url = `${CBOX_URL}?${params}`;
        const res = await fetch(url, {
          credentials: 'include',
          headers: { 'referer': `https://blog.naver.com/${blogId}/${logNo}` },
        });
        if (!res.ok) { lastErr = new Error(`cbox ${res.status} ticket=${ticket} pool=${pool}`); continue; }
        const raw = await res.text();
        let json;
        try { json = parseJsonp(raw); }
        catch (pe) {
          console.warn('[cbox parse fail]', ticket, pool, raw.slice(0, 200));
          lastErr = pe; continue;
        }
        lastJson = json;
        const list = json?.result?.commentList;
        if (Array.isArray(list)) {
          console.log(`[cbox ok] ticket=${ticket} pool=${pool} count=${list.length}`);
          return list.map(normalizeComment).filter(Boolean);
        }
        // 응답은 왔지만 commentList 없음 — 디버그 출력
        console.warn(`[cbox no list] ticket=${ticket} pool=${pool}`, {
          code: json?.code, success: json?.success,
          message: json?.message,
          result_keys: json?.result ? Object.keys(json.result) : null,
          sample: JSON.stringify(json).slice(0, 400),
        });
        lastErr = new Error(`cbox no list ticket=${ticket} pool=${pool} msg=${json?.message?.error?.msg || json?.message?.result?.errorCode || ''}`);
      } catch (e) {
        lastErr = e;
      }
    }
  }
  if (lastJson) console.warn('[cbox last response]', JSON.stringify(lastJson).slice(0, 600));
  throw lastErr || new Error('댓글 API 호출 실패');
}

function parseJsonp(s) {
  // "cb(...);" 또는 "cb && cb(...)" 형태에서 JSON 부분 추출
  const m = s.match(/^[^(]*\(([\s\S]*)\)\s*;?\s*$/);
  if (m) return JSON.parse(m[1]);
  return JSON.parse(s);
}

function normalizeComment(c) {
  if (!c) return null;
  return {
    commentNo: String(c.commentNo),
    parentCommentNo: String(c.parentCommentNo ?? c.commentNo),
    isReply: String(c.parentCommentNo) !== String(c.commentNo),
    contents: stripCboxContents(c.contents || ''),
    userName: c.userName || c.maskedUserName || '익명',
    userIdNo: c.userIdNo || '',
    regTime: c.regTime || c.modTime || '',
    replyAllCount: Number(c.replyAllCount) || 0,
    deleted: !!c.deleted,
    best: !!c.best,
    raw: c,
  };
}

// cbox 응답의 contents는 일부 이모지/태그가 인라인 — 간단 정리.
function stripCboxContents(s) {
  return String(s)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

// 답글이 없는 최상위 댓글만 추리기.
export function pickUnanswered(comments) {
  return comments.filter(c => !c.isReply && !c.deleted && c.replyAllCount === 0);
}

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    // 표·리스트는 셀/항목 경계를 살려야 한다. 안 그러면 메뉴판 표가
    // "치즈돈까스13000왕돈까스14000"처럼 한 줄로 붙어 가격을 못 읽는다.
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<\/tr>/gi, '\n')
    .replace(/<\/(li|h[1-6]|figcaption)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/ {2,}/g, ' ')          // 에디터 들여쓰기로 생긴 연속 공백 축소(표 구분 \t는 보존)
    .replace(/\t{2,}/g, '\t')
    .replace(/^[ \t]+/gm, '')         // 줄 앞 들여쓰기 제거
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}
