import { getSettings, listStyleSamples, addStyleSamples, deleteStyleSample, clearStyleSamples, listDraftInputs, saveDraftInput, deleteDraftInput, deleteDraftInputs, getDraftInput, getGuestMode, GUEST_MODE_KEY } from '../lib/settings.js';
import { generate } from '../lib/gemini.js';
import { buildDraftStage1, buildDraftStage2, DRAFT_MIN_CHARS, countNoSpace, stripMarkdown, detectCliches, checkTitleForm, buildProductInfoExtract, buildPostAnalysis, parseAnalysisJson, sanitizeAnalysis, buildDraftRevision, mobileLineBreak, buildFormatPicks, SPOTNER_KEEP_KEY, SPOTNER_DEFAULTS, verifySpotnerText } from '../lib/prompts.js';
import { fetchRecentPosts, fetchPostBody } from '../lib/naver-scrape.js';
import { scrapeProductPage, composeProductPageText, fetchImagesAsInline } from '../lib/product-scrape.js';
import { fetchAutocomplete } from '../lib/naver-search.js';
import { confirmDialog } from '../lib/ui-dialog.js';
import {
  SPEED_PRESETS, focusPostBodyPageScript, applyCenterAlignPageScript,
  prepareWriteEditorPageScript, focusPostTitlePageScript, clickSaveDraftPageScript,
  insertDividerPageScript, locateFormatTargetPageScript, applyToolbarFormatPageScript, verifyHeadingFormatPageScript,
} from '../lib/auto-type.js';

const $ = (id) => document.getElementById(id);

const els = {
  topic: $('topic'),
  targetKw: $('target-kw'),      // 제목 키워드(첫 번째 = 대표 검색어)
  bodyKw: $('body-kw'),          // 본문 키워드
  targetKwField: $('target-kw-field'),
  contentKind: $('content-kind'),
  kindGroups: $('kind-groups'),
  kindSubs: $('kind-subs'),
  stepInfoTitle: $('step-info-title'),
  menuTitle: $('menu-title'),
  productFields: $('product-fields'),
  productList: $('product-list'),
  productAdd: $('product-add'),
  productOcr: $('product-ocr'),
  shoppingConnect: $('shopping-connect'),
  userBody: $('userBody'),
  sponsorFields: $('sponsor-fields'),
  spKeywords: $('sp-keywords'),
  spHashtags: $('sp-hashtags'),
  spCoupon: $('sp-coupon'),
  menuPrice: $('menu-price'),
  menuBox: $('menu-box'),
  menuBadge: $('menu-badge'),
  placeInfo: $('place-info'),
  placeInfoBox: $('place-info-box'),
  placeInfoBadge: $('place-info-badge'),
  spExtra: $('sp-extra'),
  generate: $('generate'),
  analyzeSummary: $('analyze-summary'),
  status: $('status'),
  outFinal: $('output-final'),
  outStage1: $('output-stage1'),
  countStage1: $('count-stage1'),
  countFinal: $('count-final'),
  copy: $('copy'),
  autotype: $('autotype'),
  autotypeStop: $('autotype-stop'),
  autotypeSpeed: $('autotype-speed'),
  autotypeCenter: $('autotype-center'),
  autotypeMobile: $('autotype-mobile'),
  autotypeDivider: $('autotype-divider'),
  autotypeBold: $('autotype-bold'),
  autotypeHeading: $('autotype-heading'),
  autotypeHSize: $('autotype-h-size'),
  autotypeHColor: $('autotype-h-color'),
  autotypeHColorOn: $('autotype-h-color-on'),
  autotypeHFont: $('autotype-h-font'),
  sponsorCheck: $('sponsor-check'),
  styleCount: $('style-count'),
  styleList: $('style-list'),
  styleFetchN: $('style-fetch-n'),
  styleFetch: $('style-fetch'),
  styleClear: $('style-clear'),
  draftCount: $('draft-count'),
  draftList: $('draft-list'),
  draftSave: $('draft-save'),
  draftNew: $('draft-new'),
  draftPanel: $('draft-panel'),
  draftPanelClose: $('draft-panel-close'),
  draftBackdrop: $('draft-backdrop'),
  toggleDrafts: $('toggle-drafts'),
  inputToggle: $('input-toggle'),
  layout: $('layout'),
  autotypeSource: $('autotype-source'),
  spotnerFields: $('spotner-fields'),
  sptBranch: $('spt-branch'),
  sptUseCase: $('spt-usecase'),
  sptCode: $('spt-code'),
  sptEventLink: $('spt-event-link'),
  sptPersonalLink: $('spt-personal-link'),
  sptBenefits: $('spt-benefits'),
  sptNotice: $('spt-notice'),
  sptPrev: $('spt-prev'),
  sptReset: $('spt-reset'),
  sptChecklist: $('spt-checklist'),
  sptCheckCount: $('spt-check-count'),
  beautyFields: $('beauty-fields'),
  beautyChecklist: $('beauty-checklist'),
  beautyCheckCount: $('beauty-check-count'),
  beautyTerms: $('beauty-terms'),
  beautyCheckTitle: $('beauty-check-title'),
  beautyCheckHint: $('beauty-check-hint'),
  tasteTermsBox: $('taste-terms-box'),
  tasteTerms: $('taste-terms'),
};

let lastFinal = '';
let lastStage1 = '';
let myBlogId = '';
let currentDraftId = null;  // 불러온 초안 항목 id — 재생성/입력 변경 시 자동 덮어쓰기 대상

document.querySelectorAll('input[name="postType"]').forEach(r => {
  r.addEventListener('change', () => {
    const sp = document.querySelector('input[name="postType"]:checked').value === 'sponsor';
    els.sponsorFields.hidden = !sp;
    // 협찬글은 '필수 키워드'가 타겟 역할 → 일반글에서만 타겟 키워드 필드를 보인다.
    if (els.targetKwField) els.targetKwField.hidden = sp;
  });
});

// content-kind 값 → { kind, mode }
// 'place' = 맛집·장소, 'product-*' = 제품(리뷰/비교/추천), 'beauty-*' = 뷰티(에스테틱/헤드스파/헤어/속눈썹펌)
function parseContentKind(v) {
  if (/^beauty-/.test(v || '')) return { kind: 'beauty', mode: v.slice(7) };
  if (/^study-/.test(v || '')) return { kind: 'study', mode: v.slice(6) };
  if (v === 'product-review') return { kind: 'product', mode: 'review' };
  if (v === 'product-compare') return { kind: 'product', mode: 'compare' };
  if (v === 'product-roundup') return { kind: 'product', mode: 'roundup' };
  if (v === 'spotner') return { kind: 'space', mode: 'spotner' };
  return { kind: 'place', mode: 'review' };
}

function applyContentKind() {
  const { kind } = parseContentKind(els.contentKind?.value);
  const isProduct = kind === 'product';
  const isSpace = kind === 'space';
  const isBeauty = kind === 'beauty';
  const isStudy = kind === 'study';
  if (els.productFields) els.productFields.hidden = !isProduct;
  if (els.spotnerFields) els.spotnerFields.hidden = !isSpace;
  renderKindPills();
  if (els.stepInfoTitle) els.stepInfoTitle.textContent = isProduct ? '제품 정보' : isBeauty ? '샵 정보' : isStudy ? '매장 정보' : isSpace ? '지점 정보' : '가게 정보';
  if (els.menuTitle) els.menuTitle.textContent = isBeauty ? '시술 메뉴·가격' : isStudy ? '음료·이용권 가격' : '메뉴·가격';
  // 뷰티·스터디는 같은 체크리스트 박스(항목·용어만 종류별)
  if (els.beautyFields) els.beautyFields.hidden = !(isBeauty || isStudy);
  if (isBeauty || isStudy) { renderBeautyChecklist(); renderBeautyTerms(); }
  // 맛 표현 사전은 맛집·장소 글 전용
  if (els.tasteTermsBox) els.tasteTermsBox.hidden = isProduct || isSpace || isBeauty || isStudy;
  if (els.userBody) {
    if (!els.userBody.dataset.phPlace) els.userBody.dataset.phPlace = els.userBody.placeholder;
    els.userBody.placeholder = isSpace
      ? '그날 있었던 일을 자유롭게 적으세요. 뭘 적을지 모르겠으면 위 스팟트너 조건의 "현장 체크리스트"만 채워도 돼요(둘 다 쓰면 합쳐서 반영). AI는 이 내용만 각색합니다.'
      : isStudy
      ? '그날 무슨 공부·작업을 몇 시간 했는지, 앉은 자리·콘센트·소음·눈치가 어땠는지 자유롭게 적으세요. 위 "현장 체크리스트"만 채워도 돼요(둘 다 쓰면 합쳐서 반영). AI는 이 내용만 각색하고 숫자를 지어내지 않아요.'
      : isBeauty
      ? '시술 전 상태, 상담에서 들은 말, 받는 동안 느낌, 끝나고 달라진 점을 자유롭게 적으세요. 위 "시술 체크리스트"만 채워도 돼요(둘 다 쓰면 합쳐서 반영). AI는 이 내용만 각색하고 효과를 지어내지 않아요.'
      : els.userBody.dataset.phPlace;
  }
  // 가게 기본정보(영업시간·주차 등)는 장소 글 전용
  if (els.placeInfoBox) els.placeInfoBox.hidden = isProduct;
  // 메뉴·가격표도 장소 글 전용(제품은 제품 정보 칸이 따로 있다)
  if (els.menuBox) els.menuBox.hidden = isProduct || isSpace;
  // 가게 정보 칸 안내 — 유형별로(플레이스 정보를 그대로 붙여넣어도 된다)
  if (els.placeInfo) {
    els.placeInfo.placeholder = isSpace
      ? '지점 주소·운영시간·좌석 구성·시설(폰부스·회의실·음료)·주차를 한 줄에 하나씩 적거나, 지점 페이지·플레이스 내용을 그대로 붙여넣으세요.'
      : isStudy
      ? '주소·영업시간·좌석·콘센트·주차를 한 줄에 하나씩 적거나, 네이버 플레이스 내용을 그대로 붙여넣으세요.\n주소 서울 마포구 ○○로 00\n영업시간 매일 09:00 - 23:00\n교통 합정역 8번 출구 도보 3분'
      : isBeauty
      ? '주소·영업시간·예약 방법·주차를 한 줄에 하나씩 적거나, 네이버 플레이스·예약 페이지 내용을 그대로 붙여넣으세요.\n주소 서울 마포구 ○○로 00\n영업시간 화~일 11:00 - 21:00 (월 휴무)\n예약 네이버 예약'
      : '한 줄에 하나씩 적거나, 네이버 플레이스 내용을 그대로 붙여넣으세요(광고·버튼 글자는 AI가 걸러요).\n영업시간 매일 10:30 - 20:00\n휴무 매주 월요일\n주차 건물 1층 무료\n주소 서울 용산구 ○○로 00\n교통 신용산역 2번 출구 도보 5분';
  }
}
els.contentKind?.addEventListener('change', () => { applyContentKind(); persistForAnalysisDebounced(); });

// 콘텐츠 유형 — 긴 드롭다운 대신 큰 분류 버튼 + 세부 종류 버튼. 값은 숨긴 select(#content-kind)에 둔다.
const KIND_GROUPS = [
  { key: 'place', label: '맛집·장소', subs: [['place', '맛집·장소']] },
  { key: 'beauty', label: '뷰티', subs: [['beauty-esthetic', '에스테틱'], ['beauty-headspa', '헤드스파'], ['beauty-hair', '헤어'], ['beauty-lash', '속눈썹펌'], ['beauty-nail', '네일']] },
  { key: 'study', label: '스터디', subs: [['study-cafe', '카공 카페'], ['study-studycafe', '스터디카페']] },
  { key: 'product', label: '제품', subs: [['product-review', '리뷰 (1개)'], ['product-compare', '비교 (2~3개)'], ['product-roundup', '추천 TOP N']] },
  { key: 'spotner', label: '스팟트너', subs: [['spotner', '파이브스팟 스팟트너']] },
];
const kindGroupOf = (v) => KIND_GROUPS.find((g) => g.subs.some(([sv]) => sv === v)) || KIND_GROUPS[0];
const lastSubOf = {};   // 분류를 오가도 마지막에 고른 세부 종류로 돌아온다
function setContentKind(v) {
  if (!els.contentKind || els.contentKind.value === v) return;
  els.contentKind.value = v;
  els.contentKind.dispatchEvent(new Event('change', { bubbles: true }));
}
function renderKindPills() {
  if (!els.kindGroups) return;
  const v = els.contentKind?.value || 'place';
  const g = kindGroupOf(v);
  lastSubOf[g.key] = v;
  els.kindGroups.innerHTML = KIND_GROUPS.map((x) =>
    `<button type="button" data-kind-group="${x.key}" class="${x.key === g.key ? 'on' : ''}">${escapeHtml(x.label)}</button>`).join('');
  if (els.kindSubs) {
    els.kindSubs.hidden = g.subs.length < 2;
    els.kindSubs.innerHTML = g.subs.length < 2 ? '' : g.subs.map(([sv, label]) =>
      `<button type="button" data-kind-sub="${sv}" class="${sv === v ? 'on' : ''}">${escapeHtml(label)}</button>`).join('');
  }
}
els.kindGroups?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-kind-group]');
  if (!b) return;
  const g = KIND_GROUPS.find((x) => x.key === b.dataset.kindGroup);
  setContentKind(lastSubOf[g.key] || g.subs[0][0]);
});
els.kindSubs?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-kind-sub]');
  if (b) setContentKind(b.dataset.kindSub);
});
renderKindPills();

// ── 스팟트너 조건 ──────────────────────────────────────────────
// 쿠폰 코드·링크·혜택·안내 문구는 글마다 같으니 한 번 고치면 기억해 둔다(SPOTNER_KEEP_KEY).
// 지점명·이용 상황은 글마다 달라서 초안 입력에만 저장한다.
const SPOTNER_KEEP_FIELDS = { couponCode: 'sptCode', eventLink: 'sptEventLink', personalLink: 'sptPersonalLink', benefits: 'sptBenefits', notice: 'sptNotice', prevTitles: 'sptPrev' };

function fillSpotnerKeep(v) {
  for (const [k, el] of Object.entries(SPOTNER_KEEP_FIELDS)) if (els[el]) els[el].value = v[k] ?? SPOTNER_DEFAULTS[k];
}
async function loadSpotnerKeep() {
  let saved = {};
  try { saved = (await chrome.storage.local.get(SPOTNER_KEEP_KEY))[SPOTNER_KEEP_KEY] || {}; } catch (_) {}
  fillSpotnerKeep({ ...SPOTNER_DEFAULTS, ...saved });
}
function saveSpotnerKeep() {
  const v = {};
  for (const [k, el] of Object.entries(SPOTNER_KEEP_FIELDS)) v[k] = els[el]?.value ?? '';
  try { chrome.storage.local.set({ [SPOTNER_KEEP_KEY]: v }); } catch (_) {}
}
for (const el of Object.values(SPOTNER_KEEP_FIELDS)) {
  els[el]?.addEventListener('input', () => { saveSpotnerKeep(); persistForAnalysisDebounced(); });
}
els.sptBranch?.addEventListener('input', persistForAnalysisDebounced);
els.sptUseCase?.addEventListener('change', persistForAnalysisDebounced);
els.sptReset?.addEventListener('click', async () => {
  if (!(await confirmDialog('쿠폰 코드·링크·혜택·안내 문구를 기본값으로 되돌릴까요? (이미 쓴 글 제목 목록은 유지)', { okText: '되돌리기' }))) return;
  fillSpotnerKeep({ ...SPOTNER_DEFAULTS, prevTitles: els.sptPrev?.value || '' });
  saveSpotnerKeep();
});

// 현장 체크리스트 — 수기에 뭘 적어야 할지 모를 때 항목별로 짧게 받는다.
// 체크+메모한 항목만 "[현장 체크리스트 메모]"로 수기 뒤에 붙여 프롬프트에 넣는다(사실 베이스).
const SPOTNER_CHECKLIST = [
  { key: 'when', label: '언제·몇 시간 있었나', ph: '예: 화요일 10시~16시, 6시간' },
  { key: 'why', label: '왜 갔나·그날 할 일', ph: '예: 재택하다 집중 안 돼서, 제안서 마감' },
  { key: 'way', label: '가는 길·역 도보', ph: '예: 강남역 11번 출구 도보 4분, 건물 3층' },
  { key: 'checkin', label: '입구·입장 방식', ph: '예: 앱 QR 찍고 입장, 안내 데스크 없음' },
  { key: 'seat', label: '앉은 자리', ph: '예: 창가 1인석 → 오후엔 집중석으로 옮김' },
  { key: 'desk', label: '의자·책상·조명', ph: '예: 의자 등받이 좋음, 책상 넓어서 노트북+모니터 OK' },
  { key: 'noise', label: '소음·사람 수', ph: '예: 오전 5명쯤, 점심 지나 반 정도 참, 키보드 소리 정도' },
  { key: 'power', label: '콘센트·와이파이', ph: '예: 자리마다 콘센트 2구, 와이파이 끊김 없었음' },
  { key: 'call', label: '통화·미팅 (폰부스·회의실)', ph: '예: 폰부스 2개, 30분 통화, 대기 없음' },
  { key: 'drink', label: '음료·간식', ph: '예: 커피머신 무료, 아메리카노 두 잔' },
  { key: 'etc', label: '화장실·락커·프린터 등', ph: '예: 층 안에 화장실, 프린터 있음(유료 여부 모름)' },
  { key: 'food', label: '점심·주변', ph: '예: 1층 김밥집에서 포장해 라운지에서 먹음' },
  { key: 'compare', label: '카페·스터디카페와 비교', ph: '예: 카페는 콘센트 자리 눈치, 여긴 음료값 안 듦' },
  { key: 'done', label: '끝낸 일', ph: '예: 제안서 12장 마무리, 메일 30통' },
  { key: 'staff', label: '직원·매니저가 한 말', ph: '예: "폰부스는 예약 없이 쓰시면 돼요"' },
  { key: 'bad', label: '아쉬운 점 (1개 이상)', ph: '예: 오후 창가 햇빛 강함, 블라인드 자리 경쟁' },
  { key: 'next', label: '다음엔·누구한테 맞을지', ph: '예: 주말 오전에 또, 노트북 하나로 일하는 프리랜서' },
];
const SPOTNER_FOCUS = {
  allday: ['when', 'desk', 'food', 'bad'],
  meeting: ['way', 'call', 'checkin', 'bad'],
  night: ['when', 'noise', 'next', 'bad'],
  study: ['compare', 'power', 'drink', 'bad'],
  focus: ['seat', 'noise', 'done', 'bad'],
};
let spotnerChecklist = {};   // { key: { on: bool, note: string } }

