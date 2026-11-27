import { getSettings, listStyleSamples, listDraftInputs, getDraftInput, saveDraftInput, listAnalyses, saveAnalysis, deleteAnalysis, clearAnalyses, getAnalysis } from '../lib/settings.js';
import { generate } from '../lib/gemini.js';
import { buildPostAnalysis, parseAnalysisJson, detectCliches, buildDraftRevision, stripMarkdown, buildDraftGuides, buildDraftFromGuides, analyzeTone, analyzeTraffic, sanitizeAnalysis, checkTitleForm, detectBeautyMode, BEAUTY_MODES, detectStudyMode, STUDY_MODES, SPOTNER_KEEP_KEY, SPOTNER_DEFAULTS, verifySpotnerText } from '../lib/prompts.js';
import { fetchFromUrl, checkExposure, fetchAutocomplete } from '../lib/naver-search.js';

const $ = (id) => document.getElementById(id);
// 초안을 다시 쓰는 경로(개선안 적용·예시 합치기)도 초안 탭과 같은 말투 실측을 받아야 ~입니다 설명문으로 안 돌아간다.
async function loadStyleSamples() {
  try {
    const { myBlogId } = await getSettings();
    if (!myBlogId) return [];
    return (await listStyleSamples(myBlogId)).filter(x => x.body).map(x => ({ title: x.title, body: x.body }));
  } catch (_) { return []; }
}
// 불러온 초안의 협찬 조건 — 개선안 적용(재작성)에서도 필수 키워드·해시태그·쿠폰·미션이 유지되게.
// 저장 초안이면 그 입력값, id 없는 현재 작업이면 초안 작성 탭 스크래치. 직접 붙여넣은 글은 없음.
async function loadOriginSponsor() {
  if (!draftOrigin) return null;
  let d = null;
  try {
    d = draftOrigin.id ? await getDraftInput(draftOrigin.id) : (await chrome.storage.local.get('draft_scratch_v1'))?.draft_scratch_v1;
  } catch (_) { return null; }
  if (!d || d.postType !== 'sponsor' || !d.sponsor) return null;
  const parseCsv = (s) => String(s || '').split(/[,\n]/).map(t => t.trim()).filter(Boolean);
  const sp = { keywords: parseCsv(d.sponsor.keywords), hashtags: parseCsv(d.sponsor.hashtags), coupon: String(d.sponsor.coupon || '').trim(), extra: String(d.sponsor.extra || '').trim() };
  return (sp.keywords.length || sp.hashtags.length || sp.coupon || sp.extra) ? sp : null;
}
// 불러온 초안에서 하레가 고른 제목 키워드·본문 키워드 — 분석 제안·개선 재작성이 이걸 기준으로 삼게.
// 협찬글은 필수 키워드가 그 역할이라(loadOriginSponsor) 여기선 비운다. 직접 붙여넣은 글은 없음.
async function loadOriginKeywords() {
  if (!draftOrigin) return null;
  let d = null;
  try { d = draftOrigin.id ? await getDraftInput(draftOrigin.id) : (await chrome.storage.local.get('draft_scratch_v1'))?.draft_scratch_v1; } catch (_) { return null; }
  if (!d || d.postType === 'sponsor') return null;
  const kw = { title: String(d.targetKeywords || '').trim(), body: String(d.bodyKeywords || '').trim() };
  return (kw.title || kw.body) ? kw : null;
}
// 스팟트너 글이면 쿠폰 코드·링크·안내 문구 조건. 불러온 초안의 유형이 스팟트너이거나,
// 직접 붙여넣은·발행 URL 글이라도 본문에 "파이브스팟"이 있으면 스팟트너 글로 본다.
// 코드·링크·혜택은 초안 탭에서 저장한 값(SPOTNER_KEEP_KEY), 지점명·이용 상황은 그 초안 입력값.
async function loadSpotnerContext(text) {
  let d = null;
  if (draftOrigin) {
    try { d = draftOrigin.id ? await getDraftInput(draftOrigin.id) : (await chrome.storage.local.get('draft_scratch_v1'))?.draft_scratch_v1; } catch (_) {}
  }
  if (!(d?.contentKind === 'spotner' || /파이브스팟/.test(String(text || '')))) return null;
  let keep = {};
  try { keep = (await chrome.storage.local.get(SPOTNER_KEEP_KEY))[SPOTNER_KEEP_KEY] || {}; } catch (_) {}
  return { ...SPOTNER_DEFAULTS, ...keep, branch: d?.contentKind === 'spotner' ? (d.spotner?.branch || '') : '', useCase: d?.spotner?.useCase || '' };
}
// 뷰티 글이면 시술 종류(mode). 불러온 초안의 유형이 뷰티면 그 종류, 아니면 본문 단어로 짐작한다.
// 스팟트너 글이면 뷰티로 보지 않는다(스팟트너 기준이 우선).
async function loadBeautyContext(text, spotner) {
  if (spotner) return null;
  let d = null;
  if (draftOrigin) {
    try { d = draftOrigin.id ? await getDraftInput(draftOrigin.id) : (await chrome.storage.local.get('draft_scratch_v1'))?.draft_scratch_v1; } catch (_) {}
  }
  const kind = String(d?.contentKind || '');
  if (/^beauty-/.test(kind)) return kind.slice(7);
  if (kind && kind !== 'place') return null;   // 제품·스터디 글 등은 뷰티로 보지 않는다
  return detectBeautyMode(text);
}
// 스터디(카공·스터디카페) 글이면 세부 종류. 스팟트너·뷰티로 잡힌 글은 제외.
async function loadStudyContext(text, spotner, beauty) {
  if (spotner || beauty) return null;
  let d = null;
  if (draftOrigin) {
    try { d = draftOrigin.id ? await getDraftInput(draftOrigin.id) : (await chrome.storage.local.get('draft_scratch_v1'))?.draft_scratch_v1; } catch (_) {}
  }
  const kind = String(d?.contentKind || '');
  if (/^study-/.test(kind)) return kind.slice(6);
  if (kind && kind !== 'place') return null;
  return detectStudyMode(text);
}
function renderBeautyNote(mode, study) {
  const el = $('az-beauty');
  if (!el) return;
  el.hidden = !(mode || study);
  if (mode) { el.className = 'status ok'; el.textContent = `뷰티 글(${BEAUTY_MODES[mode]?.label || mode}) — 지역/역+시술 종류 검색어·시술 정보·효능 단정 기준으로 판정해요.`; }
  else if (study) { el.className = 'status ok'; el.textContent = `스터디 글(${STUDY_MODES[study]?.label || study}) — 지역/역+카공·스터디카페 검색어·콘센트·좌석·이용권 기준으로 판정해요.`; }
}
function renderSpotnerCheck(text, sp) {
  const el = $('az-spotner');
  if (!el) return [];
  if (!sp) { el.hidden = true; return []; }
  const missing = verifySpotnerText(text, sp);
  el.hidden = false;
  el.className = `status ${missing.length ? 'warn' : 'ok'}`;
  el.textContent = missing.length
    ? `스팟트너 글 — 고칠 항목: ${missing.join(', ')}`
    : '스팟트너 글 — 쿠폰 코드·링크·안내 문구·등록 경로 모두 들어 있어요.';
  return missing;
}
function missingSponsor(text, sp) {
  if (!sp) return [];
  const norm = (s) => s.replace(/\s+/g, '').toLowerCase();
  const hay = norm(text);
  return [
    ...sp.keywords.filter(k => !hay.includes(norm(k))).map(k => `키워드 "${k}"`),
    ...sp.hashtags.map(h => (h.startsWith('#') ? h : '#' + h)).filter(t => !hay.includes(norm(t))).map(t => `해시태그 "${t}"`),
  ];
}
function setStatus(t, cls = '') { const s = $('az-status'); s.textContent = t; s.className = `status ${cls}`; }
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// ── 입력 모드 ────────────────────────────────────────────────
let mode = 'text';
let lastGemini = null;      // 마지막 분석 결과(개선안 적용용)
let lastFullText = '';      // 마지막 분석 대상 전체 텍스트(제목+본문)
let lastDraftData = { title: '', body: '' }; // 항목별 예시 생성용(제목·본문 분리 보관)
// 입력칸 글이 어느 초안에서 왔는지 — 개선 결과를 초안 작성 탭의 '그 초안' 2차로 되돌려 보내기 위해.
// id=null이면 초안 작성 탭에서 지금 작업 중인(저장 안 된) 초안.
let draftOrigin = null; // { id: string|null, name: string } | null
let lastGuides = [];        // 마지막 항목별 작성 가이드 [{ target, how, example }] — 복사용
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
  let origin = null;
  if (pickedId) {
    const d = await getDraftInput(pickedId);
    if (d && d[which]) { text = d[which]; src = (d.name || '선택') + ' '; origin = { id: pickedId, name: d.name || d.topic || '선택한 초안' }; }
    else { setStatus(`이 초안에 ${which === 'final' ? '2차' : '1차'} 결과가 없어요. 초안 작성 탭에서 먼저 생성하세요.`, 'err'); return; }
  }
  // 1순위: 초안 작성 탭이 방금 생성/수정한 최근 초안
  if (!text) {
    try {
      const got = await chrome.storage.local.get('hare:lastDrafts');
      const d = got && got['hare:lastDrafts'];
      if (d && d[which]) {
        text = d[which]; src = '최근 ';
        // 최근 초안 = 초안 작성 탭의 현재 작업. 저장된 초안을 불러와 작업 중이면 그 id.
        const sc = (await chrome.storage.local.get('draft_scratch_v1'))?.draft_scratch_v1;
        origin = { id: sc?.id || null, name: sc?.name || sc?.topic || '초안 작성 탭의 현재 초안' };
      }
    } catch (_) {}
  }
  // 2순위(폴백): 저장된 초안 목록의 가장 최근 항목
  if (!text) {
    try {
      const list = await listDraftInputs();
      const latest = (list || []).slice().sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))[0];
      if (latest && latest[which]) { text = latest[which]; src = '저장된 '; origin = { id: latest.id, name: latest.name || latest.topic || '저장된 초안' }; }
    } catch (_) {}
  }
  if (!text) {
    setStatus('불러올 초안이 없어요. 초안 작성 탭에서 초안을 생성하거나 저장해 주세요.', 'err');
    return;
  }
  setMode('text');
  $('az-text').value = text;
  avoidExpressions = [];
  draftOrigin = origin;
  setStatus(`${src}${which === 'final' ? '2차' : '1차'} 초안을 불러왔어요.${origin ? ' 개선안을 적용하면 이 초안의 2차로 자동 반영돼요.' : ''}`, 'ok');
}
$('load-final').addEventListener('click', () => loadDraft('final'));
$('load-stage1').addEventListener('click', () => loadDraft('stage1'));
// 드롭다운 열 때마다 최신 목록으로 갱신(초안 탭에서 추가/삭제됐을 수 있음)
$('az-draft-pick').addEventListener('mousedown', renderDraftPicker);

