# iMac 이사(배포) 가이드

맥북에서 검증 끝난 걸 **iMac(항상 켜진 서버)** 으로 옮긴다. 목표: 하레가 노트북 없이,
폰으로만 검수·승인.

## 이사 후 그림

```
[iMac — 항상 켜짐]
  Node 서버(8788)  ────localhost────  iMac Chrome + 확장(서버연동 ON)
   ├ cron 발견·초안·큐                  ├ 자동 발견(댓글 스크랩·RSS)
   ├ 웹앱/REST + WS(/bridge)            ├ 동기화(storage ↔ 서버)
   └ 텔레그램 알림                       └ 제출(auto-type)
        │
   [CF Access] ← 폰에서 http로 접속(검수·승인)
```

**핵심:** 확장과 서버가 **같은 iMac**에 있으므로 서로는 `127.0.0.1:8788` 그대로 통신한다.
Tailscale/CF Access는 **폰이 웹앱에 접속**할 때만 쓴다.

---

## ⚠️ 계정 꼬임 방지 (중요 — 역할 분리)

- **와이프(하레) = 계정 주인.** 세팅 전체에서 와이프가 필요한 건 **iMac에서 네이버 로그인 1회**가 유일.
- **남편 = 세팅 담당.** 나머지(코드·Gemini 키·서버·CF Access)는 전부 파일 복사 + 남편 계정으로 처리.

**3원칙:**
1. **GitHub 안 씀 → 폴더 복사.** 지금 와이프 노트북에서 두 폴더를 AirDrop/USB로 iMac에 직접 복사(아래 A). git 인증 불필요.
2. **iMac에 전용 Chrome 프로필 새로 만들기.** 남편 본인 브라우징/구글 계정과 섞지 말 것. 그 프로필은 **구글 로그인(크롬 동기화) 하지 않는다** — 계정 엉킴 방지.
3. **네이버 로그인은 의도적으로 1회.** 전용 프로필에서 하레 네이버 로그인 + "로그인 상태 유지". 2FA 있으면 그 순간만 와이프 폰 승인. 이후 확장이 라이브 쿠키 릴레이로 자동 유지.

---

## A. 코드 두 폴더를 iMac으로 복사 (지금 와이프 노트북에서)

GitHub 안 쓰고 **폴더째 복사**한다(계정 인증 회피). 확장은 그냥 폴더만 있으면 로드됨.

복사할 것 2개:
- `/Users/dimi/Cording/코딩(Blog)/naver-blog-server`  (서버)
- `/Users/dimi/Cording/코딩(Blog)/Naver-blog`  (확장 — 지금 `feat/remote-bridge-spike` 브랜치 상태로 복사됨)

방법(택1): **AirDrop**(가장 간단), USB, 또는 iMac 공유폴더.

**중요 — 복사 전/후 정리:**
- `naver-blog-server/node_modules` 는 **복사하지 말 것**(용량 크고, iMac에서 `npm install`로 새로 빌드해야 함 — better-sqlite3가 네이티브라 기기 아키텍처 맞춰 다시 설치 필요).
- `naver-blog-server/.env` 는 **복사하면 Gemini 키가 같이 감**(이미 이 노트북 .env에 키 들어있음). 편함. 안 가면 iMac에서 `.env`에 키만 넣으면 됨.
- `naver-blog-server/data/` 는 테스트 DB — 안 가져가도 됨(iMac에서 새로 생성). 깨끗하게 시작하려면 제외.
- 확장 폴더의 `.git`은 있어도 무방(로드엔 영향 없음).

## B. 서버 설치·실행 (iMac 터미널)

```bash
cd <복사한 naver-blog-server 경로>
npm install                      # 의존성(better-sqlite3 등)
cp .env.example .env             # 그리고 .env에 GEMINI_API_KEY 입력
npm start                        # 첫 실행(수동) — 로그 확인
```
"하레 서버 실행 중 … Gemini키: 설정됨" 이 뜨면 OK. 확인되면 Ctrl+C.

### 상주(재부팅·크래시에도 자동 실행) — launchd

`which node`로 node 경로 확인 후, 아래를 `~/Library/LaunchAgents/com.hare.server.plist`로 저장
(경로 2곳·node 경로를 실제 값으로 교체):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.hare.server</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>              <!-- which node 결과로 교체 -->
    <string>src/server.js</string>
  </array>
  <key>WorkingDirectory</key><string>/Users/공유/naver-blog-server</string> <!-- 실제 경로 -->
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/hare-server.log</string>
  <key>StandardErrorPath</key><string>/tmp/hare-server.err</string>