function renderSpotnerChecklist() {
  if (!els.sptChecklist) return;
  const focus = new Set(SPOTNER_FOCUS[els.sptUseCase?.value] || []);
  els.sptChecklist.innerHTML = SPOTNER_CHECKLIST.map((it) => {
    const st = spotnerChecklist[it.key] || {};
    return `<div style="margin-bottom:4px;">
      <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;">
        <input type="checkbox" class="spt-chk" data-key="${it.key}" style="width:auto;" ${st.on ? 'checked' : ''} />
        <span>${focus.has(it.key) ? '<b style="color:#c2410c;">★</b> ' : ''}${escapeHtml(it.label)}</span>
      </label>
      <input type="text" class="spt-note" data-key="${it.key}" value="${escapeHtml(st.note || '')}" placeholder="${escapeHtml(it.ph)}"
        style="width:100%;box-sizing:border-box;margin:2px 0 4px 22px;width:calc(100% - 22px);${st.on ? '' : 'display:none;'}" />
    </div>`;
  }).join('');
  updateSpotnerCheckCount();
}
function updateSpotnerCheckCount() {
  if (!els.sptCheckCount) return;
  const n = SPOTNER_CHECKLIST.filter((it) => spotnerChecklist[it.key]?.on && (spotnerChecklist[it.key].note || '').trim()).length;
  els.sptCheckCount.textContent = n ? `— ${n}개 적음` : '';
}
els.sptChecklist?.addEventListener('change', (e) => {
  const cb = e.target.closest('.spt-chk');
  if (!cb) return;
  const k = cb.dataset.key;
  spotnerChecklist[k] = { ...(spotnerChecklist[k] || {}), on: cb.checked };
  const note = els.sptChecklist.querySelector(`.spt-note[data-key="${k}"]`);
  if (note) { note.style.display = cb.checked ? '' : 'none'; if (cb.checked) note.focus(); }
  updateSpotnerCheckCount();
  persistForAnalysisDebounced();
});
els.sptChecklist?.addEventListener('input', (e) => {
  const inp = e.target.closest('.spt-note');
  if (!inp) return;
  spotnerChecklist[inp.dataset.key] = { on: true, note: inp.value };
  updateSpotnerCheckCount();
  persistForAnalysisDebounced();
});
els.sptUseCase?.addEventListener('change', renderSpotnerChecklist);

// 체크+메모한 항목 → 수기에 붙일 텍스트. 스팟트너 유형이 아니면 빈 문자열.
function spotnerChecklistText() {
  if (parseContentKind(els.contentKind?.value).kind !== 'space') return '';
  const lines = SPOTNER_CHECKLIST
    .filter((it) => spotnerChecklist[it.key]?.on && (spotnerChecklist[it.key].note || '').trim())
    .map((it) => `- ${it.label} : ${spotnerChecklist[it.key].note.trim()}`);
  return lines.length ? `[현장 체크리스트 메모 — 하레가 직접 겪은 사실]\n${lines.join('\n')}` : '';
}

// ── 뷰티 시술 체크리스트 ──────────────────────────────────────
// 공통 항목 + 시술별 항목. 체크+메모한 것만 "[시술 체크리스트 메모]"로 수기 뒤에 붙는다(사실 베이스).
const BEAUTY_CHECKLIST_COMMON = [
  { key: 'why', label: '왜 받으러 갔나·시술 전 상태', ph: '예: 펌 풀리고 끝이 다 갈라짐, 3개월 만' },
  { key: 'menu', label: '받은 시술·가격', ph: '예: 레이어드컷+셋팅펌 15만원(기장 추가 2만원)' },
  { key: 'time', label: '언제·소요 시간', ph: '예: 토요일 11시, 2시간 30분' },
  { key: 'way', label: '가는 길·역 도보·주차', ph: '예: 합정역 7번 출구 도보 3분, 건물 주차 1시간' },
  { key: 'booking', label: '예약 방법', ph: '예: 네이버 예약, 주말은 일주일 전 마감' },
  { key: 'consult', label: '상담에서 들은 말', ph: '예: "끝은 잘라내야 컬이 살아요"' },
  { key: 'process', label: '시술 순서·과정', ph: '예: 샴푸 → 커트 → 약 바르고 20분 → 클리닉' },
  { key: 'after', label: '끝나고 직후', ph: '예: 거울 보니 앞머리 쪽 볼륨이 생김' },
  { key: 'later', label: '며칠 뒤·유지', ph: '예: 3일 뒤 직접 말려도 컬 남음' },
  { key: 'tip', label: '관리 팁·주의사항 (들은 것)', ph: '예: 이틀은 머리 감지 말기' },
  { key: 'bad', label: '아쉬운 점 (1개 이상)', ph: '예: 대기 20분, 추가 요금 현장에서 안내' },
  { key: 'next', label: '다음엔·누구한테 맞을지', ph: '예: 두 달 뒤 뿌리펌, 손상모인 사람' },
];
const BEAUTY_CHECKLIST_EXTRA = {
  esthetic: [
    { key: 'skin', label: '피부 타입·고민', ph: '예: 건성, 환절기 볼 당김, 턱 트러블' },
    { key: 'pain', label: '압출·아픔 정도', ph: '예: 압출 5분, 코 옆만 따끔' },
    { key: 'upsell', label: '회원권·제품 권유 여부', ph: '예: 끝나고 10회권 안내만, 강요 없음' },
    { key: 'room', label: '룸·샤워·파우더룸', ph: '예: 1인 룸, 파우더룸에 드라이기·기초 있음' },
  ],
  headspa: [
    { key: 'scalp', label: '두피 진단 결과', ph: '예: 카메라로 보니 정수리 각질, 열 많음' },
    { key: 'pressure', label: '마사지 강도·시원했던 부위', ph: '예: 목덜미 셌음, 강도 조절 물어봐 줌' },
    { key: 'dry', label: '드라이·머리 마무리', ph: '예: 끝나고 드라이까지, 고데기는 없음' },
    { key: 'room', label: '룸 구성 (1인실·커플룸)', ph: '예: 커플룸, 조명 어둡게, 음악' },
  ],
  hair: [
    { key: 'style', label: '원하던 스타일·참고 사진', ph: '예: 어깨 기장 허쉬컷 사진 보여줌' },
    { key: 'designer', label: '담당 디자이너', ph: '예: OO 실장님 (원장 아님)' },
    { key: 'damage', label: '손상·약제 냄새·두피 따가움', ph: '예: 약 냄새 거의 없음, 두피 안 따가움' },
    { key: 'athome', label: '집에서 직접 감고 말렸을 때', ph: '예: 드라이만 해도 끝 C컬 나옴' },
  ],
  lash: [
    { key: 'curl', label: '컬 크기·모양 선택', ph: '예: 자연스러운 J컬, 롯드 M사이즈' },
    { key: 'sting', label: '따가움·렌즈', ph: '예: 렌즈 빼고 함, 중간에 살짝 시큰' },
    { key: 'compare', label: '뷰러·연장과 비교', ph: '예: 매일 뷰러 하던 5분이 없어짐' },
  ],
  nail: [
    { key: 'nailstate', label: '손톱 상태·길이', ph: '예: 손톱 얇고 끝이 잘 갈라짐, 짧게 유지' },
    { key: 'design', label: '디자인 고른 방식', ph: '예: 이달의 아트 샘플판에서 자석젤 골라 약지만 포인트' },
    { key: 'cuticle', label: '큐티클·쉐입', ph: '예: 큐티클 니퍼로 정리, 라운드 쉐입' },
  ],
};
// 공통 항목의 입력 예시 — 종류마다 다르게(에스테틱 칸에 펌·커트 예시가 뜨지 않게).
const BEAUTY_COMMON_PH = {
  esthetic: {
    why: '예: 환절기라 볼이 당기고 턱에 트러블 2~3개',
    menu: '예: 수분 집중관리 60분, 첫 방문가 59,000원',
    time: '예: 평일 저녁 7시, 상담 포함 80분',
    way: '예: 망원역 2번 출구 도보 5분, 근처 공영주차장',
    booking: '예: 네이버 예약, 첫 방문 이벤트로 예약',
    consult: '예: "볼은 건조한데 T존은 유분이 많은 복합성이에요"',
    process: '예: 클렌징 → 각질 정리 → 압출 → 진정팩 → 마사지',
    after: '예: 거울 보니 볼 붉은기 가라앉음, 화장 안 하고 귀가',
    later: '예: 다음 날 아침 세안 후에도 당김 덜함',
    tip: '예: 오늘 밤은 각질제거 제품 쓰지 말기',
    bad: '예: 압출할 때 코 옆 따끔, 끝나고 10회권 안내',
    next: '예: 한 달 뒤 한 번 더, 건성인데 트러블 고민인 사람',
  },
  headspa: {
    why: '예: 두피에 열이 많고 목·어깨가 계속 뻐근함',
    menu: '예: 시그니처 헤드스파 60분 88,000원',
    time: '예: 일요일 오후 3시, 70분',
    way: '예: 홍대입구역 9번 출구 도보 4분, 주차 불가',
    booking: '예: 네이버 예약, 주말은 3일 전 마감',
    consult: '예: "정수리 쪽에 각질이 쌓여 있어요"',
    process: '예: 두피 진단 → 스케일링 → 샴푸 → 지압 마사지 → 목·어깨',
    after: '예: 두피가 화하고 머리가 가벼운 느낌',
    later: '예: 그날 밤 평소보다 일찍 잠듦',
    tip: '예: 샴푸는 밤에, 두피까지 완전히 말리기',
    bad: '예: 드라이만 해주고 스타일링은 없음',
    next: '예: 마감 끝난 주에 또, 목 뻐근한 사무직',
  },
  hair: {
    why: '예: 펌 풀리고 끝이 다 갈라짐, 3개월 만',
    menu: '예: 레이어드컷+셋팅펌 15만원(기장 추가 2만원)',
    time: '예: 토요일 11시, 2시간 30분',
    way: '예: 합정역 7번 출구 도보 3분, 건물 주차 1시간',
    booking: '예: 네이버 예약, 주말은 일주일 전 마감',
    consult: '예: "끝은 잘라내야 컬이 살아요"',
    process: '예: 샴푸 → 커트 → 약 바르고 20분 → 클리닉',
    after: '예: 거울 보니 앞머리 쪽 볼륨이 생김',
    later: '예: 3일 뒤 직접 말려도 컬 남음',
    tip: '예: 이틀은 머리 감지 말기',
    bad: '예: 대기 20분, 추가 요금 현장에서 안내',
    next: '예: 두 달 뒤 뿌리펌, 손상모인 사람',
  },
  nail: {
    why: '예: 지난 젤 3주 지나 들뜨고 뿌리 자라남',
    menu: '예: 이달의 아트 65,000원(기존 젤 제거 포함)',
    time: '예: 금요일 퇴근 후 7시, 1시간 40분',
    way: '예: 합정역 3번 출구 도보 4분, 2층 1인 샵',
    booking: '예: 인스타 DM 예약, 주말은 2주 전 마감',
    consult: '예: "손톱이 얇아서 길이는 이 정도가 안 깨져요"',
    process: '예: 젤 제거 → 큐티클 정리 → 쉐입 → 베이스 → 컬러 2번 → 아트 → 탑',
    after: '예: 손 씻어도 광 그대로, 자석젤이 빛 받을 때마다 움직임',
    later: '예: 3주째 들뜸 없음, 뿌리만 자라남',
    tip: '예: 하루 이틀은 뜨거운 물 오래 담그지 말기',
    bad: '예: 아트 추가 요금 현장에서 안내, 2시간 가까이 걸림',
    next: '예: 4주 뒤 패디도 같이, 손톱 얇은 사람',
  },
  lash: {
    why: '예: 속눈썹이 처져서 매일 아침 뷰러 5분',
    menu: '예: 속눈썹펌+영양 코팅 45,000원',
    time: '예: 평일 점심, 40분',
    way: '예: 신촌역 3번 출구 도보 2분, 1인 샵',
    booking: '예: 카카오톡 채널로 예약',
    consult: '예: "속눈썹이 짧은 편이라 S사이즈 롯드가 맞아요"',
    process: '예: 클렌징 → 롯드 고정 → 1제 10분 → 2제 → 영양 코팅',
    after: '예: 뷰러 안 해도 속눈썹이 올라가 있음',
    later: '예: 3주째 컬 유지, 끝쪽만 살짝 풀림',
    tip: '예: 24시간 세안·마스카라 피하기',
    bad: '예: 중간에 한쪽 눈 살짝 시큰',
    next: '예: 5~6주 뒤 리터치, 렌즈 끼는 사람도 OK',
  },
};
const BEAUTY_FOCUS = {
  esthetic: ['skin', 'process', 'after', 'bad'],
  headspa: ['scalp', 'pressure', 'after', 'bad'],
  hair: ['style', 'consult', 'athome', 'bad'],
  lash: ['curl', 'sting', 'later', 'bad'],
  nail: ['design', 'cuticle', 'later', 'bad'],
};

