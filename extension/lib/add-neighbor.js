// 서로이웃 신청 자동화 — page-context scripts.
// 두 가지 페이지에서 실행:
//   1) 상대 블로그 메인 (https://blog.naver.com/<blogId>) — "이웃추가" 버튼 클릭해 신청 폼 열기
//      → 실은 단순히 신청 폼 URL로 바로 이동시키는 게 안정적이므로 그 URL을 직접 열도록 함.
//   2) BuddyAddForm 페이지 — 서로이웃 라디오 선택 + 메시지 입력 + 신청
//
// 네이버 이웃신청 폼 URL 후보 (둘 중 하나):
//   - https://blog.naver.com/BuddyAddForm.naver?blogId=<targetId>
//   - https://m.blog.naver.com/BuddyAdd.naver?blogId=<targetId>
//
// 폼 DOM 정확한 셀렉터를 100% 확신하기 어려워서, 페이지 안에서 후보 셀렉터를 순차 시도하고
// 결과/실패 사유를 풍부하게 로그/리턴. 사용자가 첫 실행 후 콘솔 보고 미세조정 가능.

// 이웃추가 폼 URL — BuddyAddForm.naver 는 chrome.tabs.create 로 직접 열어도 정상 렌더된다
// (BuddyAdd.naver 는 opener 검증으로 빈 페이지 — 2026-09 확인). 수동 1클릭 흐름과 같은 URL.
export function ADD_NEIGHBOR_FORM_URL(blogId) {
  return `https://blog.naver.com/BuddyAddForm.naver?blogId=${encodeURIComponent(blogId)}`;
}
// 모바일 웹 폼 — 팝업 없이 일반 페이지. PC 폼이 직접 진입 차단("페이지 주소를 확인해주세요", 2026-10)일 때 1순위.
export function ADD_NEIGHBOR_MOBILE_FORM_URL(blogId) {
  return `https://m.blog.naver.com/BuddyAdd.naver?blogId=${encodeURIComponent(blogId)}`;
}

export function BLOG_HOME_URL(blogId) {
  return `https://blog.naver.com/${encodeURIComponent(blogId)}`;
}

// ──────────────────────────────────────────────────────────────
// 상대 블로그 페이지의 mainFrame 에 주입: "이웃추가" 버튼만 클릭.
// 팝업 추적은 chrome.tabs.onCreated 로 부모(addneighbor.js)에서 처리.
// 반환: { ok, clicked } 또는 { ok:false, reason }
// ──────────────────────────────────────────────────────────────
export function clickAddBuddyButtonPageScript() {
  return new Promise(async (resolve) => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    // 이 컨텍스트에 버튼이 있는지 폴링 — allFrames 로 주입되므로
    // 버튼 없는 프레임은 빠르게 fail 반환.
    let btn = null;
    for (let i = 0; i < 40; i++) {
      btn = document.querySelector('a._addBuddyPop, a.btn_add_nb._addBuddyPop, a.btn_add_nb');
      if (btn) break;
      await sleep(120);
    }
    if (!btn) {
      resolve({ ok: false, reason: 'addBuddy-button-not-found' });
      return;
    }

    // 본인 블로그면 버튼이 없거나 다른 안내 — 미리 감지
    const bodyText = (document.body?.innerText || '').slice(0, 2000);
    if (/본인의?\s*블로그/.test(bodyText)) {
      resolve({ ok: false, reason: 'self-blog' });
      return;
    }

    // 버튼을 살짝 스크롤해서 가시 영역으로 (혹시 안 보이면 click 무시될 수 있음)
    try { btn.scrollIntoView({ block: 'center' }); } catch (_) {}
    await sleep(50);

    let clickErr = null;
    try {
      // jQuery/native 양쪽 핸들러를 모두 트리거
      btn.click();
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    } catch (e) { clickErr = e.message; }

    if (clickErr) {
      resolve({ ok: false, reason: `click-failed: ${clickErr}` });
      return;
    }
    resolve({ ok: true, clicked: true });
  });
}

