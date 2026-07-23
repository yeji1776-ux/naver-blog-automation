// 하레 승인함 — 댓글 초안(답글·답방)을 종류별로 묶어 보여주고 수정 → 승인/건너뛰기.
// 8초 폴링 중에도 편집 내용 보존(증분 렌더). 필터는 섹션 숨김(제거 아님)이라 편집 유지.
const listEl = document.getElementById('list');
const emptyEl = document.getElementById('empty');
const statusEl = document.getElementById('status');
const filtersEl = document.getElementById('filters');
const barEl = document.getElementById('bar');
const selAllEl = document.getElementById('selall');
const approveSelEl = document.getElementById('approveSel');
const skipSelEl = document.getElementById('skipSel');
const discEl = document.querySelector('.discover');
const discStatusEl = document.getElementById('disc-status');
const discStopEl = document.getElementById('disc-stop');

// 기능(feature) 메타 — 라벨/짧은칩/정렬순서. 답방을 주로 쓰므로 답방을 맨 위(order 1)로.
const FEATURES = {
  visitback:  { label: '답방',       short: '답방', order: 1 },
  reply:      { label: '내 글 답글', short: '답글', order: 2 },
  friendfeed: { label: '지인 새글',  short: '지인', order: 3 },
  neighbor:   { label: '이웃 새글',  short: '이웃', order: 4 },
};
const feMeta = (f) => FEATURES[f] || { label: f, short: f, order: 9 };

let activeFilter = 'all';
let userPickedFilter = false; // 사용자가 필터 칩을 직접 눌렀는지(누르기 전엔 답방 기본).
let statusData = { features: {}, draftCap: 100, version: '' }; // /api/status 최신값(상한 안내·버전용).

async function api(path, opts) {
  const res = await fetch(path, opts);
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}
function jpost(path, body) {
  return api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

function toast(msg) {
  let t = document.querySelector('.toast');
  if (!t) { t = document.createElement('div'); t.className = 'toast'; document.body.appendChild(t); }
  t.textContent = msg; t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 1600);
}

// ── 카드/섹션 조회 헬퍼 ─────────────────────────────────
function cards() { return [...listEl.querySelectorAll('.card')]; }
function visibleCards() { return cards().filter((c) => !c.closest('.grp')?.hidden); }
function selectedCards() { return visibleCards().filter((c) => c.querySelector('.sel')?.checked); }