// ── 초안 작성 탭 2차로 보내기 ───────────────────────────────
// 저장된 초안이면 저장소의 final을 갱신하고, 초안 작성 탭에서 지금 열려 있는 초안이면
// pending_final_v1 신호로 2차 칸을 바로 바꾼다(draft.js가 받아서 반영).
async function sendToDraftFinal(text, { auto = false } = {}) {
  const t = String(text || '').trim();
  if (!t) { setStatus('보낼 글이 없어요.', 'err'); return false; }
  // 대상: 불러온 초안 → 없으면 드롭다운에서 고른 초안 → 없으면 초안 작성 탭의 현재 작업
  let target = draftOrigin;
  if (!target) {
    const pickedId = $('az-draft-pick')?.value;
    if (pickedId) { const d = await getDraftInput(pickedId); target = { id: pickedId, name: d?.name || d?.topic || '선택한 초안' }; }
  }
  if (!target) {
    if (auto) return false; // 직접 붙여넣은 글은 자동으로 보내지 않는다(엉뚱한 초안을 덮어쓰지 않게)
    target = { id: null, name: '초안 작성 탭의 현재 초안' };
  }
  try {
    if (target.id) {
      const d = await getDraftInput(target.id);
      if (d) await saveDraftInput({ ...d, final: t });
    }
    const got = await chrome.storage.local.get(['hare:lastDrafts', 'draft_scratch_v1']);
    const sc = got['draft_scratch_v1'];
    const isCurrent = !target.id || (sc && sc.id === target.id);
    if (isCurrent) {
      const cur = got['hare:lastDrafts'] || {};
      const patch = { 'hare:lastDrafts': { stage1: cur.stage1 || '', final: t, ts: Date.now() } };
      if (sc) patch['draft_scratch_v1'] = { ...sc, final: t, ts: Date.now() };
      await chrome.storage.local.set(patch);
    }
    await chrome.storage.local.set({ pending_final_v1: { id: target.id, final: t, ts: Date.now() } });
    setStatus(`"${target.name}"의 2차로 보냈어요. 초안 작성 탭에서 바로 확인할 수 있어요.`, 'ok');
    return true;
  } catch (err) {
    setStatus(`2차로 보내기 실패: ${err.message}`, 'err');
    return false;
  }
}
$('send-final')?.addEventListener('click', () => sendToDraftFinal($('az-text').value));

