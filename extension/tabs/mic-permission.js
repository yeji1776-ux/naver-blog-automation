// 사이드패널 iframe은 권한 프롬프트를 못 띄우므로 확장 탭에서 한 번 허용받는다.
// 확장 origin 단위로 기억돼서, 이후 초안 탭(사이드패널)의 getUserMedia가 그냥 통과한다.
const statusEl = document.getElementById('status');

async function ask() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach(t => t.stop());
    statusEl.textContent = '허용됐어요. 이 탭은 닫고 사이드패널에서 "말로 적기"를 다시 누르세요.';
    statusEl.className = 'status ok';
  } catch (e) {
    statusEl.textContent = '허용되지 않았어요 (' + (e?.name || e) + '). 주소창 왼쪽 자물쇠 → 마이크 → 허용으로 바꾼 뒤 다시 눌러주세요.';
    statusEl.className = 'status err';
  }
}

document.getElementById('ask').addEventListener('click', ask);
ask();
