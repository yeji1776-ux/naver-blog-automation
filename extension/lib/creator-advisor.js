// 네이버 크리에이터 어드바이저 — 유입 검색어·유입 경로.
// 공식 API가 아니라 어드바이저 웹(SPA)이 쓰는 내부 엔드포인트(번들에서 확인)를 그대로 호출한다.
// 확장은 host_permissions(https://*/*) + credentials:'include'로 네이버 로그인 쿠키를 실어 보낸다.
// 어드바이저에 로그인돼 있지 않거나 엔드포인트가 바뀌면 실패 → 호출부는 '붙여넣기' 폴백으로 간다.
//
// 번들에서 확인한 호출 형태(2026-10):
//   /inflow-analysis/query-compare?service=naver_blog&channelId=<blogId>&metric=cv&interval=week&date=YYYY-MM-DD&contentType=text&limit=N
//   /inflow-analysis/referrer-query-rank?service=naver_blog&channelId=<blogId>&metric=cv&interval=week&date=YYYY-MM-DD&ct=text&limit=N
//   /inflow-analysis/popular-contents?service=naver_blog&channelId=<blogId>&keyword=<kw>&metric=cv&contentType=text&interval=week&date=YYYY-MM-DD&limit=N
// 응답 필드명은 화면마다 달라서(keyword/query/name, cv/metricValue/ratio) 아래 normalize가 느슨하게 받는다.

const ORIGIN = 'https://creator-advisor.naver.com';
const BASES = ['/api/v6', '/api/v5', '/api'];

function ymd(d) {
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}

async function callAdvisor(path, params, { timeoutMs = 15000 } = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  let lastErr = null;
  for (const base of BASES) {
    const url = `${ORIGIN}${base}${path}?${qs.toString()}`;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
        signal: ctrl.signal,
      });
      clearTimeout(t);
      if (res.status === 401 || res.status === 403) throw new Error('어드바이저 로그인이 필요해요 (creator-advisor.naver.com에 먼저 로그인)');
      if (res.status === 404) { lastErr = new Error(`404 ${base}${path}`); continue; }
      if (!res.ok) throw new Error(`어드바이저 ${res.status}`);
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('json')) throw new Error('어드바이저 로그인이 필요해요 (JSON 대신 로그인 페이지가 왔어요)');
      return await res.json();
    } catch (err) {
      clearTimeout(t);
      if (err.name === 'AbortError') throw new Error('어드바이저 응답 시간 초과');
      if (/로그인|시간 초과|어드바이저 \d/.test(err.message)) throw err;
      lastErr = err;
    }
  }
  throw lastErr || new Error('어드바이저 API를 찾지 못했어요');
}

// 응답 어디에 있든 "문자열 라벨 + 숫자" 쌍을 가진 객체 배열을 찾아 평탄화.
const LABEL_KEYS = ['keyword', 'query', 'searchQuery', 'name', 'title', 'referrer', 'referrerName'];
const VALUE_KEYS = ['cv', 'metricValue', 'count', 'value', 'pv', 'inflow', 'ratio', 'rate'];
function normalizeRows(json) {
  const rows = [];
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node || depth > 6) return;
    if (Array.isArray(node)) {
      for (const it of node) {
        if (it && typeof it === 'object' && !Array.isArray(it)) {
          const lk = LABEL_KEYS.find(k => typeof it[k] === 'string' && it[k].trim());
          const vk = VALUE_KEYS.find(k => typeof it[k] === 'number');
          if (lk) {
            const label = it[lk].trim();
            const key = `${label}|${it.contentId || ''}`;
            if (!seen.has(key)) {
              seen.add(key);
              rows.push({ label, value: vk ? it[vk] : null, rank: typeof it.rank === 'number' ? it.rank : null, contentId: it.contentId || null, raw: it });
            }
            continue;
          }
        }
        walk(it, depth + 1);
      }
      return;
    }
    if (typeof node === 'object') for (const v of Object.values(node)) walk(v, depth + 1);
  };
  walk(json, 0);
  return rows;
}

// 기간: interval 'week'|'month' 기준 date(끝나는 날). 어드바이저는 집계가 하루 늦어 어제를 기준일로.
function baseDate(daysAgo = 1) {
  const d = new Date(); d.setDate(d.getDate() - daysAgo); return d;
}

// 유입 검색어 상위 N. → [{ keyword, cv, rank }]
export async function fetchInflowKeywords(blogId, { interval = 'month', limit = 100 } = {}) {
  const json = await callAdvisor('/inflow-analysis/query-compare', {
    service: 'naver_blog', channelId: blogId, metric: 'cv', interval, date: ymd(baseDate()), contentType: 'text', limit,
  });
  return normalizeRows(json)
    .filter(r => r.label && !/^(합계|전체|기타)$/.test(r.label))
    .map((r, i) => ({ keyword: r.label, cv: r.value, rank: r.rank ?? i + 1 }))
    .sort((a, b) => (b.cv ?? 0) - (a.cv ?? 0));
}

// 유입 경로(통합검색/블로그탭/뷰 등) 비율. → [{ referrer, ratio }]
export async function fetchInflowReferrers(blogId, { interval = 'month', limit = 20 } = {}) {
  const json = await callAdvisor('/inflow-analysis/referrer-query-rank', {
    service: 'naver_blog', channelId: blogId, metric: 'cv', interval, date: ymd(baseDate()), ct: 'text', limit,
  });
  return normalizeRows(json).map(r => ({ referrer: r.label, value: r.value, raw: r.raw }));
}

// 어떤 검색어로 어떤 글이 들어왔는지. → [{ title, contentId, cv }]
export async function fetchPopularContents(blogId, keyword, { interval = 'month', limit = 5 } = {}) {
  const json = await callAdvisor('/inflow-analysis/popular-contents', {
    service: 'naver_blog', channelId: blogId, keyword, metric: 'cv', contentType: 'text', interval, date: ymd(baseDate()), limit,
  });
  return normalizeRows(json).map(r => ({ title: r.label, contentId: r.contentId, cv: r.value }));
}

// 폴백 — 어드바이저 화면에서 표를 긁어 붙여넣은 텍스트를 파싱.
// 허용 형태(한 줄 하나): "마포 맛집 123", "1 마포 맛집 123", "마포 맛집\t123", "마포 맛집 (123)", "마포 맛집"(숫자 없음)
export function parsePastedInflow(text) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text || '').split(/\n+/)) {
    let line = raw.replace(/[|,]/g, ' ').trim();
    if (!line) continue;
    line = line.replace(/^\d{1,3}[.)]?\s+/, '');            // 앞 순위 번호
    const m = line.match(/^(.*?)[\s(]*(\d[\d.]*)\s*%?\)?\s*$/); // 뒤 숫자
    let keyword = line, cv = null;
    if (m && m[1].trim()) { keyword = m[1].trim(); cv = parseFloat(m[2]); }
    keyword = keyword.replace(/\s+/g, ' ').trim();
    // 표 머리글("검색어 유입수", "순위 키워드" 등)은 건너뛴다.
    if (!keyword || /^(검색어|유입|유입수|유입량|순위|키워드|합계|조회수|비율)(\s+(검색어|유입|유입수|유입량|순위|키워드|합계|조회수|비율))*$/.test(keyword) || seen.has(keyword)) continue;
    seen.add(keyword);
    out.push({ keyword, cv, rank: out.length + 1 });
  }
  return out;
}
