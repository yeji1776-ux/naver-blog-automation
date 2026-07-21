import { getSettings, listStyleSamples, addStyleSamples, deleteStyleSample, clearStyleSamples, listDraftInputs, saveDraftInput, deleteDraftInput, getDraftInput, getGuestMode, GUEST_MODE_KEY } from '../lib/settings.js';
import { generate } from '../lib/gemini.js';
import { buildDraftStage1, buildDraftStage2, stripMarkdown, detectCliches, buildTopKeywordAnalysis } from '../lib/prompts.js';
import { fetchRecentPosts, fetchPostBody } from '../lib/naver-scrape.js';
import { fetchFromUrl, blogSearchOpenUrl, blogSearchFetchUrl, extractRankedList } from '../lib/naver-search.js';
import { confirmDialog } from '../lib/ui-dialog.js';
import { SPEED_PRESETS, focusPostBodyPageScript, applyCenterAlignPageScript } from '../lib/auto-type.js';

const $ = (id) => document.getElementById(id);

const els = {
  topic: $('topic'),
  targetKw: $('target-kw'),
  targetKwField: $('target-kw-field'),
  userBody: $('userBody'),
  refs: $('refs'),
  sponsorFields: $('sponsor-fields'),
  spKeywords: $('sp-keywords'),
  spHashtags: $('sp-hashtags'),
  spDisclosure: $('sp-disclosure'),
  spDisclosurePos: $('sp-disclosure-pos'),
  spForbidden: $('sp-forbidden'),
  spExtra: $('sp-extra'),
  generate: $('generate'),
  regenStage1: $('regen-stage1'),
  regenFinal: $('regen-final'),
  status: $('status'),
  outFinal: $('output-final'),
  outStage1: $('output-stage1'),
  copy: $('copy'),
  autotype: $('autotype'),
  autotypeStop: $('autotype-stop'),
  autotypeSpeed: $('autotype-speed'),
  autotypeCenter: $('autotype-center'),
  sponsorCheck: $('sponsor-check'),
  styleCount: $('style-count'),
  styleList: $('style-list'),
  styleFetchN: $('style-fetch-n'),
  styleFetch: $('style-fetch'),
  styleClear: $('style-clear'),
  draftCount: $('draft-count'),
  draftList: $('draft-list'),
  draftSave: $('draft-save'),
  draftNew: $('draft-new'),
  draftPanel: $('draft-panel'),
  draftPanelClose: $('draft-panel-close'),
  draftBackdrop: $('draft-backdrop'),
  toggleDrafts: $('toggle-drafts'),
  inputToggle: $('input-toggle'),
  layout: $('layout'),
  autotypeSource: $('autotype-source'),
};

let lastFinal = '';
let lastStage1 = '';
let myBlogId = '';
let currentDraftId = null;  // 불러온 초안 항목 id — 재생성/입력 변경 시 자동 덮어쓰기 대상

document.querySelectorAll('input[name="postType"]').forEach(r => {
  r.addEventListener('change', () => {
    const sp = document.querySelector('input[name="postType"]:checked').value === 'sponsor';
    els.sponsorFields.hidden = !sp;
    // 협찬글은 '필수 키워드'가 타겟 역할 → 일반글에서만 타겟 키워드 필드를 보인다.
    if (els.targetKwField) els.targetKwField.hidden = sp;
  });
});

function setStatus(text, cls = '') { els.status.textContent = text; els.status.className = `status ${cls}`; }

function readSponsor() {
  const sp = document.querySelector('input[name="postType"]:checked').value === 'sponsor';
  if (!sp) return null;
  const parseCsv = (s) => s.split(/[,\n]/).map(t => t.trim()).filter(Boolean);
  return {
    keywords: parseCsv(els.spKeywords.value),
    hashtags: parseCsv(els.spHashtags.value),
    disclosure: els.spDisclosure.value.trim(),
    disclosurePosition: els.spDisclosurePos.value,
    forbidden: els.spForbidden.value.trim(),
    extra: els.spExtra.value.trim(),
  };
}