// 용어 사전 — 수기·체크리스트 쓸 때 단어가 안 떠오르면 눌러서 넣는다(프롬프트엔 안 넣음: 안 받은 시술을 지어낼까 봐).
const BEAUTY_TERMS = {
  esthetic: {
    '부위': ['데콜테', '페이스라인', '턱선', '광대', '헤어라인', '목', '승모근', '어깨', '겨드랑이 림프', '등', '눈가', '이마'],
    '관리 단계': ['딥클렌징', '스크럽', '필링', '각질 정리', '스케일링', '압출', '블랙헤드', '화이트헤드', '피지 정리', '앰플', '진정팩', '모델링팩', '고무팩', '시트 마스크', '림프 마사지', '경락', '괄사', '스톤 마사지', '아로마 오일', '핫타올', '쿨링'],
    '기기·관리명': ['아쿠아필', '초음파', '갈바닉', '고주파 관리', '크라이오(냉각)', 'LED 관리', '수분관리', '진정관리', '탄력관리', '여드름 관리', '미백관리', '림프 순환관리'],
    '피부 상태': ['건성', '지성', '복합성', '수부지', '민감성', '속건조', '유수분 밸런스', '모공', '피지', '각질', '붉은기', '홍조', '트러블', '좁쌀', '피부결', '톤', '탄력', '부기'],
    '체감': ['당김이 덜함', '화끈거림', '따끔', '개운함', '촉촉함', '쫀쫀함', '매끈함', '부기 빠짐', '화장 잘 먹음'],
    '샵·이용': ['첫 방문가', '체험가', '회원권', '패키지', '10회권', '1인 룸', '베드', '가운', '샤워실', '파우더룸', '상담지', '피부 진단기'],
  },
  headspa: {
    '진단·두피': ['두피 진단', '두피 카메라', '마이크로스코프', '두피 타입', '지성 두피', '건성 두피', '민감성 두피', '각질', '피지', '열감', '붉은기', '모공 막힘', '정수리'],
    '코스 단계': ['두피 스케일링', '탄산 샴푸', '프리 샴푸', '스팀', '두피 팩', '앰플', '토닉', '트리트먼트', '헤어 팩', '핫타올', '아로마 오일', '지압', '경혈', '림프 마사지'],
    '부위': ['정수리', '관자놀이', '후두부', '목덜미', '승모근', '어깨', '데콜테', '귀 주변', '이마', '눈썹뼈'],
    '체감': ['두피가 화함', '시원함', '개운함', '가벼움', '뻐근함이 풀림', '압이 셈', '잠이 듦', '노곤함'],
    '마무리·룸': ['드라이', '블로우드라이', '스타일링', '고데기', '1인실', '커플룸', '샴푸 베드', '수면 가능', '조명', '음악', '차 서비스'],
  },
  hair: {
    '커트': ['레이어드컷', '허쉬컷', '태슬컷', '히메컷', '보브컷', '단발', '중단발', '장발', '숱치기', '질감', '끝선', '앞머리', '시스루뱅', '사이드뱅', '가르마', '얼굴선'],
    '펌': ['셋팅펌', '디지털펌', '볼륨매직', '매직', '뿌리펌', '다운펌', '히피펌', '빌드펌', '엘리자벳펌', 'C컬', 'S컬', '굵은 웨이브', '롯드', '열펌', '일반펌'],
    '염색': ['뿌리염색', '전체염색', '탈색', '브릿지', '옴브레', '발레아쥬', '애쉬', '톤다운', '새치 커버', '보색', '밝기(레벨)', '물 빠짐'],
    '케어·모발': ['클리닉', '단백질 클리닉', '열처리', '손상모', '곱슬', '반곱슬', '부스스함', '끝 갈라짐', '정전기', '숱 많음', '숱 적음', '두피 따가움', '약제 냄새'],
    '샵·마무리': ['디자이너', '실장님', '원장님', '기장 추가', '상담', '참고 사진', '드라이', '아이롱', '고데기', '에센스', '홈케어 손질법'],
  },
  lash: {
    '시술': ['속눈썹펌', '래쉬리프트', '하단펌(언더펌)', '속눈썹 연장', '가닥 연장', '눈썹펌(브로우 리프트)', '리터치'],
    '과정·재료': ['클렌징', '아이패치', '롯드', 'S사이즈', 'M사이즈', 'L사이즈', '글루', '1제', '2제', '방치 시간', '영양 코팅', '케라틴', '세럼'],
    '컬·모양': ['J컬', 'C컬', 'L컬', '자연스러운 컬', '바짝 올린 컬', '끝 컬', '뿌리 볼륨'],
    '상태·체감': ['처진 속눈썹', '짧은 속눈썹', '숱 적음', '눈이 시큰', '따가움', '렌즈', '눈물', '뷰러 안 해도 됨', '마스카라 안 해도 됨'],
    '유지·관리': ['유지 기간', '컬 풀림', '24시간 물 금지', '세안 주의', '마스카라 금지', '오일 클렌저 주의', '리터치 주기'],
  },
  nail: {
    '케어': ['큐티클 정리', '큐티클 제거', '큐티클 푸셔', '니퍼', '쉐입', '파일링', '버핑', '손 각질', '핸드 케어', '거스러미', '손톱 길이 정리'],
    '쉐입': ['라운드', '오벌', '스퀘어', '스퀘어 오프', '아몬드', '코핀(발레리나)'],
    '시술': ['젤네일', '원컬러', '그라데이션', '프렌치', '자석젤', '캣아이', '시럽네일', '글리터', '파츠', '스톤', '아트', '이달의 아트', '포인트 아트', '연장', '팁 연장', '젤 연장', '오프(제거)', '페디큐어', '풋케어', '각질 케어'],
    '재료·과정': ['베이스젤', '컬러젤', '탑젤', '매트탑', '경화', '젤 램프', '프라이머', '두 번 바르기', '샘플판', '컬러칩'],
    '상태·유지': ['얇은 손톱', '잘 깨지는 손톱', '들뜸', '깨짐', '뿌리 자람', '유지 기간', '광 유지', '물 닿음 주의', '연장 길이'],
  },
};
let beautyTermTarget = null;   // 마지막으로 쓰던 입력칸(체크리스트 메모·본문)
els.userBody?.addEventListener('focus', () => { beautyTermTarget = els.userBody; });
els.beautyChecklist?.addEventListener('focusin', (e) => { if (e.target.closest('.bty-note')) beautyTermTarget = e.target; });
function renderBeautyTerms() {
  const c = currentCheck();
  if (els.beautyTerms && c) renderTermChips(els.beautyTerms, c.cfg.terms[c.mode] || {}, 'bty-term');
}
els.beautyTerms?.addEventListener('mousedown', (e) => { if (e.target.closest('.bty-term')) e.preventDefault(); });  // 입력칸 포커스 유지
// 커서 자리에 단어 끼워 넣기(앞뒤 띄어쓰기 맞춤) — 뷰티 용어·맛 표현 사전 공용.
function insertTermAtCursor(el, term) {
  const v = el.value;
  const start = el.selectionStart ?? v.length, end = el.selectionEnd ?? v.length;
  const before = v.slice(0, start), after = v.slice(end);
  const ins = (before && !/[\s(]$/.test(before) ? ' ' : '') + term + (after && !/^[\s,.)]/.test(after) ? ' ' : '');
  el.value = before + ins + after;
  const pos = (before + ins).length;
  el.focus();
  try { el.setSelectionRange(pos, pos); } catch (_) {}
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
function renderTermChips(container, groups, cls) {
  container.innerHTML = Object.entries(groups).map(([g, words]) => `
    <div style="margin-bottom:6px;">
      <div style="font-size:11px;color:#71717a;margin-bottom:2px;">${escapeHtml(g)}</div>
      <div style="display:flex;flex-wrap:wrap;gap:4px;">${words.map((w) =>
        `<button type="button" class="${cls}" data-term="${escapeHtml(w)}" style="font-size:11px;padding:2px 7px;border:1px solid #e4e4e7;border-radius:10px;background:#fff;cursor:pointer;">${escapeHtml(w)}</button>`).join('')}</div>
    </div>`).join('');
}
els.beautyTerms?.addEventListener('click', (e) => {
  const btn = e.target.closest('.bty-term');
  if (!btn) return;
  const el = (beautyTermTarget && document.contains(beautyTermTarget) && beautyTermTarget.offsetParent !== null) ? beautyTermTarget : els.userBody;
  if (el) insertTermAtCursor(el, btn.dataset.term);
});

// 맛 표현 사전 — 추상 극찬 대신 식감·간·온도·향 같은 구체 단어. 프롬프트엔 안 넣는다(안 먹은 맛을 지어낼까 봐).
// [검색 누락 방지] 클리셰(살살 녹는·꿀맛·환상의 조합 등)는 여기 넣지 말 것.
const TASTE_TERMS = {
  '식감': ['쫄깃', '꼬들꼬들', '탱글', '아삭', '사각', '바삭', '파삭', '눅진', '촉촉', '부들부들', '보들보들', '몽글몽글', '꾸덕', '쫀득', '찰기', '퍽퍽하지 않음', '결대로 찢어짐', '씹는 맛', '알이 톡톡', '포슬포슬', '서걱'],
  '간·맛': ['간이 세지 않음', '슴슴', '심심', '짭짤', '짜지 않음', '달큰', '단짠', '새콤', '시큼', '쌉싸름', '감칠맛', '고소', '칼칼', '얼큰', '매콤', '알싸', '맵기 조절', '불맛', '훈연향', '감칠맛 도는 국물'],
  '국물·소스': ['진한 국물', '맑은 국물', '뽀얀 국물', '걸쭉', '묽은', '자작한', '졸여진', '소스가 넉넉', '양념이 배어', '찍어 먹는 소스', '겉절이 양념'],
  '온도·향': ['뜨끈', '김이 오름', '미지근', '차가운', '살얼음', '향이 먼저 올라옴', '버터 향', '참기름 향', '불향', '허브 향', '숯향', '은은한 향', '비린내 없음', '잡내 없음'],
  '고기·해산물': ['육즙', '기름기', '비계', '살코기', '마블링', '두툼', '얇게 저민', '겉바속촉', '겉면 시어링', '미디엄', '잡내 없음', '신선한 회', '숙성회', '탱탱한 살', '껍질째'],
  '면·밥·빵': ['면발', '탱탱한 면', '퍼지지 않음', '꼬들한 면', '수타', '고슬고슬', '찰진 밥', '누룽지', '솥밥', '겉은 바삭 속은 쫄깃', '버터 향 적고 담백', '크럼', '결이 살아 있는'],
  '디저트·음료': ['크림이 가벼움', '달지 않음', '산미', '고소한 원두', '바디감', '쌉쌀', '우유 맛 진함', '꾸덕한 치즈', '촉촉한 시트', '바삭한 크러스트'],
  '양·구성': ['양 넉넉', '1인분 충분', '둘이 나눠 먹기 좋음', '반찬 리필', '셀프바', '곁들임', '구성이 알참', '추가 주문', '남겨서 포장'],
  '비교·한 줄': ['생각보다', '예상과 달리', '다음엔 ~로 시킬 것', '또 시킬 메뉴', '하나 더 시킴', '밥 한 공기 추가', '술안주로', '해장으로', '마지막까지 안 질림'],
};
function renderTasteTerms() {
  if (els.tasteTerms && !els.tasteTerms.childElementCount) renderTermChips(els.tasteTerms, TASTE_TERMS, 'taste-term');
}
els.tasteTermsBox?.addEventListener('toggle', renderTasteTerms);
els.tasteTerms?.addEventListener('mousedown', (e) => { if (e.target.closest('.taste-term')) e.preventDefault(); });
els.tasteTerms?.addEventListener('click', (e) => {
  const btn = e.target.closest('.taste-term');
  if (btn && els.userBody) insertTermAtCursor(els.userBody, btn.dataset.term);
});
// ── 스터디(카공·스터디카페) 체크리스트·용어 ─────────────────────────
const STUDY_CHECKLIST_COMMON = [
  { key: 'why', label: '왜 갔나·그날 할 공부', ph: '예: 자격증 시험 D-10, 집에선 집중이 안 돼서' },
  { key: 'when', label: '언제·몇 시간', ph: '예: 토요일 10시~15시, 5시간' },
  { key: 'way', label: '가는 길·역 도보·주차', ph: '예: 합정역 8번 출구 도보 3분, 주차 불가' },
  { key: 'price', label: '가격 (음료·이용권)', ph: '예: 아메리카노 4,500원' },
  { key: 'seat', label: '앉은 자리', ph: '예: 콘센트 있는 창가 바 테이블' },
  { key: 'power', label: '콘센트·와이파이', ph: '예: 바 테이블 쪽 콘센트 6개, 와이파이 끊김 없음' },
  { key: 'noise', label: '소음·사람 수', ph: '예: 오전 4팀, 점심 지나 만석, 음악 작음' },
  { key: 'desk', label: '책상·의자·조명', ph: '예: 테이블 넓어 노트북+책 OK, 의자 등받이 없음' },
  { key: 'stay', label: '시간 제한·눈치', ph: '예: 시간 제한 안내 없음, 3시간째 음료 하나 더 시킴' },
  { key: 'etc', label: '화장실·냉난방·편의', ph: '예: 화장실 건물 2층, 에어컨 세서 겉옷 필요' },
  { key: 'done', label: '끝낸 공부·작업', ph: '예: 인강 4강, 기출 2회분' },
  { key: 'staff', label: '직원이 한 말', ph: '예: "2층이 좀 더 조용해요"' },
  { key: 'bad', label: '아쉬운 점 (1개 이상)', ph: '예: 오후엔 대화 소리 커짐, 콘센트 자리 경쟁' },
  { key: 'next', label: '다음엔·누구한테 맞을지', ph: '예: 평일 오전에 또, 노트북 작업하는 프리랜서' },
];
const STUDY_CHECKLIST_EXTRA = {
  cafe: [
    { key: 'menu', label: '시킨 음료·디저트', ph: '예: 아메리카노 → 2시간 뒤 라떼 추가' },
    { key: 'rule', label: '카공 안내·분위기', ph: '예: "노트북 이용 2시간" 안내문, 카공하는 사람 절반' },
  ],
  studycafe: [
    { key: 'ticket', label: '이용권 종류', ph: '예: 시간권 4시간 6,000원, 4주 정기권도 있음' },
    { key: 'zone', label: '좌석 존 구성', ph: '예: 1인실 12석, 노트북존, 스터디룸 2개' },
    { key: 'entry', label: '입장 방식', ph: '예: 키오스크에서 결제 후 QR 입장' },
    { key: 'free', label: '무료 음료·프린터·사물함', ph: '예: 커피머신 무료, 프린터 장당 100원' },
  ],
};
const STUDY_COMMON_PH = {
  studycafe: {
    price: '예: 2시간 3,000원, 4시간 6,000원',
    seat: '예: 칸막이 1인석 → 키보드 써야 해서 노트북존으로 옮김',
    noise: '예: 평일 오후 절반, 키보드 소리는 노트북존만',
    stay: '예: 시간권 끝나기 10분 전 알림',
  },
};
const STUDY_FOCUS = {
  cafe: ['power', 'stay', 'noise', 'bad'],
  studycafe: ['ticket', 'zone', 'noise', 'bad'],
};
const STUDY_TERMS = {
  cafe: {
    '좌석': ['콘센트석', '바 테이블', '창가석', '1인석', '2인 테이블', '4인 테이블', '소파석', '단체석', '높은 의자', '등받이 없는 의자', '벽 쪽 자리', '구석 자리'],
    '환경': ['콘센트', '멀티탭', '와이파이', '조명 밝기', '음악 볼륨', '대화 소리', '키보드 소리', '백색소음', '에어컨 셈', '난방', '창가 햇빛', '환기'],
    '이용': ['시간 제한', '노트북 이용 안내', '1인 1음료', '리필', '추가 주문', '자리 비움', '테이크아웃 컵', '피크 타임', '평일 오전', '주말 오후', '만석'],
    '편의': ['화장실 위치', '비밀번호 화장실', '흡연 공간', '주차', '물·정수기', '디저트'],
    '한 일': ['인강', '기출', '자격증 공부', '시험 공부', '과제', '마감 작업', '독서', '블로그 작업', '뽀모도로', '몇 시간 집중'],
  },
  studycafe: {
    '이용권': ['시간권', '당일권', '기간권', '정기권', '4주권', '충전식', '키오스크 결제', '앱 결제', '퇴실 처리', '시간 연장', '첫 방문 할인'],
    '좌석': ['1인실', '칸막이석', '오픈석', '노트북존', '집중존', '스탠딩석', '스터디룸', '고정석', '자유석', '창가석', '스탠드'],
    '환경': ['콘센트', 'USB 포트', '와이파이', '조명 밝기', '백색소음', '키보드 소리', '정숙 구역', '냉난방', '환기', '방음'],
    '시설': ['휴게실', '무료 커피', '정수기', '간식', '프린터', '사물함', '전자레인지', '담요', '귀마개', '24시간 운영', 'CCTV', '출입 QR'],
    '한 일': ['인강', '기출', '자격증 공부', '시험 공부', '과제', '마감 작업', '독서', '뽀모도로', '몇 시간 집중'],
  },
};

// 체크리스트 종류별 설정 — 뷰티·스터디가 같은 UI(체크리스트 + 용어 사전)를 쓴다.
const CHECK_KINDS = {
  beauty: { common: BEAUTY_CHECKLIST_COMMON, extra: BEAUTY_CHECKLIST_EXTRA, ph: BEAUTY_COMMON_PH, focus: BEAUTY_FOCUS, terms: BEAUTY_TERMS,
            after: 'booking', title: '시술 체크리스트', memo: '[시술 체크리스트 메모 — 하레가 직접 받아본 사실]',
            hint: '받은 것만 체크하고 짧게 적으세요(숫자·시술명·들은 말 위주). 적은 내용이 수기에 붙어 초안에 반영돼요. ★는 지금 고른 시술에서 특히 중요한 항목이에요. 효과는 직접 느낀 것만, 아쉬운 점은 1개 이상.' },
  study: { common: STUDY_CHECKLIST_COMMON, extra: STUDY_CHECKLIST_EXTRA, ph: STUDY_COMMON_PH, focus: STUDY_FOCUS, terms: STUDY_TERMS,
           after: 'seat', title: '현장 체크리스트', memo: '[현장 체크리스트 메모 — 하레가 직접 공부·작업하며 겪은 사실]',
           hint: '겪은 것만 체크하고 짧게 적으세요(숫자·자리·시간 위주). 적은 내용이 수기에 붙어 초안에 반영돼요. ★는 지금 고른 유형에서 특히 중요한 항목이에요. 좌석 수·콘센트 개수는 센 것만, 아쉬운 점은 1개 이상.' },
};
let kindChecklists = { beauty: {}, study: {} };   // { kind: { key: { on, note } } } — 세부 종류를 바꿔도 공통 항목 메모는 유지
function currentCheck() {
  const { kind, mode } = parseContentKind(els.contentKind?.value);
  return CHECK_KINDS[kind] ? { kind, mode, cfg: CHECK_KINDS[kind], data: (kindChecklists[kind] ||= {}) } : null;
}
function checkItems(cfg, mode) {
  const extra = cfg.extra[mode] || [];
  const ph = cfg.ph[mode] || {};
  const common = cfg.common.map((it) => (ph[it.key] ? { ...it, ph: ph[it.key] } : it));
  const i = common.findIndex((it) => it.key === cfg.after) + 1;
  return [...common.slice(0, i), ...extra, ...common.slice(i)];
}
function renderBeautyChecklist() {
  const c = currentCheck();
  if (!els.beautyChecklist || !c) return;
  if (els.beautyCheckTitle) els.beautyCheckTitle.textContent = c.cfg.title;
  if (els.beautyCheckHint) els.beautyCheckHint.textContent = c.cfg.hint;
  const focus = new Set(c.cfg.focus[c.mode] || []);
  els.beautyChecklist.innerHTML = checkItems(c.cfg, c.mode).map((it) => {
    const st = c.data[it.key] || {};
    return `<div style="margin-bottom:4px;">
      <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;">
        <input type="checkbox" class="bty-chk" data-key="${it.key}" style="width:auto;" ${st.on ? 'checked' : ''} />
        <span>${focus.has(it.key) ? '<b style="color:#c2410c;">★</b> ' : ''}${escapeHtml(it.label)}</span>
      </label>
      <input type="text" class="bty-note" data-key="${it.key}" value="${escapeHtml(st.note || '')}" placeholder="${escapeHtml(it.ph)}"
        style="box-sizing:border-box;margin:2px 0 4px 22px;width:calc(100% - 22px);${st.on ? '' : 'display:none;'}" />
    </div>`;
  }).join('');
  updateBeautyCheckCount();
}
function updateBeautyCheckCount() {
  const c = currentCheck();
  if (!els.beautyCheckCount || !c) return;
  const n = checkItems(c.cfg, c.mode).filter((it) => c.data[it.key]?.on && (c.data[it.key].note || '').trim()).length;
  els.beautyCheckCount.textContent = n ? `— ${n}개 적음` : '';
}
els.beautyChecklist?.addEventListener('change', (e) => {
  const cb = e.target.closest('.bty-chk');
  const c = currentCheck();
  if (!cb || !c) return;
  const k = cb.dataset.key;
  c.data[k] = { ...(c.data[k] || {}), on: cb.checked };
  const note = els.beautyChecklist.querySelector(`.bty-note[data-key="${k}"]`);
  if (note) { note.style.display = cb.checked ? '' : 'none'; if (cb.checked) note.focus(); }
  updateBeautyCheckCount();
  persistForAnalysisDebounced();
});
els.beautyChecklist?.addEventListener('input', (e) => {
  const inp = e.target.closest('.bty-note');
  const c = currentCheck();
  if (!inp || !c) return;
  c.data[inp.dataset.key] = { on: true, note: inp.value };
  updateBeautyCheckCount();
  persistForAnalysisDebounced();
});
// 지금 고른 세부 종류의 항목만 — 다른 종류에서 적어둔 메모는 프롬프트에 섞지 않는다.
function beautyChecklistText() {
  const c = currentCheck();
  if (!c) return '';
  const lines = checkItems(c.cfg, c.mode)
    .filter((it) => c.data[it.key]?.on && (c.data[it.key].note || '').trim())
    .map((it) => `- ${it.label} : ${c.data[it.key].note.trim()}`);
  return lines.length ? `${c.cfg.memo}\n${lines.join('\n')}` : '';
}

function readSpotner() {
  if (parseContentKind(els.contentKind?.value).kind !== 'space') return null;
  return {
    branch: els.sptBranch.value.trim(),
    useCase: els.sptUseCase.value,
    couponCode: els.sptCode.value.trim(),
    eventLink: els.sptEventLink.value.trim(),
    personalLink: els.sptPersonalLink.value.trim(),
    benefits: els.sptBenefits.value.trim(),
    notice: els.sptNotice.value.trim(),
    prevTitles: els.sptPrev.value.trim(),
  };
}

function verifySpotner(text, sp) {
  return sp ? verifySpotnerText(text, sp) : null;
}

// 협찬 조건 + 스팟트너 조건을 한 번에 확인. 둘 다 해당 없으면 null.
function verifyRequired(text) {
  const a = verifySponsor(text, readSponsor());
  const b = verifySpotner(text, readSpotner());
  if (a == null && b == null) return null;
  return [...(a || []), ...(b || [])];
}

// ── 제품 정보 칸(동적 목록) ─────────────────────────────────────
// 비교·추천은 제품이 여러 개라 칸을 따로 둔다. 리뷰는 보통 1개.
// 각 항목: { url, info } — 링크를 넣고 "링크 분석"을 누르면 상세페이지를 읽어 info를 채운다.
let productItems = [{ url: '', info: '' }];

function normProductItems(arr) {
  const out = (Array.isArray(arr) ? arr : []).map((x) =>
    (typeof x === 'string') ? { url: '', info: x, diag: '' } : { url: x?.url || '', info: x?.info || '', diag: x?.diag || '' });
  return out.length ? out : [{ url: '', info: '', diag: '' }];
}

function renderProductList() {
  if (!els.productList) return;
  productItems = normProductItems(productItems);
  const multi = productItems.length > 1;
  els.productList.innerHTML = '';
  productItems.forEach((it, i) => {
    const row = document.createElement('div');
    row.className = 'product-item';
    row.style.cssText = 'margin-bottom:10px;';
    row.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:2px;">
        <span style="font-size:12px;font-weight:600;color:#a16207;">제품 ${i + 1}</span>
        <button type="button" class="product-item-del" data-idx="${i}" title="삭제"
          style="border:none;background:none;cursor:pointer;color:#a1a1aa;font-size:16px;line-height:1;${multi ? '' : 'visibility:hidden;'}">×</button>
      </div>
      <div style="display:flex;gap:6px;margin-bottom:4px;">
        <input type="url" class="product-item-url" data-idx="${i}" value="${escapeHtml(it.url)}"
          placeholder="상세페이지 링크 붙여넣기 (쿠팡·스마트스토어 등)" style="flex:1;min-width:0;" />
        <button type="button" class="product-item-fetch" data-idx="${i}">링크 분석</button>
      </div>
      <textarea class="product-item-info" data-idx="${i}" rows="3"
        placeholder="링크 분석을 누르면 자동으로 채워져요. 직접 적거나 수정해도 됩니다. (예: 샤오미 가습기 / 3만원대 / 쿠팡 / 300ml / 저소음)"
        style="width:100%;box-sizing:border-box;">${escapeHtml(it.info)}</textarea>
      ${it.diag ? `<div style="font-size:11px;color:#16a34a;margin-top:2px;">${escapeHtml(it.diag)}</div>` : ''}
    `;
    els.productList.appendChild(row);
  });
}
function collectProducts() {
  return productItems.map((it) => (it.info || '').trim()).filter(Boolean);
}
// 프롬프트로 넘길 제품 문자열 — 여러 개면 "제품 1 / 제품 2 …"로 구분해 넘긴다.
function buildProductString() {
  const items = collectProducts();
  if (items.length <= 1) return items[0] || '';
  return items.map((s, i) => `제품 ${i + 1}\n${s}`).join('\n\n');
}

async function analyzeProductUrl(idx) {
  const it = productItems[idx];
  if (!it) return;
  const url = (it.url || '').trim();
  if (!/^https?:\/\//i.test(url)) { setStatus('제품 상세페이지 링크(http로 시작)를 넣어주세요', 'err'); return; }
  const { apiKey } = await getSettings();
  if (!apiKey) { setStatus('설정에서 Gemini API 키를 먼저 등록하세요', 'err'); return; }
  const btn = els.productList.querySelector(`.product-item-fetch[data-idx="${idx}"]`);
  if (btn) { btn.disabled = true; btn.textContent = '읽는 중...'; }
  try {
    setStatus(`제품 ${idx + 1} 링크 분석 중... (탭이 잠깐 열렸다 닫혀요)`);
    const page = await scrapeProductPage(url);
    const diag = { textLen: (page.text || '').length, specsLen: (page.specs || '').length, jsonld: page.jsonld?.length || 0, imageUrls: page.imageUrls?.length || 0, metas: Object.keys(page.metas || {}).length };
    console.log('[product scrape]', diag);
    const pageText = composeProductPageText(page);
    // 상세컷 이미지 OCR — 상세설명이 이미지로만 있는 쇼핑몰 대응.
    let images = [];
    if (els.productOcr?.checked && page.imageUrls?.length) {
      setStatus(`제품 ${idx + 1} 상세 이미지 읽는 중... (${page.imageUrls.length}장 중 최대 12장)`);
      images = await fetchImagesAsInline(page.imageUrls, { max: 12 });
    }
    const collected = `읽음: 텍스트 ${pageText.trim().length}자 · 상세이미지 ${images.length}/${diag.imageUrls}장 반영`;
    if (!pageText.trim() && !images.length) {
      throw new Error(`페이지에서 읽을 내용이 없어요 (텍스트 0자·이미지 ${diag.imageUrls}장). 로그인·차단이거나 상세가 별도 프레임일 수 있어요 — 직접 붙여넣어 주세요.`);
    }
    setStatus(`제품 ${idx + 1} 정보 추출 중... (${collected}) (Gemini)`);
    const p = buildProductInfoExtract({ pageText, url });
    const raw = await generate({ apiKey, system: p.system, user: p.user, temperature: 0.2, disableThinking: true, maxOutputTokens: 4096, images });
    const info = stripMarkdown(raw).trim();
    if (!info) throw new Error('제품 정보를 추출하지 못했어요. 직접 붙여넣어 주세요.');
    productItems[idx].info = info;
    productItems[idx].diag = collected;
    renderProductList();
    persistForAnalysisDebounced();
    setStatus(`제품 ${idx + 1} 정보 불러옴 (${collected}) — 사실 확인/수정하세요`, 'ok');
  } catch (err) {
    console.warn('analyzeProductUrl', err);
    setStatus(`제품 ${idx + 1} 링크 분석 실패: ${err.message}`, 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '링크 분석'; }
  }
}

els.productAdd?.addEventListener('click', () => {
  productItems.push({ url: '', info: '' });
  renderProductList();
  const areas = els.productList.querySelectorAll('.product-item-url');
  areas[areas.length - 1]?.focus();
  persistForAnalysisDebounced();
});
els.productList?.addEventListener('input', (e) => {
  const ta = e.target.closest('.product-item-info');
  if (ta) { productItems[Number(ta.dataset.idx)].info = ta.value; persistForAnalysisDebounced(); return; }
  const urlIn = e.target.closest('.product-item-url');
  if (urlIn) { productItems[Number(urlIn.dataset.idx)].url = urlIn.value; persistForAnalysisDebounced(); }
});
els.productList?.addEventListener('click', (e) => {
  const fetchBtn = e.target.closest('.product-item-fetch');
  if (fetchBtn) { analyzeProductUrl(Number(fetchBtn.dataset.idx)); return; }
  const del = e.target.closest('.product-item-del');
  if (!del) return;
  productItems.splice(Number(del.dataset.idx), 1);
  if (!productItems.length) productItems = [{ url: '', info: '' }];
  renderProductList();
  persistForAnalysisDebounced();
});
renderProductList();

function setStatus(text, cls = '') { els.status.textContent = text; els.status.className = `status ${cls}`; }
// 블로그 작성 진행 상태 — 입력 칸을 접어도 보이도록 버튼 아래에도 같이 쓴다.
function setWriteStatus(text, cls = '') {
  setStatus(text, cls);
  const el = document.getElementById('autotype-status');
  if (el) { el.textContent = text; el.className = `status guest-hide ${cls}`; }
}

// 초안 글자수 — 공백 포함/제외 둘 다 (네이버 글자수 감각용).
function fmtCharCount(t) {
  if (!t || !t.trim()) return '';
  const withSpace = t.length;
  const noSpace = t.replace(/\s/g, '').length;
  return `공백포함 ${withSpace.toLocaleString()}자 · 공백제외 ${noSpace.toLocaleString()}자`;
}
// 접이식 박스(타겟 키워드·메뉴 가격표)는 기본이 접힘이다. 연 상태는 기억해 둔다.
const BOX_OPEN_KEY = 'draft_box_open_v1';
function loadBoxOpen() {
  try { return JSON.parse(localStorage.getItem(BOX_OPEN_KEY) || '{}'); } catch (_) { return {}; }
}
function saveBoxOpen(id, open) {
  const st = loadBoxOpen();
  st[id] = open;
  try { localStorage.setItem(BOX_OPEN_KEY, JSON.stringify(st)); } catch (_) {}
}
// 접어놔도 뭐가 들어있는지는 보이게 — summary 옆에 짧은 요약을 단다.
function updateCollapsedBadges() {
  if (els.placeInfoBadge) {
    const n = (els.placeInfo?.value || '').split('\n').map(t => t.trim()).filter(Boolean).length;
    els.placeInfoBadge.textContent = n ? `— ${n}줄` : '— 비어 있음';
  }
  if (els.menuBadge) {
    const n = (els.menuPrice?.value || '').split('\n').map(t => t.trim()).filter(Boolean).length;
    els.menuBadge.textContent = n ? `— ${n}줄` : '— 비어 있음';
  }
}
function initCollapsibleBoxes() {
  const st = loadBoxOpen();
  for (const box of [els.menuBox, els.placeInfoBox]) {
    if (!box) continue;
    box.open = !!st[box.id];
    box.addEventListener('toggle', () => saveBoxOpen(box.id, box.open));
  }
  els.menuPrice?.addEventListener('input', updateCollapsedBadges);
  els.placeInfo?.addEventListener('input', updateCollapsedBadges);
  updateCollapsedBadges();
}

function updateDraftCounts() {
  if (els.countStage1) els.countStage1.textContent = fmtCharCount(lastStage1);
  if (els.countFinal) els.countFinal.textContent = fmtCharCount(lastFinal);
}

function readSponsor() {
  const sp = document.querySelector('input[name="postType"]:checked').value === 'sponsor';
  if (!sp) return null;
  const parseCsv = (s) => s.split(/[,\n]/).map(t => t.trim()).filter(Boolean);
  return {
    keywords: parseCsv(els.spKeywords.value),
    hashtags: parseCsv(els.spHashtags.value),
    coupon: els.spCoupon.value.trim(),
    extra: els.spExtra.value.trim(),
  };
}

function fmtDate(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

async function renderStyleList() {
  const samples = await listStyleSamples(myBlogId);
  els.styleCount.textContent = samples.length;
  els.styleList.innerHTML = '';
  for (const s of samples) {
    const li = document.createElement('li');
    li.className = 'style-row';
    li.innerHTML = `
      <span class="style-title" title="${escapeHtml(s.title)}">${escapeHtml(s.title)}</span>
      <span class="style-date">${fmtDate(s.savedAt)}</span>
      <button class="style-del" data-logno="${s.logNo}" type="button">삭제</button>
    `;
    els.styleList.appendChild(li);
  }
  els.styleList.querySelectorAll('.style-del').forEach(btn => {
    btn.addEventListener('click', async () => {
      await deleteStyleSample(myBlogId, btn.dataset.logno);
      await renderStyleList();
    });
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

els.styleFetch.addEventListener('click', async () => {
  if (!myBlogId) { setStatus('설정에서 블로그 ID부터 등록하세요', 'err'); return; }
  const n = Number(els.styleFetchN.value);
  els.styleFetch.disabled = true;
  try {
    setStatus(`블로그 ${myBlogId} 최근 글 ${n}개 가져오는 중...`);
    const items = await fetchRecentPosts(myBlogId, n);
    const enriched = [];
    for (const it of items) {
      if (!it.logNo) continue;
      try {
        const body = await fetchPostBody(myBlogId, it.logNo);
        enriched.push({ ...it, body });
      } catch (e) {
        console.warn('body fail', it.link, e);
      }
    }
    const added = await addStyleSamples(myBlogId, enriched);
    await renderStyleList();
    setStatus(`${added.length}개 새로 저장 (중복 제외)`, 'ok');
  } catch (err) {
    setStatus(`불러오기 실패: ${err.message}`, 'err');
  } finally {
    els.styleFetch.disabled = false;
  }
});

els.styleClear.addEventListener('click', async () => {
  if (!(await confirmDialog('저장된 스타일 학습 글을 모두 삭제할까요?', { danger: true, okText: '삭제' }))) return;
  await clearStyleSamples(myBlogId);
  await renderStyleList();
  setStatus('전체 삭제됨', 'ok');
});

function verifySponsor(text, sponsor) {
  if (!sponsor) return null;
  const missing = [];
  const norm = (s) => s.replace(/\s+/g, '').toLowerCase();
  const haystack = norm(text);
  for (const k of sponsor.keywords) {
    if (!haystack.includes(norm(k))) missing.push(`키워드 "${k}"`);
  }
  for (const h of sponsor.hashtags) {
    const tag = h.startsWith('#') ? h : '#' + h;
    if (!haystack.includes(norm(tag))) missing.push(`해시태그 "${tag}"`);
  }
  return missing;
}

function renderSponsorCheck(missing) {
  if (missing == null) { els.sponsorCheck.hidden = true; return; }
  els.sponsorCheck.hidden = false;
  if (missing.length === 0) {
    els.sponsorCheck.className = 'sponsor-check';
    els.sponsorCheck.innerHTML = '✅ 필수 조건 모두 반영됨';
  } else {
    els.sponsorCheck.className = 'sponsor-check has-missing';
    els.sponsorCheck.innerHTML = `⚠️ 누락 항목:<ul>${missing.map(m => `<li>${m}</li>`).join('')}</ul>`;
  }
}

// mode: 'full' = 1차 → 분석 → 개선 2차 (초안 작성 버튼, 분석 실패 시 규칙 교정 2차로 대신)
//       'both' = 1차+규칙 교정 2차 / 'stage1' = 1차만 / 'final' = 규칙 교정 2차만 / 'analyze' = 분석→개선 2차만
async function runGenerate(mode = 'full') {
  els.generate.disabled = true;
  if (els.draftSave) els.draftSave.disabled = true;
  els.copy.disabled = true;
  els.autotype.disabled = true;
  if (mode === 'both' || mode === 'full') {
    els.outStage1.textContent = '';
    els.outFinal.textContent = '';
    renderSponsorCheck(null);
  } else if (mode === 'stage1') {
    els.outStage1.textContent = '';
  } else if (mode === 'final' || mode === 'analyze') {
    els.outFinal.textContent = '';
    renderSponsorCheck(null);
  }

  try {
    const { apiKey } = await getSettings();
    if (!apiKey) throw new Error('설정에서 Gemini API 키를 먼저 등록하세요');

    const topic = els.topic.value.trim();
    // 일반글에서 고른 타겟 키워드(협찬글은 필수 키워드가 그 역할이라 여기선 비운다).
    const sponsor = readSponsor();
    const targetKeywords = sponsor ? '' : els.targetKw.value.trim();
    const bodyKeywords = sponsor ? '' : (els.bodyKw?.value || '').trim();
    const checklistText = spotnerChecklistText() || beautyChecklistText();
    const userBody = [els.userBody.value.trim(), checklistText].filter(Boolean).join('\n\n');
    if (!userBody) throw new Error(parseContentKind(els.contentKind?.value).kind === 'space'
      ? '"내가 직접 적을 본문"이나 현장 체크리스트 중 하나는 적어주세요 (AI는 이 내용을 각색만 합니다)'
      : CHECK_KINDS[parseContentKind(els.contentKind?.value).kind]
      ? '"내가 직접 적을 본문"이나 체크리스트 중 하나는 적어주세요 (AI는 이 내용을 각색만 합니다)'
      : '"내가 직접 적을 본문"은 필수입니다 (AI는 이 내용을 각색만 합니다)');

    const refs = '';   // 참고 자료 칸은 가게 정보 칸으로 합쳤다(옛 초안의 refs는 불러올 때 가게 정보로 옮김)
    const placeInfo = els.placeInfo.value.trim();
    const menuPrice = els.menuPrice.value.trim();
    const { kind, mode: contentMode } = parseContentKind(els.contentKind?.value);
    const product = kind === 'product' ? buildProductString() : '';
    const shoppingConnect = kind === 'product' && !!els.shoppingConnect?.checked;
    const spotner = readSpotner();

    const samples = await listStyleSamples(myBlogId);
    const styleSamples = samples
      .filter(s => s.body)
      .map(s => ({ title: s.title, body: s.body }));

    if (mode === 'both' || mode === 'stage1' || mode === 'full') {
      setStatus(`${mode === 'full' ? '[1/3] ' : ''}1차 초안 생성 중... (스타일 학습 글 ${styleSamples.length}편 말투 실측 적용)`);
      const p1 = buildDraftStage1({ topic, targetKeywords, bodyKeywords, userBody, refs, placeInfo, menuPrice, sponsor, styleSamples, kind, mode: contentMode, product, shoppingConnect, spotner });
      const stage1Raw = await generate({ apiKey, system: p1.system, user: p1.user, temperature: 0.7 });
      lastStage1 = stripMarkdown(stage1Raw, { keepHeadings: true });
      els.outStage1.textContent = lastStage1;
      updateDraftCounts();
    }

    // 분석→개선: 1차를 초안 분석(말투·유입·클리셰·첫 3줄·검색어 폭)에 넣고, '먼저 고칠 것' 순서대로 개선한 결과를 2차로.
    // 초안 분석 탭의 "개선안 적용"과 같은 파이프라인을 초안 탭 안에서 한 번에 돌린다.
    // 초안 작성(full)은 분석이 실패해도 2차가 비지 않게 규칙 교정 2차로 대신한다.
    let doRule = mode === 'both' || mode === 'final';
    if (mode === 'analyze' || mode === 'full') {
      try {
          if (!lastStage1 || !lastStage1.trim()) throw new Error('먼저 1차를 생성하세요.');
          const title1 = lastStage1.split('\n')[0].trim();
          const body1 = lastStage1.split('\n').slice(1).join('\n').trim();
          setStatus(`${mode === 'full' ? '[2/3] ' : ''}1차 초안 분석 중 (말투 실측 ${styleSamples.length}편 · 유입·클리셰·첫 3줄 점검)...`);
          let inflowKeywords = [];
          try { inflowKeywords = (await chrome.storage.local.get('inflow_last_v1'))?.inflow_last_v1?.keywords || []; } catch (_) {}
          const autocomplete = {};
          try {
            const words = title1.replace(/[|:,·]/g, ' ').trim().split(/\s+/).filter(Boolean);
            const seeds = [...new Set([words.slice(0, 2).join(' '), words.slice(0, 3).join(' ')].filter(x => x.split(' ').length >= 2))];
            for (const q of seeds) autocomplete[q] = await fetchAutocomplete(q);
          } catch (_) {}
          const pa = buildPostAnalysis({ title: title1, body: body1, cliches: detectCliches(lastStage1), avoid: [], styleSamples, inflowKeywords, autocomplete, spotner, beauty: kind === 'beauty' ? contentMode : null, study: kind === 'study' ? contentMode : null, keywords: { title: targetKeywords, body: bodyKeywords } });
          const analysis = sanitizeAnalysis(parseAnalysisJson(await generate({ apiKey, system: pa.system, user: pa.user, temperature: 0.2, jsonMode: true, disableThinking: true })));
          if (!analysis) throw new Error('분석 결과를 읽지 못했어요. 다시 시도해 주세요.');
          renderAnalyzeSummary(analysis, { inflow: inflowKeywords.length, ac: Object.keys(autocomplete).length });
          setStatus(`${mode === 'full' ? '[3/3] ' : ''}분석 결과의 "먼저 고칠 것" 순서대로 개선해 2차 만드는 중...`);
          const pr = buildDraftRevision({ draft: lastStage1, analysis, styleSamples, sponsor, spotner, beauty: kind === 'beauty' ? contentMode : null, study: kind === 'study' ? contentMode : null, keywords: { title: targetKeywords, body: bodyKeywords } });
          lastFinal = stripMarkdown(await generate({ apiKey, system: pr.system, user: pr.user, temperature: 0.4 }), { keepHeadings: true });
          if (countNoSpace(lastFinal) < DRAFT_MIN_CHARS) {
            setStatus(`2차가 공백제외 ${countNoSpace(lastFinal).toLocaleString()}자라 ${DRAFT_MIN_CHARS.toLocaleString()}자 이상으로 보강 중...`);
            const p3 = buildDraftStage2({ sponsor, topic, targetKeywords, bodyKeywords, userBody, refs, placeInfo, menuPrice, stage1: lastFinal, kind, mode: contentMode, product, shoppingConnect, expand: true, styleSamples, spotner });
            const longer = stripMarkdown(await generate({ apiKey, system: p3.system, user: p3.user, temperature: 0.5 }), { keepHeadings: true });
            if (countNoSpace(longer) > countNoSpace(lastFinal)) lastFinal = longer;
          }
          els.outFinal.textContent = lastFinal;
          updateDraftCounts();
          renderSponsorCheck(verifyRequired(lastFinal));
          const tf2 = checkTitleForm(lastFinal.split('\n')[0]);
          if (!tf2.ok) setStatus(`2차 완료 — 제목 점검: ${tf2.problems.join(', ')}. 명사구로 다듬어 주세요.`, 'warn');
      } catch (err) {
        if (mode !== 'full') throw err;
        console.warn('[draft] 분석→개선 실패, 규칙 교정 2차로 대신', err);
        doRule = true;
      }
    }

    if (doRule) {
      if (!lastStage1 || !lastStage1.trim()) {
        throw new Error('2차는 1차 초안을 점검·교정해 만듭니다. 먼저 1차를 생성하세요.');
      }
      setStatus(`${mode === 'full' ? '[3/3] 분석 없이 ' : ''}2차 초안 생성 중 (1차를 점검·교정, 말투 실측 ${styleSamples.length}편 적용)...`);
      const p2 = buildDraftStage2({ sponsor, topic, targetKeywords, bodyKeywords, userBody, refs, placeInfo, menuPrice, stage1: lastStage1, kind, mode: contentMode, product, shoppingConnect, styleSamples, spotner });
      const finalRaw = await generate({ apiKey, system: p2.system, user: p2.user, temperature: 0.5 });
      lastFinal = stripMarkdown(finalRaw, { keepHeadings: true });
      // 모델이 분량 지시를 자주 무시한다 → 모자라면 1회만 보강 요청(사실 창작 없이 풀어쓰기).
      if (countNoSpace(lastFinal) < DRAFT_MIN_CHARS) {
        setStatus(`2차가 공백제외 ${countNoSpace(lastFinal).toLocaleString()}자라 ${DRAFT_MIN_CHARS.toLocaleString()}자 이상으로 보강 중...`);
        const p3 = buildDraftStage2({ sponsor, topic, targetKeywords, bodyKeywords, userBody, refs, placeInfo, menuPrice, stage1: lastFinal, kind, mode: contentMode, product, shoppingConnect, expand: true, styleSamples, spotner });
        const longer = stripMarkdown(await generate({ apiKey, system: p3.system, user: p3.user, temperature: 0.5 }), { keepHeadings: true });
        if (countNoSpace(longer) > countNoSpace(lastFinal)) lastFinal = longer;
      }
      els.outFinal.textContent = lastFinal;
      updateDraftCounts();
      renderSponsorCheck(verifyRequired(lastFinal));
      // 제목 형태 점검 — 문장형("~딱이죠") 제목은 하레 제목이 아니다. 자동 교정 대신 경고만(제목은 하레가 직접 다듬는 자리).
      const tf = checkTitleForm(lastFinal.split('\n')[0]);
      if (!tf.ok) setStatus(`2차 완료 — 제목 점검: ${tf.problems.join(', ')}. 명사구(검색어 + 상호 + 후기/추천/무료 등)로 다듬어 주세요.`, 'warn');
    }

    els.copy.disabled = !(lastStage1 || lastFinal);
    els.autotype.disabled = els.copy.disabled;

    // 불러온 초안이 있으면 새 1차/2차로 자동 덮어쓰기 → 다음에 불러와도 출력이 살아있음
    if (currentDraftId) {
      try {
        const existing = await getDraftInput(currentDraftId);
        if (existing) {
          await saveDraftInput({ ...existing, ...readCurrentInputs(), id: currentDraftId, name: existing.name });
          await renderDraftList();
        }
      } catch (e) { console.warn('auto-save loaded draft failed', e); }
    }
    persistForAnalysis();
    let base = currentDraftId ? '완료 (저장된 초안 자동 갱신됨)' : '완료';
    if (mode === 'analyze' || (mode === 'full' && !doRule)) base += ' — 1차를 분석해 개선한 2차까지 만들었어요';
    if (mode === 'full' && doRule) base += ' — 분석이 실패해 규칙 교정으로 2차를 만들었어요';
    const cliches = [...new Set([...detectCliches(lastStage1), ...detectCliches(lastFinal)])];
    if (cliches.length) {
      setStatus(`${base} · ⚠ 클리셰 ${cliches.length}개 감지 (직접 수정 권장): ${cliches.join(', ')}`, 'warn');
    } else {
      setStatus(base, 'ok');
    }
  } catch (err) {
    console.error(err);
    setStatus(`실패: ${err.message}`, 'err');
  } finally {
    els.generate.disabled = false;
    if (els.draftSave) els.draftSave.disabled = false;
  }
}

els.generate.addEventListener('click', () => runGenerate('full'));

// 분석 요약 — 유입 점수·먼저 고칠 것·말투 한 줄. 자세한 건 초안 분석 탭에서.
function renderAnalyzeSummary(a, src = {}) {
  const box = els.analyzeSummary;
  if (!box || !a) return;
  const tc = a.trafficCheck || {};
  const todo = Array.isArray(a.todo) ? a.todo : [];
  const lines = [];
  if (Number.isFinite(tc.score)) lines.push(`유입 점검 ${tc.score}점${tc.verdict ? ` — ${tc.verdict}` : ''}`);
  if (Number.isFinite(a.aiBriefingScore)) lines.push(`AI 브리핑 적합도 ${a.aiBriefingScore}점`);
  if (todo.length) lines.push('먼저 고칠 것(이 순서로 2차에 반영): ' + todo.map((t, i) => `${i + 1}) ${t.key}`).join(' → '));
  else lines.push('유입 관점에서 고칠 게 없어 클리셰·첫 3줄만 다듬었어요.');
  if (Array.isArray(tc.suggestedKeywords) && tc.suggestedKeywords.length) lines.push(`권장 검색어: ${tc.suggestedKeywords.join(', ')}`);
  lines.push(src.inflow ? `근거: 실제 유입 검색어 ${src.inflow}개 + 자동완성 ${src.ac}건` : `근거: 자동완성 ${src.ac || 0}건 (순위·진단 탭에서 어드바이저 유입 검색어를 가져오면 실제 유입과 대조)`);
  box.textContent = lines.join('\n');
  box.className = 'status ok';
  box.hidden = false;
}

els.copy.addEventListener('click', async () => {
  const which = els.autotypeSource.value;
  const text = which === 'stage1' ? lastStage1 : lastFinal;
  await navigator.clipboard.writeText(extractMarkedHeadings(text || '').body);   // 소제목 "## "·굵게 "**" 표시는 빼고
  setStatus(`클립보드 복사됨 (${which === 'stage1' ? '1차' : '최종'})`, 'ok');
});

// 출력 영역을 직접 수정하면 변수에 즉시 반영 → 복사/블로그 자동작성/저장이 수정본을 사용.
// (innerText로 읽어 contenteditable의 줄바꿈을 \n으로 정규화)
els.outStage1.addEventListener('input', () => { lastStage1 = els.outStage1.innerText; updateDraftCounts(); persistForAnalysisDebounced(); });
els.outFinal.addEventListener('input', () => {
  lastFinal = els.outFinal.innerText;
  updateDraftCounts();
  renderSponsorCheck(verifySponsor(lastFinal, readSponsor()));
  persistForAnalysisDebounced();
});
// 입력칸 편집도 스크래치에 반영 → 탭 닫았다 열어도 입력·1차·2차 그대로.
for (const el of [els.topic, els.targetKw, els.bodyKw, els.userBody,
                  els.placeInfo, els.menuPrice, els.spKeywords, els.spHashtags, els.spCoupon, els.spExtra]) {
  el?.addEventListener('input', persistForAnalysisDebounced);
}
els.shoppingConnect?.addEventListener('change', persistForAnalysisDebounced);

// 분석 탭이 "최근 초안 불러오기"로 읽어갈 수 있게 마지막 1차/2차를 storage에 보관.
// + 작업 중이던 전체 상태(입력·1차·2차·연결된 초안 id)를 스크래치로 저장 → 탭을 닫았다 열어도
//   1차·2차가 그대로 복원된다(예전엔 init에서 출력칸을 복원 안 해 2차가 사라져 보였음).
const SCRATCH_KEY = 'draft_scratch_v1';
function persistForAnalysis() {
  try {
    chrome.storage.local.set({
      'hare:lastDrafts': { stage1: lastStage1 || '', final: lastFinal || '', ts: Date.now() },
      [SCRATCH_KEY]: { ...readCurrentInputs(), id: currentDraftId || null, ts: Date.now() },
    });
  } catch (_) {}
}
let _persistT = null;
function persistForAnalysisDebounced() {
  clearTimeout(_persistT);
  _persistT = setTimeout(persistForAnalysis, 600);
}


// ────────────────────────────────────────────────────────────
// 블로그 본문 자동 입력 — 네이버 글쓰기 페이지의 본문에 사람처럼 타이핑.
// ⚠️ SE ONE은 JS 합성 입력(execCommand/composition/paste 흉내)을 내부 저장 모델에 반영하지 않아
//    화면엔 보여도 저장하면 사라진다. 그래서 chrome.debugger(Input.insertText)로 브라우저 레벨의
//    "진짜" 키 입력을 보낸다 → 에디터가 정상 등록(타이핑으로 인식 → 저품질 위험 없음) → 저장됨.
// 흐름: 글쓰기 새 탭 열기 → 진입 팝업 정리 → 제목(초안 첫 줄) → 본문 → 가운데 정렬 → 임시저장.
// 발행은 하지 않는다. 마크다운은 이미 stripMarkdown 된 상태.
// ────────────────────────────────────────────────────────────
let autoTypePostTab = null;
let autoTypeAbort = false;

// 초안 첫 줄 = 제목, 나머지 = 본문. ("제목:" 접두는 떼어낸다)
function splitTitleBody(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const i = lines.findIndex(l => l.trim());
  if (i === -1) return { title: '', body: '' };
  const title = lines[i].trim().replace(/^제목\s*[:：]\s*/, '');
  const body = lines.slice(i + 1).join('\n').replace(/^\s*\n/, '').replace(/^\n+/, '');
  return { title, body };
}

// 내 블로그 글쓰기 페이지를 새 탭(활성)으로 열고 로드 완료까지 대기.
function openWriteTab(blogId) {
  const url = `https://blog.naver.com/${encodeURIComponent(blogId)}?Redirect=Write&`;
  return new Promise((resolve) => {
    chrome.tabs.create({ url, active: true }, (tab) => {
      let done = false;
      const finish = () => { if (done) return; done = true; chrome.tabs.onUpdated.removeListener(onUpd); resolve(tab); };
      const onUpd = (id, info) => { if (id === tab.id && info.status === 'complete') setTimeout(finish, 800); };
      chrome.tabs.onUpdated.addListener(onUpd);
      setTimeout(finish, 15000);
    });
  });
}

// 에디터 프레임이 뜰 때까지 준비 스크립트를 반복 주입(최대 ~25초). 반환: 준비 결과 | null
async function waitEditorReady(tabId) {
  for (let i = 0; i < 8 && !autoTypeAbort; i++) {
    let results = [];
    try {
      results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: prepareWriteEditorPageScript });
    } catch (_) {}
    const ok = results.map(r => r && r.result).find(r => r && r.ok && r.ready);
    if (ok) return ok;
    await _sleep(1500);
  }
  return null;
}

