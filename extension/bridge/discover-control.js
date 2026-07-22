// 발견(discovery) 협력적 취소 플래그.
// 웹앱 '⏹ 멈추기' → 서버가 WS discover.stop → background가 requestDiscoverStop()로 세운다.
// 발견 루프(reply=내 글 단위, visitback=댓글자 단위)가 각 반복 시작에서 확인해 빠져나온다.
// 즉시 중단은 아니며, 진행 중이던 항목 하나는 끝난 뒤 다음 반복에서 멈춘다(부분 결과는 저장됨).
let stopRequested = false;

export function requestDiscoverStop() { stopRequested = true; }
export function clearDiscoverStop() { stopRequested = false; }
export function isDiscoverStopRequested() { return stopRequested; }