function fmtDate(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

async function renderStyleList() {
  const samples = await listStyleSamples(myBlogId);
  els.styleCount.textContent = samples.length;
  els.styleList.innerHTML = '';
  for (const s of samples) {
    const li = document.createElement('li');
    li.className = 'style-row';
    li.innerHTML = `
      <span class="style-title" title="${escapeHtml(s.title)}">${escapeHtml(s.title)}</span>
      <span class="style-date">${fmtDate(s.savedAt)}</span>
      <button class="style-del" data-logno="${s.logNo}" type="button">삭제</button>
    `;
    els.styleList.appendChild(li);
  }
  els.styleList.querySelectorAll('.style-del').forEach(btn => {
    btn.addEventListener('click', async () => {
      await deleteStyleSample(myBlogId, btn.dataset.logno);
      await renderStyleList();
    });
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

els.styleFetch.addEventListener('click', async () => {
  if (!myBlogId) { setStatus('설정에서 블로그 ID부터 등록하세요', 'err'); return; }
  const n = Number(els.styleFetchN.value);
  els.styleFetch.disabled = true;
  try {
    setStatus(`블로그 ${myBlogId} 최근 글 ${n}개 가져오는 중...`);
    const items = await fetchRecentPosts(myBlogId, n);
    const enriched = [];
    for (const it of items) {
      if (!it.logNo) continue;
      try {
        const body = await fetchPostBody(myBlogId, it.logNo);
        enriched.push({ ...it, body });
      } catch (e) {
        console.warn('body fail', it.link, e);
      }
    }
    const added = await addStyleSamples(myBlogId, enriched);
    await renderStyleList();
    setStatus(`${added.length}개 새로 저장 (중복 제외)`, 'ok');
  } catch (err) {
    setStatus(`불러오기 실패: ${err.message}`, 'err');
  } finally {
    els.styleFetch.disabled = false;
  }
});

els.styleClear.addEventListener('click', async () => {
  if (!(await confirmDialog('저장된 스타일 학습 글을 모두 삭제할까요?', { danger: true, okText: '삭제' }))) return;
  await clearStyleSamples(myBlogId);
  await renderStyleList();
  setStatus('전체 삭제됨', 'ok');
});

function verifySponsor(text, sponsor) {
  if (!sponsor) return null;
  const missing = [];
  const norm = (s) => s.replace(/\s+/g, '').toLowerCase();
  const haystack = norm(text);
  for (const k of sponsor.keywords) {
    if (!haystack.includes(norm(k))) missing.push(`키워드 "${k}"`);
  }
  for (const h of sponsor.hashtags) {
    const tag = h.startsWith('#') ? h : '#' + h;
    if (!haystack.includes(norm(tag))) missing.push(`해시태그 "${tag}"`);
  }
  if (sponsor.disclosure && !haystack.includes(norm(sponsor.disclosure))) {
    missing.push('고지 문구');
  }
  return missing;
}

function renderSponsorCheck(missing) {
  if (missing == null) { els.sponsorCheck.hidden = true; return; }
  els.sponsorCheck.hidden = false;
  if (missing.length === 0) {
    els.sponsorCheck.className = 'sponsor-check';
    els.sponsorCheck.innerHTML = '✅ 협찬 조건 모두 반영됨';
  } else {
    els.sponsorCheck.className = 'sponsor-check has-missing';
    els.sponsorCheck.innerHTML = `⚠️ 누락 항목:<ul>${missing.map(m => `<li>${m}</li>`).join('')}</ul>`;
  }
}

// mode: 'both' = 1차+2차 모두 / 'stage1' = 1차만 (2차 유지) / 'final' = 2차만 (현재 1차 재사용)
async function runGenerate(mode = 'both') {
  els.generate.disabled = true;
  els.regenStage1.disabled = true;
  els.regenFinal.disabled = true;
  els.copy.disabled = true;
  els.autotype.disabled = true;
  if (mode === 'both') {
    els.outStage1.textContent = '';
    els.outFinal.textContent = '';
    renderSponsorCheck(null);
  } else if (mode === 'stage1') {
    els.outStage1.textContent = '';
  } else if (mode === 'final') {
    els.outFinal.textContent = '';
    renderSponsorCheck(null);
  }

  try {
    const { apiKey } = await getSettings();
    if (!apiKey) throw new Error('설정에서 Gemini API 키를 먼저 등록하세요');

    const topic = els.topic.value.trim();
    // 일반글에서 고른 타겟 키워드(협찬글은 필수 키워드가 그 역할이라 여기선 비운다).
    const sponsor = readSponsor();
    const targetKeywords = sponsor ? '' : els.targetKw.value.trim();
    const userBody = els.userBody.value.trim();
    if (!userBody) throw new Error('"내가 직접 적을 본문"은 필수입니다 (AI는 이 내용을 각색만 합니다)');

    const refs = els.refs.value.trim();

    const samples = await listStyleSamples(myBlogId);
    const styleSamples = samples
      .filter(s => s.body)
      .map(s => ({ title: s.title, body: s.body }));

    if (mode === 'both' || mode === 'stage1') {
      setStatus('1차 초안 생성 중...');
      const p1 = buildDraftStage1({ topic, targetKeywords, userBody, refs, sponsor, styleSamples });
      const stage1Raw = await generate({ apiKey, system: p1.system, user: p1.user, temperature: 0.7 });
      lastStage1 = stripMarkdown(stage1Raw);
      els.outStage1.textContent = lastStage1;
    }

    if (mode === 'both' || mode === 'final') {
      if (!lastStage1 || !lastStage1.trim()) {
        throw new Error('2차는 1차 초안을 점검·교정해 만듭니다. 먼저 1차를 생성하세요.');
      }
      setStatus('2차 초안 생성 중 (1차를 점검·교정한 개선본)...');
      const p2 = buildDraftStage2({ sponsor, topic, targetKeywords, userBody, refs, stage1: lastStage1 });
      const finalRaw = await generate({ apiKey, system: p2.system, user: p2.user, temperature: 0.5 });
      lastFinal = stripMarkdown(finalRaw);
      els.outFinal.textContent = lastFinal;
      const missing = verifySponsor(lastFinal, sponsor);
      renderSponsorCheck(missing);
    }

    els.copy.disabled = !(lastStage1 || lastFinal);
    els.autotype.disabled = els.copy.disabled;
    els.regenStage1.hidden = false;
    els.regenFinal.hidden = false;

    // 불러온 초안이 있으면 새 1차/2차로 자동 덮어쓰기 → 다음에 불러와도 출력이 살아있음
    if (currentDraftId) {
      try {
        const existing = await getDraftInput(currentDraftId);
        if (existing) {
          await saveDraftInput({ ...existing, ...readCurrentInputs(), id: currentDraftId, name: existing.name });
          await renderDraftList();
        }
      } catch (e) { console.warn('auto-save loaded draft failed', e); }
    }
    persistForAnalysis();
    let base = currentDraftId ? '완료 (저장된 초안 자동 갱신됨)' : '완료';
    if (mode === 'stage1') base += " — 1차 확인/수정 후 ‘✨ 2차로 개선’을 누르세요";
    const cliches = [...new Set([...detectCliches(lastStage1), ...detectCliches(lastFinal)])];
    if (cliches.length) {
      setStatus(`${base} · ⚠ 클리셰 ${cliches.length}개 감지 (직접 수정 권장): ${cliches.join(', ')}`, 'warn');
    } else {
      setStatus(base, 'ok');
    }
  } catch (err) {
    console.error(err);
    setStatus(`실패: ${err.message}`, 'err');
  } finally {
    els.generate.disabled = false;
    els.regenStage1.disabled = false;
    els.regenFinal.disabled = false;
  }
}

els.generate.addEventListener('click', () => runGenerate('stage1'));
els.regenStage1.addEventListener('click', () => runGenerate('stage1'));
els.regenFinal.addEventListener('click', () => runGenerate('final'));

els.copy.addEventListener('click', async () => {
  const which = els.autotypeSource.value;
  const text = which === 'stage1' ? lastStage1 : lastFinal;
  await navigator.clipboard.writeText(text);
  setStatus(`클립보드 복사됨 (${which === 'stage1' ? '1차' : '최종'})`, 'ok');
});

// 출력 영역을 직접 수정하면 변수에 즉시 반영 → 복사/블로그 자동작성/저장이 수정본을 사용.
// (innerText로 읽어 contenteditable의 줄바꿈을 \n으로 정규화)
els.outStage1.addEventListener('input', () => { lastStage1 = els.outStage1.innerText; persistForAnalysisDebounced(); });
els.outFinal.addEventListener('input', () => {
  lastFinal = els.outFinal.innerText;
  renderSponsorCheck(verifySponsor(lastFinal, readSponsor()));
  persistForAnalysisDebounced();
});

// 분석 탭이 "최근 초안 불러오기"로 읽어갈 수 있게 마지막 1차/2차를 storage에 보관.
function persistForAnalysis() {
  try {
    chrome.storage.local.set({ 'hare:lastDrafts': { stage1: lastStage1 || '', final: lastFinal || '', ts: Date.now() } });
  } catch (_) {}
}
let _persistT = null;
function persistForAnalysisDebounced() {
  clearTimeout(_persistT);
  _persistT = setTimeout(persistForAnalysis, 600);
}


// ────────────────────────────────────────────────────────────
// 블로그 본문 자동 입력 — 네이버 글쓰기 페이지의 본문에 사람처럼 타이핑.
// ⚠️ SE ONE은 JS 합성 입력(execCommand/composition/paste 흉내)을 내부 저장 모델에 반영하지 않아
//    화면엔 보여도 저장하면 사라진다. 그래서 chrome.debugger(Input.insertText)로 브라우저 레벨의
//    "진짜" 키 입력을 보낸다 → 에디터가 정상 등록(타이핑으로 인식 → 저품질 위험 없음) → 저장됨.
// 발행/임시저장은 하지 않는다(본문만 채움). 마크다운은 이미 stripMarkdown 된 상태.
// ────────────────────────────────────────────────────────────
let autoTypePostTab = null;
let autoTypeAbort = false;

async function findWriteTab() {
  // 1순위: 현재 활성 탭이 네이버 블로그면 그대로 사용.
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active && active.url && /^https:\/\/blog\.naver\.com\//.test(active.url)) return active;
  // 2순위: 열린 네이버 블로그 탭 중 글쓰기로 보이는 것.
  const tabs = await chrome.tabs.query({ url: ['https://blog.naver.com/*'] });
  const write = tabs.find(t => t.url && /(Redirect=Write|PostWriteForm|postwrite|GoBlogWrite)/i.test(t.url));
  if (write) return write;
  return tabs[0] || null;
}

const _sleep = (ms) => new Promise(r => setTimeout(r, ms));
const _rand = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
function dbgSend(tabId, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params || {}, (res) => {
      const e = chrome.runtime.lastError;
      if (e) reject(new Error(e.message)); else resolve(res);
    });
  });
}
function dbgAttach(tabId) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, '1.3', () => {
      const e = chrome.runtime.lastError;
      if (e) reject(new Error(e.message)); else resolve();
    });
  });
}
function dbgDetach(tabId) {
  return new Promise((resolve) => {
    try { chrome.debugger.detach({ tabId }, () => { void chrome.runtime.lastError; resolve(); }); }
    catch (_) { resolve(); }
  });
}
async function pressEnter(tabId) {
  const base = { windowsVirtualKeyCode: 13, code: 'Enter', key: 'Enter' };
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}
// 사람처럼 보이게 — 실제 Backspace 키 이벤트로 방금 친 글자를 지운다.
async function backspaceOnce(tabId) {
  const base = { windowsVirtualKeyCode: 8, code: 'Backspace', key: 'Backspace' };
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}
async function pressBackspace(tabId, n = 1) {
  for (let k = 0; k < n; k++) {
    await backspaceOnce(tabId);
    await _sleep(_rand(45, 110));
  }
}
// 한글 자모 progressive 입력 — 두벌식 키보드로 한 글자를 한 키씩 쌓아 올리는 과정을
// 그대로 재현한다(겹모음·겹받침은 두 번에 나눠 친다). debugger 경로라 insertText 후
// 진짜 Backspace로 직전 조합을 지우고 다음 조합을 넣는다.
// 예) 닭 = ㄷ → 다 → 달 → 닭,  과 = ㄱ → 고 → 과
const _CHO_LIST = ['ㄱ','ㄲ','ㄴ','ㄷ','ㄸ','ㄹ','ㅁ','ㅂ','ㅃ','ㅅ','ㅆ','ㅇ','ㅈ','ㅉ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
// 겹모음(중성) → 입력 중간 단계 인덱스. 두벌식에서 두 키로 만들어지는 것만.
// ㅘ=ㅗ+ㅏ, ㅙ=ㅗ+ㅐ, ㅚ=ㅗ+ㅣ, ㅝ=ㅜ+ㅓ, ㅞ=ㅜ+ㅔ, ㅟ=ㅜ+ㅣ, ㅢ=ㅡ+ㅣ
const _JUNG_BASE = { 9: 8, 10: 8, 11: 8, 14: 13, 15: 13, 16: 13, 19: 18 };
// 겹받침(종성) → 입력 중간 단계 인덱스. 두벌식에서 두 키로 만들어지는 것만.
// (ㄲ·ㅆ은 한 키라 분해하지 않음)
const _JONG_BASE = { 3: 1, 5: 4, 6: 4, 9: 8, 10: 8, 11: 8, 12: 8, 13: 8, 14: 8, 15: 8, 18: 17 };
function _decomposeHangul(ch) {
  const c = ch.charCodeAt(0) - 0xAC00;
  if (c < 0 || c > 11171) return null;
  return { cho: Math.floor(c / 588), jung: Math.floor((c % 588) / 28), jong: c % 28 };
}
function _composeHangul(cho, jung, jong = 0) {
  return String.fromCharCode(0xAC00 + cho * 588 + jung * 28 + jong);
}
// 한 음절을 화면에 순서대로 나타날 "단계별 문자열" 목록으로 — 키 하나당 한 단계.
function _hangulKeystrokeSteps(d) {
  const steps = [_CHO_LIST[d.cho]];                 // 초성만
  const jungSteps = _JUNG_BASE[d.jung] != null ? [_JUNG_BASE[d.jung], d.jung] : [d.jung];
  for (const jg of jungSteps) steps.push(_composeHangul(d.cho, jg, 0));
  if (d.jong !== 0) {
    const jongSteps = _JONG_BASE[d.jong] != null ? [_JONG_BASE[d.jong], d.jong] : [d.jong];
    for (const jo of jongSteps) steps.push(_composeHangul(d.cho, d.jung, jo));
  }
  return steps;
}
async function typeHangulViaDebugger(tabId, ch, cfg) {
  const d = _decomposeHangul(ch);
  if (!d) return false;
  const jamoMin = cfg.jamoMinMs || 28;
  const jamoMax = cfg.jamoMaxMs || 70;
  const steps = _hangulKeystrokeSteps(d);
  await dbgSend(tabId, 'Input.insertText', { text: steps[0] });
  for (let k = 1; k < steps.length; k++) {
    await _sleep(_rand(jamoMin, jamoMax));
    await backspaceOnce(tabId);                     // 직전 조합 지우고
    await dbgSend(tabId, 'Input.insertText', { text: steps[k] });  // 한 키 더 누른 조합
  }
  return true;
}
// 한글 음절의 중성을 ±1 흔들어 "근접 오타"를 만든다 (예: 지 → 자/저). 한글이 아니면 null.
function hangulNearMiss(ch) {
  const code = ch.charCodeAt(0);
  if (code < 0xAC00 || code > 0xD7A3) return null;
  const s = code - 0xAC00;
  const cho = Math.floor(s / 588);
  const jung = Math.floor((s % 588) / 28);
  const jong = s % 28;
  const njung = (jung + (Math.random() < 0.5 ? 1 : 20)) % 21; // +1 또는 -1(=+20)
  if (njung === jung) return null;
  return String.fromCharCode(0xAC00 + (cho * 21 + njung) * 28 + jong);
}
// 전체 선택 — 진짜 Cmd+A(맥)/Ctrl+A. 에디터의 실제 selection을 잡아야 정렬이 전체에 적용됨.
async function selectAllViaDebugger(tabId) {
  const isMac = /mac/i.test(navigator.platform || navigator.userAgent || '');
  const mod = isMac ? 4 : 2;  // CDP modifiers: Ctrl=2, Meta(Cmd)=4
  const base = { windowsVirtualKeyCode: 65, code: 'KeyA', key: 'a', modifiers: mod };
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}
async function typeViaDebugger(tabId, text, cfg) {
  const chars = Array.from(text.replace(/\s+$/, ''));
  const typoRate = cfg.typoRate ?? 0.05;
  let typed = 0;
  for (let i = 0; i < chars.length; i++) {
    if (autoTypeAbort) break;
    const ch = chars[i];
    if (ch === '\r') continue;
    if (ch === '\n') {
      await pressEnter(tabId);
      typed++;
      await _sleep(_rand(cfg.paraPauseMin || 350, cfg.paraPauseMax || 800));
      continue;
    }
    // 사람처럼 — 한글 글자에서 가끔(typoRate) 근접 오타를 쳤다가 백스페이스로 지우고 다시 친다.
    if (Math.random() < typoRate) {
      const wrong = hangulNearMiss(ch);
      if (wrong) {
        await dbgSend(tabId, 'Input.insertText', { text: wrong });
        await _sleep(_rand(140, 360));   // 오타 인지하는 텀
        await pressBackspace(tabId, 1);
        await _sleep(_rand(90, 220));
      }
    }
    // 한글 음절은 자모 단위(초성→중성→종성)로 또박또박, 그 외 문자는 그대로 한 번에.
    const isHangul = ch.charCodeAt(0) >= 0xAC00 && ch.charCodeAt(0) <= 0xD7A3;
    let done = false;
    if (isHangul) done = await typeHangulViaDebugger(tabId, ch, cfg);
    if (!done) await dbgSend(tabId, 'Input.insertText', { text: ch });
    typed++;
    const fast = /[ ,.!?·~]/.test(ch);
    await _sleep(_rand(
      fast ? Math.floor(cfg.minMs * 0.6) : cfg.minMs,
      fast ? Math.floor(cfg.maxMs * 0.7) : cfg.maxMs,
    ));
  }
  return typed;
}

els.autotype.addEventListener('click', async () => {
  if (!myBlogId) { setStatus('설정에서 블로그 ID부터 등록하세요', 'err'); return; }
  const which = els.autotypeSource.value;
  const text = (which === 'stage1' ? lastStage1 : lastFinal) || '';
  if (!text.trim()) { setStatus('타이핑할 본문이 없습니다', 'err'); return; }

  els.autotype.disabled = true;
  els.copy.disabled = true;
  els.autotypeStop.hidden = false;
  autoTypeAbort = false;
  const cfg = { ...(SPEED_PRESETS[els.autotypeSpeed.value] || SPEED_PRESETS.normal) };
  // 블로그 본문은 더 천천히 + 사람처럼 오타 교정(약 2%)
  cfg.minMs = Math.round(cfg.minMs * 1.6);
  cfg.maxMs = Math.round(cfg.maxMs * 1.6);
  cfg.typoRate = 0.02;
  let attached = false;
  try {
    const tab = await findWriteTab();
    if (!tab) { setStatus('네이버 글쓰기 페이지를 먼저 열어주세요', 'err'); return; }
    autoTypePostTab = tab;

    // 1) 본문 컴포넌트 포커스 + 캐럿 배치 (글감/제목 제외, .se-content 안 가장 넓은 본문)
    setStatus('본문 포커스 중...');
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: focusPostBodyPageScript,
    });
    const real = results.map(r => r && r.result).filter(r => r && !r.skipped);
    const focused = real.find(r => r.ok);
    if (!focused) {
      const reason = real[0] ? (real[0].reason || 'unknown') : '에디터 프레임을 찾지 못함';
      const hint = reason === 'body-not-found' ? ' (글쓰기 페이지가 맞는지 확인하세요)' : '';
      setStatus(`본문 입력 실패: ${reason}${hint}`, 'err');
      return;
    }

    // 2) chrome.debugger로 진짜 키 입력 전송
    setStatus('본문에 타이핑 중... (이 탭/창을 그대로 두세요)');
    await dbgAttach(tab.id);
    attached = true;
    let typed = 0;
    let alignNote = '';
    try {
      typed = await typeViaDebugger(tab.id, text, cfg);
      // 가운데 정렬(모바일 최적) — 전체 선택(진짜 Cmd+A) 후 툴바 정렬 버튼 클릭
      if (!autoTypeAbort && els.autotypeCenter.checked) {
        setStatus('가운데 정렬 적용 중...');
        await selectAllViaDebugger(tab.id);
        await _sleep(250);
        const ar = await chrome.scripting.executeScript({
          target: { tabId: tab.id, allFrames: true },
          func: applyCenterAlignPageScript,
        });
        const aReal = ar.map(r => r && r.result).filter(r => r && !r.skipped);
        if (!aReal.find(r => r.ok)) {
          const r = aReal[0] ? (aReal[0].reason || 'unknown') : '에디터 프레임 못 찾음';
          alignNote = ` (정렬 실패: ${r} — 수동 정렬 필요)`;
        }
      }
    } finally {
      await dbgDetach(tab.id);
      attached = false;
    }
    if (autoTypeAbort) setStatus(`중지됨 (${typed}자 입력). 저장 후 본문 확인.`, '');
    else setStatus(`본문 입력 완료 (${typed}자)${alignNote}. 저장해 본문이 남는지 확인하고 직접 발행하세요.`, alignNote ? '' : 'ok');
  } catch (err) {
    console.error(err);
    if (attached && autoTypePostTab) { try { await dbgDetach(autoTypePostTab.id); } catch (_) {} }
    const msg = /Cannot access|Another debugger|Debugger is already attached/i.test(err.message)
      ? `${err.message} — 이 탭의 DevTools(F12)를 닫고 다시 시도하세요`
      : err.message;
    setStatus(`실패: ${msg}`, 'err');
  } finally {
    els.autotypeStop.hidden = true;
    els.autotype.disabled = false;
    els.copy.disabled = false;
    autoTypePostTab = null;
  }
});