// ──────────────────────────────────────────────────────────────
// 폼 페이지에 주입되어 실행: 서로이웃 선택 + 메시지 입력 + 신청
// 반환: { ok, status, reason?, debug? }
//   status: 'sent' | 'already-neighbor' | 'self' | 'no-form' | 'submit-failed' | 'blocked'
// ──────────────────────────────────────────────────────────────
export function addNeighborFormPageScript(message) {
  return new Promise(async (resolve) => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const log = { url: location.href.slice(0, 200), title: document.title?.slice(0, 80) };

    // 0) 이미 이웃이거나 본인 블로그 등 신청 불가 상태 감지
    //    페이지가 Angular/JS로 늦게 렌더되니 본문 단서가 채워질 때까지 짧게 폴링.
    //    실제 케이스: <p class="text_buddy_add">XX님과 현재 서로이웃입니다.</p> 등
    let bodyText = '';
    for (let i = 0; i < 30; i++) {
      bodyText = document.body?.innerText || '';
      if (bodyText.length > 30) break;
      await sleep(100);
    }

    // "현재 서로이웃입니다" / "현재 이웃입니다" / "이미 이웃" 등 — 이미 이웃 관계
    if (/현재\s*(서로)?이웃입니다/.test(bodyText)
        || /이미\s*(서로)?이웃/.test(bodyText)
        || /(서로)?이웃\s*설정/.test(bodyText) && /현재/.test(bodyText)) {
      resolve({ ok: false, status: 'already-neighbor', reason: '이미 이웃 관계', ...log });
      return;
    }
    if (/본인의?\s*블로그|본인 블로그에는 신청할 수 없/.test(bodyText)) {
      resolve({ ok: false, status: 'self', reason: '본인 블로그', ...log });
      return;
    }
    // 상대 서로이웃이 5,000명 꽉 참 — 이 사람만 건너뛴다(배치 정지 사유 아님). "초과/제한" 문구가
    // 섞여 있어 아래 blocked 검사보다 먼저 봐야 한다.
    if (/(5,?000|오천)\s*명|이웃\s*수.{0,12}(초과|최대|가득|넘)|최대\s*(인원|이웃\s*수)/.test(bodyText)) {
      resolve({ ok: false, status: 'refused', reason: '상대 서로이웃 5,000명 꽉 참', ...log });
      return;
    }
    if (/일시적|제한|잠시 후/.test(bodyText) && /신청/.test(bodyText)) {
      resolve({ ok: false, status: 'blocked', reason: '네이버 일시 차단/제한 안내', ...log });
      return;
    }

    // ── 정확한 3단계 시퀀스 (네이버 BuddyAddForm) ──
    // STEP A: "이웃추가" 헤더 — 서로이웃 라디오(#each_buddy_add) 체크 → "다음"(._buddyAddNext) 클릭
    // STEP B: "서로이웃 신청" 헤더 — #message textarea 메시지 입력 → "다음"(._addBothBuddy) 클릭
    // STEP C: 결과 페이지 — "님에게 서로이웃을 신청하였습니다." 문구로 성공 확인
    // 닫기는 우리가 chrome.tabs.remove 로 처리하므로 ._buddyAddClose / .button_close 클릭 안 함.

    // STEP A: 서로이웃 라디오 출현 대기 — 페이지 콘솔에 진행 상황 dump
    let radio = null;
    for (let i = 0; i < 40; i++) {
      radio = document.querySelector('#each_buddy_add, input[id*="each_buddy"], input[id="each_buddy_add"]');
      if (radio) break;
      await sleep(120);
    }
    if (!radio) {
      const desc = (el) => `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''}${el.name ? '[name=' + el.name + ']' : ''}${el.type ? '[type=' + el.type + ']' : ''} "${(el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 30)}"`;
      const debug = {
        href: location.href.slice(0, 150),
        title: document.title?.slice(0, 100),
        frames: document.querySelectorAll('iframe').length,
        inputs: Array.from(document.querySelectorAll('input, textarea, select')).map(desc).slice(0, 30),
        buttons: Array.from(document.querySelectorAll('button, a[href], a[class], [role="button"], label')).map(desc).filter(t => !/^a "?"$/.test(t)).slice(0, 60),
        bodyPreview: bodyText.slice(0, 500),
      };
      console.log('[add-neighbor form-script] no radio in this frame:', JSON.stringify(debug));
      resolve({ ok: false, status: 'no-form', reason: 'each_buddy_add 라디오 미발견', debug, ...log });
      return;
    }
    console.log('[add-neighbor form-script] found radio, proceeding STEP A');
    try {
      radio.checked = true;
      radio.dispatchEvent(new Event('change', { bubbles: true }));
      radio.click();
    } catch (_) {}
    await sleep(250);

    // STEP A 다음 버튼
    const nextA = document.querySelector('a._buddyAddNext, ._buddyAddNext');
    if (!nextA) {
      resolve({ ok: false, status: 'no-form', reason: '_buddyAddNext (1차 다음 버튼) 미발견', ...log });
      return;
    }
    try { nextA.click(); } catch (e) {
      resolve({ ok: false, status: 'submit-failed', reason: `STEP A click 실패: ${e.message}`, ...log });
      return;
    }

    // STEP B: 메시지 textarea 출현 대기 (페이지 전환)
    let msgBox = null;
    for (let i = 0; i < 60; i++) {
      await sleep(120);
      msgBox = document.querySelector('#message, textarea._bothBuddyAddMessage, textarea[name="message"]');
      if (msgBox && msgBox.offsetParent !== null) break;
      // 전환 중 차단 안내 뜨면 즉시 종료
      const t = document.body?.innerText || '';
      if (/(5,?000|오천)\s*명|이웃\s*수.{0,12}(초과|최대|가득|넘)|최대\s*(인원|이웃\s*수)/.test(t)) {
        resolve({ ok: false, status: 'refused', reason: '상대 서로이웃 5,000명 꽉 참', ...log });
        return;
      }
      if (/(하루\s*최대|일일\s*한도|초과|일시적).*신청|신청.*(한도|초과|차단|제한)/.test(t)) {
        resolve({ ok: false, status: 'blocked', reason: '네이버 일일 한도/제한 (STEP A 후)', ...log });
        return;
      }
    }
    if (!msgBox) {
      resolve({ ok: false, status: 'no-form', reason: 'message textarea 미발견 (STEP A → B 전환 실패)', ...log });
      return;
    }

    // 메시지 입력 — native setter 로 React/Angular 양쪽 호환
    try {
      msgBox.focus();
      const proto = Object.getPrototypeOf(msgBox);
      const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (nativeSetter) nativeSetter.call(msgBox, message || '');
      else msgBox.value = message || '';
      msgBox.dispatchEvent(new Event('input', { bubbles: true }));
      msgBox.dispatchEvent(new Event('change', { bubbles: true }));
      msgBox.dispatchEvent(new Event('blur', { bubbles: true }));
    } catch (_) {}
    await sleep(300);

    // STEP B 다음 버튼 (= 실제 신청 제출)
    const nextB = document.querySelector('a._addBothBuddy, ._addBothBuddy');
    if (!nextB) {
      resolve({ ok: false, status: 'no-form', reason: '_addBothBuddy (최종 신청 버튼) 미발견', ...log });
      return;
    }

    // 일부 폼은 confirm/alert 띄울 가능성 — hijack
    const origConfirm = window.confirm;
    const origAlert = window.alert;
    window.confirm = () => true;
    window.alert = () => {};

    try { nextB.click(); } catch (e) {
      window.confirm = origConfirm; window.alert = origAlert;
      resolve({ ok: false, status: 'submit-failed', reason: `STEP B click 실패: ${e.message}`, ...log });
      return;
    }

    // STEP C: 결과 확인 — "신청하였습니다" 텍스트
    let outcome = null;
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const t = document.body?.innerText || '';
      if (/신청하였습니다|서로이웃을\s*신청/.test(t)) { outcome = 'sent'; break; }
      if (/현재\s*(서로)?이웃입니다|이미\s*(서로)?이웃/.test(t)) { outcome = 'already-neighbor'; break; }
      if (/(5,?000|오천)\s*명|이웃\s*수.{0,12}(초과|최대|가득|넘)|최대\s*(인원|이웃\s*수)/.test(t)) { outcome = 'full'; break; }
      if (/(하루\s*최대|일일\s*한도|초과|일시적).*신청|신청.*(한도|초과|차단|제한)/.test(t)) { outcome = 'blocked'; break; }
    }
    window.confirm = origConfirm; window.alert = origAlert;

    if (outcome === 'sent') {
      resolve({ ok: true, status: 'sent', ...log });
    } else if (outcome === 'already-neighbor') {
      resolve({ ok: false, status: 'already-neighbor', reason: '이미 이웃 (STEP C에서 감지)', ...log });
    } else if (outcome === 'full') {
      resolve({ ok: false, status: 'refused', reason: '상대 서로이웃 5,000명 꽉 참', ...log });
    } else if (outcome === 'blocked') {
      resolve({ ok: false, status: 'blocked', reason: '네이버 일일 한도/제한', ...log });
    } else {
      resolve({
        ok: false,
        status: 'submit-failed',
        reason: '신청하였습니다 문구 미감지 — 수동 확인 필요',
        ...log,
      });
    }
  });
}


