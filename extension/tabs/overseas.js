import { getSettings, listAnalyses, listDraftInputs } from '../lib/settings.js';
import { generate } from '../lib/gemini.js';
import { buildXiaohongshu, buildGoogleReview, buildGoogleReviewKo, buildNaverPlaceReview, buildKakaoMapReview, buildCatchTableReview, buildXiaohongshuShorten, buildInstagram } from '../lib/prompts.js';
import { fetchFromUrl } from '../lib/naver-search.js';
import { sendCopyable, sendPlain } from '../lib/telegram.js';

const XHS_MAX_TOTAL = 1000;   // 샤오홍슈(中文) 결과가 이 길이를 넘으면 압축 패스를 한 번 더 돌린다.

// 생성 가능한 플랫폼(다중 선택). 여기가 유일한 원천 — 체크박스·프롬프트·결과 카드가 전부 이걸 따른다.
//   hasKo=true  → [외국어] + 「===KO===」 + [한국어 검수번역]을 함께 받아 두 칸으로 보인다.
//   hasKo=false → 한국어 네이티브(구글 한국어·네이버·카카오맵·캐치테이블)라 역번역 불필요, 한 칸만.
//   sponsor=true → 협찬 대가성 문구(중국어)를 본문 앞에 넣는 대상(샤오홍슈만).
const PLATFORMS = [
  { key: 'xhs',        label: '샤오홍슈 (中文)',      lang: '小红书 · 简体中文',       icon: '📕', hasKo: true,  sponsor: true,  default: true },
  { key: 'google_en',  label: '구글리뷰 (English)',   lang: 'Google · English',        icon: '⭐', hasKo: true,  sponsor: false, default: true,  foot: '별점은 구글에서 따로 선택하세요. 첫 줄의 추천 별점은 참고용이에요.' },
  { key: 'google_ko',  label: '구글리뷰 (한국어)',    lang: 'Google · 한국어',         icon: '⭐', hasKo: false, sponsor: false, default: false, foot: '별점은 구글에서 따로 선택하세요. 첫 줄의 추천 별점은 참고용이에요.' },
  { key: 'naver',      label: '네이버 플레이스 리뷰', lang: '네이버 지도 방문자 리뷰', icon: '📗', hasKo: false, sponsor: false, default: false },
  { key: 'kakao',      label: '카카오맵 후기',        lang: '카카오맵 · 장소 후기',    icon: '💛', hasKo: false, sponsor: false, default: false },
  { key: 'catchtable', label: '캐치테이블 리뷰',      lang: 'CATCH TABLE',             icon: '🍽️', hasKo: false, sponsor: false, default: false },
  { key: 'instagram',  label: '인스타그램 캡션',      lang: 'Instagram · 한국어',      icon: '📸', hasKo: false, sponsor: false, default: false, foot: '훅+본문+해시태그 형식. 협찬 표기는 하레가 이미지/문구로 직접 넣으세요.' },
];

// 플랫폼별 프롬프트 빌더 선택.
function buildPrompt(key, src) {
  switch (key) {
    case 'xhs': return buildXiaohongshu(src);
    case 'google_en': return buildGoogleReview(src);
    case 'google_ko': return buildGoogleReviewKo(src);
    case 'naver': return buildNaverPlaceReview(src);
    case 'kakao': return buildKakaoMapReview(src);
    case 'catchtable': return buildCatchTableReview(src);
    case 'instagram': return buildInstagram(src);
    default: return buildGoogleReview(src);
  }
}

const $ = (id) => document.getElementById(id);
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function setStatus(t, cls = '') { const s = $('ov-status'); s.textContent = t; s.className = `status ${cls}`; }

let busy = false;

// 한 번의 생성으로 [외국어] + 「===KO===」 + [한국어 검수번역]을 함께 받는다. 구분자로 쪼갠다.
function splitKo(text) {
  const t = (text || '').trim();
  const parts = t.split(/\n?\s*={2,}\s*KO\s*={2,}\s*\n?/i);
  if (parts.length >= 2) return { main: parts[0].trim(), ko: parts.slice(1).join('\n').trim() };
  return { main: t, ko: '' };
}