// ── 로컬 분석 ────────────────────────────────────────────────
// 3줄 요약·고정 마무리 멘트는 더 이상 쓰지 않는다(유사문서 신호).
// 옛 글에서 복사해 온 초안에 남아있으면 경고로 잡는다.
const LEGACY_CLOSING = ['오늘도 읽어주셔서 감사합니다', '다른 카테고리도 살포시', '궁금한 점은 댓글 남겨주시고'];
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
  const has3line = /3\s*줄\s*요약/.test(full);   // 이제는 '있으면 안 되는' 항목
  const hasInfobox = /(방문\s*정보|기본\s*정보|한눈에\s*보기)/.test(full);
  const hasClosing = LEGACY_CLOSING.some((c) => full.includes(c));
  const first3 = analyzeFirst3(body);
  const hashtagOk = firstHash.replace(/^#/, '') === '하레테이블';
  const cliches = detectCliches(full);
  const tone = analyzeTone(body);
  const traffic = analyzeTraffic({ title, body });
  const titleForm = checkTitleForm(title);
  const linkInfo = (links || []).map((u) => ({ url: u, internal: isInternal(u) }));
  const extCount = linkInfo.filter((l) => !l.internal).length;
  return { titleLen, noSpace, emojis, firstHash, has3line, hasInfobox, hasClosing, hashtagOk, cliches, linkInfo, extCount, intCount: linkInfo.length - extCount, first3, tone, traffic, titleForm };
}

