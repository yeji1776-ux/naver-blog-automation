import { getSettings, listStyleSamples, listRankKeywords, addRankKeyword, setRankKeywordPost, removeRankKeyword, clearRankKeywords, pushRankSnapshot, syncRankPostTitles, getExposureSnaps, pushExposureSnap, getVisitorHist, mergeVisitorCounts, listDraftInputs } from '../lib/settings.js';
import { confirmDialog } from '../lib/ui-dialog.js';
import { generate } from '../lib/gemini.js';
import { buildKeywordExtraction, buildCompetitorCompare, buildCompetitiveRewrite, buildAltKeywordsBatch, buildInflowTopicIdeas } from '../lib/prompts.js';
import { fetchRecentPosts, fetchAllPostList, fetchCategoryList, fetchVisitorCounts, fetchPostBody } from '../lib/naver-scrape.js';
import { TOPICS, classifyTopic, detectSponsorText, upcomingSeasons } from '../lib/blog-balance.js';
import { blogSearchOpenUrl, blogSearchFetchUrl, exact, checkExposure, fetchFromUrl, extractRankedList, fetchAutocomplete } from '../lib/naver-search.js';
import { fetchInflowKeywords, fetchInflowReferrers, parsePastedInflow } from '../lib/creator-advisor.js';

const $ = (id) => document.getElementById(id);
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }


// ── 내 블로그 글 노출 일괄 점검 ───────────────────────────────
let bulkAbort = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function setBulkStatus(t, cls = '') { const s = $('bulk-status'); s.textContent = t; s.className = `status ${cls}`; }

async function bulkRun() {
  try {
    $('bulk-run').disabled = true;
    bulkAbort = false;
    $('bulk-stop').classList.remove('hidden');
    const { myBlogId } = await getSettings();
    if (!myBlogId) { setBulkStatus('설정에서 내 블로그 ID부터 등록하세요.', 'err'); return; }

    const scope = $('bulk-scope').value;
    setBulkStatus('글 목록 가져오는 중...');
    let posts = [];
    if (scope === 'all') {
      posts = await fetchAllPostList(myBlogId, { max: 200 });
      if (!posts.length) posts = await fetchRecentPosts(myBlogId, 30); // 폴백
    } else {
      posts = await fetchRecentPosts(myBlogId, parseInt(scope, 10));
    }
    posts = (posts || []).filter((p) => p.logNo);
    if (!posts.length) { setBulkStatus('글을 가져오지 못했어요. 블로그 ID를 확인해주세요.', 'err'); return; }

    $('bulk-summary').classList.remove('hidden');
    $('bulk-list').innerHTML = '';
    let exposed = 0, missing = 0, failed = 0;
    const byLogNo = {}; // 이번 회차 결과 — 스냅샷으로 저장해 다음번과 비교(회귀 감지)
    for (let i = 0; i < posts.length; i++) {
      if (bulkAbort) { setBulkStatus(`중지됨 (${i}/${posts.length} 점검)`, 'warn'); break; }
      const p = posts[i];
      setBulkStatus(`점검 중... ${i + 1}/${posts.length}`);
      let r = 'error';
      try { r = await checkExposure({ blogId: myBlogId, logNo: p.logNo, title: p.title }); } catch (_) {}
      byLogNo[p.logNo] = { status: r, title: p.title || String(p.logNo) };
      if (r === 'exposed') exposed++; else if (r === 'notfound') missing++; else failed++;
      $('bulk-exposed').textContent = exposed;
      $('bulk-missing').textContent = missing;
      $('bulk-failed').textContent = failed;
      const badge = r === 'exposed'
        ? '<span class="tag int">노출</span>'
        : (r === 'notfound' ? '<span class="tag ext">미노출</span>' : '<span class="tag" style="background:#f4f4f5;color:#a1a1aa">실패</span>');
      const url = `https://blog.naver.com/${encodeURIComponent(myBlogId)}/${p.logNo}`;
      const sUrl = blogSearchOpenUrl(exact(p.title));
      $('bulk-list').insertAdjacentHTML('beforeend',
        `<li class="hist-item">${badge}<a class="ttl" href="${esc(url)}" target="_blank" rel="noopener" style="text-decoration:none">${esc(p.title || p.logNo)}</a>` +
        `<a href="${esc(sUrl)}" target="_blank" rel="noopener" class="meta" style="color:#2563eb;text-decoration:none">네이버 검색 ↗</a></li>`);
      await sleep(700); // 네이버 차단 방지
    }
    if (!bulkAbort) {
      // 완주했을 때만 스냅샷 저장(중간 중지본은 회귀 비교를 왜곡).
      const snaps = await pushExposureSnap(byLogNo);
      renderRegression(snaps);
      setBulkStatus(`완료 — 노출 ${exposed} / 미노출 ${missing} / 실패 ${failed}`, missing ? 'warn' : 'ok');
    }
  } catch (err) {
    console.error(err);
    setBulkStatus(`실패: ${err.message}`, 'err');
  } finally {
    $('bulk-run').disabled = false;
    $('bulk-stop').classList.add('hidden');
  }
}

// 최신 스냅샷 vs 직전 스냅샷 비교 — exposed→notfound(새로 빠짐)와 notfound→exposed(회복)를 표시.
function fmtDate(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
// 순위 배지가 "언제 기준"인지 — 방금/n분 전/n시간 전/n일 전. 정확한 시각은 title로.
function fmtAgo(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return '방금';
  if (min < 60) return `${min}분 전`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}시간 전`;
  return `${Math.floor(hr / 24)}일 전`;
}
// "n시간 전 기준" 회색 라벨. 24시간 넘게 안 갱신됐으면 주황으로 강조(오래됨).
function rankAsOf(ts) {
  if (!ts) return '';
  const stale = Date.now() - ts > 24 * 3600 * 1000;
  const color = stale ? '#a16207' : '#a1a1aa';
  return `<span class="meta" style="color:${color}" title="${esc(fmtDate(ts))} 조회 기준">${esc(fmtAgo(ts))} 기준</span>`;
}
function renderRegression(snaps) {
  const box = $('bulk-regression');
  if (!box) return;
  if (!snaps || snaps.length < 2) {
    box.innerHTML = '<div class="az-note">한 번 더 점검하면 지난번과 비교해 “새로 빠진 글”을 자동으로 표시해요.</div>';
    box.classList.remove('hidden');
    return;
  }
  const cur = snaps[snaps.length - 1];
  const prev = snaps[snaps.length - 2];
  const dropped = []; // 지난번 노출 → 이번 미노출
  const recovered = []; // 지난번 미노출 → 이번 노출
  for (const [logNo, c] of Object.entries(cur.byLogNo)) {
    const p = prev.byLogNo[logNo];
    if (!p) continue;
    if (p.status === 'exposed' && c.status === 'notfound') dropped.push(c.title);
    if (p.status === 'notfound' && c.status === 'exposed') recovered.push(c.title);
  }
  const row = (title, color) => `<li class="hist-item"><span class="ttl" style="color:${color}">${esc(title)}</span></li>`;
  let html = `<div class="az-note" style="margin-bottom:4px">지난 점검(${esc(fmtDate(prev.at))}) 대비 변화</div>`;
  if (!dropped.length && !recovered.length) {
    html += '<div class="az-note" style="color:#16a34a">✓ 새로 빠지거나 회복된 글 없음 (안정적)</div>';
  } else {
    if (dropped.length) html += `<div style="font-weight:700;color:#dc2626;margin:4px 0">⚠ 새로 빠진 글 ${dropped.length}개</div><ul class="az-list">${dropped.map((t) => row(t, '#dc2626')).join('')}</ul>`;
    if (recovered.length) html += `<div style="font-weight:700;color:#16a34a;margin:6px 0 4px">↑ 회복된 글 ${recovered.length}개</div><ul class="az-list">${recovered.map((t) => row(t, '#16a34a')).join('')}</ul>`;
  }
  box.innerHTML = html;
  box.classList.remove('hidden');
}

$('bulk-run').addEventListener('click', bulkRun);
$('bulk-stop').addEventListener('click', () => { bulkAbort = true; });


// ── 키워드 순위 추적 ───────────────────────────────────────────
// 핀셋 키워드로 블로그 탭을 검색해 내 블로그 글이 몇 번째인지(rank) 알아낸다.
// 노출/미노출(이진값)로는 안 보이는 "서서히 밀리는 순위"를 시계열로 쌓기 위한 것.
// 정확일치("") 검색이 아니라 키워드 그대로 검색해야 실제 경쟁 순위가 나온다.
let rankAbort = false;

// keyword로 검색해 내 블로그(myBlogId)가 몇 위인지 반환.
//   { rank: 숫자 }        → 그 순위에서 발견
//   { rank: null, top }   → 검색은 됐으나 훑은 목록(top개) 안에 내 글 없음(=순위권 밖)
//   { rank: undefined }   → 조회 실패(네트워크/파싱) — 저장하지 않음
//   src: 'desktop' | 'mobile' — 어느 화면 기준인지(스케일이 달라 소스 섞이면 순위가 튄다).
async function findRankForKeyword(keyword, myBlogId) {
  const bid = String(myBlogId).toLowerCase();
  // ⚠️ 순위가 조회마다 튀는 큰 원인 = 소스 섞임. 모바일은 추천/인기 글이 상단에 껴서 순위가
  //   데스크탑보다 +1~2 부풀어, 한 번은 데스크탑·한 번은 모바일이 답하면 같은 실제순위도 숫자가
  //   달라진다. 그래서 데스크탑을 '여러 번' 시도해 최대한 붙잡고(일시적 빈 결과 대비), 정 안 되면
  //   그때만 모바일로 폴백하되 소스를 기록해 둔다. (로그아웃 기준)
  const attempts = [
    { url: blogSearchOpenUrl(keyword),  src: 'desktop' },
    { url: blogSearchOpenUrl(keyword),  src: 'desktop' },   // 데스크탑 재시도(소프트블록·로딩 대비)
    { url: blogSearchFetchUrl(keyword), src: 'mobile' },    // 최후 폴백
  ];
  for (let i = 0; i < attempts.length; i++) {
    const { url, src } = attempts[i];
    try {
      const res = await fetch(url, { credentials: 'omit' });
      if (!res.ok) continue;
      const html = await res.text();
      const list = extractRankedList(html);
      if (!list.length) { if (src === 'desktop') await sleep(500); continue; }
      const idx = list.findIndex((x) => x.blogId.toLowerCase() === bid);
      if (idx >= 0) return { rank: idx + 1, logNo: list[idx].logNo, top: list.length, src };
      return { rank: null, logNo: null, top: list.length, src };
    } catch (_) { /* 다음 시도 */ }
  }
  return { rank: undefined, logNo: null, top: 0, src: null };
}

function setRankStatus(t, cls = '') { const s = $('rank-status'); if (s) { s.textContent = t; s.className = `status ${cls}`; } }

// 최근 순위 표시용 배지. 낮은 숫자=상위(초록), 순위권 밖=빨강.
function rankBadge(rank) {
  if (rank == null) return '<span class="tag ext">순위권 밖</span>';
  const color = rank <= 5 ? '#16a34a' : (rank <= 15 ? '#ca8a04' : '#dc2626');
  return `<span class="tag" style="background:${color}1a;color:${color}">${rank}위</span>`;
}

// 직전 대비 변화(rank는 낮을수록 좋음 → 숫자가 줄면 개선).
function rankDelta(history) {
  const hs = (history || []).filter((h) => h.rank != null);
  if (hs.length < 2) return '';
  const a = hs[hs.length - 2], b = hs[hs.length - 1];
  // 마지막 조회가 모바일 폴백이면 스케일이 달라 순위를 그대로 믿기 어렵다는 표시.
  const mobileNote = b.src === 'mobile' ? ' <span style="color:#a1a1aa" title="이번엔 데스크탑 조회에 실패해 모바일 결과입니다(순위 스케일이 달라 참고용)">· 모바일 참고</span>' : '';
  // 두 조회의 소스가 다르면(데스크탑↔모바일) 순위차는 스케일 차이일 수 있어 '변화'로 단정하지 않는다.
  if (a.src && b.src && a.src !== b.src) {
    return '<span style="color:#a1a1aa" title="직전과 조회 화면(데스크탑/모바일)이 달라 순위 비교를 생략했어요">= 비교 보류</span>' + mobileNote;
  }
  const d = a.rank - b.rank;
  if (d > 0) return `<span style="color:#16a34a">▲${d} 좋아짐</span>` + mobileNote;
  if (d < 0) return `<span style="color:#dc2626">▼${-d} 나빠짐</span>` + mobileNote;
  return '<span style="color:#a1a1aa">= 그대로</span>' + mobileNote;
}

// 최근 순위 흐름(최대 8회)을 한 줄로. 순위권 밖은 '–'.
function rankSpark(history) {
  const recent = (history || []).slice(-8);
  if (!recent.length) return '아직 기록 없음';
  return recent.map((h) => (h.rank == null ? '–' : h.rank)).join(' › ');
}

// 추이가 나쁜 키워드? — 순위권 밖 / 10위 밖 / 직전보다 나빠짐. 대체 키워드 추천 대상.
function isStruggling(history) {
  const h = history || [];
  const last = h[h.length - 1];
  if (!last) return false;
  if (last.rank == null) return true;      // 순위권 밖
  if (last.rank > 10) return true;         // 상위권 아님
  const hs = h.filter((x) => x.rank != null);
  // 소스가 같을 때만 '나빠짐'으로 인정 — 데스크탑↔모바일 스케일 차이를 가짜 하락으로 잡지 않게.
  if (hs.length >= 2) {
    const a = hs[hs.length - 2], b = hs[hs.length - 1];
    const sameSrc = !a.src || !b.src || a.src === b.src;
    if (sameSrc && b.rank > a.rank) return true; // 나빠짐
  }
  return false;
}

// 게시글별로 키워드를 묶어 아코디언(드롭다운)으로 렌더한다.
// 헤더 = 최고 순위 배지 + 게시글 제목 + 키워드 수. 펼치면 그 글의 키워드별 순위 상세.
let cachedBlogId = '';
const rankOpen = new Set(); // 펼쳐둔 그룹(logNo/키) 기억 — 자동 갱신 중 재렌더에도 열림 유지.
const rankSelected = new Set(); // 체크한 그룹(logNo/키) — '선택 갱신' 대상.
let rankBandFilter = 'all';     // 'all' | '1-10' | '11-20' | '21-30' | 'out'
let rankSort = 'rank';          // 'rank'(순위 좋은순) | 'recent'(최신 발행순)

// 키워드의 최신 순위(number: 순위 / null: 순위권 밖 / undefined: 미조회).
function latestRank(k) {
  const l = k.history && k.history[k.history.length - 1];
  return l ? l.rank : undefined;
}
// 순위대 밴드 매칭. 미조회(undefined)는 어떤 밴드에도 안 걸리고 '전체'에서만 보임.
function matchBand(k, band) {
  const r = latestRank(k);
  if (band === 'out') return r === null || (typeof r === 'number' && r > 30);
  if (typeof r !== 'number') return false;
  if (band === '1-10') return r >= 1 && r <= 10;
  if (band === '11-20') return r >= 11 && r <= 20;
  if (band === '21-30') return r >= 21 && r <= 30;
  return true;
}
function bandLabel(b) {
  return b === '1-10' ? '1-10위' : b === '11-20' ? '11-20위' : b === '21-30' ? '21-30위' : b === 'out' ? '순위권 밖' : '전체';
}
// 밴드 버튼에 각 순위대 키워드 개수 표기.
function updateBandCounts(all) {
  for (const b of ['all', '1-10', '11-20', '21-30', 'out']) {
    const btn = document.querySelector(`#rank-bands .band-btn[data-band="${b}"]`);
    if (!btn) continue;
    const n = b === 'all' ? all.length : all.filter((k) => matchBand(k, b)).length;
    btn.textContent = `${bandLabel(b)} ${n}`;
  }
}