// 협찬 대가성 기본 문구(중국어) — 공정위 추천·보증 심사지침 취지(대가 받은 사실을 본문 앞에 명확히).
// 수정 가능. 샤오홍슈 본문 맨 앞에 그대로 들어간다.
const DEFAULT_DISCLOSURE_ZH = '声明：本文为商家提供产品或赞助后撰写的真实体验分享。';

// 플랫폼 체크박스 렌더 — PLATFORMS 한 곳에서. 기본 체크: 샤오홍슈·구글(English).
function renderPlatformChecks() {
  const box = $('ov-platforms');
  if (!box) return;
  box.innerHTML = PLATFORMS.map((p) =>
    `<label class="ov-chk"><input type="checkbox" id="ov-cb-${p.key}" ${p.default ? 'checked' : ''} /> ${esc(p.label)}</label>`
  ).join('');
}
function selectedPlatforms() {
  return PLATFORMS.filter((p) => $(`ov-cb-${p.key}`)?.checked);
}

// ── 상태 저장/복원 ─────────────────────────────────────────────
// 원문·선택 플랫폼·생성 결과를 저장소에 유지 — 사이드패널 닫았다 열거나 리로드해도 안 날아가게.
const STATE_KEY = 'overseas_state_v1';
let lastResults = {};   // { [key]: { main, ko } } — 생성된 결과(복원용)
let saveTimer = null;

async function saveState() {
  try {
    const selected = PLATFORMS.filter((p) => $(`ov-cb-${p.key}`)?.checked).map((p) => p.key);
    await chrome.storage.local.set({ [STATE_KEY]: {
      src: $('ov-src').value,
      sponsor: $('ov-sponsor').checked,
      disc: $('ov-disc').value,
      selected,
      results: lastResults,
    } });
  } catch (_) {}
}
function saveStateDebounced() { clearTimeout(saveTimer); saveTimer = setTimeout(saveState, 500); }

async function loadState() {
  try {
    const data = await chrome.storage.local.get(STATE_KEY);
    const s = data[STATE_KEY];
    if (!s) return;
    if (typeof s.src === 'string') $('ov-src').value = s.src;
    if (s.sponsor) { $('ov-sponsor').checked = true; $('ov-disc-wrap').classList.remove('hidden'); }
    if (typeof s.disc === 'string' && s.disc) $('ov-disc').value = s.disc;
    if (Array.isArray(s.selected) && s.selected.length) {
      PLATFORMS.forEach((p) => { const cb = $(`ov-cb-${p.key}`); if (cb) cb.checked = s.selected.includes(p.key); });
    }
    if (s.results && Object.keys(s.results).length) {
      lastResults = s.results;
      const keys = PLATFORMS.filter((p) => lastResults[p.key]);
      $('ov-results').innerHTML = keys.map(cardHtml).join('');
      for (const p of keys) {
        const a = $(`ov-out-${p.key}`); if (a) a.value = lastResults[p.key].main || '';
        if (p.hasKo) { const k = $(`ov-ko-${p.key}`); if (k) k.value = lastResults[p.key].ko || ''; }
      }
    }
  } catch (_) {}
}

// 협찬 체크 토글 — 켜면 대가성 문구 입력칸을 보이고 기본 문구를 채운다.
$('ov-sponsor').addEventListener('change', (e) => {
  const on = e.target.checked;
  $('ov-disc-wrap').classList.toggle('hidden', !on);
  if (on && !$('ov-disc').value.trim()) $('ov-disc').value = DEFAULT_DISCLOSURE_ZH;
  saveState();
});

// 원문 textarea → { title, body } (첫 줄 = 제목)
function readSource() {
  const text = $('ov-src').value.trim();
  if (!text) return null;
  const lines = text.split('\n');
  const title = (lines.shift() || '').trim();
  const body = lines.join('\n').trim();
  return { title, body, raw: text };
}

