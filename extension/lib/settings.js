const KEYS = {
  apiKey: 'gemini_api_key',
  myBlogId: 'my_blog_id',
  recentN: 'recent_posts_n',
  styleStore: 'style_store_v2',
  draftStore: 'draft_inputs_v1',
  analysisStore: 'analysis_history_v1',
  replyStore: 'reply_store_v1',
  visitStore: 'visitback_store_v1',
  neighborStore: 'neighbor_store_v1',
  friendFeedStore: 'friend_feed_store_v1',
  addNeighborStore: 'add_neighbor_store_v1',
  addNeighborMsg: 'add_neighbor_msg_v1',
  friendsStore: 'friends_v1',
  chunkSize: 'batch_chunk_size_v1',
  cooldownMin: 'batch_cooldown_min_v1',
  spamKeywords: 'spam_keywords_v1',
  hiddenTabs: 'hidden_tabs_v1',
};

// 사이드패널 탭 보이기/숨기기 — 남이 내 크롬을 볼까 봐 특정 탭을 화면에서 감추는 용도.
// 저장 형태: 숨긴 탭 이름(data-tab) 배열. 비어 있으면 전부 표시. (기능은 그대로, 표시만 감춤)
export const HIDDEN_TABS_KEY = KEYS.hiddenTabs;

export async function getHiddenTabs() {
  const data = await chrome.storage.local.get(KEYS.hiddenTabs);
  const v = data[KEYS.hiddenTabs];
  return Array.isArray(v) ? v.map(String) : [];
}
export async function setHiddenTabs(list) {
  const arr = Array.isArray(list) ? [...new Set(list.map(String))] : [];
  await chrome.storage.local.set({ [KEYS.hiddenTabs]: arr });
}

// ────────────────────────────────────────────────────────────
// 스팸/광고 댓글 키워드 — 체험단·부업 등 답글 달기 싫은 댓글을 자동 제외한다.
// 댓글 본문이나 닉네임에 키워드가 들어가면 미답글/대상에서 빠진다.
// ────────────────────────────────────────────────────────────
const DEFAULT_SPAM_KEYWORDS = [
  '체험단', '부업', '재택', '투잡', '수익', '디엠', '디엠주세요',
  '쪽지', '쪽지주세요', '카톡주세요', '상담',
];

export async function getSpamKeywords() {
  const data = await chrome.storage.local.get(KEYS.spamKeywords);
  const v = data[KEYS.spamKeywords];
  if (!Array.isArray(v)) return [...DEFAULT_SPAM_KEYWORDS];
  return v;
}

export async function setSpamKeywords(list) {
  const arr = (Array.isArray(list) ? list : [])
    .map(s => String(s || '').trim())
    .filter(Boolean);
  // 중복 제거
  await chrome.storage.local.set({ [KEYS.spamKeywords]: [...new Set(arr)] });
}

// 공백을 제거해 "카톡 주세요" ↔ "카톡주세요" 변형을 모두 잡는다.
function normalizeForSpam(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, '');
}

// 댓글이 스팸 키워드에 걸리면 매칭된 키워드를 반환, 아니면 ''.
export function matchSpamKeyword({ contents, userName } = {}, keywords) {
  if (!keywords?.length) return '';
  const hay = normalizeForSpam(`${contents || ''} ${userName || ''}`);
  if (!hay) return '';
  for (const kw of keywords) {
    const k = normalizeForSpam(kw);
    if (k && hay.includes(k)) return kw;
  }
  return '';
}

// ────────────────────────────────────────────────────────────
// 묶음 휴식 — N개 등록할 때마다 M분 쉬어 단기 속도제한을 피한다.
// chunkSize=0 이면 휴식 없이 연속 진행.
// ────────────────────────────────────────────────────────────
const DEFAULT_CHUNK_SIZE = 20;
const DEFAULT_COOLDOWN_MIN = 5;

export async function getBatchPacing() {
  const data = await chrome.storage.local.get([KEYS.chunkSize, KEYS.cooldownMin]);
  const chunk = Number(data[KEYS.chunkSize]);
  const cool = Number(data[KEYS.cooldownMin]);
  return {
    chunkSize: Number.isFinite(chunk) && chunk >= 0 ? Math.round(chunk) : DEFAULT_CHUNK_SIZE,
    cooldownMin: Number.isFinite(cool) && cool > 0 ? cool : DEFAULT_COOLDOWN_MIN,
  };
}