// 선택 상태를 갱신 버튼 라벨·범위 안내에 반영.
// 체크한 글이 있으면 갱신은 그 글만 대상(드롭다운 무시) — 버튼에 '(선택 N개)' 표시.
function updateRankSelUI() {
  const n = new Set([...rankSelected].filter((k) => k !== '__none__')).size;
  const suffix = n ? ` (선택 ${n})` : '';
  const full = $('rank-run-full'); if (full) full.textContent = `제목·순위 갱신${suffix}`;
  const rank = $('rank-run'); if (rank) rank.textContent = `순위만 갱신${suffix}`;
  const hint = $('rank-scope-hint');
  if (hint) hint.textContent = n ? `· 체크한 ${n}개 글만 갱신됩니다` : '';
}

// 키워드 한 줄(펼친 상세 안).
function renderKwRow(k) {
  const last = k.history[k.history.length - 1];
  const sUrl = blogSearchOpenUrl(k.keyword);
  return `<li class="hist-item" style="flex-wrap:wrap;gap:6px;">` +
    `${rankBadge(last ? last.rank : null)}` +
    `<span class="ttl" style="font-weight:600;flex:0 1 auto">${esc(k.keyword)}</span>` +
    `${rankDelta(k.history)}` +
    `<a href="${esc(sUrl)}" target="_blank" rel="noopener" class="meta" style="color:#2563eb;text-decoration:none;margin-left:auto">네이버 검색 ↗</a>` +
    `<button class="az-btn small" data-compete-kw="${esc(k.keyword)}" type="button">경쟁 분석</button>` +
    (isStruggling(k.history) ? `<button class="az-btn small" data-alt-kw="${esc(k.keyword)}" type="button" style="color:#a16207" title="이 키워드 대신 이길 만한 대체 키워드 추천">🔄 대체 키워드</button>` : '') +
    // 게시글에 연결 안 된('기타') 키워드는 실제 글로 옮길 수 있게 이동 버튼 노출.
    (!k.logNo ? `<button class="az-btn small" data-move-kw="${esc(k.keyword)}" type="button" style="color:#2563eb" title="이 키워드를 실제 게시글에 연결">➡️ 이동</button>` : '') +
    `<button class="az-btn small" data-rank-del="${esc(k.keyword)}" type="button">삭제</button>` +
    `<div class="az-note" style="flex-basis:100%;margin-top:2px">추이: ${esc(rankSpark(k.history))}${last ? ` · ${rankAsOf(last.at)}` : ''}</div>` +
    renderAltInline(k.keyword) +
    renderMoveInline(k.keyword) +
    `</li>`;
}

// 게시글(그룹) 하나 = <details> 아코디언.
function renderGroup(g) {
  const key = g.logNo || '__none__';
  const open = rankOpen.has(key) ? 'open' : '';
  const title = g.postTitle || (g.logNo ? `글 ${g.logNo}` : '기타 (게시글 미연결)');
  const link = (g.logNo && cachedBlogId) ? `https://blog.naver.com/${encodeURIComponent(cachedBlogId)}/${g.logNo}` : '';
  const badge = g.logNo ? rankBadge(g.best) : '<span class="tag" style="background:#f4f4f5;color:#a1a1aa">기타</span>';
  const linkRow = link ? `<li class="az-note" style="padding:4px 0"><a href="${esc(link)}" target="_blank" rel="noopener" style="color:#2563eb;text-decoration:none">📄 이 글 열기 ↗</a></li>` : '';
  return `<li style="padding:0">` +
    `<details data-group="${esc(key)}" ${open}>` +
    `<summary>` +
      `<span class="caret">▸</span>` +
      (g.logNo ? `<input type="checkbox" class="grp-cb" data-grp-key="${esc(key)}" ${rankSelected.has(key) ? 'checked' : ''} title="이 게시글을 선택 갱신 대상에 넣기" style="margin:0 2px;cursor:pointer;flex:0 0 auto" />` : '') +
      badge +
      `<span class="gttl">${esc(title)}</span>` +
      (g.struggling ? `<span style="font-size:10px;color:#dc2626;white-space:nowrap">● 밀림</span>` : '') +
      `<span style="font-size:11px;color:#71717a;white-space:nowrap">${g.items.length}개</span>` +
      (g.updatedAt ? `<span style="white-space:nowrap;margin-left:auto">${rankAsOf(g.updatedAt)}</span>` : '') +
    `</summary>` +
    `<ul class="az-list" style="margin:2px 0 8px 6px;padding-left:8px;border-left:2px solid #eef2ff">${linkRow}${g.items.map(renderKwRow).join('')}</ul>` +
    `</details>` +
    `</li>`;
}

async function renderRankList() {
  const all = await listRankKeywords();
  const el = $('rank-list');
  if (!el) return;
  updateBandCounts(all);
  if (!all.length) { el.innerHTML = '<li class="az-note">추적할 키워드가 없어요. “✨ 제목에서 자동 추적”을 누르면 최근 글에서 키워드를 뽑아 <b>게시글별로</b> 순위를 재요.</li>'; return; }
  if (!cachedBlogId) { try { cachedBlogId = (await getSettings()).myBlogId || ''; } catch (_) {} }
  // 순위대 밴드 필터 적용(그룹핑 전에 키워드 단위로 거른다).
  const list = rankBandFilter === 'all' ? all : all.filter((k) => matchBand(k, rankBandFilter));
  if (!list.length) { el.innerHTML = `<li class="az-note">이 순위대(${bandLabel(rankBandFilter)})에 해당하는 키워드가 없어요.</li>`; return; }
  // logNo(원본 게시글)별로 묶는다. logNo 없는 건 '미분류'.
  const groups = new Map();
  for (const k of list) {
    const key = k.logNo || '__none__';
    if (!groups.has(key)) groups.set(key, { logNo: k.logNo || null, postTitle: k.postTitle || '', items: [] });
    const g = groups.get(key);
    g.items.push(k);
    if (!g.postTitle && k.postTitle) g.postTitle = k.postTitle;
  }
  const arr = [...groups.values()].map((g) => {
    const ranks = g.items.map((k) => { const l = k.history[k.history.length - 1]; return l ? l.rank : null; }).filter((r) => r != null);
    g.best = ranks.length ? Math.min(...ranks) : null;
    g.struggling = g.items.some((k) => isStruggling(k.history));
    // 이 그룹이 마지막으로 순위 갱신된 시각 = 소속 키워드 중 가장 최근 스냅샷.
    g.updatedAt = Math.max(0, ...g.items.map((k) => { const l = k.history[k.history.length - 1]; return l?.at || 0; })) || null;
    return g;
  });
  arr.sort((a, b) => {
    if ((a.logNo === null) !== (b.logNo === null)) return a.logNo === null ? 1 : -1; // 미분류 맨 뒤
    if (rankSort === 'recent') {
      // 최신 발행순 — logNo가 시간순 증가값이라 내림차순 = 최신 먼저.
      return (parseInt(b.logNo, 10) || 0) - (parseInt(a.logNo, 10) || 0);
    }
    // 순위 좋은순(기본)
    if ((a.best === null) !== (b.best === null)) return a.best === null ? 1 : -1;    // 순위 잡힌 글 먼저
    if (a.best !== null && b.best !== null && a.best !== b.best) return a.best - b.best; // 상위부터
    return 0;
  });
  el.innerHTML = arr.map(renderGroup).join('');
  // 더 이상 없는 그룹의 선택은 정리하고 '선택 갱신' 버튼 상태 갱신.
  const validKeys = new Set(arr.filter((g) => g.logNo).map((g) => g.logNo));
  for (const k of [...rankSelected]) if (!validKeys.has(k)) rankSelected.delete(k);
  updateRankSelUI();
}

// 아코디언 열림/닫힘 상태 기억(재렌더에도 유지). toggle 이벤트는 버블링 안 하므로 capture로.
// 하나 펼치면 나머지는 자동으로 닫는다(단일 열림).
$('rank-list').addEventListener('toggle', (e) => {
  const d = e.target && e.target.closest ? e.target.closest('details[data-group]') : null;
  if (!d) return;
  const key = d.getAttribute('data-group');
  if (d.open) {
    rankOpen.clear();
    rankOpen.add(key);
    // 다른 열린 그룹 닫기 (close 이벤트는 비동기로 와서 재진입 안 함)
    for (const other of $('rank-list').querySelectorAll('details[data-group][open]')) {
      if (other !== d) other.open = false;
    }
  } else {
    rankOpen.delete(key);
  }
}, true);

// 그룹 체크박스 선택 상태 반영. 체크박스는 interactive라 클릭해도 아코디언은
// 안 열리므로(브라우저 기본), change로 상태만 읽는다. click은 혹시 모를 토글 방지용 stopPropagation만.
$('rank-list').addEventListener('click', (e) => {
  if (e.target.closest && e.target.closest('.grp-cb')) e.stopPropagation();
});
$('rank-list').addEventListener('change', (e) => {
  const cb = e.target.closest && e.target.closest('.grp-cb');
  if (!cb) return;
  const key = cb.getAttribute('data-grp-key');
  if (cb.checked) rankSelected.add(key); else rankSelected.delete(key);
  updateRankSelUI();
});