// 불러오기 드롭다운 채우기 — "완성 초안(초안 작성)"과 "분석 글(초안 분석)" 둘 다.
//   완성 초안: final(2차 완성본, 첫 줄=제목)이 있는 것만. 분석 글: title + inputText.
//   value에 접두어(d:/a:)로 어느 리스트인지 구분.
function optLabel(s) { const t = (s || '').trim() || '(제목 없음)'; return t.length > 40 ? t.slice(0, 40) + '…' : t; }
async function fillLoadList() {
  try {
    const sel = $('ov-load');
    const [drafts, analyses] = await Promise.all([
      listDraftInputs().catch(() => []),
      listAnalyses().catch(() => []),
    ]);
    sel._drafts = new Map();
    sel._analyses = new Map();
    const withFinal = (drafts || []).filter((d) => (d.final || '').trim());
    if (withFinal.length) {
      const og = document.createElement('optgroup');
      og.label = '완성 초안 (초안 작성)';
      for (const d of withFinal) {
        const opt = document.createElement('option');
        opt.value = `d:${d.id}`;
        opt.textContent = optLabel(d.name || d.topic);
        og.appendChild(opt);
        sel._drafts.set(d.id, d);
      }
      sel.appendChild(og);
    }
    if ((analyses || []).length) {
      const og = document.createElement('optgroup');
      og.label = '분석 글 (초안 분석)';
      for (const a of analyses) {
        const opt = document.createElement('option');
        opt.value = `a:${a.id}`;
        opt.textContent = optLabel(a.title);
        og.appendChild(opt);
        sel._analyses.set(a.id, a);
      }
      sel.appendChild(og);
    }
  } catch (_) { /* 무시 — 수동 붙여넣기로도 충분 */ }
}

$('ov-load').addEventListener('change', (e) => {
  const sel = e.target;
  const val = sel.value;
  if (!val) return;
  // 완성 초안 — final(첫 줄 제목 포함)을 그대로 원문칸에.
  if (val.startsWith('d:')) {
    const d = sel._drafts?.get(val.slice(2));
    if (!d) return;
    const text = (d.final || '').trim();
    if (!text) { setStatus('이 초안은 완성본이 없어요. 초안 작성 탭에서 먼저 생성해주세요.', 'warn'); return; }
    $('ov-src').value = text;
    setStatus('완성 초안을 불러왔어요. 플랫폼을 골라 생성하세요.', 'ok');
    saveState();
    return;
  }
  // 분석 글 — title + inputText.
  if (val.startsWith('a:')) {
    const a = sel._analyses?.get(val.slice(2));
    if (!a) return;
    const title = (a.title || '').trim();
    const body = (a.inputText || '').trim();
    // URL 모드 분석은 본문을 저장하지 않아(제목·url만) 불러올 본문이 없다.
    if (!body) {
      if (title) $('ov-src').value = title;
      setStatus('이 글은 본문이 저장돼 있지 않아요(URL 분석). 본문을 직접 붙여넣어 주세요.', 'warn');
      return;
    }
    // inputText가 제목까지 포함하면 그대로, 아니면 제목 + 본문 합쳐서.
    $('ov-src').value = !title || body.startsWith(title) ? body : `${title}\n\n${body}`;
    setStatus('원문을 불러왔어요. 플랫폼을 골라 생성하세요.', 'ok');
    saveState();
  }
});