// ──────────────────────────────────────────────────────────────
// 받은 서로이웃 신청 관리 페이지(admin.blog.naver.com) — 목록 스크랩.
// 네이버 관리 페이지 DOM은 버전마다 달라 셀렉터를 못 박지 않고, "수락" 버튼을 기준으로
// 행(li/tr)을 거슬러 올라가 blogId·닉네임·메시지를 뽑는다. allFrames 주입 전제.
// 반환: { ok, items:[{ blogId, userName, message, idx }], debug? }
// ──────────────────────────────────────────────────────────────
export function scrapeReceivedRequestsPageScript() {
  return new Promise(async (resolve) => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const txt = (el) => (el?.innerText || el?.value || el?.textContent || '').replace(/\s+/g, ' ').trim();
    const isAccept = (el) => /^수락$/.test(txt(el));

    let btns = [];
    for (let i = 0; i < 30; i++) {
      btns = Array.from(document.querySelectorAll('button, a, input[type="button"], input[type="submit"]')).filter(isAccept);
      if (btns.length) break;
      await sleep(150);
    }
    if (!btns.length) {
      const body = txt(document.body).slice(0, 300);
      resolve({ ok: false, reason: 'no-accept-button', debug: { href: location.href.slice(0, 150), body } });
      return;
    }

    const items = [];
    btns.forEach((btn, idx) => {
      const row = btn.closest('li, tr, .item, [class*="item"], [class*="list"] > div') || btn.parentElement;
      let blogId = '';
      let userName = '';
      for (const a of row?.querySelectorAll('a[href]') || []) {
        const m = (a.getAttribute('href') || '').match(/blog\.naver\.com\/(?:PostList\.naver\?blogId=|BlogHome\.naver\?blogId=)?([A-Za-z0-9_\-]{3,})/);
        if (m && !/^(BuddyAddForm|BuddyAdd|PostList|BlogHome)$/.test(m[1])) { blogId = m[1]; userName = userName || txt(a); break; }
      }
      // 닉네임 후보: 행 안의 strong/em/.name 류
      const nameEl = row?.querySelector('strong, em, [class*="name"], [class*="nick"]');
      if (nameEl) userName = txt(nameEl) || userName;
      // 메시지: 행 텍스트에서 닉네임·버튼 문구 제거
      let message = txt(row).replace(userName, '').replace(/수락|거절|신고/g, '').trim().slice(0, 200);
      btn.setAttribute('data-hare-accept-idx', String(idx));
      items.push({ blogId, userName, message, idx });
    });
    resolve({ ok: true, items, href: location.href.slice(0, 150) });
  });
}

