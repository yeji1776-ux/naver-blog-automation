// 외부 제품 상세페이지(쿠팡·스마트스토어·브랜드몰 등)를 잠깐 백그라운드 탭으로 열어
// 렌더된 텍스트 + 구조화 데이터(JSON-LD·og 메타)를 긁어온다.
// 쿠팡·스마트스토어는 SPA라 단순 fetch로는 본문이 비어, 탭에서 JS 렌더 후 스크랩해야 한다.
// (host_permissions에 https://*/* 가 있어야 executeScript 주입이 된다)

const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime.lastError || !tab) return resolve(false);
        if (tab.status === 'complete') return resolve(true);
        if (Date.now() - started > timeoutMs) return resolve(true); // 타임아웃이어도 있는 것만 긁는다
        setTimeout(tick, 300);
      });
    };
    tick();
  });
}

// 페이지 안에서 실행(async) — 지연로딩(lazy) 유도 위해 스크롤 후, 직렬화 가능한 데이터만 반환.
async function extractProductPageScript() {
  const _s = (ms) => new Promise((r) => setTimeout(r, ms));
  const scrollPass = async () => {
    let y = 0;
    const step = Math.max(700, window.innerHeight || 800);
    for (let i = 0; i < 30; i++) {
      const docH = document.body ? document.body.scrollHeight : 0;
      if (y >= docH) break;
      y += step;
      window.scrollTo(0, y);
      await _s(220);
    }
  };
  // "상품설명 더보기" 같은 펼치기 버튼을 눌러 접힌 상세설명을 노출시킨다(29cm 등).
  const clickExpanders = async () => {
    const wantRe = /더\s*보기|상세\s*보기|상품\s*설명|상품\s*정보|펼치기|전체\s*보기|자세히\s*보기/;
    const skipRe = /리뷰|후기|문의|배송|교환|반품|장바구니|구매|담기|로그인|쿠폰|이벤트/;
    let clicked = 0;
    for (const el of document.querySelectorAll('button, [role="button"], a, span, div')) {
      const t = (el.innerText || el.textContent || '').trim();
      if (!t || t.length > 18) continue;
      if (!wantRe.test(t) || skipRe.test(t)) continue;
      if (el.tagName === 'A') { const h = el.getAttribute('href'); if (h && h !== '#' && !/^javascript:/i.test(h)) continue; }
      try { el.scrollIntoView({ block: 'center' }); el.click(); clicked++; } catch (_) { /* noop */ }
      if (clicked >= 6) break;
    }
    return clicked;
  };
  // 상세컷·본문이 스크롤/펼치기 후에야 뜨는 쇼핑몰이 많다.
  try {
    await scrollPass();          // 1차 스크롤로 버튼·지연요소 렌더
    const n = await clickExpanders();
    if (n) await _s(1400);       // 펼친 내용 로딩 대기
    await scrollPass();          // 펼쳐진 상세컷까지 다시 훑어 lazy 이미지 로딩
    await clickExpanders();      // 펼친 뒤 새로 나타난 버튼 한 번 더
    await _s(600);
    window.scrollTo(0, 0);
    await _s(300);
  } catch (_) { /* noop */ }

  const metas = {};
  const props = ['og:title', 'og:description', 'product:price:amount', 'product:price:currency', 'og:site_name'];
  for (const p of props) {
    const el = document.querySelector(`meta[property="${p}"]`);
    if (el && el.getAttribute('content')) metas[p] = el.getAttribute('content');
  }
  for (const n of ['description', 'keywords']) {
    const el = document.querySelector(`meta[name="${n}"]`);
    if (el && el.getAttribute('content')) metas[n] = el.getAttribute('content');
  }
  const ip = document.querySelector('meta[itemprop="price"]');
  if (ip && ip.getAttribute('content')) metas['itemprop:price'] = ip.getAttribute('content');

  const jsonld = [];
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    const t = (s.textContent || '').trim();
    if (t) jsonld.push(t.slice(0, 8000));
    if (jsonld.length >= 8) break;
  }

  const grab = (nodes, cap) => {
    const seen = new Set();
    const parts = [];
    for (const el of nodes) {
      const t = (el.innerText || el.textContent || '').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
      if (t && t.length > 1 && !seen.has(t)) { seen.add(t); parts.push(t); }
    }
    return parts.join('\n').slice(0, cap);
  };

  // 스펙표·정의목록·제목은 상세 정보가 몰려 있어 따로 우선 수집(본문 잘림에도 살아남게).
  const headings = grab(document.querySelectorAll('h1, h2, h3'), 2000);
  const specs = grab(document.querySelectorAll('table, dl, ul li, .prod-spec, [class*="spec"], [class*="detail"], [class*="info"]'), 9000);

  let text = '';
  try {
    text = (document.body?.innerText || '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } catch (_) { /* noop */ }

  // 상세컷 이미지 URL 수집 — 상세 설명이 이미지로만 있는 쇼핑몰(쿠팡·스마트스토어) 대응.
  // 상세 영역을 우선 스코프로 잡고, 없으면 문서 전체에서 큰 이미지만.
  const imageUrls = [];
  try {
    const seenImg = new Set();
    const scope = document.querySelector('#SME_PRODUCT_DETAIL, .se-main-container, #productDetail, [class*="prod-detail"], [class*="productDetail"], [class*="detailContent"]') || document.body;
    for (const im of scope.querySelectorAll('img')) {
      const raw = im.currentSrc || im.getAttribute('src') || im.getAttribute('data-src')
        || im.getAttribute('data-lazy-src') || im.getAttribute('data-original') || im.getAttribute('data-lazy');
      if (!raw || /^data:/i.test(raw)) continue;
      let abs;
      try { abs = new URL(raw, location.href).href; } catch (_) { continue; }
      if (seenImg.has(abs)) continue;
      // 아이콘·버튼·스프라이트 등 작은 이미지 제외(자연 크기를 알 때만).
      const w = im.naturalWidth || im.width || 0;
      const h = im.naturalHeight || im.height || 0;
      if (w && w < 300 && h && h < 300) continue;
      seenImg.add(abs);
      imageUrls.push({ url: abs, w, h });
      if (imageUrls.length >= 40) break;
    }
  } catch (_) { /* noop */ }

  return {
    title: document.title || '',
    url: location.href,
    metas,
    jsonld,
    headings,
    specs,
    text: text.slice(0, 20000),
    imageUrls,
  };
}

// 이미지 URL들을 받아 Gemini inline 입력 형태({mimeType,data})로 변환한다.
// 확장 페이지(호스트 권한 https://*/*)에서 fetch → base64. 큰 이미지·개수는 제한.
export async function fetchImagesAsInline(urls, { max = 12, totalBudget = 20 * 1024 * 1024 } = {}) {
  const out = [];
  let total = 0;
  for (const item of (urls || [])) {
    if (out.length >= max || total >= totalBudget) break;
    const url = (typeof item === 'string') ? item : item?.url;
    if (!url) continue;
    try {
      const res = await fetch(url, { credentials: 'omit' });
      if (!res.ok) continue;
      const type = (res.headers.get('content-type') || '').toLowerCase();
      if (!type.startsWith('image/')) continue;
      if (/gif|svg/.test(type)) continue; // 애니메이션·벡터는 스킵
      const blob = await res.blob();
      if (!blob.size) continue;
      // 축소해 용량↓ → 더 많은 장수를 한 요청에 담는다. 실패 시 원본이 너무 크지 않으면 그대로.
      let inline = await downscaleToInline(blob);
      if (!inline) {
        if (blob.size > 8 * 1024 * 1024) continue;
        const buf = await blob.arrayBuffer();
        inline = { mimeType: (type.split(';')[0]) || 'image/jpeg', data: bytesToBase64(new Uint8Array(buf)) };
      }
      total += Math.floor(inline.data.length * 0.75);
      out.push(inline);
    } catch (_) { /* 개별 실패는 건너뜀 */ }
  }
  return out;
}

// 이미지 blob을 폭·높이 상한으로 축소해 JPEG로 재인코딩 → inline({mimeType,data}) 반환.
// OCR 판독엔 폭 1200px면 충분. 실패하거나 canvas 미지원이면 null.
async function downscaleToInline(blob, { maxW = 1200, maxH = 8000, quality = 0.82 } = {}) {
  try {
    if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return null;
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, maxW / bmp.width, maxH / bmp.height);
    // 이미 작고 가벼우면 원본 그대로 쓰게 null 반환.
    if (scale >= 1 && blob.size <= 1.5 * 1024 * 1024) { try { bmp.close(); } catch (_) { /* noop */ } return null; }
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bmp, 0, 0, w, h);
    try { bmp.close(); } catch (_) { /* noop */ }
    const out = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    const buf = await out.arrayBuffer();
    return { mimeType: 'image/jpeg', data: bytesToBase64(new Uint8Array(buf)) };
  } catch (_) {
    return null;
  }
}