// 순위 갱신. 범위(대상 글) 결정 규칙 — 한 곳으로 통일:
//   1) 체크박스로 고른 글이 있으면 → 그 글들만.
//   2) 없으면 상단 드롭다운: '전체 글'=전부 / '최근 N개'=블로그 최신 N개 글(새 글 포함).
// opts.titles: true면 제목 재수집 + 새/바뀐 글 키워드 재추출까지(제목·순위 갱신). false면 순위만.
async function rankRunAll(opts = {}) {
  const withTitles = opts.titles === true;
  const setRunningBtns = (v) => ['rank-run', 'rank-run-full', 'rank-selall', 'rank-deselall'].forEach((id) => { const b = $(id); if (b) b.disabled = v; });
  try {
    setRunningBtns(true);
    rankAbort = false;
    $('rank-stop').classList.remove('hidden');
    const { myBlogId, apiKey } = await getSettings();
    if (!myBlogId) { setRankStatus('설정에서 내 블로그 ID부터 등록하세요.', 'err'); return; }

    // ── 범위 결정 ──
    let postsCache = null;       // fetchAllPostList 결과 재사용(최신순)
    let scopeSet = null;         // 대상 logNo Set (null=전체)
    let scopeWord = '';
    const checked = new Set([...rankSelected].filter((k) => k !== '__none__'));
    if (checked.size > 0) {
      scopeSet = checked;                     // ① 체크한 글 우선
      scopeWord = '선택';
    } else {
      const countSel = $('rank-suggest-count');
      const countVal = countSel ? countSel.value : 'all';
      if (countVal !== 'all') {                // ② 드롭다운 '최근 N개'
        const n = parseInt(countVal, 10) || 0;
        if (n > 0) {
          setRankStatus(`최근 ${n}개 글 확인 중...`);
          try {
            postsCache = await fetchAllPostList(myBlogId, { max: 1000 });
            scopeSet = new Set(postsCache.slice(0, n).map((p) => p.logNo)); // 새 글 포함(추적 여부 무관)
            scopeWord = `최근 ${scopeSet.size}`;
          } catch (_) { /* 목록 실패 시 전체로 진행 */ }
        }
      }
    }
    const scoped = !!scopeSet;

    // ── 제목·순위 갱신: 대상 글 제목 재수집 + 새/바뀐 글 키워드 재추출 ──
    // ('순위만 갱신'은 제목·키워드는 안 건드리고 이미 추적 중인 키워드만 순위 조회.)
    if (withTitles) {
      setRankStatus(scoped ? '대상 글 제목 다시 확인 중...' : '글 제목 다시 확인 중...');
      try {
        const posts = postsCache || (await fetchAllPostList(myBlogId, { max: 1000 }));
        const storedTitle = {};
        for (const k of await listRankKeywords()) if (k.logNo) storedTitle[k.logNo] = k.postTitle || '';
        const map = {};
        const toExtract = []; // 새 글(미추적) + 제목 바뀐 글 → 키워드 추출 대상
        for (const p of posts) {
          if (scoped && !scopeSet.has(p.logNo)) continue;
          const tracked = (p.logNo in storedTitle);
          if (tracked) {
            map[p.logNo] = p.title;                                   // 제목 최신화
            if (storedTitle[p.logNo] !== p.title) toExtract.push({ logNo: p.logNo, title: p.title });
          } else {
            toExtract.push({ logNo: p.logNo, title: p.title });       // 새 글 → 키워드 뽑기
          }
        }
        const changed = await syncRankPostTitles(map);
        if (changed) await renderRankList();
        if (toExtract.length && apiKey) {
          setRankStatus(`글 ${toExtract.length}개에서 새 키워드 뽑는 중...`);
          const addedKw = await extractAndAddKeywords(apiKey, toExtract);
          if (addedKw) { await renderRankList(); setRankStatus(`새 키워드 ${addedKw}개 추가됨. 순위 갱신 시작...`, 'ok'); }
        } else if (toExtract.length && !apiKey) {
          setRankStatus('제목은 갱신됐지만 Gemini 키 없어 새 키워드는 못 뽑았어요(설정에서 키 등록).', 'warn');
        }
      } catch (_) { /* 제목·키워드 갱신 실패해도 순위 갱신은 계속 */ }
    }

    // ── 순위 조회 대상 키워드 목록(범위 필터 적용, 새로 추가된 키워드 포함) ──
    let list = await listRankKeywords();
    if (scoped) list = list.filter((k) => scopeSet.has(k.logNo || '__none__'));
    if (!list.length) { setRankStatus(scoped ? '해당 범위에 추적 키워드가 없어요.' : '추적할 키워드를 먼저 추가하세요.', 'warn'); return; }
    // 진행표시는 '글 N개 · 키워드 x/y'로 — 글 수(범위)와 키워드 수(조회 단위) 구분.
    const postCount = scoped ? new Set(list.map((k) => k.logNo || '__none__')).size : 0;
    const progPrefix = scoped ? `${scopeWord} ${postCount}개 글 · 키워드 ` : '조회 ';
    for (let i = 0; i < list.length; i++) {
      if (rankAbort) { setRankStatus(`중지됨 (${i}/${list.length})`, 'warn'); break; }
      const k = list[i];
      setRankStatus(`${progPrefix}${i + 1}/${list.length} 갱신 중 — "${k.keyword}"`);
      const r = await findRankForKeyword(k.keyword, myBlogId);
      if (r.rank !== undefined) await pushRankSnapshot(k.keyword, r); // 실패(undefined)는 건너뜀
      await renderRankList();
      await sleep(800); // 네이버 차단 방지
    }
    if (!rankAbort) {
      // 갱신 끝나면, 추이 나쁜 키워드들의 대체 키워드를 한 번에 모아 추천(범위 안에서만).
      let updated = await listRankKeywords();
      if (scoped) updated = updated.filter((k) => scopeSet.has(k.logNo || '__none__'));
      const struggling = updated.filter((k) => isStruggling(k.history)).map((k) => k.keyword);
      if (struggling.length) {
        setRankStatus(`갱신 완료. 추이 나쁜 ${struggling.length}개 키워드의 대체 키워드 찾는 중...`, 'ok');
        await altKeywordsFor(struggling, `추이 나쁜 ${struggling.length}개`);
      } else {
        altByKw.clear(); altLoading.clear();
        await renderRankList();
        setRankStatus('갱신 완료. 추이 나쁜 키워드 없음 👍', 'ok');
      }
    }
  } catch (err) {
    console.error(err);
    setRankStatus(`실패: ${err.message}`, 'err');
  } finally {
    setRunningBtns(false);
    $('rank-stop').classList.add('hidden');
  }
}

$('rank-add').addEventListener('click', async () => {
  const inp = $('rank-kw');
  const kw = inp.value.trim();
  if (!kw) return;
  await addRankKeyword(kw);
  inp.value = '';
  await renderRankList();
});

// 주어진 글들의 제목에서 대표 검색어를 뽑아 각 글(logNo)에 묶어 추가한다.
// 이미 추적 중인 키워드는 건너뛰되 게시글 연결이 비어 있으면 채운다(addRankKeyword가 처리).
// 반환: 새로 추가된 키워드 수.
async function extractAndAddKeywords(apiKey, posts) {
  if (!apiKey || !posts.length) return 0;
  const p = buildKeywordExtraction({ titles: posts.map((x) => x.title) });
  const raw = await generate({ apiKey, system: p.system, user: p.user, temperature: 0.3, jsonMode: true, disableThinking: true });
  let items = [];
  try { items = JSON.parse(raw)?.items; } catch (_) { items = []; }
  items = Array.isArray(items) ? items : [];
  const tracked = new Set((await listRankKeywords()).map((k) => k.keyword));
  let added = 0;
  for (const it of items) {
    const post = posts[parseInt(it && it.i, 10) - 1];
    if (!post) continue;
    for (const rawKw of (Array.isArray(it.keywords) ? it.keywords : [])) {
      const kw = String(rawKw || '').trim();
      if (!kw) continue;
      await addRankKeyword(kw, { logNo: post.logNo, postTitle: post.title });
      if (!tracked.has(kw)) { tracked.add(kw); added++; }
    }
  }
  return added;
}