// 특정 행(스크랩 시 붙인 data-hare-accept-idx) 의 "수락" 클릭 → 결과 대기.
// 반환: { ok, status:'accepted'|'no-button'|'failed', reason? }
export function acceptReceivedRequestPageScript(idx) {
  return new Promise(async (resolve) => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const btn = document.querySelector(`[data-hare-accept-idx="${idx}"]`);
    if (!btn) { resolve({ ok: false, status: 'no-button' }); return; }
    const origConfirm = window.confirm, origAlert = window.alert;
    let alertMsg = '';
    window.confirm = () => true;
    window.alert = (m) => { alertMsg = String(m || ''); };
    try { btn.scrollIntoView({ block: 'center' }); } catch (_) {}
    try { btn.click(); } catch (e) {
      window.confirm = origConfirm; window.alert = origAlert;
      resolve({ ok: false, status: 'failed', reason: e.message }); return;
    }
    // 수락 후: 버튼이 사라지거나(행 제거) 문구가 바뀌거나(서로이웃) alert 안내
    let outcome = null;
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      if (alertMsg && /제한|한도|초과|실패|잠시 후/.test(alertMsg)) { outcome = 'blocked'; break; }
      if (!document.contains(btn) || btn.offsetParent === null) { outcome = 'accepted'; break; }
      const t = (btn.closest('li, tr') || btn.parentElement)?.innerText || '';
      if (/서로이웃입니다|수락(됨|했|하였)/.test(t)) { outcome = 'accepted'; break; }
    }
    window.confirm = origConfirm; window.alert = origAlert;
    if (outcome === 'accepted') resolve({ ok: true, status: 'accepted', alertMsg });
    else if (outcome === 'blocked') resolve({ ok: false, status: 'blocked', reason: alertMsg });
    else resolve({ ok: false, status: 'failed', reason: alertMsg || '수락 결과 미확인 — 수동 확인 필요' });
  });
}