// 첫 3줄 점검 — 3줄 요약을 없앤 뒤 여기가 유일한 요약·발췌 자리라 별도로 본다.
// 본문 맨 앞 3줄(빈 줄 제외)을 보고 숫자 유무와 지시어 시작을 잡는다.
const DEICTIC = /^(그곳|거긴|거기|여긴|여기|이곳|이 집|그 집|이 카페|그 카페|이 가게|그 가게|이 제품|그 제품|이건|그건|그래서|그리고|또한)\b/;
function analyzeFirst3(body) {
  const lines = String(body || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 3);
  const joined = lines.join(' ');
  return {
    count: lines.length,
    hasNumber: /\d/.test(joined),
    deictic: lines.slice(1).filter((l) => DEICTIC.test(l)).length,
  };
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
    a.titleForm ? diag('제목 형태', a.titleForm.ok ? '명사구' : '문장형', a.titleForm.ok ? 'pass' : 'warn',
      a.titleForm.ok ? '하레 제목 형태(검색어 + 상호 + 후기/추천)예요.' : `${a.titleForm.problems.join(', ')} — 하레 제목은 "~죠/~어요"로 끝나지 않아요.`) : '',
    diag('글자수', `${cs.toLocaleString()}자`, cs >= 1500 ? 'pass' : (cs >= 1000 ? 'warn' : 'fail'),
      cs >= 1500 ? '글자수가 충분해요.' : (cs >= 1000 ? '1,500자 이상이면 더 좋아요.' : '글자수가 부족해요(1,000자 이상 권장).')),
    diag('이모티콘', `${a.emojis}개`, a.emojis <= 3 ? 'pass' : 'warn',
      a.emojis <= 3 ? '적절해요(하레 원칙 3회 이내).' : '이모티콘이 많아요(도입·중간·마무리 3회 권장).'),
    diag('외부 링크', `${a.extCount}개`, a.extCount === 0 ? 'pass' : 'fail',
      a.extCount === 0 ? '외부 링크가 없어요.' : '외부 링크는 네이버 SEO에 불리해요.'),
    diag('클리셰', `${a.cliches.length}개`, a.cliches.length === 0 ? 'pass' : 'warn',
      a.cliches.length === 0 ? '상투구가 없어요.' : '유사문서 위험 표현이 있어요.'),
    // 말투 — 하레 실측(~습니다 12%, 평서 ~다 0%)과 비교. 설명문체는 이탈·유사문서 신호.
    a.tone ? diag('말투', `습니다 ${a.tone.formalPct}%`, a.tone.state,
      a.tone.state === 'pass'
        ? `하레 말투예요 (${a.tone.endingRows.slice(0, 3).map(r => `${r[0]} ${r[1]}%`).join(', ')}).`
        : `${a.tone.problems.join(' · ')} — 설명문체는 독자가 바로 나가요.`) : '',
    // 유입 요소 — 제목 클릭 이유 + 체류 요소(말 걸기·질문형 소제목·정보 박스). 검색어 폭은 Gemini 유입 점검에서.
    a.traffic ? diag('유입 요소', a.traffic.state === 'pass' ? '갖춤' : `${a.traffic.problems.length}개 부족`, a.traffic.state,
      a.traffic.state === 'pass'
        ? `클릭 이유·말 걸기 ${a.traffic.addressing}회·질문형 소제목 ${a.traffic.questionSubheads}개·정보 박스 있음.`
        : a.traffic.problems.join(' · ')) : '',
  ];
  $('diag-grid').innerHTML = dg.join('');

  const hg = [
    diag('첫 3줄 숫자', a.first3.hasNumber ? '있음' : '없음', a.first3.hasNumber ? 'pass' : 'warn',
      a.first3.hasNumber ? '첫 3줄에 인용 가능한 숫자가 있어요.' : '첫 3줄에 가격·도보 분·영업시간 같은 숫자를 넣어주세요(AI 발췌 가치).'),
    diag('첫 3줄 지시어', a.first3.deictic ? `${a.first3.deictic}줄` : '없음', a.first3.deictic ? 'warn' : 'pass',
      a.first3.deictic ? '2·3줄이 "그곳은/여기는"으로 시작해요. 상호를 다시 넣어 한 줄만 떼어 읽어도 말이 되게 해주세요.' : '각 줄이 독립적으로 읽혀요.'),
    diag('정보 박스', a.hasInfobox ? '있음' : '없음', a.hasInfobox ? 'pass' : 'warn',
      a.hasInfobox ? '방문/기본 정보 박스 확인.' : '주소·가격·주차 등 정보 박스를 넣어보세요.'),
    diag('3줄 요약', a.has3line ? '남아있음' : '없음', a.has3line ? 'warn' : 'pass',
      a.has3line ? '3줄 요약은 이제 쓰지 않아요. 지우고 짧은 마무리로 바꿔주세요.' : '3줄 요약 없음(현재 규칙대로).'),
    diag('고정 마무리 멘트', a.hasClosing ? '남아있음' : '없음', a.hasClosing ? 'warn' : 'pass',
      a.hasClosing ? '고정 인사 문단은 이제 쓰지 않아요. 지우고 짧은 마무리 한두 줄로 바꿔주세요.' : '고정 인사 문단 없음(현재 규칙대로).'),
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
  ['card-nouns', 'card-keywords', 'card-traffic', 'card-ai', 'card-fix', 'card-policy'].forEach((id) => $(id).classList.add('hidden'));
  const go = $('draft-guides-out'); if (go) go.innerHTML = '';
  lastGuides = [];
}