// allFrames 주입 결과 중 에디터 프레임의 것만 골라낸다.
async function runInEditor(tabId, func) {
  const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func });
  const real = results.map(r => r && r.result).filter(r => r && !r.skipped);
  return real.find(r => r.ok) || real[0] || null;
}

async function runInEditorWith(tabId, func, args) {
  const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func, args });
  const real = results.map(r => r && r.result).filter(r => r && !r.skipped);
  return real.find(r => r.ok) || real[0] || null;
}

const _sleep = (ms) => new Promise(r => setTimeout(r, ms));
const _rand = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
function dbgSend(tabId, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params || {}, (res) => {
      const e = chrome.runtime.lastError;
      if (e) reject(new Error(e.message)); else resolve(res);
    });
  });
}
function dbgAttach(tabId) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, '1.3', () => {
      const e = chrome.runtime.lastError;
      if (e) reject(new Error(e.message)); else resolve();
    });
  });
}
function dbgDetach(tabId) {
  return new Promise((resolve) => {
    try { chrome.debugger.detach({ tabId }, () => { void chrome.runtime.lastError; resolve(); }); }
    catch (_) { resolve(); }
  });
}
async function pressEnter(tabId) {
  const base = { windowsVirtualKeyCode: 13, code: 'Enter', key: 'Enter' };
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}
// 사람처럼 보이게 — 실제 Backspace 키 이벤트로 방금 친 글자를 지운다.
async function backspaceOnce(tabId) {
  const base = { windowsVirtualKeyCode: 8, code: 'Backspace', key: 'Backspace' };
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}
async function pressBackspace(tabId, n = 1) {
  for (let k = 0; k < n; k++) {
    await backspaceOnce(tabId);
    await _sleep(_rand(45, 110));
  }
}
// 한글 자모 progressive 입력 — 두벌식 키보드로 한 글자를 한 키씩 쌓아 올리는 과정을
// 그대로 재현한다(겹모음·겹받침은 두 번에 나눠 친다). debugger 경로라 insertText 후
// 진짜 Backspace로 직전 조합을 지우고 다음 조합을 넣는다.
// 예) 닭 = ㄷ → 다 → 달 → 닭,  과 = ㄱ → 고 → 과
const _CHO_LIST = ['ㄱ','ㄲ','ㄴ','ㄷ','ㄸ','ㄹ','ㅁ','ㅂ','ㅃ','ㅅ','ㅆ','ㅇ','ㅈ','ㅉ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
// 겹모음(중성) → 입력 중간 단계 인덱스. 두벌식에서 두 키로 만들어지는 것만.
// ㅘ=ㅗ+ㅏ, ㅙ=ㅗ+ㅐ, ㅚ=ㅗ+ㅣ, ㅝ=ㅜ+ㅓ, ㅞ=ㅜ+ㅔ, ㅟ=ㅜ+ㅣ, ㅢ=ㅡ+ㅣ
const _JUNG_BASE = { 9: 8, 10: 8, 11: 8, 14: 13, 15: 13, 16: 13, 19: 18 };
// 겹받침(종성) → 입력 중간 단계 인덱스. 두벌식에서 두 키로 만들어지는 것만.
// (ㄲ·ㅆ은 한 키라 분해하지 않음)
const _JONG_BASE = { 3: 1, 5: 4, 6: 4, 9: 8, 10: 8, 11: 8, 12: 8, 13: 8, 14: 8, 15: 8, 18: 17 };
function _decomposeHangul(ch) {
  const c = ch.charCodeAt(0) - 0xAC00;
  if (c < 0 || c > 11171) return null;
  return { cho: Math.floor(c / 588), jung: Math.floor((c % 588) / 28), jong: c % 28 };
}
function _composeHangul(cho, jung, jong = 0) {
  return String.fromCharCode(0xAC00 + cho * 588 + jung * 28 + jong);
}
// 한 음절을 화면에 순서대로 나타날 "단계별 문자열" 목록으로 — 키 하나당 한 단계.
function _hangulKeystrokeSteps(d) {
  const steps = [_CHO_LIST[d.cho]];                 // 초성만
  const jungSteps = _JUNG_BASE[d.jung] != null ? [_JUNG_BASE[d.jung], d.jung] : [d.jung];
  for (const jg of jungSteps) steps.push(_composeHangul(d.cho, jg, 0));
  if (d.jong !== 0) {
    const jongSteps = _JONG_BASE[d.jong] != null ? [_JONG_BASE[d.jong], d.jong] : [d.jong];
    for (const jo of jongSteps) steps.push(_composeHangul(d.cho, d.jung, jo));
  }
  return steps;
}
async function typeHangulViaDebugger(tabId, ch, cfg) {
  const d = _decomposeHangul(ch);
  if (!d) return false;
  const jamoMin = cfg.jamoMinMs || 28;
  const jamoMax = cfg.jamoMaxMs || 70;
  const steps = _hangulKeystrokeSteps(d);
  await dbgSend(tabId, 'Input.insertText', { text: steps[0] });
  for (let k = 1; k < steps.length; k++) {
    await _sleep(_rand(jamoMin, jamoMax));
    await backspaceOnce(tabId);                     // 직전 조합 지우고
    await dbgSend(tabId, 'Input.insertText', { text: steps[k] });  // 한 키 더 누른 조합
  }
  return true;
}
// 한글 음절의 중성을 ±1 흔들어 "근접 오타"를 만든다 (예: 지 → 자/저). 한글이 아니면 null.
function hangulNearMiss(ch) {
  const code = ch.charCodeAt(0);
  if (code < 0xAC00 || code > 0xD7A3) return null;
  const s = code - 0xAC00;
  const cho = Math.floor(s / 588);
  const jung = Math.floor((s % 588) / 28);
  const jong = s % 28;
  const njung = (jung + (Math.random() < 0.5 ? 1 : 20)) % 21; // +1 또는 -1(=+20)
  if (njung === jung) return null;
  return String.fromCharCode(0xAC00 + (cho * 21 + njung) * 28 + jong);
}
// 전체 선택 — 진짜 Cmd+A(맥)/Ctrl+A. 에디터의 실제 selection을 잡아야 정렬이 전체에 적용됨.
async function selectAllViaDebugger(tabId) {
  const isMac = /mac/i.test(navigator.platform || navigator.userAgent || '');
  const mod = isMac ? 4 : 2;  // CDP modifiers: Ctrl=2, Meta(Cmd)=4
  const base = { windowsVirtualKeyCode: 65, code: 'KeyA', key: 'a', modifiers: mod };
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}
// hooks.dividerAfter: 이 줄 번호(text.split('\n') 기준, 0부터)를 다 친 뒤엔 Enter 대신 hooks.insertDivider() —
// true면 그 자리에 구분선이 들어간 것(뒤따르는 빈 줄도 함께 소비).
async function typeViaDebugger(tabId, text, cfg, hooks = {}) {
  const chars = Array.from(text.replace(/\s+$/, ''));
  const typoRate = cfg.typoRate ?? 0.05;
  let typed = 0;
  let lineNo = 0;
  for (let i = 0; i < chars.length; i++) {
    if (autoTypeAbort) break;
    const ch = chars[i];
    if (ch === '\r') continue;
    if (ch === '\n' && hooks.insertDivider && hooks.dividerAfter?.has(lineNo)) {
      let j = i, n = 1;
      while (chars[j + 1] === '\n' || chars[j + 1] === '\r') { j++; if (chars[j] === '\n') n++; }
      if (await hooks.insertDivider()) {
        lineNo += n;
        i = j;
        typed++;
        await _sleep(_rand(cfg.paraPauseMin || 350, cfg.paraPauseMax || 800));
        continue;
      }
    }
    if (ch === '\n') lineNo++;
    if (ch === '\n') {
      await pressEnter(tabId);
      typed++;
      await _sleep(_rand(cfg.paraPauseMin || 350, cfg.paraPauseMax || 800));
      continue;
    }
    // 사람처럼 — 한글 글자에서 가끔(typoRate) 근접 오타를 쳤다가 백스페이스로 지우고 다시 친다.
    if (Math.random() < typoRate) {
      const wrong = hangulNearMiss(ch);
      if (wrong) {
        await dbgSend(tabId, 'Input.insertText', { text: wrong });
        await _sleep(_rand(140, 360));   // 오타 인지하는 텀
        await pressBackspace(tabId, 1);
        await _sleep(_rand(90, 220));
      }
    }
    // 한글 음절은 자모 단위(초성→중성→종성)로 또박또박, 그 외 문자는 그대로 한 번에.
    const isHangul = ch.charCodeAt(0) >= 0xAC00 && ch.charCodeAt(0) <= 0xD7A3;
    let done = false;
    if (isHangul) done = await typeHangulViaDebugger(tabId, ch, cfg);
    if (!done) await dbgSend(tabId, 'Input.insertText', { text: ch });
    typed++;
    const fast = /[ ,.!?·~]/.test(ch);
    await _sleep(_rand(
      fast ? Math.floor(cfg.minMs * 0.6) : cfg.minMs,
      fast ? Math.floor(cfg.maxMs * 0.7) : cfg.maxMs,
    ));
  }
  return typed;
}

// ── 블로그에 작성 서식(구분선·굵게·소제목) ──
const AUTOTYPE_FMT_KEY = 'hare.autotypeFormat';
function loadAutotypeFormat() {
  let v = {};
  try { v = JSON.parse(localStorage.getItem(AUTOTYPE_FMT_KEY) || '{}'); } catch (_) {}
  if (typeof v.divider === 'boolean') els.autotypeDivider.checked = v.divider;
  if (typeof v.bold === 'boolean') els.autotypeBold.checked = v.bold;
  if (typeof v.heading === 'boolean') els.autotypeHeading.checked = v.heading;
  if (v.hSize) els.autotypeHSize.value = String(v.hSize);
  if (v.hColor) els.autotypeHColor.value = v.hColor;
  if (typeof v.hColorOn === 'boolean') els.autotypeHColorOn.checked = v.hColorOn;
  if (typeof v.hFont === 'string') els.autotypeHFont.value = v.hFont;
}
function saveAutotypeFormat() {
  try {
    localStorage.setItem(AUTOTYPE_FMT_KEY, JSON.stringify({
      divider: els.autotypeDivider.checked, bold: els.autotypeBold.checked, heading: els.autotypeHeading.checked,
      hSize: els.autotypeHSize.value, hColor: els.autotypeHColor.value,
      hColorOn: els.autotypeHColorOn.checked, hFont: els.autotypeHFont.value,
    }));
  } catch (_) {}
}
if (els.autotypeDivider) {
  loadAutotypeFormat();
  for (const el of [els.autotypeDivider, els.autotypeBold, els.autotypeHeading, els.autotypeHSize, els.autotypeHColor, els.autotypeHColorOn, els.autotypeHFont]) {
    el.addEventListener('change', saveAutotypeFormat);
  }
}

// 소제목 추정: 문단(빈 줄로 나뉜 덩어리)의 첫 줄이 짧고(40자 이하) 마침표·느낌표로 안 끝나면 소제목.
// 본문 문장은 "~요./~다."로 끝나고 길다. 소제목은 앞뒤가 구분선이든, 바로 아래 본문이 붙든 문단 첫 줄에 온다.
// 첫 문단(첫 3줄)·> 줄·해시태그 줄은 제외.
function guessHeadings(body) {
  const out = [];
  const blocks = body.split(/\n\s*\n/);
  blocks.forEach((block, bi) => {
    if (bi === 0) return;
    const ls = block.split('\n').map(l => l.trim()).filter(Boolean);
    if (!ls.length) return;
    const l = ls[0];
    if (l.length > 40 || /^[>#]/.test(l) || /[.!…~]$/.test(l)) return;
    out.push(l);
  });
  return out;
}

// 구분선 넣을 줄 번호 — 사진 넣을 자리 표시용(하레가 나중에 지움).
// 그 줄 다음에 구분선: 문장이 끝나는 본문 줄, 소제목 줄, 문단 사이(빈 줄 앞) 줄.
// 제외: 정보 박스 항목 줄 사이("주소 : …" 다음에 항목이 이어질 때), 인용구(>) 줄 중간, 해시태그 줄, 마지막 줄.
function dividerLines(body, headings = []) {
  const lines = body.split('\n').map(l => l.trim());
  const heads = new Set(headings.map(h => String(h).trim()));
  const isInfo = (l) => /^>?\s*[^\s:：]{1,8}\s*[:：]\s/.test(l);
  const endsSentence = (l) => {
    const t = l.replace(/[\s\p{Extended_Pictographic}\uFE0F\u200d]+$/u, '');
    return /[.!?…~]["'”’)]*$/.test(t) || /(요|다|죠|네|까)$/.test(t);
  };
  const out = new Set();
  for (let i = 0; i < lines.length - 1; i++) {
    const l = lines[i], next = lines[i + 1];
    if (!l || l.startsWith('#')) continue;
    if (heads.has(l)) { out.add(i); continue; }
    if (!next) { out.add(i); continue; }                       // 문단 끝
    if (isInfo(l) && isInfo(next)) continue;                   // 정보 박스 항목 사이
    if (l.startsWith('>') && next.startsWith('>')) continue;   // 인용구 중간
    if (isInfo(l)) { out.add(i); continue; }                   // 정보 박스 마지막 항목
    if (endsSentence(l)) out.add(i);
  }
  return out;
}

// 2차 칸에서 하레가 직접 지정한 서식 표시 — 줄 앞 "## " = 소제목, "**문구**" = 굵게.
// 있으면 그것만 쓰고(자동 고르기 생략) 표시는 지운다. 입력·복사 모두 표시 없는 본문을 쓴다.
function extractMarkedHeadings(rawBody) {
  const marked = [], bolds = [];
  const body = rawBody.split('\n').map(l => {
    const m = /^\s*##\s+(.+?)\s*$/.exec(l);
    if (m) { marked.push(m[1].replace(/\*\*/g, '')); l = m[1]; }
    return l.replace(/\*\*([^*\n]+?)\*\*/g, (_, t) => { bolds.push(t.trim()); return t; });
  }).join('\n');
  return { body, marked, bolds };
}

// 서식 대상 고르기 — 원문(줄바꿈 전) 기준. 소제목은 모바일 줄바꿈에서 빼야 해서 먼저 고른다.
async function pickFormats(rawBody, marked = [], bolds = []) {
  const lines = rawBody.split('\n').map(l => l.trim());
  let headings = [], picks = [];
  const { apiKey } = await getSettings();
  // 소제목을 직접 지정(## )했으면 Gemini는 부르지 않는다
  if (apiKey && !marked.length) {
    try {
      const p = buildFormatPicks({ body: rawBody });
      const r = parseAnalysisJson(await generate({ apiKey, system: p.system, user: p.user, temperature: 0, jsonMode: true, disableThinking: true }));
      headings = Array.isArray(r?.headings) ? r.headings : [];
      // 굵게 자동 고르기는 하레 생각과 달라서 안 쓴다 — 굵게는 주소 + 직접 지정(**문구**)만
    } catch (e) { console.warn('[format picks] failed, fallback', e); }
  }
  // Gemini 결과(본문에 그대로 있는 짧은 줄만) + 규칙 추정을 합친다 — 한쪽만 믿으면 통째로 빠진다
  if (bolds.length) picks = bolds;
  if (marked.length) return { headings: [...new Set(marked)], picks };
  const fromAi = headings.map(h => String(h).trim()).filter(h => h.length <= 40 && lines.includes(h));
  return { headings: [...new Set([...fromAi, ...guessHeadings(rawBody)])], picks };
}

// 실제 입력할 본문 기준으로 서식 대상 목록 — [{ text, kind }] 본문 순서대로. 줄을 넘는 문구는 버린다.
function buildFormatItems(body, { headings, picks }, { bold, heading }) {
  const lines = body.split('\n').map(l => l.trim());
  const headSet = new Set(headings.filter(h => lines.includes(h)));
  const items = [];
  const posOf = (needle, kind) => {
    for (let i = 0; i < lines.length; i++) {
      if (kind === 'heading' ? lines[i] === needle : lines[i].includes(needle)) return i * 1000 + (kind === 'heading' ? 0 : lines[i].indexOf(needle));
    }
    return -1;
  };
  if (heading) for (const h of headSet) items.push({ text: h, kind: 'heading', pos: posOf(h, 'heading') });
  if (bold) {
    // 주소 : 다음 값
    for (const l of lines) {
      const m = /^>?\s*주소\s*[:：]\s*(.+)$/.exec(l);
      if (m) items.push({ text: m[1].trim(), kind: 'bold', pos: posOf(m[1].trim(), 'bold') });
    }
    // 한 줄 안의 정확한 부분 문자열만, 소제목·인용·해시태그 줄 제외
    for (const raw of picks) {
      const t = String(raw || '').trim();
      if (t.length < 2 || t.length > 40) continue;
      const i = lines.findIndex(l => l.includes(t) && !headSet.has(l) && !/^[>#]/.test(l));
      if (i < 0) continue;
      items.push({ text: t, kind: 'bold', pos: i * 1000 + lines[i].indexOf(t) });
    }
  }
  const seen = new Set();
  return items.filter(it => it.pos >= 0 && !seen.has(it.kind + it.text) && seen.add(it.kind + it.text))
    .sort((a, b) => a.pos - b.pos)
    .map(({ text, kind, pos }) => ({ text, kind, line: lines[Math.floor(pos / 1000)] }));
}

function autotypeFmtOpts() {
  return {
    size: Number(els.autotypeHSize.value) || 34,
    font: els.autotypeHFont.value,
    color: els.autotypeHColorOn.checked ? els.autotypeHColor.value : '',
  };
}
// 진짜 마우스 드래그로 글자 선택 — SE ONE은 debugger 입력으로 만든 선택만 자기 선택으로 인식한다.
async function dbgMouseSelect(tabId, a, b) {
  const ev = (type, p, extra = {}) => dbgSend(tabId, 'Input.dispatchMouseEvent', { type, x: p.x, y: p.y, ...extra });
  await ev('mouseMoved', a);
  await ev('mousePressed', a, { button: 'left', buttons: 1, clickCount: 1 });
  await _sleep(60);
  await ev('mouseMoved', { x: Math.round((a.x + b.x) / 2), y: Math.round((a.y + b.y) / 2) }, { button: 'left', buttons: 1 });
  await ev('mouseMoved', b, { button: 'left', buttons: 1 });
  await _sleep(60);
  await ev('mouseReleased', b, { button: 'left', buttons: 0, clickCount: 1 });
  await _sleep(150);
}

async function dbgEscape(tabId) {
  const k = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 };
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...k });
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...k });
  await _sleep(150);
}
// 위치 찾기 — 클릭 지점이 드롭다운·팝업에 덮여 있으면 Esc로 닫고 다시 잰다.
async function locateUncovered(tabId, it, cursor) {
  let loc = await runInEditorWith(tabId, locateFormatTargetPageScript, [it, cursor]);
  for (let k = 0; k < 2 && loc?.ok && loc.covered; k++) {
    await dbgEscape(tabId);
    loc = await runInEditorWith(tabId, locateFormatTargetPageScript, [it, cursor]);
  }
  return loc;
}

// 키보드 선택 — 끝 글자 뒤를 클릭해 캐럿을 두고 Shift+← 를 글자 수만큼. SE ONE이 직접 처리해서 드래그보다 확실하다.
async function dbgClickShiftSelect(tabId, endPt, len) {
  await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: endPt.x, y: endPt.y });
  await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: endPt.x, y: endPt.y, button: 'left', buttons: 1, clickCount: 1 });
  await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: endPt.x, y: endPt.y, button: 'left', buttons: 0, clickCount: 1 });
  await _sleep(120);
  const key = { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 8 };   // 8 = Shift
  for (let i = 0; i < len; i++) {
    await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
    await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  }
  await _sleep(150);
}