export async function setBatchPacing({ chunkSize, cooldownMin }) {
  const patch = {};
  if (chunkSize !== undefined) {
    const v = Number(chunkSize);
    patch[KEYS.chunkSize] = Number.isFinite(v) && v >= 0 ? Math.round(v) : DEFAULT_CHUNK_SIZE;
  }
  if (cooldownMin !== undefined) {
    const v = Number(cooldownMin);
    patch[KEYS.cooldownMin] = Number.isFinite(v) && v > 0 ? v : DEFAULT_COOLDOWN_MIN;
  }
  await chrome.storage.local.set(patch);
}

// ────────────────────────────────────────────────────────────
// 지인 명단 (friends_v1)
// 구조: [{ blogId, nickname, memo, addedAt }]
// 식별 키는 blogId. 댓글/답방/이웃 새글 탭에서 카드 분리할 때 사용.
// ────────────────────────────────────────────────────────────
export async function listFriends() {
  const data = await chrome.storage.local.get(KEYS.friendsStore);
  return Array.isArray(data[KEYS.friendsStore]) ? data[KEYS.friendsStore] : [];
}
export async function addFriend({ blogId, nickname, memo }) {
  const id = String(blogId || '').trim();
  const nick = String(nickname || '').trim();
  if (!id && !nick) throw new Error('블로그 ID 또는 닉네임 중 하나는 필수입니다');
  const list = await listFriends();
  if (id && list.some(f => f.blogId === id)) throw new Error(`이미 등록된 블로그 ID: ${id}`);
  if (!id && list.some(f => !f.blogId && f.nickname === nick)) throw new Error(`이미 등록된 닉네임: ${nick}`);
  list.push({
    blogId: id,
    nickname: nick,
    memo: String(memo || '').trim(),
    addedAt: Date.now(),
  });
  await chrome.storage.local.set({ [KEYS.friendsStore]: list });
  return list;
}
export async function updateFriend(blogId, patch) {
  const list = await listFriends();
  const idx = list.findIndex(f => f.blogId === blogId);
  if (idx < 0) return list;
  list[idx] = { ...list[idx], ...patch, blogId: list[idx].blogId };
  await chrome.storage.local.set({ [KEYS.friendsStore]: list });
  return list;
}
export async function removeFriend(key) {
  // key는 blogId 또는 (blogId 없는 항목의) nickname 둘 다 매칭. friends.js에서 둘 중 하나로 호출.
  const list = await listFriends();
  const next = list.filter(f => f.blogId !== key && !(!f.blogId && f.nickname === key));
  await chrome.storage.local.set({ [KEYS.friendsStore]: next });
  return next;
}
export async function isFriend({ blogId, nickname } = {}) {
  const list = await listFriends();
  return list.some(f => (blogId && f.blogId === blogId) || (nickname && !f.blogId && f.nickname === nickname));
}
export async function getFriendsMatcher() {
  // 카드 렌더링 시 한 번 가져와 빠르게 판별. blogId 매칭이 우선, 닉네임은 blogId 미등록 지인 매칭용.
  const list = await listFriends();
  const blogIds = new Set(list.filter(f => f.blogId).map(f => f.blogId));
  const nicknamesOnly = new Set(list.filter(f => !f.blogId && f.nickname).map(f => f.nickname));
  return {
    match: ({ blogId, nickname }) =>
      (!!blogId && blogIds.has(blogId)) || (!!nickname && nicknamesOnly.has(nickname)),
    size: list.length,
  };
}

// 카드 렌더링용: friends store를 모듈 레벨에 캐시하고, 변경 시 자동으로 다시 가져오게 한다.
// onRefresh 콜백으로 친구가 추가/삭제될 때 카드 다시 그리도록 트리거.
export function subscribeFriendsMatcher(onChange) {
  let matcher = { match: () => false, size: 0 };
  let ready = false;
  const refresh = async () => {
    matcher = await getFriendsMatcher();
    ready = true;
    onChange?.(matcher);
  };
  refresh();
  if (chrome?.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes[KEYS.friendsStore]) refresh();
    });
  }
  return {
    isReady: () => ready,
    match: (...args) => matcher.match(...args),
    size: () => matcher.size,
  };
}