// ── 제목에서 자동 추적 (추출 → 게시글별 추가 → 순위 조회 한 번에) ──
// 하레가 키워드를 하나하나 안 쳐도 되게: 최근 글 제목을 Gemini로 던져 제목별 대표 검색어를 뽑고,
// 각 키워드를 그 게시글(logNo)에 묶어 추가한 뒤, 순위까지 바로 조회한다.
async function autoTrackFromTitles() {
  const btn = $('rank-suggest-btn');
  try {
    btn.disabled = true;
    const { apiKey, myBlogId } = await getSettings();
    if (!myBlogId) { setRankStatus('설정에서 내 블로그 ID부터 등록하세요.', 'err'); return; }
    if (!apiKey) { setRankStatus('설정에서 Gemini API 키를 먼저 등록하세요.', 'err'); return; }
    cachedBlogId = myBlogId;
    // 드롭다운에서 고른 개수(전체는 최대 1000개까지 긁는다).
    const sel = $('rank-suggest-count');
    const val = sel ? sel.value : '5';
    const max = val === 'all' ? 1000 : (parseInt(val, 10) || 5);
    setRankStatus(val === 'all' ? '전체 글 불러오는 중...' : `최근 ${max}개 글 불러오는 중...`);
    const posts = (await fetchAllPostList(myBlogId, { max })).filter((p) => p.logNo && p.title);
    if (!posts.length) { setRankStatus('글을 불러오지 못했어요.', 'err'); return; }
    // 네이버에서 제목을 수정한 글이 있으면, 추적 중인 키워드의 표시 제목을 최신화한다.
    const titleChanged = await syncRankPostTitles(Object.fromEntries(posts.map((p) => [p.logNo, p.title])));
    if (titleChanged) await renderRankList();
    setRankStatus(`제목 ${posts.length}개에서 키워드 뽑는 중...`);
    const added = await extractAndAddKeywords(apiKey, posts);
    await renderRankList();
    if (!added) { setRankStatus('새로 추가할 키워드가 없어요 (이미 다 추적 중). 순위만 갱신할게요...', 'ok'); }
    else { setRankStatus(`${added}개 키워드를 게시글별로 추가했어요. 순위 조회 시작...`, 'ok'); }
    await rankRunAll({ titles: false }); // 이어서 순위 자동 조회(제목·키워드는 방금 처리함)
  } catch (err) {
    console.error(err);
    setRankStatus(`자동 추적 실패: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

// ── 대체 키워드 추천 (추이 나쁜 키워드) ────────────────────────
// 여러 키워드를 한 번의 Gemini 배치 호출로 받아, 원 키워드별로 그 키워드 행 아래에 인라인으로 보여준다.
// (예전엔 목록 맨 위 큰 박스에 전부 모아 보여줬는데, 어느 게 어느 키워드용인지 헷갈려서 각 행 밑으로 옮김)
const altByKw = new Map();     // keyword → [{ keyword, why, comp }]  (현재 표시 중인 대체안)
const altLoading = new Set();  // 지금 대체 키워드를 찾는 중인 원 키워드
const altSeen = new Map();     // keyword → [지금까지 추천됐던 대체안 문자열...]  (재요청 시 제외용, 세션 동안 누적)

// 경쟁 추정 배지 — 낮음(상위 진입 현실적) 초록, 보통 주황, 높음 빨강.
function compBadge(comp) {
  const c = String(comp || '');
  const color = c === '낮음' ? '#16a34a' : (c === '높음' ? '#dc2626' : (c === '보통' ? '#ca8a04' : ''));
  if (!color) return '';
  return ` <span style="font-size:10px;color:${color}">경쟁 ${esc(c)}</span>`;
}
const compRank = (c) => (c === '낮음' ? 0 : c === '보통' ? 1 : c === '높음' ? 2 : 3);

// 한 키워드 행 아래에 인라인으로 그릴 대체 키워드 블록. (없으면 빈 문자열)
function renderAltInline(keyword) {
  if (altLoading.has(keyword)) {
    return `<div class="az-note" style="flex-basis:100%;margin:2px 0 0;color:#a16207">🔄 대체 키워드 찾는 중...</div>`;
  }
  const alts = altByKw.get(keyword);
  if (!alts || !alts.length) return '';
  return `<div style="flex-basis:100%;margin:4px 0 2px;padding:6px 8px;background:#fffbeb;border:1px solid #fde68a;border-radius:6px;">` +
    `<div class="az-note" style="margin:0 0 4px;color:#92400e;"><b style="color:#16a34a">경쟁 낮음</b>부터 노려보세요. <b>+</b>는 추적 추가, <b style="color:#2563eb">🎯 개선안</b>은 "이 키워드로 상위 가려면 내 글을 어떻게 고칠지" 분석. ※경쟁도는 추정치.</div>` +
    alts.map((a) =>
      `<span style="display:inline-flex;align-items:center;margin:2px 8px 2px 0;">` +
        `<button type="button" class="az-btn small" data-altadd-kw="${esc(a.keyword)}" data-altadd-for="${esc(keyword)}" title="${esc(a.why || '')}" style="color:#a16207;">+ ${esc(a.keyword)}${compBadge(a.comp)}</button>` +
        `<button type="button" class="az-btn small" data-altcompete-kw="${esc(a.keyword)}" data-altcompete-for="${esc(keyword)}" title="이 키워드로 상위 가려면 내 글을 어떻게 고칠지 분석" style="color:#2563eb;margin-left:3px;">🎯 개선안</button>` +
      `</span>`).join('') +
    ` <button type="button" class="az-btn small" data-altclose-for="${esc(keyword)}" style="margin:2px 0;">닫기</button>` +
    `</div>`;
}

// 대체 키워드를 인라인으로 보여주려면 그 키워드가 속한 게시글 그룹이 펼쳐져 있어야 한다.
async function ensureGroupsOpenFor(keywords) {
  const set = new Set(keywords);
  const list = await listRankKeywords();
  for (const k of list) {
    if (set.has(k.keyword)) rankOpen.add(k.logNo || '__none__');
  }
}

// ── 키워드 → 게시글 이동 (기타 그룹의 직접 추가 키워드용) ──────────
let movingKw = null;        // 지금 이동 UI가 열린 키워드 (한 번에 하나)
let postListCache = null;   // 이동 대상 후보 [{logNo, title}] — 한 번 불러와 캐시

// 이동 대상 글 목록을 블로그에서 한 번 불러와 캐시.
async function loadPostListCache() {
  try {
    const { myBlogId } = await getSettings();
    if (!myBlogId) { setRankStatus('설정에서 내 블로그 ID부터 등록하세요.', 'err'); postListCache = []; return; }
    const posts = await fetchAllPostList(myBlogId, { max: 200 });
    postListCache = (posts || []).filter((p) => p.logNo && p.title).map((p) => ({ logNo: String(p.logNo), title: p.title }));
  } catch (err) {
    console.error(err);
    setRankStatus(`글 목록 불러오기 실패: ${err.message}`, 'err');
    postListCache = [];
  }
}

// 한 키워드 행 아래에 인라인으로 그릴 이동 UI. (movingKw일 때만)
function renderMoveInline(keyword) {
  if (movingKw !== keyword) return '';
  if (!postListCache) {
    return `<div class="az-note" style="flex-basis:100%;margin-top:4px;color:#2563eb">글 목록 불러오는 중...</div>`;
  }
  if (!postListCache.length) {
    return `<div style="flex-basis:100%;margin:4px 0 2px;padding:6px 8px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px;">` +
      `<span class="az-note" style="margin:0">불러온 글이 없어요. </span>` +
      `<button class="az-btn small" data-move-cancel="1" type="button">닫기</button></div>`;
  }
  const opts = postListCache.map((p) => `<option value="${esc(p.logNo)}">${esc(p.title)}</option>`).join('');
  return `<div style="flex-basis:100%;margin:4px 0 2px;padding:6px 8px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px;display:flex;gap:6px;flex-wrap:wrap;align-items:center;">` +
    `<span class="az-note" style="margin:0">이동할 게시글:</span>` +
    `<select data-move-select="1" style="flex:1;min-width:140px;max-width:100%;padding:3px;">${opts}</select>` +
    `<button class="az-btn small" data-move-confirm="${esc(keyword)}" type="button" style="color:#2563eb">이동</button>` +
    `<button class="az-btn small" data-move-cancel="1" type="button">취소</button>` +
    `</div>`;
}

// keywords 배열의 대체 키워드를 한 번에 받아, 각 키워드 행 아래에 인라인으로 렌더.
async function altKeywordsFor(keywords, label) {
  const kws = [...new Set((keywords || []).filter(Boolean))].slice(0, 15); // 프롬프트 폭주 방지
  if (!kws.length) return;
  try {
    const { apiKey } = await getSettings();
    if (!apiKey) { setRankStatus('설정에서 Gemini API 키를 먼저 등록하세요.', 'err'); return; }
    // 각 행에 "찾는 중" 표시 + 해당 그룹 펼쳐두기(접혀 있으면 인라인 결과가 안 보임).
    kws.forEach((k) => altLoading.add(k));
    await ensureGroupsOpenFor(kws);
    await renderRankList();
    setRankStatus(`${label} 대체 키워드 찾는 중...`);
    // 재요청(이미 대체안이 있던 키워드)이면, 지금까지 보여준·본 대체안을 제외 목록으로 넘겨 새로운 것을 받는다.
    const avoidByKeyword = {};
    for (const k of kws) {
      const seen = [...(altSeen.get(k) || []), ...((altByKw.get(k) || []).map((a) => a.keyword))];
      if (seen.length) avoidByKeyword[k] = [...new Set(seen)];
    }
    const isRegen = Object.keys(avoidByKeyword).length > 0;
    const p = buildAltKeywordsBatch({ keywords: kws, avoidByKeyword });
    const raw = await generate({ apiKey, system: p.system, user: p.user, temperature: isRegen ? 0.85 : 0.4, jsonMode: true, disableThinking: true });
    let groups = [];
    try { groups = JSON.parse(raw)?.groups; } catch (_) { groups = []; }
    groups = Array.isArray(groups) ? groups : [];
    const tracked = new Set((await listRankKeywords()).map((k) => k.keyword));
    let total = 0;
    for (const g of groups) {
      const forKw = String(g.for || '');
      if (!forKw) continue;
      const seen = new Set(altSeen.get(forKw) || []); // 재요청 시 이미 보여준 건 제외(모델이 또 줘도 거른다)
      const alts = (Array.isArray(g.alts) ? g.alts : [])
        .map((a) => ({ keyword: String(a.keyword || '').trim(), why: String(a.why || ''), comp: String(a.comp || '') }))
        .filter((a) => a.keyword && a.keyword !== forKw && !tracked.has(a.keyword) && !seen.has(a.keyword))
        .sort((x, y) => compRank(x.comp) - compRank(y.comp)); // 경쟁 낮음 먼저
      if (alts.length) {
        altByKw.set(forKw, alts);
        altSeen.set(forKw, [...seen, ...alts.map((a) => a.keyword)]); // 세션 누적(다음 재요청 제외용)
        total += alts.length;
      }
    }
    kws.forEach((k) => altLoading.delete(k));
    await renderRankList();
    if (!total && isRegen) setRankStatus('새로운 대체 키워드가 더는 없어요 (앞서 추천한 것 외에 마땅한 게 없음).', 'ok');
    else if (!total) setRankStatus('추천할 새 대체 키워드가 없어요 (이미 추적 중이거나 마땅치 않음).', 'ok');
    else setRankStatus(`대체 키워드 ${total}개 추천 — 각 키워드 아래에서 눌러 추가하세요.`, 'ok');
  } catch (err) {
    console.error(err);
    kws.forEach((k) => altLoading.delete(k));
    await renderRankList();
    setRankStatus(`대체 키워드 추천 실패: ${err.message}`, 'err');
  }
}

// 단일 키워드(행의 🔄 버튼)용.
async function altKeywordsRun(keyword) { await altKeywordsFor([keyword], `"${keyword}"`); }

$('rank-suggest-btn').addEventListener('click', autoTrackFromTitles);
$('rank-kw').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('rank-add').click(); } });

// 추적 키워드 전체삭제 — 파괴적이라 모달 확인(사이드패널은 confirm()이 안 먹음).
$('rank-clear').addEventListener('click', async () => {
  const list = await listRankKeywords();
  if (!list.length) { setRankStatus('삭제할 키워드가 없어요.', 'warn'); return; }
  if (!(await confirmDialog(`추적 중인 키워드 ${list.length}개와 순위 기록을 모두 삭제할까요?`, { danger: true, okText: '전체삭제' }))) return;
  await clearRankKeywords();
  // 대체 키워드도 함께 정리(키워드가 없어졌으니).
  altByKw.clear(); altLoading.clear(); altSeen.clear();
  await renderRankList();
  setRankStatus('전체 삭제했어요.', 'ok');
});
// 범위(체크 글 / 드롭다운)는 rankRunAll이 알아서 정한다.
$('rank-run').addEventListener('click', () => rankRunAll({ titles: false }));       // 순위만
$('rank-run-full').addEventListener('click', () => rankRunAll({ titles: true }));   // 제목·순위
// 전체 선택 — 현재 보이는(게시글 연결된) 그룹 모두 체크.
$('rank-selall').addEventListener('click', () => {
  $('rank-list').querySelectorAll('.grp-cb').forEach((cb) => {
    cb.checked = true;
    rankSelected.add(cb.getAttribute('data-grp-key'));
  });
  updateRankSelUI();
});
// 전체 해제.
$('rank-deselall').addEventListener('click', () => {
  rankSelected.clear();
  $('rank-list').querySelectorAll('.grp-cb:checked').forEach((cb) => { cb.checked = false; });
  updateRankSelUI();
});
// 순위대 밴드 필터 버튼.
$('rank-bands').addEventListener('click', (e) => {
  const btn = e.target.closest('.band-btn');
  if (!btn) return;
  rankBandFilter = btn.dataset.band || 'all';
  $('rank-bands').querySelectorAll('.band-btn').forEach((b) => b.classList.toggle('active', b === btn));
  renderRankList();
});
// 게시글 정렬 기준(순위 좋은순 / 최신 발행순).
$('rank-sort').addEventListener('change', (e) => {
  rankSort = e.target.value || 'rank';
  renderRankList();
});
$('rank-stop').addEventListener('click', () => { rankAbort = true; });
// ── 경쟁글 비교 분석 ───────────────────────────────────────────
// 키워드에서 나보다 위에 있는 글들을 긁어와, 내 글과 비교해 "뭘 채우면 이기나"를 뽑는다.
let competeBusy = false;
let lastCompete = null;   // 마지막 경쟁 분석 컨텍스트 { keyword, mine, r } — 항목별 예시용
let lastGuides = [];      // 마지막 항목별 작성 가이드 [{ target, how, example }] — 복사용

function setCompeteHtml(html) { const el = $('rank-compete'); if (!el) return; el.style.display = ''; el.innerHTML = html; }

function renderCompete(keyword, mine, comps, r) {
  const ul = (arr) => (arr || []).map((x) => `<li>${esc(x)}</li>`).join('') || '<li class="az-note">-</li>';
  const compLinks = comps.map((c) => `<a href="https://blog.naver.com/${esc(c.blogId)}/${esc(c.logNo)}" target="_blank" rel="noopener" style="color:#2563eb;text-decoration:none;">${c.rank}위 ↗</a>`).join(' · ');
  const rewriteLabel = '✍️ 항목별로 어떻게 쓸지 예시';
  setCompeteHtml(
    `<div class="az-card" style="border:1px solid #e4e4e7;padding:12px;">` +
    `<div style="display:flex;align-items:center;gap:6px;margin-bottom:6px;"><b>🥊 "${esc(keyword)}" 경쟁 분석</b>` +
    `<button class="az-btn small" data-compete-close="1" type="button" style="margin-left:auto;">닫기</button></div>` +
    `<div class="az-note" style="margin-bottom:8px;">내 글: ${mine ? (mine.rank ? mine.rank + '위' : '순위권 밖') : '없음'} · 비교한 상위 글: ${compLinks || '-'}</div>` +
    (r.verdict ? `<div style="background:#fef3c7;padding:8px;border-radius:6px;margin-bottom:8px;"><b>총평</b> ${esc(r.verdict)}</div>` : '') +
    (r.titleFix ? `<div style="margin-bottom:8px;"><b>제목 개선안</b><br>${esc(r.titleFix)}</div>` : '') +
    `<div style="margin-bottom:8px;"><b>이걸 채우면 이긴다</b><ol style="margin:4px 0 0 18px;">${ul(r.actionsToWin)}</ol></div>` +
    (Array.isArray(r.myGaps) && r.myGaps.length ? `<div style="margin-bottom:8px;"><b>내 글에 빠진 것</b><ul style="margin:4px 0 0 18px;">${ul(r.myGaps)}</ul></div>` : '') +
    `<div style="margin-bottom:8px;"><b>상위 글 공통 강점</b><ul style="margin:4px 0 0 18px;">${ul(r.winnerTraits)}</ul></div>` +
    `<div class="az-row" style="border-top:1px solid #f4f4f5;padding-top:8px;">` +
    `<button class="az-btn small az-btn-primary" data-compete-rewrite="1" type="button">${rewriteLabel}</button>` +
    `<span class="az-note" style="margin:0;">개선안마다 "이렇게 쓰세요" 예시를 줘요</span></div>` +
    `<div id="compete-rewrite-out" style="margin-top:8px;"></div>` +
    `</div>`
  );
}

// 경쟁 분석 개선안을 실제 글(또는 골격)으로 써준다.
async function competeRewrite() {
  if (!lastCompete) return;
  const { keyword, mine, r } = lastCompete;
  const out = $('compete-rewrite-out');
  const btn = $('rank-compete').querySelector('[data-compete-rewrite]');
  try {
    if (btn) btn.disabled = true;
    if (out) out.innerHTML = '<div class="az-note">하레 말투로 쓰는 중... (10~20초)</div>';
    const { apiKey } = await getSettings();
    if (!apiKey) { if (out) out.innerHTML = '<div class="az-note" style="color:#dc2626">설정에서 Gemini API 키를 먼저 등록하세요.</div>'; return; }
    let styleSamples = [];
    try {
      const { myBlogId } = await getSettings();
      if (myBlogId) styleSamples = (await listStyleSamples(myBlogId)).filter(x => x.body).map(x => ({ title: x.title, body: x.body }));
    } catch (_) {}
    const p = buildCompetitiveRewrite({ keyword, mine, r, styleSamples });
    const raw = await generate({ apiKey, system: p.system, user: p.user, temperature: 0.5, jsonMode: true, disableThinking: true });
    let guides = [];
    try { guides = JSON.parse(raw)?.guides; } catch (_) { guides = []; }
    guides = Array.isArray(guides) ? guides.filter((g) => g && (g.example || g.how)) : [];
    lastGuides = guides;
    if (!out) return;
    if (!guides.length) { out.innerHTML = '<div class="az-note">가이드를 만들지 못했어요. 다시 시도해보세요.</div>'; return; }
    out.innerHTML =
      `<div class="az-note" style="margin:0 0 6px;">개선 항목별로 이렇게 쓰세요 — [대괄호] 자리는 실제 정보로 채우기:</div>` +
      guides.map((g, i) =>
        `<div style="border-left:3px solid #2563eb;padding:8px 10px;margin-bottom:8px;background:#fafafa;border-radius:4px;">` +
        `<div style="font-weight:600;">${esc(g.target || '개선 항목')}</div>` +
        (g.how ? `<div class="az-note" style="margin:3px 0;">→ ${esc(g.how)}</div>` : '') +
        (g.example ? `<div style="white-space:pre-wrap;font-size:13px;color:#27272a;background:#fff;border:1px solid #e4e4e7;border-radius:4px;padding:8px;margin-top:4px;">${esc(g.example)}</div>` : '') +
        (g.example ? `<button class="az-btn small" data-guide-copy="${i}" type="button" style="margin-top:6px;">이 예시 복사</button>` : '') +
        `</div>`
      ).join('') +
      `<button class="az-btn small" data-guide-copy="all" type="button">전체 복사</button>`;
  } catch (err) {
    console.error('[competeRewrite]', err);
    if (out) out.innerHTML = `<div class="az-note" style="color:#dc2626">다시 쓰기 실패: ${esc(err.message)}</div>`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

// opts.forLogNo — 이 키워드로 아직 순위권에 없어도(대체 키워드 등) 그 게시글을 '내 글'로 삼아
//   "이 키워드로 상위 가려면 이 글을 어떻게 고칠지"를 분석한다.
// 네트워크가 멈춰도 competeBusy가 영영 true로 굳지 않게 — 타임아웃 fetch.
async function fetchWithTimeout(url, ms = 9000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { credentials: 'omit', signal: ctrl.signal }); }
  finally { clearTimeout(t); }
}

async function competeRun(keyword, opts = {}) {
  if (competeBusy) return;
  competeBusy = true;
  // 클릭한 버튼에 즉시 반응 표시(버튼이 화면 아래라 반응이 안 보여 "안 눌린다"고 느껴지던 문제).
  const btn = opts.btn || null;
  const origText = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 분석 중...'; }
  try {
    const { apiKey, myBlogId } = await getSettings();
    if (!myBlogId) { setRankStatus('설정에서 내 블로그 ID부터 등록하세요.', 'err'); return; }
    if (!apiKey) { setRankStatus('설정에서 Gemini API 키를 먼저 등록하세요.', 'err'); return; }
    // 즉시 로딩 패널 + 스크롤 — 클릭이 먹혔다는 확실한 피드백.
    setCompeteHtml(`<div class="az-card" style="border:1px solid #e4e4e7;padding:12px;"><b>🥊 "${esc(keyword)}" 경쟁 분석 중...</b><div class="az-note" style="margin-top:4px;">상위 글과 내 글을 불러와 비교하는 중이에요 (몇 초 걸려요).</div></div>`);
    try { $('rank-compete').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (_) {}
    setRankStatus(`"${keyword}" 검색결과 불러오는 중...`);
    // 데스크탑 블로그 탭에서 순위 목록을 뽑는다(사용자가 보는 화면 기준).
    let list = [];
    for (const url of [blogSearchOpenUrl(keyword), blogSearchFetchUrl(keyword)]) {
      try {
        const res = await fetchWithTimeout(url);
        if (!res.ok) continue;
        list = extractRankedList(await res.text());
        if (list.length) break;
      } catch (_) { /* 다음 URL */ }
    }
    if (!list.length) { setRankStatus('검색결과를 읽지 못했어요.', 'err'); return; }
    const bid = String(myBlogId).toLowerCase();
    const idx = list.findIndex((x) => x.blogId.toLowerCase() === bid);
    if (idx === 0) { setRankStatus('이미 1위예요. 경쟁 분석 불필요.', 'ok'); return; }
    // 실제 상위 1~3위(내 글 제외)를 경쟁 글로 — 상위게시글이 되려면 최상위 글을 봐야 한다.
    const compRefs = list.filter((x) => x.blogId.toLowerCase() !== bid).slice(0, 3);
    if (!compRefs.length) { setRankStatus('비교할 상위 글이 없어요.', 'ok'); return; }
    // 경쟁 글 본문 긁기
    const competitors = [];
    for (let i = 0; i < compRefs.length; i++) {
      const c = compRefs[i];
      const rank = list.indexOf(c) + 1;
      setRankStatus(`경쟁 글 불러오는 중... ${i + 1}/${compRefs.length} (${rank}위)`);
      try {
        const post = await fetchFromUrl(`https://blog.naver.com/${c.blogId}/${c.logNo}`);
        competitors.push({ rank, blogId: c.blogId, logNo: c.logNo, title: post.title, body: post.body });
      } catch (_) { /* 실패한 글은 건너뜀 */ }
      await sleep(400);
    }
    if (!competitors.length) { setRankStatus('경쟁 글 본문을 불러오지 못했어요.', 'err'); return; }
    // 내 글: 순위에 잡혔으면 그 글, 아니면(대체 키워드 등) forLogNo로 지정된 글을 '내 글'로.
    let mine = null;
    if (idx >= 0) {
      try {
        const mp = await fetchFromUrl(`https://blog.naver.com/${list[idx].blogId}/${list[idx].logNo}`);
        mine = { rank: idx + 1, title: mp.title, body: mp.body };
      } catch (_) { mine = { rank: idx + 1, title: '', body: '' }; }
    } else if (opts.forLogNo) {
      setRankStatus('내 글 본문 불러오는 중...');
      try {
        const mp = await fetchFromUrl(`https://blog.naver.com/${myBlogId}/${opts.forLogNo}`);
        mine = { rank: null, title: mp.title, body: mp.body };
      } catch (_) { mine = { rank: null, title: '', body: '' }; }
    }
    setRankStatus('경쟁 분석 중... (Gemini)');
    const p = buildCompetitorCompare({ keyword, mine, competitors });
    const raw = await generate({ apiKey, system: p.system, user: p.user, temperature: 0.3, jsonMode: true, disableThinking: true });
    let r = {};
    try { r = JSON.parse(raw) || {}; } catch (_) { setRankStatus('분석 결과 파싱 실패.', 'err'); return; }
    lastCompete = { keyword, mine, r };
    renderCompete(keyword, mine, competitors, r);
    setRankStatus('경쟁 분석 완료.', 'ok');
  } catch (err) {
    console.error(err);
    setRankStatus(`경쟁 분석 실패: ${err.message}`, 'err');
    setCompeteHtml(`<div class="az-card" style="border:1px solid #fecaca;padding:12px;color:#b91c1c;">경쟁 분석 실패: ${esc(err.message)}<br><span class="az-note" style="color:#a1a1aa">잠시 후 다시 눌러보세요.</span></div>`);
  } finally {
    competeBusy = false;
    if (btn) { btn.disabled = false; btn.textContent = origText; }
  }
}