async function dbgTripleClick(tabId, p) {
  for (let c = 1; c <= 3; c++) {
    await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', buttons: 1, clickCount: c });
    await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', buttons: 0, clickCount: c });
    await _sleep(40);
  }
  await _sleep(150);
}

// 서식 적용(debugger가 붙어 있어야 함) + 결과 문구. 대상마다 위치 찾기 → 마우스 선택 → 툴바.
// 실패하면 툴바·드롭다운 구조를 진단 칸에 남긴다(버튼 이름 맞추기용).
async function applyFormatsToTab(tabId, items) {
  const opts = autotypeFmtOpts();
  const dbg = $('autotype-debug');
  let cursor = 0, bold = 0, heading = 0;
  const missing = [], failedHeads = [], errors = new Set();
  let debug = null;
  for (const it of items) {
    if (autoTypeAbort) break;
    if (it.kind === 'bold') {
      const loc = await locateUncovered(tabId, it, cursor);
      if (!loc?.ok) { missing.push(it.text); continue; }
      cursor = loc.cursor;
      if (loc.alreadyBold) { bold++; continue; }   // 토글이라 다시 누르면 풀림
      await dbgClickShiftSelect(tabId, loc.end, Array.from(it.text.trim()).length);
      let r = await runInEditorWith(tabId, applyToolbarFormatPageScript, ['bold', opts, it.text]);
      if (r?.selectFailed) {
        await dbgMouseSelect(tabId, loc.start, loc.end);
        r = await runInEditorWith(tabId, applyToolbarFormatPageScript, ['bold', opts, it.text]);
      }
      if (r && !r.selectFailed && !r.errors?.length) bold++;
      else {
        errors.add(r?.selectFailed ? '굵게 선택 안 됨' : (r?.errors || ['에디터 못 찾음']).join(','));
        debug = debug || r?.debug || (r?.selectFailed ? { boldSelect: { target: it.text, selected: r.selected, covered: loc.coverInfo || false } } : null);
      }
      continue;
    }
    // 소제목: 적용 → 실제 크기·글꼴 확인 → 안 됐으면 위치를 다시 재서 최대 3번
    const startCursor = cursor;
    let done = false, lastR = null, lastLoc = null;
    const attemptsLog = [];
    for (let attempt = 0; attempt < 3 && !done && !autoTypeAbort; attempt++) {
      const loc = await locateUncovered(tabId, it, startCursor);
      if (!loc?.ok) break;
      lastLoc = loc;
      // 1차 키보드 선택(클릭+Shift←), 2차 드래그, 3차 문단 세 번 클릭
      if (attempt === 0) await dbgClickShiftSelect(tabId, loc.end, Array.from(it.text.trim()).length);
      else if (attempt === 1) await dbgMouseSelect(tabId, loc.start, loc.end);
      else await dbgTripleClick(tabId, loc.start);
      lastR = await runInEditorWith(tabId, applyToolbarFormatPageScript, ['heading', opts, it.text]);
      if (!lastR) break;
      if (lastR.errors?.length) { lastR.errors.forEach(e => errors.add(e)); debug = debug || lastR.debug; }
      await _sleep(200);
      const v = await runInEditorWith(tabId, verifyHeadingFormatPageScript, [it, startCursor, opts]);
      done = !!v?.ok;
      if (!done) attemptsLog.push({ attempt, selected: lastR.selectFailed ? lastR.selected : '(선택 맞음)', covered: loc.coverInfo || false, verify: v });
    }
    if (!lastLoc) { missing.push(it.text); continue; }
    cursor = lastLoc.cursor;
    if (done) heading++;
    else {
      failedHeads.push(it.text);
      debug = debug || {};
      (debug.headingFails = debug.headingFails || []).push({ target: it.text, start: lastLoc.start, end: lastLoc.end, attempts: attemptsLog });
    }
  }
  if (dbg) {
    dbg.hidden = !debug;
    if (debug) dbg.querySelector('textarea').value = JSON.stringify(debug, null, 1);
  }
  let note = ` · 굵게 ${bold}·소제목 ${heading}`;
  if (failedHeads.length) note += ` (소제목 안 된 것: ${failedHeads.join(' / ')} — 직접 바꿔주세요)`;
  if (missing.length) note += ` (못 찾음 ${missing.length}: ${missing.slice(0, 3).join(' / ')})`;
  if (errors.size) note += ` (서식 실패: ${[...errors].join(', ')})`;
  return note;
}