// ──────────────────────────────────────────────────────────────
// 범용 폼 스크립트 — id/class 를 못 박지 않고 글자 기준으로 찾는다 (PC·모바일 폼 공용).
//   서로이웃: "서로이웃" 글자를 가진 label/radio
//   메시지: 보이는 textarea
//   진행/제출: 보이는 버튼 중 글자가 다음/확인/신청/보내기
// 반환: { ok, status, reason?, debug? }
//   status: 'sent' | 'already-neighbor' | 'self' | 'no-page' | 'no-form' | 'submit-failed' | 'blocked'
// ──────────────────────────────────────────────────────────────
//   opts.submitDelayMs: 메시지 입력 후 신청 클릭까지 대기(ms). -1 이면 자동 클릭 안 함 — 사용자가 직접 누름.
export function addNeighborFormGenericPageScript(message, opts = {}) {
  return new Promise(async (resolve) => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const visible = (el) => !!el && el.offsetParent !== null && el.getClientRects().length > 0;
    const txt = (el) => (el?.innerText || el?.value || el?.textContent || '').replace(/\s+/g, ' ').trim();
    const body = () => (document.body?.innerText || '');
    const log = { url: location.href.slice(0, 200), title: document.title?.slice(0, 80) };
    const desc = (el) => `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).join('.') : ''}${el.type ? '[type=' + el.type + ']' : ''} "${txt(el).slice(0, 30)}"${visible(el) ? '' : ' (hidden)'}`;
    const dump = () => ({
      href: location.href.slice(0, 150), title: document.title?.slice(0, 100),
      readyState: document.readyState, elements: document.querySelectorAll('*').length,
      iframes: Array.from(document.querySelectorAll('iframe')).map(f => (f.src || '').slice(0, 100)).slice(0, 5),
      inputs: Array.from(document.querySelectorAll('input, textarea, select')).map(desc).slice(0, 30),
      buttons: Array.from(document.querySelectorAll('button, a, [role="button"], label')).map(desc).filter(t => !/ ""/.test(t)).slice(0, 60),
      bodyPreview: body().slice(0, 500),
    });
    const findBtn = (re) => Array.from(document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]'))
      .filter(visible).find(el => re.test(txt(el)));

    // 본문·폼이 그려질 때까지 (모바일은 SPA라 느림) — 최대 12초
    const hasForm = () => document.querySelector('input[type="radio"], textarea');
    for (let i = 0; i < 80 && body().length < 30 && !hasForm(); i++) await sleep(150);
    let t = body();
    // 제출 후 완료 페이지로 넘어가면 스크립트가 끊겨 재주입된다 — 그때는 이 화면부터 보게 됨.
    if (/서로이웃을\s*신청하였습니다|신청하였습니다/.test(t) || /이웃추가\s*완료/.test(document.title || '')) {
      resolve({ ok: true, status: 'sent', reason: '완료 페이지 확인', ...log }); return;
    }
    if (/페이지 주소를 확인|사라졌거나|존재하지 않는 페이지/.test(t)) { resolve({ ok: false, status: 'no-page', reason: '직접 진입 차단 페이지', ...log }); return; }
    if (/현재\s*(서로)?이웃입니다|이미\s*(서로)?이웃/.test(t)) { resolve({ ok: false, status: 'already-neighbor', reason: '이미 이웃', ...log }); return; }
    if (/본인의?\s*블로그|본인 블로그에는/.test(t)) { resolve({ ok: false, status: 'self', reason: '본인 블로그', ...log }); return; }
    if (/(5,?000|오천)\s*명|이웃\s*수.{0,12}(초과|최대|가득|넘)|최대\s*(인원|이웃\s*수)/.test(t)) {
      resolve({ ok: false, status: 'refused', reason: '상대 서로이웃 5,000명 꽉 참', ...log }); return;
    }
    if (/서로\s*이웃\s*(신청을?\s*)?받지\s*않|서로\s*이웃\s*신청.*(할\s*수\s*없|불가)/.test(t)) {
      resolve({ ok: false, status: 'refused', reason: '서로이웃 신청을 받지 않는 블로그', ...log }); return;
    }
    if (/(하루|일일).*(한도|초과)|신청.*(제한|차단)/.test(t)) { resolve({ ok: false, status: 'blocked', reason: '네이버 제한 안내', ...log }); return; }

    const findTa = () => Array.from(document.querySelectorAll('textarea')).find(visible) || null;
    let ta = findTa();

    // 1) 서로이웃 선택 + "다음" — 메시지칸이 이미 보이면(2단계 재주입) 건너뜀
    if (!ta) {
      let pick = null;
      for (let i = 0; i < 40 && !pick; i++) {
        // 라디오 우선: id/value/name 에 each/both/mutual, 또는 바로 뒤 라벨 글자에 "서로이웃"
        const radios = Array.from(document.querySelectorAll('input[type="radio"]'));
        pick = radios.find(x => /each|both|mutual/i.test(x.id + x.value + x.name))
            || radios.find(x => /서로\s*이웃/.test(txt(x.labels?.[0]) + txt(x.nextElementSibling) + txt(x.parentElement)));
        // 라벨 글자 (링크는 제외 — FAQ "이웃과 서로이웃은 무엇인가요?" 오클릭 방지)
        if (!pick) {
          pick = Array.from(document.querySelectorAll('label, li, span, button'))
            .filter(el => !el.closest('a[href]') && visible(el))
            .find(el => /^서로\s*이웃(으로\s*신청합니다\.?)?$/.test(txt(el)));
        }
        if (!pick) await sleep(150);
      }
      if (!pick) {
        // 라디오는 있는데 서로이웃 선택지가 없음 = "이웃"만 받는 블로그
        const radios = Array.from(document.querySelectorAll('input[type="radio"]'));
        if (radios.length && /이웃/.test(body())) {
          resolve({ ok: false, status: 'refused', reason: '서로이웃 선택지 없음(이웃만 받음)', ...log }); return;
        }
        resolve({ ok: false, status: 'no-form', reason: '서로이웃 선택 요소 미발견', debug: dump(), ...log }); return;
      }
      // 서로이웃 라디오가 비활성 = 서로이웃 안 받음
      {
        const rr = pick.tagName === 'INPUT' ? pick : (pick.control || pick.querySelector?.('input[type="radio"]') || document.getElementById(pick.getAttribute?.('for') || ''));
        if (rr?.disabled || pick.getAttribute?.('aria-disabled') === 'true' || /disabled|dimmed/.test(String(pick.className || '') + ' ' + String(rr?.className || ''))) {
          resolve({ ok: false, status: 'refused', reason: '서로이웃 선택 비활성(서로이웃 안 받음)', ...log }); return;
        }
      }
      try {
        const radio = pick.tagName === 'INPUT' ? pick : (pick.control || pick.querySelector?.('input[type="radio"]') || document.getElementById(pick.getAttribute?.('for') || ''));
        if (radio && !radio.checked) { radio.click(); radio.checked = true; radio.dispatchEvent(new Event('change', { bubbles: true })); }
        else if (!radio) pick.click();
      } catch (_) {}
      await sleep(300);

      const next = findBtn(/^(다음|확인|신청)$/);
      if (!next) { resolve({ ok: false, status: 'no-form', reason: '"다음" 버튼 미발견', debug: dump(), ...log }); return; }
      try { next.click(); } catch (_) {}
      // 같은 문서 안에서 전환되면 여기서 이어가고, 새 문서로 넘어가면 확장이 다시 주입한다.
      for (let i = 0; i < 14 && !ta; i++) { await sleep(150); ta = findTa(); }
      if (!ta) { resolve({ ok: false, status: 'next-clicked', reason: '2단계 로드 대기', ...log }); return; }
    }
    if (!ta) { resolve({ ok: false, status: 'no-form', reason: '메시지 입력칸 미발견', debug: dump(), ...log }); return; }
    try {
      ta.focus();
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ta), 'value')?.set;
      if (setter) setter.call(ta, message || ''); else ta.value = message || '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (_) {}
    await sleep(300);

    // 3) 제출 — textarea 이후에 나오는 버튼 우선
    const submit = findBtn(/^(신청|확인|다음|보내기|이웃\s*신청|서로이웃\s*신청)$/);
    if (!submit) { resolve({ ok: false, status: 'no-form', reason: '제출 버튼 미발견', debug: dump(), ...log }); return; }

    // 신청 전 확인 대기 — 화면 상단 배너로 남은 시간 표시. 그동안 메시지를 직접 고쳐도 된다.
    const delay = Number(opts.submitDelayMs ?? 0);
    if (delay !== 0) {
      const bar = document.createElement('div');
      bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;padding:8px 12px;background:#16a34a;color:#fff;font:600 13px/1.4 sans-serif;text-align:center;';
      document.body.appendChild(bar);
      ta.style.outline = '3px solid #16a34a';
      if (delay < 0) {
        // 직접 누르기: 자동 클릭 없이 대기. 사용자가 신청하면 완료 페이지로 넘어가며 이 스크립트는 끊기고
        // 확장이 재주입해 완료 화면을 확인한다. 같은 문서에서 끝나는 경우도 여기서 감지.
        bar.textContent = '메시지 확인 후 직접 [신청]을 눌러주세요 · 3분 안에 안 누르면 건너뜀';
        for (let i = 0; i < 1200; i++) {
          await sleep(150);
          t = body();
          if (/신청하였습니다/.test(t)) { resolve({ ok: true, status: 'sent', reason: '직접 신청', ...log }); return; }
          if (!document.contains(ta)) break;
        }
        bar.remove();
        resolve({ ok: false, status: 'submit-failed', reason: '직접 신청 대기 시간 초과(3분)', ...log });
        return;
      }
      const until = Date.now() + delay;
      while (Date.now() < until) {
        bar.textContent = `메시지 확인 — ${Math.ceil((until - Date.now()) / 1000)}초 후 자동 신청`;
        await sleep(200);
      }
      bar.remove();
      ta.style.outline = '';
    }
    const origConfirm = window.confirm, origAlert = window.alert;
    let alertMsg = '';
    window.confirm = () => true;
    window.alert = (m) => { alertMsg = String(m || ''); };
    try { submit.click(); } catch (e) {
      window.confirm = origConfirm; window.alert = origAlert;
      resolve({ ok: false, status: 'submit-failed', reason: `click 실패: ${e.message}`, ...log }); return;
    }
    let outcome = null;
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      t = body() + ' ' + alertMsg;
      if (/신청(하였|했|을 보냈|이 완료)/.test(t)) { outcome = 'sent'; break; }
      if (/현재\s*(서로)?이웃입니다|이미\s*(서로)?이웃/.test(t)) { outcome = 'already-neighbor'; break; }
      if (/(5,?000|오천)\s*명|이웃\s*수.{0,12}(초과|최대|가득|넘)|최대\s*(인원|이웃\s*수)/.test(t)) { outcome = 'full'; break; }
      if (/(하루|일일).*(한도|초과)|제한된|차단|잠시 후/.test(t)) { outcome = 'blocked'; break; }
      if (!document.contains(ta) || !visible(ta)) { outcome = outcome || 'sent'; break; }   // 폼이 닫힘 = 제출됨
    }
    window.confirm = origConfirm; window.alert = origAlert;
    if (outcome === 'sent') resolve({ ok: true, status: 'sent', alertMsg, ...log });
    else if (outcome === 'already-neighbor') resolve({ ok: false, status: 'already-neighbor', reason: '이미 이웃', ...log });
    else if (outcome === 'full') resolve({ ok: false, status: 'refused', reason: '상대 서로이웃 5,000명 꽉 참', ...log });
    else if (outcome === 'blocked') resolve({ ok: false, status: 'blocked', reason: alertMsg || '네이버 제한', ...log });
    else resolve({ ok: false, status: 'submit-failed', reason: alertMsg || '신청 완료 문구 미감지 — 수동 확인', debug: dump(), ...log });
  });
}


