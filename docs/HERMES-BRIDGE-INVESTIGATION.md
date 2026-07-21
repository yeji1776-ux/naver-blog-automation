# 하레 블로그 자동화 ↔ Hermes(팝콘) 텔레그램 연동 — 조사 리포트

> 작성 2026-07-21 · 워크트리 `feat/hermes-telegram-bridge` · 실측 기반

## 0. 결론 한 줄
**연동에 새 인프라가 거의 필요 없다.** 블로그 서버와 Hermes(팝콘)가 **같은 iMac**에서 돌고,
팝콘은 이미 shell·텔레그램·cron을 쓰므로 팝콘이 `127.0.0.1:8788/api/*`를 **curl** 하면 끝.
남는 일은 (1) 팝콘에게 명령 표면을 가르치고 (2) 텔레그램 창구를 정하고 (3) 알림을 어디로 보낼지 정하는 것.

---

## 1. 블로그 자동화 쪽 (실측)

| 항목 | 값 |
|--|--|
| 위치 | `/Users/imac/dev/naver-blog-automation/server` |
| 실행 | **가동 중** — PID 914, launchd `im.jaeho.naver-blog-server` (RunAtLoad+KeepAlive, 상주) |
| 리슨 | `*:8788` (REST + 웹앱 + WS `/bridge`) |
| 라이브 상태 | `GET /api/status` → `{"counts":{"drafted":478,"new":348},"bridge":{"connected":false}}` |
| 로그 | `~/Library/Logs/naver-blog-server.log` |
| 텔레그램 | **.env에 미설정** → 현재 알림은 콘솔 로그로만 (`notify()`가 no-op) |
| 확장 브리지 | 현재 **미연결**(`connected:false`) — iMac Chrome 확장이 붙어야 실제 제출 동작 |

### REST API 표면 (`server/src/api/rest.js`)
- `GET  /api/status` — 큐 카운트 + 브리지 상태
- `GET  /api/queue` — 승인 대기(초안 완료) 목록 (최대 200)
- `GET  /api/queue/all` — 최근 전체(디버그)
- `GET  /api/item/:id` — 단건
- `POST /api/item/:id/approve` — 승인(+수정본 `{text}`) → 즉시 제출 디스패처 kick
- `POST /api/item/:id/skip` — 건너뛰기 `{reason}`
- `POST /api/queue/approve-batch` — 일괄 승인 `{items:[{id,text}]}`
- `POST /api/queue/skip-batch` — 일괄 건너뛰기 `{ids:[...]}`
- `POST /api/sync/*` — 확장 ↔ 서버 동기화(푸시/풀/쿠키). 사람이 쓸 일 없음.

### CLI (`npm run ...` in `server/`)
- `discover` — 지인 새글/댓글 자동 발견
- `draft` — 대기 항목 Gemini 초안 생성
- `queue` — 큐 상태 출력
- `run` — 발견→초안 파이프라인 1회

### 인증 게이트 (현재 main 워킹트리에 uncommitted 상태로 존재)
- CF 터널(외부, `Cf-Ray` 헤더) 접속에만 `APP_PASSWORD` 요구.
- **로컬 직결(127.0.0.1)은 무인증** → 팝콘이 붙는 경로는 인증 불필요. 연동에 유리.
- WS `/bridge`도 터널 접속은 403 거부(로컬 확장 전용).

> 이 auth-gate 변경분은 아직 커밋 안 됨. 로컬 연동에는 영향 없음(팝콘=127.0.0.1=신뢰).

---

## 2. Hermes(팝콘) 쪽 (실측)

| 항목 | 값 |
|--|--|
| 정체 | **팝콘 🍿** = 유일 대화창구/오케스트레이터, `~/.hermes` default 프로필, launchd `ai.hermes.gateway` |
| 실행 환경 | **이 iMac 로컬** (원격 VPS 아님) |
| 도구 | shell(persistent, 30s), MCP(notion·github·google-workspace·solapi), cron, skills |
| 텔레그램 | 인바운드+아웃바운드 O. 봇 1개(팝콘). 그룹 `Automation`(`-1003679807228`) 토픽 다수, `AGENTS`, `반찬가게` |
| 운영 관례 | `~/imac-dev/docs/services/*.md`(정본) + `~/.hermes/workspace/AGENTS.md`(얇은 색인/라우팅) |
| 워커 | 진도🐕(스크립트·cron), 비버🦫(코드) — 칸반 위임 |
| 선례 | `kakao-digest`: cron이 팝콘 깨움→팝콘이 본문 작성→cron이 텔레그램 토픽 배달 |
| 기존 블로그 서비스 | `teo-editor`(editor.jaeho.im) = **재호 본인** 멀티채널 발행. 하레 네이버 자동화와 **별개** |
| naver-blog 흔적 | Hermes 쪽엔 **전무** → 신규 등록 대상 |

### 팝콘이 연동하는 실제 방법
팝콘은 shell 도구가 있으므로 **추가 코드 없이** 아래를 실행할 수 있다:
```bash
curl -s http://127.0.0.1:8788/api/status
curl -s http://127.0.0.1:8788/api/queue
curl -s -XPOST http://127.0.0.1:8788/api/item/<id>/approve -H 'content-type: application/json' -d '{}'
cd /Users/imac/dev/naver-blog-automation/server && npm run discover
```

---

## 3. 연동 설계 (3개 축)

### 축 A — 명령 표면 (인바운드: 텔레그램 → 팝콘 → 블로그 서버)
팝콘이 안정적으로 알도록 **Hermes 스킬 + 서비스 문서**를 만든다.
- `~/imac-dev/docs/services/naver-blog-automation.md` (정본 운영 문서)
- `~/.hermes/workspace/AGENTS.md` 외부프로젝트 목록에 한 줄
- (선택) `~/.hermes/skills/.../naver-blog-control` 스킬 — 빠른 명령/트리거. 글로벌 규칙상 자작 Hermes 스킬은 `my-ai-skills/hermes-skills`에 푸시.

### 축 B — 알림 (아웃바운드: 블로그 서버 → 텔레그램)
현재 `notify()`가 콘솔 no-op. 두 방식:
- **B1 직접 발송**: 블로그 `.env`에 `TELEGRAM_BOT_TOKEN`(팝콘 봇 재사용)+`TELEGRAM_CHAT_ID`(전용 토픽) → 새 초안 시 실시간 발송. 서버가 이미 지원, 가장 단순.
- **B2 팝콘 폴링**: Hermes cron이 `/api/status` 주기 폴 → 변화 시 팝콘이 토픽에 보고. kakao-digest 선례와 동일 결.

### 축 C — 승인 흐름
- 현행: 하레가 **폰 웹앱**(CF Access)에서 검수·승인. 이건 유지.
- 텔레그램에서 승인/건너뛰기까지 할지는 선택(가능하지만 폰 웹앱과 역할 중복).

---

## 4. 열린 결정 (사용자 확인 필요)
1. **텔레그램 창구/주체** — 팝콘(재호) 봇 + Automation에 "하레 블로그" 토픽 신설? / 기존 토픽 재사용? / 하레 본인 창구?
2. **팝콘 권한 범위** — 모니터링만 / 실행 트리거(discover·draft·run)까지 / 승인·건너뛰기까지 텔레그램에서?
3. **알림 방식** — B1 직접 발송 vs B2 팝콘 폴링.