</dict></plist>
```
등록:
```bash
launchctl load ~/Library/LaunchAgents/com.hare.server.plist
tail -f /tmp/hare-server.log     # 로그 확인
```
(끄기: `launchctl unload ~/Library/LaunchAgents/com.hare.server.plist`)

### iMac 잠들지 않게
시스템 설정 → 디스플레이/배터리 → "디스플레이 꺼짐 시 자동 잠자기 방지" 또는 터미널에서
`caffeinate -s` 상시 실행. (서버·Chrome이 죽으면 안 되므로)

## C. iMac Chrome + 확장 (전용 프로필, 네이버 로그인 1회)

1. **전용 Chrome 프로필 새로 만들기** — 남편 본인 것과 분리.
   - Chrome 우상단 프로필 아이콘 → "추가" → 이름 예: "하레봇".
   - ⚠️ 이 프로필은 **구글 계정 로그인(동기화) 하지 말 것.** (계정 엉킴 방지)
2. **네이버 로그인 (와이프 필요 — 유일한 1회)** — "하레봇" 프로필에서 naver.com 접속 → 하레 계정 로그인.
   - **"로그인 상태 유지" 체크.**
   - 2단계 인증 뜨면 그 순간만 와이프 폰으로 승인.
   - (남편이 하레 ID/PW를 알면 로그인까진 혼자 가능, 2FA 순간만 와이프 폰.)
3. **확장 로드** — 복사해온 `Naver-blog` 폴더로: `chrome://extensions`(하레봇 프로필에서) → 개발자 모드 → 압축해제 로드 → `Naver-blog` 폴더.
4. **서버 연동 켜기** — 확장 세부정보 → 옵션 → **☑ 서버 연동 사용** → 저장.
   - 저장 순간: 동기화 시작 + NID 쿠키 릴레이 + 즉시 자동 발견 실행.
   - (서버 B단계가 먼저 떠 있어야 함 — offscreen이 8788에 붙음)

## D. 폰에서 접속 (CF Access)

기존 CF Access 설정으로 **iMac의 localhost:8788** 을 터널로 노출:
```bash
cloudflared tunnel --url http://localhost:8788    # 또는 기존 named tunnel에 8788 라우트 추가
```
- CF Access 정책으로 하레(+남편) 계정만 허용.
- 폰에서 그 CF 주소로 접속 → "하레 승인함" 웹앱. 초안 검수·승인.
- 텔레그램 알림 원하면 `.env`에 `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` 추가.

## E. 검증 (end-to-end)

1. iMac 서버 로그(`/tmp/hare-server.log`)에 `확장 연결됨`, `hello` 뜨는지
2. 옵션 저장 후 자동 발견이 돌아 iMac Chrome에 탭 잠깐 여닫힘 → 서버 큐에 초안 쌓임
3. 폰(CF 주소)에서 초안 보이는지 → 하나 승인 → iMac Chrome이 실제 등록 → 상태 `done`
4. 안 되면 `/tmp/hare-server.err` + 확장 서비스워커 콘솔 확인

---

## 지금 와이프 노트북에서 할 준비 (남편)

1. 확장 폴더가 `feat/remote-bridge-spike` 브랜치 상태인지 확인:
   ```bash
   git -C "/Users/dimi/Cording/코딩(Blog)/Naver-blog" branch --show-current
   ```
   `feat/remote-bridge-spike` 나오면 OK (지금 그 상태).
2. 두 폴더(A 항목)를 iMac으로 AirDrop/USB 복사. `.env`(Gemini 키 포함)는 같이, `node_modules`는 제외.
3. (선택) 와이프에게 "iMac에서 네이버 로그인 1회 필요, 2FA 승인 부탁" 미리 말해두기.

GitHub push는 **안 해도 됨**(폴더 복사로 충분). 원하면 나중에 백업용으로 push 가능.

## 이사 후 — 와이프 노트북 원상복구 (꼬임 방지)

지금 테스트하느라 와이프 노트북 확장엔 "서버 연동"이 켜져 있다. iMac이 서버 주체가 되면
노트북은 정상(평소)으로 되돌린다. **서버 주체는 iMac 하나만.**

- 노트북 확장 옵션에서 **"서버 연동 사용" 체크 해제 → 저장** (→ 동기화/발견/브리지 전부 멈춤, 평소대로).
- (노트북의 확장이 서버연동 브랜치로 로드돼 있어도, 토글 OFF면 평소와 동일하게 동작.)
- 노트북에서 테스트로 띄운 로컬 서버(있다면) 종료.
- 와이프는 노트북에서 계속 수동으로 써도 됨 — iMac 자동화와 별개(단 같은 글에 중복 등록 안 되게, 평소처럼 확장이 replyAllCount로 중복 방지).

> 왜? 노트북과 iMac 둘 다 서버연동 ON이면 각자 다른 로컬서버(127.0.0.1)를 보게 돼 혼선.
> iMac만 ON, 노트북은 OFF로 두면 깔끔하다.

## 운영 메모
- **항상 켜둘 것**: iMac 전원·Chrome·서버(launchd)·네이버 로그인.
- **NID 쿠키 만료**: 확장이 주기적으로 라이브 쿠키를 서버로 릴레이하니 대개 자동. 로그인 풀리면 iMac Chrome에서 재로그인.
- **발견 주기**: 30분(`bridge/bridge-config.js`의 `DISCOVER_INTERVAL_MIN`).
- **페이싱/도배 방지**: 서버가 제출 간격(`SUBMIT_GAP_MS` 기본 45s) 유지, 하드리밋 시 일일 중단+알림.