function card(item) {
  const el = document.createElement('article');
  el.className = 'card';
  el.dataset.id = item.id;
  el.dataset.feature = item.feature;

  const head = document.createElement('div'); head.className = 'head';
  const who = document.createElement('div'); who.className = 'who';
  const tag = document.createElement('span'); tag.className = 'tag'; tag.dataset.feature = item.feature;
  tag.textContent = feMeta(item.feature).short;
  const name = document.createElement('span'); name.textContent = item.userName || item.blogId || '';
  who.append(tag, name);
  const chk = document.createElement('input'); chk.type = 'checkbox'; chk.className = 'sel';
  chk.onchange = updateBar;
  head.append(who, chk);

  const title = document.createElement('a'); title.className = 'title';
  title.href = item.targetUrl || '#'; title.target = '_blank'; title.rel = 'noopener';
  title.textContent = item.title || '(제목 없음)';
  // 답글은 상대 댓글 원문(brief)을 맥락으로 보여준다.
  const el2 = [head, title];
  if (item.feature === 'reply' && item.brief) {
    const q = document.createElement('div'); q.className = 'brief';
    q.textContent = item.brief;
    el2.push(q);
  }
  const ta = document.createElement('textarea'); ta.className = 'draft';
  ta.value = item.edited || item.draft || '';
  const row = document.createElement('div'); row.className = 'row';
  const approve = document.createElement('button'); approve.className = 'btn-approve'; approve.textContent = '승인 · 등록';
  const skip = document.createElement('button'); skip.className = 'btn-skip'; skip.textContent = '건너뛰기';
  approve.onclick = () => act(el, `/api/item/${encodeURIComponent(item.id)}/approve`, { text: ta.value }, '승인됨 — 등록 대기');
  skip.onclick = () => act(el, `/api/item/${encodeURIComponent(item.id)}/skip`, {}, '건너뜀');
  row.append(approve, skip);

  el.append(...el2, ta, row);

  // 답방 카드 보조 액션(확장 이웃답방 기능 이식): 생성유형 재생성 · 복사 · 지인 · 제외
  if (item.feature === 'visitback') {
    const row2 = document.createElement('div'); row2.className = 'row2';
    const mk = (label, cls, on) => {
      const b = document.createElement('button');
      b.className = 'btn-mini' + (cls ? ' ' + cls : '');
      b.textContent = label; b.onclick = on; return b;
    };
    // 내 글 댓글 맥락(정확도용) — 이 사람이 내 어떤 글에 언제 댓글 달았는지 펼쳐보기.
    const ctx = document.createElement('div'); ctx.className = 'ctx'; ctx.hidden = true;
    let ctxLoaded = false;
    const ctxBtn = mk('내 글 댓글 ▾', '', async () => {
      ctx.hidden = !ctx.hidden;
      ctxBtn.textContent = ctx.hidden ? '내 글 댓글 ▾' : '내 글 댓글 ▲';
      if (!ctx.hidden && !ctxLoaded) {
        ctx.textContent = '불러오는 중…';
        try { renderCtx(ctx, await api(`/api/item/${encodeURIComponent(item.id)}/context`)); ctxLoaded = true; }
        catch (e) { ctx.textContent = `불러오기 실패: ${e.message}`; }
      }
    });
    row2.append(
      mk('맞춤 다시', '', () => redraft(el, item, ta, 'custom')),
      mk('일반 인사', '', () => redraft(el, item, ta, 'generic')),
      mk('다른 글', '', () => retarget(el, item)),
      mk('복사', '', async () => { try { await navigator.clipboard.writeText(ta.value); toast('복사됨'); } catch { toast('복사 실패'); } }),
      mk('+지인', '', () => quietPost(`/api/item/${encodeURIComponent(item.id)}/friend`, {}, '지인 등록됨')),
      ctxBtn,
      mk('제외', 'btn-exclude', () => {
        if (confirm(`${item.userName || item.blogId || '이 사람'} — 앞으로 답방 대상에서 제외할까요?\n(확장 발견에서도 제외됩니다)`))
          act(el, `/api/item/${encodeURIComponent(item.id)}/exclude`, {}, '제외됨');
      }),
    );
    el.append(row2, ctx);
  }

  return el;
}

async function act(el, path, body, okMsg) {
  el.classList.add('busy');
  try {
    await jpost(path, body);
    el.remove();
    toast(okMsg);
    finishRemoval();
  } catch (e) {
    el.classList.remove('busy');
    toast(`실패: ${e.message}`);
  }
}

// 카드를 지우지 않는 POST(지인 등록 등) — 성공/실패 토스트만.
async function quietPost(path, body, okMsg) {
  try { await jpost(path, body); toast(okMsg); }
  catch (e) { toast(`실패: ${e.message}`); }
}

// 초안 재생성(맞춤/일반) — 카드 유지, 텍스트영역만 갱신.
async function redraft(el, item, ta, type) {
  el.classList.add('busy');
  try {
    const r = await jpost(`/api/item/${encodeURIComponent(item.id)}/redraft`, { type });
    if (r.draft) ta.value = r.draft;
    toast(type === 'generic' ? '일반 인사로 다시 생성' : '맞춤형으로 다시 생성');
  } catch (e) { toast(`실패: ${e.message}`); }
  finally { el.classList.remove('busy'); }
}

// 다른 글 찾기 — 상대의 다른 최근글로 리타겟(서버가 새 대상 초안까지 생성). 카드 교체.
async function retarget(el, item) {
  el.classList.add('busy');
  try {
    const r = await jpost(`/api/item/${encodeURIComponent(item.id)}/retarget`, {});
    toast(`다른 글로 옮김${r.drafted ? ' — 새 초안 생성됨' : ''}`);
    el.remove();
    finishRemoval();
    refresh();
  } catch (e) {
    el.classList.remove('busy');
    toast(String(e.message).includes('409') ? '다른 글이 없어요' : `실패: ${e.message}`);
  }
}