// 이미 열린 글쓰기 탭에 서식만 다시 — 글을 다시 칠 필요 없이. mode: 'heading' | 'bold'
async function formatOnly(mode, btn) {
  const which = els.autotypeSource.value;
  const text = (which === 'stage1' ? lastStage1 : lastFinal) || '';
  const { body: rawBody, marked: markedHeadings, bolds } = extractMarkedHeadings(splitTitleBody(text).body);
  if (!rawBody.trim()) { setWriteStatus('서식 기준이 될 본문이 없어요', 'err'); return; }
  const tabs = await chrome.tabs.query({ url: ['https://blog.naver.com/*'] });
  const cands = tabs.filter(t => /Redirect=Write|postwrite|PostWriteForm/i.test(t.url || '')).sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  const tab = cands[0] || tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
  if (!tab) { setWriteStatus('열린 글쓰기 탭이 없어요', 'err'); return; }
  btn.disabled = true;
  try {
    setWriteStatus(mode === 'heading' ? '소제목 고르는 중...' : '굵게 할 곳 고르는 중...');
    const picked = await pickFormats(rawBody, markedHeadings, bolds);
    let body = rawBody;
    if (els.autotypeMobile.checked) {
      const hs = new Set(picked.headings);
      body = rawBody.split('\n').map(l => hs.has(l.trim()) ? l : mobileLineBreak(l)).join('\n');
    }
    const items = buildFormatItems(body, picked, { bold: mode === 'bold', heading: mode === 'heading' });
    if (!items.length) { setWriteStatus(mode === 'heading' ? '적용할 소제목이 없어요' : '굵게 할 곳이 없어요', 'err'); return; }
    const list = items.map(i => i.text).join(' / ');
    setWriteStatus(`${mode === 'heading' ? '소제목' : '굵게'} ${items.length}곳 적용 중: ${list} (그 탭을 그대로 두세요)`);
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    autoTypeAbort = false;
    await dbgAttach(tab.id);
    let note;
    try { note = await applyFormatsToTab(tab.id, items); }
    finally { await dbgDetach(tab.id); }
    setWriteStatus(`적용 끝${note}`, /실패|못|안 된/.test(note) ? 'warn' : 'ok');
  } catch (e) {
    const m = e?.message || String(e);
    setWriteStatus('서식 적용 실패: ' + (/Another debugger|already attached/i.test(m) ? m + ' — 그 탭의 DevTools(F12)를 닫고 다시' : m), 'err');
  } finally {
    btn.disabled = false;
  }
}
$('autotype-heading-only')?.addEventListener('click', (e) => formatOnly('heading', e.currentTarget));
$('autotype-bold-only')?.addEventListener('click', (e) => formatOnly('bold', e.currentTarget));

