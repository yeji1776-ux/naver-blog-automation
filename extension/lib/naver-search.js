// 네이버 검색·글 가져오기 공유 유틸.
// 초안 분석(draftcheck)과 순위·진단(analyze) 두 탭이 함께 쓴다.
// - fetchFromUrl: 글 주소 → {제목, 본문, 링크}
// - checkExposure: 통합/블로그 탭 검색으로 그 글이 노출되는지(참고용)
// - blogSearch*Url / exact: 검색 URL 빌더
import { extractBodyFromHtml } from './naver-scrape.js';

const PV = (b, l) => `https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(b)}&logNo=${encodeURIComponent(l)}`;
const ASSET_HOSTS = ['pstatic.net', 'naver.net', 'gstatic.com', 'googleapis.com', 'google-analytics', 'doubleclick'];

export function parseNaverPost(url) {
  url = (url || '').trim();
  const b = url.match(/[?&]blogId=([^&]+)/i);
  const l = url.match(/[?&]logNo=(\d+)/i);
  if (b && l) return { blogId: decodeURIComponent(b[1]), logNo: l[1] };
  const m = url.match(/(?:m\.)?blog\.naver\.com\/([^/?#]+)\/(\d+)/i);
  if (m) return { blogId: decodeURIComponent(m[1]), logNo: m[2] };
  return null;
}

function decodeEntities(s) { if (!s) return ''; const t = document.createElement('textarea'); t.innerHTML = s; return t.value; }

export async function fetchFromUrl(url) {
  const p = parseNaverPost(url);
  if (!p) throw new Error('네이버 블로그 글 주소를 인식하지 못했어요. blog.naver.com/아이디/글번호 형식으로 넣어주세요.');
  const res = await fetch(PV(p.blogId, p.logNo), { credentials: 'omit' });
  if (!res.ok) throw new Error(`글을 불러오지 못했어요 (HTTP ${res.status})`);
  const html = await res.text();
  const body = extractBodyFromHtml(html);
  // 제목: og:title → se-title 영역 → <title> → 본문 첫 줄 순으로 폴백
  let title = html.match(/<meta\s+property="og:title"\s+content="([^"]*)"/i)?.[1] || '';
  if (!title) title = (html.match(/class="se-title-text"[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/i)?.[1] || '').replace(/<[^>]+>/g, '').trim();
  if (!title) title = (html.match(/<title>([^<]*)<\/title>/i)?.[1] || '').replace(/\s*:\s*네이버 블로그\s*$/, '').trim();
  title = decodeEntities(title);
  if (!title) title = (body || '').split('\n').map((s) => s.trim()).find(Boolean) || '';
  // 본문 영역(se-main-container)에서만 링크 추출 시도 (정적 자산 호스트는 제외)
  const scopeM = html.match(/se-main-container[\s\S]*$/i);
  const scope = scopeM ? scopeM[0].slice(0, 60000) : html;
  const hrefs = [...scope.matchAll(/href="(https?:\/\/[^"]+)"/gi)].map((m) => m[1]);
  const links = [...new Set(hrefs)].filter((u) => !ASSET_HOSTS.some((h) => u.includes(h)));
  // 이미지는 링크와 달리 60k 컷 뒤(글 후반부)에도 메뉴판이 있을 수 있어 본문 전체를 훑는다.
  const imageUrls = extractPostImageUrls(scopeM ? scopeM[0] : html);
  return { title, body, links, imageUrls, blogId: p.blogId, logNo: p.logNo };
}

// 본문에 올린 사진의 원본 URL들. 맛집 글은 메뉴판·가격표가 사진으로만 있는 경우가
// 대부분이라(본문 텍스트에 가격이 아예 없다), 사실 추출 때 OCR로 읽으려면 이게 필요하다.
// - data-lazy-src(실제 원본) > src 순으로 잡는다. 네이버는 lazy 로딩이라 src가 placeholder일 수 있다.
// - ?type=w773 같은 리사이즈 쿼리는 더 큰 폭으로 바꿔 글자가 뭉개지지 않게 한다.
// - 이모티콘·스티커·프로필 등 본문 사진이 아닌 것은 제외.
export function extractPostImageUrls(scope, { max = 30 } = {}) {
  const out = [];
  const seen = new Set();
  for (const m of String(scope || '').matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    const src = (tag.match(/data-lazy-src="([^"]+)"/i) || tag.match(/\bsrc="([^"]+)"/i) || [])[1];
    if (!src) continue;
    if (!/postfiles\.pstatic\.net|blogfiles\.naver\.net|mblogthumb/.test(src)) continue;
    if (/ssl\.pstatic\.net|static\.map|profile|ico_|btn_|blank\.gif/i.test(src)) continue;
    const url = src.replace(/\?type=w\d+/i, '?type=w966');
    const key = url.split('?')[0];
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(url);
    if (out.length >= max) break;
  }
  return out;
}

// ────────────────────────────────────────────────────────────
// 답방 전 "이 글이 맞나" 확인 — 제목 대조.
//
// 대상 글이 삭제되면 네이버는 그 URL의 og:title을 글 제목이 아니라
// **블로그 이름 + " : 네이버 블로그"** 로 준다. 그리고 페이지는
// alert 후 /PostList.naver(=최신글 본문 + 댓글창)로 갈아타므로,
// 그대로 등록하면 엉뚱한 글에 댓글이 달린다.
// 제목은 URL보다 직접적인 신호라 여기서 한 번 더 막는다.
//
// ★확장 쪽(fetch)에서만 판정한다. 페이지 스크립트 안에서 하면 allFrames 주입 탓에
//  프레임마다 결과가 달라져 정상 글을 막는 사고가 난다(2026-09-13 경험).
// ────────────────────────────────────────────────────────────

// 제목 비교용 정규화 — 엔티티·공백·이모지·장식기호 차이로 오탐이 나지 않게.
// (RSS 제목과 og:title은 같은 글이어도 엔티티·공백이 다르게 오는 경우가 있다.)
export function normalizeTitle(t) {
  // 글자와 숫자만 남긴다. 공백·기호·괄호·이모지·variation selector(U+FE0F)·ZWJ 등
  // 같은 글인데도 RSS와 og:title 사이에서 달라지는 요소를 통째로 걷어내는 게
  // 범위를 하나씩 열거하는 것보다 안전하다. (이모지 뒤 U+FE0F가 남아 정상 글을
  // "제목 불일치"로 막던 문제가 있었다.)
  return decodeEntities(String(t || ''))
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .toLowerCase();
}

// og:title이 "블로그이름 : 네이버 블로그" 형태면 글 페이지가 아니다(삭제·비공개 등).
export function isBlogHomeTitle(t) {
  return /\s:\s*네이버\s*블로그\s*$/.test(decodeEntities(String(t || '')).trim());
}

// 반환: { ok: true, title } | { ok: false, reason, title, expect }
//   reason: 'post-deleted'(글 페이지가 아님) | 'title-mismatch' | 'fetch-failed'(→ ok:true로 통과)
export async function verifyPostTitle({ blogId, logNo, expectTitle } = {}) {
  if (!blogId || !logNo) return { ok: true, reason: 'no-target' };
  let html = '';
  try {
    const res = await fetch(PV(blogId, logNo), { credentials: 'omit' });
    if (!res.ok) return { ok: true, reason: 'fetch-failed' };   // 네트워크 문제로 답방을 막지 않는다
    html = await res.text();
  } catch (_) {
    return { ok: true, reason: 'fetch-failed' };
  }
  const raw = html.match(/<meta\s+property="og:title"\s+content="([^"]*)"/i)?.[1] || '';
  const title = decodeEntities(raw).trim();
  if (!title) return { ok: true, reason: 'no-title' };          // 못 읽으면 통과(오탐 방지)

  // 삭제·비공개: 글 제목 자리에 블로그 이름이 온다 → 확실한 차단 신호.
  if (isBlogHomeTitle(title)) return { ok: false, reason: 'post-deleted', title };

  // 기대 제목이 없으면 여기까지로 충분(글 페이지임은 확인됨).
  const want = normalizeTitle(expectTitle);
  if (!want) return { ok: true, title };

  const got = normalizeTitle(title);
  if (got === want) return { ok: true, title };
  // 제목을 일부 손본 경우까지 막으면 오탐이 크다 → 포함 관계면 같은 글로 본다.
  if (got.includes(want) || want.includes(got)) return { ok: true, title, reason: 'title-partial' };
  return { ok: false, reason: 'title-mismatch', title, expect: expectTitle };
}

// 정확일치 검색: 제목을 그대로 ""로 감싸 검색하면 누락 글은 안 뜬다(가장 정확).
export const exact = (t) => `"${String(t || '').trim()}"`;
// 사용자가 직접 보는 검색과 동일하게 "블로그 탭"으로 본다.
// - 열기용(데스크탑 블로그 탭): 사용자가 눈으로 확인하는 화면. 정적 HTML이라 fetch로도 읽힘.
export function blogSearchOpenUrl(q) {
  return `https://search.naver.com/search.naver?ssc=tab.blog.all&query=${encodeURIComponent(q)}`;
}
// - 판독용(모바일 블로그 탭): 데스크탑이 막힐 때 폴백.
export function blogSearchFetchUrl(q) {
  return `https://m.search.naver.com/search.naver?where=m_blog&query=${encodeURIComponent(q)}`;
}

// 검색결과 HTML에서 블로그 글 퍼머링크를 "등장 순서대로" 뽑아 랭킹 목록으로 본다.
// blog.naver.com/아이디/글번호 (슬래시 또는 %2F 인코딩) 형태를 훑고, 중복은 첫 등장만 남긴다.
//
// ⚠️ 헤더·GNB("내 블로그")·연관검색어·스마트블록/추천 카드에도 blog.naver 링크가 섞여 있어,
//    HTML 전체를 순서대로 훑으면 결과 리스트 '밖'의 링크가 1위로 잡혀 실제 순위가 +1 밀린다
//    (눈으로는 1위인데 도구는 2위로 표시되던 원인). 그래서 실제 결과 컨테이너부터만 훑는다:
//    데스크탑/모바일 공통으로 결과 리스트는 `api_subject_bx`(없으면 `main_pack`) 안에 있다.
export function extractRankedList(html) {
  const anchor = html.indexOf('api_subject_bx');
  const start = anchor >= 0 ? anchor : html.indexOf('main_pack');
  const scoped = start > 0 ? html.slice(start) : html;
  const re = /blog\.naver\.com(?:%2F|\/)([a-zA-Z0-9_-]{2,})(?:%2F|\/)(\d{6,})|blogId=([a-zA-Z0-9_-]{2,})[^"'&]*?(?:&|&amp;)logNo=(\d{6,})/g;
  const seen = new Set();
  const list = [];
  let m;
  while ((m = re.exec(scoped))) {
    const blogId = m[1] || m[3];
    const logNo = m[2] || m[4];
    if (!blogId || !logNo) continue;
    const key = `${blogId}/${logNo}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ blogId, logNo });
  }
  return list;
}

// 노출 여부 — 이 글이 블로그 탭 검색에 잡히는지(참고용).
// 데스크탑 블로그 탭 우선(사용자가 보는 화면·정적 렌더), 실패 시 모바일 폴백.
// 제목 정확일치 → (없으면) 본문 고유 문장 순으로 조회, 결과 HTML에 이 글 logNo가 있으면 노출.
export async function checkExposure({ blogId, logNo, title, body }) {
  const queries = [];
  if (title) queries.push(exact(title));
  const sent = (body || '').split(/[.!?\n]/).map((s) => s.trim()).filter((s) => s.length >= 14 && s.length <= 45)[0];
  if (sent && sent !== title) queries.push(exact(sent));
  if (!queries.length) return 'error';
  const ln = String(logNo);
  const bid = String(blogId);
  let anyOk = false;
  for (const q of queries) {
    for (const url of [blogSearchOpenUrl(q), blogSearchFetchUrl(q)]) {
      try {
        const res = await fetch(url, { credentials: 'omit' });
        if (!res.ok) continue;
        anyOk = true;
        const html = await res.text();
        const linkHit = html.includes(`/${bid}/${ln}`) || html.includes(`%2F${bid}%2F${ln}`) || html.includes(`logNo=${ln}`);
        const coHit = html.includes(bid) && html.includes(ln);
        if (linkHit || coHit) return 'exposed';
      } catch (_) { /* 다음 URL/질의 */ }
    }
  }
  return anyOk ? 'notfound' : 'error';
}

// 네이버 검색 자동완성 — "사람들이 실제로 치는 검색어"의 가장 싼 근거.
// 로그인 불필요. 결과는 [{ q }] (앞 10개 안팎). 실패 시 빈 배열.
export async function fetchAutocomplete(q, { timeoutMs = 6000 } = {}) {
  const query = String(q || '').trim();
  if (!query) return [];
  const url = 'https://ac.search.naver.com/nx/ac?' + new URLSearchParams({
    q: query, con: '1', frm: 'nv', ans: '2', r_format: 'json', r_enc: 'UTF-8', r_unicode: '0', t_koreng: '1', run: '2', rev: '4', q_enc: 'UTF-8', st: '100',
  }).toString();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { credentials: 'omit', signal: ctrl.signal });
    if (!res.ok) return [];
    const json = await res.json();
    const items = Array.isArray(json?.items) ? json.items.flat() : [];
    const out = [];
    const seen = new Set();
    for (const it of items) {
      const s = Array.isArray(it) ? String(it[0] || '').trim() : '';
      if (s && !seen.has(s)) { seen.add(s); out.push(s); }
    }
    return out;
  } catch (_) {
    return [];
  } finally {
    clearTimeout(t);
  }
}
