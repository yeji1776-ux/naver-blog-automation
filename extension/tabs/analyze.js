import { getSettings, listDraftInputs, getDraftInput, listAnalyses, saveAnalysis, deleteAnalysis, clearAnalyses, getAnalysis } from '../lib/settings.js';
import { generate } from '../lib/gemini.js';
import { buildPostAnalysis, parseAnalysisJson, detectCliches, buildDraftRevision, stripMarkdown } from '../lib/prompts.js';
import { extractBodyFromHtml, fetchRecentPosts, fetchAllPostList } from '../lib/naver-scrape.js';

const $ = (id) => document.getElementById(id);
function setStatus(t, cls = '') { const s = $('az-status'); s.textContent = t; s.className = `status ${cls}`; }
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// ── 입력 모드 ────────────────────────────────────────────────
let mode = 'text';
let lastGemini = null;      // 마지막 분석 결과(개선안 적용용)
let lastFullText = '';      // 마지막 분석 대상 전체 텍스트(제목+본문)
let avoidExpressions = [];  // 개선안 적용으로 이미 바꿔 없앤 표현 — 다음 분석에서 되돌림 제안 방지(핑퐁 차단)
function setMode(m) {
  mode = m;
  $('mode-text').classList.toggle('active', m === 'text');
  $('mode-url').classList.toggle('active', m === 'url');
  $('pane-text').classList.toggle('hidden', m !== 'text');
  $('pane-url').classList.toggle('hidden', m !== 'url');
}
$('mode-text').addEventListener('click', () => setMode('text'));
$('mode-url').addEventListener('click', () => setMode('url'));

// ── 초안 목록 채우기 ─────────────────────────────────────────
async function renderDraftPicker() {
  let list = [];
  try { list = await listDraftInputs(); } catch (_) {}
  const sel = $('az-draft-pick');
  const cur = sel.value;
  const opts = ['<option value="">초안 목록에서 선택…</option>'];
  for (const d of list) {
    const dt = d.savedAt ? new Date(d.savedAt) : null;
    const date = dt ? `${dt.getMonth() + 1}/${dt.getDate()}` : '';
    const name = (d.name || d.topic || '제목 없음');
    opts.push(`<option value="${esc(d.id)}">${esc(name)}${date ? ` (${date})` : ''}</option>`);
  }
  sel.innerHTML = opts.join('');
  if (cur) sel.value = cur;
}

// ── 초안 불러오기 — 목록에서 고른 초안 우선, 없으면 최근/저장된 최신 ──
async function loadDraft(which) {
  let text = '';
  let src = '';
  // 0순위: 목록에서 선택한 초안
  const pickedId = $('az-draft-pick')?.value;
  if (pickedId) {
    const d = await getDraftInput(pickedId);
    if (d && d[which]) { text = d[which]; src = (d.name || '선택') + ' '; }
    else { setStatus(`이 초안에 ${which === 'final' ? '2차' : '1차'} 결과가 없어요. 초안 작성 탭에서 먼저 생성하세요.`, 'err'); return; }
  }
  // 1순위: 초안 작성 탭이 방금 생성/수정한 최근 초안
  if (!text) {
    try {
      const got = await chrome.storage.local.get('hare:lastDrafts');
      const d = got && got['hare:lastDrafts'];
      if (d && d[which]) { text = d[which]; src = '최근 '; }
    } catch (_) {}
  }
  // 2순위(폴백): 저장된 초안 목록의 가장 최근 항목
  if (!text) {
    try {
      const list = await listDraftInputs();
      const latest = (list || []).slice().sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))[0];
      if (latest && latest[which]) { text = latest[which]; src = '저장된 '; }
    } catch (_) {}
  }
  if (!text) {
    setStatus('불러올 초안이 없어요. 초안 작성 탭에서 초안을 생성하거나 저장해 주세요.', 'err');
    return;
  }
  setMode('text');
  $('az-text').value = text;
  avoidExpressions = [];
  setStatus(`${src}${which === 'final' ? '2차' : '1차'} 초안을 불러왔어요.`, 'ok');
}
$('load-final').addEventListener('click', () => loadDraft('final'));
$('load-stage1').addEventListener('click', () => loadDraft('stage1'));
// 드롭다운 열 때마다 최신 목록으로 갱신(초안 탭에서 추가/삭제됐을 수 있음)
$('az-draft-pick').addEventListener('mousedown', renderDraftPicker);

