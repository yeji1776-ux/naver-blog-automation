# naver-blog-server

하레 블로그 자동화 **서버**. 기존 크롬 확장(`../Naver-blog`)을 폐기하지 않고, 수집·초안 생성·큐·모바일 승인을 iMac 서버로 옮긴다. 실제 **제출(댓글·본문 입력)** 은 네이버에 로그인된 iMac Chrome의 확장이 담당한다(브라우저 필수).

전체 설계: `../Naver-blog` 작업 중 승인된 플랜 참고.

## 아키텍처 (요약)

```
[iMac 상주]
  이 서버                              iMac Chrome + 기존 확장(opt-in)
   ├ cron: 발견→Gemini 초안→큐(SQLite)   ├ sync: storage.local ↔ 서버
   ├ REST/WS API ──────── WS ─────────── ├ remote-exec: 제출 job 수신→auto-type 호출
   ├ Telegram 알림                       └ offscreen: WS 보유(MV3 SW 수명 회피)
   └ web/ 모바일앱(CF Access)
```

## 빌드 순서

- **Phase 0a** ✅ 스캐폴드 완료 — cbox 서버 fetch 검증 (아래)
- **Phase 0b** ✅ 스캐폴드 완료 — 제출 브리지 (`spike-submit-server.js` + 확장 `feat/remote-bridge-spike` 브랜치)
- **Phase 1** 🚧 서버 뼈대 완료(제출 제외) — friendfeed 발견→초안→큐 (아래)
- Phase 2 — 동기화 경화
- Phase 3~5 — reply/visitback, neighbor, draft

## Phase 1 서버 뼈대 (제출 제외)

친구 최근 글을 발견해 Gemini 방문 댓글 초안을 큐에 쌓는다. 승인·제출은 이후 Phase.

```bash
npm install
cp .env.example .env      # GEMINI_API_KEY 채우기

node src/cli.js add-friend <친구블로그ID> [닉네임]   # 친구 등록
node src/cli.js discover                            # 친구 최근 글 → 큐(status=new)
node src/cli.js draft                               # new → Gemini 초안(status=drafted)
node src/cli.js run                                 # discover + draft 한 번
node src/cli.js queue [status]                      # 큐 조회
node src/cli.js serve                               # cron 스케줄러 상주(기본 매일 09:00)
```

**구성:**
- `src/db/` — SQLite(better-sqlite3). `queue_item`이 4개 스토어 통합, `updated_at`=동기화 LWW 기준.
- `src/lib/` — 확장에서 이식: `gemini.js`·`prompts.js`(그대로), `naver-scrape.js`(쿠키 지원).
- `src/workers/discover-friendfeed.js` — 공개 RSS만으로 발견(쿠키 불필요).
- `src/workers/draft-worker.js` — `buildVisitComment` + Gemini. **방문 댓글엔 1인칭 후기 샘플 미주입**(안 한 경험 지어냄 방지).
- `src/cron/scheduler.js` — node-cron 발견→초안→텔레그램 알림.

## 통합 서버 (REST + 모바일 웹앱 + WS 제출 + cron)

```bash
npm start        # http://127.0.0.1:8788 (웹앱/REST) + ws://…/bridge (확장) + cron
NO_CRON=1 npm start   # cron 없이(수동 테스트용)
```

- **모바일 웹앱**(`web/`): 폰에서 `http://<iMac Tailscale>:8788/` 접속(앞단 CF Access). 초안 목록 → 수정 → 승인/건너뛰기.
- **REST**: `GET /api/queue`(승인 대기), `POST /api/item/:id/approve`(수정본 text), `POST /api/item/:id/skip`, `GET /api/status`.
- **WS 제출 디스패처**(`src/api/ws.js`): 확장이 `/bridge`로 붙으면 승인 항목을 **직렬로** submit.job 전송 → 결과로 큐 갱신. 도배 제한 시 백오프, 하드리밋 시 일일중단+알림. 페이싱 `SUBMIT_GAP_MS`(기본 45s).
- **텔레그램**(`src/notify/telegram.js`): 초안 N건 생기면 "검수·승인" 알림(토큰 없으면 콘솔).

검증됨(모의 확장): 승인(수정본) → WS 디스패치 → 결과 → 큐 done. Gemini 키·실제 Chrome은 실사용 시 필요.

## Phase 2: 동기화 (확장 ↔ 서버)

확장 `chrome.storage.local`의 top-level 키 하나 = sync 레코드 하나. `updated_at` LWW.