$('rank-compete').addEventListener('click', async (e) => {
  if (e.target.closest('[data-compete-rewrite]')) { competeRewrite(); return; }
  const gcopy = e.target.closest('[data-guide-copy]');
  if (gcopy) {
    const which = gcopy.getAttribute('data-guide-copy');
    let text = '';
    if (which === 'all') text = lastGuides.map((g) => `[${g.target || ''}]\n${g.example || ''}`).join('\n\n');
    else text = lastGuides[parseInt(which, 10)]?.example || '';
    if (!text) return;
    try { await navigator.clipboard.writeText(text); const lbl = gcopy.textContent; gcopy.textContent = '✓ 복사됨'; setTimeout(() => { gcopy.textContent = lbl; }, 2000); }
    catch (_) { gcopy.textContent = '복사 실패'; }
    return;
  }
  if (e.target.closest('[data-compete-close]')) { const el = $('rank-compete'); el.style.display = 'none'; el.innerHTML = ''; lastCompete = null; lastGuides = []; }
});

$('rank-list').addEventListener('click', async (e) => {
  const del = e.target.closest('[data-rank-del]');
  if (del) {
    const kw = del.getAttribute('data-rank-del');
    await removeRankKeyword(kw);
    // 그 키워드의 대체 키워드도 제거.
    altByKw.delete(kw);
    await renderRankList();
    return;
  }
  // 대체 키워드 → 그 키워드로 상위 가려면 내 글을 어떻게 고칠지 경쟁 분석 (🎯 개선안)
  const altComp = e.target.closest('[data-altcompete-kw]');
  if (altComp) {
    const kw = altComp.getAttribute('data-altcompete-kw');
    const forKw = altComp.getAttribute('data-altcompete-for');
    const src = (await listRankKeywords()).find((k) => k.keyword === forKw);
    if (!src?.logNo) { setRankStatus('이 대체안은 연결된 게시글이 없어 개선안을 낼 수 없어요. 먼저 게시글에 연결(이동)하세요.', 'warn'); return; }
    await competeRun(kw, { forLogNo: src.logNo, btn: altComp });
    return;
  }
  // 인라인 대체 키워드 추가 (+ 버튼)
  const altAdd = e.target.closest('[data-altadd-kw]');
  if (altAdd) {
    const kw = altAdd.getAttribute('data-altadd-kw');
    const forKw = altAdd.getAttribute('data-altadd-for');
    // 원 키워드와 같은 게시글에 묶어 추가 → 같은 그룹(이미 펼쳐진)에서 바로 보이게.
    // (게시글 정보를 안 넘기면 맨 아래 '기타' 그룹으로 가서 사라진 것처럼 보임)
    const src = (await listRankKeywords()).find((k) => k.keyword === forKw);
    await addRankKeyword(kw, src ? { logNo: src.logNo, postTitle: src.postTitle } : {});
    const arr = altByKw.get(forKw);
    if (arr) {
      const next = arr.filter((a) => a.keyword !== kw);
      if (next.length) altByKw.set(forKw, next); else altByKw.delete(forKw);
    }
    await renderRankList();
    return;
  }
  // 인라인 대체 키워드 닫기
  const altClose = e.target.closest('[data-altclose-for]');
  if (altClose) {
    altByKw.delete(altClose.getAttribute('data-altclose-for'));
    await renderRankList();
    return;
  }
  // 이동 UI 열기 — 글 목록을 처음엔 불러와 캐시.
  const mv = e.target.closest('[data-move-kw]');
  if (mv) {
    movingKw = mv.getAttribute('data-move-kw');
    await ensureGroupsOpenFor([movingKw]); // 그 키워드('기타') 그룹 펼쳐두기
    await renderRankList();
    if (!postListCache) { await loadPostListCache(); await renderRankList(); }
    return;
  }
  const mvCancel = e.target.closest('[data-move-cancel]');
  if (mvCancel) { movingKw = null; await renderRankList(); return; }
  const mvConfirm = e.target.closest('[data-move-confirm]');
  if (mvConfirm) {
    const kw = mvConfirm.getAttribute('data-move-confirm');
    const box = mvConfirm.closest('div');
    const sel = box ? box.querySelector('[data-move-select]') : null;
    const logNo = sel ? sel.value : '';
    const post = (postListCache || []).find((p) => String(p.logNo) === String(logNo));
    if (!post) { movingKw = null; await renderRankList(); return; }
    await setRankKeywordPost(kw, { logNo: post.logNo, postTitle: post.title });
    movingKw = null;
    rankOpen.add(String(post.logNo)); // 옮긴 글 그룹 펼쳐서 바로 보이게
    await renderRankList();
    setRankStatus(`"${kw}"를 「${post.title}」로 이동했어요.`, 'ok');
    return;
  }
  const alt = e.target.closest('[data-alt-kw]');
  if (alt) { await altKeywordsRun(alt.getAttribute('data-alt-kw')); return; }
  const comp = e.target.closest('[data-compete-kw]');
  if (comp) { await competeRun(comp.getAttribute('data-compete-kw'), { btn: comp }); }
});

renderRankList();

// 로드 시: 저장된 노출 스냅샷이 있으면 회귀 표시를 복원.
getExposureSnaps().then((snaps) => { if (snaps && snaps.length) renderRegression(snaps); });

// 블로그 카테고리 분포 막대 — 주제·협찬 밸런스 카드의 "블로그 카테고리별 분포"에서 쓴다.
// 카테고리별 개수 → 내림차순 막대 HTML.
function distBars(counts, total, nameOf) {
  const rows = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  return rows.map(([cat, n]) => {
    const pct = total ? Math.round((n / total) * 100) : 0;
    return `<div style="margin:4px 0">` +
      `<div style="display:flex;justify-content:space-between;font-size:12px"><span>${esc(nameOf(cat))}</span><span style="color:#71717a">${n}개 · ${pct}%</span></div>` +
      `<div style="background:#f4f4f5;border-radius:4px;height:8px;margin-top:2px"><div style="width:${pct}%;height:8px;background:#2563eb;border-radius:4px"></div></div>` +
      `</div>`;
  }).join('');
}


// ── 방문자수 추이 (슈퍼멤버스 등급 유지 선행지표) ─────────────────
// 네이버 일별 방문자수를 시계열로 쌓아, 트래픽이 꺾이면 미리 경고한다.
// 슈퍼멤버스 등급 = 블로그 영향력(≈트래픽) → 방문자수 유지가 곧 등급 유지.
function setVisitorStatus(t, cls = '') { const s = $('visitor-status'); if (s) { s.textContent = t; s.className = `status ${cls}`; } }
const nfmt = (n) => (n == null || Number.isNaN(n)) ? '-' : Math.round(n).toLocaleString('ko-KR');

function renderVisitor(hist) {
  const entries = Object.entries(hist || {}).sort((a, b) => a[0].localeCompare(b[0]));
  if (!entries.length) { $('visitor-summary').classList.add('hidden'); $('visitor-spark').textContent = '아직 기록이 없어요. "방문자수 갱신"을 눌러 시작하세요.'; $('visitor-warn').innerHTML = ''; return; }
  const counts = entries.map((e) => e[1]);
  const mean = (arr) => arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : null;
  const last7 = counts.slice(-7), prev7 = counts.slice(-14, -7), last30 = counts.slice(-30);
  const avg7 = mean(last7), avgPrev7 = mean(prev7), avg30 = mean(last30);
  const today = counts[counts.length - 1];

  $('visitor-today').textContent = nfmt(today);
  $('visitor-avg7').textContent = nfmt(avg7);
  $('visitor-avg30').textContent = nfmt(avg30);

  let pct = null, trendEl = $('visitor-trend');
  if (avgPrev7 && avg7 != null) {
    pct = (avg7 - avgPrev7) / avgPrev7 * 100;
    const up = pct >= 0;
    trendEl.innerHTML = `<span style="color:${up ? '#16a34a' : '#dc2626'}">${up ? '▲' : '▼'}${Math.abs(pct).toFixed(0)}%</span>`;
  } else { trendEl.textContent = '데이터 쌓는 중'; }
  $('visitor-summary').classList.remove('hidden');

  // 최근 14일 미니 그래프(막대 문자)
  const recent = entries.slice(-14);
  const maxc = Math.max(...recent.map((e) => e[1]), 1);
  const bars = '▁▂▃▄▅▆▇█';
  $('visitor-spark').innerHTML = '최근 14일: ' + recent.map((e) => {
    const lvl = Math.min(bars.length - 1, Math.round((e[1] / maxc) * (bars.length - 1)));
    return `<span title="${e[0].slice(4, 6)}/${e[0].slice(6, 8)}: ${nfmt(e[1])}">${bars[lvl]}</span>`;
  }).join('') + ` (${nfmt(Math.min(...recent.map((e) => e[1])))}~${nfmt(maxc)})`;

  // 경고 — 최근 7일이 그 전 7일보다 15% 이상 꺾이면 등급 위험 신호
  const warn = $('visitor-warn');
  if (pct != null && pct <= -15) {
    warn.innerHTML = `<div style="background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;padding:8px;border-radius:6px;">⚠ <b>방문자수가 ${Math.abs(pct).toFixed(0)}% 꺾였어요.</b> 트래픽 하락은 슈퍼멤버스 등급 하락으로 이어져요. 상위노출이 빠진 글이 있는지 위 <b>노출 회귀 감지</b>·<b>키워드 순위 추적</b>으로 점검하고, 밀린 글은 <b>경쟁 분석</b>으로 보강하세요.</div>`;
  } else if (pct != null && pct >= 10) {
    warn.innerHTML = `<div style="background:#f0fdf4;border:1px solid #bbf7d0;color:#15803d;padding:8px;border-radius:6px;">✔ 방문자수 ${pct.toFixed(0)}% 상승 중. 이 흐름을 유지하면 등급도 안전해요.</div>`;
  } else { warn.innerHTML = ''; }
}

// 게시글 발행일 파싱 — PostList의 addDate는 최근글은 상대("9시간 전"), 오래된 글은 "2026. 7. 31.".
function parseAddDate(s, now = new Date()) {
  const t = String(s || '').trim();
  if (!t) return null;
  const dayOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  let m;
  if ((m = t.match(/^(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})\.?$/))) return new Date(+m[1], +m[2] - 1, +m[3]);
  if (/방금|초\s*전|분\s*전|시간\s*전/.test(t)) return dayOf(now);
  if (/어제/.test(t)) { const d = new Date(now); d.setDate(d.getDate() - 1); return dayOf(d); }
  if ((m = t.match(/(\d+)\s*일\s*전/))) { const d = new Date(now); d.setDate(d.getDate() - (+m[1])); return dayOf(d); }
  return null;
}

