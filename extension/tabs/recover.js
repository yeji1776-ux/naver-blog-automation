import { getSettings, getExposureSnaps } from '../lib/settings.js';
import { generate } from '../lib/gemini.js';
import { buildOmissionRecovery } from '../lib/prompts.js';
import { fetchFromUrl, parseNaverPost, blogSearchOpenUrl, exact } from '../lib/naver-search.js';
import { confirmDialog } from '../lib/ui-dialog.js';

const $ = (id) => document.getElementById(id);
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function setStatus(t, cls = '') { const s = $('rc-status'); if (s) { s.textContent = t; s.className = `status ${cls}`; } }

// 진단 대상으로 모은 누락 글. { logNo, title, url }  (logNo로 중복 방지)
let collected = [];
let lastResult = null;   // 마지막 진단 결과
let busy = false;

// 모은 목록·진단 결과를 저장소에 유지 — 사이드패널을 닫았다 열거나 확장을 리로드해도 안 날아가게.
const STATE_KEY = 'recover_state_v1';
async function saveState() {
  try { await chrome.storage.local.set({ [STATE_KEY]: { collected, result: lastResult } }); } catch (_) {}
}
async function loadState() {
  try {
    const data = await chrome.storage.local.get(STATE_KEY);
    const s = data[STATE_KEY];
    if (s && Array.isArray(s.collected)) { collected = s.collected; lastResult = s.result || null; }
  } catch (_) {}
}

function postUrl(blogId, logNo) { return `https://blog.naver.com/${encodeURIComponent(blogId)}/${logNo}`; }

function renderCollected() {
  const el = $('rc-collected');
  if (!el) return;
  if (!collected.length) { el.innerHTML = '<li class="rc-note" style="border:none">아직 없어요. “미노출 글 불러오기” 또는 주소로 추가하세요.</li>'; return; }
  el.innerHTML = collected.map((p, i) => {
    const sUrl = blogSearchOpenUrl(exact(p.title || ''));
    return `<li>` +
      `<span style="color:#a1a1aa;font-size:11px;">${i + 1}</span>` +
      `<a class="ttl" href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.title || p.url)}</a>` +
      (p.title ? `<a href="${esc(sUrl)}" target="_blank" rel="noopener" class="rc-note" style="margin:0;color:#2563eb;text-decoration:none;white-space:nowrap;">네이버 검색 ↗</a>` : '') +
      `<button class="rc-btn small" data-del="${i}" type="button">삭제</button>` +
      `</li>`;
  }).join('');
}

function addPost(p) {
  if (!p || !p.logNo) return false;
  if (collected.some((x) => String(x.logNo) === String(p.logNo))) return false; // 중복
  collected.push(p);
  return true;
}

// 순위·진단 탭의 마지막 노출 점검 스냅샷에서 미노출(notfound) 글을 가져온다.
async function loadFromSnapshot() {
  try {
    $('rc-load').disabled = true;
    const { myBlogId } = await getSettings();
    if (!myBlogId) { setStatus('설정에서 내 블로그 ID부터 등록하세요.', 'err'); return; }
    const snaps = await getExposureSnaps();
    if (!snaps || !snaps.length) { setStatus('먼저 “순위·진단” 탭에서 노출 일괄 점검을 한 번 돌려주세요.', 'warn'); return; }
    const cur = snaps[snaps.length - 1];
    const miss = Object.entries(cur.byLogNo || {}).filter(([, v]) => v && v.status === 'notfound');
    if (!miss.length) { setStatus('마지막 점검 기준 미노출 글이 없어요. 👍', 'ok'); return; }
    let added = 0;
    for (const [logNo, v] of miss) {
      if (addPost({ logNo, title: v.title || '', url: postUrl(myBlogId, logNo) })) added++;
    }
    renderCollected();
    await saveState();
    setStatus(added ? `미노출 글 ${added}개를 가져왔어요. (총 ${collected.length}개)` : '새로 가져올 미노출 글이 없어요 (이미 목록에 있음).', 'ok');
  } catch (err) {
    console.error(err);
    setStatus(`불러오기 실패: ${err.message}`, 'err');
  } finally {
    $('rc-load').disabled = false;
  }
}

