# 디버깅 회고록 — 댓글 불러오기 기능

네이버 블로그 댓글 자동 수집 기능을 살리는 과정에서 겪은 실수와 우회한 함정 모음.
앞으로 비슷한 "감지 실패(detection failure)" 만났을 때 빠르게 짚어볼 체크리스트.

---

## 1. 잘못된 파일을 만짐

**증상**: `server/automation/commenter.ts`를 한참 수정했는데 동작이 그대로.

**원인**: 이 프로젝트는 Chrome Extension(`extension/` 폴더)이 본체. `server/`는 옛 Vite+Express 아키텍처의 잔해라 실행조차 안 됨. `MEMORY.md`에 "Chrome Extension (extension/ 폴더가 핵심) — server/만 보고 끝내지 말 것"이라고 적혀있었는데 무시함.

**교훈**: 작업 전에 `MEMORY.md`, `CLAUDE.md`, `package.json`의 `main`/`scripts` 먼저 확인. 같은 이름의 파일이 두 군데 있으면 어느 게 진짜 빌드 타깃인지 manifest/빌드 설정으로 검증.

---

## 2. Naver cbox 위젯 셀렉터가 옛 버전 기준

옛 코드들이 잡고 있던 셀렉터 → 신버전에서 깨진 것들:

| 옛 셀렉터 | 신버전 | 비고 |
|---|---|---|
| `a._cmtList`, `a[id^="Comi"]` | `a._floating_bottom_btn_comment`, `#btn_comment_2` | 댓글 펼침 버튼. 30% 스크롤해야 floating bar 등장 |
| `li.u_cbox_comment[class*="naverComment_201_${logNo}"]` | `div.u_cbox_comment_box` | 신버전 inline 위젯엔 logNo-specific class 없음 |
| `data-info` 속성의 `commentNo:'...'` | `data-param`의 `commentNo:'...'` (`u_cbox_btn_delete`/`reply` 안) | 속성 이름 자체가 바뀜 |

**교훈**: Naver는 위젯을 갈아엎으면서 클래스 prefix를 유지하지만 속성 위치/이름은 자유롭게 바꿈. **다중 fallback 셀렉터 + 진단 로그**가 필수. 한 개 셀렉터로 0건 나올 때 즉시 두 번째 후보 시도.

---

## 3. forEach(el.click()) 의도치 않은 부작용

**증상**: 페이지네이션이 5페이지에서만 맴돔. 댓글은 0건 수집.

**원인**: `triggerCboxLoad`가 `a[id^="Comi"]`로 prefix 매칭한 모든 요소를 `forEach(el.click())` — cbox 페이지네이션 버튼(`Comi1`, `Comi2`, ...)까지 다 클릭돼서 마지막 페이지로 점프.

**교훈**: prefix 셀렉터 + `querySelectorAll` + `forEach(click)` 조합은 폭탄. 첫 매치만 클릭하거나 셀렉터를 좁게.

---

## 4. service worker fetch는 cbox5에 막힘 (4001 Wrong ticket)

**증상**: API URL은 200 OK인데 응답이 `{"success":false,"code":"4001","message":"Wrong ticket"}`.

