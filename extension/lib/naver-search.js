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
  return { title, body, links, blogId: p.blogId, logNo: p.logNo };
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
export function extractRankedList(html) {
  const re = /blog\.naver\.com(?:%2F|\/)([a-zA-Z0-9_-]{2,})(?:%2F|\/)(\d{6,})|blogId=([a-zA-Z0-9_-]{2,})[^"'&]*?(?:&|&amp;)logNo=(\d{6,})/g;
  const seen = new Set();
  const list = [];
  let m;
  while ((m = re.exec(html))) {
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