// 네이버 블로그 URL에서 blogId 추출. 못 찾으면 null.
export function parseBlogIdFromUrl(url) {
  if (!url) return null;
  const s = String(url).trim();
  try {
    const u = new URL(/^https?:/.test(s) ? s : `https://${s}`);
    if (!/blog\.naver\.com$/i.test(u.hostname.replace(/^m\./i, ''))) return null;
    const qpId = u.searchParams.get('blogId');
    if (qpId) return qpId;
    // path 형태: /{blogId} 또는 /{blogId}/{logNo}
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length && !/\.naver$/i.test(parts[0])) return parts[0];
    return null;
  } catch (_) { return null; }
}

// ────────────────────────────────────────────────────────────
// 이웃 답방 저장소 (visitback_store_v1)
// 구조: { [blogId]: {
//   blogId, userName, fromPosts:[logNo,...], submittedCount,
//   latestPost: { logNo, title, link } | null,
//   draft, edited, submittedAt, submittedText,
//   attemptedAt, lastReason
// }}
// ────────────────────────────────────────────────────────────
export async function getVisitStore() {
  const data = await chrome.storage.local.get(KEYS.visitStore);
  return data[KEYS.visitStore] || {};
}
export async function setVisitStore(store) {
  await chrome.storage.local.set({ [KEYS.visitStore]: store });
}
export async function clearVisitStore() {
  await chrome.storage.local.set({ [KEYS.visitStore]: {} });
}

// ────────────────────────────────────────────────────────────
// 이웃 새글 저장소 (neighbor_store_v1)
// 구조: { [postKey]: {
//   postKey: `${blogId}_${logNo}`,
//   blogId, userName, logNo, title, brief, link, addDateText, commentEnable,
//   draft, edited, submittedAt, submittedText, attemptedAt, lastReason,
//   skippedAt, skipReason,            // 댓글창 없음 등 자동 건너뜀
//   excludedAt,                       // 사용자가 영구 제외 (글 단위)
//   bloggerExcludedAt,                // 사용자가 영구 제외 (이 블로거의 모든 글)
//   firstSeenAt
// }}
// ────────────────────────────────────────────────────────────
export async function getNeighborStore() {
  const data = await chrome.storage.local.get(KEYS.neighborStore);
  return data[KEYS.neighborStore] || {};
}
export async function setNeighborStore(store) {
  await chrome.storage.local.set({ [KEYS.neighborStore]: store });
}
export async function clearNeighborStore() {
  await chrome.storage.local.set({ [KEYS.neighborStore]: {} });
}

// 지인 새글 저장소 (friend_feed_store_v1)
// 지인(friends_v1) 각각의 RSS 최근 글을 추적한다. blogId 단위로 키.
// 구조: { [blogId]: {
//   blogId, userName, memo,
//   recentPosts: [{ logNo, title, link, description }],  // 최근 N글(최신순, 후보 목록)
//   postIdx,                                             // 현재 활성 글 인덱스(첫 미처리 글)
//   newestLogNo,                                         // 마지막 조회 시 최신 logNo(새 글 판별용)
//   done: { [logNo]: { type:'submitted'|'skipped', at, text?, reason? } },  // 글별 처리 이력
//   draft, edited, draftType,                            // 활성 글 기준 초안
//   lastReason, attemptedAt, firstSeenAt
// }}
// 활성 글이 바뀌면 이전 글 기준 초안은 폐기한다. 이미 처리(댓글/건너뜀)한 글은 postIdx가 건너뛴다.
// ────────────────────────────────────────────────────────────
export async function getFriendFeedStore() {
  const data = await chrome.storage.local.get(KEYS.friendFeedStore);
  return data[KEYS.friendFeedStore] || {};
}
export async function setFriendFeedStore(store) {
  await chrome.storage.local.set({ [KEYS.friendFeedStore]: store });
}
export async function clearFriendFeedStore() {
  await chrome.storage.local.set({ [KEYS.friendFeedStore]: {} });
}