**시도와 결과**:
- ❌ `credentials: 'include'`만으로 → 막힘 (chrome-extension:// origin)
- ❌ DNR rule로 Referer를 `blog.naver.com/`으로 위조 → 여전히 막힘 (Origin 자체 검증)
- ❌ Origin 헤더 직접 set → MV3 service worker fetch는 forbidden header 못 건드림
- ✅ blog.naver.com 페이지 컨텍스트에서 `chrome.scripting.executeScript`로 fetch → ticket 통과 가능

**교훈**: 보호된 네이버 API는 **요청을 보내는 페이지의 origin**까지 본다. service worker의 chrome-extension:// origin은 통과 못 함. DNR로는 부족. 페이지 컨텍스트가 정답.

추가 의심점(미확인): cbox5 API의 진짜 `objectId`는 logNo 단독이 아니라 `{categoryNo}_201_{logNo}` 형식인 듯(DOM 응답에서 `168054816_201_224273365691` 발견). API 직접 호출하려면 이것도 맞춰야 할 가능성. → 결국 DOM 스크래핑으로 우회.

---

## 5. apis.naver.com iframe이 더 이상 안 만들어짐

**증상**: 옛 코드가 `apis.naver.com` origin frame을 polling하는데 영원히 안 등장. `[cbox-frame] origins available: blog.naver.com, null`만 반복.

**원인**: 신버전 cbox는 **inline DOM 위젯**. iframe 없이 PostView 페이지에 직접 렌더링됨.

**교훈**: 옛 우회 path가 안 먹으면 위젯 아키텍처 자체가 바뀌었는지부터 의심. iframe 셀렉터로 무한 polling 하지 말고 inline DOM도 같이 후보로 두기.

---

## 6. frameset/iframe 구조 — top frame만 보면 안 보임

**증상**: 헬퍼 popup 창은 떴는데 스크롤도 클릭도 안 일어남.

**원인**: `blog.naver.com/{blogId}/{logNo}`는 top page + `iframe#mainFrame` (PostView). 댓글 위젯은 mainFrame **안에** 있음. `chrome.scripting.executeScript`를 `allFrames: true` 없이 호출하면 top frame만 봄 → 댓글 영역 못 찾음.

**교훈**: 네이버 블로그 자동화에선 **항상 `allFrames: true`**. 그리고 결과를 frame별로 검사해서 댓글 노드가 있는 `frameId`를 찾아 그걸로 이후 작업 고정.

---

## 7. 페이지 로드 완료 대기 부족

**증상**: popup 창은 뜨는데 inject한 스크립트가 셀렉터를 못 찾음.

**원인**: `waitForTabUrl`은 URL이 set되기만 하면 통과. 그 시점에 mainFrame iframe은 아직 로드 시작도 안 함. `tabs.status === 'complete'`도 네이버 블로그는 트래커/이미지 때문에 안 떨어지는 경우가 잦음.

**해결**:
1. `tabs.status === 'complete'` polling (단, 6초 cap — 안 떨어져도 진행)
2. 그 후 추가 1.5초 슬립 (iframe 로드 시간 확보)
3. 활성화 스크립트 자체가 셀렉터 polling (deadline 6초)

---

## 8. popup 창 크기가 모바일 레이아웃 트리거

**증상**: 작은 popup(600x400)에서 floating 댓글 버튼 셀렉터가 안 잡힘.

**원인**: 너비가 좁으면 모바일 레이아웃으로 떨어져 셀렉터/구조가 달라짐.

**교훈**: 자동화용 popup도 데스크톱 폭(>=1100px) 보장.

---

## 9. 진단 로그 패턴 (디버깅 가속기)

inject 스크립트에서 항상 다음 정보를 반환해서 service worker 콘솔에 찍는다:

```js
return {
  origin: location.origin,
  url: location.href.slice(0, 100),
  foundSel: '...',          // 어떤 셀렉터가 잡혔는지
  clicked: boolean,         // 실제 클릭됐는지
  hadComments: boolean,     // 위젯 등장했는지
  nodeCount: ...            // 셀렉터별 매치 수
}
```

frame별로 출력하면 **어느 frame에서 뭐가 됐고 뭐가 안 됐는지 한 눈에** 보임. 이거 없이 디버깅하면 시간 5배 더 걸림.

---

## 체크리스트 — 디텍션 안 되는 기능 만났을 때

1. [ ] 진짜 동작하는 코드는 어디? (`MEMORY.md`, `CLAUDE.md`, manifest 확인)
2. [ ] 동작 환경 — service worker / content script / popup / extension iframe / blog page iframe?
3. [ ] inject 시 `allFrames: true` 빠지지 않았나?
4. [ ] 페이지 로드 완료 대기는 적절한가? (URL set vs status complete vs DOM ready vs iframe load)
5. [ ] 셀렉터에 옛/신 버전 fallback 다 있나?
6. [ ] `forEach(el.click())` 같은 광범위 클릭 부작용 없나?
7. [ ] 진단 정보(origin/frame/found/clicked/count) 반환하는가?
8. [ ] popup 크기가 데스크톱 레이아웃 트리거하는가?
9. [ ] API 직접 호출이 막힐 때 페이지 컨텍스트 fetch로 우회 가능한가?
10. [ ] 위젯 아키텍처 자체가 바뀌었을 가능성을 검토했나? (iframe 사라짐, inline 화 등)