let lastTrafficSource = { inflow: 0, ac: 0 };
// 제목에서 자동완성에 넣을 검색어 2개 — 앞 2어절(대표 검색어 폭)과 앞 3어절.
function titleKeywordSeeds(title) {
  const words = String(title || '').replace(/[|:,·]/g, ' ').trim().split(/\s+/).filter(Boolean);
  const out = [];
  if (words.length >= 2) out.push(words.slice(0, 2).join(' '));
  if (words.length >= 3) out.push(words.slice(0, 3).join(' '));
  return [...new Set(out)];
}
function renderTraffic(tc) {
  if (!tc || typeof tc !== 'object') return;
  $('card-traffic').classList.remove('hidden');
  const score = Number.isFinite(tc.score) ? tc.score : null;
  const sb = $('traffic-score');
  if (score !== null) {
    sb.textContent = `${score}점`;
    const col = score >= 70 ? ['#dcfce7', '#15803d'] : (score >= 40 ? ['#fef9c3', '#a16207'] : ['#fee2e2', '#b91c1c']);
    sb.style.background = col[0]; sb.style.color = col[1];
  } else sb.textContent = '';
  const todo = Array.isArray(lastGemini?.todo) ? lastGemini.todo : [];
  $('traffic-verdict').innerHTML = esc(tc.verdict || '') + (todo.length
    ? `<div style="margin-top:6px;font-weight:600;">먼저 고칠 것 (이 순서대로 — "개선안 적용"도 이 순서로 고쳐요)</div><ol style="margin:4px 0 0 18px;padding:0;">${todo.map((t) => `<li>${esc(t.key)}${t.why ? ` <span style="color:#71717a;font-weight:400;">— ${esc(t.why)}</span>` : ''}</li>`).join('')}</ol>`
    : '<div style="margin-top:6px;color:#15803d;font-weight:600;">유입 관점에서 고칠 게 없어요.</div>');
  const rows = [];
  if (tc.breadth) rows.push(diag('검색어 폭', tc.breadth, tc.breadth === '적절' ? 'pass' : 'warn',
    `대표 검색어 "${tc.primaryKeyword || '?'}"` + (tc.matchedInflow?.length ? ` · 실제 유입과 겹침: ${tc.matchedInflow.join(', ')}` : (lastTrafficSource.inflow ? ' · 실제 유입 검색어와 겹치는 게 없음' : ''))));
  if (tc.clickReason) rows.push(diag('클릭 이유', tc.clickReason.ok ? '있음' : '없음', tc.clickReason.ok ? 'pass' : 'warn', tc.clickReason.note || ''));
  for (const r of (Array.isArray(tc.retention) ? tc.retention : [])) rows.push(diag(r.label || '', r.ok ? '충족' : '부족', r.ok ? 'pass' : 'warn', r.note || ''));
  $('traffic-checks').innerHTML = rows.join('');
  const sug = Array.isArray(tc.suggestedKeywords) ? tc.suggestedKeywords.filter(Boolean) : [];
  $('traffic-kw-wrap').classList.toggle('hidden', !sug.length);
  $('traffic-kw').innerHTML = sug.map((k) => `<span class="chip key">${esc(k)}</span>`).join('');
  $('traffic-source').textContent = lastTrafficSource.inflow
    ? `실제 유입 검색어 ${lastTrafficSource.inflow}개(순위·진단 탭에서 가져온 것)와 자동완성 ${lastTrafficSource.ac}건으로 판정했어요.`
    : `자동완성 ${lastTrafficSource.ac}건으로만 판정했어요. 순위·진단 탭 "유입 키워드 → 주제 추천"에서 어드바이저 데이터를 한 번 가져오면 실제 유입과 대조해요.`;
}