// 주소 직접 추가 — 제목은 진단 때 본문과 함께 채워지지만, 미리 가볍게 파싱만 해둔다.
async function addByUrl() {
  const inp = $('rc-url');
  const url = inp.value.trim();
  if (!url) return;
  const p = parseNaverPost(url);
  if (!p) { setStatus('네이버 블로그 글 주소를 인식하지 못했어요 (blog.naver.com/아이디/글번호).', 'err'); return; }
  if (addPost({ logNo: p.logNo, title: '', url: postUrl(p.blogId, p.logNo) })) {
    inp.value = '';
    renderCollected();
    await saveState();
    setStatus('추가했어요. 제목·본문은 진단할 때 불러와요.', 'ok');
  } else {
    setStatus('이미 목록에 있는 글이에요.', 'warn');
  }
}

function flagsHtml(flags) {
  return (flags || []).map((f) => `<span class="rc-flag">${esc(f)}</span>`).join('');
}

function renderResult(r) {
  const diag = $('rc-diag-out');
  const ul = (arr) => (arr || []).map((x) => `<li>${esc(x)}</li>`).join('') || '<li class="rc-note" style="border:none">-</li>';
  diag.innerHTML =
    `<div class="rc-diag">` +
    (r.riskFlags && r.riskFlags.length ? `<div style="margin-bottom:6px;">${flagsHtml(r.riskFlags)}</div>` : '') +
    `<div style="font-weight:700;margin-bottom:4px;">공통 원인</div><div>${esc(r.commonCause || '-')}</div>` +
    (r.evidence && r.evidence.length ? `<div class="rc-block"><span class="lbl">근거</span><ul>${ul(r.evidence)}</ul></div>` : '') +
    (r.strategy ? `<div class="rc-block"><span class="lbl">복구 전략</span><div class="rc-note" style="margin-top:2px;">${esc(r.strategy)}</div></div>` : '') +
    (r.dilution ? `<div class="rc-block"><span class="lbl">희석용 새 글 주제</span><div class="rc-note" style="margin-top:2px;">${esc(r.dilution)}</div></div>` : '') +
    `</div>`;

  const posts = Array.isArray(r.posts) ? r.posts : [];
  $('rc-posts-out').innerHTML = posts.map((pp) => {
    const src = collected[(parseInt(pp.i, 10) || 0) - 1];
    const title = (src && src.title) || `글 ${pp.i}`;
    return `<div class="rc-post">` +
      `<h4>📄 ${esc(title)}</h4>` +
      (pp.diagnosis ? `<div class="rc-note" style="margin-top:0;">${esc(pp.diagnosis)}</div>` : '') +
      (pp.newTitle ? `<div class="rc-block"><span class="lbl">제목 개선안</span><div class="rc-out">${esc(pp.newTitle)}</div><button class="rc-btn small" data-copy-text="${esc(pp.newTitle)}" type="button" style="margin-top:4px;">복사</button></div>` : '') +
      (pp.newIntro ? `<div class="rc-block"><span class="lbl">새 도입부 (다른 글과 다르게!)</span><div class="rc-out">${esc(pp.newIntro)}</div><button class="rc-btn small" data-copy-text="${esc(pp.newIntro)}" type="button" style="margin-top:4px;">복사</button></div>` : '') +
      (Array.isArray(pp.addInfo) && pp.addInfo.length ? `<div class="rc-block"><span class="lbl">정보 보강</span><ul>${ul(pp.addInfo)}</ul></div>` : '') +
      (pp.tagFix ? `<div class="rc-block"><span class="lbl">태그 정리</span><div class="rc-note" style="margin-top:2px;">${esc(pp.tagFix)}</div></div>` : '') +
      `</div>`;
  }).join('');

  $('rc-result').classList.remove('hidden');
}

