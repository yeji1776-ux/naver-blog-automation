// gemini-1.5-* 는 v1beta에서 deprecated (2025년 중반 이후 404). 2.x 라인업만 폴백으로 둠.
const MODEL_FALLBACKS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];
const ENDPOINT = (model) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const REQUEST_TIMEOUT_MS = 90000;   // 응답이 안 오면 무한 대기 → 90초에 끊고 재시도

// fetch에 타임아웃 — 멈춤 방지. 시간 초과면 AbortError를 던져 재시도 경로로 보낸다.
async function fetchWithTimeout(url, opts, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error(`Gemini 응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)`);
    throw e;
  } finally {
    clearTimeout(t);
  }
}

export async function generate({ apiKey, system, user, model, temperature = 0.8, jsonMode = false, disableThinking = false, maxOutputTokens }) {
  if (!apiKey) throw new Error('Gemini API 키가 없습니다');
  const models = model ? [model, ...MODEL_FALLBACKS.filter(m => m !== model)] : [...MODEL_FALLBACKS];
  const baseGenConfig = { temperature };
  if (jsonMode) baseGenConfig.responseMimeType = 'application/json';
  if (maxOutputTokens) baseGenConfig.maxOutputTokens = maxOutputTokens;
  // 모델별 generationConfig — thinkingConfig는 2.5 계열만 지원하므로(2.0에 보내면 400)
  // 해당 모델일 때만 붙인다. thinkingBudget:0은 기본 thinking을 꺼 응답을 빠르게 하고
  // 빈 응답(MAX_TOKENS)·JSON 잘림을 줄인다.
  const genConfigFor = (m) => {
    const g = { ...baseGenConfig };
    if (disableThinking && /2\.5/.test(m)) g.thinkingConfig = { thinkingBudget: 0 };
    return g;
  };
  const bodyFor = (m) => ({
    systemInstruction: system ? { parts: [{ text: system }] } : undefined,
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: genConfigFor(m),
  });

  let lastErr;
  for (const m of models) {
    let nonRetryable = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetchWithTimeout(`${ENDPOINT(m)}?key=${encodeURIComponent(apiKey)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(bodyFor(m)),
        }, REQUEST_TIMEOUT_MS);
        if (res.ok) {
          const data = await res.json();
          const cand = data?.candidates?.[0];
          const text = cand?.content?.parts?.map(p => p.text).filter(Boolean).join('\n');
          if (text) return text.trim();
          // text가 비었음 → 차단/필터/빈 응답 등 진짜 사유 추출해서 던짐
          const finish = cand?.finishReason || '';
          const block = data?.promptFeedback?.blockReason || '';
          const safety = (cand?.safetyRatings || [])
            .filter(s => s.blocked || s.probability === 'HIGH' || s.probability === 'MEDIUM')
            .map(s => `${s.category}:${s.probability}`).join(',');
          console.warn('[gemini] empty response', m, { finish, block, safety, data });
          const reason =
            block ? `prompt 차단 (${block})` :
            finish === 'SAFETY' ? `안전 필터 차단 (${safety || '카테고리 미상'})` :
            finish === 'RECITATION' ? 'recitation 차단 (저작권 의심)' :
            finish === 'MAX_TOKENS' ? '응답이 max_tokens에서 끊김' :
            finish ? `빈 응답 (finishReason=${finish})` :
            '빈 응답 (candidates 없음)';
          // 이런 사유는 같은 모델 재시도해도 결과 같음 → non-retryable로 취급해 다음 모델로
          throw Object.assign(new Error(`Gemini ${m}: ${reason}`), { nonRetryable: true });
        }
        const errText = await res.text().catch(() => '');
        lastErr = new Error(`Gemini ${res.status} (${m}): ${errText.slice(0, 200)}`);
        if (!RETRYABLE.has(res.status)) {
          // 재시도 무의미 (404 model not found / 400 bad request / 403 auth) → 즉시 다음 모델로 폴백
          nonRetryable = true;
          break;
        }
        if (attempt < 2) await sleep(800 * Math.pow(2, attempt));
      } catch (e) {
        lastErr = e;
        if (e?.nonRetryable) { nonRetryable = true; break; }
        // 네트워크/파싱 에러는 재시도 가치 있음
        if (attempt < 2) await sleep(800 * Math.pow(2, attempt));
      }
    }
    console.warn(`[gemini] ${m} failed${nonRetryable ? ' (non-retryable)' : ' after retries'}, falling back:`, lastErr?.message);
  }
  throw lastErr || new Error('Gemini 호출 실패 (모든 모델/재시도 소진)');
}