- **REST**: `POST /api/sync/push`(확장→서버, LWW), `GET /api/sync/pull?since=`(서버→확장, server-origin만), `POST /api/sync/cookie`(NID 릴레이).
- **서버**(`src/db/repos/sync.js`): 범용 `sync_record` 미러 + 알려진 store **투영**. 현재 `friends_v1`→`friends` 테이블(서버 friendfeed 발견이 실제 친구목록 사용). reply/visitback/neighbor→`queue_item` 투영은 Phase 3/4.
- **확장**(`bridge/sync.js`, 스파이크 브랜치): 초기 `get(null)` import + `onChanged` 디바운스 push + 주기 pull + **에코가드**(서버서 받아 쓴 값 재push 차단, LWW가 최종 안전망) + **NID 쿠키 릴레이**(`chrome.cookies`). `spike_bridge_enabled`로 게이팅.

검증됨(in-process): friends 투영, server-origin pull+cursor 전진, LWW 무시. 확장측(onChanged·cookies·에코가드)은 Chrome 실측 필요.

## Phase 3: 답방(visitback) + 내 글 답글(reply)

cbox가 서버 차단(→ 발견은 확장 DOM 스크랩)이므로, 확장이 발견한 것을 **동기화로 투영**한다.

- **투영**(`src/db/repos/sync.js`): 확장이 sync push하는 `reply_store_v1`·`visitback_store_v1` → `queue_item`.
  - reply: `reply:{logNo}:{commentNo}`, 필터 = `!isReply·!deleted·!isMine·replyAllCount==0·!submittedAt·!excludedAt`. source에 postSummary+commentText.
  - visitback: `visit:{blogId}:{logNo}`, 최신글 && 미답방(answeredLogNo≠logNo) && !excluded.
- **초안**(`src/workers/draft-worker.js`): reply=`buildReplyToComment`(블로그 주인 시점, 없는 정보 안 지어냄), visitback=`buildVisitComment`(본문 읽고 공감). sync push로 새 항목 생기면 자동 트리거.
- **제출**: reply=`comment-reply`(확장 `autoTypeCommentReplyPageScript(commentNo,…)`, PostView 페이지), visitback=`comment-main`. `bridge/bridge-sw.js` runSubmit이 feature로 분기.

검증됨(in-process, 실 Gemini): 투영 필터(내 댓글·기답변 제외), reply·visitback 초안 생성.

**확장 자동 발견:** ✅ `chrome.alarms`로 30분마다(+토글 켤 때 즉시), 하레가 확장 UI 안 열어도 스스로.
- `bridge/discover-reply.js` — 내 최근 글 댓글 스크랩(탭)→`reply_store_v1`→동기화→서버 투영.
- `bridge/discover-visitback.js` — reply_store의 댓글자→각자 RSS 최신글→`visitback_store_v1`→동기화→투영.
- background에서 `runAutoDiscovery()` = 답글 발견 후 답방 발견 순. (Chrome 실측 필요)

**무인 루프 완성(3종):** 지인 새글·내 글 답글·답방 모두 발견→초안→폰 승인→제출.

**아직 없음(다음):** neighbor·draft(Phase 4~5), 확장 `BRIDGE_WS_URL`을 통합 서버 `ws://…:8788/bridge`로 연결, 완료→확장 역투영.

## Phase 0a: cbox 스파이크 실행

이 프로젝트의 **최대 리스크**(브라우저 없이 cbox 댓글 API가 되는가?)를 먼저 깨는 검증.

```bash
# 쿠키 없이 (공개 댓글 읽기 가능한지)
node spike-cbox.js "https://blog.naver.com/블로그ID/로그번호"

# 쿠키 포함 (비밀댓글/전체상태 비교)
NAVER_COOKIE="NID_AUT=xxx; NID_SES=yyy" node spike-cbox.js "https://blog.naver.com/블로그ID/로그번호"
```

**쿠키 얻는 법:** 로그인된 네이버 탭 → 개발자도구(F12) → Application → Cookies → `https://naver.com`
의 `NID_AUT`, `NID_SES` 값 복사.

**해석:**
- 쿠키 없이 댓글이 나오면 → reply/visitback 발견을 서버로 이전 가능(공개 댓글).
- 쿠키 포함 시 미답글이 더 잡히면 → 비밀댓글용으로 확장이 라이브 NID 쿠키를 서버에 릴레이.
- 둘 다 실패하면 → 발견 단계는 확장(브라우저)에 남긴다.

의존성 없음(Node 18+ 내장 fetch만 사용). `npm install` 불필요.