async function run() {
  if (busy) return;
  if (!collected.length) { setStatus('진단할 누락 글을 먼저 추가하세요.', 'err'); return; }
  const { apiKey } = await getSettings();
  if (!apiKey) { setStatus('설정에서 Gemini API 키부터 등록하세요.', 'err'); return; }
  busy = true;
  $('rc-run').disabled = true;
  try {
    // 본문 불러오기(제목 없는 항목은 여기서 채운다).
    const posts = [];
    for (let i = 0; i < collected.length; i++) {
      const c = collected[i];
      setStatus(`글 불러오는 중... ${i + 1}/${collected.length}`);
      try {
        const { title, body } = await fetchFromUrl(c.url);
        if (!c.title && title) c.title = title;
        posts.push({ title: c.title || title, body: body || '' });
      } catch (e) {
        console.warn('[recover] fetch fail', c.url, e);
        posts.push({ title: c.title || '(불러오기 실패)', body: '' });
      }
    }
    renderCollected(); // 채워진 제목 반영
    await saveState();
    const withBody = posts.filter((p) => p.body && p.body.length > 30);
    if (!withBody.length) { setStatus('본문을 하나도 불러오지 못했어요. 주소를 확인해주세요.', 'err'); return; }

    setStatus('누락 원인 진단 중... (Gemini)');
    const p = buildOmissionRecovery({ posts });
    const raw = await generate({ apiKey, system: p.system, user: p.user, temperature: 0.4, jsonMode: true, disableThinking: true });
    let r = null;
    try { r = JSON.parse(raw); } catch (_) { r = null; }
    if (!r || !r.commonCause) { setStatus('진단 결과 파싱 실패. 다시 시도해주세요.', 'err'); return; }
    lastResult = r;
    renderResult(r);
    await saveState();
    setStatus('진단 완료. 아래 복구안을 반영하세요.', 'ok');
  } catch (err) {
    console.error(err);
    setStatus(`진단 실패: ${err.message}`, 'err');
  } finally {
    busy = false;
    $('rc-run').disabled = false;
  }
}

// ── 이벤트 ──────────────────────────────────────────────────
$('rc-load').addEventListener('click', loadFromSnapshot);
$('rc-add').addEventListener('click', addByUrl);
$('rc-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addByUrl(); } });
$('rc-run').addEventListener('click', run);

$('rc-clear').addEventListener('click', async () => {
  // 목록을 개별 삭제해 비운 뒤에도 진단 결과는 남아 있을 수 있다 → 결과만 있어도 지운다.
  if (!collected.length && !lastResult) { setStatus('비울 게 없어요.', 'warn'); return; }
  const msg = collected.length
    ? `모은 누락 글 ${collected.length}개와 진단 결과를 지울까요?`
    : '진단 결과를 지울까요?';
  if (!(await confirmDialog(msg, { danger: true, okText: '비우기' }))) return;
  collected = []; lastResult = null;
  renderCollected();
  $('rc-result').classList.add('hidden');
  $('rc-diag-out').innerHTML = ''; $('rc-posts-out').innerHTML = '';
  await saveState();
  setStatus('비웠어요.', 'ok');
});

$('rc-collected').addEventListener('click', async (e) => {
  const del = e.target.closest('[data-del]');
  if (!del) return;
  const i = parseInt(del.getAttribute('data-del'), 10);
  collected.splice(i, 1);
  renderCollected();
  await saveState();
});

// 복구안 복사 (위임)
$('rc-posts-out').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-copy-text]');
  if (!btn) return;
  const text = btn.getAttribute('data-copy-text') || '';
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    const old = btn.textContent; btn.textContent = '✓ 복사됨';
    setTimeout(() => { btn.textContent = old; }, 1200);
  } catch (_) { btn.textContent = '복사 실패'; }
});

// 네이버 고객센터 블로그 문의(검색반영) — blog.naver.com은 서치어드바이저 재수집 요청이 안 되므로 이쪽이 정식 경로.
$('rc-searchadvisor').addEventListener('click', (e) => {
  e.preventDefault();
  const url = 'https://help.naver.com/service/5626/category/6021';
  try { chrome.tabs.create({ url }); }
  catch (_) { window.open(url, '_blank'); }
});

// 로드 시: 저장된 목록·진단 결과 복원.
loadState().then(() => {
  renderCollected();
  if (lastResult) renderResult(lastResult);
});
