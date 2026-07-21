// 사이드패널 안전 다이얼로그.
// 크롬 사이드패널에서는 window.confirm/alert/prompt가 차단돼 — 다이얼로그가 뜨지 않고
// confirm은 즉시 false, prompt는 null을 반환한다. 그래서 자동등록·삭제 같은 동작이
// 에러도 없이 조용히 무산된다. 이를 대체하는 패널 내부 DOM 모달.
// 각 탭은 자체 iframe 문서에서 동작하므로 position:fixed가 그 탭의 뷰포트(=패널)를 덮는다.

let activeResolve = null;   // 동시에 하나만 — 이전 게 떠 있으면 정리

function removeOverlay() {
  const old = document.getElementById('hare-modal-overlay');
  if (old) old.remove();
  document.removeEventListener('keydown', onKey, true);
  activeResolve = null;
}

function onKey(e) {
  if (!activeResolve) return;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); activeResolve.cancel(); }
}

function build({ message, okText, cancelText, danger, withInput, defaultValue, password }) {
  removeOverlay();
  const ov = document.createElement('div');
  ov.id = 'hare-modal-overlay';
  ov.style.cssText =
    'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.4);' +
    'display:flex;align-items:center;justify-content:center;padding:18px;' +
    'font-family:-apple-system,"Apple SD Gothic Neo",sans-serif;';

  const box = document.createElement('div');
  box.style.cssText =
    'background:#fff;border-radius:12px;max-width:340px;width:100%;padding:18px 18px 14px;' +
    'box-shadow:0 12px 40px rgba(0,0,0,.25);';

  const msg = document.createElement('div');
  msg.textContent = message;
  msg.style.cssText = 'font-size:13px;line-height:1.55;color:#1d1d1f;white-space:pre-wrap;margin-bottom:14px;';
  box.appendChild(msg);

  let input = null;
  if (withInput) {
    if (password) {
      input = document.createElement('input');
      input.type = 'password';
      input.value = defaultValue || '';
      input.style.cssText =
        'width:100%;box-sizing:border-box;padding:8px;margin-bottom:14px;font-size:13px;' +
        'border:1px solid #d4d4d8;border-radius:6px;font-family:inherit;';
      // 한 줄 입력이므로 Enter로 바로 제출
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); activeResolve?.ok(); }
      });
    } else {
      input = document.createElement('textarea');
      input.value = defaultValue || '';
      input.rows = 3;
      input.style.cssText =
        'width:100%;box-sizing:border-box;padding:8px;margin-bottom:14px;font-size:13px;' +
        'border:1px solid #d4d4d8;border-radius:6px;resize:vertical;font-family:inherit;';
    }
    box.appendChild(input);
  }

  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;';

  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = cancelText || '취소';
  cancel.style.cssText =
    'padding:8px 14px;font-size:13px;border-radius:6px;cursor:pointer;border:1px solid #d4d4d8;background:#fff;color:#1d1d1f;';

  const ok = document.createElement('button');
  ok.type = 'button';
  ok.textContent = okText || '확인';
  ok.style.cssText =
    'padding:8px 14px;font-size:13px;border-radius:6px;cursor:pointer;border:1px solid transparent;color:#fff;' +
    (danger ? 'background:#dc2626;' : 'background:#18181b;');

  row.appendChild(cancel);
  row.appendChild(ok);
  box.appendChild(row);
  ov.appendChild(box);
  // 배경 클릭 = 취소
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) activeResolve?.cancel(); });
  document.body.appendChild(ov);
  document.addEventListener('keydown', onKey, true);
  setTimeout(() => (input || ok).focus(), 0);

  return { ov, ok, cancel, input };
}

// 확인/취소 — Promise<boolean>
export function confirmDialog(message, opts = {}) {
  return new Promise((resolve) => {
    const { ok, cancel } = build({ message, okText: opts.okText, cancelText: opts.cancelText, danger: opts.danger });
    activeResolve = {
      ok: () => { removeOverlay(); resolve(true); },
      cancel: () => { removeOverlay(); resolve(false); },
    };
    ok.onclick = activeResolve.ok;
    cancel.onclick = activeResolve.cancel;
  });
}

// 입력 — Promise<string|null> (취소 시 null)
export function promptDialog(message, defaultValue = '', opts = {}) {
  return new Promise((resolve) => {
    const { ok, cancel, input } = build({
      message, okText: opts.okText, cancelText: opts.cancelText, withInput: true, defaultValue,
      password: opts.password,
    });
    activeResolve = {
      ok: () => { const v = input.value; removeOverlay(); resolve(v); },
      cancel: () => { removeOverlay(); resolve(null); },
    };
    ok.onclick = activeResolve.ok;
    cancel.onclick = activeResolve.cancel;
  });
}