function renderGemini(r) {
  renderTraffic(r.trafficCheck);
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
    lastDraftData = { title: data.title || '', body: data.body || '' };
    lastGemini = null;
    const local = analyzeLocal(data);
    renderLocal(local);
    const spotner = await loadSpotnerContext(lastFullText);
    renderSpotnerCheck(lastFullText, spotner);
    const beauty = await loadBeautyContext(lastFullText, spotner);
    const study = await loadStudyContext(lastFullText, spotner, beauty);
    renderBeautyNote(beauty, study);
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
        const styleSamples = await loadStyleSamples();
        // 순위·진단 탭에서 가져온 실제 유입 검색어(있으면) + 제목 앞 검색어의 자동완성 — 검색어 폭을 데이터로 판정.
        let inflowKeywords = [];
        try { inflowKeywords = (await chrome.storage.local.get('inflow_last_v1'))?.inflow_last_v1?.keywords || []; } catch (_) {}
        const autocomplete = {};
        try {
          const seeds = titleKeywordSeeds(data.title);
          for (const q of seeds) { autocomplete[q] = await fetchAutocomplete(q); }
        } catch (_) {}
        lastTrafficSource = { inflow: inflowKeywords.length, ac: Object.keys(autocomplete).length };
        const p = buildPostAnalysis({ title: data.title, body: data.body, cliches: local.cliches, avoid: avoidExpressions, styleSamples, inflowKeywords, autocomplete, spotner, beauty, study, keywords: await loadOriginKeywords() });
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
        gemini = sanitizeAnalysis(parseAnalysisJson(raw));
        lastGemini = gemini;
        if (gemini) { renderGemini(gemini); setStatus(`분석 완료 (말투 실측 ${styleSamples.length}편 · 실제 유입 검색어 ${inflowKeywords.length}개 · 자동완성 ${Object.keys(autocomplete).length}건으로 유입까지 점검)`, 'ok'); }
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
    const sponsor = await loadOriginSponsor();
    const spotner = await loadSpotnerContext(lastFullText);
    const beauty = await loadBeautyContext(lastFullText, spotner);
    const study = await loadStudyContext(lastFullText, spotner, beauty);
    const p = buildDraftRevision({ draft: lastFullText, analysis: lastGemini, styleSamples: await loadStyleSamples(), sponsor, spotner, beauty, study, keywords: await loadOriginKeywords() });
    const raw = await generate({ apiKey, system: p.system, user: p.user, temperature: 0.4 });
    const revised = stripMarkdown(raw, { keepHeadings: true });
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
    const sent = await sendToDraftFinal(revised, { auto: true });
    const missing = missingSponsor(revised, sponsor);
    const spMissing = renderSpotnerCheck(revised, spotner);
    setStatus((sent
      ? `개선안 적용 완료 — 입력칸과 초안 작성 탭 "${draftOrigin?.name || '현재 초안'}"의 2차에 반영했어요. 더 다듬으려면 "분석하기"를 다시 누르세요.`
      : '개선안 적용 완료 — 위 입력칸에 교정본이 들어갔어요. 초안 작성 탭으로 옮기려면 "📤 초안 작성 2차로 보내기"를 누르세요.')
      + (sponsor ? (missing.length ? ` ⚠️ 협찬 조건 누락: ${missing.join(', ')}` : ' ✅ 협찬 조건 유지됨') : '')
      + (spotner ? (spMissing.length ? ' ⚠️ 스팟트너 필수 항목 누락 — 아래 확인' : ' ✅ 스팟트너 조건 유지됨') : ''), (missing.length || spMissing.length) ? 'warn' : 'ok');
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

// ── 항목별 작성 예시 ───────────────────────────────────────────
// 분석 개선안을 그대로 재작성하지 않고, 항목마다 "이렇게 쓰세요" 예시를 준다.
async function draftGuides() {
  if (!lastGemini) { setStatus('먼저 Gemini 분석을 실행하세요(개선안이 있어야 예시 생성 가능).', 'err'); return; }
  const out = $('draft-guides-out');
  const btn = $('draft-guides');
  try {
    btn.disabled = true;
    if (out) out.innerHTML = '<div class="az-note">항목별 예시 쓰는 중... (10~20초)</div>';
    const { apiKey } = await getSettings();
    if (!apiKey) { if (out) out.innerHTML = '<div class="az-note" style="color:#dc2626">설정에서 Gemini API 키를 먼저 등록하세요.</div>'; return; }
    const gText = `${lastDraftData.title}\n${lastDraftData.body}`;
    const gSpot = await loadSpotnerContext(gText);
    const beauty = await loadBeautyContext(gText, gSpot);
    const study = await loadStudyContext(gText, gSpot, beauty);
    const p = buildDraftGuides({ title: lastDraftData.title, body: lastDraftData.body, analysis: lastGemini, styleSamples: await loadStyleSamples(), beauty, study });
    const raw = await generate({ apiKey, system: p.system, user: p.user, temperature: 0.5, jsonMode: true, disableThinking: true });
    let guides = [];
    try { guides = JSON.parse(raw)?.guides; } catch (_) { guides = []; }
    guides = Array.isArray(guides) ? guides.filter((g) => g && (g.example || g.how)) : [];
    lastGuides = guides;
    if (!out) return;
    if (!guides.length) { out.innerHTML = '<div class="az-note">예시를 만들지 못했어요. 다시 시도해보세요.</div>'; return; }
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
      `<div class="az-row" style="margin-top:4px;">` +
      `<button class="az-btn small az-btn-primary" data-guide-tofinal="1" type="button">✅ 전부 반영해 2차 만들기</button>` +
      `<button class="az-btn small" data-guide-copy="all" type="button">전체 복사</button>` +
      `<span class="az-note" style="margin:0;">예시를 모두 반영한 완성본을 2차로 넣어줘요</span></div>`;
  } catch (err) {
    console.error('[draftGuides]', err);
    if (out) out.innerHTML = `<div class="az-note" style="color:#dc2626">예시 생성 실패: ${esc(err.message)}</div>`;
  } finally {
    btn.disabled = false;
  }
}
// 항목별 예시를 전부 반영한 완성본을 만들어 2차(입력칸 + hare:lastDrafts.final)로 넣는다.
async function makeFinalFromGuides() {
  if (!lastGuides.length) { setStatus('먼저 항목별 예시를 만들어주세요.', 'err'); return; }
  const btn = $('draft-guides-out').querySelector('[data-guide-tofinal]');
  try {
    if (btn) { btn.disabled = true; btn.textContent = '2차 만드는 중… (10~20초)'; }
    setStatus('예시를 모두 반영해 완성본(2차) 쓰는 중...');
    const { apiKey } = await getSettings();
    if (!apiKey) { setStatus('설정에서 Gemini API 키를 먼저 등록하세요.', 'err'); return; }
    const spotner = await loadSpotnerContext(`${lastDraftData.title}\n${lastDraftData.body}`);
    const beauty = await loadBeautyContext(`${lastDraftData.title}\n${lastDraftData.body}`, spotner);
    const study = await loadStudyContext(`${lastDraftData.title}\n${lastDraftData.body}`, spotner, beauty);
    const p = buildDraftFromGuides({ title: lastDraftData.title, body: lastDraftData.body, guides: lastGuides, styleSamples: await loadStyleSamples(), spotner, beauty, study, keywords: await loadOriginKeywords() });
    const raw = await generate({ apiKey, system: p.system, user: p.user, temperature: 0.5 });
    const text = stripMarkdown(raw, { keepHeadings: true });
    // 입력칸을 새 작업 초안으로 교체 + 2차(final)로 저장(1차는 보존).
    setMode('text');
    $('az-text').value = text;
    lastFullText = text;
    lastDraftData = (() => { const l = text.split('\n'); return { title: (l.shift() || '').trim(), body: l.join('\n').trim() }; })();
    lastGemini = null;
    const sent = await sendToDraftFinal(text, { auto: true });
    hideGeminiCards();
    const spMissing = renderSpotnerCheck(text, spotner);
    $('az-text').scrollIntoView({ behavior: 'smooth', block: 'center' });
    setStatus((spMissing.length ? '⚠️ 스팟트너 필수 항목 누락 — 아래 확인. ' : '') + (sent
      ? `예시를 모두 반영한 2차를 입력칸과 초안 작성 탭 "${draftOrigin?.name || '현재 초안'}"의 2차에 넣었어요. 더 다듬으려면 "분석하기"를 다시 누르세요.`
      : '예시를 모두 반영한 2차를 위 입력칸에 넣었어요. 초안 작성 탭으로 옮기려면 "📤 초안 작성 2차로 보내기"를 누르세요.'), spMissing.length ? 'warn' : 'ok');
  } catch (err) {
    console.error('[makeFinalFromGuides]', err);
    setStatus(`2차 생성 실패: ${err.message}`, 'err');
    if (btn) { btn.disabled = false; btn.textContent = '✅ 전부 반영해 2차 만들기'; }
  }
}

$('draft-guides').addEventListener('click', draftGuides);
$('draft-guides-out').addEventListener('click', async (e) => {
  if (e.target.closest('[data-guide-tofinal]')) { makeFinalFromGuides(); return; }
  const gcopy = e.target.closest('[data-guide-copy]');
  if (!gcopy) return;
  const which = gcopy.getAttribute('data-guide-copy');
  let text = '';
  if (which === 'all') text = lastGuides.map((g) => `[${g.target || ''}]\n${g.example || ''}`).join('\n\n');
  else text = lastGuides[parseInt(which, 10)]?.example || '';
  if (!text) return;
  try { await navigator.clipboard.writeText(text); const lbl = gcopy.textContent; gcopy.textContent = '✓ 복사됨'; setTimeout(() => { gcopy.textContent = lbl; }, 2000); }
  catch (_) { gcopy.textContent = '복사 실패'; }
});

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
  if (rec.gemini) { lastGemini = sanitizeAnalysis(rec.gemini); renderGemini(lastGemini); }
  lastGemini = rec.gemini || null;
  lastFullText = rec.mode === 'text' ? (rec.inputText || '') : '';
  // 항목별 예시용 제목·본문 복원(텍스트 모드는 입력에서, URL 모드는 저장 제목만).
  if (rec.mode === 'text') {
    const lines = (rec.inputText || '').split('\n');
    lastDraftData = { title: (lines.shift() || '').trim(), body: lines.join('\n').trim() };
  } else {
    lastDraftData = { title: rec.title || '', body: '' };
  }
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
  draftOrigin = null;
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
