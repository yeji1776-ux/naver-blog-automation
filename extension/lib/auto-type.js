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
      try { target.focus({ preventScroll: true }); } catch (_) {}
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      try { sel.removeAllRanges(); sel.addRange(range); } catch (_) {}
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
      // caretToEnd 후에도 range가 없을 수 있음(target 미포커스 등) → getRangeAt가
      //   "0 is not a valid index"로 던지지 않게, 없으면 target 끝에 직접 range를 만든다.
      let range;
      if (sel && sel.rangeCount > 0) {
        range = sel.getRangeAt(0);
      } else {
        range = document.createRange();
        range.selectNodeContents(target);
        range.collapse(false);
      }
      range.deleteContents();
      const node = ch === '\n' ? document.createElement('br') : document.createTextNode(ch);
      range.insertNode(node);
      range.setStartAfter(node);
      range.setEndAfter(node);
      if (sel) { try { sel.removeAllRanges(); sel.addRange(range); } catch (_) {} }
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
      // ⚠️ 여기서 getLen()으로 "제대로 들어갔나" 재검증하지 말 것. 일부 댓글창은 입력 직후
      //    innerText 길이가 실제와 다르게 읽혀, 잘 들어간 글자를 안 들어갔다고 오판하고
      //    재입력 → "스"가 "스스스"로 불어나는 사고가 난다. 씹힘(~~~~!)은 등록 직전
      //    한글 수 검증에서 막으므로 여기선 재입력하지 않는다.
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
      // 등록 전 대기 — 타이핑 결과를 사람이 눈으로 확인하고, 오타/이상 입력이면
      // 상단 "중지"로 전송을 취소할 수 있는 여유(기본 5초). 이 사이 중지하면 등록 안 함.
      const preSubmitMs = Number.isFinite(cfg.preSubmitMs) ? cfg.preSubmitMs : 5000;
      for (let waited = 0; waited < preSubmitMs && !isAborted(); waited += 200) await sleep(200);
      if (isAborted()) { resolve({ ...log, ok: true, aborted: true, typed, submitted: false }); return; }
      {
        const off = offTarget();
        if (off) { resolve({ ...log, ok: false, offPost: true, reason: 'post-deleted', detail: off, typed, submitted: false }); return; }
      }
      target.dispatchEvent(new Event('change', { bubbles: true }));
      target.dispatchEvent(new Event('blur', { bubbles: true }));

      // 안전장치: 입력된 내용이 초안과 심하게 다르면(조합입력 실패로 한글이 빠지고 부호만
      // 남는 등) 등록하지 않는다. 초안 한글의 절반 이상은 실제로 들어가야 등록 진행.
      {
        const wantHangul = (text.match(/[가-힣]/g) || []).length;
        const got = isCE ? (target.innerText || target.textContent || '') : (target.value || '');
        const gotHangul = (got.match(/[가-힣]/g) || []).length;
        if (wantHangul >= 4 && gotHangul < wantHangul * 0.5) {
          resolve({ ...log, ok: false, typed, submitted: false, reason: '입력이 깨져 등록 취소 — 다시 시도하세요' });
          return;
        }
      }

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
      // 등록 직전 입력창 실제 내용 — 성공 시 이걸 기록으로 남겨(초안이 아니라 진짜 입력된 것).
      const beforeText = isCE ? (target.innerText || target.textContent || '') : (target.value || '');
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
      if (cleared)  { resolve({ ...log, ok: true, typed, submitted: true, content: beforeText }); return; }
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
                resolve({ ...log, ok: true, typed, submitted: true, content: beforeText });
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
// 자동 글쓰기 준비 — 글쓰기 페이지(에디터 프레임)가 뜰 때까지 기다리고 진입 팝업을 정리한다.
//   · "작성 중인 글이 있습니다" 복원 팝업 → 취소(새 글로 시작. 이전 임시저장 글은 목록에 그대로 남음)
//   · 도움말 패널 → 닫기
// allFrames 주입. 에디터 프레임이 아니면 skipped.
// 반환: { ok, ready, dismissed:[...] } | { skipped:true }
// ────────────────────────────────────────────────────────────
export function prepareWriteEditorPageScript() {
  return new Promise(async (resolve) => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const visible = (el) => !!el && el.offsetParent !== null;
    const txt = (el) => (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
    const isEditor = () => !!document.querySelector('.se-content, .se-documentTitle, .se-component.se-text');
    // 에디터가 늦게 그려지는 프레임 대비 — 잠깐 기다린다
    for (let i = 0; i < 40 && !isEditor(); i++) await sleep(150);
    if (!isEditor()) { resolve({ skipped: true, url: location.href.slice(0, 120) }); return; }

    const dismissed = [];
    // 팝업은 에디터보다 늦게 뜨기도 한다 — 2.5초 동안 몇 번 훑는다
    for (let round = 0; round < 10; round++) {
      // 작성 중 글 복원 팝업
      for (const pop of document.querySelectorAll('.se-popup, [class*="popup"], [role="dialog"]')) {
        if (!visible(pop)) continue;
        const t = txt(pop);
        if (/작성\s*중인\s*글|이어서\s*작성|임시\s*저장된\s*글/.test(t)) {
          const cancel = Array.from(pop.querySelectorAll('button')).find(b => visible(b) && /^취소$/.test(txt(b)));
          if (cancel) { cancel.click(); dismissed.push('작성중 글 팝업 → 취소'); await sleep(400); }
        }
      }
      // 도움말 패널
      const help = document.querySelector('.se-help-panel-close-button, button[class*="help"][class*="close"]');
      if (visible(help)) { help.click(); dismissed.push('도움말 닫기'); await sleep(300); }
      await sleep(250);
    }
    const titleReady = !!document.querySelector('.se-documentTitle .se-text-paragraph, .se-title-text .se-text-paragraph');
    resolve({ ok: true, ready: titleReady, dismissed, url: location.href.slice(0, 120) });
  });
}

