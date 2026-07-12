// 네이버 블로그 데이터 수집 유틸 (서버/Node 이식판).
//
// 확장(lib/naver-scrape.js)에서 이식. 차이점 2가지:
//  1) Node엔 브라우저 쿠키 자동첨부가 없으므로, cbox 호출에 cookie를 명시 파라미터로 받는다.
//     (확장은 credentials:'include'로 브라우저 쿠키를 자동 사용)
//  2) 데이터센터/봇 차단 완화를 위해 모든 요청에 브라우저 유사 User-Agent를 붙인다.
// 그 외 파싱 로직은 원본과 동일하게 유지한다.

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// 공개 엔드포인트(RSS/글목록/PostView)용 fetch 옵션 — 인증 불필요.
const PUB = { headers: { 'user-agent': UA } };

const RSS_URL = (blogId) => `https://rss.blog.naver.com/${encodeURIComponent(blogId)}.xml`;
const POST_VIEW_URL = (blogId, logNo) =>
  `https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(blogId)}&logNo=${encodeURIComponent(logNo)}`;

export function postViewUrl(blogId, logNo) {
  return POST_VIEW_URL(blogId, logNo);
}

export async function fetchRecentPosts(blogId, n = 5) {
  const res = await fetch(RSS_URL(blogId), PUB);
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
const POST_LIST_ASYNC = (blogId, page, countPerPage = 30) =>
  `https://blog.naver.com/PostTitleListAsync.naver?blogId=${encodeURIComponent(blogId)}&viewdate=&currentPage=${page}&categoryNo=0&parentCategoryNo=&countPerPage=${countPerPage}`;

export async function fetchAllPostList(blogId, { max = 200 } = {}) {
  const out = [];
  const COUNT = 30;
  for (let page = 1; page <= 30 && out.length < max; page++) {
    let res;
    try { res = await fetch(POST_LIST_ASYNC(blogId, page, COUNT), PUB); }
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
      out.push({ logNo, title: title.trim() });
    }
    const total = parseInt(data?.totalCount, 10) || 0;
    if (total && out.length >= total) break;
    if (list.length < COUNT) break;
  }
  return out.slice(0, max);
}

