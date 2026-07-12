import { listFriends, addFriend, removeFriend, parseBlogIdFromUrl } from '../lib/settings.js';
import { confirmDialog } from '../lib/ui-dialog.js';

const $ = (id) => document.getElementById(id);
const els = {
  url: $('fr-url'),
  urlParse: $('fr-url-parse'),
  blogId: $('fr-blogid'),
  nickname: $('fr-nickname'),
  memo: $('fr-memo'),
  add: $('fr-add'),
  list: $('fr-list'),
  empty: $('fr-empty'),
  count: $('fr-count'),
  status: $('fr-status'),
};

function setStatus(text, cls = '') {
  els.status.textContent = text;
  els.status.className = `fr-status ${cls}`;
  if (text) setTimeout(() => { if (els.status.textContent === text) els.status.textContent = ''; }, 3000);
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
}

async function render() {
  const list = await listFriends();
  els.count.textContent = list.length;
  els.list.innerHTML = '';
  els.empty.style.display = list.length ? 'none' : 'block';
  for (const f of list) {
    const li = document.createElement('li');
    li.className = 'fr-row';
    const key = f.blogId || f.nickname;
    const label = f.blogId || `(닉네임만) ${f.nickname}`;
    li.innerHTML = `
      <div class="id">${escapeHtml(f.blogId || '—')}</div>
      <div class="nick">${escapeHtml(f.nickname || '—')}</div>
      <div class="memo">${escapeHtml(f.memo || '')}</div>
      <button class="del" type="button">삭제</button>
    `;
    li.querySelector('.del').addEventListener('click', async () => {
      if (!(await confirmDialog(`"${label}"를 지인 명단에서 삭제할까요?`, { danger: true, okText: '삭제' }))) return;
      await removeFriend(key);
      await render();
      setStatus(`"${label}" 삭제됨`, 'ok');
    });
    els.list.appendChild(li);
  }
}

els.urlParse.addEventListener('click', () => {
  const url = els.url.value.trim();
  if (!url) { setStatus('블로그 URL을 먼저 붙여넣으세요', 'err'); els.url.focus(); return; }
  const id = parseBlogIdFromUrl(url);
  if (!id) { setStatus('이 URL에서 블로그 ID를 찾지 못했어요. URL이 맞는지 확인해주세요', 'err'); return; }
  els.blogId.value = id;
  els.url.value = '';
  setStatus(`블로그 ID "${id}" 가져옴 — 닉네임/메모 채우고 추가 눌러줘`, 'ok');
  els.nickname.focus();
});
els.url.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); els.urlParse.click(); }
});

els.add.addEventListener('click', async () => {
  const blogId = els.blogId.value.trim();
  const nickname = els.nickname.value.trim();
  if (!blogId && !nickname) { setStatus('블로그 ID 또는 닉네임 중 하나는 필수예요', 'err'); els.blogId.focus(); return; }
  els.add.disabled = true;
  try {
    await addFriend({ blogId, nickname, memo: els.memo.value });
    els.blogId.value = '';
    els.nickname.value = '';
    els.memo.value = '';
    await render();
    setStatus(`"${blogId || nickname}" 추가됨`, 'ok');
    els.blogId.focus();
  } catch (e) {
    setStatus(e.message, 'err');
  } finally {
    els.add.disabled = false;
  }
});

// Enter 키로 빠르게 추가
[els.blogId, els.nickname, els.memo].forEach(el => {
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); els.add.click(); }
  });
});

render();
