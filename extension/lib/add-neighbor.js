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

// 정확한 네이버 이웃추가 폼 URL — 수동으로 캡쳐 (BuddyAdd.naver, trackingCode 포함)
export function ADD_NEIGHBOR_FORM_URL(blogId) {
  return `https://blog.naver.com/BuddyAdd.naver?blogId=${encodeURIComponent(blogId)}&trackingCode=post_end`;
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
      const debug = {
        radioCount: document.querySelectorAll('input[type="radio"]').length,
        ids: Array.from(document.querySelectorAll('input[type="radio"]')).map(r => r.id).slice(0, 6),
        bodyPreview: bodyText.slice(0, 300),
        title: document.title?.slice(0, 100),
        href: location.href.slice(0, 150),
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
      if (/(하루\s*최대|일일\s*한도|초과|일시적).*신청|신청.*(한도|초과|차단|제한)/.test(t)) { outcome = 'blocked'; break; }
    }
    window.confirm = origConfirm; window.alert = origAlert;

    if (outcome === 'sent') {
      resolve({ ok: true, status: 'sent', ...log });
    } else if (outcome === 'already-neighbor') {
      resolve({ ok: false, status: 'already-neighbor', reason: '이미 이웃 (STEP C에서 감지)', ...log });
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