els.autotypeStop.addEventListener('click', () => {
  autoTypeAbort = true;
  setStatus('중지 요청됨...', '');
});


// ────────────────────────────────────────────────────────────
// 초안 입력 저장소
// ────────────────────────────────────────────────────────────
function readCurrentInputs() {
  const postType = document.querySelector('input[name="postType"]:checked').value;
  return {
    postType,
    topic: els.topic.value,
    targetKeywords: els.targetKw.value,
    userBody: els.userBody.value,
    refs: els.refs.value,
    sponsor: {
      keywords: els.spKeywords.value,
      hashtags: els.spHashtags.value,
      disclosure: els.spDisclosure.value,
      disclosurePosition: els.spDisclosurePos.value,
      forbidden: els.spForbidden.value,
      extra: els.spExtra.value,
    },
    // 생성된 초안도 함께 저장 — 불러올 때 1차/2차 그대로 복원
    stage1: lastStage1 || '',
    final: lastFinal || '',
  };
}
function applyDraftInput(d) {
  if (!d) return;
  currentDraftId = d.id || null;
  const radio = document.querySelector(`input[name="postType"][value="${d.postType || 'normal'}"]`);
  if (radio) { radio.checked = true; radio.dispatchEvent(new Event('change', { bubbles: true })); }
  els.topic.value = d.topic || '';
  els.targetKw.value = d.targetKeywords || '';
  els.userBody.value = d.userBody || '';
  els.refs.value = d.refs || '';
  const sp = d.sponsor || {};
  els.spKeywords.value = sp.keywords || '';
  els.spHashtags.value = sp.hashtags || '';
  els.spDisclosure.value = sp.disclosure || '';
  els.spDisclosurePos.value = sp.disclosurePosition || '하단';
  els.spForbidden.value = sp.forbidden || '';
  els.spExtra.value = sp.extra || '';
  // 저장된 1차/2차 초안 복원
  lastStage1 = d.stage1 || '';
  lastFinal = d.final || '';
  els.outStage1.textContent = lastStage1;
  els.outFinal.textContent = lastFinal;
  const hasOutput = !!(lastStage1 || lastFinal);
  els.copy.disabled = !hasOutput;
  els.autotype.disabled = !hasOutput;
  els.regenStage1.hidden = !hasOutput;
  els.regenFinal.hidden = !hasOutput;
  // 협찬 체크 재계산
  if (d.postType === 'sponsor' && lastFinal) {
    const sponsor = readSponsor();
    renderSponsorCheck(verifySponsor(lastFinal, sponsor));
  } else {
    renderSponsorCheck(null);
  }
}
async function renderDraftList() {
  const list = await listDraftInputs();
  els.draftCount.textContent = list.length;
  els.draftList.innerHTML = '';
  for (const d of list) {
    const li = document.createElement('li');
    li.className = 'draft-panel-row';
    li.dataset.id = d.id;
    li.innerHTML = `
      <div class="info">
        <h4>${escapeHtml(d.name)}</h4>
        <div class="meta">${fmtDate(d.savedAt)} · ${d.postType === 'sponsor' ? '협찬글' : '일반글'}</div>
      </div>
      <button class="del-btn" type="button">삭제</button>
    `;
    // 행 전체 클릭 → 불러오기 (드로어 자동 닫힘)
    li.addEventListener('click', async (e) => {
      if (e.target.classList.contains('del-btn')) return;
      const item = await getDraftInput(d.id);
      applyDraftInput(item);
      toggleDraftPanel(false);
      setStatus(`"${item.name}" 불러옴`, 'ok');
    });
    li.querySelector('.del-btn').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!(await confirmDialog('이 초안 입력을 삭제할까요?', { danger: true, okText: '삭제' }))) return;
      await deleteDraftInput(d.id);
      await renderDraftList();
    });
    els.draftList.appendChild(li);
  }
}

