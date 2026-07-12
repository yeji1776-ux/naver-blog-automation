// 네이버 글쓰기 자동 입력 — service worker에서 chrome.scripting.executeScript로
// 페이지 컨텍스트에 주입하는 self-contained 함수.
// MV3 제약상 클로저 사용 불가 → 함수 본문 안에서만 모든 것을 정의.

// jamoMs는 한글 자모 단위 진행 사이 짧은 지연. scrollMode는 댓글창 진입 스크롤 방식.
export const SPEED_PRESETS = {
  slow:   { minMs: 85,  maxMs: 185, jamoMinMs: 42, jamoMaxMs: 95, typoEveryMin: 20, typoEveryMax: 45, typoPauseMin: 260, typoPauseMax: 540, paraPauseMin: 540, paraPauseMax: 1080, scrollMode: 'human' },
  normal: { minMs: 58,  maxMs: 135, jamoMinMs: 29, jamoMaxMs: 68, typoEveryMin: 25, typoEveryMax: 55, typoPauseMin: 210, typoPauseMax: 440, paraPauseMin: 420, paraPauseMax: 880, scrollMode: 'human' },
  fast:   { minMs: 34,  maxMs: 78,  jamoMinMs: 17, jamoMaxMs: 40, typoEveryMin: 40, typoEveryMax: 90, typoPauseMin: 150, typoPauseMax: 320, paraPauseMin: 260, paraPauseMax: 520, scrollMode: 'fast' },
};

// 중지 신호 inject용 — 페이지의 abort flag를 true로 set.
export function autoTypeAbortPageScript() {
  window.__hareAutoTypeAbort = true;
  return { aborted: true };
}

// alert/confirm 후킹 — MAIN world에 주입해야 함(world:'MAIN').
// 네이버 댓글 제한은 네이티브 alert("이미 제한된 개수의 글을…")로 뜨는데,
// alert는 렌더러 스레드를 막아 자동입력 검증 루프까지 멈춘다. 그래서 다이얼로그를
// 띄우지 않고 메시지를 documentElement 속성에 기록 → isolated world(자동입력 함수)가 읽음.
// DOM은 두 world가 공유하므로 속성으로 통신 가능.
export function installDialogHookPageScript() {
  if (window.__hareDialogHooked) return { hooked: true, already: true };
  window.__hareDialogHooked = true;
  const root = document.documentElement;
  const origAlert = window.alert;
  window.alert = function (msg) {
    try { root.setAttribute('data-hare-dialog', String(msg == null ? '' : msg)); } catch (_) {}
    // 네이티브 다이얼로그는 띄우지 않음(스레드 블로킹 방지).
  };
  const origConfirm = window.confirm;
  window.confirm = function (msg) {
    try { root.setAttribute('data-hare-dialog', String(msg == null ? '' : msg)); } catch (_) {}
    return false; // 등록류 confirm은 기본 거부 — 의도치 않은 자동 확정 방지.
  };
  window.__hareDialogRestore = () => { window.alert = origAlert; window.confirm = origConfirm; window.__hareDialogHooked = false; };
  return { hooked: true };
}

