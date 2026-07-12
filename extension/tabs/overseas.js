import { getSettings, listAnalyses } from '../lib/settings.js';
import { generate } from '../lib/gemini.js';
import { buildXiaohongshu, buildGoogleReview, buildXiaohongshuShorten } from '../lib/prompts.js';

const XHS_MAX_TOTAL = 1000;   // 외국어(中文) 결과가 이 길이를 넘으면 압축 패스를 한 번 더 돌린다.

// 한 번의 생성으로 [외국어] + 「===KO===」 + [한국어 검수번역]을 함께 받는다. 구분자로 쪼갠다.
function splitKo(text) {
  const t = (text || '').trim();
  const parts = t.split(/\n?\s*={2,}\s*KO\s*={2,}\s*\n?/i);
  if (parts.length >= 2) return { main: parts[0].trim(), ko: parts.slice(1).join('\n').trim() };
  return { main: t, ko: '' };
}

const $ = (id) => document.getElementById(id);
function setStatus(t, cls = '') { const s = $('ov-status'); s.textContent = t; s.className = `status ${cls}`; }

let busy = false;

// 협찬 대가성 기본 문구(중국어) — 공정위 추천·보증 심사지침 취지(대가 받은 사실을 본문 앞에 명확히).
// 수정 가능. 샤오홍슈 본문 맨 앞에 그대로 들어간다.
const DEFAULT_DISCLOSURE_ZH = '声明：本文为商家提供产品或赞助后撰写的真实体验分享。';

// 협찬 체크 토글 — 켜면 대가성 문구 입력칸을 보이고 기본 문구를 채운다.
$('ov-sponsor').addEventListener('change', (e) => {
  const on = e.target.checked;
  $('ov-disc-wrap').classList.toggle('hidden', !on);
  if (on && !$('ov-disc').value.trim()) $('ov-disc').value = DEFAULT_DISCLOSURE_ZH;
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

// 최근 분석 글 드롭다운 채우기 — 선택 시 원문 textarea에 채운다.
async function fillLoadList() {
  try {
    const list = await listAnalyses();
    const sel = $('ov-load');
    for (const a of list) {
      const title = (a.title || '').trim() || '(제목 없음)';
      const opt = document.createElement('option');
      opt.value = a.id;
      opt.textContent = title.length > 40 ? title.slice(0, 40) + '…' : title;
      sel.appendChild(opt);
    }
    sel._byId = new Map(list.map((a) => [a.id, a]));
  } catch (_) { /* 무시 — 수동 붙여넣기로도 충분 */ }
}

$('ov-load').addEventListener('change', (e) => {
  const sel = e.target;
  const a = sel._byId?.get(sel.value);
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
  setStatus('원문을 불러왔어요. 생성 버튼을 눌러주세요.', 'ok');
});

function setBusy(on, label) {
  busy = on;
  ['ov-gen-both', 'ov-gen-xhs', 'ov-gen-google'].forEach((id) => { $(id).disabled = on; });
  if (on) setStatus(label || '생성 중...');
}

async function genOne(kind, src, apiKey) {
  // 협찬 대가성 문구는 샤오홍슈에만 (구글리뷰는 정책상 협찬 표기 안 넣음).
  const disclosure = $('ov-sponsor').checked ? $('ov-disc').value.trim() : '';
  const p = kind === 'xhs'
    ? buildXiaohongshu({ ...src, disclosure })
    : buildGoogleReview(src);
  const out = await generate({ apiKey, system: p.system, user: p.user, temperature: 0.7 });
  let { main, ko } = splitKo(out);
  // 샤오홍슈 中文이 길이 상한을 넘기면(모델이 자주 무시함) 압축 패스를 한 번 더 돌려 줄인다.
  // (압축 프롬프트도 中文 + ===KO=== + 한국어를 함께 반환하므로 다시 쪼갠다.)
  if (kind === 'xhs' && main.length > XHS_MAX_TOTAL) {
    setStatus(`길이 초과(${main.length}자) — 줄이는 중...`);
    try {
      const sp = buildXiaohongshuShorten({ text: main });
      const short = splitKo(await generate({ apiKey, system: sp.system, user: sp.user, temperature: 0.4 }));
      if (short.main && short.main.length < main.length) { main = short.main; ko = short.ko || ko; }
    } catch (e) { console.warn('[overseas] shorten fail', e); }
  }
  const card = kind === 'xhs' ? 'ov-card-xhs' : 'ov-card-google';
  const area = kind === 'xhs' ? 'ov-out-xhs' : 'ov-out-google';
  const koArea = kind === 'xhs' ? 'ov-ko-xhs' : 'ov-ko-google';
  $(area).value = main;
  $(koArea).value = ko || '(한국어 번역을 못 받았어요 — 다시 생성해보세요)';
  $(card).classList.remove('hidden');
}

async function run(kinds) {
  if (busy) return;
  const src = readSource();
  if (!src) { setStatus('한국어 원문을 붙여넣으세요.', 'err'); return; }
  const { apiKey } = await getSettings();
  if (!apiKey) { setStatus('설정에서 Gemini API 키부터 등록하세요.', 'err'); return; }

  setBusy(true, kinds.length > 1 ? '샤오홍슈·구글리뷰 생성 중...' : '생성 중...');
  let ok = 0, fail = 0;
  try {
    for (const kind of kinds) {
      setStatus(kind === 'xhs' ? '샤오홍슈(中文) 생성 중...' : '구글리뷰(English) 생성 중...');
      try { await genOne(kind, src, apiKey); ok++; }
      catch (e) { fail++; console.error('[overseas]', kind, e); }
    }
    if (fail && !ok) setStatus(`생성 실패: 잠시 후 다시 시도해주세요.`, 'err');
    else if (fail) setStatus('일부만 생성됐어요. 안 된 건 다시 시도해주세요.', 'warn');
    else setStatus('생성 완료', 'ok');
  } finally {
    setBusy(false);
  }
}

$('ov-gen-both').addEventListener('click', () => run(['xhs', 'google']));
$('ov-gen-xhs').addEventListener('click', () => run(['xhs']));
$('ov-gen-google').addEventListener('click', () => run(['google']));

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

fillLoadList();
