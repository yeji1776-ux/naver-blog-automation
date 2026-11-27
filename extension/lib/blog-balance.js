// 블로그 축(맛집·뷰티·스터디) 밸런스 + 협찬 비율 + 시즌 키워드 캘린더.
// C-Rank는 "무슨 주제 블로그인가"를 보고, 협찬을 며칠에 몰아 쓰면 발행분이 통째로 누락된 적이 있다
// (발행시점 일시 노출제한). 그래서 주제 축과 협찬 간격을 같이 본다.

export const TOPICS = ['맛집', '뷰티', '스터디', '기타'];

// 순서가 중요하다 — "카공 카페"는 스터디, "헤어 카페"는 없으니 뷰티를 먼저, 그다음 스터디, 맛집.
const TOPIC_RULES = [
  ['뷰티', /헤드\s?스파|두피|피부\s?관리|에스테틱|관리실|미용실|헤어|펌|염색|커트|(레이어드|허쉬|태슬|히메|보브)\s?컷|속눈썹|래쉬|네일|페디|왁싱|메이크업|뷰티|피부과|마사지/],
  ['스터디', /카공|스터디\s?카페|스터디룸|독서실|공유\s?오피스|공유\s?라운지|작업\s?(공간|하기)|공부하기|코워킹|파이브스팟|라운지|도서관/],
  ['맛집', /맛집|술집|식당|카페|횟집|고기|갈비|삼겹|브런치|베이커리|빵집|디저트|이자카야|포차|오마카세|파스타|국밥|냉면|라멘|초밥|치킨|피자|와인|펍|코스|메뉴|점심|저녁|회식|데이트|한식|중식|일식|양식|분식|떡볶이|해물|찜|탕|쪽갈비|곱창|막창|족발|보쌈|버거|커피/],
];

// 제목 + 카테고리명으로 축을 고른다. 카테고리명이 "맛집 리뷰"처럼 축을 드러내면 그게 더 정확하다.
export function classifyTopic(title, categoryName = '') {
  const cat = String(categoryName || '');
  for (const [topic, re] of TOPIC_RULES) if (re.test(cat)) return topic;
  const t = String(title || '');
  for (const [topic, re] of TOPIC_RULES) if (re.test(t)) return topic;
  return '기타';
}

// 본문 텍스트로 보는 협찬 신호. 대가성 고지는 하레가 이미지로 넣어 텍스트엔 없을 수 있으니
// 체험단 플랫폼명·쿠폰·제휴 흔적까지 본다. 틀리면 목록에서 눌러 고친다(수동 표시 우선).
export const SPONSOR_TEXT_RE = /협찬|제공\s?받|원고료|소정의|체험단|업체로부터|유료\s?광고|#광고|광고\s?포함|슈퍼멤버스|레뷰|리뷰노트|강남맛집|디너의\s?여왕|서울오빠|모두의\s?블로그|스팟트너|쿠폰\s?코드|제휴\s?(링크|글)|대가성/;
export function detectSponsorText(text) {
  const m = String(text || '').match(SPONSOR_TEXT_RE);
  return m ? m[0] : null;
}