// ────────────────────────────────────────────────────────────
// 이웃 추가(서로이웃 신청) 저장소 (add_neighbor_store_v1)
// 구조: { [blogId]: {
//   blogId, userName, sourceUrl, sourceTitle,
//   commentSnippet,                  // 그 사람이 그 글에 단 댓글 일부 (참고용)
//   requestedAt, requestStatus,      // 'sent' | 'already-neighbor' | 'failed' | null
//   reason,                          // 실패 사유
//   excludedAt
// }}
// ────────────────────────────────────────────────────────────
export async function getAddNeighborStore() {
  const data = await chrome.storage.local.get(KEYS.addNeighborStore);
  return data[KEYS.addNeighborStore] || {};
}
export async function setAddNeighborStore(store) {
  await chrome.storage.local.set({ [KEYS.addNeighborStore]: store });
}
export async function clearAddNeighborStore() {
  await chrome.storage.local.set({ [KEYS.addNeighborStore]: {} });
}

// 이웃 추가 신청 메시지 (서로이웃 신청 시 상대 판에 표시되는 한두 줄)
const DEFAULT_ADD_NEIGHBOR_MSG =
  '안녕하세요, 하레입니다! 🤍 단순히 숫자만 늘리는 이웃이 아니라, 꾸준히 방문하고 답방 가며 찐소통할 이웃을 찾고 있어요. 정성스러운 포스팅 잘 보고 갑니다. 우리 서로 좋은 자극 주고받으며 함께 성장해요!';

export async function getAddNeighborMessage() {
  const data = await chrome.storage.local.get(KEYS.addNeighborMsg);
  return data[KEYS.addNeighborMsg] || DEFAULT_ADD_NEIGHBOR_MSG;
}
export async function setAddNeighborMessage(msg) {
  await chrome.storage.local.set({ [KEYS.addNeighborMsg]: String(msg || '').slice(0, 200) });
}

export async function getSettings() {
  const data = await chrome.storage.local.get([
    KEYS.apiKey, KEYS.myBlogId, KEYS.recentN,
  ]);
  return {
    apiKey: data[KEYS.apiKey] || '',
    myBlogId: data[KEYS.myBlogId] || '',
    recentN: Number(data[KEYS.recentN]) || 5,
  };
}

export async function saveSettings({ apiKey, myBlogId, recentN }) {
  const patch = {};
  if (apiKey !== undefined) patch[KEYS.apiKey] = apiKey;
  if (myBlogId !== undefined) patch[KEYS.myBlogId] = myBlogId;
  if (recentN !== undefined) patch[KEYS.recentN] = Number(recentN) || 5;
  await chrome.storage.local.set(patch);
}

// 스타일 학습 글 저장소 (영구, 수동 관리)
// 구조: { [blogId]: [ { logNo, title, body, url, savedAt } ] }

async function getStore() {
  const data = await chrome.storage.local.get(KEYS.styleStore);
  return data[KEYS.styleStore] || {};
}
async function setStore(store) {
  await chrome.storage.local.set({ [KEYS.styleStore]: store });
}

export async function listStyleSamples(blogId) {
  if (!blogId) return [];
  const store = await getStore();
  return (store[blogId] || []).slice().sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
}

export async function addStyleSamples(blogId, items) {
  if (!blogId || !items?.length) return [];
  const store = await getStore();
  const existing = store[blogId] || [];
  const existingIds = new Set(existing.map(x => x.logNo));
  const added = [];
  for (const it of items) {
    if (!it.logNo || existingIds.has(it.logNo)) continue;
    const row = {
      logNo: it.logNo,
      title: it.title || `(글 #${it.logNo})`,
      body: it.body || '',
      url: it.url || '',
      savedAt: Date.now(),
    };
    existing.push(row);
    existingIds.add(it.logNo);
    added.push(row);
  }
  store[blogId] = existing;
  await setStore(store);
  return added;
}

export async function deleteStyleSample(blogId, logNo) {
  const store = await getStore();
  const list = store[blogId] || [];
  store[blogId] = list.filter(x => x.logNo !== logNo);
  await setStore(store);
}