// 날짜 포맷 (YYYY-MM-DD HH:MM).
function fmtDate(ts) {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 답방 맥락 렌더 — 이 사람이 내 어떤 글에 언제 댓글 달았는지(최근순).
function renderCtx(el, data) {
  el.innerHTML = '';
  const posts = data?.posts || [];
  if (!posts.length) { el.textContent = '이 사람이 단 내 글 댓글 기록이 없어요.'; return; }
  const h = document.createElement('div'); h.className = 'ctx-h';
  h.textContent = `내 글에 남긴 댓글 ${posts.length}건 (최근순)`;
  el.appendChild(h);
  for (const p of posts) {
    const r = document.createElement('div'); r.className = 'ctx-row';
    const when = document.createElement('span'); when.className = 'ctx-when';
    when.textContent = p.commentAt ? fmtDate(p.commentAt) : '시각 미상';
    const t = document.createElement(p.url ? 'a' : 'span'); t.className = 'ctx-title';
    if (p.url) { t.href = p.url; t.target = '_blank'; t.rel = 'noopener'; }
    t.textContent = p.title || '(제목 없음)';
    r.append(when, t);
    el.appendChild(r);
  }
}

function finishRemoval() {
  updateSections();
  emptyEl.hidden = cards().length > 0;
  updateBar();
}

// ── 섹션(기능별 그룹) 관리 ──────────────────────────────
function ensureSection(feature) {
  let sec = listEl.querySelector(`.grp[data-feature="${feature}"]`);
  if (!sec) {
    sec = document.createElement('section');
    sec.className = 'grp'; sec.dataset.feature = feature;
    const h = document.createElement('h2'); h.className = 'grp-h';
    h.innerHTML = `${feMeta(feature).label} <span class="grp-n"></span>`;
    const note = document.createElement('div'); note.className = 'grp-note'; note.hidden = true;
    const body = document.createElement('div'); body.className = 'grp-body';
    sec.append(h, note, body);
    const order = feMeta(feature).order;
    const after = [...listEl.querySelectorAll('.grp')].find((s) => feMeta(s.dataset.feature).order > order);
    listEl.insertBefore(sec, after || null);
  }
  return sec.querySelector('.grp-body');
}

function updateSections() {
  const cap = statusData.draftCap || 100;
  for (const sec of listEl.querySelectorAll('.grp')) {
    const n = sec.querySelectorAll('.card').length;
    if (n === 0) { sec.remove(); continue; }
    sec.querySelector('.grp-n').textContent = n;
    // 상한 안내 — 이 feature의 (승인대기+미초안) 총합이 상한을 넘으면 문구 표시.
    const fc = statusData.features?.[sec.dataset.feature] || {};
    const pending = (fc.drafted || 0) + (fc.new || 0);
    const note = sec.querySelector('.grp-note');
    if (note) {
      if (pending > cap) {
        note.textContent = `🔒 남편이 일부러 ${cap}개로 제한했어요. 나머지(${pending - cap}건)는 나중에 다시 코딩해줄게요 🙏`;
        note.hidden = false;
      } else {
        note.hidden = true;
      }
    }
  }
}

// ── 필터 칩 ─────────────────────────────────────────────
function renderFilters(byFeat) {
  const total = [...byFeat.values()].reduce((s, a) => s + a.length, 0);
  const feats = [...byFeat.keys()].sort((a, b) => feMeta(a).order - feMeta(b).order);
  // 직접 필터를 고르기 전엔 답방을 기본으로(답방이 있으면). 답방을 주로 쓰므로.
  if (!userPickedFilter && byFeat.has('visitback')) activeFilter = 'visitback';
  if (activeFilter !== 'all' && !byFeat.has(activeFilter)) activeFilter = 'all';
  filtersEl.hidden = feats.length < 2; // 한 종류뿐이면 필터 숨김
  const chips = [['all', '전체', total], ...feats.map((f) => [f, feMeta(f).short, byFeat.get(f).length])];
  filtersEl.innerHTML = '';
  for (const [key, label, n] of chips) {
    const b = document.createElement('button');
    b.className = 'chip' + (activeFilter === key ? ' on' : '');
    b.dataset.key = key;
    b.textContent = `${label} ${n}`;
    b.onclick = () => { activeFilter = key; userPickedFilter = true; applyFilter(); syncChipState(); };
    filtersEl.appendChild(b);
  }
}
function syncChipState() {
  for (const b of filtersEl.querySelectorAll('.chip')) b.classList.toggle('on', b.dataset.key === activeFilter);
}
function applyFilter() {
  for (const sec of listEl.querySelectorAll('.grp')) {
    sec.hidden = !(activeFilter === 'all' || sec.dataset.feature === activeFilter);
  }
  updateBar();
}

// ── 선택/일괄 ───────────────────────────────────────────
function updateBar() {
  const sel = selectedCards();
  const total = visibleCards().length;
  barEl.hidden = total === 0;
  approveSelEl.textContent = `선택 승인 (${sel.length})`;
  approveSelEl.disabled = sel.length === 0;
  skipSelEl.disabled = sel.length === 0;
  selAllEl.checked = total > 0 && sel.length === total;
  selAllEl.indeterminate = sel.length > 0 && sel.length < total;
}

selAllEl.onchange = () => {
  const on = selAllEl.checked;
  for (const c of visibleCards()) { const cb = c.querySelector('.sel'); if (cb) cb.checked = on; }
  updateBar();
};

approveSelEl.onclick = async () => {
  const sel = selectedCards();
  if (!sel.length) return;
  const items = sel.map((c) => ({ id: c.dataset.id, text: c.querySelector('.draft').value }));
  barEl.classList.add('busy');
  try {
    const r = await jpost('/api/queue/approve-batch', { items });
    sel.forEach((c) => c.remove());
    toast(`${r.approved}건 승인 — 등록 대기`);
  } catch (e) { toast(`실패: ${e.message}`); }
  finally { barEl.classList.remove('busy'); finishRemoval(); }
};

skipSelEl.onclick = async () => {
  const sel = selectedCards();
  if (!sel.length) return;
  const ids = sel.map((c) => c.dataset.id);
  barEl.classList.add('busy');
  try {
    const r = await jpost('/api/queue/skip-batch', { ids });
    sel.forEach((c) => c.remove());
    toast(`${r.skipped}건 건너뜀`);
  } catch (e) { toast(`실패: ${e.message}`); }
  finally { barEl.classList.remove('busy'); finishRemoval(); }
};

// ── 새로고침 ────────────────────────────────────────────
async function refresh() {
  try {
    const [{ items }, st] = await Promise.all([api('/api/queue'), api('/api/status')]);
    renderStatus(st);
    const byFeat = new Map();
    for (const it of items) {
      if (!byFeat.has(it.feature)) byFeat.set(it.feature, []);
      byFeat.get(it.feature).push(it);
    }

    const incoming = new Set(items.map((i) => i.id));
    for (const c of cards()) if (!incoming.has(c.dataset.id)) c.remove(); // 사라진 것 제거
    const existing = new Set(cards().map((c) => c.dataset.id));
    for (const f of [...byFeat.keys()].sort((a, b) => feMeta(a).order - feMeta(b).order)) {
      const body = ensureSection(f);
      for (const it of byFeat.get(f)) if (!existing.has(it.id)) body.appendChild(card(it)); // 새 것만 추가(편집 보존)
    }
    updateSections();
    renderFilters(byFeat);
    applyFilter();
    emptyEl.hidden = cards().length > 0;
    updateBar();
  } catch (e) {
    statusEl.textContent = `연결 오류: ${e.message}`;
  }
}

function renderStatus(st) {
  const b = st.bridge || {}; const c = st.counts || {};
  statusData = { features: st.features || {}, draftCap: st.draftCap || 100, version: st.version || '' };
  const av = document.getElementById('appver');
  if (av) av.textContent = st.version ? `v${st.version}` : '';
  const dot = b.connected ? '<span class="dot on"></span>제출기 연결됨' : '<span class="dot off"></span>제출기 대기';
  const stop = b.dayHardStopped ? ' · ⛔ 일일제한' : '';
  statusEl.innerHTML = `${dot}${stop} · 대기 ${c.drafted || 0} · 승인 ${c.approved || 0} · 완료 ${c.done || 0}`;
  renderDiscover(b.discover, b.connected);
}

// ── on-demand 발견 (폰에서 요청) ────────────────────────
const FEAT_KO = { reply: '새 답글', visitback: '답방', all: '댓글' };
function renderDiscover(d, connected) {
  const running = !!d?.running;
  const stopping = !!d?.stopping;
  for (const btn of document.querySelectorAll('.disc-btn')) btn.disabled = !connected || running;
  if (discStopEl) {
    discStopEl.hidden = !running;
    discStopEl.disabled = !running || stopping;
    discStopEl.textContent = stopping ? '멈추는 중…' : '⏹ 발견 멈추기';
  }
  if (running) {
    discStatusEl.textContent = `🔍 ${FEAT_KO[d.feature] || '댓글'} 찾는 중… (1~2분, 끝나면 아래에 올라와요)`;
    discStatusEl.hidden = false;
  } else if (!connected) {
    discStatusEl.textContent = '⚠️ 하레봇 크롬(확장)이 연결돼야 발견할 수 있어요';
    discStatusEl.hidden = false;
  } else if (d?.last) {
    const t = new Date(d.last.at);
    const hm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
    const parts = [];
    if (d.last.reply) parts.push(`답글 댓글 ${d.last.reply.comments ?? 0}`);
    if (d.last.visitback) parts.push(`답방 ${d.last.visitback.commenters ?? 0}명`);
    discStatusEl.textContent = d.last.ok
      ? `✓ 마지막 발견 ${hm}${parts.length ? ` · ${parts.join(' · ')}` : ''}`
      : `✕ 마지막 발견 실패 ${hm}`;
    discStatusEl.hidden = false;
  } else {
    discStatusEl.hidden = true;
  }
}

// 발견 옵션(대상모드·스캔개수·컷오프) — 읽기 + localStorage 보존.
const OPT_KEYS = { mode: 'disc_mode', scan: 'disc_scan', cutoff: 'disc_cutoff' };
function discoverOpts() {
  const mode = document.getElementById('disc-mode')?.value || 'all';
  const scanN = Number(document.getElementById('disc-scan')?.value) || undefined;
  const cv = document.getElementById('disc-cutoff')?.value;
  const commentCutoff = cv ? new Date(cv).getTime() : undefined;
  return { mode, scanN, commentCutoff };
}
function initDiscoverOpts() {
  const m = document.getElementById('disc-mode');
  const s = document.getElementById('disc-scan');
  const c = document.getElementById('disc-cutoff');
  try {
    const sm = localStorage.getItem(OPT_KEYS.mode); if (m && sm) m.value = sm;
    const ss = localStorage.getItem(OPT_KEYS.scan); if (s && ss) s.value = ss;
    const sc = localStorage.getItem(OPT_KEYS.cutoff); if (c && sc) c.value = sc;
  } catch (_) {}
  const save = (k, el) => el?.addEventListener('change', () => { try { localStorage.setItem(k, el.value); } catch (_) {} });
  save(OPT_KEYS.mode, m); save(OPT_KEYS.scan, s); save(OPT_KEYS.cutoff, c);
  document.getElementById('disc-cutoff-reset')?.addEventListener('click', () => {
    if (c) c.value = '';
    try { localStorage.removeItem(OPT_KEYS.cutoff); } catch (_) {}
    toast('컷오프 해제');
  });
}
initDiscoverOpts();

// ── 확인 모달 ───────────────────────────────────────────
const modalEl = document.getElementById('confirm');
const modalTitle = modalEl.querySelector('.modal-title');
const modalBody = modalEl.querySelector('.modal-body');
const modalOk = modalEl.querySelector('.modal-ok');
const modalCancel = modalEl.querySelector('.modal-cancel');

// 모달을 열고 사용자의 확인(true)/취소(false)를 Promise로 반환.
function openConfirm({ title, bodyHTML, okEnabled = true }) {
  modalTitle.textContent = title;
  modalBody.innerHTML = bodyHTML;
  modalOk.disabled = !okEnabled;
  modalEl.hidden = false;
  return new Promise((resolve) => {
    const onKey = (ev) => { if (ev.key === 'Escape') finish(false); };
    const finish = (v) => {
      modalEl.hidden = true;
      modalOk.onclick = modalCancel.onclick = modalEl.onclick = null;
      document.removeEventListener('keydown', onKey);
      resolve(v);
    };
    modalOk.onclick = () => finish(true);
    modalCancel.onclick = () => finish(false);
    modalEl.onclick = (ev) => { if (ev.target === modalEl) finish(false); }; // 배경 클릭 = 취소
    document.addEventListener('keydown', onKey);
  });
}

// 발견 대상 수 미리보기 → 모달 본문 HTML.
function renderPreview(feature, opts, data) {
  const c = data?.counts || {};
  const syncedNote = data?.synced ? '마지막 동기화 기준' : '아직 동기화 전 — 실제와 다를 수 있어요';
  if (feature === 'visitback') {
    const v = c.visitback || {};
    const modeLabel = opts.mode === 'replied' ? '답글 단 사람만' : '전 댓글자';
    const notes = [`대상: ${modeLabel}`];
    if (v.total > v.commenters) notes.unshift(`전체 ${v.total}명 중 최근 ${v.commenters}명(상한 40)`);
    if (opts.commentCutoff) notes.push('컷오프: 지정 시각 이후 댓글자만');
    if (opts.scanN) notes.push(`내 글 최근 ${opts.scanN}개 새로 스캔 → 대상 더 늘 수 있음`);
    notes.push(syncedNote);
    return `<p class="modal-count">답방 대상 <b>${v.commenters ?? 0}명</b></p>`
         + `<p class="modal-note">${notes.join(' · ')}</p>`;
  }
  const r = c.reply || {};
  const notes = ['내 최근 글을 다시 스캔해 새 댓글에 답글 초안을 만들어요', syncedNote];
  return `<p class="modal-count">답글 필요 <b>${r.pending ?? 0}개</b></p>`
       + `<p class="modal-note">${notes.join(' · ')}</p>`;
}

discEl?.addEventListener('click', async (e) => {
  const btn = e.target.closest('.disc-btn');
  if (!btn || btn.disabled) return;
  const feature = btn.dataset.feature;
  const opts = discoverOpts();
  const featKo = FEAT_KO[feature] || '댓글';

  // 1) 확인 모달 — 대상 수를 불러와 보여준 뒤 시작 여부 확인.
  const confirmed = openConfirm({
    title: `${featKo} 찾기`,
    bodyHTML: '<p class="modal-loading">대상 확인 중…</p>',
    okEnabled: false,
  });
  jpost('/api/discover/preview', { feature, ...opts })
    .then((data) => { if (!modalEl.hidden) { modalBody.innerHTML = renderPreview(feature, opts, data); modalOk.disabled = false; } })
    .catch((err) => {
      if (modalEl.hidden) return;
      const msg = String(err.message).includes('503') ? '하레봇 크롬(확장) 연결 안 됨' : '대상 수를 못 불러왔어요';
      modalBody.innerHTML = `<p class="modal-note">${msg}. 그래도 시작할까요?</p>`;
      modalOk.disabled = false;
    });
  if (!(await confirmed)) return;

  // 2) 실제 발견 시작.
  for (const b of document.querySelectorAll('.disc-btn')) b.disabled = true; // 즉시 비활성(중복요청 방지)
  try {
    await jpost('/api/discover', { feature, ...opts });
    toast(`${featKo} 찾는 중… 잠시 후 새 초안이 올라와요`);
  } catch (err) {
    toast(String(err.message).includes('503') ? '하레봇 크롬(확장) 연결 안 됨' : `요청 실패: ${err.message}`);
  } finally {
    refresh(); // 서버 상태(running=true) 즉시 반영
  }
});

discStopEl?.addEventListener('click', async () => {
  discStopEl.disabled = true;
  try {
    await jpost('/api/discover/stop', {});
    toast('멈추는 중… 진행 중 항목 끝나면 정지돼요');
  } catch (err) {
    toast(String(err.message).includes('409') ? '진행 중인 발견이 없어요' : `요청 실패: ${err.message}`);
  } finally {
    refresh();
  }
});

// ── 수집 초기화(비우기) — feature별 미완료 큐 삭제 ──────
const resetEl = document.querySelector('.reset');
resetEl?.addEventListener('click', async (e) => {
  const btn = e.target.closest('.reset-btn');
  if (!btn || btn.disabled) return;
  const feature = btn.dataset.feature;
  const label = feMeta(feature).label;
  if (!confirm(`${label} 수집 목록을 비울까요?\n초안·승인대기 항목이 지워져요. (이미 등록완료된 건 유지)\n다음에 "찾기"를 누르면 다시 수집됩니다.`)) return;
  btn.disabled = true;
  try {
    const r = await jpost('/api/queue/reset', { feature });
    toast(`${label} ${r.deleted}건 비웠어요`);
    await refresh();
  } catch (err) {
    toast(`실패: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
});

refresh();
setInterval(refresh, 8000);
