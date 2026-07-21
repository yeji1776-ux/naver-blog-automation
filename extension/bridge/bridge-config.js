// 원격 브리지 스파이크 설정 (Phase 0b).
// 기본은 비활성(OFF) — 하레님 일상 사용에 영향 없음.
// 스파이크를 켜려면: 확장 서비스워커 콘솔에서
//   chrome.storage.local.set({ spike_bridge_enabled: true })
// 끄려면:
//   chrome.storage.local.set({ spike_bridge_enabled: false })
// 그리고 확장 리로드.

export const BRIDGE_ENABLED_KEY = 'spike_bridge_enabled';

// 브리지/동기화/자동발견 ON/OFF는 오직 기기별 storage 플래그(spike_bridge_enabled)로 결정.
// iMac(서버 상주)=ON, 와이프 노트북=OFF. 이 값은 각 크롬 chrome.storage.local에만 있고
// 레포엔 안 담기므로, push/pull해도 두 기기 설정이 서로를 안 건드린다.
// (예전 BRIDGE_FORCE_OFF 하드코딩 킬스위치는 두 기기가 정반대 값이라야 해서 제거 — 토글로 일원화.
//  노트북에서 발견/동기화를 끄려면 확장 옵션의 "서버 연동" 체크를 해제하면 된다.)

// 통합 서버 주소 — 확장과 서버가 같은 기기(iMac)에서 도므로 localhost 그대로.
// (WS 제출 브리지 + HTTP 동기화 모두 8788 통합 서버. 0b 단독 스파이크는 8787이었음)
export const BRIDGE_WS_URL = 'ws://127.0.0.1:8788/bridge';

// 동기화용 HTTP 서버. manifest host_permissions에도 등록 필요.
export const SYNC_HTTP_URL = 'http://127.0.0.1:8788';

// SW keepalive 주기(ms). MV3 SW는 ~30s 유휴 시 종료되므로 그보다 짧게.
export const KEEPALIVE_INTERVAL_MS = 20000;

// 자동 발견(댓글 스크랩) 주기(분). 탭을 여닫으므로 너무 잦지 않게.
export const DISCOVER_INTERVAL_MIN = 30;

export async function isBridgeEnabled() {
  try {
    const v = await chrome.storage.local.get(BRIDGE_ENABLED_KEY);
    return !!v[BRIDGE_ENABLED_KEY];
  } catch (_) {
    return false;
  }
}