export async function clearStyleSamples(blogId) {
  const store = await getStore();
  delete store[blogId];
  await setStore(store);
}

// 초안 입력 저장소 — 주제/본문/참고/협찬조건을 이름 붙여 저장.
// 구조: [ { id, name, savedAt, postType, topic, userBody, refs, sponsor:{...} } ]
async function getDraftStore() {
  const data = await chrome.storage.local.get(KEYS.draftStore);
  return data[KEYS.draftStore] || [];
}
async function setDraftStore(list) {
  await chrome.storage.local.set({ [KEYS.draftStore]: list });
}

export async function listDraftInputs() {
  const list = await getDraftStore();
  return list.slice().sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
}

export async function saveDraftInput(input) {
  const list = await getDraftStore();
  const id = input.id || `d_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const idx = list.findIndex(x => x.id === id);
  const row = { ...input, id, savedAt: Date.now() };
  if (idx >= 0) list[idx] = row;
  else list.push(row);
  await setDraftStore(list);
  return row;
}

export async function deleteDraftInput(id) {
  const list = await getDraftStore();
  await setDraftStore(list.filter(x => x.id !== id));
}

export async function getDraftInput(id) {
  const list = await getDraftStore();
  return list.find(x => x.id === id) || null;
}

// 분석 기록 저장소 — URL/초안 분석 결과를 이력으로 보관(불러오기용).
// 구조: [ { id, savedAt, mode, title, inputText, url, local, gemini, exposure } ]
const ANALYSIS_MAX = 50;
async function getAnalysisStore() {
  const data = await chrome.storage.local.get(KEYS.analysisStore);
  return data[KEYS.analysisStore] || [];
}
export async function listAnalyses() {
  const list = await getAnalysisStore();
  return list.slice().sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
}
export async function saveAnalysis(rec) {
  const list = await getAnalysisStore();
  const row = { ...rec, id: rec.id || `a_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, savedAt: Date.now() };
  const idx = rec.id ? list.findIndex(x => x.id === rec.id) : -1;
  if (idx >= 0) list[idx] = row; else list.unshift(row);
  await chrome.storage.local.set({ [KEYS.analysisStore]: list.slice(0, ANALYSIS_MAX) });
  return row;
}
export async function deleteAnalysis(id) {
  const list = await getAnalysisStore();
  await chrome.storage.local.set({ [KEYS.analysisStore]: list.filter(x => x.id !== id) });
}
export async function clearAnalyses() {
  await chrome.storage.local.set({ [KEYS.analysisStore]: [] });
}
export async function getAnalysis(id) {
  const list = await getAnalysisStore();
  return list.find(x => x.id === id) || null;
}

// ────────────────────────────────────────────────────────────
// 내 글 답글 영구 저장소
// 구조: { [logNo]: { post: {title, link, logNo}, summary, fetchedAt, comments: [
//   { commentNo, parentCommentNo, userName, userBlogUrl, contents, regTime,
//     hasReplies, isMine, replyAllCount,
//     draft, edited,
//     submittedAt, submittedText, sourceLogNo, sourcePostTitle
//   }
// ]}}
// "submittedAt 있는 댓글" = 내가 답글 단 기록 — 이웃 답방에서 끌어 쓸 수 있음.
// ────────────────────────────────────────────────────────────
export async function getReplyStore() {
  const data = await chrome.storage.local.get(KEYS.replyStore);
  return data[KEYS.replyStore] || {};
}
export async function setReplyStore(store) {
  await chrome.storage.local.set({ [KEYS.replyStore]: store });
}
export async function clearReplyStore() {
  await chrome.storage.local.set({ [KEYS.replyStore]: {} });
}

// 답글 단 기록만 평탄화해서 리스트로 (이웃 답방 탭에서 사용 예정)
export async function listSubmittedReplies() {
  const store = await getReplyStore();
  const out = [];
  for (const logNo of Object.keys(store)) {
    const post = store[logNo];
    for (const c of post.comments || []) {
      if (c.submittedAt) {
        out.push({
          ...c,
          sourceLogNo: logNo,
          sourcePostTitle: post.post?.title || '',
        });
      }
    }
  }
  return out.sort((a, b) => (b.submittedAt || 0) - (a.submittedAt || 0));
}
