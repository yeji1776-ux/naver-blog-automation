// 하레 승인함 — 초안 목록 조회 → 수정 → 승인/건너뛰기 (개별 + 선택/일괄).
const listEl = document.getElementById('list');
const emptyEl = document.getElementById('empty');
const statusEl = document.getElementById('status');
const barEl = document.getElementById('bar');
const selAllEl = document.getElementById('selall');
const approveSelEl = document.getElementById('approveSel');
const skipSelEl = document.getElementById('skipSel');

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

function labelFeature(f) {
  return { friendfeed: '지인 새글', neighbor: '이웃 새글', visitback: '답방', reply: '내 글 답글' }[f] || f;
}

function cards() { return [...listEl.querySelectorAll('.card')]; }
function selectedCards() { return cards().filter((c) => c.querySelector('.sel')?.checked); }

function card(item) {
  const el = document.createElement('article');
  el.className = 'card';
  el.dataset.id = item.id;

  const head = document.createElement('div'); head.className = 'head';
  const who = document.createElement('div'); who.className = 'who';
  who.textContent = `${item.userName || item.blogId || ''} · ${labelFeature(item.feature)}`;
  const chk = document.createElement('input'); chk.type = 'checkbox'; chk.className = 'sel';
  chk.onchange = updateBar;
  head.append(who, chk);

  const title = document.createElement('a'); title.className = 'title';
  title.href = item.targetUrl || '#'; title.target = '_blank'; title.rel = 'noopener';
  title.textContent = item.title || '(제목 없음)';
  const ta = document.createElement('textarea'); ta.className = 'draft';
  ta.value = item.edited || item.draft || '';
  const row = document.createElement('div'); row.className = 'row';
  const approve = document.createElement('button'); approve.className = 'btn-approve'; approve.textContent = '승인 · 등록';
  const skip = document.createElement('button'); skip.className = 'btn-skip'; skip.textContent = '건너뛰기';
  approve.onclick = () => act(el, `/api/item/${encodeURIComponent(item.id)}/approve`, { text: ta.value }, '승인됨 — 등록 대기');
  skip.onclick = () => act(el, `/api/item/${encodeURIComponent(item.id)}/skip`, {}, '건너뜀');
  row.append(approve, skip);

  el.append(head, title, ta, row);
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

function finishRemoval() {
  emptyEl.hidden = listEl.children.length > 0;
  updateBar();
}

// ── 선택/일괄 ───────────────────────────────────────────
function updateBar() {
  const sel = selectedCards();
  const total = cards().length;
  barEl.hidden = total === 0;
  approveSelEl.textContent = `선택 승인 (${sel.length})`;
  approveSelEl.disabled = sel.length === 0;
  skipSelEl.disabled = sel.length === 0;
  selAllEl.checked = total > 0 && sel.length === total;
  selAllEl.indeterminate = sel.length > 0 && sel.length < total;
}

selAllEl.onchange = () => {
  const on = selAllEl.checked;
  for (const c of cards()) { const cb = c.querySelector('.sel'); if (cb) cb.checked = on; }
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
    const existing = new Set(cards().map((c) => c.dataset.id));
    const incoming = new Set(items.map((i) => i.id));
    for (const c of cards()) if (!incoming.has(c.dataset.id)) c.remove(); // 사라진 것 제거
    for (const item of items) if (!existing.has(item.id)) listEl.appendChild(card(item)); // 새 것만 추가(편집 보존)
    emptyEl.hidden = listEl.children.length > 0;
    updateBar();
  } catch (e) {
    statusEl.textContent = `연결 오류: ${e.message}`;
  }
}

function renderStatus(st) {
  const b = st.bridge || {}; const c = st.counts || {};
  const dot = b.connected ? '<span class="dot on"></span>제출기 연결됨' : '<span class="dot off"></span>제출기 대기';
  const stop = b.dayHardStopped ? ' · ⛔ 일일제한' : '';
  statusEl.innerHTML = `${dot}${stop} · 대기 ${c.drafted || 0} · 승인 ${c.approved || 0} · 완료 ${c.done || 0}`;
}

refresh();
setInterval(refresh, 8000);