function toggleDraftPanel(force) {
  const isOpen = els.draftPanel.dataset.open === 'true';
  const next = typeof force === 'boolean' ? force : !isOpen;
  els.draftPanel.dataset.open = String(next);
  els.draftBackdrop.dataset.open = String(next);
  els.toggleDrafts.setAttribute('aria-expanded', String(next));
}

els.toggleDrafts.addEventListener('click', async () => {
  const willOpen = els.draftPanel.dataset.open !== 'true';
  if (willOpen) await renderDraftList();
  toggleDraftPanel(willOpen);
});
els.draftPanelClose.addEventListener('click', () => toggleDraftPanel(false));
els.draftBackdrop.addEventListener('click', () => toggleDraftPanel(false));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && els.draftPanel.dataset.open === 'true') toggleDraftPanel(false);
});
function resetDraftForm() {
  // 폼 비우기
  const normal = document.querySelector('input[name="postType"][value="normal"]');
  if (normal) { normal.checked = true; normal.dispatchEvent(new Event('change', { bubbles: true })); }
  els.topic.value = '';
  els.targetKw.value = '';
  els.userBody.value = '';
  els.refs.value = '';
  els.spKeywords.value = '';
  els.spHashtags.value = '';
  els.spDisclosure.value = '';
  els.spDisclosurePos.value = '하단';
  els.spForbidden.value = '';
  els.spExtra.value = '';
  // 결과 비우기
  lastStage1 = '';
  lastFinal = '';
  els.outStage1.textContent = '';
  els.outFinal.textContent = '';
  els.copy.disabled = true;
  els.autotype.disabled = true;
  els.regenStage1.hidden = true;
  els.regenFinal.hidden = true;
  renderSponsorCheck(null);
  // 불러온 항목 추적 해제
  currentDraftId = null;
  setStatus('새 초안 시작', 'ok');
  els.topic.focus();
}
els.draftNew.addEventListener('click', async () => {
  const hasContent = els.topic.value.trim() || els.userBody.value.trim() || lastStage1 || lastFinal;
  if (hasContent && !(await confirmDialog('현재 입력과 결과를 모두 비우고 새로 시작할까요?\n\n(저장된 항목은 그대로 남습니다)', { okText: '새로 시작' }))) return;
  resetDraftForm();
});