els.autotype.addEventListener('click', async () => {
  if (!myBlogId) { setWriteStatus('설정에서 블로그 ID부터 등록하세요', 'err'); return; }
  const which = els.autotypeSource.value;
  const text = (which === 'stage1' ? lastStage1 : lastFinal) || '';
  if (!text.trim()) { setWriteStatus('타이핑할 본문이 없습니다', 'err'); return; }
  const { title, body: markedBody } = splitTitleBody(text);
  const { body: rawBody, marked: markedHeadings, bolds: markedBolds } = extractMarkedHeadings(markedBody);
  // 모바일에서 한 문장이 여러 줄로 접히지 않게 짧게 끊어서 입력(초안 원문은 그대로)
  let body = els.autotypeMobile.checked ? mobileLineBreak(rawBody) : rawBody;
  if (!body.trim()) { setWriteStatus('본문이 비어 있어요 (초안 첫 줄은 제목으로 씁니다)', 'err'); return; }

  els.autotype.disabled = true;
  els.copy.disabled = true;
  els.autotypeStop.hidden = false;
  autoTypeAbort = false;
  const cfg = { ...(SPEED_PRESETS[els.autotypeSpeed.value] || SPEED_PRESETS.normal) };
  // 블로그 본문은 더 천천히 + 사람처럼 오타 교정(약 2%)
  cfg.minMs = Math.round(cfg.minMs * 1.6);
  cfg.maxMs = Math.round(cfg.maxMs * 1.6);
  cfg.typoRate = 0.02;
  let attached = false;
  try {
    // 0) 서식 대상(소제목·굵게) 고르기 — 입력할 본문 그대로 기준
    const wantBold = !!els.autotypeBold?.checked, wantHeading = !!els.autotypeHeading?.checked;
    let fmtItems = [];
    // 구분선 자리 계산용 소제목: 직접 지정(## ) 우선, 없으면 추정
    let dividerHeadings = markedHeadings.length ? markedHeadings : guessHeadings(rawBody);
    if (wantBold || wantHeading) {
      setWriteStatus('서식 고르는 중 (소제목·굵게)...');
      const picked = await pickFormats(rawBody, markedHeadings, markedBolds);
      // 소제목 줄은 모바일 줄바꿈에서 빼서 한 줄 그대로 입력
      if (els.autotypeMobile.checked && picked.headings.length) {
        const hs = new Set(picked.headings);
        body = rawBody.split('\n').map(l => hs.has(l.trim()) ? l : mobileLineBreak(l)).join('\n');
      }
      fmtItems = buildFormatItems(body, picked, { bold: wantBold, heading: wantHeading });
      dividerHeadings = picked.headings;
    }

    // 1) 글쓰기 새 탭 + 에디터 준비(작성중 글 팝업·도움말 정리)
    setWriteStatus('글쓰기 페이지 여는 중...');
    const tab = await openWriteTab(myBlogId);
    if (!tab?.id) { setWriteStatus('글쓰기 탭을 열지 못했어요', 'err'); return; }
    autoTypePostTab = tab;
    setWriteStatus('에디터 준비 중...');
    const prep = await waitEditorReady(tab.id);
    if (!prep) { setWriteStatus('에디터가 안 떴어요 — 로그인 상태나 글쓰기 페이지를 확인하세요', 'err'); return; }
    const prepNote = prep.dismissed?.length ? ` (${prep.dismissed.join(', ')})` : '';

    await dbgAttach(tab.id);
    attached = true;
    let typed = 0;
    let alignNote = '';
    let dividerCount = 0, dividerNote = '', fmtNote = '';
    try {
      // 2) 제목
      if (title && !autoTypeAbort) {
        setWriteStatus(`제목 입력 중...${prepNote}`);
        const ft = await runInEditor(tab.id, focusPostTitlePageScript);
        if (!ft?.ok) throw new Error(`제목 칸을 못 찾음: ${ft?.reason || 'unknown'}`);
        if (ft.existing) throw new Error('제목 칸이 비어 있지 않아요 — 이전 글이 복원된 것 같아요. 그 탭을 확인하세요');
        typed += await typeViaDebugger(tab.id, title, cfg);
        await _sleep(_rand(400, 800));
      }

      // 3) 본문
      if (!autoTypeAbort) {
        setWriteStatus('본문 포커스 중...');
        const fb = await runInEditor(tab.id, focusPostBodyPageScript);
        if (!fb?.ok) {
          const reason = fb?.reason || '에디터 프레임을 찾지 못함';
          throw new Error(`본문 입력 실패: ${reason}`);
        }
        setWriteStatus('본문에 타이핑 중... (이 탭/창을 그대로 두세요)');
        const hooks = {};
        if (els.autotypeDivider?.checked) {
          let dividerFails = 0;
          hooks.dividerAfter = dividerLines(body, dividerHeadings);
          hooks.insertDivider = async () => {
            if (dividerFails >= 2) return false;   // 두 번 연속 실패하면 그냥 빈 줄로
            const r = await runInEditor(tab.id, insertDividerPageScript);
            if (r?.ok) { dividerFails = 0; dividerCount++; return true; }
            dividerFails++;
            dividerNote = ` (구분선 실패: ${r?.reason || 'unknown'})`;
            return false;
          };
        }
        typed += await typeViaDebugger(tab.id, body, cfg, hooks);
      }

      // 3-1) 서식 — 글을 다 친 뒤 소제목·굵게 대상을 찾아 선택해서 한 번에 입힌다
      if (!autoTypeAbort && fmtItems.length) {
        const hs = fmtItems.filter(i => i.kind === 'heading').map(i => i.text);
        setWriteStatus(`서식 적용 중 — 소제목 ${hs.length}개: ${hs.join(' / ') || '없음'}`);
        fmtNote = await applyFormatsToTab(tab.id, fmtItems);
      }

      // 4) 가운데 정렬(모바일 최적) — 전체 선택(진짜 Cmd+A) 후 툴바 정렬 버튼 클릭
      if (!autoTypeAbort && els.autotypeCenter.checked) {
        setWriteStatus('가운데 정렬 적용 중...');
        await selectAllViaDebugger(tab.id);
        await _sleep(250);
        const a = await runInEditor(tab.id, applyCenterAlignPageScript);
        if (!a?.ok) alignNote = ` (정렬 실패: ${a?.reason || '에디터 프레임 못 찾음'} — 수동 정렬 필요)`;
      }
    } finally {
      await dbgDetach(tab.id);
      attached = false;
    }

    if (autoTypeAbort) { setWriteStatus(`중지됨 (${typed}자 입력) — 임시저장 안 함. 그 탭에서 확인하세요.`, ''); return; }

    // 5) 임시저장
    setWriteStatus('임시저장 중...');
    await _sleep(600);
    const sv = await runInEditor(tab.id, clickSaveDraftPageScript);
    const saveNote = sv?.saved ? '임시저장 완료'
      : sv?.ok ? `저장 버튼은 눌렀지만 확인 신호가 없어요 — 그 탭에서 저장됐는지 확인하세요`
      : `임시저장 실패(${sv?.reason || 'unknown'}) — 그 탭에서 직접 저장하세요`;
    const divNote = dividerCount ? ` · 구분선 ${dividerCount}개` : '';
    setWriteStatus(`${saveNote} · 제목+본문 ${typed}자${divNote}${dividerNote}${fmtNote}${alignNote}. 발행은 직접 하세요.`, sv?.saved && !alignNote && !dividerNote && !/실패|못/.test(fmtNote) ? 'ok' : '');
  } catch (err) {
    console.error(err);
    if (attached && autoTypePostTab) { try { await dbgDetach(autoTypePostTab.id); } catch (_) {} }
    const msg = /Cannot access|Another debugger|Debugger is already attached/i.test(err.message)
      ? `${err.message} — 이 탭의 DevTools(F12)를 닫고 다시 시도하세요`
      : err.message;
    setWriteStatus(`실패: ${msg}`, 'err');
  } finally {
    els.autotypeStop.hidden = true;
    els.autotype.disabled = false;
    els.copy.disabled = false;
    autoTypePostTab = null;
  }
});

els.autotypeStop.addEventListener('click', () => {
  autoTypeAbort = true;
  setWriteStatus('중지 요청됨...', '');
});