function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

// url → { title, url, metas, jsonld, headings, specs, text, imageUrls } (실패 시 예외)
// ⚠️ 네이버 계열(스마트스토어 등)·상당수 쇼핑몰 SPA는 "화면에 보이는" 탭에서만 렌더된다.
//    백그라운드 탭은 빈 결과 → cbox 스크랩과 동일하게 포커스된 작은 팝업 창에서 긁는다.
export async function scrapeProductPage(url) {
  if (!/^https?:\/\//i.test(url)) throw new Error('http(s) 링크를 넣어주세요');
  let win = null;
  try {
    win = await new Promise((r) => chrome.windows.create(
      { url, focused: true, type: 'popup', width: 520, height: 760 }, (w) => r(w),
    ));
    const tabId = win?.tabs?.[0]?.id;
    if (tabId == null) throw new Error('스크랩 창을 열지 못했어요');
    await waitForTabComplete(tabId, 20000);
    // extractProductPageScript가 내부에서 스크롤+대기하므로 여기선 초기 렌더만 잠깐 기다림.
    await _sleep(1200);
    let data = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      // allFrames: 상세설명이 iframe(판매자 HTML·에디터)에 있는 쇼핑몰(29cm 등) 대응 — 모든 프레임을 읽어 합친다.
      const results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: extractProductPageScript,
      });
      const frames = results.map((r) => r && r.result).filter(Boolean);
      data = mergeFrames(frames);
      if (data && ((data.text && data.text.length > 30) || data.imageUrls?.length || data.jsonld?.length || Object.keys(data.metas || {}).length)) break;
      await _sleep(1000);
    }
    if (!data) throw new Error('페이지 내용을 읽지 못했어요 (로그인 필요·차단일 수 있어요)');
    return data;
  } finally {
    if (win?.id != null) { try { chrome.windows.remove(win.id); } catch (_) { /* noop */ } }
  }
}