// 제목 칸 포커스 + 캐럿 끝 배치. 이후 입력은 chrome.debugger 가 담당.
// 반환: { ok, existing } | { skipped:true } | { ok:false, reason }
export function focusPostTitlePageScript() {
  return new Promise(async (resolve) => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    if (!document.querySelector('.se-content, .se-documentTitle')) { resolve({ skipped: true }); return; }
    let p = null;
    for (let i = 0; i < 40 && !p; i++) {
      p = document.querySelector('.se-documentTitle .se-text-paragraph, .se-title-text .se-text-paragraph');
      if (!p) await sleep(150);
    }
    if (!p) { resolve({ ok: false, reason: 'title-not-found' }); return; }
    try {
      p.scrollIntoView({ block: 'center' });
      p.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      p.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      let root = p;
      while (root && root !== document.body && root.getAttribute?.('contenteditable') !== 'true') root = root.parentElement;
      try { (root && root !== document.body ? root : p).focus({ preventScroll: true }); } catch (_) {}
      const range = document.createRange();
      range.selectNodeContents(p);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) { resolve({ ok: false, reason: 'exception: ' + e.message }); return; }
    await sleep(200);
    // 빈 제목 칸에도 회색 안내문("제목", .se-placeholder)이 들어 있다 — 그건 빼고 센다.
    const clone = p.cloneNode(true);
    clone.querySelectorAll('.se-placeholder, [class*="placeholder"]').forEach(el => el.remove());
    resolve({ ok: true, existing: (clone.textContent || '').replace(/\u200b/g, '').trim().length });
  });
}

// 상단 "저장"(임시저장) 클릭 → 저장 확인. 발행 버튼은 건드리지 않는다.
// 확인 기준: "저장되었습니다" 류 토스트, 또는 옆 임시저장 개수 증가.
// 반환: { ok, saved, how, before, after } | { skipped:true } | { ok:false, reason }
export function clickSaveDraftPageScript() {
  return new Promise(async (resolve) => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const visible = (el) => !!el && el.offsetParent !== null;
    const txt = (el) => (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
    const buttons = () => Array.from(document.querySelectorAll('button')).filter(visible);
    // "저장" 글자 그대로인 버튼만 (발행·저장 개수 버튼 제외)
    const saveBtn = buttons().find(b => /^저장$/.test(txt(b)) || /save_btn/.test(String(b.className)) && /저장/.test(txt(b)));
    if (!saveBtn) {
      if (!document.querySelector('.se-content, .se-documentTitle')) { resolve({ skipped: true }); return; }
      resolve({ ok: false, reason: 'save-button-not-found' }); return;
    }
    // 저장 개수 버튼: 저장 버튼 바로 옆 숫자
    const countOf = () => {
      const near = saveBtn.parentElement?.querySelectorAll('button') || [];
      for (const b of near) { if (b !== saveBtn && /^\d+$/.test(txt(b))) return Number(txt(b)); }
      const c = buttons().find(b => /save_count|count_btn/.test(String(b.className)) && /^\d+$/.test(txt(b)));
      return c ? Number(txt(c)) : null;
    };
    const before = countOf();
    saveBtn.click();
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      const toast = Array.from(document.querySelectorAll('[class*="toast"], [class*="Toast"], .se-toast, [role="alert"], [role="status"]'))
        .find(el => visible(el) && /저장되었|저장 완료|임시저장/.test(txt(el)));
      if (toast) { resolve({ ok: true, saved: true, how: 'toast', before, after: countOf() }); return; }
      const after = countOf();
      if (before != null && after != null && after > before) { resolve({ ok: true, saved: true, how: 'count', before, after }); return; }
    }
    resolve({ ok: true, saved: false, before, after: countOf(), reason: '저장 확인 신호 없음(토스트·개수 변화 없음)' });
  });
}