// 이번 주 vs 지난 주를 한눈에: 방문자 변화 + 발행 수 + 새로 빠진 글 + 순위 하락 → 원인 한 줄.
// 방문자수가 안 느는 이유를 "발행 공백 / 누락 / 순위 하락" 중 무엇인지 짚어준다.
async function renderWeeklyDiagnosis(hist) {
  const box = $('visitor-weekly');
  if (!box) return;
  const DAY = 86400000, now = new Date();
  const today0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const thisStart = today0 - 6 * DAY;    // 최근 7일(오늘 포함)
  const prevStart = today0 - 13 * DAY;   // 그 전 7일

  // 1) 방문자 이번주 vs 지난주 평균
  const entries = Object.entries(hist || {}).sort((a, b) => a[0].localeCompare(b[0]));
  const counts = entries.map((e) => e[1]);
  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
  const avg7 = mean(counts.slice(-7)), avgPrev7 = mean(counts.slice(-14, -7));
  const vPct = (avgPrev7 && avg7 != null) ? (avg7 - avgPrev7) / avgPrev7 * 100 : null;

  // 2) 발행 수(이번주/지난주) — 게시글 목록 addDate 기준
  let pubThis = null, pubPrev = null;
  try {
    const { myBlogId } = await getSettings();
    if (myBlogId) {
      const posts = await fetchAllPostList(myBlogId, { max: 60 });
      pubThis = 0; pubPrev = 0;
      for (const p of posts) {
        const d = parseAddDate(p.addDate, now); if (!d) continue;
        const t = d.getTime();
        if (t >= thisStart) pubThis++;
        else if (t >= prevStart && t < thisStart) pubPrev++;
      }
    }
  } catch (_) { /* 발행 수 실패해도 나머지는 보여줌 */ }

  // 3) 최근 새로 빠진 글(노출 회귀) — 최신 스냅샷 vs 약 7일 전 스냅샷
  let dropped = [];
  try {
    const snaps = await getExposureSnaps();
    if (snaps.length >= 2) {
      const latest = snaps[snaps.length - 1];
      let base = null;
      for (let i = snaps.length - 2; i >= 0; i--) { if (latest.at - snaps[i].at >= 6 * DAY) { base = snaps[i]; break; } }
      if (!base) base = snaps[0];
      for (const [logNo, cur] of Object.entries(latest.byLogNo || {})) {
        const b = base.byLogNo?.[logNo];
        if (b && b.status === 'exposed' && cur.status === 'notfound') dropped.push(cur.title || logNo);
      }
    }
  } catch (_) {}

  // 4) 순위 하락 키워드 수 — 최신 vs 약 7일 전(소스 다르면 스케일 차이라 제외)
  let declined = 0;
  try {
    for (const k of await listRankKeywords()) {
      const h = k.history || [];
      if (h.length < 2) continue;
      const latest = h[h.length - 1];
      let base = null;
      for (let i = h.length - 2; i >= 0; i--) { if (latest.at - h[i].at >= 6 * DAY) { base = h[i]; break; } }
      if (!base) base = h[0];
      const a = base.rank, b = latest.rank;
      if (a != null && b == null) declined++;                                   // 순위권 밖으로
      else if (a != null && b != null && b > a && (!base.src || !latest.src || base.src === latest.src)) declined++;
    }
  } catch (_) {}

  if (avgPrev7 == null && pubThis == null) { box.innerHTML = ''; return; }

  // 원인 한 줄 — 강한 순서대로.
  const notes = [];
  if (dropped.length) notes.push(`🔴 <b>새로 빠진 글 ${dropped.length}개</b>가 검색 유입을 깎고 있어요 — <b>누락 복구</b>부터 (${esc(dropped.slice(0, 2).join(', '))}${dropped.length > 2 ? ' 외' : ''})`);
  if (pubThis != null && pubPrev != null && pubThis < pubPrev) notes.push(`🟠 발행이 지난주 <b>${pubPrev}개</b> → 이번주 <b>${pubThis}개</b>로 줄었어요 — 새 글이 유입 엔진이에요`);
  if (declined) notes.push(`🟡 <b>순위 하락 키워드 ${declined}개</b> — 밀린 키워드는 <b>경쟁 분석 → 🎯 개선안</b>으로 보강`);
  if (!notes.length) {
    if (vPct != null && vPct <= -5) notes.push('뚜렷한 누락·발행공백은 안 보여요 — 순위 정체(수요 큰 키워드 미확보)일 가능성. 대체 키워드를 <b>수요 있는 쪽</b>으로.');
    else if (vPct != null && vPct >= 5) notes.push('✔ 이번 주 상승 흐름이에요. 발행 리듬 유지하세요.');
    else notes.push('큰 하락 요인은 없어요. 방문이 정체면 <b>니치 키워드만 1위</b>일 수 있어요 — 검색 수요 큰 키워드를 1페이지로.');
  }

  const arrow = vPct == null ? '' : (vPct >= 0 ? `<span style="color:#16a34a">▲${vPct.toFixed(0)}%</span>` : `<span style="color:#dc2626">▼${Math.abs(vPct).toFixed(0)}%</span>`);
  const pubStr = (pubThis != null && pubPrev != null) ? `발행 <b>${pubThis}</b>(지난주 ${pubPrev}) · ` : '';
  box.innerHTML =
    `<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;">` +
    `<div style="font-weight:700;color:#334155;margin-bottom:4px;">📊 주간 진단 <span style="font-weight:400;color:#94a3b8;font-size:11px;">(이번 주 vs 지난 주)</span></div>` +
    `<div class="az-note" style="margin:0 0 6px;">방문자 ${arrow || '—'} · ${pubStr}새로 빠진 글 <b>${dropped.length}</b> · 순위 하락 <b>${declined}</b></div>` +
    `<ul style="margin:0;padding-left:16px;font-size:12px;color:#475569;line-height:1.6;">${notes.map((n) => `<li>${n}</li>`).join('')}</ul>` +
    `</div>`;
}

async function visitorRefresh(silent = false) {
  try {
    if (!silent) setVisitorStatus('불러오는 중...');
    const { myBlogId } = await getSettings();
    if (!myBlogId) { if (!silent) setVisitorStatus('설정에서 내 블로그 ID부터 등록하세요.', 'err'); return; }
    const counts = await fetchVisitorCounts(myBlogId);
    if (!Object.keys(counts).length) { if (!silent) setVisitorStatus('방문자수를 불러오지 못했어요.', 'err'); return; }
    const hist = await mergeVisitorCounts(counts);
    renderVisitor(hist);
    renderWeeklyDiagnosis(hist);
    if (!silent) setVisitorStatus(`갱신됨 (기록 ${Object.keys(hist).length}일치).`, 'ok');
  } catch (err) {
    console.error(err);
    if (!silent) setVisitorStatus(`실패: ${err.message}`, 'err');
  }
}

$('visitor-refresh').addEventListener('click', () => visitorRefresh(false));
// 로드 시: 저장된 이력 먼저 그리고, 백그라운드로 최신 5일치 병합(이력 촘촘하게).
// 저장된 이력으로 차트 먼저 그리고(즉시), 최신 5일치 병합 후 주간 진단까지 렌더(visitorRefresh 안에서).
getVisitorHist().then((hist) => { renderVisitor(hist); visitorRefresh(true); });


// ── 유입 키워드 → 주제 추천 ───────────────────────────────────
// 어드바이저 실제 유입 검색어(또는 붙여넣기) → 자동완성으로 폭 확인 → Gemini 분석 → 주제/제목/대표검색어.
// 채택한 주제는 chrome.storage의 pending_draft_topic_v1로 초안 탭에 넘긴다(초안 탭이 읽고 지움).
const INFLOW_CACHE_KEY = 'inflow_last_v1';
let inflowData = { keywords: [], referrers: [], period: '', source: '' };
let inflowIdeas = null;
function setInflowStatus(t, cls = '') { const s = $('inflow-status'); if (s) { s.textContent = t; s.className = `status ${cls}`; } }

function renderInflowKeywords() {
  const box = $('inflow-keywords');
  if (!box) return;
  const kws = inflowData.keywords || [];
  if (!kws.length) { box.classList.add('hidden'); $('inflow-wish-row')?.classList.add('hidden'); return; }
  const total = kws.reduce((a, k) => a + (k.cv || 0), 0);
  const top = kws.slice(0, 30);
  box.innerHTML =
    `<div class="az-note" style="margin:0 0 4px;">${esc(inflowData.source)} · ${esc(inflowData.period)} · 검색어 ${kws.length}개${total ? ` · 유입 합계 ${total.toLocaleString()}` : ''}` +
    (inflowData.referrers?.length ? ` · 경로: ${inflowData.referrers.slice(0, 5).map(r => `${esc(r.referrer)}${r.value != null ? ` ${r.value}` : ''}`).join(', ')}` : '') + `</div>` +
    `<div style="display:flex;flex-wrap:wrap;gap:4px;">` +
    top.map(k => `<span style="font-size:12px;border:1px solid #e4e4e7;border-radius:999px;padding:2px 8px;background:#fafafa;">${esc(k.keyword)}${k.cv != null ? ` <b>${k.cv}</b>` : ''}</span>`).join('') +
    (kws.length > top.length ? `<span class="az-note">+${kws.length - top.length}</span>` : '') +
    `</div>`;
  box.classList.remove('hidden');
  $('inflow-wish-row')?.classList.remove('hidden');
}