// ── URL 모드: 네이버 글 가져오기 ──────────────────────────────
const PV = (b, l) => `https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(b)}&logNo=${encodeURIComponent(l)}`;
const ASSET_HOSTS = ['pstatic.net', 'naver.net', 'gstatic.com', 'googleapis.com', 'google-analytics', 'doubleclick'];

function parseNaverPost(url) {
  url = (url || '').trim();
  const b = url.match(/[?&]blogId=([^&]+)/i);
  const l = url.match(/[?&]logNo=(\d+)/i);
  if (b && l) return { blogId: decodeURIComponent(b[1]), logNo: l[1] };
  const m = url.match(/(?:m\.)?blog\.naver\.com\/([^/?#]+)\/(\d+)/i);
  if (m) return { blogId: decodeURIComponent(m[1]), logNo: m[2] };
  return null;
}
function decodeEntities(s) { if (!s) return ''; const t = document.createElement('textarea'); t.innerHTML = s; return t.value; }

async function fetchFromUrl(url) {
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

// ── 노출 여부: 네이버 "통합검색"에 이 글이 잡히는지 조회 ──────────
// 블로그 탭(where=m_blog)은 누락 글도 잡아 부정확 → 통합검색 기준으로 판정한다.
// 누락(저품질/제외)된 글은 제목을 그대로 검색해도 통합검색에 안 뜬다.
// 제목 → (없으면) 본문 고유 문장 순으로 조회, 결과 HTML에 이 글 logNo가 있으면 노출. 참고용.
// 정확일치 검색: 제목을 그대로 ""로 감싸 검색하면 누락 글은 안 뜬다(가장 정확).
const exact = (t) => `"${String(t || '').trim()}"`;
// 사용자가 직접 보는 검색과 동일하게 "블로그 탭"으로 본다.
// - 열기용(데스크탑 블로그 탭): 사용자가 눈으로 확인하는 화면
function blogSearchOpenUrl(q) {
  return `https://search.naver.com/search.naver?ssc=tab.blog.all&query=${encodeURIComponent(q)}`;
}
// - 판독용(모바일 블로그 탭): 결과가 정적 HTML에 들어있어 fetch로 읽을 수 있음
function blogSearchFetchUrl(q) {
  return `https://m.search.naver.com/search.naver?where=m_blog&query=${encodeURIComponent(q)}`;
}

async function checkExposure({ blogId, logNo, title, body }) {
  const queries = [];
  if (title) queries.push(exact(title));
  const sent = (body || '').split(/[.!?\n]/).map((s) => s.trim()).filter((s) => s.length >= 14 && s.length <= 45)[0];
  if (sent && sent !== title) queries.push(exact(sent));
  if (!queries.length) return 'error';
  const ln = String(logNo);
  const bid = String(blogId);
  let anyOk = false;
  for (const q of queries) {
    // 데스크탑 블로그 탭 우선(사용자가 보는 화면과 동일·정적 렌더), 실패 시 모바일 폴백.
    for (const url of [blogSearchOpenUrl(q), blogSearchFetchUrl(q)]) {
      try {
        const res = await fetch(url, { credentials: 'omit' });
        if (!res.ok) continue;
        anyOk = true;
        const html = await res.text();
        const linkHit = html.includes(`/${bid}/${ln}`) || html.includes(`%2F${bid}%2F${ln}`) || html.includes(`logNo=${ln}`);
        // 링크 패턴이 안 잡혀도, 결과에 이 블로그(blogId)와 이 글(logNo)이 함께 등장하면 노출로 본다.
        const coHit = html.includes(bid) && html.includes(ln);
        if (linkHit || coHit) return 'exposed';
      } catch (_) { /* 다음 URL/질의 시도 */ }
    }
  }
  return anyOk ? 'notfound' : 'error';
}

// ── 로컬 분석 ────────────────────────────────────────────────
const CLOSING_A = '오늘도 읽어주셔서 감사합니다';
const CLOSING_B = '다른 카테고리도 살포시';
function emojiCount(s) { return (s.match(/\p{Extended_Pictographic}/gu) || []).length; }
function isInternal(u) {
  try { const h = new URL(u).hostname; return /(^|\.)naver\.com$/i.test(h) || /naver\.me/i.test(u); }
  catch (_) { return /naver\.(com|me)/i.test(u); }
}
function extractTextLinks(text) { return [...new Set((text.match(/https?:\/\/[^\s)<>"]+/g) || []))]; }

function analyzeLocal({ title, body, links }) {
  const full = `${title}\n${body}`;
  const noSpace = (body || '').replace(/\s/g, '').length;
  const titleLen = (title || '').length;
  const emojis = emojiCount(full);
  const hashtags = full.match(/#[^\s#]+/g) || [];
  const firstHash = hashtags[0] || '';
  const has3line = /3\s*줄\s*요약/.test(full);
  const hasInfobox = /(방문\s*정보|기본\s*정보|한눈에\s*보기)/.test(full);
  const hasClosing = full.includes(CLOSING_A) && full.includes(CLOSING_B);
  const hashtagOk = firstHash.replace(/^#/, '') === '하레테이블';
  const cliches = detectCliches(full);
  const linkInfo = (links || []).map((u) => ({ url: u, internal: isInternal(u) }));
  const extCount = linkInfo.filter((l) => !l.internal).length;
  return { titleLen, noSpace, emojis, firstHash, has3line, hasInfobox, hasClosing, hashtagOk, cliches, linkInfo, extCount, intCount: linkInfo.length - extCount };
}

function diag(label, val, state, desc) {
  return `<div class="diag ${state}"><div class="top"><span>${esc(label)}</span><span class="val">${esc(val)}</span></div><div class="desc">${esc(desc)}</div></div>`;
}

function renderLocal(a) {
  const ex = $('st-expose');
  ex.style.fontSize = '15px';
  ex.style.color = '#71717a';
  ex.textContent = mode === 'url' ? '확인 중…' : '발행 전';
  $('st-chars').textContent = a.noSpace.toLocaleString();

  const titleOk = a.titleLen >= 10 && a.titleLen <= 60;
  const cs = a.noSpace;
  const dg = [
    diag('제목 길이', `${a.titleLen}자`, titleOk ? 'pass' : 'warn',
      titleOk ? '제목 길이가 적절해요.' : (a.titleLen < 10 ? '제목이 너무 짧아요.' : '제목이 다소 길어요(40자 내외 권장).')),
    diag('글자수', `${cs.toLocaleString()}자`, cs >= 1500 ? 'pass' : (cs >= 1000 ? 'warn' : 'fail'),
      cs >= 1500 ? '글자수가 충분해요.' : (cs >= 1000 ? '1,500자 이상이면 더 좋아요.' : '글자수가 부족해요(1,000자 이상 권장).')),
    diag('이모티콘', `${a.emojis}개`, a.emojis <= 3 ? 'pass' : 'warn',
      a.emojis <= 3 ? '적절해요(하레 원칙 3회 이내).' : '이모티콘이 많아요(도입·중간·마무리 3회 권장).'),
    diag('외부 링크', `${a.extCount}개`, a.extCount === 0 ? 'pass' : 'fail',
      a.extCount === 0 ? '외부 링크가 없어요.' : '외부 링크는 네이버 SEO에 불리해요.'),
    diag('클리셰', `${a.cliches.length}개`, a.cliches.length === 0 ? 'pass' : 'warn',
      a.cliches.length === 0 ? '상투구가 없어요.' : '유사문서 위험 표현이 있어요.'),
  ];
  $('diag-grid').innerHTML = dg.join('');

  const hg = [
    diag('정보 박스', a.hasInfobox ? '있음' : '없음', a.hasInfobox ? 'pass' : 'warn',
      a.hasInfobox ? '방문/기본 정보 박스 확인.' : '주소·가격·주차 등 정보 박스를 넣어보세요.'),
    diag('3줄 요약', a.has3line ? '있음' : '없음', a.has3line ? 'pass' : 'warn',
      a.has3line ? '3줄 요약 확인.' : '마무리 전 3줄 요약을 넣어주세요.'),
    diag('마무리 멘트', a.hasClosing ? '있음' : '없음', a.hasClosing ? 'pass' : 'warn',
      a.hasClosing ? '고정 마무리 멘트 확인.' : '고정 마무리 멘트가 빠졌어요.'),
    diag('해시태그', a.firstHash || '없음', a.hashtagOk ? 'pass' : 'warn',
      a.hashtagOk ? '#하레테이블이 맨 앞이에요.' : '#하레테이블을 맨 앞에 두세요.'),
  ];
  $('hare-grid').innerHTML = hg.join('');

  if (a.cliches.length) {
    $('card-cliche').classList.remove('hidden');
    $('cliche-chips').innerHTML = a.cliches.map((c) => `<span class="chip warn">${esc(c)}</span>`).join('');
  } else $('card-cliche').classList.add('hidden');

  $('link-count').textContent = a.linkInfo.length;
  $('link-int').textContent = a.intCount;
  $('link-ext').textContent = a.extCount;
  $('link-list').innerHTML = a.linkInfo.length
    ? a.linkInfo.map((l) => `<li><span class="tag ${l.internal ? 'int' : 'ext'}">${l.internal ? '내부' : '외부'}</span>${esc(l.url)}</li>`).join('')
    : '<li style="color:#a1a1aa;">링크 없음</li>';
}

function hideGeminiCards() {
  ['card-nouns', 'card-keywords', 'card-ai', 'card-fix', 'card-policy'].forEach((id) => $(id).classList.add('hidden'));
}

function renderGemini(r) {
  const nouns = Array.isArray(r.topNouns) ? r.topNouns : [];
  if (nouns.length) {
    $('card-nouns').classList.remove('hidden');
    $('noun-chips').innerHTML = nouns.map((n) => `<span class="chip">${esc(n.word)}<b>${esc(n.count)}</b></span>`).join('');
  }
  const keys = Array.isArray(r.coreKeywords) ? r.coreKeywords : [];
  const missing = (r.titleKeywordsInBody && Array.isArray(r.titleKeywordsInBody.missing)) ? r.titleKeywordsInBody.missing : [];
  const over = Array.isArray(r.overusedKeywords) ? r.overusedKeywords : [];
  if (keys.length || missing.length || over.length) {
    $('card-keywords').classList.remove('hidden');
    $('key-chips').innerHTML = keys.length ? keys.map((k) => `<span class="chip key">${esc(k)}</span>`).join('') : '<span class="az-note">—</span>';
    $('missing-chips').innerHTML = missing.length ? missing.map((k) => `<span class="chip warn">${esc(k)}</span>`).join('') : '<span class="az-note">없음 (제목 키워드가 본문에 잘 반영됨)</span>';
    $('overused-chips').innerHTML = over.length ? over.map((o) => `<span class="chip warn">${esc(o.word)}<b>${esc(o.count || '')}</b></span>`).join('') : '<span class="az-note">없음</span>';
  }
  // ── AI 브리핑 적합도 카드 ──
  const score = Number.isFinite(r.aiBriefingScore) ? r.aiBriefingScore : null;
  const checks = Array.isArray(r.aiBriefingChecks) ? r.aiBriefingChecks : [];
  const firstLines = typeof r.firstLinesRewrite === 'string' ? r.firstLinesRewrite.trim() : '';
  if (score !== null || checks.length || firstLines) {
    $('card-ai').classList.remove('hidden');
    if (score !== null) {
      const sb = $('ai-score');
      sb.textContent = `${score}점`;
      const col = score >= 70 ? ['#dcfce7', '#15803d'] : (score >= 40 ? ['#fef9c3', '#a16207'] : ['#fee2e2', '#b91c1c']);
      sb.style.background = col[0]; sb.style.color = col[1];
    } else { $('ai-score').textContent = ''; }
    $('ai-checks').innerHTML = checks.map((c) =>
      diag(c.label || '', c.ok ? '충족' : '부족', c.ok ? 'pass' : 'warn', c.note || '')).join('');
    $('ai-firstlines-wrap').classList.toggle('hidden', !firstLines);
    $('ai-firstlines').textContent = firstLines;
  }

  // ── 개선안 카드 (이렇게 바꿔보세요) ──
  const titles = Array.isArray(r.titleSuggestions) ? r.titleSuggestions : [];
  const fixes = Array.isArray(r.clicheFixes) ? r.clicheFixes.filter((f) => f && f.from && f.to) : [];
  const missingInfo = Array.isArray(r.missingInfo) ? r.missingInfo : [];
  const actions = Array.isArray(r.actionItems) ? r.actionItems : [];

  if (titles.length || fixes.length || missingInfo.length || actions.length) {
    $('card-fix').classList.remove('hidden');

    $('fix-titles-wrap').classList.toggle('hidden', !titles.length);
    $('fix-titles').innerHTML = titles.map((t) => `<li>${esc(t)}</li>`).join('');

    $('fix-cliche-wrap').classList.toggle('hidden', !fixes.length);
    $('fix-cliches').innerHTML = fixes.map((f) =>
      `<li><span class="fix-from">${esc(f.from)}</span><span class="fix-arrow">→</span><span class="fix-to">${esc(f.to)}</span></li>`).join('');

    $('fix-missing-wrap').classList.toggle('hidden', !missingInfo.length);
    $('fix-missing').innerHTML = missingInfo.map((m) => `<span class="chip warn">${esc(m)}</span>`).join('');

    $('fix-actions-wrap').classList.toggle('hidden', !actions.length);
    $('fix-actions').innerHTML = actions.map((a) => `<li>${esc(a)}</li>`).join('');
  }

  // ── 운영정책 점검 카드 ──
  const policy = Array.isArray(r.policyRisks)
    ? r.policyRisks.filter((p) => p && (p.issue || p.quote)) : [];
  if (policy.length) {
    $('card-policy').classList.remove('hidden');
    $('policy-list').innerHTML = policy.map((p) => {
      const quote = p.quote ? `<span class="fix-from">${esc(p.quote)}</span>` : '';
      const fix = p.fix ? `<div class="az-note" style="margin-top:2px;">→ ${esc(p.fix)}</div>` : '';
      return `<li><b>${esc(p.issue || '주의')}</b> ${quote}${fix}</li>`;
    }).join('');
  }
}

// ── 실행 ─────────────────────────────────────────────────────
async function run() {
  try {
    $('az-run').disabled = true;
    hideGeminiCards();
    let data;
    if (mode === 'url') {
      setStatus('글 불러오는 중...');
      data = await fetchFromUrl($('az-url').value);
    } else {
      const text = $('az-text').value.trim();
      if (!text) { setStatus('분석할 초안을 입력하세요.', 'err'); return; }
      const lines = text.split('\n');
      const title = (lines.shift() || '').trim();
      const body = lines.join('\n').trim();
      data = { title, body, links: extractTextLinks(text) };
    }

    lastFullText = `${data.title || ''}\n\n${data.body || ''}`.trim();
    lastGemini = null;
    const local = analyzeLocal(data);
    renderLocal(local);
    $('az-results').classList.remove('hidden');

    // 노출 여부: 발행 URL 모드에서만 (발행된 글이어야 검색에 잡힘)
    let exposure = null;
    if (mode === 'url' && data.blogId && data.logNo) {
      setStatus('노출 여부 확인 중...');
      try { exposure = await checkExposure(data); } catch (_) { exposure = 'error'; }
      applyExposure(exposure);
    }

    let gemini = null;
    if ($('az-use-gemini').checked) {
      const { apiKey } = await getSettings();
      if (!apiKey) { setStatus('로컬 분석 완료. (Gemini 분석은 설정에서 API 키 등록 후 가능)', 'warn'); }
      else {
        setStatus('Gemini 분석·개선안 생성 중...');
        const p = buildPostAnalysis({ title: data.title, body: data.body, cliches: local.cliches, avoid: avoidExpressions });
        let raw = '';
        try {
          // JSON 강제 + thinking 끄기 — 응답 빠르고 파싱 안정적으로.
          raw = await generate({ apiKey, system: p.system, user: p.user, temperature: 0.2, jsonMode: true, disableThinking: true });
        } catch (gerr) {
          console.error('[analyze] Gemini 호출 실패:', gerr);
          setStatus(`로컬 분석 완료. Gemini 분석 실패: ${gerr.message}`, 'err');
          await saveAnalysisRecord(data, local, null, exposure);
          return;
        }
        gemini = parseAnalysisJson(raw);
        lastGemini = gemini;
        if (gemini) { renderGemini(gemini); setStatus('분석 완료', 'ok'); }
        else {
          console.warn('[analyze] JSON 파싱 실패 — 원문:', raw);
          setStatus('로컬 분석 완료. (Gemini 응답 파싱 실패 — 다시 시도해보세요)', 'warn');
        }
      }
    } else {
      setStatus('분석 완료 (로컬)', 'ok');
    }

    // 기록 저장
    await saveAnalysisRecord(data, local, gemini, exposure);
  } catch (err) {
    console.error(err);
    setStatus(`실패: ${err.message}`, 'err');
  } finally {
    $('az-run').disabled = false;
  }
}
$('az-run').addEventListener('click', run);

// ── 개선안 적용해 다시 쓰기 ───────────────────────────────────
async function applyFix() {
  const btn = $('apply-fix');
  const label = btn.textContent;
  const flash = (msg) => { btn.textContent = msg; };
  if (!lastGemini) { flash('먼저 분석 실행 필요'); setStatus('먼저 Gemini 분석을 실행하세요(개선안이 있어야 적용 가능).', 'err'); setTimeout(() => { btn.textContent = label; }, 2500); return; }
  if (!lastFullText) { flash('적용할 초안 없음'); setStatus('적용할 초안이 없어요(URL 분석본은 재작성 불가).', 'err'); setTimeout(() => { btn.textContent = label; }, 2500); return; }
  const { apiKey } = await getSettings();
  if (!apiKey) { flash('API 키 필요'); setStatus('설정에서 Gemini API 키를 먼저 등록하세요.', 'err'); setTimeout(() => { btn.textContent = label; }, 2500); return; }
  try {
    btn.disabled = true;
    flash('적용 중… (10초 내외)');
    setStatus('개선안을 적용해 다시 쓰는 중...');
    const p = buildDraftRevision({ draft: lastFullText, analysis: lastGemini });
    const raw = await generate({ apiKey, system: p.system, user: p.user, temperature: 0.4 });
    const revised = stripMarkdown(raw);
    // 이번에 '클리셰라 버린' from 표현들을 기억 → 다음 분석이 그걸 다시 대체안으로 제안(되돌림)하지 못하게.
    const droppedFroms = (Array.isArray(lastGemini.clicheFixes) ? lastGemini.clicheFixes : [])
      .map((f) => f && f.from).filter(Boolean);
    avoidExpressions = [...new Set([...avoidExpressions, ...droppedFroms])].slice(-40);
    setMode('text');
    $('az-text').value = revised;
    // 교정본을 새 기준으로 삼고, 방금 쓴 분석(원본 기준)은 무효화한다.
    // 이렇게 안 하면 '개선안 적용'을 또 눌렀을 때 원본+옛 분석으로 교정본을 덮어써(이전 글로 되돌림) 버린다.
    lastFullText = revised;
    lastGemini = null;
    hideGeminiCards();
    $('az-text').scrollIntoView({ behavior: 'smooth', block: 'center' });
    flash('✓ 적용됨 (위 입력칸 확인)');
    setStatus('개선안 적용 완료 — 위 입력칸에 교정본이 들어갔어요. 더 다듬으려면 "분석하기"를 다시 눌러 새 개선안을 받으세요.', 'ok');
    setTimeout(() => { btn.textContent = label; }, 3000);
  } catch (err) {
    console.error('[applyFix]', err);
    flash('실패 — 다시 시도');
    setStatus(`개선안 적용 실패: ${err.message}`, 'err');
    setTimeout(() => { btn.textContent = label; }, 3000);
  } finally {
    btn.disabled = false;
  }
}
$('apply-fix').addEventListener('click', applyFix);

// 교정본 복사 — '개선안 적용해 다시 쓰기' 결과(위 입력칸)를 클립보드로.
$('copy-fix').addEventListener('click', async () => {
  const btn = $('copy-fix');
  const text = ($('az-text').value || '').trim();
  if (!text) { setStatus('복사할 교정본이 없어요.', 'err'); return; }
  try {
    await navigator.clipboard.writeText(text);
    const label = btn.textContent;
    btn.textContent = '✓ 복사됨';
    setTimeout(() => { btn.textContent = label; }, 2000);
  } catch (err) {
    console.error('[copy-fix]', err);
    setStatus(`복사 실패: ${err.message}`, 'err');
  }
});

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
    for (let i = 0; i < posts.length; i++) {
      if (bulkAbort) { setBulkStatus(`중지됨 (${i}/${posts.length} 점검)`, 'warn'); break; }
      const p = posts[i];
      setBulkStatus(`점검 중... ${i + 1}/${posts.length}`);
      let r = 'error';
      try { r = await checkExposure({ blogId: myBlogId, logNo: p.logNo, title: p.title }); } catch (_) {}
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
    if (!bulkAbort) setBulkStatus(`완료 — 노출 ${exposed} / 미노출 ${missing} / 실패 ${failed}`, missing ? 'warn' : 'ok');
  } catch (err) {
    console.error(err);
    setBulkStatus(`실패: ${err.message}`, 'err');
  } finally {
    $('bulk-run').disabled = false;
    $('bulk-stop').classList.add('hidden');
  }
}
$('bulk-run').addEventListener('click', bulkRun);
$('bulk-stop').addEventListener('click', () => { bulkAbort = true; });

// ── 노출 여부 표시 헬퍼 ────────────────────────────────────────
function applyExposure(r) {
  const map = {
    exposed: ['노출', '#16a34a'],
    notfound: ['미노출 (누락 의심)', '#dc2626'],
    error: ['확인 실패', '#a1a1aa'],
  };
  const [txt, color] = map[r] || map.error;
  const ex = $('st-expose');
  ex.textContent = txt;
  ex.style.color = color;
  ex.style.fontSize = txt.length > 4 ? '13px' : '20px';
}

// ── 분석 기록 저장 / 목록 / 불러오기 ──────────────────────────
async function saveAnalysisRecord(data, local, gemini, exposure) {
  const title = (data.title || ($('az-text').value.split('\n')[0] || '').trim() || (mode === 'url' ? $('az-url').value : '') || '제목 없음').slice(0, 80);
  try {
    await saveAnalysis({
      mode,
      title,
      inputText: mode === 'text' ? $('az-text').value : '',
      url: mode === 'url' ? $('az-url').value : '',
      local, gemini, exposure,
    });
    renderHistory();
  } catch (e) { console.warn('save analysis failed', e); }
}

async function renderHistory() {
  const list = await listAnalyses();
  $('hist-count').textContent = list.length;
  $('hist-clear').classList.toggle('hidden', !list.length);
  $('hist-list').innerHTML = list.length
    ? list.map((r) => {
        const d = new Date(r.savedAt);
        const date = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        const tag = `<span class="tag ${r.mode === 'url' ? 'ext' : 'int'}">${r.mode === 'url' ? 'URL' : '초안'}</span>`;
        return `<li class="hist-item">${tag}<span class="ttl" data-id="${esc(r.id)}" title="불러오기">${esc(r.title || '제목 없음')}</span><span class="meta">${date}</span><button class="hist-del" data-del="${esc(r.id)}">삭제</button></li>`;
      }).join('')
    : '<li style="color:#a1a1aa;">저장된 분석이 없어요.</li>';
}

async function loadAnalysis(id) {
  const rec = await getAnalysis(id);
  if (!rec) { setStatus('기록을 찾지 못했어요.', 'err'); return; }
  setMode(rec.mode || 'text');
  if (rec.mode === 'text') $('az-text').value = rec.inputText || '';
  else $('az-url').value = rec.url || '';
  if (rec.local) renderLocal(rec.local);
  $('az-results').classList.remove('hidden');
  hideGeminiCards();
  if (rec.exposure) applyExposure(rec.exposure);
  if (rec.gemini) renderGemini(rec.gemini);
  lastGemini = rec.gemini || null;
  lastFullText = rec.mode === 'text' ? (rec.inputText || '') : '';
  avoidExpressions = [];
  setStatus('저장된 분석을 불러왔어요.', 'ok');
  $('az-results').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// 새 분석 — 입력·결과를 비우고 처음부터
function newAnalysis() {
  $('az-text').value = '';
  $('az-url').value = '';
  $('az-results').classList.add('hidden');
  hideGeminiCards();
  avoidExpressions = [];
  lastGemini = null;
  lastFullText = '';
  setMode('text');
  setStatus('새 분석 — 초안을 붙여넣거나 불러오세요.', '');
  $('az-text').focus();
}
$('az-new').addEventListener('click', newAnalysis);

$('hist-toggle').addEventListener('click', () => { $('hist-list').classList.toggle('hidden'); });
$('hist-clear').addEventListener('click', async () => { await clearAnalyses(); renderHistory(); });
$('hist-list').addEventListener('click', async (e) => {
  const del = e.target.closest('[data-del]');
  if (del) { await deleteAnalysis(del.getAttribute('data-del')); renderHistory(); return; }
  const ttl = e.target.closest('.ttl[data-id]');
  if (ttl) loadAnalysis(ttl.getAttribute('data-id'));
});

renderHistory();
renderDraftPicker();