els.draftSave.addEventListener('click', async () => {
  const inputs = readCurrentInputs();
  const fallback = `초안 ${fmtDate(Date.now())}`;
  const name = (inputs.topic || '').trim() || fallback;
  // 불러온 초안이 있으면 그 항목에 덮어쓰기, 없으면 새로 생성
  const saved = await saveDraftInput({ id: currentDraftId || undefined, name, ...inputs });
  currentDraftId = saved.id;
  await renderDraftList();
  setStatus(currentDraftId === saved.id ? `"${name}" 갱신됨` : `"${name}" 저장됨`, 'ok');
});

// ────────────────────────────────────────────────────────────
// 입력 컬럼 접기/펴기
// ────────────────────────────────────────────────────────────
const COLLAPSE_KEY = 'draft_input_collapsed';
function applyCollapse(collapsed) {
  els.layout.classList.toggle('input-collapsed', collapsed);
  els.inputToggle.setAttribute('aria-expanded', String(!collapsed));
  els.inputToggle.querySelector('.input-toggle-label').textContent = collapsed ? '입력 펴기 ▶' : '◀ 입력 접기';
}
els.inputToggle.addEventListener('click', async () => {
  const next = !els.layout.classList.contains('input-collapsed');
  applyCollapse(next);
  try { await chrome.storage.local.set({ [COLLAPSE_KEY]: next }); } catch (_) {}
});

