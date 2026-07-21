// 원격 브리지 스파이크 설정 (Phase 0b).
// 기본은 비활성(OFF) — 하레님 일상 사용에 영향 없음.
// 스파이크를 켜려면: 확장 서비스워커 콘솔에서
//   chrome.storage.local.set({ spike_bridge_enabled: true })
// 끄려면:
//   chrome.storage.local.set({ spike_bridge_enabled: false })
// 그리고 확장 리로드.

export const BRIDGE_ENABLED_KEY = 'spike_bridge_enabled';

// 마스터 킬스위치 — true면 storage(spike_bridge_enabled) 값과 무관하게
// 브리지/동기화/쿠키릴레이/자동발견/offscreen 전부 OFF.
// 스파이크를 다시 쓰려면 이 값을 false로 바꾸고 확장 리로드.
// ⚠️ iMac(서버 상주) 배포에선 반드시 false — 와이프 노트북 스냅샷은 true(서버연동 끔).
// 와이프 레포에서 pull할 때마다 이 줄은 충돌/재검토 대상(우리는 항상 false 유지).
export const BRIDGE_FORCE_OFF = false;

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
  if (BRIDGE_FORCE_OFF) return false;
  try {
    const v = await chrome.storage.local.get(BRIDGE_ENABLED_KEY);
    return !!v[BRIDGE_ENABLED_KEY];
  } catch (_) {
    return false;
  }
}