// ────────────────────────────────────────────────────────────
// 네이버 cbox 댓글 답글 자동 입력 — 특정 commentNo 옆의 "답글" 버튼을 눌러
// 답글 입력 textarea를 열고 거기에 타이핑. 등록(전송)은 사용자가 직접 누른다.
// 페이지: blog.naver.com/PostView.naver (또는 모바일 m.blog.naver.com)
// cbox 구조: <li class="u_cbox_comment" data-info="commentNo:'123', ...">
//             ... <button class="u_cbox_btn_reply">답글</button> ...
//             <div class="u_cbox_reply_area"><textarea class="u_cbox_text_inbox">...</textarea></div>
// 모바일은 클래스가 살짝 다름 (u_cbox_*_mobile 등)
// ────────────────────────────────────────────────────────────
export function autoTypeCommentReplyPageScript(commentNo, text, cfg, myBlogId = '') {
  return new Promise(async (resolve) => {
    const log = { origin: location.origin, url: location.href.slice(0, 120), commentNo };
    window.__hareAutoTypeAbort = false;
    const isAborted = () => window.__hareAutoTypeAbort === true;
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const randBetween = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
    // 답글 작성자가 "나"인지 — cbox mine 플래그가 답글에 항상 붙지 않아, 작성자 프로필
    // 링크의 blogId가 내 blogId와 같은지로 보강한다(중복 답글 방지의 핵심 신호).
    const myId = String(myBlogId || '').toLowerCase();
    const blogIdFromHref = (href) => {
      if (!href) return '';
      try {
        const u = new URL(href, 'https://blog.naver.com');
        const qid = u.searchParams.get('blogId');
        if (qid) return qid.toLowerCase();
        const seg = u.pathname.split('/').filter(Boolean);
        if (seg[0] && !seg[0].includes('.')) return seg[0].toLowerCase();
      } catch (_) {}
      return (href.match(/[?&]blogId=([^&#]+)/)?.[1] || '').toLowerCase();
    };
    const liAuthorIsMine = (li) => {
      if (!myId) return false;
      const href = li.querySelector('a.u_cbox_name')?.getAttribute('href') || '';
      return blogIdFromHref(href) === myId;
    };
    try {

    // 0) 댓글창 진입 — scrollMode에 따라 분기
    async function humanScrollOpenComments() {
      function smoothBy(dy, behavior = 'smooth') { window.scrollBy({ top: dy, behavior }); }
      function pageH() { return Math.max(document.body.scrollHeight, document.documentElement.scrollHeight); }
      function findFloatBtn() {
        return document.querySelector(
          '.area_comment a.btn_comment, a.btn_comment._floating_bottom_btn_comment, ' +
          'a.btn_comment[class*="floating"], [id^="btn_comment"]'
        );
      }
      function cboxReady() {
        return !!document.querySelector(`a.u_cbox_btn_reply[data-param="${commentNo}"]`)
            || !!document.querySelector('a.u_cbox_btn_reply');
      }
      const mode = cfg.scrollMode || 'fast';

      if (mode === 'instant') {
        // 즉시 모드 — 곧장 페이지 35% 위치로 점프, 플로팅 버튼 보이면 바로 클릭
        window.scrollTo({ top: Math.max(400, pageH() * 0.35), behavior: 'instant' });
        await sleep(120);
        const fbtn = findFloatBtn();
        if (fbtn) { fbtn.click(); }
        for (let i = 0; i < 50 && !isAborted(); i++) {
          if (cboxReady()) return true;
          await sleep(80);
        }
        return cboxReady();
      }

      // fast / human: 시작 지연만 다르고 동일 로직 사용
      const init = mode === 'human' ? randBetween(500, 1100) : randBetween(120, 280);
      await sleep(init);
      const targetY = Math.max(400, pageH() * (0.30 + Math.random() * 0.08));
      // 인간 모드: 90~260px / 220~720ms. 빠름 모드: 220~480px / 80~180ms.
      const burstMin = mode === 'human' ? 90 : 220;
      const burstMax = mode === 'human' ? 260 : 480;
      const gapMin   = mode === 'human' ? 220 : 60;
      const gapMax   = mode === 'human' ? 720 : 170;
      const pauseProb = mode === 'human' ? 0.18 : 0.04;
      const backProb  = mode === 'human' ? 0.08 : 0.02;

      let lastY = window.scrollY;
      let stagnant = 0;
      while (!isAborted()) {
        if (cboxReady()) return true;
        const fbtn = findFloatBtn();
        if (fbtn && fbtn.offsetParent && window.scrollY >= targetY * 0.55) break;
        if (window.scrollY >= targetY) {
          if (window.scrollY >= pageH() * 0.7) break;
        }
        smoothBy(randBetween(burstMin, burstMax), mode === 'human' ? 'smooth' : 'auto');
        await sleep(randBetween(gapMin, gapMax));
        if (Math.random() < pauseProb) await sleep(randBetween(400, 1100));
        if (Math.random() < backProb) {
          smoothBy(-randBetween(40, 120));
          await sleep(randBetween(150, 400));
        }
        if (window.scrollY === lastY) stagnant++; else stagnant = 0;
        lastY = window.scrollY;
        if (stagnant > 5) break;
      }
      const fbtn = findFloatBtn();
      if (fbtn) {
        fbtn.scrollIntoView({ behavior: mode === 'human' ? 'smooth' : 'auto', block: 'center' });
        await sleep(randBetween(mode === 'human' ? 250 : 80, mode === 'human' ? 600 : 200));
        if (mode === 'human') {
          fbtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
          await sleep(randBetween(60, 180));
        }
        fbtn.click();
      }
      for (let i = 0; i < 60 && !isAborted(); i++) {
        if (cboxReady()) return true;
        await sleep(100);
      }
      return cboxReady();
    }

    if (!document.querySelector(`a.u_cbox_btn_reply[data-param="${commentNo}"]`)) {
      const opened = await humanScrollOpenComments();
      if (!opened) {
        resolve({ ...log, ok: false, reason: 'comments-area-not-opened' });
        return;
      }
      // 댓글 영역 안정화 잠시 대기 — instant는 짧게
      const stabMin = cfg.scrollMode === 'instant' ? 150 : 500;
      const stabMax = cfg.scrollMode === 'instant' ? 350 : 1100;
      await sleep(randBetween(stabMin, stabMax));
    }

    // 1) 답글 버튼 찾기 — 현재 페이지에 없으면 페이지네이션 순회.
    //    cbox는 한 페이지에 보통 댓글 10~20개. 대상 댓글이 1번 페이지에 없으면 못 찾던 버그 대응.
    async function findReplyBtnAcrossPages() {
      function onCurrent() {
        return Array.from(document.querySelectorAll(`a.u_cbox_btn_reply[data-param="${commentNo}"]`));
      }
      let btns = onCurrent();
      if (btns.length) return btns;

      function curPageNum() {
        const cur = document.querySelector('.u_cbox_paginate strong.u_cbox_page');
        return cur ? Number(cur.getAttribute('data-param')) || 1 : 1;
      }
      function visiblePageLinks() {
        // a.u_cbox_page (다른 페이지) — strong은 현재 페이지라 제외
        return Array.from(document.querySelectorAll('.u_cbox_paginate a.u_cbox_page'))
          .map(a => ({ n: Number(a.getAttribute('data-param')), el: a }))
          .filter(x => x.n);
      }
      async function goToPage(n) {
        const cur = document.querySelector('.u_cbox_paginate strong.u_cbox_page');
        if (cur && cur.getAttribute('data-param') === String(n)) return true;
        const link = document.querySelector(`.u_cbox_paginate a.u_cbox_page[data-param="${n}"]`);
        if (!link) return false;
        const firstBefore = document.querySelector('li.u_cbox_comment')?.getAttribute('data-info') || '';
        link.click();
        for (let i = 0; i < 50 && !isAborted(); i++) {
          await sleep(80);
          const firstAfter = document.querySelector('li.u_cbox_comment')?.getAttribute('data-info') || '';
          const cur2 = document.querySelector('.u_cbox_paginate strong.u_cbox_page');
          if (cur2 && cur2.getAttribute('data-param') === String(n) && firstAfter !== firstBefore) return true;
        }
        return false;
      }

      const visited = new Set([curPageNum()]);
      for (let safety = 0; safety < 30 && !isAborted(); safety++) {
        const links = visiblePageLinks().sort((a, b) => a.n - b.n);
        const next = links.find(x => !visited.has(x.n));
        if (!next) break;
        const ok = await goToPage(next.n);
        visited.add(next.n);
        if (!ok) continue;
        await sleep(150);
        btns = onCurrent();
        if (btns.length) return btns;
      }
      return [];
    }

    const replyBtns = await findReplyBtnAcrossPages();
    if (!replyBtns.length) {
      resolve({ ...log, ok: false, reason: 'reply-button-not-found' });
      return;
    }
    const offBtn = replyBtns.find(a => (a.getAttribute('data-ui-indexes') || '').includes("state:'off'")) || replyBtns[0];

    // ── 중복 방지 헬퍼 ──────────────────────────────────────────
    // 이 댓글의 답글 영역에 이미 "내 답글"(data-info mine:true)이 있으면 등록하지 않는다.
    // ⚠️ 핵심: cbox는 답글 스레드를 접어두는(lazy) 경우가 많아, 답글 폼을 열기 전에는
    //    기존 답글 li가 DOM에 없다. 그 상태에서 "내 답글 있나?"를 보면 늘 0개로 보여
    //    이미 답글 단 댓글에 또 답글을 단다 → 같은 댓글에 내 답글이 여러 개 쌓임.
    //    그래서 폼을 연 뒤(스레드가 로드된 뒤) 다시 확인한다.
    const reInfo = /(\w+)\s*:\s*('([^']*)'|"([^"]*)"|([^,}\s]+))/g;
    const parseInfo = (s) => { const o = {}; let m; reInfo.lastIndex = 0; while ((m = reInfo.exec(s))) o[m[1]] = m[3] ?? m[4] ?? m[5]; return o; };
    // commentNo로 최상위 댓글 li를 정확히 찾는다(답글 달린 댓글은 reply 버튼이 여러 개라
    // closest()가 엉뚱한 li를 잡을 수 있어서).
    function findCommentLi() {
      for (const li of document.querySelectorAll('li.u_cbox_comment')) {
        const info = parseInfo(li.getAttribute('data-info') || '');
        if (info.commentNo === String(commentNo) && info.replyLevel === '1') return li;
      }
      return null;
    }
    // 답글 영역에 로드된 (삭제 안 된) 답글 수 / 그 중 내 답글 수
    function replyStats(li) {
      const area = li?.querySelector('.u_cbox_reply_area');
      let total = 0, mine = 0;
      if (area) {
        for (const r of area.querySelectorAll('li.u_cbox_comment')) {
          const info = parseInfo(r.getAttribute('data-info') || '');
          if (info.replyLevel === '1') continue;     // 최상위는 답글 아님
          if (info.deleted === 'true') continue;
          total++;
          if (info.mine === 'true' || liAuthorIsMine(r)) mine++;
        }
      }
      return { total, mine };
    }
    // 접혀 있어도 알 수 있는 답글 개수.
    // ⭐ cbox data-info의 replyAllCount가 가장 신뢰도 높다(접힘/지연/페이지네이션과 무관).
    //    배지 텍스트는 셀렉터가 빗나가면 0이 나와 못 믿는다 — data-info를 1순위로.
    function replyBadgeCount(li) {
      const info = parseInfo(li?.getAttribute('data-info') || '');
      const infoCnt = parseInt(info.replyAllCount ?? info.replyCount ?? info.replyCnt ?? info.reply_count ?? '0', 10);
      if (!isNaN(infoCnt) && infoCnt > 0) return infoCnt;
      const badge = li?.querySelector('.u_cbox_reply_cnt, .u_cbox_reply_em, .u_cbox_reply_total');
      if (badge) { const n = parseInt((badge.textContent || '').replace(/[^\d]/g, ''), 10); if (!isNaN(n)) return n; }
      return 0;
    }

    // 1차 — 폼 열기 전, 이미 로드돼 보이는 답글 중 내 답글이 있으면 즉시 스킵
    {
      const li = findCommentLi();
      if (li && replyStats(li).mine > 0) {
        resolve({ ...log, ok: false, alreadyMine: true, reason: 'already-mine' });
        return;
      }
    }

    offBtn.scrollIntoView({ behavior: cfg.scrollMode === 'instant' ? 'auto' : 'smooth', block: 'center' });
    await sleep(cfg.scrollMode === 'instant' ? 150 : 300);

    // 등록 버튼은 commentNo가 data-ui-selector에 박혀있어 정확 매칭 가능 — 답글 폼이 열리면 등장.
    const submitSelector = `button.u_cbox_btn_upload[data-ui-selector="replyButton_${commentNo}"]`;
    let submitBtn = document.querySelector(submitSelector);

    // 답글 폼이 닫혀있으면(=등록 버튼 없거나 안 보이면) 토글 버튼 클릭 → 폼 + 기존 답글 스레드가 함께 펼쳐진다
    const isFormOpen = () => {
      const s = document.querySelector(submitSelector);
      return !!(s && s.offsetParent);
    };
    if (!isFormOpen()) {
      offBtn.click();
      // 폼 렌더 폴링
      for (let i = 0; i < 50 && !isAborted(); i++) {
        if (isFormOpen()) break;
        await sleep(120);
      }
    }
    submitBtn = document.querySelector(submitSelector);
    if (!submitBtn) {
      resolve({ ...log, ok: false, reason: 'reply-form-not-opened' });
      return;
    }

    // 2차 — 폼을 열어 답글 스레드가 로드된 뒤 다시 확인(이게 진짜 중복 방지).
    // 배지가 답글이 있다고 하면 로드를 잠깐 기다렸다가 본다.
    {
      let li = findCommentLi();
      const expected = replyBadgeCount(li);
      for (let i = 0; i < 25 && !isAborted(); i++) {
        li = findCommentLi();
        if (replyStats(li).total >= Math.max(1, expected)) break;
        // expected가 0이어도(접힘으로 replyAllCount가 늦게 0으로 읽힐 수 있음) 폼을 연 뒤
        // 기존 답글 스레드가 뒤늦게 로드되는 짧은 순간을 놓치지 않도록 잠깐(≈600ms) 더 본다.
        if (expected === 0 && i >= 5) break;
        await sleep(120);
      }
      li = findCommentLi();
      const { total, mine } = replyStats(li);
      if (mine > 0) {
        resolve({ ...log, ok: false, alreadyMine: true, reason: 'already-mine' });
        return;
      }
      // data-info엔 답글이 expected개 있다는데 화면엔 일부만 로드됨(접힘/지연/답글 페이지네이션).
      // 안 펼쳐진 답글 안에 내 답글이 숨어있을 수 있으니 — 다 못 봤으면 보수적으로 스킵.
      // (이게 "첫 페이지 마지막 댓글 답글이 다음 장에 있어 또 다는" 중복의 핵심 방어선.)
      if (mine === 0 && total < expected) {
        resolve({ ...log, ok: false, alreadyMine: true, reason: 'already-mine-unloaded' });
        return;
      }
    }

    // 2) 등록 버튼이 속한 답글 폼 안에서 입력 영역 찾기.
    //    네이버 cbox 답글창은 textarea가 아니라 <div class="u_cbox_text" contenteditable="true">.
    //    placeholder인 .u_cbox_guide를 절대 잡으면 안 됨.
    const formScope = submitBtn.closest('form, fieldset, .u_cbox_write, .u_cbox_inbox, .u_cbox_write_box, .u_cbox_reply_write, .u_cbox_module') || submitBtn.parentElement;
    let target = null;
    for (let i = 0; i < 40 && !isAborted(); i++) {
      target = formScope?.querySelector('div.u_cbox_text[contenteditable="true"]')
            || formScope?.querySelector('[contenteditable="true"][data-area-code="RPC.input"]')
            || formScope?.querySelector('[contenteditable="true"]')
            || formScope?.querySelector('textarea');
      if (target && target.offsetParent) break;
      await sleep(80);
    }
    if (!target || !target.offsetParent) {
      resolve({ ...log, ok: false, reason: 'reply-input-not-found' });
      return;
    }

    // 3) placeholder 강제 숨김 — cbox는 가짜 input 이벤트로 placeholder 토글이 안 일어남
    const placeholderEl = formScope?.querySelector('.u_cbox_guide');
    if (placeholderEl) placeholderEl.style.display = 'none';

    // 4) 포커스 — focus()가 입력창을 화면 밖(아래)으로 끌어내리지 않게 preventScroll 후
    //    입력창을 화면 중앙에 명시적으로 맞춰 타자 치는 모습이 보이게 한다.
    try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    // 입력창을 화면 중앙으로 즉시 이동 — 타자 과정이 보이게. 타이핑 중에도 화면 위/아래로
    // 밀리면(폼이 펼쳐지거나 글이 길어짐) 다시 중앙으로 끌어온다.
    function ensureVisible(force) {
      try {
        const r = target.getBoundingClientRect();
        const vh = window.innerHeight || document.documentElement.clientHeight;
        if (force || r.top < 70 || r.bottom > vh - 70) {
          target.scrollIntoView({ block: 'center', behavior: 'auto' });
        }
      } catch (_) {}
    }
    ensureVisible(true);
    await sleep(randBetween(250, 500));

    const isCE = target.getAttribute('contenteditable') === 'true';

    // 5) 타이핑 유틸 — textarea / contenteditable 분기
    function caretToEnd() {
      if (!isCE) return;
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    function getLen() {
      return isCE ? (target.innerText || target.textContent || '').length
                  : (target.value || '').length;
    }
    function insertChar(ch) {
      if (!isCE) {
        const start = target.selectionStart ?? target.value.length;
        const end = target.selectionEnd ?? target.value.length;
        target.value = target.value.slice(0, start) + ch + target.value.slice(end);
        target.selectionStart = target.selectionEnd = start + ch.length;
        target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
        return;
      }
      // contenteditable — 1차 execCommand insertText
      try {
        if (document.execCommand('insertText', false, ch)) {
          target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
          return;
        }
      } catch (_) {}
      // 2차 — Selection/Range 직접 삽입
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) caretToEnd();
      const range = sel.getRangeAt(0);
      range.deleteContents();
      const node = ch === '\n' ? document.createElement('br') : document.createTextNode(ch);
      range.insertNode(node);
      range.setStartAfter(node);
      range.setEndAfter(node);
      sel.removeAllRanges();
      sel.addRange(range);
      target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch === '\n' ? null : ch }));
    }
    function backspaceChar() {
      if (!isCE) {
        const start = target.selectionStart ?? target.value.length;
        if (start <= 0) return false;
        target.value = target.value.slice(0, start - 1) + target.value.slice(start);
        target.selectionStart = target.selectionEnd = start - 1;
        target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
        return true;
      }
      const before = getLen();
      try { document.execCommand('delete', false); } catch (_) {}
      if (getLen() < before) {
        target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
        return true;
      }
      // 폴백 — Selection.modify로 한 글자 뒤로 extend 후 delete
      try {
        const sel = window.getSelection();
        if (sel && typeof sel.modify === 'function') {
          sel.modify('extend', 'backward', 'character');
          sel.getRangeAt(0).deleteContents();
          target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
          return getLen() < before;
        }
      } catch (_) {}
      return false;
    }
    if (isCE) caretToEnd();

    // 한글 자모 progressive 타이핑 (사람처럼 한 글자 만들어가는 효과)
    const CHO_LIST = ['ㄱ','ㄲ','ㄴ','ㄷ','ㄸ','ㄹ','ㅁ','ㅂ','ㅃ','ㅅ','ㅆ','ㅇ','ㅈ','ㅉ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
    // 겹모음/겹받침은 두벌식에서 두 키로 만들어진다 → 중간 단계 인덱스(한 키씩 나눠 치기).
    // ㅘ=ㅗ+ㅏ, ㅙ=ㅗ+ㅐ, ㅚ=ㅗ+ㅣ, ㅝ=ㅜ+ㅓ, ㅞ=ㅜ+ㅔ, ㅟ=ㅜ+ㅣ, ㅢ=ㅡ+ㅣ
    const JUNG_BASE = { 9: 8, 10: 8, 11: 8, 14: 13, 15: 13, 16: 13, 19: 18 };
    // ㄳ,ㄵ,ㄶ,ㄺ,ㄻ,ㄼ,ㄽ,ㄾ,ㄿ,ㅀ,ㅄ (ㄲ·ㅆ은 한 키라 분해 안 함)
    const JONG_BASE = { 3: 1, 5: 4, 6: 4, 9: 8, 10: 8, 11: 8, 12: 8, 13: 8, 14: 8, 15: 8, 18: 17 };
    function decompose(ch) {
      const c = ch.charCodeAt(0) - 0xAC00;
      if (c < 0 || c > 11171) return null;
      return { cho: Math.floor(c / 588), jung: Math.floor((c % 588) / 28), jong: c % 28 };
    }
    function compose(cho, jung, jong = 0) {
      return String.fromCharCode(0xAC00 + cho * 588 + jung * 28 + jong);
    }
    // 한 음절을 화면에 순서대로 나타날 "단계별 문자열"로 — 키 하나당 한 단계.
    // 예) 닭 = ㄷ → 다 → 달 → 닭,  과 = ㄱ → 고 → 과
    function hangulSteps(d) {
      const steps = [CHO_LIST[d.cho]];
      const jungSteps = JUNG_BASE[d.jung] != null ? [JUNG_BASE[d.jung], d.jung] : [d.jung];
      for (const jg of jungSteps) steps.push(compose(d.cho, jg, 0));
      if (d.jong !== 0) {
        const jongSteps = JONG_BASE[d.jong] != null ? [JONG_BASE[d.jong], d.jong] : [d.jong];
        for (const jo of jongSteps) steps.push(compose(d.cho, d.jung, jo));
      }
      return steps;
    }
    async function typeHangul(ch) {
      const d = decompose(ch);
      if (!d) return false;
      const steps = hangulSteps(d);
      insertChar(steps[0]);
      for (let k = 1; k < steps.length; k++) {
        await sleep(randBetween(cfg.jamoMinMs, cfg.jamoMaxMs));
        backspaceChar();
        insertChar(steps[k]);
      }
      return true;
    }

    const chars = Array.from(text);
    let typed = 0;
    for (let i = 0; i < chars.length; i++) {
      if (isAborted()) { resolve({ ...log, ok: true, aborted: true, typed }); return; }
      const ch = chars[i];
      if (ch === '\n') {
        insertChar('\n');
      } else {
        const isHangul = ch.charCodeAt(0) >= 0xAC00 && ch.charCodeAt(0) <= 0xD7A3;
        let done = false;
        if (isHangul) done = await typeHangul(ch);
        if (!done) insertChar(ch);
      }
      typed++;
      if (typed % 6 === 0) ensureVisible();   // 타이핑 중 입력창이 화면 밖으로 밀리면 다시 중앙
      const fast = /[ ,.!?·~]/.test(ch);
      await sleep(randBetween(
        fast ? Math.floor(cfg.minMs * 0.6) : cfg.minMs,
        fast ? Math.floor(cfg.maxMs * 0.7) : cfg.maxMs,
      ));
    }

    // 5) 등록(전송) 버튼 클릭 — submit=true일 때만.
    if (cfg.submit) {
      await sleep(randBetween(400, 800));
      target.dispatchEvent(new Event('change', { bubbles: true }));
      target.dispatchEvent(new Event('blur', { bubbles: true }));

      // 이미 1)에서 찾아둔 정확한 등록 버튼(commentNo 박힌 셀렉터) 다시 조회
      const btn = document.querySelector(submitSelector);
      if (!btn || !btn.offsetParent) {
        resolve({ ...log, ok: true, typed, submitted: false, reason: 'submit-button-disappeared' });
        return;
      }
      // 비활성 폴링 (글자수 검증)
      for (let i = 0; i < 10 && (btn.disabled || btn.getAttribute('aria-disabled') === 'true'); i++) {
        await sleep(150);
      }
      // 등록 결과 검증 — 입력창이 비면 성공, 제한/에러 메시지가 뜨면 차단(limited).
      // 네이버 제한은 네이티브 alert로 뜨는데, installDialogHookPageScript가 이를
      // documentElement[data-hare-dialog]에 기록해두므로 그 속성도 함께 본다.
      const limitRe = /(제한|한도|도배|스팸|잠시\s*후|차단|초과|too many|블라인드|등록할 수 없)/;
      function findLimitMessage() {
        const dlg = (document.documentElement.getAttribute('data-hare-dialog') || '').trim();
        if (dlg && limitRe.test(dlg)) return dlg.slice(0, 120);
        const sels = [
          '.u_cbox_error_message', '.u_cbox_message', '.u_cbox_guide_text',
          '.u_cbox_layer_comment', '.u_cbox_layer', '[class*="u_cbox"][class*="error"]',
          '.layer_message', '.api_error',
        ];
        for (const sel of sels) {
          for (const el of document.querySelectorAll(sel)) {
            if (!el.offsetParent) continue;
            const t = (el.textContent || '').trim();
            if (t && limitRe.test(t)) return t.slice(0, 120);
          }
        }
        return null;
      }
      // 직전 다이얼로그 기록 제거 — 이번 등록의 결과만 보게.
      try { document.documentElement.removeAttribute('data-hare-dialog'); } catch (_) {}
      const beforeLen = getLen();
      btn.click();
      let limitMsg = null, cleared = false;
      for (let i = 0; i < 24; i++) {
        await sleep(150);
        limitMsg = findLimitMessage();
        if (limitMsg) break;
        if (beforeLen > 0 && getLen() <= Math.max(0, Math.floor(beforeLen * 0.1))) { cleared = true; break; }
      }
      if (limitMsg) {
        // 하드 한도(하루/총량 도달) vs 일시적 제한(도배 방지·잠시 후) 구분.
        // 하드 한도는 몇 분 백오프해도 안 풀리므로 호출부가 즉시 중단하게 신호.
        const hardLimit = /(이미 제한된 개수|더이상 등록|더 이상 등록|하루|오늘 작성|일일)/.test(limitMsg);
        resolve({ ...log, ok: false, typed, submitted: false, reason: 'rate-limited', limited: true, hardLimit, limitMsg });
        return;
      }
      if (cleared)  { resolve({ ...log, ok: true, typed, submitted: true }); return; }
      // 입력창이 안 비워졌어도(검증 실패) 실제로는 등록됐을 수 있다.
      // 답글 스레드에 방금 단 내 답글(mine:true + 본문 일치)이 보이면 성공으로 처리 →
      // false-negative 때문에 다음 실행에서 또 다는 것을 막는다.
      // ⚠️ mine 플래그를 요구하면 안 된다 — cbox는 새로 단 답글, 특히 블로그 주인 답글에
      //    data-info mine:true를 항상 붙이지 않는다. mine을 강제하면 실제로 등록됐는데도
      //    검증 실패('submit-unverified') → 호출부가 markSubmitted를 안 부름 → submittedAt이
      //    null로 남아 다음 실행에서 같은 댓글에 또 답글(중복)을 단다. 방금 내가 친 본문과
      //    일치하는 답글이 스레드에 새로 보이면 내 답글로 인정한다(작성자 링크 기반 보강 포함).
      {
        const norm = (s) => (s || '').replace(/\s/g, '');
        const needle = norm(text).slice(0, 20);
        for (let i = 0; i < 8 && !isAborted(); i++) {
          const area = findCommentLi()?.querySelector('.u_cbox_reply_area');
          if (area && needle) {
            for (const r of area.querySelectorAll('li.u_cbox_comment')) {
              const info = parseInfo(r.getAttribute('data-info') || '');
              if (info.replyLevel === '1' || info.deleted === 'true') continue;
              const body = norm(r.querySelector('.u_cbox_contents')?.textContent || '');
              if (!body.includes(needle)) continue;
              // 본문 일치 + (내 답글 신호 OR 충분히 긴 고유 문구) → 내 답글로 확정.
              // 짧은 일반 답글("감사합니다" 등)이 같은 댓글에 단 남의 답글과 우연히
              // 겹쳐 오인되는 것만 mine 신호로 한 번 더 거른다.
              const mineSig = info.mine === 'true' || liAuthorIsMine(r);
              if (mineSig || needle.length >= 10) {
                resolve({ ...log, ok: true, typed, submitted: true });
                return;
              }
            }
          }
          await sleep(200);
        }
      }
      resolve({ ...log, ok: false, typed, submitted: false, reason: 'submit-unverified' });
      return;
    }

    resolve({ ...log, ok: true, typed, submitted: false });
    } catch (e) {
      // new Promise(async …) 안티패턴 방어 — async 실행자가 던지면 reject가 삼켜져
      // resolve가 영영 안 불리고 executeScript가 안 끝난다. 어떤 예외든 실패로 마무리한다.
      try { resolve({ ...log, ok: false, reason: 'exception: ' + ((e && e.message) || String(e)) }); } catch (_) {}
    }
  });
}

// ────────────────────────────────────────────────────────────
// 블로그 본문(스마트에디터 ONE) "포커스 + 캐럿 배치"용 page script.
// chrome.scripting.executeScript({ allFrames:true })로 주입 → 에디터 iframe에서만 동작.
//
// ⚠️ 실제 타이핑은 여기서 하지 않는다. SE ONE은 JS 합성 입력(execCommand/composition/paste
//    흉내)을 내부 저장 모델에 반영하지 않아서, 화면엔 보여도 저장하면 사라진다. 그래서 입력은
//    chrome.debugger(Input.insertText)로 브라우저 레벨의 "진짜" 키 입력을 보내 처리한다(draft.js).
//    이 함수는 그 입력이 본문에 들어가도록 본문 컴포넌트를 찾아 포커스하고 캐럿을 끝에 놓는 역할만.
//    제목(.se-documentTitle)·글감(좁은 사이드바)은 제외하고 .se-content 안 가장 넓은 본문을 잡는다.
// ────────────────────────────────────────────────────────────
export function focusPostBodyPageScript() {
  return new Promise(async (resolve) => {
    const inEditor = !!document.querySelector('.se-component.se-text, .se-text-paragraph, .se-content');
    const log = { url: location.href.slice(0, 120), top: (() => { try { return window.top === window; } catch (_) { return null; } })() };
    if (!inEditor) { resolve({ ...log, ok: false, skipped: true, reason: 'not-editor-frame' }); return; }

    window.__hareAutoTypeAbort = false;
    const isAborted = () => window.__hareAutoTypeAbort === true;
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const randBetween = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
    try {

    // 0) 본문 편집 영역 찾기 — 제목/플레이스홀더 제외.
    //    .se-text-paragraph 가 들어있는 실제 contenteditable 루트도 함께 구한다.
    function editableRootOf(node) {
      let el = node;
      while (el && el !== document.body) {
        if (el.getAttribute && el.getAttribute('contenteditable') === 'true') return el;
        el = el.parentElement;
      }
      return node;
    }
    // 본문 영역(.se-content) 안의 텍스트 컴포넌트만 후보로. 제목·글감(좁은 사이드바)은 제외.
    // 사이드패널 버튼을 누르는 순간 에디터 탭의 캐럿이 풀리므로, 사용자 캐럿에 의존하지 않고
    // 여기서 본문 컴포넌트를 직접 찾아 캐럿을 꽂는다. 글감 사이드바는 폭이 좁아서
    // "가장 넓은 컴포넌트 = 본문" 휴리스틱으로 걸러낸다.
    function findBody() {
      let comps = Array.from(document.querySelectorAll('.se-content .se-component.se-text'));
      if (!comps.length) comps = Array.from(document.querySelectorAll('.se-component.se-text'));
      const cands = [];
      for (const comp of comps) {
        if (comp.closest('.se-documentTitle, .se-section-documentTitle')) continue;
        const p = comp.querySelector('.se-text-paragraph');
        if (!p || p.offsetParent === null) continue;
        const w = comp.getBoundingClientRect().width;
        cands.push({ comp, p, root: editableRootOf(p), w });
      }
      if (!cands.length) return null;
      cands.sort((a, b) => b.w - a.w);   // 가장 넓은 = 본문
      const best = cands[0];
      return { comp: best.comp, p: best.p, root: best.root };
    }

    // 1) 본문 컴포넌트 찾기(에디터 지연 로딩 대기) → 클릭/포커스 → 캐럿을 끝에 배치.
    let body = null;
    for (let i = 0; i < 60 && !isAborted(); i++) {
      body = findBody();
      if (body) break;
      await sleep(150);
    }
    if (!body) { resolve({ ...log, ok: false, reason: 'body-not-found' }); return; }
    body.comp.scrollIntoView({ block: 'center', behavior: 'auto' });
    await sleep(randBetween(200, 400));
    body.p.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    body.p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    body.p.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    try { body.root.focus({ preventScroll: true }); } catch (_) { try { body.root.focus(); } catch (_) {} }
    {
      const ps = body.comp.querySelectorAll('.se-text-paragraph');
      const tgt = ps.length ? ps[ps.length - 1] : body.p;
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(tgt);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    await sleep(randBetween(150, 300));

    const comp = body.comp, root = body.root;
    function placeCaretAtEnd() {
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        const ps = comp ? comp.querySelectorAll('.se-text-paragraph') : [];
        const tgt = ps.length ? ps[ps.length - 1] : (root || comp);
        range.selectNodeContents(tgt);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      } catch (_) {}
    }
    function bodyText() { return (comp && (comp.innerText || comp.textContent)) || ''; }

    // 2) 포커스 완료 — caret이 본문 끝에 놓였다. 이후 입력은 chrome.debugger가 담당.
    const baseLen = bodyText().replace(/\s/g, '').length;
    resolve({ ...log, ok: true, focused: true, baseLen });
    } catch (e) {
      try { resolve({ ...log, ok: false, reason: 'exception: ' + ((e && e.message) || String(e)) }); } catch (_) {}
    }
  });
}

// ────────────────────────────────────────────────────────────
// 본문 가운데 정렬 적용(모바일 최적) — 정렬은 에디터 자체 명령이라 툴바 버튼 클릭으로 모델에 반영된다.
// (텍스트 입력과 달리 합성 click이 먹힘 — 버튼 onClick이 SE ONE 정렬 커맨드를 호출하므로.)
// 호출 전 chrome.debugger로 진짜 Cmd/Ctrl+A를 보내 전체 선택해두면 모든 문단에 적용된다.
// allFrames로 주입 → 에디터 iframe에서만 동작.
// ────────────────────────────────────────────────────────────
export function applyCenterAlignPageScript() {
  return new Promise(async (resolve) => {
    const inEditor = !!document.querySelector('.se-content, .se-toolbar, .se-component.se-text');
    if (!inEditor) { resolve({ skipped: true }); return; }
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const visible = (el) => el && el.offsetParent !== null;
    const txt = (el) => ((el.getAttribute && (el.getAttribute('aria-label') || '') + (el.getAttribute('title') || '')) + (el.textContent || ''));
    function pick(sels, re) {
      for (const s of sels) { const el = document.querySelector(s); if (visible(el)) return el; }
      if (re) for (const el of document.querySelectorAll('button, a, li, [role="button"]')) {
        if (visible(el) && re.test(txt(el))) return el;
      }
      return null;
    }
    try {
      // 정렬 버튼(툴바) → 클릭해 정렬 옵션 레이어 열기
      const alignBtn = pick(
        ['button[data-name="align"]', 'button.se-toolbar-button-align', '.se-toolbar-item-align button',
         'button[aria-label*="정렬"]', 'button[title*="정렬"]', '[data-log*="align"] button'],
        /정렬|align/i,
      );
      if (!alignBtn) { resolve({ ok: false, reason: 'align-button-not-found' }); return; }
      alignBtn.click();
      await sleep(350);
      // 가운데 정렬 옵션
      const centerOpt = pick(
        ['[data-value="center"]', '[data-align="center"]', 'button[aria-label*="가운데"]',
         'button[title*="가운데"]', '.se-toolbar-option-align-center', '[data-name="align-center"]'],
        /가운데|중앙|center/i,
      );
      if (!centerOpt) { resolve({ ok: false, reason: 'center-option-not-found' }); return; }
      centerOpt.click();
      await sleep(200);
      resolve({ ok: true });
    } catch (e) {
      resolve({ ok: false, reason: 'exception: ' + ((e && e.message) || String(e)) });
    }
  });
}

// ────────────────────────────────────────────────────────────
// 게시글 메인 댓글창에 댓글 작성 — 이웃 답방용.
// 답글 함수와 구조는 비슷하지만 "특정 commentNo 옆 답글 버튼"이 아니라
// 페이지 최상단의 cbox 작성 폼(u_cbox_inbox)을 잡는다.
// ────────────────────────────────────────────────────────────
export function autoTypeMainCommentPageScript(text, cfg) {
  return new Promise(async (resolve) => {
    const log = { origin: location.origin, url: location.href.slice(0, 120) };
    window.__hareAutoTypeAbort = false;
    const isAborted = () => window.__hareAutoTypeAbort === true;
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const randBetween = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
    try {

    // 0) 스크롤 + 댓글 영역 열기 — 답글 함수와 동일 로직(빠른 모드)
    async function openComments() {
      function pageH() { return Math.max(document.body.scrollHeight, document.documentElement.scrollHeight); }
      function findFloatBtn() {
        return document.querySelector(
          '.area_comment a.btn_comment, a.btn_comment._floating_bottom_btn_comment, ' +
          'a.btn_comment[class*="floating"], [id^="btn_comment"]'
        );
      }
      function cboxReady() {
        // 답글 글쓰기 폼이 아니라 "메인 작성 폼"이 보여야 한다.
        // .u_cbox_write_wrap 또는 .u_cbox_module 안의 div.u_cbox_text contenteditable
        return !!document.querySelector(
          '.u_cbox_write_wrap div.u_cbox_text[contenteditable="true"], ' +
          '.u_cbox_module div.u_cbox_text[contenteditable="true"], ' +
          'div.u_cbox_text[contenteditable="true"]'
        );
      }
      // 댓글창(cbox)은 지연 로딩 — 끝까지 스크롤해 lazy load를 트리거하고,
      // 펼침 버튼을 주기적으로 재클릭하며 폼이 뜰 때까지 끈질기게 기다린다.
      const clickFloatBtn = () => {
        const b = findFloatBtn();
        if (b) { b.scrollIntoView({ behavior: 'instant', block: 'center' }); b.click(); return true; }
        return false;
      };
      // 30% → 끝 → 70% 순으로 스크롤해 본문 하단의 인라인 버튼/지연 모듈을 깨운다.
      window.scrollTo({ top: Math.max(400, pageH() * 0.30), behavior: 'instant' });
      await sleep(150);
      clickFloatBtn();
      window.scrollTo({ top: pageH(), behavior: 'instant' });
      await sleep(200);
      clickFloatBtn();
      // 최대 ~15초: 0.7초마다 끝까지 재스크롤 + 버튼 재클릭.
      for (let i = 0; i < 150 && !isAborted(); i++) {
        if (cboxReady()) return true;
        await sleep(100);
        if (i % 7 === 6) {
          window.scrollTo({ top: pageH(), behavior: 'instant' });
          clickFloatBtn();
        }
      }
      return cboxReady();
    }

    if (!await openComments()) {
      resolve({ ...log, ok: false, reason: 'comments-area-not-opened' });
      return;
    }
    await sleep(randBetween(200, 450));

    // 0.5) 중복 방지 — 이 글에 이미 "내 댓글"(data-info mine:true)이 있으면 등록하지 않고 스킵.
    //      툴로 단 것이든 수동으로 단 것이든 모두 잡힌다.
    function alreadyHasMine() {
      const re = /(\w+)\s*:\s*('([^']*)'|"([^"]*)"|([^,}\s]+))/g;
      const lis = document.querySelectorAll('li.u_cbox_comment');
      for (const li of lis) {
        const s = li.getAttribute('data-info') || '';
        const info = {}; let m;
        re.lastIndex = 0;
        while ((m = re.exec(s))) info[m[1]] = m[3] ?? m[4] ?? m[5];
        if (info.deleted === 'true') continue;
        if (info.mine === 'true') return true;
      }
      return false;
    }
    if (alreadyHasMine()) {
      resolve({ ...log, ok: false, reason: 'already-mine', alreadyMine: true });
      return;
    }

    // 1) 메인 작성 폼 찾기 — 답글 폼(u_cbox_reply_area 내부)은 제외
    function findMainForm() {
      // 우선순위: u_cbox_write_wrap / u_cbox_module > 그 외
      const candidates = document.querySelectorAll(
        '.u_cbox_write_wrap, .u_cbox_module, .u_cbox_write_box, .u_cbox_write'
      );
      for (const el of candidates) {
        if (el.closest('.u_cbox_reply_area')) continue;
        const input = el.querySelector('div.u_cbox_text[contenteditable="true"], textarea.u_cbox_text');
        if (input && input.offsetParent) return { scope: el, input };
      }
      // 폴백: 페이지 첫 번째 contenteditable (reply_area 제외)
      const all = Array.from(document.querySelectorAll('div.u_cbox_text[contenteditable="true"], textarea.u_cbox_text'))
        .filter(el => !el.closest('.u_cbox_reply_area') && el.offsetParent);
      if (all[0]) {
        const scope = all[0].closest('.u_cbox_write_wrap, .u_cbox_module, .u_cbox_write_box, .u_cbox_write, form, fieldset') || all[0].parentElement;
        return { scope, input: all[0] };
      }
      return null;
    }

    let form = null;
    for (let i = 0; i < 40 && !isAborted(); i++) {
      form = findMainForm();
      if (form) break;
      await sleep(100);
    }
    if (!form) {
      resolve({ ...log, ok: false, reason: 'main-comment-form-not-found' });
      return;
    }

    const target = form.input;
    const scope = form.scope;

    // 2) 등록 버튼 — 메인 작성 폼의 u_cbox_btn_upload (writeButton). 답글 등록 버튼(replyButton_*)은 제외.
    function findSubmit() {
      const btns = Array.from(scope.querySelectorAll('button.u_cbox_btn_upload, a.u_cbox_btn_upload'));
      // data-ui-selector가 replyButton_*이면 제외
      const main = btns.find(b => {
        const s = b.getAttribute('data-ui-selector') || '';
        return !s.startsWith('replyButton_');
      });
      return main || btns[0] || null;
    }

    // 3) placeholder 숨김
    const placeholderEl = scope.querySelector('.u_cbox_guide');
    if (placeholderEl) placeholderEl.style.display = 'none';

    // 4) 포커스 — focus()가 입력창을 화면 밖(아래)으로 끌어내리지 않게 preventScroll 후
    //    입력창을 화면 중앙에 명시적으로 맞춰 타자 치는 모습이 보이게 한다.
    try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    // 입력창을 화면 중앙으로 즉시 이동 — 타자 과정이 보이게. 타이핑 중에도 화면 위/아래로
    // 밀리면(폼이 펼쳐지거나 글이 길어짐) 다시 중앙으로 끌어온다.
    function ensureVisible(force) {
      try {
        const r = target.getBoundingClientRect();
        const vh = window.innerHeight || document.documentElement.clientHeight;
        if (force || r.top < 70 || r.bottom > vh - 70) {
          target.scrollIntoView({ block: 'center', behavior: 'auto' });
        }
      } catch (_) {}
    }
    ensureVisible(true);
    await sleep(randBetween(250, 500));

    const isCE = target.getAttribute('contenteditable') === 'true';

    // 5) 타이핑 유틸 — 답글 함수와 동일
    function caretToEnd() {
      if (!isCE) return;
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    function getLen() {
      return isCE ? (target.innerText || target.textContent || '').length
                  : (target.value || '').length;
    }
    function insertChar(ch) {
      if (!isCE) {
        const start = target.selectionStart ?? target.value.length;
        const end = target.selectionEnd ?? target.value.length;
        target.value = target.value.slice(0, start) + ch + target.value.slice(end);
        target.selectionStart = target.selectionEnd = start + ch.length;
        target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
        return;
      }
      try {
        if (document.execCommand('insertText', false, ch)) {
          target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
          return;
        }
      } catch (_) {}
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) caretToEnd();
      const range = sel.getRangeAt(0);
      range.deleteContents();
      const node = ch === '\n' ? document.createElement('br') : document.createTextNode(ch);
      range.insertNode(node);
      range.setStartAfter(node);
      range.setEndAfter(node);
      sel.removeAllRanges();
      sel.addRange(range);
      target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch === '\n' ? null : ch }));
    }
    function backspaceChar() {
      if (!isCE) {
        const start = target.selectionStart ?? target.value.length;
        if (start <= 0) return false;
        target.value = target.value.slice(0, start - 1) + target.value.slice(start);
        target.selectionStart = target.selectionEnd = start - 1;
        target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
        return true;
      }
      const before = getLen();
      try { document.execCommand('delete', false); } catch (_) {}
      if (getLen() < before) {
        target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
        return true;
      }
      try {
        const sel = window.getSelection();
        if (sel && typeof sel.modify === 'function') {
          sel.modify('extend', 'backward', 'character');
          sel.getRangeAt(0).deleteContents();
          target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
          return getLen() < before;
        }
      } catch (_) {}
      return false;
    }
    if (isCE) caretToEnd();

    const CHO_LIST = ['ㄱ','ㄲ','ㄴ','ㄷ','ㄸ','ㄹ','ㅁ','ㅂ','ㅃ','ㅅ','ㅆ','ㅇ','ㅈ','ㅉ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
    // 겹모음/겹받침은 두벌식에서 두 키로 만들어진다 → 중간 단계 인덱스(한 키씩 나눠 치기).
    // ㅘ=ㅗ+ㅏ, ㅙ=ㅗ+ㅐ, ㅚ=ㅗ+ㅣ, ㅝ=ㅜ+ㅓ, ㅞ=ㅜ+ㅔ, ㅟ=ㅜ+ㅣ, ㅢ=ㅡ+ㅣ
    const JUNG_BASE = { 9: 8, 10: 8, 11: 8, 14: 13, 15: 13, 16: 13, 19: 18 };
    // ㄳ,ㄵ,ㄶ,ㄺ,ㄻ,ㄼ,ㄽ,ㄾ,ㄿ,ㅀ,ㅄ (ㄲ·ㅆ은 한 키라 분해 안 함)
    const JONG_BASE = { 3: 1, 5: 4, 6: 4, 9: 8, 10: 8, 11: 8, 12: 8, 13: 8, 14: 8, 15: 8, 18: 17 };
    function decompose(ch) {
      const c = ch.charCodeAt(0) - 0xAC00;
      if (c < 0 || c > 11171) return null;
      return { cho: Math.floor(c / 588), jung: Math.floor((c % 588) / 28), jong: c % 28 };
    }
    function compose(cho, jung, jong = 0) {
      return String.fromCharCode(0xAC00 + cho * 588 + jung * 28 + jong);
    }
    // 한 음절을 화면에 순서대로 나타날 "단계별 문자열"로 — 키 하나당 한 단계.
    // 예) 닭 = ㄷ → 다 → 달 → 닭,  과 = ㄱ → 고 → 과
    function hangulSteps(d) {
      const steps = [CHO_LIST[d.cho]];
      const jungSteps = JUNG_BASE[d.jung] != null ? [JUNG_BASE[d.jung], d.jung] : [d.jung];
      for (const jg of jungSteps) steps.push(compose(d.cho, jg, 0));
      if (d.jong !== 0) {
        const jongSteps = JONG_BASE[d.jong] != null ? [JONG_BASE[d.jong], d.jong] : [d.jong];
        for (const jo of jongSteps) steps.push(compose(d.cho, d.jung, jo));
      }
      return steps;
    }
    async function typeHangul(ch) {
      const d = decompose(ch);
      if (!d) return false;
      const steps = hangulSteps(d);
      insertChar(steps[0]);
      for (let k = 1; k < steps.length; k++) {
        await sleep(randBetween(cfg.jamoMinMs, cfg.jamoMaxMs));
        backspaceChar();
        insertChar(steps[k]);
      }
      return true;
    }

    const chars = Array.from(text);
    let typed = 0;
    for (let i = 0; i < chars.length; i++) {
      if (isAborted()) { resolve({ ...log, ok: true, aborted: true, typed }); return; }
      const ch = chars[i];
      if (ch === '\n') {
        insertChar('\n');
      } else {
        const isHangul = ch.charCodeAt(0) >= 0xAC00 && ch.charCodeAt(0) <= 0xD7A3;
        let done = false;
        if (isHangul) done = await typeHangul(ch);
        if (!done) insertChar(ch);
      }
      typed++;
      if (typed % 6 === 0) ensureVisible();   // 타이핑 중 입력창이 화면 밖으로 밀리면 다시 중앙
      const fast = /[ ,.!?·~]/.test(ch);
      await sleep(randBetween(
        fast ? Math.floor(cfg.minMs * 0.6) : cfg.minMs,
        fast ? Math.floor(cfg.maxMs * 0.7) : cfg.maxMs,
      ));
    }

    // 6) 등록 — cfg.submit=true일 때만
    if (cfg.submit) {
      await sleep(randBetween(400, 800));
      target.dispatchEvent(new Event('change', { bubbles: true }));
      target.dispatchEvent(new Event('blur', { bubbles: true }));
      const btn = findSubmit();
      if (!btn || !btn.offsetParent) {
        resolve({ ...log, ok: true, typed, submitted: false, reason: 'submit-button-disappeared' });
        return;
      }
      for (let i = 0; i < 10 && (btn.disabled || btn.getAttribute('aria-disabled') === 'true'); i++) {
        await sleep(150);
      }
      // 등록 결과 검증 — 입력창이 비면 성공, 제한/에러 메시지가 뜨면 차단(limited).
      // 네이버 제한은 네이티브 alert로 뜨는데, installDialogHookPageScript가 이를
      // documentElement[data-hare-dialog]에 기록해두므로 그 속성도 함께 본다.
      const limitRe = /(제한|한도|도배|스팸|잠시\s*후|차단|초과|too many|블라인드|등록할 수 없)/;
      function findLimitMessage() {
        const dlg = (document.documentElement.getAttribute('data-hare-dialog') || '').trim();
        if (dlg && limitRe.test(dlg)) return dlg.slice(0, 120);
        const sels = [
          '.u_cbox_error_message', '.u_cbox_message', '.u_cbox_guide_text',
          '.u_cbox_layer_comment', '.u_cbox_layer', '[class*="u_cbox"][class*="error"]',
          '.layer_message', '.api_error',
        ];
        for (const sel of sels) {
          for (const el of document.querySelectorAll(sel)) {
            if (!el.offsetParent) continue;
            const t = (el.textContent || '').trim();
            if (t && limitRe.test(t)) return t.slice(0, 120);
          }
        }
        return null;
      }
      // 직전 다이얼로그 기록 제거 — 이번 등록의 결과만 보게.
      try { document.documentElement.removeAttribute('data-hare-dialog'); } catch (_) {}
      const beforeLen = getLen();
      btn.click();
      let limitMsg = null, cleared = false;
      for (let i = 0; i < 24; i++) {
        await sleep(150);
        limitMsg = findLimitMessage();
        if (limitMsg) break;
        if (beforeLen > 0 && getLen() <= Math.max(0, Math.floor(beforeLen * 0.1))) { cleared = true; break; }
      }
      if (limitMsg) {
        // 하드 한도(하루/총량 도달) vs 일시적 제한(도배 방지·잠시 후) 구분.
        // 하드 한도는 몇 분 백오프해도 안 풀리므로 호출부가 즉시 중단하게 신호.
        const hardLimit = /(이미 제한된 개수|더이상 등록|더 이상 등록|하루|오늘 작성|일일)/.test(limitMsg);
        resolve({ ...log, ok: false, typed, submitted: false, reason: 'rate-limited', limited: true, hardLimit, limitMsg });
        return;
      }
      if (cleared)  { resolve({ ...log, ok: true, typed, submitted: true }); return; }
      resolve({ ...log, ok: false, typed, submitted: false, reason: 'submit-unverified' });
      return;
    }

    resolve({ ...log, ok: true, typed, submitted: false });
    } catch (e) {
      // new Promise(async …) 안티패턴 방어 — async 실행자가 던지면 reject가 삼켜져
      // resolve가 영영 안 불리고 executeScript가 안 끝난다. 어떤 예외든 실패로 마무리한다.
      try { resolve({ ...log, ok: false, reason: 'exception: ' + ((e && e.message) || String(e)) }); } catch (_) {}
    }
  });
}