async function init() {
  const s = await getSettings();
  myBlogId = s.myBlogId;
  if (!myBlogId) {
    setStatus('설정에서 블로그 ID를 먼저 등록하세요', 'err');
  }
  try {
    const r = await chrome.storage.local.get(COLLAPSE_KEY);
    applyCollapse(!!r[COLLAPSE_KEY]);
  } catch (_) { applyCollapse(false); }
  await Promise.all([renderStyleList(), renderDraftList()]);
}
init();

// ── 가게 이름으로 상위 글 키워드 역분석 ──────────────────────────
// 글 쓰기 전, 가게 이름(검색어)으로 상위 글을 긁어 그들이 노린 대표 검색어를 역추출.
let kwrKeywords = [];  // [{ keyword, count, comp, why }]

function kwrSetStatus(t, cls = '') { const s = $('kwr-status'); if (s) { s.textContent = t; s.className = `status ${cls}`; } }
function kwrCompBadge(comp) {
  const c = String(comp || '');
  const color = c === '낮음' ? '#16a34a' : (c === '높음' ? '#dc2626' : (c === '보통' ? '#ca8a04' : ''));
  return color ? ` <span style="font-size:10px;color:${color}">경쟁 ${escapeHtml(c)}</span>` : '';
}
function kwrRender() {
  const out = $('kwr-out');
  if (!out) return;
  out.innerHTML = kwrKeywords.map((k, i) =>
    `<button type="button" data-kwr-add="${i}" title="${escapeHtml(k.why || '')}" style="margin:2px 4px 2px 0;padding:5px 9px;font-size:12px;border:1px solid #d4d4d8;border-radius:14px;background:#fff;cursor:pointer;color:#a16207;">+ ${escapeHtml(k.keyword)}${k.count > 1 ? ` <b style="color:#2563eb">×${k.count}</b>` : ''}${kwrCompBadge(k.comp)}</button>`
  ).join('');
}