// ── 시즌 키워드 캘린더 ───────────────────────────────────────────
// from/to = 검색이 몰리는 기간(MM-DD). 글은 from 2~3주 전에 올려야 그때 순위가 잡힌다.
// keywords는 "지역 + ○○" 형태로 쓰는 뒷부분 — 지역은 하레가 붙인다.
export const SEASON_TOPICS = [
  { cat: '맛집', from: '01-01', to: '01-31', topic: '신년 모임·해장', keywords: ['신년회 장소', '해장국 맛집', '새해 모임'], tip: '1월 초 단체 모임 장소·룸 있는 식당' },
  { cat: '뷰티', from: '01-01', to: '02-28', topic: '겨울 피부·두피 건조', keywords: ['수분관리', '겨울 피부관리', '두피 스케일링', '헤드스파'], tip: '건조함·정전기 고민에서 출발' },
  { cat: '스터디', from: '01-02', to: '02-28', topic: '신년 자격증·공부 시작', keywords: ['스터디카페', '카공', '스터디카페 가격'], tip: '새해 계획·자격증 시작 시즌' },
  { cat: '맛집', from: '02-01', to: '02-14', topic: '발렌타인 데이트', keywords: ['데이트 맛집', '발렌타인 데이트', '분위기 좋은 레스토랑'], tip: '예약·코스 가격 정보가 강함' },
  { cat: '뷰티', from: '02-01', to: '03-10', topic: '졸업·입학·새학기 헤어', keywords: ['미용실', '레이어드컷', '새학기 헤어', '입학식 머리'], tip: '졸업식·입학식 전 커트·펌' },
  { cat: '스터디', from: '02-15', to: '03-31', topic: '개강·새학기 카공', keywords: ['카공', '카공 카페', '스터디카페'], tip: '대학가·역세권 카공 자리' },
  { cat: '맛집', from: '03-20', to: '04-20', topic: '벚꽃·봄 나들이', keywords: ['벚꽃 맛집', '벚꽃 카페', '봄 데이트', '테라스 카페'], tip: '벚꽃 명소 근처 동선' },
  { cat: '뷰티', from: '03-01', to: '04-30', topic: '봄 염색·환절기 피부', keywords: ['염색', '봄 염색', '환절기 피부관리', '속눈썹펌'], tip: '밝은 컬러·트러블 진정' },
  { cat: '맛집', from: '05-01', to: '05-15', topic: '가정의 달·어버이날', keywords: ['가족 외식', '어버이날 식당', '룸 있는 식당', '상견례 장소'], tip: '룸·주차·좌식 여부가 핵심' },
  { cat: '스터디', from: '04-01', to: '04-25', topic: '중간고사', keywords: ['스터디카페', '24시 스터디카페', '카공'], tip: '시험 기간 늦게까지 여는 곳' },
  { cat: '뷰티', from: '05-15', to: '06-30', topic: '여름 준비·네일·왁싱', keywords: ['여름 네일', '페디큐어', '왁싱', '젤네일'], tip: '샌들 시즌 패디 수요' },
  { cat: '맛집', from: '06-15', to: '08-31', topic: '여름 보양·시원한 메뉴', keywords: ['냉면 맛집', '보양식', '빙수', '삼계탕'], tip: '복날(7월 중순~8월 중순) 전 올리기' },
  { cat: '스터디', from: '06-01', to: '06-20', topic: '기말고사', keywords: ['스터디카페', '카공', '조용한 카페'], tip: '시험 기간 좌석 경쟁·시간대 팁' },
  { cat: '스터디', from: '07-01', to: '08-31', topic: '여름 방학·더위 피해 공부', keywords: ['에어컨 빵빵한 카페', '스터디카페', '카공'], tip: '냉방·장시간 이용 조건' },
  { cat: '뷰티', from: '07-01', to: '08-31', topic: '여름 두피·피부 진정', keywords: ['두피 스케일링', '진정관리', '헤드스파', '여름 매직'], tip: '땀·습기·곱슬 고민' },
  { cat: '맛집', from: '09-01', to: '09-30', topic: '추석 연휴', keywords: ['추석 영업', '연휴 맛집', '가족 모임'], tip: '연휴 영업일 정보가 검색에 강함' },
  { cat: '스터디', from: '10-01', to: '11-15', topic: '수능·자격증 막판', keywords: ['스터디카페', '독서실', '24시 스터디카페'], tip: '수능(11월 중순) 전 막판 공부' },
  { cat: '뷰티', from: '09-15', to: '10-31', topic: '가을 염색·펌', keywords: ['가을 염색', '브라운 염색', '셋팅펌', '미용실'], tip: '톤다운·웨이브 시즌' },
  { cat: '맛집', from: '10-15', to: '11-15', topic: '단풍·가을 나들이', keywords: ['단풍 맛집', '가을 데이트', '근교 카페'], tip: '나들이 동선·주차' },
  { cat: '맛집', from: '11-20', to: '12-31', topic: '송년회·연말 모임', keywords: ['송년회 장소', '연말 모임', '단체 회식', '룸 있는 식당'], tip: '인원·룸·코스 가격' },
  { cat: '맛집', from: '12-01', to: '12-25', topic: '크리스마스 데이트', keywords: ['크리스마스 데이트', '분위기 좋은 레스토랑', '크리스마스 케이크'], tip: '예약 오픈 시점·코스 가격' },
  { cat: '뷰티', from: '11-15', to: '12-31', topic: '연말 네일·헤어', keywords: ['연말 네일', '크리스마스 네일', '연말 헤어', '속눈썹펌'], tip: '모임 전 관리' },
  { cat: '뷰티', from: '11-01', to: '12-31', topic: '겨울 수분관리', keywords: ['수분관리', '피부관리', '겨울 피부관리'], tip: '건조함 체감 위주' },
  { cat: '스터디', from: '11-16', to: '12-31', topic: '수능 후·연말 자격증', keywords: ['카공', '스터디카페', '연말 공부'], tip: '수능 끝난 뒤 자격증·어학' },
];

// MM-DD → 올해(필요하면 내년) 날짜. 연말→연초 걸치는 기간도 처리.
function windowFor(item, now) {
  const y = now.getFullYear();
  const mk = (yy, md) => { const [m, d] = md.split('-').map(Number); return new Date(yy, m - 1, d); };
  for (const yy of [y - 1, y, y + 1]) {
    const start = mk(yy, item.from);
    let end = mk(yy, item.to);
    if (end < start) end = mk(yy + 1, item.to);
    end.setHours(23, 59, 59);
    if (end >= now) return { start, end };
  }
  return null;
}

// 지금 쓰면 좋은 시즌 주제 — 이미 시작했거나 weeksAhead 안에 시작하는 것.
// writeBy = 시작 14일 전(그때까지 올려야 시즌에 순위가 잡힌다).
export function upcomingSeasons(now = new Date(), weeksAhead = 6) {
  const DAY = 86400000;
  const out = [];
  for (const item of SEASON_TOPICS) {
    const w = windowFor(item, now);
    if (!w) continue;
    const daysToStart = Math.ceil((w.start - now) / DAY);
    if (daysToStart > weeksAhead * 7) continue;
    const writeBy = new Date(w.start.getTime() - 14 * DAY);
    out.push({ ...item, start: w.start, end: w.end, daysToStart, writeBy, active: daysToStart <= 0, late: now > writeBy });
  }
  return out.sort((a, b) => a.start - b.start);
}