// ────────────────────────────────────────────────────────────
// 초안 입력 저장소
// ────────────────────────────────────────────────────────────
function readCurrentInputs() {
  const postType = document.querySelector('input[name="postType"]:checked').value;
  return {
    postType,
    contentKind: els.contentKind?.value || 'place',
    productItems: productItems.map((it) => ({ url: it.url || '', info: it.info || '' })),
    shoppingConnect: !!els.shoppingConnect?.checked,
    topic: els.topic.value,
    targetKeywords: els.targetKw.value,
    bodyKeywords: els.bodyKw?.value || '',
    userBody: els.userBody.value,
    placeInfo: els.placeInfo.value,
    menuPrice: els.menuPrice.value,
    sponsor: {
      keywords: els.spKeywords.value,
      hashtags: els.spHashtags.value,
      coupon: els.spCoupon.value,
      extra: els.spExtra.value,
    },
    spotner: { branch: els.sptBranch?.value || '', useCase: els.sptUseCase?.value || 'allday', checklist: spotnerChecklist },
    beauty: { checklist: kindChecklists.beauty },
    study: { checklist: kindChecklists.study },
    // 생성된 초안도 함께 저장 — 불러올 때 1차/2차 그대로 복원
    stage1: lastStage1 || '',
    final: lastFinal || '',
  };
}
function applyDraftInput(d) {
  if (!d) return;
  currentDraftId = d.id || null;
  const radio = document.querySelector(`input[name="postType"][value="${d.postType || 'normal'}"]`);
  if (radio) { radio.checked = true; radio.dispatchEvent(new Event('change', { bubbles: true })); }
  if (els.contentKind) els.contentKind.value = d.contentKind || 'place';
  // 신형: productItems 배열({url,info}) / 구형: 문자열 배열 or productInfo 문자열 폴백
  productItems = normProductItems(
    (Array.isArray(d.productItems) && d.productItems.length) ? d.productItems
      : (d.productInfo ? [d.productInfo] : []),
  );
  renderProductList();
  if (els.shoppingConnect) els.shoppingConnect.checked = !!d.shoppingConnect;
  applyContentKind();
  els.topic.value = d.topic || '';
  els.targetKw.value = d.targetKeywords || '';
  if (els.bodyKw) els.bodyKw.value = d.bodyKeywords || '';
  els.userBody.value = d.userBody || '';
  // 옛 초안의 참고 자료(refs)는 가게 정보 칸으로 합친다.
  els.placeInfo.value = [d.placeInfo, d.refs].map((t) => (t || '').trim()).filter(Boolean).join('\n\n');
  // 메뉴·가격표는 예전에 협찬 조건 안에 있었다 → 옛 초안은 sponsor.menu에서 끌어온다.
  els.menuPrice.value = d.menuPrice || (d.sponsor && d.sponsor.menu) || '';
  const sp = d.sponsor || {};
  els.spKeywords.value = sp.keywords || '';
  els.spHashtags.value = sp.hashtags || '';
  els.spCoupon.value = sp.coupon || '';
  updateCollapsedBadges();
  els.spExtra.value = sp.extra || '';
  if (els.sptBranch) els.sptBranch.value = d.spotner?.branch || '';
  if (els.sptUseCase) els.sptUseCase.value = d.spotner?.useCase || 'allday';
  spotnerChecklist = { ...(d.spotner?.checklist || {}) };
  renderSpotnerChecklist();
  kindChecklists = { beauty: { ...(d.beauty?.checklist || {}) }, study: { ...(d.study?.checklist || {}) } };
  renderBeautyChecklist();
  // 저장된 1차/2차 초안 복원
  lastStage1 = d.stage1 || '';
  lastFinal = d.final || '';
  els.outStage1.textContent = lastStage1;
  els.outFinal.textContent = lastFinal;
  updateDraftCounts();
  const hasOutput = !!(lastStage1 || lastFinal);
  els.copy.disabled = !hasOutput;
  els.autotype.disabled = !hasOutput;
  // 협찬 체크 재계산
  renderSponsorCheck(lastFinal ? verifyRequired(lastFinal) : null);
}
// 저장된 초안 목록 — 행 클릭 = 불러오기, 체크박스 = 선택(선택 삭제·전체 삭제).
const draftSelected = new Set();
function updateDraftSelUi(total) {
  const n = draftSelected.size;
  const delSel = $('draft-del-sel'), selAll = $('draft-sel-all');
  if (delSel) { delSel.disabled = !n; delSel.textContent = n ? `선택 삭제 (${n})` : '선택 삭제'; }
  if (selAll) { selAll.checked = !!total && n === total; selAll.indeterminate = n > 0 && n < total; }
}
// 지금 열려 있는 초안이 지워지면 연결을 끊는다(다음 저장이 새 초안으로 저장되게).
function afterDraftsDeleted(ids) {
  if (currentDraftId && (!ids || ids.includes(currentDraftId))) currentDraftId = null;
}
async function renderDraftList() {
  const list = await listDraftInputs();
  els.draftCount.textContent = list.length;
  for (const id of [...draftSelected]) if (!list.some((d) => d.id === id)) draftSelected.delete(id);
  els.draftList.innerHTML = '';
  for (const d of list) {
    const li = document.createElement('li');
    li.className = 'draft-panel-row' + (draftSelected.has(d.id) ? ' selected' : '');
    li.dataset.id = d.id;
    li.innerHTML = `
      <input type="checkbox" class="sel" ${draftSelected.has(d.id) ? 'checked' : ''} aria-label="선택" />
      <div class="info">
        <h4>${escapeHtml(d.name)}</h4>
        <div class="meta">${fmtDate(d.savedAt)} · ${d.postType === 'sponsor' ? '협찬글' : '일반글'}</div>
      </div>
      <button class="del-btn" type="button">삭제</button>
    `;
    // 행 전체 클릭 → 불러오기 (드로어 자동 닫힘)
    li.addEventListener('click', async (e) => {
      if (e.target.classList.contains('del-btn') || e.target.classList.contains('sel')) return;
      const item = await getDraftInput(d.id);
      applyDraftInput(item);
      toggleDraftPanel(false);
      setStatus(`"${item.name}" 불러옴`, 'ok');
    });
    li.querySelector('.sel').addEventListener('change', (e) => {
      if (e.target.checked) draftSelected.add(d.id); else draftSelected.delete(d.id);
      li.classList.toggle('selected', e.target.checked);
      updateDraftSelUi(list.length);
    });
    li.querySelector('.del-btn').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!(await confirmDialog('이 초안 입력을 삭제할까요?', { danger: true, okText: '삭제' }))) return;
      await deleteDraftInput(d.id);
      draftSelected.delete(d.id);
      afterDraftsDeleted([d.id]);
      await renderDraftList();
    });
    els.draftList.appendChild(li);
  }
  updateDraftSelUi(list.length);
}
$('draft-sel-all')?.addEventListener('change', async (e) => {
  const list = await listDraftInputs();
  draftSelected.clear();
  if (e.target.checked) for (const d of list) draftSelected.add(d.id);
  await renderDraftList();
});
$('draft-del-sel')?.addEventListener('click', async () => {
  const ids = [...draftSelected];
  if (!ids.length) return;
  if (!(await confirmDialog(`선택한 초안 ${ids.length}개를 삭제할까요? 되돌릴 수 없어요.`, { danger: true, okText: '삭제' }))) return;
  await deleteDraftInputs(ids);
  draftSelected.clear();
  afterDraftsDeleted(ids);
  await renderDraftList();
  setStatus(`초안 ${ids.length}개 삭제했어요`, 'ok');
});
$('draft-del-all')?.addEventListener('click', async () => {
  const n = (await listDraftInputs()).length;
  if (!n) return;
  if (!(await confirmDialog(`저장된 초안 ${n}개를 전부 삭제할까요? 되돌릴 수 없어요.`, { danger: true, okText: '전체 삭제' }))) return;
  await deleteDraftInputs();
  draftSelected.clear();
  afterDraftsDeleted();
  await renderDraftList();
  setStatus(`저장된 초안 ${n}개를 모두 삭제했어요`, 'ok');
});

function toggleDraftPanel(force) {
  const isOpen = els.draftPanel.dataset.open === 'true';
  const next = typeof force === 'boolean' ? force : !isOpen;
  els.draftPanel.dataset.open = String(next);
  els.draftBackdrop.dataset.open = String(next);
  els.toggleDrafts.setAttribute('aria-expanded', String(next));
}

els.toggleDrafts.addEventListener('click', async () => {
  const willOpen = els.draftPanel.dataset.open !== 'true';
  if (willOpen) await renderDraftList();
  toggleDraftPanel(willOpen);
});
els.draftPanelClose.addEventListener('click', () => toggleDraftPanel(false));
els.draftBackdrop.addEventListener('click', () => toggleDraftPanel(false));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && els.draftPanel.dataset.open === 'true') toggleDraftPanel(false);
});
function resetDraftForm() {
  // 폼 비우기
  const normal = document.querySelector('input[name="postType"][value="normal"]');
  if (normal) { normal.checked = true; normal.dispatchEvent(new Event('change', { bubbles: true })); }
  if (els.contentKind) els.contentKind.value = 'place';
  productItems = [{ url: '', info: '' }];
  renderProductList();
  if (els.shoppingConnect) els.shoppingConnect.checked = false;
  applyContentKind();
  els.topic.value = '';
  els.targetKw.value = '';
  if (els.bodyKw) els.bodyKw.value = '';
  els.userBody.value = '';
  els.placeInfo.value = '';
  els.menuPrice.value = '';
  els.spKeywords.value = '';
  els.spHashtags.value = '';
  els.spCoupon.value = '';
  updateCollapsedBadges();
  els.spExtra.value = '';
  if (els.sptBranch) els.sptBranch.value = '';
  spotnerChecklist = {};
  renderSpotnerChecklist();
  kindChecklists = { beauty: {}, study: {} };
  renderBeautyChecklist();
  // 결과 비우기
  lastStage1 = '';
  lastFinal = '';
  els.outStage1.textContent = '';
  els.outFinal.textContent = '';
  updateDraftCounts();
  els.copy.disabled = true;
  els.autotype.disabled = true;
  if (els.analyzeSummary) els.analyzeSummary.hidden = true;
  renderSponsorCheck(null);
  // 불러온 항목 추적 해제
  currentDraftId = null;
  // 스크래치도 비워 다음 재진입에 빈 폼으로 시작.
  try { chrome.storage.local.remove(SCRATCH_KEY); } catch (_) {}
  setStatus('새 초안 시작', 'ok');
  els.topic.focus();
}
els.draftNew.addEventListener('click', async () => {
  const hasContent = els.topic.value.trim() || els.userBody.value.trim() || lastStage1 || lastFinal;
  if (hasContent && !(await confirmDialog('현재 입력과 결과를 모두 비우고 새로 시작할까요?\n\n(저장된 항목은 그대로 남습니다)', { okText: '새로 시작' }))) return;
  resetDraftForm();
});

els.draftSave.addEventListener('click', async () => {
  const inputs = readCurrentInputs();
  const fallback = `초안 ${fmtDate(Date.now())}`;
  const name = (inputs.topic || '').trim() || fallback;
  // 불러온 초안이 있으면 그 항목에 덮어쓰기, 없으면 새로 생성
  const saved = await saveDraftInput({ id: currentDraftId || undefined, name, ...inputs });
  currentDraftId = saved.id;
  await renderDraftList();
  setStatus(currentDraftId === saved.id ? `"${name}" 갱신됨` : `"${name}" 저장됨`, 'ok');
});

// ────────────────────────────────────────────────────────────
// 입력 컬럼 접기/펴기
// ────────────────────────────────────────────────────────────
const COLLAPSE_KEY = 'draft_input_collapsed';
function applyCollapse(collapsed) {
  els.layout.classList.toggle('input-collapsed', collapsed);
  els.inputToggle.setAttribute('aria-expanded', String(!collapsed));
  els.inputToggle.querySelector('.input-toggle-label').textContent = collapsed ? '입력 펴기 ▶' : '◀ 입력 접기';
}
els.inputToggle.addEventListener('click', async () => {
  const next = !els.layout.classList.contains('input-collapsed');
  applyCollapse(next);
  try { await chrome.storage.local.set({ [COLLAPSE_KEY]: next }); } catch (_) {}
});

// 순위·진단 탭의 "유입 키워드 → 주제 추천"에서 넘어온 주제·대표 검색어를 입력칸에 채운다.
const PENDING_TOPIC_KEY = 'pending_draft_topic_v1';
async function applyPendingTopic() {
  try {
    const r = await chrome.storage.local.get(PENDING_TOPIC_KEY);
    const p = r[PENDING_TOPIC_KEY];
    if (!p) return;
    await chrome.storage.local.remove(PENDING_TOPIC_KEY);
    const normal = document.querySelector('input[name="postType"][value="normal"]');
    if (normal && !normal.checked) { normal.checked = true; normal.dispatchEvent(new Event('change', { bubbles: true })); }
    if (els.topic) els.topic.value = p.title || p.topic || '';
    if (els.targetKw) {
      els.targetKw.value = p.primaryKeyword || '';
      els.targetKw.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (els.bodyKw) {
      els.bodyKw.value = (p.longTail || []).filter(Boolean).join(', ');
      els.bodyKw.dispatchEvent(new Event('input', { bubbles: true }));
    }
    setStatus(`주제 추천에서 가져옴 — 대표 검색어 "${p.primaryKeyword || ''}". 방문 수기를 적고 생성하세요.`, 'ok');
    els.topic?.focus();
  } catch (_) {}
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[PENDING_TOPIC_KEY]?.newValue) applyPendingTopic();
});

// 초안 분석 탭에서 개선한 글을 2차로 받는다. 지금 열린 초안이 대상이면 2차 칸을 바로 바꾸고,
// 다른 저장 초안이 대상이면(저장소는 이미 갱신됨) 목록만 새로 그린다.
const PENDING_FINAL_KEY = 'pending_final_v1';
async function applyPendingFinal() {
  try {
    const p = (await chrome.storage.local.get(PENDING_FINAL_KEY))[PENDING_FINAL_KEY];
    if (!p || !p.final) return;
    await chrome.storage.local.remove(PENDING_FINAL_KEY);
    if (!p.id || p.id === currentDraftId) {
      lastFinal = p.final;
      els.outFinal.textContent = lastFinal;
      updateDraftCounts();
      try { renderSponsorCheck(verifySponsor(lastFinal, readSponsor())); } catch (_) {}
      els.copy.disabled = false;
      els.autotype.disabled = false;
      persistForAnalysis();
      setStatus('초안 분석에서 개선한 글을 2차에 반영했어요.', 'ok');
    } else {
      await renderDraftList();
      setStatus('초안 분석에서 개선한 글이 저장된 다른 초안의 2차에 반영됐어요. 목록에서 불러오면 보여요.', 'ok');
    }
  } catch (_) {}
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[PENDING_FINAL_KEY]?.newValue) applyPendingFinal();
});

async function init() {
  const s = await getSettings();
  myBlogId = s.myBlogId;
  if (!myBlogId) {
    setStatus('설정에서 블로그 ID를 먼저 등록하세요', 'err');
  }
  try {
    const r = await chrome.storage.local.get(COLLAPSE_KEY);
    applyCollapse(!!r[COLLAPSE_KEY]);
  } catch (_) { applyCollapse(false); }
  initCollapsibleBoxes();
  await loadSpotnerKeep();
  renderSpotnerChecklist();
  await Promise.all([renderStyleList(), renderDraftList()]);
  // 작업 중이던 상태(입력·1차·2차) 복원 — 탭을 닫았다 열어도 2차가 사라지지 않게.
  try {
    const sc = (await chrome.storage.local.get(SCRATCH_KEY))[SCRATCH_KEY];
    if (sc && (sc.stage1 || sc.final || sc.topic || sc.userBody || Object.keys(sc.spotner?.checklist || {}).length)) applyDraftInput(sc);
  } catch (_) {}
  await applyPendingTopic();
  await applyPendingFinal();
}
init();

// ── 1차·2차 영역 드래그 크기 조절 ──────────────────────────────
// 가운데 구분선을 끌어 1차/2차 박스 비율을 조절. 세로 배치(기본)=위아래,
// 가로 배치(≥1100px)=좌우. 브레이크포인트를 넘으면 인라인 크기를 초기화해
// CSS 기본값(반반)으로 되돌린다.
// ── 입력 칸 ↔ 1·2차 칸 너비 드래그 ─────────────────────────────
// 큰 창(≥900px)에서 가운데 바를 끌면 입력 칸 너비(--input-w)가 바뀐다. 너비는 기억, 더블클릭하면 기본(360px).
(function initColResizer() {
  const layout = els.layout || document.getElementById('layout');
  const bar = document.getElementById('col-resizer');
  if (!layout || !bar) return;
  const KEY = 'draft_input_width_v1';
  const MIN = 280, OUT_MIN = 360;
  const clamp = (w) => Math.max(MIN, Math.min(layout.getBoundingClientRect().width - OUT_MIN, w));
  const apply = (w) => layout.style.setProperty('--input-w', `${Math.round(clamp(w))}px`);
  try { const saved = parseInt(localStorage.getItem(KEY), 10); if (saved) apply(saved); } catch (_) {}
  let dragging = false;
  bar.addEventListener('pointerdown', (e) => {
    dragging = true;
    bar.classList.add('dragging');
    try { bar.setPointerCapture(e.pointerId); } catch {}
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });
  bar.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    apply(e.clientX - layout.getBoundingClientRect().left);
  });
  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    bar.classList.remove('dragging');
    document.body.style.userSelect = '';
    try { bar.releasePointerCapture(e.pointerId); } catch {}
    try { localStorage.setItem(KEY, String(parseInt(layout.style.getPropertyValue('--input-w'), 10) || '')); } catch (_) {}
  };
  bar.addEventListener('pointerup', end);
  bar.addEventListener('pointercancel', end);
  bar.addEventListener('dblclick', () => {
    layout.style.removeProperty('--input-w');
    try { localStorage.removeItem(KEY); } catch (_) {}
  });
  // 창을 줄이면 저장된 너비가 출력 칸을 밀어내지 않게 다시 맞춘다.
  window.addEventListener('resize', () => {
    const cur = parseInt(layout.style.getPropertyValue('--input-w'), 10);
    if (cur) apply(cur);
  });
})();

(function initPaneResizer() {
  const split = document.getElementById('output-view');
  const resizer = document.getElementById('pane-resizer');
  if (!split || !resizer) return;
  const GUTTER = 8, MIN = 70;
  const isHorizontal = () => window.matchMedia('(min-width: 1100px)').matches;
  let dragging = false;

  let finalH = 0;
  resizer.addEventListener('pointerdown', (e) => {
    dragging = true;
    finalH = Math.max(MIN, resizer.nextElementSibling?.getBoundingClientRect().height || MIN);
    resizer.classList.add('dragging');
    try { resizer.setPointerCapture(e.pointerId); } catch {}
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });

  resizer.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const rect = split.getBoundingClientRect();
    if (isHorizontal()) {
      let x = e.clientX - rect.left;
      x = Math.max(MIN, Math.min(rect.width - MIN - GUTTER, x));
      split.style.gridTemplateColumns = `${x}px ${GUTTER}px 1fr`;
      split.style.gridTemplateRows = '1fr';
    } else {
      // 세로 배치: 2차 높이는 그대로 두고 1차만 늘리고 줄인다 → 전체가 길어지면
      // 출력 칸이 스크롤된다(반반 고정 높이 안에서만 나눠 갖던 탓에 1차를 못 키웠음).
      let y = e.clientY - rect.top;
      y = Math.max(MIN, y);
      split.style.flex = 'none';
      split.style.gridTemplateRows = `${y}px ${GUTTER}px ${finalH}px`;
      split.style.gridTemplateColumns = '1fr';
    }
  });

  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    resizer.classList.remove('dragging');
    document.body.style.userSelect = '';
    try { resizer.releasePointerCapture(e.pointerId); } catch {}
  };
  resizer.addEventListener('pointerup', end);
  resizer.addEventListener('pointercancel', end);
  // 더블클릭으로 반반 리셋
  resizer.addEventListener('dblclick', () => {
    split.style.gridTemplateRows = '';
    split.style.gridTemplateColumns = '';
    split.style.flex = '';
  });

  let wasHorizontal = isHorizontal();
  window.addEventListener('resize', () => {
    const now = isHorizontal();
    if (now !== wasHorizontal) {
      wasHorizontal = now;
      split.style.gridTemplateRows = '';
      split.style.gridTemplateColumns = '';
      split.style.flex = '';
    }
  });
})();

// ── 손님 모드 ────────────────────────────────────────────────
// 켜지면 자동작성(블로그에 작성) 관련 UI(.guest-hide)를 숨긴다. 설정에서 켜고 끄며,
// 사이드패널이 열려 있어도 storage 변경을 감지해 즉시 반영한다.
function applyGuestMode(on) {
  document.body.classList.toggle('guest-mode', !!on);
}
getGuestMode().then(applyGuestMode).catch(() => {});
if (chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[GUEST_MODE_KEY]) applyGuestMode(changes[GUEST_MODE_KEY].newValue === true);
  });
}