function pickTag(block, tag) {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`);
  return block.match(re)?.[1]?.trim() || '';
}
function unwrapCdata(s) {
  return s?.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim() || '';
}

export async function fetchPostBody(blogId, logNo) {
  const res = await fetch(POST_VIEW_URL(blogId, logNo), PUB);
  if (!res.ok) throw new Error(`PostView ${res.status}`);
  const html = await res.text();
  return extractBodyFromHtml(html);
}

// 본문 + cbox 메타(objectId, useridno, categoryNo)를 추출.
const MOBILE_POST_URL = (blogId, logNo) =>
  `https://m.blog.naver.com/PostView.naver?blogId=${encodeURIComponent(blogId)}&logNo=${encodeURIComponent(logNo)}`;

export async function fetchPostInfo(blogId, logNo) {
  const desktopRes = await fetch(POST_VIEW_URL(blogId, logNo), PUB);
  if (!desktopRes.ok) throw new Error(`PostView ${desktopRes.status}`);
  const desktopHtml = await desktopRes.text();
  const body = extractBodyFromHtml(desktopHtml);

  let meta = extractCboxMeta(desktopHtml, logNo);
  if (!meta.objectId) {
    try {
      const mobileRes = await fetch(MOBILE_POST_URL(blogId, logNo), PUB);
      if (mobileRes.ok) {
        const mobileHtml = await mobileRes.text();
        const m2 = extractCboxMeta(mobileHtml, logNo);
        meta = {
          objectId: meta.objectId || m2.objectId,
          useridno: meta.useridno || m2.useridno,
          categoryNo: meta.categoryNo || m2.categoryNo,
        };
        if (!meta.objectId) {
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

function extractContextAroundLogNo(html, logNo) {
  const i = html.indexOf(String(logNo));
  if (i < 0) return null;
  return html.slice(Math.max(0, i - 80), Math.min(html.length, i + 80));
}

function extractCboxMeta(html, logNo) {
  const ln = String(logNo);
  let objectId = null;

  const triple = html.match(new RegExp(`([0-9]{4,}_[0-9]+_${ln})`));
  if (triple) objectId = triple[1];

  if (!objectId) {
    const m = html.match(/objectId\s*[:=]\s*["']([\d_]+)["']/)
           || html.match(/"objectId"\s*:\s*"([\d_]+)"/);
    if (m && m[1].includes(ln)) objectId = m[1];
  }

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

  if (!objectId) {
    if (useridno && categoryNo) objectId = `${useridno}_${categoryNo}_${logNo}`;
    else if (useridno) objectId = `${useridno}_0_${logNo}`;
  }

  return { objectId, useridno, categoryNo };
}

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
    if (text.length >= 20) return text;
  }
  return htmlToText(html).slice(0, 4000).trim();
}

// 네이버 블로그 댓글 — cbox(공식 댓글 박스) JSON API.
// 응답: { result: { commentList: [{ commentNo, parentCommentNo, contents, userName, userIdNo, regTime, replyAllCount, deleted, ... }] } }
const CBOX_URL = 'https://apis.naver.com/commentBox/cbox/web_naver_list_jsonp.json';

// cookie: "NID_AUT=...; NID_SES=..." 형태(선택). 없으면 비로그인으로 시도.
export async function fetchPostComments({ blogId, logNo, objectId, useridno, categoryNo, pageSize = 100, cookie = null } = {}) {
  if (!objectId) throw new Error('cbox objectId가 없음 (useridno/categoryNo 추출 실패)');
  const groupId = useridno || blogId;
  // pool은 블로그 글 페이지가 실제로 쓰는 값 우선. hare_table 페이지 확인 결과 pool=blogid,
  // API=cbox9. ticket=blog. (구형 cbox5~7은 폴백)
  const tickets = ['blog', 'naverPost', 'naver_blog'];
  const pools = ['blogid', 'cbox9', 'cbox5', 'cbox4', 'cbox6', 'cbox7'];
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
        const headers = {
          'referer': `https://blog.naver.com/${blogId}/${logNo}`,
          'user-agent': UA,
        };
        if (cookie) headers.cookie = cookie;
        const res = await fetch(url, { headers });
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
  const m = s.match(/^[^(]*\(([\s\S]*)\)\s*;?\s*$/);
  if (m) return JSON.parse(m[1]);
  return JSON.parse(s);
}

// cbox가 서버(Node)에서 "도달"되는지 1회 raw 요청으로 판별.
// 목적: "댓글 리스트 없음"(티켓 불일치 등 설정 문제)과 "차단됨"(TLS/UA/HTML 챌린지 등
// 브라우저 전용 신호 필요)을 구분한다. 전자는 아키텍처상 서버화 가능, 후자는 불가.
// 반환: { reachable, status, kind, note }
//   kind: 'ok-list' | 'reachable-error' | 'http-error' | 'non-json' | 'network-error'
export async function probeCboxReachability({ blogId, logNo, objectId, useridno, categoryNo, cookie = null } = {}) {
  const params = new URLSearchParams({
    ticket: 'blog', pool: 'blogid', lang: 'ko', country: 'KR',
    objectId, groupId: String(useridno || blogId), page: '1', pageSize: '10',
    listType: 'OBJECT', sort: 'NEW', _callback: 'cb', _: String(Date.now()),
  });
  if (categoryNo) params.set('categoryId', categoryNo);
  const headers = { 'referer': `https://blog.naver.com/${blogId}/${logNo}`, 'user-agent': UA };
  if (cookie) headers.cookie = cookie;
  let res;
  try { res = await fetch(`${CBOX_URL}?${params}`, { headers }); }
  catch (e) { return { reachable: false, status: 0, kind: 'network-error', note: e.message }; }
  const raw = await res.text();
  if (!res.ok) return { reachable: false, status: res.status, kind: 'http-error', note: raw.slice(0, 120) };
  let json;
  try { json = parseJsonp(raw); }
  catch (_) {
    // JSON이 아니면(HTML 챌린지/리다이렉트 페이지 등) 브라우저 전용 신호 필요 = 차단으로 간주.
    return { reachable: false, status: res.status, kind: 'non-json', note: raw.slice(0, 120) };
  }
  // 구조화된 cbox JSON이 왔다 = 서버에서 도달함. 리스트 유무는 티켓/정책 문제.
  if (Array.isArray(json?.result?.commentList)) {
    return { reachable: true, status: res.status, kind: 'ok-list', note: `count=${json.result.commentList.length}` };
  }
  // code 3300 = "서비스 정책에 의해 사용이 제한" — 티켓/풀/경로는 맞지만 네이버가
  // 브라우저 밖(스크립트) cbox 읽기를 정책으로 차단. 쿠키/헤더로 안 풀림(2026-07 확인).
  if (String(json?.code) === '3300' || /정책/.test(json?.message || '')) {
    return { reachable: true, status: res.status, kind: 'policy-blocked', note: json?.message || '3300' };
  }
  return {
    reachable: true, status: res.status, kind: 'reachable-error',
    note: json?.message || json?.error_code || json?.code || JSON.stringify(json).slice(0, 120),
  };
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
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^[ \t]+/gm, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}
