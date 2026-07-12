# 핸드오프 — iMac 세팅 (Claude Code에게 먼저 읽히세요)

와이프 노트북에서 개발·검증을 끝낸 **네이버 블로그 자동화**를 iMac(항상 켜진 서버)으로
이사하는 세팅을, iMac의 Claude Code로 마저 하기 위한 브리핑.
이 레포(`naver-blog-automation`)는 그 **마이그레이션 전용 public 레포**다.

---

## 30초 요약 — 무엇을 만드나
- 크롬 확장이 수동으로 하던 걸(답방·댓글·초안) **iMac 서버 + 확장**으로 자동화.
- 흐름: 서버/확장이 **자동 발견 → Gemini 초안 → 폰에서 승인 → 확장이 제출**.
- 목표: **와이프가 노트북 없이 폰으로만** 검수·승인.

## 현재 상태 — 맥북에서 전부 검증 완료
- **0a** cbox 서버읽기 불가 확정(정책차단) → 댓글 발견은 확장이 담당.
- **0b** 제출 브리지(offscreen WS + SW keepalive) **실측 통과**.
- **1** 지인새글 RSS→초안→승인→WS제출. **2** 동기화(친구·쿠키). **3** 답방+내글답글 투영·초안·제출.
- **자동 발견**: 확장이 30분마다 스스로 댓글 스크랩·이웃 최신글 수집.
- → **지인새글·내글답글·답방 3종 무인 루프 완성.**
- 남은 것: **이 iMac 이사**, 이후 neighbor·draft(Phase 4~5).

## 이 레포 구조 (monorepo)
| 폴더 | 역할 |
|--|--|
| `server/` | Node 서버 (`npm install` → `.env` → `npm start`) |
| `extension/` | 크롬 확장 (압축해제 로드) — 와이프 daily판 + 서버연동 기능 |

> 확장은 원래 와이프 레포(`yeji1776-ux/naver-blog-helper`)의 `feat/remote-bridge-spike` 브랜치.
> 여기엔 그 상태의 **파일만** 복사됨(브랜치 체크아웃 불필요). 와이프 daily용 `main`은 안 건드림.

## 역할 분리 (중요 — 계정 꼬임 방지)
- **와이프 = 계정 주인.** 세팅 전체에서 필요한 건 **iMac 네이버 로그인 1회**뿐.
- **남편 = 세팅 담당.** 나머지(코드·Gemini키·서버·CF Access)는 남편 계정/파일로.
- 원칙: ① iMac **전용 Chrome 프로필**(구글 로그인 X) ② 이 레포는 **public이라 GitHub 로그인 불필요** ③ 비밀값은 아래대로 별도.

---

## iMac에서 할 일 (요약 — 상세·명령은 `DEPLOY.md`)
1. **clone** (public, 인증 불필요): `git clone https://github.com/yeji1776-ux/naver-blog-automation.git`
2. **서버**: `cd server` → `npm install` → `.env`에 `GEMINI_API_KEY`(비밀, 아래) → `NO_CRON=1 npm start`로 확인 → **launchd 상주**.
3. **iMac Chrome**: "하레봇" 전용 프로필(구글 로그인X) → **네이버 로그인 1회**(와이프/2FA) → `extension/` 폴더 압축해제 로드 → 옵션 **서버 연동 ON**.
4. **폰 접속**: CF Access로 `localhost:8788` 노출(남편 도메인).
5. **검증**: `DEPLOY.md` E 항목.
6. **노트북 원상복구**: 와이프 노트북 확장 "서버 연동" **OFF**.

> `DEPLOY.md`는 원래 노트북 경로 기준으로 쓰였음 — iMac에선 "코드 복사" 대신 **이 레포 clone**으로 대체하고,
> 경로는 `server/`, `extension/` 하위폴더로 읽으면 됨. 나머지 절차(서버 상주·크롬 프로필·CF Access·검증)는 그대로.

## 비밀값 (레포·문서에 없음 — 별도 전달)
- **`GEMINI_API_KEY`**: 와이프 노트북 `naver-blog-server/.env` 또는 `~/Cording/코딩(내꺼)/hare-sns/.env.local`에 있음(검증된 유효 키). iMac `server/.env`에 **수동 입력**. (`cp server/.env.example server/.env` 후 키 채우기)
- **NID(네이버) 쿠키**: 확장이 자동으로 서버에 릴레이 → 수동 처리 불필요.

## Claude Code(iMac)에게 지시
- `DEPLOY.md`를 순서대로 실행/안내.
- `npm install` 시 **better-sqlite3 네이티브 빌드**가 iMac 아키텍처(Intel/Apple Silicon)에 맞게 되는지 확인.
- 서버는 `NO_CRON=1`로 먼저 수동 확인 후 launchd로 상주 전환.
- 막히면 **남편에게 확인**: (1) 하레 네이버 **2FA 여부**, (2) CF Access 도메인/터널 방식, (3) iMac 사양(Intel/AS).
- 실제 제출/발견은 **네이버 로그인된 iMac Chrome**이 있어야 동작(헤드리스 불가).
- 서버↔확장은 같은 iMac이라 `127.0.0.1:8788` 그대로. Tailscale/CF는 **폰 접속용**만.

## 이사 후 정리
- 와이프 노트북 확장 "서버 연동" **OFF → 저장**(평소 복귀). 서버 주체는 iMac 하나만.
- 노트북 테스트 서버(있으면) 종료.
