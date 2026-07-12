# naver-blog-automation (마이그레이션 전용)

와이프 노트북에서 개발·검증 끝낸 **네이버 블로그 자동화**를 iMac(항상 켜진 서버)으로
이사하기 위한 **전용 public 레포**. iMac에서 로그인 없이 clone 하려고 public.

## 구조
- `server/` — Node 서버(수집·초안·큐·모바일 승인 웹앱·WS 제출 디스패처·텔레그램)
- `extension/` — 크롬 확장(자동 발견·동기화·제출 브리지). 와이프 daily 확장의 서버연동판.
- `HANDOFF.md` — **iMac 세팅 시 Claude Code에게 먼저 읽히세요.**
- `DEPLOY.md` — 상세 배포 절차.

## 빠른 시작 (iMac)
1. 이 레포 clone (public이라 인증 불필요).
2. `HANDOFF.md` 읽기 → `DEPLOY.md` 순서대로.
3. 비밀값(`GEMINI_API_KEY`)은 레포에 없음 → `server/.env`에 별도 입력(HANDOFF 참고).

> ⚠️ 이 레포엔 비밀값이 없습니다(.env 제외). Gemini 키·NID 쿠키는 문서 안내대로 별도 처리.