// 여러 프레임(top + iframe)의 스크랩 결과를 하나로 합친다.
// 최상위 프레임(메타·title 있는 쪽)을 기준으로, 각 프레임의 본문/스펙/이미지를 이어붙인다.
function mergeFrames(frames) {
  if (!frames.length) return null;
  const base = frames.find((f) => Object.keys(f.metas || {}).length || f.title) || frames[0];
  const joinUniq = (key, cap) => {
    const seen = new Set();
    const parts = [];
    for (const f of frames) {
      const v = (f[key] || '').trim();
      if (v && !seen.has(v)) { seen.add(v); parts.push(v); }
    }
    return parts.join('\n\n').slice(0, cap);
  };
  const imgs = [];
  const seenImg = new Set();
  for (const f of frames) {
    for (const it of (f.imageUrls || [])) {
      const o = (typeof it === 'string') ? { url: it, w: 0, h: 0 } : it;
      if (!o?.url || seenImg.has(o.url)) continue;
      seenImg.add(o.url); imgs.push(o);
    }
  }
  // DOM 순서(=화면 위→아래, 상세 흐름) 유지. 첫 상세컷(브랜드·제품 소개)이 앞에 오도록.
  const jsonld = [];
  for (const f of frames) for (const j of (f.jsonld || [])) jsonld.push(j);
  return {
    title: base.title || '',
    url: base.url || '',
    metas: base.metas || {},
    jsonld: jsonld.slice(0, 10),
    headings: joinUniq('headings', 3000),
    specs: joinUniq('specs', 14000),
    text: joinUniq('text', 30000),
    imageUrls: imgs.slice(0, 40),
  };
}

// 스크랩 결과를 Gemini에 넣기 좋은 하나의 텍스트 블록으로 합친다.
export function composeProductPageText(page) {
  if (!page) return '';
  const lines = [];
  let host = '';
  try { host = new URL(page.url).hostname.replace(/^www\./, ''); } catch (_) { /* noop */ }
  if (page.title) lines.push(`[페이지 제목] ${page.title}`);
  if (host) lines.push(`[구매처(도메인)] ${host}`);
  const m = page.metas || {};
  const metaLines = Object.entries(m).map(([k, v]) => `${k}: ${v}`);
  if (metaLines.length) lines.push(`[메타 정보]\n${metaLines.join('\n')}`);
  if (page.jsonld?.length) lines.push(`[구조화 데이터(JSON-LD)]\n${page.jsonld.join('\n---\n')}`);
  if (page.headings) lines.push(`[제목/소제목]\n${page.headings}`);
  if (page.specs) lines.push(`[스펙표·상세 목록]\n${page.specs}`);
  if (page.text) lines.push(`[페이지 본문]\n${page.text}`);
  return lines.join('\n\n').slice(0, 32000);
}
