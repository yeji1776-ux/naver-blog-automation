# Phase 0b — 원격 제출 브리지 스파이크

**측정 목표:** 서버 → WS → offscreen 문서 → 서비스워커(SW) → `executeScript` 경로로
단일 댓글 제출이 end-to-end로 완주하는가? 페이지 내 타이핑(수십초~분) 동안 MV3 SW가
살아남는가(keepalive 유효성)?

이 브랜치(`feat/remote-bridge-spike`)는 기존 확장에 **opt-in 브리지**만 추가한다.
`spike_bridge_enabled`가 false면(기본) 확장은 평소와 **완전히 동일**하게 동작한다.

## 구성 요소

- `bridge/offscreen.html` / `offscreen.js` — WS 상주(자동 종료 타이머 없음). job을 SW로 위임.
- `bridge/bridge-sw.js` — SW측. offscreen 생성 보장 + 실제 제출(기존 `lib/auto-type.js` 재사용) + keepalive.
- `bridge/bridge-config.js` — 켜기/끄기 플래그, WS 주소, keepalive 주기.
- `background.js` — 위 훅 배선(브리지 ON일 때만 실제 동작).
- 서버 하네스: `../naver-blog-server/spike-submit-server.js`.

## 실행 순서

1) **서버 하네스 시작** (naver-blog-server):
```bash
cd ../naver-blog-server
npm install                 # 최초 1회 (ws)
node spike-submit-server.js "https://blog.naver.com/본인블로그ID/로그번호" "테스트 댓글입니다 :)"
```
⚠️ **반드시 본인 블로그 글**을 대상으로. (자기 글에 자기 댓글 = 안전)

2) **확장 로드** (iMac Chrome, 네이버 로그인 상태):
   - `chrome://extensions` → 개발자 모드 → "압축해제된 확장 프로그램 로드" → 이 저장소 폴더
     (`feat/remote-bridge-spike` 브랜치 체크아웃 상태)
   - 확장의 "서비스 워커" 링크 클릭 → DevTools 콘솔 열기

3) **브리지 켜기** (SW 콘솔에서):
```js
chrome.storage.local.set({ spike_bridge_enabled: true })
```
   그다음 `chrome://extensions`에서 확장 **새로고침(리로드)**.

4) **관찰:** 확장이 서버에 붙으면 서버가 자동으로 `submit.job`을 보낸다.
   - iMac Chrome에 대상 글 탭이 열리고 댓글이 사람처럼 타이핑된 뒤 등록됨.
   - 서버 콘솔에 `ack → result`와 소요시간, 그리고 판정이 출력됨.

## 판정 해석 (서버 콘솔)

- ✅ `end-to-end 제출 성공` → 브리지 아키텍처 유효. Phase 1로 진행.
- ❌ `제출 도중 SW 종료` (reason=sw-port-closed/sw-timeout) → keepalive 부족.
  → native messaging host 폴백 검토.
- 🟡 `네이버 제한 감지` → 정상 경로(제한 신호가 서버까지 전달됨). 다른 글로 재시도.
- 🟡 `제출 미완(reason=...)` → 경로는 동작, 대상/폼 문제 가능. SW 콘솔 로그 확인.

## 되돌리기 / 끄기

```js
chrome.storage.local.set({ spike_bridge_enabled: false })
```
후 확장 리로드. 또는 main 브랜치로 돌아가면 브리지 코드 자체가 없다.