async function inflowFetch() {
  const btn = $('inflow-fetch');
  try {
    btn.disabled = true;
    const { myBlogId } = await getSettings();
    if (!myBlogId) { setInflowStatus('설정에서 내 블로그 ID부터 등록하세요.', 'err'); return; }
    const interval = $('inflow-interval')?.value || 'month';
    setInflowStatus('어드바이저에서 유입 검색어 읽는 중...');
    const keywords = await fetchInflowKeywords(myBlogId, { interval, limit: 100 });
    if (!keywords.length) { setInflowStatus('유입 검색어가 비어 있어요. 어드바이저 로그인 상태와 기간을 확인하거나 붙여넣기를 쓰세요.', 'err'); return; }
    let referrers = [];
    try { referrers = await fetchInflowReferrers(myBlogId, { interval }); } catch (_) {}
    inflowData = { keywords, referrers, period: interval === 'week' ? '최근 7일' : '최근 30일', source: '크리에이터 어드바이저' };
    inflowIdeas = null; $('inflow-out')?.classList.add('hidden');
    try { await chrome.storage.local.set({ [INFLOW_CACHE_KEY]: { ...inflowData, at: Date.now() } }); } catch (_) {}
    renderInflowKeywords();
    setInflowStatus(`유입 검색어 ${keywords.length}개 가져옴. "주제 추천 받기"를 누르세요.`, 'ok');
  } catch (err) {
    console.error('[inflowFetch]', err);
    setInflowStatus(`가져오기 실패: ${err.message} — "직접 붙여넣기"로 진행할 수 있어요.`, 'err');
    $('inflow-paste-box')?.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
}

function inflowUsePaste() {
  const keywords = parsePastedInflow($('inflow-paste')?.value || '');
  if (!keywords.length) { setInflowStatus('붙여넣은 내용에서 검색어를 찾지 못했어요. 한 줄에 "검색어 숫자" 형태로.', 'err'); return; }
  const interval = $('inflow-interval')?.value || 'month';
  inflowData = { keywords, referrers: [], period: interval === 'week' ? '최근 7일' : '최근 30일', source: '붙여넣기' };
  inflowIdeas = null; $('inflow-out')?.classList.add('hidden');
  renderInflowKeywords();
  setInflowStatus(`검색어 ${keywords.length}개 읽음. "주제 추천 받기"를 누르세요.`, 'ok');
}

async function inflowIdeasRun() {
  const btn = $('inflow-ideas');
  const out = $('inflow-out');
  try {
    btn.disabled = true;
    const { apiKey, myBlogId } = await getSettings();
    if (!apiKey) { setInflowStatus('설정에서 Gemini API 키를 먼저 등록하세요.', 'err'); return; }
    if (!inflowData.keywords?.length) { setInflowStatus('먼저 유입 검색어를 가져오거나 붙여넣으세요.', 'err'); return; }

    // 상위 유입 검색어 8개의 자동완성 — "사람들이 실제로 치는 폭"의 근거.
    setInflowStatus('자동완성으로 검색어 폭 확인 중...');
    const autocomplete = {};
    const seeds = inflowData.keywords.slice(0, 8).map(k => k.keyword);
    for (const q of seeds) {
      autocomplete[q] = await fetchAutocomplete(q);
      await sleep(250);
    }
    let recentTitles = [];
    if (myBlogId) {
      try { recentTitles = (await fetchRecentPosts(myBlogId, 40)).map(p => p.title).filter(Boolean); } catch (_) {}
    }
    setInflowStatus('Gemini가 유입 유형을 분석하고 주제를 뽑는 중... (20~40초)');
    const p = buildInflowTopicIdeas({
      keywords: inflowData.keywords, referrers: inflowData.referrers, recentTitles, autocomplete,
      period: inflowData.period, wish: ($('inflow-wish')?.value || '').trim(),
    });
    const raw = await generate({ apiKey, system: p.system, user: p.user, temperature: 0.4, jsonMode: true });
    let r = null;
    try { r = JSON.parse(raw); } catch (_) { r = null; }
    if (!r || !Array.isArray(r.ideas)) throw new Error('분석 결과를 읽지 못했어요. 다시 시도해보세요.');
    inflowIdeas = r;
    renderInflowIdeas();
    setInflowStatus(`주제 ${r.ideas.length}개 추천 완료.`, 'ok');
  } catch (err) {
    console.error('[inflowIdeas]', err);
    setInflowStatus(`주제 추천 실패: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

function renderInflowIdeas() {
  const out = $('inflow-out');
  const r = inflowIdeas;
  if (!out || !r) return;
  const list = (arr) => (Array.isArray(arr) && arr.length) ? `<ul style="margin:4px 0 0 16px;padding:0;font-size:13px;">${arr.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : '';
  out.innerHTML =
    `<div style="border-left:3px solid #f59e0b;padding:8px 10px;background:#fffbeb;border-radius:4px;font-size:13px;white-space:pre-wrap;">${esc(r.summary || '')}</div>` +
    (Array.isArray(r.types) && r.types.length ?
      `<div style="margin-top:8px;font-weight:600;">유입 유형</div>` +
      `<div style="font-size:13px;">${r.types.map(t => `<div style="padding:3px 0;border-bottom:1px dashed #e4e4e7;"><b>${esc(t.type)}</b> <span style="color:#2563eb;">${esc(t.share || '')}</span> — ${esc((t.examples || []).join(', '))}${t.note ? `<div class="az-note">${esc(t.note)}</div>` : ''}</div>`).join('')}</div>` : '') +
    (r.gaps?.length ? `<div style="margin-top:8px;font-weight:600;">기회 (유입은 있는데 글이 적은 곳)</div>${list(r.gaps)}` : '') +
    (r.overdone?.length ? `<div style="margin-top:8px;font-weight:600;">과잉 (글은 많은데 유입이 없는 곳)</div>${list(r.overdone)}` : '') +
    `<div style="margin-top:10px;font-weight:600;">다음 글 주제 추천</div>` +
    r.ideas.map((it, i) =>
      `<div style="border-left:3px solid #2563eb;padding:8px 10px;margin-top:6px;background:#fafafa;border-radius:4px;">` +
      `<div style="font-weight:600;">${i + 1}. ${esc(it.title || it.topic || '')} <span style="font-size:11px;color:#71717a;font-weight:400;">${esc(it.kind || '')}</span></div>` +
      `<div style="font-size:12px;margin-top:3px;">대표 검색어 <b>${esc(it.primaryKeyword || '')}</b>${it.longTail?.length ? ` + ${esc(it.longTail.join(', '))}` : ''}</div>` +
      (it.why ? `<div class="az-note" style="margin-top:3px;">${esc(it.why)}</div>` : '') +
      (it.evidence ? `<div class="az-note" style="color:#a1a1aa;">근거: ${esc(it.evidence)}</div>` : '') +
      `<div class="az-row" style="margin-top:6px;gap:4px;"><button class="az-btn small" data-inflow-use="${i}" type="button">초안 작성에 쓰기</button><button class="az-btn small" data-inflow-track="${i}" type="button">순위 추적에 추가</button></div>` +
      `</div>`
    ).join('');
  out.classList.remove('hidden');
}

$('inflow-fetch')?.addEventListener('click', inflowFetch);
$('inflow-paste-toggle')?.addEventListener('click', () => $('inflow-paste-box')?.classList.toggle('hidden'));
$('inflow-paste-use')?.addEventListener('click', inflowUsePaste);
$('inflow-ideas')?.addEventListener('click', inflowIdeasRun);
$('inflow-out')?.addEventListener('click', async (e) => {
  const useBtn = e.target.closest('[data-inflow-use]');
  const trackBtn = e.target.closest('[data-inflow-track]');
  if (useBtn) {
    const it = inflowIdeas?.ideas?.[Number(useBtn.dataset.inflowUse)];
    if (!it) return;
    try {
      await chrome.storage.local.set({ pending_draft_topic_v1: { title: it.title, topic: it.topic, primaryKeyword: it.primaryKeyword, longTail: it.longTail || [], at: Date.now() } });
      window.parent?.postMessage({ type: 'hare:showTab', tab: 'draft' }, '*');
      useBtn.textContent = '초안 탭으로 보냈어요';
    } catch (err) { setInflowStatus(`보내기 실패: ${err.message}`, 'err'); }
  } else if (trackBtn) {
    const it = inflowIdeas?.ideas?.[Number(trackBtn.dataset.inflowTrack)];
    if (!it?.primaryKeyword) return;
    try {
      await addRankKeyword(it.primaryKeyword, {});
      trackBtn.textContent = '추적 목록에 추가됨';
      if (typeof renderRankList === 'function') { try { await renderRankList(); } catch (_) {} }
    } catch (err) { setInflowStatus(`추가 실패: ${err.message}`, 'err'); }
  }
});

// 마지막 조회 결과 복원 — 탭 열 때마다 다시 가져오지 않게.
(async () => {
  try {
    const r = await chrome.storage.local.get(INFLOW_CACHE_KEY);
    const c = r[INFLOW_CACHE_KEY];
    if (c?.keywords?.length) { inflowData = { keywords: c.keywords, referrers: c.referrers || [], period: c.period, source: c.source }; renderInflowKeywords(); }
  } catch (_) {}
})();

// ── 주제·협찬 밸런스 (맛집·뷰티·스터디) ─────────────────────────────
// 축 분포 + 협찬 비율·간격. 자동 판정이 틀리면 목록에서 눌러 고친다(BAL_OVERRIDE_KEY에 기억).
const BAL_OVERRIDE_KEY = 'balance_overrides_v1';   // { logNo: { topic?, sponsor? } }
const BAL_AUTO_KEY = 'balance_sponsor_auto_v1';    // { logNo: '감지된 단어' | '' } — 본문 재조회 방지
const TOPIC_COLOR = { '맛집': '#ea580c', '뷰티': '#db2777', '스터디': '#2563eb', '기타': '#a1a1aa' };
let balRows = [];
let balCatMap = {};   // 블로그 카테고리 번호 → 이름 (예전 '카테고리 집중도' 카드를 합친 부분)
function setBalStatus(t, cls = '') { const s = $('bal-status'); if (s) { s.textContent = t; s.className = `status ${cls}`; } }
const normTitle = (t) => String(t || '').replace(/\s+/g, '').toLowerCase();

async function balRun() {
  const btn = $('bal-run');
  try {
    btn.disabled = true;
    const { myBlogId } = await getSettings();
    if (!myBlogId) { setBalStatus('설정에서 내 블로그 ID부터 등록하세요.', 'err'); return; }
    const n = parseInt($('bal-scope').value, 10) || 30;
    setBalStatus('글 목록 가져오는 중...');
    const [posts, catMap] = await Promise.all([fetchAllPostList(myBlogId, { max: n }), fetchCategoryList(myBlogId).catch(() => ({}))]);
    if (!posts.length) { setBalStatus('글을 가져오지 못했어요. 블로그 ID를 확인해주세요.', 'err'); return; }
    const store = await chrome.storage.local.get([BAL_OVERRIDE_KEY, BAL_AUTO_KEY]);
    const over = store[BAL_OVERRIDE_KEY] || {};
    const auto = store[BAL_AUTO_KEY] || {};

    // 초안 탭에서 협찬글로 만든 초안 — 제목이 같으면 협찬으로 본다.
    const sponsorTitles = new Set();
    try {
      for (const d of await listDraftInputs()) {
        if (d.postType !== 'sponsor') continue;
        const t = String(d.final || d.stage1 || '').split('\n')[0];
        if (t.trim()) sponsorTitles.add(normTitle(t));
      }
    } catch (_) {}

    // 본문 읽어 협찬 단어 감지 — 이미 본 글은 캐시. 동시에 4개씩.
    if ($('bal-body').checked) {
      const todo = posts.filter((p) => !(p.logNo in auto));
      let done = 0;
      const worker = async () => {
        while (todo.length) {
          const p = todo.shift();
          try { auto[p.logNo] = detectSponsorText(await fetchPostBody(myBlogId, p.logNo)) || ''; } catch (_) { /* 다음에 다시 */ }
          setBalStatus(`본문 확인 중... ${++done}/${done + todo.length}`);
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      await chrome.storage.local.set({ [BAL_AUTO_KEY]: auto });
    }

    const now = new Date();
    balRows = posts.map((p) => {
      const o = over[p.logNo] || {};
      const autoTopic = classifyTopic(p.title, catMap[p.categoryNo] || '');
      const autoSponsor = !!auto[p.logNo] || sponsorTitles.has(normTitle(p.title));
      return {
        logNo: p.logNo, title: p.title, date: parseAddDate(p.addDate, now), searchYn: p.searchYn, categoryNo: p.categoryNo || '',
        topic: o.topic || autoTopic, topicManual: !!o.topic,
        sponsor: typeof o.sponsor === 'boolean' ? o.sponsor : autoSponsor, sponsorManual: typeof o.sponsor === 'boolean',
        sponsorWhy: auto[p.logNo] || (sponsorTitles.has(normTitle(p.title)) ? '협찬 초안' : ''),
      };
    });
    balCatMap = catMap;
    renderBalance();
    setBalStatus('점검 완료.', 'ok');
  } catch (err) {
    console.error(err);
    setBalStatus(`실패: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

function renderBalance() {
  const rows = balRows;
  const total = rows.length;
  if (!total) return;
  const DAY = 86400000;
  const now = new Date();
  const today0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const cnt = Object.fromEntries(TOPICS.map((t) => [t, 0]));
  for (const r of rows) cnt[r.topic] = (cnt[r.topic] || 0) + 1;
  const pct = (k) => Math.round((cnt[k] / total) * 100);
  const axis = cnt['맛집'] + cnt['뷰티'] + cnt['스터디'];
  const axisPct = Math.round((axis / total) * 100);

  const sp = rows.filter((r) => r.sponsor);
  const spPct = Math.round((sp.length / total) * 100);
  const sp7 = sp.filter((r) => r.date && r.date.getTime() >= today0 - 6 * DAY).length;
  // 최근 30일 안에서 연속 7일 창의 협찬 최대치 — 몰아쓰기 흔적.
  let maxWin = 0, maxWinStart = null;
  const spDates = sp.map((r) => r.date?.getTime()).filter(Boolean).sort((a, b) => a - b);
  for (let i = 0; i < spDates.length; i++) {
    if (spDates[i] < today0 - 30 * DAY) continue;
    const c = spDates.filter((t) => t >= spDates[i] && t < spDates[i] + 7 * DAY).length;
    if (c > maxWin) { maxWin = c; maxWinStart = new Date(spDates[i]); }
  }

  // 다음 글 추천
  const tips = [];
  if (sp7 >= 3) tips.push(`<b style="color:#dc2626">최근 7일 협찬 ${sp7}개</b> — 몰아쓰기 구간이에요. 다음 2~3개는 내돈내산 일반글로 쓰세요.`);
  else if (sp7 === 2) tips.push(`최근 7일 협찬 ${sp7}개 — 다음 글은 일반글이 안전해요.`);
  if (spPct > 50) tips.push(`협찬 비율 ${spPct}% — 절반을 넘었어요. 상업성 신호가 커지니 일반글 비중을 올리세요.`);
  const axes = ['맛집', '뷰티', '스터디'].sort((a, b) => cnt[a] - cnt[b]);
  if (cnt[axes[0]] === 0) tips.push(`최근 ${total}개 중 <b>${axes[0]}</b> 글이 0개예요. 축으로 키우려면 2주에 1개는 쓰세요.`);
  else if (pct(axes[0]) < 15) tips.push(`<b>${axes[0]}</b> 비중이 ${pct(axes[0])}%로 가장 낮아요. 다음 일반글은 ${axes[0]} 쪽을 추천해요.`);
  if (pct('기타') >= 30) tips.push(`세 축 밖의 글(기타)이 ${pct('기타')}%예요. 대표 주제가 흐려지니 줄이거나 세 축 중 하나로 묶을 수 있는지 보세요.`);
  if (!tips.length) tips.push('균형 좋아요. 지금 흐름 유지하세요.');

  const stat = (v, l, color = '') => `<div class="az-stat"><div class="v"${color ? ` style="color:${color}"` : ''}>${v}</div><div class="l">${l}</div></div>`;
  const spColor = (sp7 >= 3 || spPct > 50) ? '#dc2626' : (sp7 === 2 || spPct > 35) ? '#ca8a04' : '#16a34a';
  let html = `<div class="az-summary" style="grid-template-columns:repeat(4,1fr)">` +
    TOPICS.map((t) => stat(`${pct(t)}%`, `${t} ${cnt[t]}개`, TOPIC_COLOR[t])).join('') + `</div>` +
    `<div style="display:flex;height:10px;border-radius:5px;overflow:hidden;margin:8px 0">` +
    TOPICS.map((t) => cnt[t] ? `<div title="${t} ${cnt[t]}" style="width:${(cnt[t] / total) * 100}%;background:${TOPIC_COLOR[t]}"></div>` : '').join('') + `</div>` +
    `<div class="az-note" style="margin:0 0 8px">세 축 합계 <b>${axisPct}%</b> (최근 ${total}개 기준)</div>` +
    `<div class="az-summary" style="grid-template-columns:repeat(3,1fr)">` +
    stat(`${spPct}%`, `협찬 ${sp.length}/${total}`, spColor) +
    stat(sp7, '최근 7일 협찬', sp7 >= 3 ? '#dc2626' : sp7 === 2 ? '#ca8a04' : '#16a34a') +
    stat(maxWin, `30일 내 7일 최대${maxWinStart ? ` (${maxWinStart.getMonth() + 1}/${maxWinStart.getDate()}~)` : ''}`, maxWin >= 3 ? '#dc2626' : '') +
    `</div>` +
    (() => {
      // 검색 비허용 글 — 순위와 무관하게 검색에 아예 안 잡힌다(예전 카테고리 집중도 카드에서 옮김).
      const off = rows.filter((r) => r.searchYn === false);
      return off.length
        ? `<div style="font-weight:700;color:#dc2626;margin:10px 0 2px">⚠ 검색 노출이 꺼진 글 ${off.length}개</div>` +
          `<div class="az-note">글 설정에서 ‘검색 허용’이 꺼져 있어요. 순위와 무관하게 검색에 아예 안 잡혀요.</div>` +
          `<ul class="az-list">${off.map((r) => `<li class="hist-item"><span class="ttl" style="color:#dc2626">${esc(r.title)}</span></li>`).join('')}</ul>`
        : '';
    })() +
    `<div style="font-weight:600;font-size:13px;margin:10px 0 4px">다음 글 추천</div>` +
    `<ul class="az-list">${tips.map((t) => `<li class="hist-item"><span class="ttl">${t}</span></li>`).join('')}</ul>` +
    (() => {
      const cc = {};
      for (const r of rows) cc[r.categoryNo] = (cc[r.categoryNo] || 0) + 1;
      const nameOf = (no) => balCatMap[no] || (no ? `카테고리 ${no}` : '미분류');
      return `<details style="margin-top:10px"><summary style="font-size:13px;font-weight:600;cursor:pointer">블로그 카테고리별 분포 (최근 ${total}개)</summary>${distBars(cc, total, nameOf)}</details>`;
    })() +
    `<div style="font-weight:600;font-size:13px;margin:10px 0 4px">글 목록 <span class="az-note" style="font-weight:400">— 축 배지를 누르면 축이 바뀌고, 협찬 배지를 누르면 협찬/일반이 바뀌어요</span></div>` +
    `<ul class="az-list">` + rows.map((r, i) => {
      const d = r.date ? `${r.date.getMonth() + 1}/${r.date.getDate()}` : '-';
      return `<li class="hist-item" style="display:flex;gap:6px;align-items:center">` +
        `<span style="color:#a1a1aa;font-size:11px;min-width:34px">${d}</span>` +
        `<button type="button" data-bal-topic="${i}" class="az-btn small" style="padding:1px 6px;color:#fff;background:${TOPIC_COLOR[r.topic]};border:none">${r.topic}${r.topicManual ? '·수동' : ''}</button>` +
        `<button type="button" data-bal-sp="${i}" class="az-btn small" title="${esc(r.sponsorWhy ? `감지: ${r.sponsorWhy}` : '')}" style="padding:1px 6px;${r.sponsor ? 'color:#fff;background:#7c3aed;border:none' : ''}">${r.sponsor ? '협찬' : '일반'}${r.sponsorManual ? '·수동' : ''}</button>` +
        `<span class="ttl" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.title)}</span></li>`;
    }).join('') + `</ul>`;
  $('bal-out').innerHTML = html;
  $('bal-out').classList.remove('hidden');
}

async function saveBalOverride(logNo, patch) {
  const cur = (await chrome.storage.local.get(BAL_OVERRIDE_KEY))[BAL_OVERRIDE_KEY] || {};
  cur[logNo] = { ...(cur[logNo] || {}), ...patch };
  await chrome.storage.local.set({ [BAL_OVERRIDE_KEY]: cur });
}
$('bal-out')?.addEventListener('click', async (e) => {
  const tb = e.target.closest('[data-bal-topic]');
  const sb = e.target.closest('[data-bal-sp]');
  if (tb) {
    const r = balRows[+tb.dataset.balTopic];
    r.topic = TOPICS[(TOPICS.indexOf(r.topic) + 1) % TOPICS.length];
    r.topicManual = true;
    await saveBalOverride(r.logNo, { topic: r.topic });
    renderBalance();
  } else if (sb) {
    const r = balRows[+sb.dataset.balSp];
    r.sponsor = !r.sponsor;
    r.sponsorManual = true;
    await saveBalOverride(r.logNo, { sponsor: r.sponsor });
    renderBalance();
  }
});
$('bal-run')?.addEventListener('click', balRun);

// ── 시즌 키워드 캘린더 ──────────────────────────────────────────
function setSeasonStatus(t, cls = '') { const s = $('season-status'); if (s) { s.textContent = t; s.className = `status ${cls}`; } }
let seasonAc = {};   // { 검색어: [자동완성...] }
function renderSeason() {
  const box = $('season-out');
  if (!box) return;
  const region = ($('season-region')?.value || '').trim();
  const items = upcomingSeasons(new Date(), 6);
  const md = (d) => `${d.getMonth() + 1}/${d.getDate()}`;
  const byCat = { '맛집': [], '뷰티': [], '스터디': [] };
  for (const it of items) (byCat[it.cat] ||= []).push(it);
  box.innerHTML = Object.entries(byCat).map(([cat, list]) => !list.length ? '' :
    `<div style="font-weight:600;font-size:13px;margin:8px 0 4px;color:${TOPIC_COLOR[cat]}">${cat}</div>` +
    list.map((it) => {
      const when = it.active ? `<b style="color:#16a34a">지금 시즌</b> (~${md(it.end)})`
        : it.late ? `<b style="color:#dc2626">서둘러요</b> — ${md(it.start)} 시작`
        : `${md(it.writeBy)}까지 발행 권장 (${md(it.start)} 시작)`;
      const chips = it.keywords.map((k) => {
        const q = region ? `${region} ${k}` : k;
        const ac = seasonAc[q];
        const badge = ac ? (ac.length ? ` <span style="color:#16a34a">●${ac.length}</span>` : ' <span style="color:#a1a1aa">○</span>') : '';
        return `<button type="button" class="az-btn small" data-season-copy="${esc(q)}" title="${esc(ac?.length ? `자동완성: ${ac.slice(0, 5).join(' / ')}` : '')}" style="padding:2px 8px">${esc(q)}${badge}</button>`;
      }).join(' ');
      return `<div style="border-left:3px solid ${TOPIC_COLOR[cat]};padding:6px 8px;margin-bottom:6px;background:#fafafa;border-radius:4px">` +
        `<div style="font-size:13px"><b>${esc(it.topic)}</b> · <span class="az-note" style="margin:0">${when}</span></div>` +
        `<div class="az-note" style="margin:2px 0 4px">${esc(it.tip)}</div><div style="display:flex;flex-wrap:wrap;gap:4px">${chips}</div></div>`;
    }).join('')).join('') || '<div class="az-note">6주 안에 오는 시즌 주제가 없어요.</div>';
}
$('season-out')?.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-season-copy]');
  if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.seasonCopy); setSeasonStatus(`복사했어요: ${b.dataset.seasonCopy}`, 'ok'); }
  catch (_) { setSeasonStatus('복사 실패 — 직접 선택해 복사하세요.', 'err'); }
});
$('season-region')?.addEventListener('input', renderSeason);
// 자동완성에 뜨는 검색어 = 사람들이 실제로 치는 조합. ●숫자 = 자동완성 개수(많을수록 검색이 있다), ○ = 없음(너무 좁음).
$('season-ac')?.addEventListener('click', async () => {
  const btn = $('season-ac');
  const region = ($('season-region')?.value || '').trim();
  const qs = [...new Set(upcomingSeasons(new Date(), 6).flatMap((it) => it.keywords.map((k) => region ? `${region} ${k}` : k)))];
  try {
    btn.disabled = true;
    let i = 0;
    for (const q of qs) {
      setSeasonStatus(`자동완성 확인 중... ${++i}/${qs.length}`);
      try { seasonAc[q] = await fetchAutocomplete(q); } catch (_) { seasonAc[q] = []; }
      renderSeason();
    }
    setSeasonStatus('●숫자 = 자동완성에 뜨는 개수(검색하는 사람이 있다는 뜻), ○ = 자동완성 없음(너무 좁을 수 있음). 칩에 마우스를 올리면 자동완성이 보여요.', 'ok');
  } finally { btn.disabled = false; }
});
renderSeason();

// ── 초안 개편 효과 — 노출률 전후 비교 ────────────────────────────
// 9/12 초안 구조 5가지를 동시에 바꾼 뒤 효과 미검증 상태였다. 추측으로 프롬프트를 또 손대기 전에
// "기준일 전/후 발행 글의 노출률"을 노출 일괄 점검 최신 스냅샷으로 비교한다. 협찬 몰아쓰기(발행시점 노출제한)가
// 섞이면 판단이 흐려지니 협찬/일반으로도 나눈다(협찬 판정은 밸런스 카드와 같은 저장값).
function setEffStatus(t, cls = '') { const s = $('eff-status'); if (s) { s.textContent = t; s.className = `status ${cls}`; } }
async function effRun() {
  const btn = $('eff-run');
  try {
    btn.disabled = true;
    const { myBlogId } = await getSettings();
    if (!myBlogId) { setEffStatus('설정에서 내 블로그 ID부터 등록하세요.', 'err'); return; }
    const snaps = await getExposureSnaps();
    const snap = snaps[snaps.length - 1];
    if (!snap) { setEffStatus('노출 일괄 점검 결과가 없어요. 위 카드에서 범위 "전체"로 먼저 점검해주세요.', 'err'); return; }
    const cutoff = new Date(($('eff-cutoff').value || '2026-09-12') + 'T00:00:00');
    setEffStatus('글 목록(발행일) 가져오는 중...');
    const posts = await fetchAllPostList(myBlogId, { max: 300 });
    const snapAt = new Date(snap.at);
    const store = await chrome.storage.local.get([BAL_OVERRIDE_KEY, BAL_AUTO_KEY]);
    const over = store[BAL_OVERRIDE_KEY] || {}, auto = store[BAL_AUTO_KEY] || {};
    const DAY = 86400000;
    const rows = [];
    let young = 0, noDate = 0;
    for (const p of posts) {
      const r = snap.byLogNo?.[p.logNo];
      if (!r || (r.status !== 'exposed' && r.status !== 'notfound')) continue;
      const d = parseAddDate(p.addDate, new Date());   // '3일 전' 같은 상대 표기는 지금 기준
      if (!d) { noDate++; continue; }
      if (snapAt - d < 14 * DAY) { young++; continue; }
      const o = over[p.logNo] || {};
      const sponsor = typeof o.sponsor === 'boolean' ? o.sponsor : (p.logNo in auto ? !!auto[p.logNo] : null);
      rows.push({ date: d, exposed: r.status === 'exposed', sponsor, title: p.title });
    }
    if (!rows.length) { setEffStatus('비교할 글이 없어요. 점검 범위를 "전체"로 다시 점검해주세요.', 'err'); return; }

    const rate = (list) => list.length ? Math.round(list.filter((r) => r.exposed).length / list.length * 100) : null;
    const before = rows.filter((r) => r.date < cutoff), after = rows.filter((r) => r.date >= cutoff);
    const seg = (list, sp) => list.filter((r) => r.sponsor === sp);
    const cell = (list) => list.length ? `<b>${rate(list)}%</b> <span class="az-note" style="margin:0">(${list.filter((r) => r.exposed).length}/${list.length})</span>` : '<span class="az-note" style="margin:0">-</span>';
    const known = rows.some((r) => r.sponsor !== null);

    // 월별
    const byMonth = {};
    for (const r of rows) { const k = `${r.date.getFullYear()}-${String(r.date.getMonth() + 1).padStart(2, '0')}`; (byMonth[k] ||= []).push(r); }
    const months = Object.keys(byMonth).sort();

    const rb = rate(before), ra = rate(after);
    let verdict;
    if (before.length < 8 || after.length < 8) verdict = `표본이 적어요(전 ${before.length}개 / 후 ${after.length}개). 범위를 "전체"로 점검하면 더 정확해져요.`;
    else if (ra - rb >= 10) verdict = `개편 후 노출률이 ${ra - rb}%p 높아요. 개편이 노출에는 도움이 된 쪽으로 보여요.`;
    else if (rb - ra >= 10) verdict = `개편 후 노출률이 ${rb - ra}%p 낮아요. 협찬 비중·발행 시기 차이도 같이 보고, 되돌릴 항목을 검토할 만해요.`;
    else verdict = `전후 차이가 ${Math.abs(ra - rb)}%p로 크지 않아요. 노출(누락)보다는 클릭·체류 쪽을 봐야 할 수 있어요.`;

    let html = `<div class="az-summary" style="grid-template-columns:1fr 1fr">` +
      `<div class="az-stat"><div class="v">${rb ?? '-'}%</div><div class="l">개편 전 노출률 (${before.length}개)</div></div>` +
      `<div class="az-stat"><div class="v" style="color:${ra != null && rb != null ? (ra >= rb ? '#16a34a' : '#dc2626') : ''}">${ra ?? '-'}%</div><div class="l">개편 후 노출률 (${after.length}개)</div></div></div>` +
      `<div class="az-note" style="margin:8px 0"><b>${verdict}</b></div>`;
    if (known) {
      html += `<table style="width:100%;font-size:12px;border-collapse:collapse;margin-bottom:8px"><tr style="color:#71717a"><th style="text-align:left">구분</th><th>개편 전</th><th>개편 후</th></tr>` +
        `<tr><td>일반글</td><td style="text-align:center">${cell(seg(before, false))}</td><td style="text-align:center">${cell(seg(after, false))}</td></tr>` +
        `<tr><td>협찬글</td><td style="text-align:center">${cell(seg(before, true))}</td><td style="text-align:center">${cell(seg(after, true))}</td></tr></table>` +
        `<div class="az-note">협찬 구분은 주제·협찬 밸런스 카드에서 점검·보정한 값이에요(안 본 글은 빠짐).</div>`;
    } else {
      html += `<div class="az-note">주제·협찬 밸런스 카드에서 "점검"을 한 번 돌리면 협찬/일반으로도 나눠 보여줘요.</div>`;
    }
    html += `<div style="font-weight:600;font-size:13px;margin:10px 0 4px">발행 월별 노출률</div>` +
      months.map((k) => {
        const list = byMonth[k], v = rate(list);
        const isAfter = new Date(k + '-01T00:00:00') >= new Date(cutoff.getFullYear(), cutoff.getMonth(), 1);
        return `<div style="display:flex;align-items:center;gap:6px;font-size:12px;margin:2px 0">` +
          `<span style="width:58px;color:${isAfter ? '#18181b' : '#71717a'}">${k}</span>` +
          `<div style="flex:1;background:#f4f4f5;border-radius:4px;height:10px"><div style="width:${v}%;height:10px;border-radius:4px;background:${v >= 70 ? '#16a34a' : v >= 40 ? '#ca8a04' : '#dc2626'}"></div></div>` +
          `<span style="width:92px;text-align:right">${v}% (${list.filter((r) => r.exposed).length}/${list.length})</span></div>`;
      }).join('') +
      `<div class="az-note" style="margin-top:8px">기준: ${snapAt.getMonth() + 1}/${snapAt.getDate()} 노출 점검 결과 · 발행 14일 미만 ${young}개 제외${noDate ? ` · 발행일 모름 ${noDate}개 제외` : ''}. 오래된 글은 시간이 지나며 밀려날 수 있어 개편 전 노출률이 실제보다 낮게 나올 수 있어요.</div>`;
    $('eff-out').innerHTML = html;
    $('eff-out').classList.remove('hidden');
    setEffStatus('비교 완료.', 'ok');
  } catch (err) {
    console.error(err);
    setEffStatus(`실패: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}
$('eff-run')?.addEventListener('click', effRun);