// ──────────────────────────────────────────────────────────────
// 블로그 홈 top 프레임에 주입: "이웃추가" 버튼을 (같은 출처 iframe 포함) 찾아 화면 안으로 스크롤하고
// top 뷰포트 기준 좌표를 돌려준다. 실제 클릭은 확장이 chrome.debugger 마우스 이벤트로 한다 —
// 스크립트 click()은 user activation이 없어 팝업이 차단/즉시 닫힘 (BuddyAddForm 은 opener 필수).
// 반환: { ok, x, y, label, inFrame } | { ok:false, reason, debug }
// ──────────────────────────────────────────────────────────────
export function locateAddBuddyButtonPageScript() {
  return new Promise(async (resolve) => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const txt = (el) => (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
    const SEL = 'a._addBuddyPop, a.btn_add_nb, button._addBuddyPop, [class*="add_buddy"], [class*="addBuddy"], [class*="btn_buddy"]';

    // doc 안에서 찾고, 없으면 같은 출처 iframe 으로 내려간다. off = 그 문서의 top 기준 오프셋.
    function search(doc, offX, offY, depth) {
      let el = doc.querySelector(SEL);
      if (!el) {
        el = Array.from(doc.querySelectorAll('a, button')).find(x => /^\+?\s*이웃\s*추가$/.test(txt(x)));
      }
      if (el) return { el, doc, offX, offY, inFrame: depth > 0 };
      if (depth > 3) return null;
      for (const f of doc.querySelectorAll('iframe')) {
        let cd = null;
        try { cd = f.contentDocument; } catch (_) {}
        if (!cd) continue;
        const r = f.getBoundingClientRect();
        const hit = search(cd, offX + r.left + f.clientLeft, offY + r.top + f.clientTop, depth + 1);
        if (hit) return hit;
      }
      return null;
    }

    let hit = null;
    for (let i = 0; i < 60 && !hit; i++) {
      hit = search(document, 0, 0, 0);
      if (!hit) await sleep(150);
    }
    if (!hit) {
      const frames = Array.from(document.querySelectorAll('iframe')).map(f => (f.id || '') + ' ' + (f.src || '').slice(0, 80));
      resolve({ ok: false, reason: '이웃추가 버튼 미발견', debug: { href: location.href.slice(0, 150), frames, body: txt(document.body).slice(0, 300) } });
      return;
    }
    const label = txt(hit.el);
    try { hit.el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (_) {}
    await sleep(400);
    // 스크롤 후 iframe 위치가 바뀌었을 수 있으니 다시 계산
    hit = search(document, 0, 0, 0) || hit;
    const r = hit.el.getBoundingClientRect();
    if (!r.width || !r.height) {
      resolve({ ok: false, reason: '이웃추가 버튼이 화면에 안 보임', label, debug: { href: location.href.slice(0, 150) } });
      return;
    }
    resolve({
      ok: true,
      x: Math.round(hit.offX + r.left + r.width / 2),
      y: Math.round(hit.offY + r.top + r.height / 2),
      label, inFrame: hit.inFrame,
      cls: typeof hit.el.className === 'string' ? hit.el.className.slice(0, 80) : '',
    });
  });
}