// 내 블로그 글 주소 → 제목+본문을 긁어 원문칸에 채운다.
$('ov-fetch').addEventListener('click', async () => {
  const url = $('ov-url').value.trim();
  if (!url) { setStatus('블로그 글 주소를 입력하세요.', 'err'); return; }
  const btn = $('ov-fetch');
  try {
    btn.disabled = true;
    setStatus('글 불러오는 중...');
    const { title, body } = await fetchFromUrl(url);
    if (!body) { setStatus('본문을 불러오지 못했어요. 주소를 확인해주세요.', 'err'); return; }
    $('ov-src').value = !title || body.startsWith(title) ? body : `${title}\n\n${body}`;
    setStatus('원문을 불러왔어요. 플랫폼을 골라 생성하세요.', 'ok');
    saveState();
  } catch (err) {
    console.error(err);
    setStatus(`불러오기 실패: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
});
$('ov-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('ov-fetch').click(); } });

// 원문·대가성 문구 입력, 플랫폼 체크 변경 시 상태 저장(디바운스).
$('ov-src').addEventListener('input', saveStateDebounced);
$('ov-disc').addEventListener('input', saveStateDebounced);
$('ov-platforms').addEventListener('change', saveState);

function setBusy(on, label) {
  busy = on;
  $('ov-gen').disabled = on;
  if (on) setStatus(label || '생성 중...');
}

// 결과 카드 하나의 HTML. hasKo면 [게시용 | 한국어 검수] 두 칸, 아니면 한 칸.
function cardHtml(p) {
  const head = `<div class="ov-card-head"><h3>${p.icon} ${esc(p.label)} <span class="lang">${esc(p.lang)}</span></h3>` +
    `<span><button class="ov-btn small" type="button" data-phone="${p.key}" title="이 리뷰만 폰 텔레그램으로">📱</button> ` +
    `<button class="ov-btn small" type="button" data-copy="ov-out-${p.key}">복사</button></span></div>`;
  const foot = p.foot ? `<div class="ov-note">${esc(p.foot)}</div>` : '';
  if (p.hasKo) {
    return `<div class="ov-card" id="ov-card-${p.key}">${head}<div class="ov-pair">` +
      `<div class="ov-col"><label class="ov-lbl">게시용</label><textarea id="ov-out-${p.key}" class="ov-out" spellcheck="false"></textarea></div>` +
      `<div class="ov-col"><label class="ov-lbl">한국어 <span style="font-weight:400;color:#a1a1aa;font-size:11px;">(내용 검수용 역번역)</span></label><textarea id="ov-ko-${p.key}" class="ov-out" spellcheck="false" readonly></textarea></div>` +
      `</div>${foot}</div>`;
  }
  return `<div class="ov-card" id="ov-card-${p.key}">${head}` +
    `<textarea id="ov-out-${p.key}" class="ov-out" spellcheck="false"></textarea>${foot}</div>`;
}

async function genOne(p, src, apiKey) {
  // 협찬 대가성 문구는 샤오홍슈에만 (다른 플랫폼은 정책·하레 규칙상 본문에 자동 삽입하지 않음).
  const disclosure = (p.sponsor && $('ov-sponsor').checked) ? $('ov-disc').value.trim() : '';
  const pr = buildPrompt(p.key, { ...src, disclosure });
  const out = await generate({ apiKey, system: pr.system, user: pr.user, temperature: 0.7 });
  let main, ko = '';
  if (p.hasKo) { const s = splitKo(out); main = s.main; ko = s.ko; }
  else main = (out || '').trim();
  // 샤오홍슈 中文이 길이 상한을 넘기면(모델이 자주 무시함) 압축 패스를 한 번 더 돌려 줄인다.
  if (p.key === 'xhs' && main.length > XHS_MAX_TOTAL) {
    setStatus(`샤오홍슈 길이 초과(${main.length}자) — 줄이는 중...`);
    try {
      const sp = buildXiaohongshuShorten({ text: main });
      const short = splitKo(await generate({ apiKey, system: sp.system, user: sp.user, temperature: 0.4 }));
      if (short.main && short.main.length < main.length) { main = short.main; ko = short.ko || ko; }
    } catch (e) { console.warn('[overseas] shorten fail', e); }
  }
  const area = $(`ov-out-${p.key}`);
  if (area) area.value = main;
  if (p.hasKo) { const koArea = $(`ov-ko-${p.key}`); if (koArea) koArea.value = ko || '(한국어 번역을 못 받았어요 — 다시 생성해보세요)'; }
  lastResults[p.key] = { main, ko: p.hasKo ? (ko || '') : '' };
}

async function run() {
  if (busy) return;
  const src = readSource();
  if (!src) { setStatus('한국어 원문을 붙여넣으세요.', 'err'); return; }
  const sel = selectedPlatforms();
  if (!sel.length) { setStatus('생성할 플랫폼을 하나 이상 선택하세요.', 'err'); return; }
  const { apiKey } = await getSettings();
  if (!apiKey) { setStatus('설정에서 Gemini API 키부터 등록하세요.', 'err'); return; }

  setBusy(true, `${sel.length}개 플랫폼 생성 중...`);
  lastResults = {}; // 이번 생성분만 남긴다(화면과 일치).
  // 선택한 플랫폼 카드부터 그려두고(생성 중 표시) 하나씩 채운다.
  $('ov-results').innerHTML = sel.map(cardHtml).join('');
  sel.forEach((p) => { const a = $(`ov-out-${p.key}`); if (a) a.value = '⏳ 생성 중...'; });
  let ok = 0, fail = 0;
  try {
    for (const p of sel) {
      setStatus(`${p.label} 생성 중... (${ok + fail + 1}/${sel.length})`);
      try { await genOne(p, src, apiKey); ok++; }
      catch (e) {
        fail++; console.error('[overseas]', p.key, e);
        const a = $(`ov-out-${p.key}`); if (a) a.value = '(생성 실패 — 다시 시도해주세요)';
      }
    }
    if (fail && !ok) setStatus('생성 실패: 잠시 후 다시 시도해주세요.', 'err');
    else if (fail) setStatus(`${ok}개 완료, ${fail}개 실패. 실패한 건 다시 시도해주세요.`, 'warn');
    else setStatus(`${ok}개 생성 완료`, 'ok');
    await saveState();
  } finally {
    setBusy(false);
  }
}

$('ov-gen').addEventListener('click', run);

// ── 폰으로 보내기(텔레그램) — 플랫폼마다 메시지 한 개, 본문은 코드 블록이라 폰에서 복사 버튼 한 번 ──
function placeTitle() {
  const first = ($('ov-src').value || '').trim().split('\n')[0] || '';
  return first.slice(0, 60);
}
async function sendToPhone(keys) {
  const items = PLATFORMS.filter((p) => keys.includes(p.key))
    .map((p) => ({ p, text: ($(`ov-out-${p.key}`)?.value || '').trim() }))
    .filter((x) => x.text && !/^⏳|^\(생성 실패/.test(x.text));
  if (!items.length) { setStatus('보낼 리뷰가 없어요. 먼저 생성하세요.', 'err'); return; }
  setStatus(`폰으로 보내는 중... (${items.length}개)`);
  try {
    const title = placeTitle();
    if (items.length > 1 && title) await sendPlain(`📍 ${title}`);
    for (const { p, text } of items) {
      await sendCopyable({ heading: `${p.icon} ${p.label}${p.foot ? ' — ' + p.foot : ''}`, text });
    }
    setStatus(`폰 텔레그램으로 ${items.length}개 보냈어요`, 'ok');
  } catch (e) {
    setStatus(`보내기 실패: ${e.message}`, 'err');
  }
}
$('ov-send-phone').addEventListener('click', () => sendToPhone(Object.keys(lastResults)));
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-phone]');
  if (btn) sendToPhone([btn.dataset.phone]);
});

// 복사 버튼 (위임)
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-copy]');
  if (!btn) return;
  const text = $(btn.dataset.copy)?.value || '';
  if (!text.trim()) { setStatus('복사할 내용이 없어요.', 'err'); return; }
  try {
    await navigator.clipboard.writeText(text);
    const old = btn.textContent;
    btn.textContent = '✓ 복사됨';
    setTimeout(() => { btn.textContent = old; }, 1200);
  } catch (err) {
    setStatus(`복사 실패: ${err.message}`, 'err');
  }
});

renderPlatformChecks();
loadState();   // 체크박스 만든 뒤 저장된 상태(원문·선택·결과) 복원
fillLoadList();