// ────────────────────────────────────────────────────────────
// 게시글 메인 댓글창에 댓글 작성 — 이웃 답방용.
// 답글 함수와 구조는 비슷하지만 "특정 commentNo 옆 답글 버튼"이 아니라
// 페이지 최상단의 cbox 작성 폼(u_cbox_inbox)을 잡는다.
// ────────────────────────────────────────────────────────────
// 삭제된 글에 대한 진짜 방어선 — 확장 쪽에서 탭의 최종 URL을 확인한다.
//
// 대상 글이 삭제되면 네이버는 그 URL에서
//   alert('게시물이 삭제되었거나…'); location.replace('/PostList.naver?blogId=…')
// 를 실행해 글 목록(=최신글 본문 + 댓글 영역)으로 갈아탄다. 그 상태로 폼을 찾아 등록하면
// 엉뚱한 글에 댓글이 달린다. 확장 쪽에서 보는 탭 URL은 same-origin 제약이 없어
// 페이지 스크립트보다 신뢰할 수 있으므로, 타이핑을 시작하기 전에 여기서 끊는다.
//
// 반환: { ok: true } | { ok: false, reason, url, want, got }
export function evaluateUrlOnPost(url, expectLogNo) {
  const want = String(expectLogNo || '');
  if (!url) return { ok: true };
  const got = (url.match(/[?&]logNo=(\d+)/i)
    || url.match(/blog\.naver\.com\/[^/?#]+\/(\d{6,})/i) || [])[1] || '';
  // 글 목록·홈으로 갈아탔다 = 대상 글이 사라졌다.
  // (PostList.naver?…&logNo=… 처럼 정상 글이 목록 URL로 열리는 형태가 있어, logNo가
  //  기대값과 같으면 정상으로 본다.)
  if (/\/(PostList|PostThumbnailList|BlogHome|prologue)\.naver/i.test(url)) {
    if (got && (!want || got === want)) return { ok: true };
    return { ok: false, reason: 'post-deleted', url, want, got };
  }
  // 탭 URL에서 logNo를 못 읽는 건 흔하다(퍼머링크가 프레임 안에 있는 형태 등) → 통과.
  if (!got || !want) return { ok: true };
  if (got !== want) return { ok: false, reason: 'logno-mismatch', url, want, got };
  return { ok: true };
}

export async function assertTabOnPost(tabId, expectLogNo) {
  let url = '';
  try { url = (await chrome.tabs.get(tabId))?.url || ''; } catch (_) { return { ok: true }; }
  return evaluateUrlOnPost(url, expectLogNo);
}

// ────────────────────────────────────────────────────────────
// 타이핑 도중 탭이 대상 글을 떠나는 것을 감시한다.
//
// 삭제된 글은 네이티브 alert('게시물이 삭제되었거나…')를 띄우는데, alert가 떠 있는 동안
// 렌더러가 멈춰 리다이렉트가 미뤄진다. 그래서 타이핑 직전 URL 검사는 통과해 버리고,
// 하레가 "확인"을 누른 뒤에야 /PostList.naver(=그 사람의 최신글)로 갈아탄다.
// 그 상태로 타이핑·재시도가 이어지면 엉뚱한 새 글에 댓글이 달린다(2026-09-26 사고).
// → 탭이 대상 글을 벗어나는 순간을 기록해 두고, 각 시도 전·후에 끊는다.
// ────────────────────────────────────────────────────────────
export function watchTabOffPost(tabId, expectLogNo, onLeave) {
  let left = null;
  const check = (url) => {
    if (left || !url) return;
    const v = evaluateUrlOnPost(url, expectLogNo);
    if (!v.ok) {
      left = v;
      // 타이핑이 돌고 있으면 즉시 멈춘다 — 새 글에 글자가 들어가기 전에.
      try { onLeave?.(v); } catch (_) {}
    }
  };
  const onUpd = (id, info, tab) => { if (id === tabId) check(info.url || tab?.url || ''); };
  try { chrome.tabs.onUpdated.addListener(onUpd); } catch (_) {}
  return {
    expectLogNo,
    left: () => left,
    stop: () => { try { chrome.tabs.onUpdated.removeListener(onUpd); } catch (_) {} },
  };
}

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
    // 대상 글 확인 — 댓글창이 열린 "바로 이 프레임"의 주소로 본다.
    // 데스크탑 블로그는 탭 주소(blog.naver.com/아이디/글번호)는 그대로 두고 안쪽 mainFrame만
    // PostView → (삭제 alert 확인) → PostList(=최신글)로 갈아탄다. 탭 주소만 보는 확장 쪽
    // 검사(assertTabOnPost·watchTabOffPost)는 이걸 못 봐서 최신글에 이전 글 답방이 달렸다
    // (2026-10-17). 댓글창이 있는 프레임에서만 보므로 allFrames 프레임별 오탐(09-13)과 무관.
    const offTarget = () => {
      const want = String(cfg.expectLogNo || '');
      if (!want) return null;
      const href = location.href;
      const got = (href.match(/[?&]logNo=(\d+)/i) || href.match(/blog\.naver\.com\/[^/?#]+\/(\d{6,})/i) || [])[1] || '';
      if (/\/(PostList|PostThumbnailList|BlogHome|prologue)\.naver/i.test(href) && got !== want) return 'list-page';
      if (got && got !== want) return 'logno-mismatch';
      return null;
    };
    {
      const off = offTarget();
      if (off) { resolve({ ...log, ok: false, offPost: true, reason: 'post-deleted', detail: off }); return; }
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
      try { target.focus({ preventScroll: true }); } catch (_) {}
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      try { sel.removeAllRanges(); sel.addRange(range); } catch (_) {}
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
      // caretToEnd 후에도 range가 없을 수 있음(target 미포커스 등) → getRangeAt가
      //   "0 is not a valid index"로 던지지 않게, 없으면 target 끝에 직접 range를 만든다.
      let range;
      if (sel && sel.rangeCount > 0) {
        range = sel.getRangeAt(0);
      } else {
        range = document.createRange();
        range.selectNodeContents(target);
        range.collapse(false);
      }
      range.deleteContents();
      const node = ch === '\n' ? document.createElement('br') : document.createTextNode(ch);
      range.insertNode(node);
      range.setStartAfter(node);
      range.setEndAfter(node);
      if (sel) { try { sel.removeAllRanges(); sel.addRange(range); } catch (_) {} }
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
      // ⚠️ 여기서 getLen()으로 "제대로 들어갔나" 재검증하지 말 것. 일부 댓글창은 입력 직후
      //    innerText 길이가 실제와 다르게 읽혀, 잘 들어간 글자를 안 들어갔다고 오판하고
      //    재입력 → "스"가 "스스스"로 불어나는 사고가 난다. 씹힘(~~~~!)은 등록 직전
      //    한글 수 검증에서 막으므로 여기선 재입력하지 않는다.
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
      // 등록 전 대기 — 타이핑 결과를 사람이 눈으로 확인하고, 오타/이상 입력이면
      // 상단 "중지"로 전송을 취소할 수 있는 여유(기본 5초). 이 사이 중지하면 등록 안 함.
      const preSubmitMs = Number.isFinite(cfg.preSubmitMs) ? cfg.preSubmitMs : 5000;
      for (let waited = 0; waited < preSubmitMs && !isAborted(); waited += 200) await sleep(200);
      if (isAborted()) { resolve({ ...log, ok: true, aborted: true, typed, submitted: false }); return; }
      target.dispatchEvent(new Event('change', { bubbles: true }));
      target.dispatchEvent(new Event('blur', { bubbles: true }));

      // 안전장치: 입력된 내용이 초안과 심하게 다르면(조합입력 실패로 한글이 빠지고 부호만
      // 남는 등) 등록하지 않는다. 초안 한글의 절반 이상은 실제로 들어가야 등록 진행.
      {
        const wantHangul = (text.match(/[가-힣]/g) || []).length;
        const got = isCE ? (target.innerText || target.textContent || '') : (target.value || '');
        const gotHangul = (got.match(/[가-힣]/g) || []).length;
        if (wantHangul >= 4 && gotHangul < wantHangul * 0.5) {
          resolve({ ...log, ok: false, typed, submitted: false, reason: '입력이 깨져 등록 취소 — 다시 시도하세요' });
          return;
        }
      }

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
      // 등록 직전 입력창 실제 내용 — 성공 시 이걸 기록으로 남겨(초안이 아니라 진짜 입력된 것).
      const beforeText = isCE ? (target.innerText || target.textContent || '') : (target.value || '');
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
      if (cleared)  { resolve({ ...log, ok: true, typed, submitted: true, content: beforeText }); return; }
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
// 구분선 삽입 — 블로그에 작성 중 빈 줄(문단 사이) 자리마다. 사진 넣을 자리 표시용(하레가 나중에 지움).
// 툴바 "구분선" 버튼 클릭(정렬처럼 버튼 onClick이 SE ONE 커맨드라 합성 click이 먹힘) →
// 새 구분선 아래 텍스트 컴포넌트 끝에 캐럿을 꽂아 이어 타이핑하게 한다.
// 반환: { ok } | { ok:false, reason } | { skipped:true }
// ────────────────────────────────────────────────────────────
export function insertDividerPageScript() {
  return new Promise(async (resolve) => {
    if (!document.querySelector('.se-content, .se-toolbar')) { resolve({ skipped: true }); return; }
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const visible = (el) => el && el.offsetParent !== null;
    const label = (el) => [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-name'),
      el.getAttribute('data-log'), typeof el.className === 'string' ? el.className : '', el.textContent].join(' ');
    const comps = () => Array.from(document.querySelectorAll('.se-content .se-component'));
    try {
      let btn = null;
      for (const s of ['button.se-insert-menu-button-horizontalLine', 'button[data-name="horizontal-line"]',
        'button[data-name="horizontalLine"]', '.se-toolbar-item-horizontal-line button', 'button[data-log*="hline"]']) {
        const el = document.querySelector(s);
        if (visible(el)) { btn = el; break; }
      }
      // 툴바 "구분선" 버튼 옆 ▾ 화살표는 스타일 목록을 연다 → 글자가 딱 "구분선"인 버튼 우선
      if (!btn) for (const el of document.querySelectorAll('button')) {
        if (visible(el) && !el.closest('.se-content') && (el.textContent || '').trim() === '구분선') { btn = el; break; }
      }
      if (!btn) for (const el of document.querySelectorAll('button')) {
        if (visible(el) && !el.closest('.se-content') && /구분선|horizontal.?line|hline/i.test(label(el))) { btn = el; break; }
      }
      if (!btn) { resolve({ ok: false, reason: 'divider-button-not-found' }); return; }
      const before = comps().length;
      btn.click();
      for (let i = 0; i < 25 && comps().length <= before; i++) await sleep(100);
      if (comps().length <= before) { resolve({ ok: false, reason: 'divider-not-inserted' }); return; }
      await sleep(150);
      // 끝에서 타이핑 중이므로 새 구분선 = 문서의 마지막 구분선
      const hrs = document.querySelectorAll('.se-content .se-component.se-horizontalLine, .se-content .se-component[class*="horizontal"]');
      const hr = hrs[hrs.length - 1];
      const sel = window.getSelection();
      const anchor = sel && sel.anchorNode;
      const inTextAfter = anchor && hr && anchor.parentElement?.closest?.('.se-text-paragraph')
        && (hr.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_FOLLOWING);
      if (inTextAfter) { resolve({ ok: true }); return; }
      // 캐럿이 안 옮겨졌으면 구분선 다음 텍스트 컴포넌트로 직접
      let next = hr ? hr.nextElementSibling : null;
      while (next && !next.matches('.se-component.se-text')) next = next.nextElementSibling;
      if (!next) { resolve({ ok: false, reason: 'no-text-after-divider' }); return; }
      const ps = next.querySelectorAll('.se-text-paragraph');
      const p = ps[ps.length - 1];
      if (!p) { resolve({ ok: false, reason: 'no-paragraph-after-divider' }); return; }
      p.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      p.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      const root = p.closest('[contenteditable="true"]');
      try { root && root.focus({ preventScroll: true }); } catch (_) {}
      const range = document.createRange();
      range.selectNodeContents(p);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      await sleep(80);
      resolve({ ok: true, moved: true });
    } catch (e) {
      resolve({ ok: false, reason: 'exception: ' + ((e && e.message) || String(e)) });
    }
  });
}

// ────────────────────────────────────────────────────────────
// 서식 입히기 — 글을 다 친 뒤 대상마다 ① 위치 찾기(locate) → ② 진짜 마우스 드래그로 선택(debugger) → ③ 툴바(apply).
// 페이지 스크립트로 DOM selection을 잡으면 SE ONE이 선택으로 인식 안 한다(남아 있던 전체 선택에 서식이 들어감).
// 입력과 마찬가지로 선택도 debugger 진짜 마우스 이벤트여야 한다.
// ────────────────────────────────────────────────────────────

// ① item: { text, kind, line? } — line(그 줄 전체 글자)과 같은 문단에서 text를 찾는다. cursor: 이 문단 번호부터.
// 반환: { ok, start:{x,y}, end:{x,y}, cursor, alreadyBold } — 좌표는 최상위 창 기준(debugger 마우스 좌표계).
export function locateFormatTargetPageScript(item, cursor) {
  return new Promise(async (resolve) => {
    if (!document.querySelector('.se-content .se-text-paragraph')) { resolve({ skipped: true }); return; }
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const norm = (s) => String(s || '').replace(/​/g, '').replace(/\s+/g, ' ').trim();
    try {
      const paras = Array.from(document.querySelectorAll('.se-content .se-component.se-text .se-text-paragraph'))
        .filter(p => !p.closest('.se-documentTitle, .se-section-documentTitle'));
      const want = norm(item.text), wantLine = item.line ? norm(item.line) : null;
      let hit = null;
      for (let i = cursor || 0; i < paras.length && !hit; i++) {
        const t = norm(paras[i].textContent);
        const ok = wantLine != null ? t === wantLine && t.includes(want)
          : (item.kind === 'heading' ? t === want : t.includes(want));
        if (ok) hit = { p: paras[i], i };
      }
      if (!hit) { resolve({ ok: false, reason: 'not-found', cursor }); return; }
      // 문단 안 text node를 이어 붙여 위치 → 첫 글자·끝 글자 노드/오프셋
      const walker = document.createTreeWalker(hit.p, NodeFilter.SHOW_TEXT);
      const nodes = []; let full = '';
      for (let n = walker.nextNode(); n; n = walker.nextNode()) { nodes.push({ n, start: full.length }); full += n.nodeValue; }
      const needle = String(item.text).trim();
      const idx = full.indexOf(needle);
      if (idx < 0) { resolve({ ok: false, reason: 'text-mismatch', cursor: hit.i }); return; }
      const at = (pos) => { for (let i = nodes.length - 1; i >= 0; i--) if (pos >= nodes[i].start) return { n: nodes[i].n, o: pos - nodes[i].start }; return null; };
      hit.p.scrollIntoView({ block: 'center', behavior: 'auto' });
      const charRect = (pos) => { const a = at(pos); const r = document.createRange(); r.setStart(a.n, a.o); r.setEnd(a.n, Math.min(a.o + 1, a.n.nodeValue.length)); return r.getBoundingClientRect(); };
      // 스크롤·앞 소제목 확대로 레이아웃이 움직이는 중이면 좌표가 틀어진다 → 두 번 연속 같을 때까지 잰다
      let r1 = null, r2 = null;
      for (let k = 0; k < 10; k++) {
        await sleep(150);
        const a1 = charRect(idx), a2 = charRect(idx + needle.length - 1);
        const same = r1 && Math.abs(a1.top - r1.top) < 1 && Math.abs(a1.left - r1.left) < 1;
        r1 = a1; r2 = a2;
        if (same) break;
      }
      // iframe 안이면 바깥 창까지 오프셋을 더한다
      let ox = 0, oy = 0, w = window;
      try {
        while (w !== w.top && w.frameElement) {
          const fr = w.frameElement.getBoundingClientRect();
          ox += fr.left + (w.frameElement.clientLeft || 0); oy += fr.top + (w.frameElement.clientTop || 0);
          w = w.parent;
        }
      } catch (_) {}
      // 클릭할 지점(끝 글자)에 실제로 그 문단이 있는지 — 드롭다운·팝업이 덮고 있으면 클릭이 막힌다
      const top = document.elementFromPoint(r2.right - 2, r2.top + r2.height / 2);
      const covered = !top || !hit.p.contains(top);
      const coverInfo = covered && top ? [top.tagName.toLowerCase(), (typeof top.className === 'string' ? top.className : '').slice(0, 60), (top.textContent || '').trim().slice(0, 20)].join(' | ') : '';
      const el = at(idx).n.parentElement;
      const alreadyBold = !!el && parseInt(getComputedStyle(el).fontWeight, 10) >= 600;
      resolve({
        ok: true, cursor: item.kind === 'heading' ? hit.i + 1 : hit.i, alreadyBold, covered, coverInfo,
        start: { x: Math.round(ox + r1.left + 1), y: Math.round(oy + r1.top + r1.height / 2) },
        end: { x: Math.round(ox + r2.right - 1), y: Math.round(oy + r2.top + r2.height / 2) },
      });
    } catch (e) {
      resolve({ ok: false, reason: 'exception: ' + ((e && e.message) || String(e)), cursor });
    }
  });
}

// ③ 이미 (진짜 마우스로) 선택된 글자에 툴바 서식. kind: 'bold' | 'heading'.
// opts: { size: 34, font: '우리딸손글씨', color: '#2f6fde' | '' }. 색은 팔레트에서 가장 가까운 것.
// 반환: { ok, errors:[...], debug? }
// expect: 선택돼 있어야 할 글자. 실제 선택이 다르면 서식 없이 { selectFailed, selected } 반환(엉뚱한 곳에 서식 방지).
export function applyToolbarFormatPageScript(kind, opts, expect) {
  return new Promise(async (resolve) => {
    if (!document.querySelector('.se-toolbar, .se-content')) { resolve({ skipped: true }); return; }
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const visible = (el) => el && el.offsetParent !== null;
    const label = (el) => [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-name'),
      el.getAttribute('data-log'), typeof el.className === 'string' ? el.className : ''].join(' ');
    const brief = (el) => [el.tagName.toLowerCase(), (typeof el.className === 'string' ? el.className : '').slice(0, 60),
      el.getAttribute('data-name') || '', el.getAttribute('aria-label') || el.getAttribute('title') || '',
      (el.textContent || '').trim().slice(0, 15)].join(' | ');
    const out = { ok: true, errors: [], debug: {} };
    if (expect) {
      // SE ONE은 드래그 선택을 자체 하이라이트로 그리고 브라우저 선택은 비워 두기도 한다 →
      // 비어 있으면 에디터 자체 선택으로 보고 진행(맞게 됐는지는 적용 후 확인). 다른 글자가 잡혀 있을 때만 막는다.
      const nz = (t) => String(t || '').replace(/[\u200b\s]/g, '');
      const selected = String(window.getSelection() || '');
      if (nz(selected) && (!nz(selected).includes(nz(expect)) || nz(selected).length > nz(expect).length + 4)) {
        resolve({ ok: false, selectFailed: true, selected: selected.slice(0, 60), errors: [] });
        return;
      }
    }
    const FONTS = ['기본서체', '나눔고딕', '나눔명조', '나눔바른고딕', '나눔스퀘어', '마루부리', '다시시작해', '바른히피', '우리딸손글씨'];
    function toolbarBtn(sels, re) {
      for (const s of sels) { const el = document.querySelector(s); if (visible(el)) return el; }
      for (const el of document.querySelectorAll('button')) {
        if (visible(el) && !el.closest('.se-content') && re.test(label(el))) return el;
      }
      return null;
    }
    // 툴바 글씨체 버튼 = 현재 글꼴 이름이 적힌 드롭다운, 크기 버튼 = 숫자만 적힌 드롭다운
    const toolbarByText = (re) => {
      for (const el of document.querySelectorAll('button')) {
        if (visible(el) && !el.closest('.se-content') && re.test((el.textContent || '').trim())) return el;
      }
      return null;
    };
    function hexToRgb(h) { const m = /^#?([0-9a-f]{6})$/i.exec(h || ''); if (!m) return null; const v = parseInt(m[1], 16); return [v >> 16 & 255, v >> 8 & 255, v & 255]; }
    function cssToRgb(c) { const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(c || ''); return m ? [+m[1], +m[2], +m[3]] : hexToRgb(c); }
    // 목록 항목 글자는 화면용+숨김용이 겹쳐 "3434", "우리딸손글씨우리딸손글씨선택됨"으로 읽힌다 → 접어서 하나로.
    const optText = (el) => {
      let t = (el.textContent || '').replace(/\s+/g, '').replace(/선택됨$/, '');
      if (t.length % 2 === 0 && t.slice(0, t.length / 2) === t.slice(t.length / 2)) t = t.slice(0, t.length / 2);
      return t;
    };
    // 드롭다운 열기 → 열면서 새로 보이게 된 항목(=그 드롭다운의 목록)만 후보로 고른다.
    const OPT_SEL = 'button, li, a, [role="option"], [role="button"], [role="menuitem"]';
    async function pickFromLayer(openBtn, scoreFn, tag) {
      const before = new Set(Array.from(document.querySelectorAll(OPT_SEL)).filter(visible));
      openBtn.click();
      await sleep(350);
      const fresh = Array.from(document.querySelectorAll(OPT_SEL)).filter(el => visible(el) && !before.has(el) && el !== openBtn);
      out.debug[tag] = { opener: brief(openBtn), options: fresh.slice(0, 40).map(brief) };
      let best = null, bestScore = Infinity;
      for (const el of fresh) {
        const sc = scoreFn(el);
        if (sc != null && sc < bestScore) { bestScore = sc; best = el; }
      }
      if (!best) { if (fresh.some(visible)) openBtn.click(); await sleep(100); return false; }
      best.click();
      await sleep(250);
      // 목록이 안 닫히면 화면 가운데를 덮어 다음 소제목 클릭이 전부 막힌다 → 남아 있으면 닫는다
      if (fresh.some(visible)) { openBtn.click(); await sleep(150); }
      return true;
    }
    try {
      if (kind === 'bold') {
        const b = toolbarBtn(['button.se-bold-toolbar-button', 'button[data-name="bold"]'], /굵게|bold/i);
        if (!b) out.errors.push('bold-button-not-found'); else { b.click(); await sleep(120); }
      } else {
        if (opts && opts.size) {
          const sb = toolbarBtn(['button.se-font-size-code-toolbar-button', 'button[data-name="font-size"]'], /글자 ?크기|font.?size/i)
            || toolbarByText(/^\d{2}$/);
          const done = sb && await pickFromLayer(sb, (el) => {
            const t = optText(el);
            if (!/^\d{2}$/.test(t)) return null;
            return Math.abs(Number(t) - Number(opts.size)) * 10 + (el.tagName === 'BUTTON' ? 0 : 1);
          }, 'size');
          if (!done) out.errors.push(sb ? 'font-size-option-not-found' : 'font-size-button-not-found');
        }
        if (opts && opts.font) {
          const fb = toolbarBtn(['button.se-font-family-toolbar-button', 'button[data-name="font-family"]'], /글꼴|글씨체|font.?family/i)
            || toolbarByText(new RegExp('^(' + FONTS.join('|') + ')$'));
          const done = fb && await pickFromLayer(fb, (el) => {
            if (optText(el) !== opts.font) return null;
            return (el.tagName === 'BUTTON' ? 0 : 100) + el.querySelectorAll('*').length;   // 버튼·가장 안쪽 우선
          }, 'font');
          if (!done) out.errors.push(fb ? 'font-family-option-not-found' : 'font-family-button-not-found');
        }
        if (opts && opts.color) {
          const target = hexToRgb(opts.color);
          const cb = toolbarBtn(['button.se-font-color-toolbar-button', 'button[data-name="font-color"]'], /글자 ?색|글자색|font.?color/i);
          const done = cb && target && await pickFromLayer(cb, (el) => {
            const rgb = cssToRgb(el.getAttribute('data-color') || el.getAttribute('data-value') || getComputedStyle(el).backgroundColor);
            if (!rgb || (getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)' && !el.getAttribute('data-color'))) return null;
            return (rgb[0] - target[0]) ** 2 + (rgb[1] - target[1]) ** 2 + (rgb[2] - target[2]) ** 2;
          }, 'color');
          if (!done) out.errors.push('font-color-failed');
        }
      }
    } catch (e) {
      out.ok = false;
      out.errors.push('exception: ' + ((e && e.message) || String(e)));
    }
    if (!out.errors.length) delete out.debug;
    resolve(out);
  });
}

// 소제목 서식이 실제로 들어갔는지 — 그 문단 글자의 계산된 크기·글꼴을 본문 기본값과 비교.
// 반환: { ok, sizeOk, fontOk, size, family } | { ok:false, reason }
export function verifyHeadingFormatPageScript(item, cursor, opts) {
  return new Promise((resolve) => {
    if (!document.querySelector('.se-content .se-text-paragraph')) { resolve({ skipped: true }); return; }
    const norm = (s) => String(s || '').replace(/​/g, '').replace(/\s+/g, ' ').trim();
    try {
      const paras = Array.from(document.querySelectorAll('.se-content .se-component.se-text .se-text-paragraph'))
        .filter(p => !p.closest('.se-documentTitle, .se-section-documentTitle'));
      const wantLine = norm(item.line || item.text);
      let p = null;
      for (let i = cursor || 0; i < paras.length && !p; i++) if (norm(paras[i].textContent) === wantLine) p = paras[i];
      if (!p) { resolve({ ok: false, reason: 'not-found' }); return; }
      // 글자가 든 가장 안쪽 요소
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      let el = null;
      for (let n = walker.nextNode(); n; n = walker.nextNode()) if (norm(n.nodeValue)) { el = n.parentElement; break; }
      if (!el) { resolve({ ok: false, reason: 'no-text' }); return; }
      const cs = getComputedStyle(el);
      const size = parseFloat(cs.fontSize);
      const family = cs.fontFamily;
      // 본문 기본 글꼴: 소제목이 아닌 긴 문단 하나
      const bodyP = paras.find(q => q !== p && norm(q.textContent).length > 25);
      let baseFamily = '';
      if (bodyP) {
        const w2 = document.createTreeWalker(bodyP, NodeFilter.SHOW_TEXT);
        for (let n = w2.nextNode(); n; n = w2.nextNode()) if (norm(n.nodeValue)) { baseFamily = getComputedStyle(n.parentElement).fontFamily; break; }
      }
      const sizeOk = !opts.size || Math.abs(size - Number(opts.size)) <= 2;
      const fontOk = !opts.font || (family && family !== baseFamily);
      resolve({ ok: sizeOk && fontOk, sizeOk, fontOk, size, family: String(family).slice(0, 60) });
    } catch (e) {
      resolve({ ok: false, reason: 'exception: ' + ((e && e.message) || String(e)) });
    }
  });
}