async function kwrRun() {
  const q = $('kwr-query').value.trim();
  if (!q) { kwrSetStatus('가게 이름이나 검색어를 입력하세요.', 'err'); return; }
  const btn = $('kwr-run');
  try {
    btn.disabled = true;
    const { apiKey } = await getSettings();
    if (!apiKey) { kwrSetStatus('설정에서 Gemini API 키를 먼저 등록하세요.', 'err'); return; }
    kwrSetStatus(`"${q}" 상위 글 불러오는 중...`);
    // 데스크탑 블로그 탭에서 상위 글 목록(사용자가 보는 화면 기준).
    let list = [];
    for (const url of [blogSearchOpenUrl(q), blogSearchFetchUrl(q)]) {
      try {
        const res = await fetch(url, { credentials: 'omit' });
        if (!res.ok) continue;
        list = extractRankedList(await res.text());
        if (list.length) break;
      } catch (_) { /* 다음 URL */ }
    }
    if (!list.length) { kwrSetStatus('상위 글을 찾지 못했어요. 검색어를 확인해주세요.', 'err'); return; }
    const refs = list.slice(0, 5);
    const posts = [];
    for (let i = 0; i < refs.length; i++) {
      kwrSetStatus(`상위 글 읽는 중... ${i + 1}/${refs.length}`);
      try {
        const post = await fetchFromUrl(`https://blog.naver.com/${refs[i].blogId}/${refs[i].logNo}`);
        posts.push({ rank: i + 1, title: post.title, body: post.body });
      } catch (_) { /* 실패한 글은 건너뜀 */ }
      await new Promise((r) => setTimeout(r, 350));
    }
    if (!posts.length) { kwrSetStatus('상위 글 본문을 불러오지 못했어요.', 'err'); return; }
    kwrSetStatus('상위 글들이 노린 키워드 역추출 중... (Gemini)');
    const p = buildTopKeywordAnalysis({ query: q, posts });
    const raw = await generate({ apiKey, system: p.system, user: p.user, temperature: 0.3, jsonMode: true, disableThinking: true });
    let kws = [];
    try { kws = JSON.parse(raw)?.keywords; } catch (_) { kws = []; }
    kwrKeywords = (Array.isArray(kws) ? kws : [])
      .filter((k) => k && k.keyword)
      .map((k) => ({ keyword: String(k.keyword).trim(), count: parseInt(k.count, 10) || 1, comp: String(k.comp || ''), why: String(k.why || '') }));
    kwrRender();
    if (!kwrKeywords.length) kwrSetStatus('추출된 키워드가 없어요. 다시 시도해보세요.', 'warn');
    else kwrSetStatus(`상위 ${posts.length}개 글에서 승부 키워드 ${kwrKeywords.length}개 — 경쟁 낮은 것부터, 눌러서 추가하세요.`, 'ok');
  } catch (err) {
    console.error('[kwrRun]', err);
    kwrSetStatus(`분석 실패: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

$('kwr-run').addEventListener('click', kwrRun);
$('kwr-query').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); kwrRun(); } });
$('kwr-out').addEventListener('click', (e) => {
  const chip = e.target.closest('[data-kwr-add]');
  if (!chip) return;
  const k = kwrKeywords[parseInt(chip.getAttribute('data-kwr-add'), 10)];
  if (!k) return;
  const sponsor = document.querySelector('input[name="postType"]:checked')?.value === 'sponsor';
  if (sponsor) {
    const el = $('sp-keywords');
    const parts = el.value.split(',').map((s) => s.trim()).filter(Boolean);
    if (!parts.includes(k.keyword)) parts.push(k.keyword);
    el.value = parts.join(', ');
    kwrSetStatus(`필수 키워드에 "${k.keyword}" 추가`, 'ok');
  } else {
    // 일반글: 고른 키워드를 '타겟 키워드'로 — 제목·본문에 강하게 반영된다.
    const el = $('target-kw');
    const cur = el.value.trim();
    el.value = cur ? (cur.includes(k.keyword) ? cur : `${cur}, ${k.keyword}`) : k.keyword;
    kwrSetStatus(`타겟 키워드에 "${k.keyword}" 추가`, 'ok');
  }
  chip.style.opacity = '0.5';
});

// ── 1차·2차 영역 드래그 크기 조절 ──────────────────────────────
// 가운데 구분선을 끌어 1차/2차 박스 비율을 조절. 세로 배치(기본)=위아래,
// 가로 배치(≥1100px)=좌우. 브레이크포인트를 넘으면 인라인 크기를 초기화해
// CSS 기본값(반반)으로 되돌린다.
(function initPaneResizer() {
  const split = document.getElementById('output-view');
  const resizer = document.getElementById('pane-resizer');
  if (!split || !resizer) return;
  const GUTTER = 8, MIN = 70;
  const isHorizontal = () => window.matchMedia('(min-width: 1100px)').matches;
  let dragging = false;

  resizer.addEventListener('pointerdown', (e) => {
    dragging = true;
    resizer.classList.add('dragging');
    try { resizer.setPointerCapture(e.pointerId); } catch {}
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });

  resizer.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const rect = split.getBoundingClientRect();
    if (isHorizontal()) {
      let x = e.clientX - rect.left;
      x = Math.max(MIN, Math.min(rect.width - MIN - GUTTER, x));
      split.style.gridTemplateColumns = `${x}px ${GUTTER}px 1fr`;
      split.style.gridTemplateRows = '1fr';
    } else {
      let y = e.clientY - rect.top;
      y = Math.max(MIN, Math.min(rect.height - MIN - GUTTER, y));
      split.style.gridTemplateRows = `${y}px ${GUTTER}px 1fr`;
      split.style.gridTemplateColumns = '1fr';
    }
  });

  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    resizer.classList.remove('dragging');
    document.body.style.userSelect = '';
    try { resizer.releasePointerCapture(e.pointerId); } catch {}
  };
  resizer.addEventListener('pointerup', end);
  resizer.addEventListener('pointercancel', end);
  // 더블클릭으로 반반 리셋
  resizer.addEventListener('dblclick', () => {
    split.style.gridTemplateRows = '';
    split.style.gridTemplateColumns = '';
  });

  let wasHorizontal = isHorizontal();
  window.addEventListener('resize', () => {
    const now = isHorizontal();
    if (now !== wasHorizontal) {
      wasHorizontal = now;
      split.style.gridTemplateRows = '';
      split.style.gridTemplateColumns = '';
    }
  });
})();

// ── 손님 모드 ────────────────────────────────────────────────
// 켜지면 자동작성(블로그에 작성) 관련 UI(.guest-hide)를 숨긴다. 설정에서 켜고 끄며,
// 사이드패널이 열려 있어도 storage 변경을 감지해 즉시 반영한다.
function applyGuestMode(on) {
  document.body.classList.toggle('guest-mode', !!on);
}
getGuestMode().then(applyGuestMode).catch(() => {});
if (chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[GUEST_MODE_KEY]) applyGuestMode(changes[GUEST_MODE_KEY].newValue === true);
  });
}
