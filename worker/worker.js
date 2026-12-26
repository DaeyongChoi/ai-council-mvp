/**
 * ============================================================================
 *  AI 회의실 v2.0 (AI Council) — Cloudflare Worker 중계 서버
 * ----------------------------------------------------------------------------
 *  · GET  /health      : 상태 확인 (키 등록 여부만 공개, 키 값은 절대 아님)
 *                        models: { gemini, llama, deepseek, qwen, openai }, moderator: true
 *  · GET  /api/me      : 로그인한 사용자 확인 (소셜 로그인·허용 계정 검사)
 *  · POST /api/chat    : { provider: 'gemini'|'llama'|'deepseek'|'qwen'|'openai'|'moderator',
 *                          messages: [...], system?, temperature?, maxTokens? }
 *                        → { ok, provider, engine?, model, text, reasoning?, truncated,
 *                            usage, neurons?, tier?, ms }
 *  · POST /api/council : { question, participants?, mode?: 'debate'|'fast', opening? }
 *                        — 한 번의 호출로 회의 전체 진행(선택)
 *  · OPTIONS *         : CORS 사전 요청
 *
 *  [0원 v2 구성]
 *   · Gemini     : Google AI Studio 무료 등급 (GEMINI_API_KEY)
 *   · Llama 3.3 70B : Cloudflare Workers AI  @cf/meta/llama-3.3-70b-instruct-fp8-fast
 *   · DeepSeek 자리(심층형) : Workers AI 무료 추론 모델 @cf/openai/gpt-oss-120b
 *        ※ @cf/deepseek-ai/deepseek-r1-distill-qwen-32b 는 2026-11-20 카탈로그에서 종료(HTTP 410)
 *        ※ @cf/deepseek-ai/deepseek-v4.1-flash-1214 는 Workers Paid 전용(HTTP 403)
 *   · Qwen 자리(절약형)     : Workers AI @cf/zai-org/glm-4.7-flash
 *        ※ @cf/qwen/qwen3-30b-a3b-fp8 는 2026-11-20 카탈로그에서 종료(HTTP 410)
 *   · ChatGPT(openai) : 기존 자리 유지 (OPENAI_API_KEY 미등록 시 "키 대기 중")
 *   · moderator  : 참여 AI 레지스트리와 완전히 분리된 중립 사회자 역할.
 *                  Gemini(무료 등급) 우선 → Workers AI → OpenAI 순으로 자동 선택.
 *   · Workers AI 는 하루 10,000 뉴런 무료(UTC 00:00 초기화). 응답의 usage.neurons 를 그대로 전달.
 *   · <think>...</think> 사고 과정 태그는 본문(text)과 분리해 reasoning 으로 따로 돌려줍니다.
 *
 *  [보안 원칙 — 기존 설정 절대 유지]
 *  · API 키는 코드에 적지 않습니다. Cloudflare Secret 으로만 등록합니다.
 *        GEMINI_API_KEY, OPENAI_API_KEY, ACCESS_PASSCODE
 *  · 로그인 검증(기본): env.SUPABASE_URL · env.SUPABASE_ANON_KEY 가 있으면
 *    Authorization: Bearer <Supabase access_token> 을 Supabase /auth/v1/user 로 확인합니다.
 *    · env.ALLOWED_EMAILS      (쉼표 구분, 소문자 비교)
 *    · env.ALLOWED_PROVIDER_IDS (쉼표 구분) — 카카오 등 provider 사용자 ID
 *    · 둘 중 하나라도 설정되면 "하나라도 일치"해야 통과(아니면 403).
 *  · env.ACCESS_PASSCODE 는 보조 수단: Bearer 없이 X-Council-Passcode(또는 본문 passcode)가 맞으면 통과.
 *  · OPENAI_API_KEY 가 비어 있어도 정상 동작합니다.
 *
 *  [배포]
 *    wrangler.toml: [ai] binding = "AI"
 *    CLI      : cd worker && npx wrangler deploy
 * ============================================================================
 */

const DEFAULTS = {
  GEMINI_MODEL: 'gemini-2.5-flash',
  GEMINI_FALLBACK_MODELS: 'gemini-flash-latest,gemini-3.5-flash-lite',
  OPENAI_MODEL: 'gpt-4o-mini',
  /* Workers AI (Cloudflare 무료 한도 10,000 Neurons/일) */
  LLAMA_MODEL: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  LLAMA_FALLBACK_MODELS: '@cf/meta/llama-4-scout-17b-16e-instruct,@cf/qwen/qwen3.8-27b',
  DEEPSEEK_MODEL: '@cf/openai/gpt-oss-120b',
  DEEPSEEK_FALLBACK_MODELS: '@cf/openai/gpt-oss-20b,@cf/qwen/qwen3.8-27b',
  QWEN_MODEL: '@cf/zai-org/glm-4.7-flash',
  QWEN_FALLBACK_MODELS: '@cf/google/gemma-4-26b-a4b-it,@cf/qwen/qwen3.8-27b',
  ALLOWED_ORIGIN: 'https://daeyongchoi.github.io,http://localhost,http://127.0.0.1',
  GEMINI_API_BASE: 'https://generativelanguage.googleapis.com/v1beta/models',
  OPENAI_API_BASE: 'https://api.openai.com/v1/chat/completions',
  WORKERS_AI_FREE_NEURONS_PER_DAY: 10000
};

const LIMITS = {
  MAX_BODY_CHARS: 96000,          // 요청 본문 전체 크기 상한
  MAX_MESSAGES: 24,               // 한 요청에 담을 수 있는 메시지 수 (Q&A 멀티턴 대비)
  MAX_ITEM_CHARS: 16000,          // 메시지 한 건의 최대 글자 수 (회의 맥락 포함)
  MAX_TOTAL_MESSAGE_CHARS: 36000, // 메시지 전체 글자 수 상한
  MAX_SYSTEM_CHARS: 8000,         // 시스템 프롬프트 상한
  MAX_QUESTION_CHARS: 1500,       // /api/council 안건 길이 상한
  DEFAULT_MAX_TOKENS: 900,        // 기본 출력 토큰
  MAX_TOKENS_CAP: 1500,           // 출력 토큰 하드 상한 (요금 폭탄 방지)
  DEFAULT_TEMPERATURE: 0.7,
  MAX_TEMPERATURE: 1.5,
  RATE_LIMIT_PER_MINUTE: 30,      // 같은 IP 에서 1분에 호출 가능한 모델 호출 수(기본값)
  RATE_WINDOW_MS: 60000,
  DAILY_REQUEST_LIMIT: 600,       // 워커 인스턴스당 하루 모델 호출 상한(근사치). 0 = 끄기
  UPSTREAM_TIMEOUT_MS: 55000      // Gemini/OpenAI/Workers AI 응답 대기 상한
};

const AUTH_LIMITS = {
  SUPABASE_TIMEOUT_MS: 8000,
  USER_CACHE_TTL_MS: 60000,
  USER_CACHE_MAX: 200
};

const MESSAGES = {
  AUTH_REQUIRED: '로그인이 필요해요. Google 또는 카카오로 로그인해 주세요.',
  TOKEN_INVALID: '로그인이 만료됐어요. 다시 로그인해 주세요.',
  ACCOUNT_NOT_ALLOWED: '허용되지 않은 계정입니다.',
  AUTH_UNAVAILABLE: '로그인 확인 서버(Supabase)에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.',
  AUTH_NOT_CONFIGURED: '서버에 로그인 검증(SUPABASE_URL·SUPABASE_ANON_KEY)이 아직 설정되지 않았어요.',
  INVALID_BODY: '요청 형식이 올바르지 않아요.',
  EMPTY_BODY: '요청 내용이 비어 있어요.',
  PAYLOAD_TOO_LARGE: '요청이 너무 커요. 안건이나 대화 내용을 조금 줄여 주세요.',
  PASSCODE_REQUIRED: '접속 비밀번호가 필요해요. 화면의 비밀번호 입력창에 비밀번호를 넣어 주세요.',
  PASSCODE_INVALID: '접속 비밀번호가 일치하지 않아요. 다시 확인해 주세요.',
  ORIGIN_NOT_ALLOWED: '허용되지 않은 곳에서 보낸 요청이에요.',
  INVALID_PROVIDER: 'provider 는 gemini, llama, deepseek, qwen, openai, moderator 중 하나여야 해요.',
  EMPTY_MESSAGES: '보낼 메시지가 비어 있어요. 안건을 입력해 주세요.',
  TOO_MANY_MESSAGES: '대화 조각이 너무 많아요. 요청을 줄여 주세요.',
  ITEM_TOO_LONG: '한 메시지가 너무 길어요. 내용을 줄여 주세요.',
  TOTAL_TOO_LONG: '전체 대화가 너무 길어요. 내용을 줄여 주세요.',
  SYSTEM_TOO_LONG: '시스템 지침이 너무 길어요.',
  EMPTY_QUESTION: '회의 안건을 입력해 주세요.',
  QUESTION_TOO_LONG: '안건이 너무 길어요. 1500자 이내로 입력해 주세요.',
  RATE_LIMITED: '요청이 너무 빨라요. 약 1분 뒤에 다시 시도해 주세요.',
  DAILY_LIMITED: '오늘 워커 호출 한도를 다 썼어요. 내일 다시 열리거나 워커 설정(DAILY_REQUEST_LIMIT)에서 조정할 수 있어요.',
  GEMINI_NOT_CONFIGURED: 'Gemini API 키가 워커에 아직 등록되지 않았어요. Cloudflare Secret 에 GEMINI_API_KEY 를 추가해 주세요.',
  OPENAI_NOT_CONFIGURED: 'ChatGPT(OpenAI) API 키가 워커에 아직 등록되지 않았어요. Cloudflare Secret 에 OPENAI_API_KEY 를 추가하면 이 자리에서 ChatGPT 가 합류해요.',
  WORKERS_AI_NOT_CONFIGURED: 'Workers AI 바인딩(env.AI)이 워커에 아직 연결되지 않았어요. wrangler.toml 의 [ai] binding = "AI" 로 배포해 주세요.',
  WORKERS_AI_MODEL_UNAVAILABLE: 'Workers AI 무료 모델을 지금 호출할 수 없어요. 모델 이름이 바뀌었거나 무료 한도가 소진됐을 수 있어요. 잠시 후 다시 시도해 주세요.',
  WORKERS_AI_NEURON_LIMIT: '오늘 Workers AI 무료 한도(10,000 뉴런)를 다 썼어요. UTC 00:00(한국 시간 오전 9시)에 초기화돼요. 그동안은 Gemini처럼 뉴런을 쓰지 않는 모델을 이용해 주세요.',
  WORKERS_AI_BUSY: 'Workers AI 에 요청이 몰려 잠시 답변이 어려워요. 1~2분 뒤에 다시 시도해 주세요.',
  MODERATOR_NOT_CONFIGURED: '사회자를 맡길 AI 가 아직 없어요. GEMINI_API_KEY 를 등록하거나 Workers AI 바인딩을 연결해 주세요.',
  NO_PROVIDER: 'Gemini·Workers AI·ChatGPT 중 어느 것도 워커에 준비되지 않았어요. Cloudflare Secret 에 GEMINI_API_KEY 를 추가해 주세요.',
  AI_AUTH: 'API 키가 올바르지 않거나 권한이 없어요. Cloudflare Secret 의 키를 다시 확인해 주세요.',
  AI_BUSY: '지금 요청이 몰려 잠시 답변이 어려워요. 1~2분 뒤에 다시 시도해 주세요.',
  AI_QUOTA: 'OpenAI API 크레딧이 부족해요. OpenAI Platform 에서 크레딧을 충전하면 바로 다시 작동해요.',
  AI_TIMEOUT: '응답이 오래 걸려 시간이 초과됐어요. 다시 시도해 주세요.',
  AI_NETWORK: 'AI 서비스에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.',
  AI_BLOCKED: '안전 정책으로 답변이 차단됐어요. 안건을 조금 바꿔 다시 시도해 주세요.',
  AI_EMPTY: '답변이 비어 있어요. 다시 시도해 주세요.',
  AI_BAD_REQUEST: '요청 형식에 문제가 있어 AI 서비스가 거절했어요.',
  MODEL_NOT_FOUND: '설정된 모델을 이 키로 사용할 수 없어요. 워커 환경변수(모델 이름)를 확인해 주세요.',
  AI_ERROR: 'AI 서비스가 오류를 돌려줬어요. 잠시 후 다시 시도해 주세요.',
  INTERNAL: '일시적인 서버 오류가 발생했어요. 잠시 후 다시 시도해 주세요.'
};

/* Workers AI 무료 모델 가격표 (Neurons / 1M tokens) — 응답에 usage.neurons 가 없을 때 추정용 */
const NEURON_RATES = {
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': [26668, 204805],
  '@cf/meta/llama-3.1-70b-instruct-fp8-fast': [26668, 204805],
  '@cf/meta/llama-4-scout-17b-16e-instruct': [24545, 77273],
  '@cf/meta/llama-3.1-8b-instruct-fp8-fast': [4119, 34868],
  '@cf/openai/gpt-oss-120b': [31818, 68182],
  '@cf/openai/gpt-20b': [18182, 27273],
  '@cf/openai/gpt-oss-20b': [18182, 27273],
  '@cf/zai-org/glm-4.7-flash': [5500, 36400],
  '@cf/google/gemma-4-26b-a4b-it': [9091, 27273],
  '@cf/google/gemma-3-12b-it': [31371, 50560],
  '@cf/gemma-3-12b-it': [31371, 50560],
  '@cf/qwen/qwen3.8-27b': [40909, 290909],
  '@cf/qwen/qwen3-30b-a3b-fp8': [4625, 30475],
  '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b': [45170, 443756],
  '@cf/mistralai/mistral-small-3.1-24b-instruct': [31876, 50488]
};

const WORKERS_AI_PROVIDERS = ['llama', 'deepseek', 'qwen'];
const ALL_PROVIDERS = ['gemini', 'qwen', 'llama', 'deepseek', 'openai'];

/* --------------------------------------------------------------------------
 *  공통 유틸
 * ------------------------------------------------------------------------ */

function normalizeText(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

function toInt(value, fallback) {
  const n = Number(value);
  if (!isFinite(n)) return fallback;
  return Math.floor(n);
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!isFinite(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function errorMessage(e) {
  if (!e) return '';
  if (typeof e === 'string') return e;
  return String(e.message || e.error || e.toString() || '');
}

function jsonResponse(status, data, ctx, extraHeaders) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Origin'
  };
  if (ctx && ctx.origin) headers['Access-Control-Allow-Origin'] = ctx.origin;
  const extra = extraHeaders || {};
  Object.keys(extra).forEach(function (k) { headers[k] = extra[k]; });
  return new Response(JSON.stringify(data), { status: status, headers: headers });
}

function errorResponse(status, code, message, ctx, provider, extra) {
  const data = { ok: false, error: code, message: message };
  if (provider) data.provider = provider;
  if (extra) Object.keys(extra).forEach(function (k) { data[k] = extra[k]; });
  return jsonResponse(status, data, ctx);
}

function withTimeout(promise, ms) {
  return new Promise(function (resolve, reject) {
    let done = false;
    const timer = setTimeout(function () {
      if (done) return;
      done = true;
      const err = new Error('UPSTREAM_TIMEOUT');
      err.code = 'UPSTREAM_TIMEOUT';
      reject(err);
    }, ms);
    Promise.resolve(promise).then(function (v) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    }, function (e) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(e);
    });
  });
}

/* --------------------------------------------------------------------------
 *  CORS
 * ------------------------------------------------------------------------ */

function allowedOrigins(env) {
  const configured = normalizeText(env && env.ALLOWED_ORIGIN) || normalizeText(env && env.ALLOWED_ORIGINS) || DEFAULTS.ALLOWED_ORIGIN;
  const list = configured.split(',').map(function (s) { return normalizeText(s).replace(/\/+$/, ''); });
  return list.filter(function (s) { return !!s; });
}

function resolveOrigin(request, env) {
  const origin = normalizeText(request.headers.get('Origin')).replace(/\/+$/, '');
  if (!origin) return { origin: '', allowed: true, isBrowser: false };
  if (allowedOrigins(env).indexOf(origin) !== -1) return { origin: origin, allowed: true, isBrowser: true };
  // 로컬 미리보기(http://localhost:8000, http://127.0.0.1:5500 등)는 항상 허용
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(origin)) {
    return { origin: origin, allowed: true, isBrowser: true };
  }
  return { origin: '', allowed: false, isBrowser: true };
}

function corsPreflightHeaders(origin) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Council-Passcode',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

/* --------------------------------------------------------------------------
 *  비밀번호 확인 (ACCESS_PASSCODE)
 * ------------------------------------------------------------------------ */

function safeEqual(a, b) {
  const sa = String(a);
  const sb = String(b);
  let diff = sa.length ^ sb.length;
  const len = Math.max(sa.length, sb.length);
  for (let i = 0; i < len; i++) {
    const ca = i < sa.length ? sa.charCodeAt(i) : 0;
    const cb = i < sb.length ? sb.charCodeAt(i) : 0;
    diff = diff | (ca ^ cb);
  }
  return diff === 0;
}

function readPasscode(request, body) {
  const header = normalizeText(request.headers.get('X-Council-Passcode'));
  if (header) return header;
  if (body && typeof body.passcode === 'string') return body.passcode.trim();
  return '';
}

/* --------------------------------------------------------------------------
 *  소셜 로그인 검증 (Supabase Auth) + 허용 계정 화이트리스트
 * ------------------------------------------------------------------------ */

function supabaseConfigured(env) {
  return !!(normalizeText(env && env.SUPABASE_URL) && normalizeText(env && env.SUPABASE_ANON_KEY));
}

function readBearer(request) {
  const raw = normalizeText(request.headers.get('Authorization'));
  if (!raw) return '';
  const m = /^Bearer\s+(.+)$/i.exec(raw);
  return m ? m[1].trim() : '';
}

function splitCsv(value) {
  return normalizeText(value).split(',').map(function (s) { return s.trim().toLowerCase(); }).filter(function (s) { return !!s; });
}

function collectUserIdentifiers(user) {
  const ids = {};
  const emails = {};
  function addId(v) { if (v !== undefined && v !== null && String(v).trim()) ids[String(v).trim().toLowerCase()] = true; }
  function addEmail(v) { if (v !== undefined && v !== null && String(v).trim()) emails[String(v).trim().toLowerCase()] = true; }
  if (!user || typeof user !== 'object') return { ids: [], emails: [] };
  addId(user.id);
  addEmail(user.email);
  const md = user.user_metadata || {};
  ['provider_id', 'sub', 'id', 'user_id', 'kakao_id'].forEach(function (k) { addId(md[k]); });
  addEmail(md.email);
  if (Array.isArray(user.identities)) {
    user.identities.forEach(function (it) {
      if (!it || typeof it !== 'object') return;
      addId(it.id);
      addId(it.user_id);
      const d = it.identity_data || {};
      ['sub', 'id', 'provider_id', 'user_id'].forEach(function (k) { addId(d[k]); });
      addEmail(d.email);
      addEmail(d.preferred_username);
    });
  }
  return { ids: Object.keys(ids), emails: Object.keys(emails) };
}

function isUserAllowed(user, env) {
  const allowedEmails = splitCsv(env && env.ALLOWED_EMAILS);
  const allowedIds = splitCsv((env && env.ALLOWED_PROVIDER_IDS) || (env && env.ALLOWED_USER_IDS));
  if (allowedEmails.length === 0 && allowedIds.length === 0) return true;
  const found = collectUserIdentifiers(user);
  for (let i = 0; i < found.emails.length; i++) {
    if (allowedEmails.indexOf(found.emails[i]) !== -1) return true;
  }
  for (let i = 0; i < found.ids.length; i++) {
    if (allowedIds.indexOf(found.ids[i]) !== -1) return true;
  }
  return false;
}

const userCache = new Map();

async function verifySupabaseToken(env, token) {
  const now = Date.now();
  const cached = userCache.get(token);
  if (cached && cached.expiresAt > now) return { ok: true, user: cached.user };
  if (cached) userCache.delete(token);

  const base = normalizeText(env && env.SUPABASE_URL).replace(/\/+$/, '');
  const anonKey = normalizeText(env && env.SUPABASE_ANON_KEY);
  let res;
  try {
    res = await fetchWithTimeout(base + '/auth/v1/user', {
      method: 'GET',
      headers: { apikey: anonKey, Authorization: 'Bearer ' + token, Accept: 'application/json' }
    }, AUTH_LIMITS.SUPABASE_TIMEOUT_MS);
  } catch (e) {
    return { ok: false, kind: 'unavailable' };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, kind: 'unauthorized' };
  if (!res.ok) return { ok: false, kind: 'unavailable' };
  let user = null;
  try { user = await res.json(); } catch (e) { user = null; }
  if (!user || typeof user !== 'object' || !user.id) return { ok: false, kind: 'unauthorized' };

  if (userCache.size >= AUTH_LIMITS.USER_CACHE_MAX) {
    userCache.forEach(function (v, k) { if (v.expiresAt <= now) userCache.delete(k); });
    if (userCache.size >= AUTH_LIMITS.USER_CACHE_MAX) userCache.clear();
  }
  userCache.set(token, { expiresAt: now + AUTH_LIMITS.USER_CACHE_TTL_MS, user: user });
  return { ok: true, user: user };
}

function primaryProvider(user) {
  try {
    if (Array.isArray(user.identities) && user.identities.length && user.identities[0].provider) return String(user.identities[0].provider);
  } catch (e) { /* 무시 */ }
  return '';
}

function publicUser(user) {
  const md = (user && user.user_metadata) || {};
  const name = md.name || md.full_name || md.nickname || md.preferred_username || '';
  return {
    email: (user && user.email) || '',
    name: String(name || ''),
    provider: primaryProvider(user || {})
  };
}

async function authorizeRequest(request, body, env) {
  const hasSupabase = supabaseConfigured(env);
  const expectedPass = normalizeText(env && env.ACCESS_PASSCODE);
  const bearer = readBearer(request);
  const passcode = readPasscode(request, body);

  if (hasSupabase) {
    if (bearer) {
      const v = await verifySupabaseToken(env, bearer);
      if (!v.ok) {
        if (v.kind === 'unauthorized') return { ok: false, status: 401, code: 'TOKEN_INVALID', message: MESSAGES.TOKEN_INVALID };
        return { ok: false, status: 503, code: 'AUTH_UNAVAILABLE', message: MESSAGES.AUTH_UNAVAILABLE };
      }
      if (!isUserAllowed(v.user, env)) {
        return { ok: false, status: 403, code: 'ACCOUNT_NOT_ALLOWED', message: MESSAGES.ACCOUNT_NOT_ALLOWED };
      }
      return { ok: true, method: 'supabase', user: publicUser(v.user) };
    }
    if (expectedPass && passcode) {
      if (!safeEqual(passcode, expectedPass)) return { ok: false, status: 403, code: 'PASSCODE_INVALID', message: MESSAGES.PASSCODE_INVALID };
      return { ok: true, method: 'passcode', user: null };
    }
    return { ok: false, status: 401, code: 'AUTH_REQUIRED', message: MESSAGES.AUTH_REQUIRED };
  }

  if (expectedPass) {
    if (!passcode) return { ok: false, status: 401, code: 'PASSCODE_REQUIRED', message: MESSAGES.PASSCODE_REQUIRED };
    if (!safeEqual(passcode, expectedPass)) return { ok: false, status: 403, code: 'PASSCODE_INVALID', message: MESSAGES.PASSCODE_INVALID };
    return { ok: true, method: 'passcode', user: null };
  }
  return { ok: true, method: 'open', user: null };
}

/* --------------------------------------------------------------------------
 *  요청 속도 제한 + 하루 호출 상한 (요금 폭탄 방지용 안전장치)
 * ------------------------------------------------------------------------ */

const rateBuckets = new Map();

function clientIp(request) {
  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
  return String(ip).split(',')[0].trim() || 'unknown';
}

function checkRateLimit(ip, cost, env) {
  const max = toInt(env && env.RATE_LIMIT_PER_MINUTE, LIMITS.RATE_LIMIT_PER_MINUTE);
  if (max <= 0) return { ok: true };
  const now = Date.now();
  if (rateBuckets.size > 5000) {
    rateBuckets.forEach(function (bucket, key) {
      if (bucket.resetAt <= now) rateBuckets.delete(key);
    });
  }
  let bucket = rateBuckets.get(ip);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + LIMITS.RATE_WINDOW_MS };
    rateBuckets.set(ip, bucket);
  }
  if (bucket.count + cost > max) {
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    return { ok: false, retryAfterSec: retryAfterSec };
  }
  bucket.count += cost;
  return { ok: true, retryAfterSec: 0 };
}

let dailyState = { key: '', count: 0 };

function seoulDateKey() {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  } catch (e) {
    return new Date().toISOString().slice(0, 10);
  }
}

function checkDailyLimit(cost, env) {
  const limit = toInt(env && env.DAILY_REQUEST_LIMIT, LIMITS.DAILY_REQUEST_LIMIT);
  if (limit <= 0) return { ok: true };
  const key = seoulDateKey();
  if (dailyState.key !== key) dailyState = { key: key, count: 0 };
  if (dailyState.count + cost > limit) return { ok: false, limit: limit };
  dailyState.count += cost;
  return { ok: true, remaining: limit - dailyState.count };
}

function guardQuota(request, env, cost) {
  const ip = clientIp(request);
  const rl = checkRateLimit(ip, cost, env);
  if (!rl.ok) {
    return { status: 429, code: 'RATE_LIMITED', message: MESSAGES.RATE_LIMITED, retryAfterSec: rl.retryAfterSec };
  }
  const daily = checkDailyLimit(cost, env);
  if (!daily.ok) {
    return { status: 429, code: 'DAILY_LIMITED', message: MESSAGES.DAILY_LIMITED };
  }
  return null;
}

/* --------------------------------------------------------------------------
 *  요청 본문 읽기 / 검증
 * ------------------------------------------------------------------------ */

async function readJsonBody(request) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared && declared > LIMITS.MAX_BODY_CHARS) {
    return { error: { status: 413, code: 'PAYLOAD_TOO_LARGE', message: MESSAGES.PAYLOAD_TOO_LARGE } };
  }
  let raw = '';
  try {
    raw = await request.text();
  } catch (e) {
    return { error: { status: 400, code: 'INVALID_BODY', message: MESSAGES.INVALID_BODY } };
  }
  if (!raw) return { error: { status: 400, code: 'EMPTY_BODY', message: MESSAGES.EMPTY_BODY } };
  if (raw.length > LIMITS.MAX_BODY_CHARS) {
    return { error: { status: 413, code: 'PAYLOAD_TOO_LARGE', message: MESSAGES.PAYLOAD_TOO_LARGE } };
  }
  let body = null;
  try { body = JSON.parse(raw); } catch (e) { body = null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: { status: 400, code: 'INVALID_JSON', message: MESSAGES.INVALID_BODY } };
  }
  return { body: body };
}

function normalizeProviderName(value) {
  const p = normalizeText(value).toLowerCase();
  if (p === 'gemini' || p === 'google') return 'gemini';
  if (p === 'openai' || p === 'chatgpt' || p === 'gpt') return 'openai';
  if (p === 'llama' || p === 'llama3' || p === 'llama-3.3' || p === 'llama33') return 'llama';
  if (p === 'deepseek' || p === 'deepseek-r1' || p === 'gpt-oss' || p === 'gptoss') return 'deepseek';
  if (p === 'qwen' || p === 'qwen3' || p === 'glm') return 'qwen';
  if (p === 'moderator' || p === 'host' || p === '사회자') return 'moderator';
  return '';
}

function validateChatPayload(body) {
  const provider = normalizeProviderName(body.provider);
  if (!provider) return { error: { status: 400, code: 'INVALID_PROVIDER', message: MESSAGES.INVALID_PROVIDER } };

  const rawSystem = typeof body.system === 'string' ? body.system.trim() : '';
  if (rawSystem.length > LIMITS.MAX_SYSTEM_CHARS) {
    return { error: { status: 400, code: 'SYSTEM_TOO_LONG', message: MESSAGES.SYSTEM_TOO_LONG } };
  }
  let system = rawSystem;

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return { error: { status: 400, code: 'EMPTY_MESSAGES', message: MESSAGES.EMPTY_MESSAGES } };
  }
  if (body.messages.length > LIMITS.MAX_MESSAGES) {
    return { error: { status: 400, code: 'TOO_MANY_MESSAGES', message: MESSAGES.TOO_MANY_MESSAGES } };
  }

  const messages = [];
  let total = 0;
  for (let i = 0; i < body.messages.length; i++) {
    const item = body.messages[i];
    if (!item || typeof item !== 'object') continue;
    let role = normalizeText(item.role).toLowerCase();
    if (role === 'model') role = 'assistant';
    if (role === 'system') {
      const extra = typeof item.content === 'string' ? item.content.trim() : '';
      if (extra) system = system ? (system + '\n\n' + extra) : extra;
      continue;
    }
    if (role !== 'user' && role !== 'assistant') continue;
    const content = typeof item.content === 'string' ? item.content.trim() : '';
    if (!content) continue;
    if (content.length > LIMITS.MAX_ITEM_CHARS) {
      return { error: { status: 400, code: 'ITEM_TOO_LONG', message: MESSAGES.ITEM_TOO_LONG } };
    }
    total += content.length;
    messages.push({ role: role, content: content });
  }
  if (system.length > LIMITS.MAX_SYSTEM_CHARS) {
    return { error: { status: 400, code: 'SYSTEM_TOO_LONG', message: MESSAGES.SYSTEM_TOO_LONG } };
  }
  if (messages.length === 0) {
    return { error: { status: 400, code: 'EMPTY_MESSAGES', message: MESSAGES.EMPTY_MESSAGES } };
  }
  if (total > LIMITS.MAX_TOTAL_MESSAGE_CHARS) {
    return { error: { status: 400, code: 'TOTAL_TOO_LONG', message: MESSAGES.TOTAL_TOO_LONG } };
  }

  const maxTokens = clampNumber(body.maxTokens, 1, LIMITS.MAX_TOKENS_CAP, LIMITS.DEFAULT_MAX_TOKENS);
  const temperature = clampNumber(body.temperature, 0, LIMITS.MAX_TEMPERATURE, LIMITS.DEFAULT_TEMPERATURE);

  return {
    provider: provider,
    system: system,
    messages: messages,
    maxTokens: Math.floor(maxTokens),
    temperature: temperature
  };
}

/* --------------------------------------------------------------------------
 *  provider 설정 확인
 * ------------------------------------------------------------------------ */

function isAiBound(env) {
  return !!(env && env.AI && typeof env.AI.run === 'function');
}

function providerConfigured(env, provider) {
  if (provider === 'gemini') return !!normalizeText(env && env.GEMINI_API_KEY);
  if (provider === 'openai') return !!normalizeText(env && env.OPENAI_API_KEY);
  if (WORKERS_AI_PROVIDERS.indexOf(provider) !== -1) return isAiBound(env);
  if (provider === 'moderator') return moderatorConfigured(env);
  return false;
}

function providerDisplayName(provider) {
  if (provider === 'openai') return 'ChatGPT';
  if (provider === 'gemini') return 'Gemini';
  if (provider === 'llama') return 'Llama 3.3 70B';
  if (provider === 'deepseek') return 'GPT-OSS 120B';
  if (provider === 'qwen') return 'GLM 4.7 Flash';
  if (provider === 'moderator') return '사회자';
  return provider;
}

function providerTier(provider) {
  if (provider === 'gemini') return 'free';
  if (provider === 'qwen') return 'saving';
  if (provider === 'llama') return 'balanced';
  if (provider === 'deepseek') return 'deep';
  if (provider === 'openai') return 'paid';
  if (provider === 'moderator') return 'moderator';
  return '';
}

/* --------------------------------------------------------------------------
 *  네트워크 (타임아웃 포함)
 * ------------------------------------------------------------------------ */

async function fetchWithTimeout(url, options, timeoutMs) {
  if (typeof AbortController === 'undefined') return fetch(url, options);
  const controller = new AbortController();
  const opts = Object.assign({}, options, { signal: controller.signal });
  const timer = setTimeout(function () {
    try { controller.abort(); } catch (e) { /* 이미 끝난 경우 무시 */ }
  }, timeoutMs);
  try {
    return await fetch(url, opts);
  } catch (e) {
    if (controller.signal.aborted || (e && e.name === 'AbortError')) {
      const err = new Error('UPSTREAM_TIMEOUT');
      err.code = 'UPSTREAM_TIMEOUT';
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/* ==========================================================================
 *  사고(think) 태그 분리 유틸
 *    <think>...</think> → reasoning 으로 분리, 본문(text)은 깔끔하게
 * ======================================================================== */

function splitThinkTags(raw) {
  let text = String(raw || '');
  let reasoning = '';
  // 닫힌 <think>...</think> 블록 (여러 개 가능)
  const re = /<think>([\s\S]*?)<\/think>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const part = String(m[1] || '').trim();
    if (part) reasoning += (reasoning ? '\n' : '') + part;
  }
  text = text.replace(re, '');
  // 닫히지 않은 <think> (잘림) → 그 뒤는 모두 사고 과정으로
  const openIdx = text.search(/<think>/i);
  if (openIdx !== -1) {
    const tail = text.slice(openIdx + 7).trim();
    if (tail) reasoning += (reasoning ? '\n' : '') + tail;
    text = text.slice(0, openIdx);
  }
  // 남은 태그 흔적 제거
  text = text.replace(/<\/think>/gi, '').trim();
  reasoning = reasoning.replace(/<\/?think>/gi, '').trim();
  return { text: text, reasoning: reasoning };
}

/* ==========================================================================
 *  Gemini 호출
 * ======================================================================== */

let preferredGeminiModel = '';

function geminiModelCandidates(env) {
  const primary = normalizeText(env && env.GEMINI_MODEL) || DEFAULTS.GEMINI_MODEL;
  let fallbackRaw = DEFAULTS.GEMINI_FALLBACK_MODELS;
  if (env && env.GEMINI_FALLBACK_MODELS !== undefined && env.GEMINI_FALLBACK_MODELS !== null) {
    fallbackRaw = String(env.GEMINI_FALLBACK_MODELS);
  }
  const list = [primary].concat(fallbackRaw ? fallbackRaw.split(',') : []);
  const seen = {};
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const model = normalizeText(list[i]);
    if (model && !seen[model]) {
      seen[model] = true;
      out.push(model);
    }
  }
  if (preferredGeminiModel) {
    const idx = out.indexOf(preferredGeminiModel);
    if (idx > 0) {
      out.splice(idx, 1);
      out.unshift(preferredGeminiModel);
    }
  }
  return out;
}

function toGeminiContents(messages) {
  const merged = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const role = m.role === 'assistant' ? 'model' : 'user';
    if (merged.length && merged[merged.length - 1].role === role) {
      merged[merged.length - 1].text += '\n\n' + m.content;
    } else {
      merged.push({ role: role, text: m.content });
    }
  }
  // Gemini contents 는 user 역할로 시작하는 것이 안전
  while (merged.length && merged[0].role !== 'user') merged.shift();
  return merged.map(function (m) {
    return { role: m.role, parts: [{ text: m.text }] };
  });
}

function extractTextFromGemini(data) {
  if (!data) return { text: '', blockReason: 'EMPTY_RESPONSE' };
  const feedback = data.promptFeedback || {};
  if (feedback.blockReason) return { text: '', blockReason: String(feedback.blockReason) };
  const candidate = data.candidates && data.candidates[0];
  if (!candidate) return { text: '', blockReason: 'NO_CANDIDATE' };
  const parts = (candidate.content && candidate.content.parts) || [];
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || part.thought === true) continue; // 사고(thought) 파트는 답변이 아니므로 제외
    if (typeof part.text === 'string') out += part.text;
  }
  out = out.trim();
  if (out) return { text: out, blockReason: '', finishReason: String(candidate.finishReason || '') };
  return { text: '', blockReason: String(candidate.finishReason || 'EMPTY_TEXT'), finishReason: String(candidate.finishReason || '') };
}

function isGeminiModelUnavailable(status, detail) {
  if (status === 404) return true;
  const d = String(detail || '').toLowerCase();
  if (status === 400 || status === 403) {
    if (d.indexOf('not found') !== -1) return true;
    if (d.indexOf('not supported') !== -1) return true;
    if (d.indexOf('no longer available') !== -1) return true;
    if (d.indexOf('not available to new users') !== -1) return true;
    if (d.indexOf('unsupported model') !== -1) return true;
  }
  return false;
}

async function geminiHttpCall(apiKey, base, model, body) {
  const url = base + '/' + encodeURIComponent(model) + ':generateContent';
  let res;
  try {
    res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body)
    }, LIMITS.UPSTREAM_TIMEOUT_MS);
  } catch (e) {
    if (e && e.code === 'UPSTREAM_TIMEOUT') return { kind: 'error', code: 'AI_TIMEOUT', message: MESSAGES.AI_TIMEOUT };
    return { kind: 'error', code: 'AI_NETWORK', message: MESSAGES.AI_NETWORK };
  }

  if (res.ok) {
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    const parsed = extractTextFromGemini(data);
    if (parsed.text) {
      const usage = (data && data.usageMetadata) || {};
      return {
        kind: 'ok',
        model: model,
        text: parsed.text,
        truncated: parsed.finishReason === 'MAX_TOKENS',
        usage: {
          promptTokens: usage.promptTokenCount || 0,
          outputTokens: usage.candidatesTokenCount || 0,
          totalTokens: usage.totalTokenCount || 0
        }
      };
    }
    const reason = String(parsed.blockReason || '');
    if (reason === 'MAX_TOKENS') return { kind: 'error', code: 'AI_EMPTY', message: MESSAGES.AI_EMPTY };
    return { kind: 'error', code: 'AI_BLOCKED', message: MESSAGES.AI_BLOCKED };
  }

  let detail = '';
  try { detail = (await res.text()).slice(0, 500); } catch (e) { detail = ''; }
  const status = res.status;
  if (isGeminiModelUnavailable(status, detail)) return { kind: 'next_model', status: status, detail: detail };
  if (status === 429 || (status >= 500 && status <= 599)) return { kind: 'next_model', status: status, detail: detail };
  if (status === 401 || status === 403) return { kind: 'error', code: 'AI_AUTH', message: MESSAGES.AI_AUTH };
  if (status === 400) {
    const lower = String(detail).toLowerCase();
    if (lower.indexOf('thinking') !== -1) return { kind: 'retry_no_thinking' };
    return { kind: 'error', code: 'AI_BAD_REQUEST', message: MESSAGES.AI_BAD_REQUEST };
  }
  return { kind: 'error', code: 'AI_ERROR', message: MESSAGES.AI_ERROR };
}

async function callGemini(env, messages, system, opts) {
  const apiKey = normalizeText(env && env.GEMINI_API_KEY);
  const candidates = geminiModelCandidates(env);
  const base = normalizeText(env && env.GEMINI_API_BASE) || DEFAULTS.GEMINI_API_BASE;
  const contents = toGeminiContents(messages);

  let last = { status: 0, detail: '' };
  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i];
    const generationConfig = {
      temperature: opts.temperature,
      topP: 0.95,
      maxOutputTokens: opts.maxTokens,
      candidateCount: 1
    };
    const body = { contents: contents, generationConfig: null };
    // 먼저 사고(thinking) 예산을 0으로 두고 시도 → 출력 토큰이 답변에 온전히 쓰이게 함
    body.generationConfig = Object.assign({}, generationConfig, { thinkingConfig: { thinkingBudget: 0 } });
    if (system) body.systemInstruction = { parts: [{ text: system }] };

    let r = await geminiHttpCall(apiKey, base, model, body);
    if (r.kind === 'retry_no_thinking') {
      const plain = { contents: contents, generationConfig: generationConfig };
      if (system) plain.systemInstruction = { parts: [{ text: system }] };
      r = await geminiHttpCall(apiKey, base, model, plain);
    }

    if (r.kind === 'ok') {
      preferredGeminiModel = r.model;
      return {
        ok: true,
        provider: 'gemini',
        model: r.model,
        text: r.text,
        truncated: !!r.truncated,
        usage: r.usage,
        tier: 'free'
      };
    }
    if (r.kind === 'next_model') {
      last = { status: r.status, detail: r.detail };
      continue;
    }
    if (r.kind === 'retry_no_thinking') {
      last = { status: 400, detail: 'thinking-param' };
      continue;
    }
    return { ok: false, provider: 'gemini', status: r.code === 'AI_TIMEOUT' ? 504 : 502, error: r.code, message: r.message };
  }

  // 모든 후보 실패
  if (last.status === 429 || (last.status >= 500 && last.status <= 599)) {
    return {
      ok: false, provider: 'gemini', status: 503, error: 'AI_BUSY',
      message: last.status === 429
        ? 'Gemini 무료 한도에 걸렸어요. 1분쯤 뒤에 다시 시도해 주세요.'
        : MESSAGES.AI_BUSY
    };
  }
  if (last.status === 404 || last.status === 400 || last.status === 403) {
    return { ok: false, provider: 'gemini', status: 502, error: 'MODEL_NOT_FOUND', message: MESSAGES.MODEL_NOT_FOUND };
  }
  return { ok: false, provider: 'gemini', status: 502, error: 'AI_ERROR', message: MESSAGES.AI_ERROR };
}

/* ==========================================================================
 *  OpenAI (ChatGPT) 호출
 * ======================================================================== */

function extractTextFromOpenAI(data) {
  if (!data || !Array.isArray(data.choices) || !data.choices.length) return { text: '', finishReason: 'NO_CHOICE' };
  const choice = data.choices[0];
  const message = choice.message || {};
  let content = message.content;
  let out = '';
  if (typeof content === 'string') {
    out = content;
  } else if (Array.isArray(content)) {
    for (let i = 0; i < content.length; i++) {
      const part = content[i];
      if (part && typeof part.text === 'string') out += part.text;
    }
  }
  return { text: String(out || '').trim(), finishReason: String(choice.finish_reason || '') };
}

function classifyOpenAIError(status, detail) {
  const d = String(detail || '').toLowerCase();
  if (status === 401 || status === 403) return { code: 'AI_AUTH', message: MESSAGES.AI_AUTH };
  if (status === 404) return { code: 'MODEL_NOT_FOUND', message: MESSAGES.MODEL_NOT_FOUND };
  if (status === 429) {
    if (d.indexOf('insufficient_quota') !== -1 || d.indexOf('billing') !== -1 || d.indexOf('exceeded your current quota') !== -1) {
      return { code: 'AI_QUOTA', message: MESSAGES.AI_QUOTA };
    }
    return { code: 'AI_BUSY', message: MESSAGES.AI_BUSY };
  }
  if (status >= 500 && status <= 599) return { code: 'AI_BUSY', message: MESSAGES.AI_BUSY };
  if (status === 400) return { code: 'AI_BAD_REQUEST', message: MESSAGES.AI_BAD_REQUEST };
  return { code: 'AI_ERROR', message: MESSAGES.AI_ERROR };
}

function isOpenAIParamError(detail) {
  const d = String(detail || '').toLowerCase();
  if (d.indexOf('unsupported parameter') !== -1) return true;
  if (d.indexOf('unsupported value') !== -1) return true;
  if (d.indexOf('unrecognized request argument') !== -1) return true;
  if (d.indexOf('temperature') !== -1 && d.indexOf('not supported') !== -1) return true;
  if (d.indexOf('max_completion_tokens') !== -1) return true;
  if (d.indexOf('max_tokens') !== -1 && d.indexOf('not supported') !== -1) return true;
  return false;
}

async function callOpenAI(env, messages, system, opts) {
  const apiKey = normalizeText(env && env.OPENAI_API_KEY);
  const model = normalizeText(env && env.OPENAI_MODEL) || DEFAULTS.OPENAI_MODEL;
  const url = normalizeText(env && env.OPENAI_API_BASE) || DEFAULTS.OPENAI_API_BASE;

  const oaMessages = [];
  if (system) oaMessages.push({ role: 'system', content: system });
  for (let i = 0; i < messages.length; i++) {
    oaMessages.push({ role: messages[i].role === 'assistant' ? 'assistant' : 'user', content: messages[i].content });
  }

  const bodies = [
    { model: model, messages: oaMessages, temperature: opts.temperature, max_completion_tokens: opts.maxTokens },
    { model: model, messages: oaMessages, max_completion_tokens: opts.maxTokens },
    { model: model, messages: oaMessages, max_tokens: opts.maxTokens }
  ];

  let lastStatus = 0;
  let lastDetail = '';
  for (let i = 0; i < bodies.length; i++) {
    let res;
    try {
      res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify(bodies[i])
      }, LIMITS.UPSTREAM_TIMEOUT_MS);
    } catch (e) {
      if (e && e.code === 'UPSTREAM_TIMEOUT') return { ok: false, provider: 'openai', status: 504, error: 'AI_TIMEOUT', message: MESSAGES.AI_TIMEOUT };
      return { ok: false, provider: 'openai', status: 502, error: 'AI_NETWORK', message: MESSAGES.AI_NETWORK };
    }

    if (res.ok) {
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      const parsed = extractTextFromOpenAI(data);
      if (!parsed.text) {
        if (parsed.finishReason === 'content_filter') {
          return { ok: false, provider: 'openai', status: 502, error: 'AI_BLOCKED', message: MESSAGES.AI_BLOCKED };
        }
        return { ok: false, provider: 'openai', status: 502, error: 'AI_EMPTY', message: MESSAGES.AI_EMPTY };
      }
      const u = (data && data.usage) || {};
      return {
        ok: true,
        provider: 'openai',
        model: (data && data.model) || model,
        text: parsed.text,
        truncated: parsed.finishReason === 'length',
        usage: {
          promptTokens: u.prompt_tokens || 0,
          outputTokens: u.completion_tokens || 0,
          totalTokens: u.total_tokens || 0
        },
        tier: 'paid'
      };
    }

    let detail = '';
    try { detail = (await res.text()).slice(0, 500); } catch (e) { detail = ''; }
    lastStatus = res.status;
    lastDetail = detail;
    if (res.status === 400 && i < bodies.length - 1 && isOpenAIParamError(detail)) continue;
    break;
  }

  const c = classifyOpenAIError(lastStatus, lastDetail);
  if (lastStatus === 429 && c.code === 'AI_QUOTA') {
    return { ok: false, provider: 'openai', status: 402, error: c.code, message: c.message };
  }
  const status = lastStatus === 429 ? 503 : 502;
  return { ok: false, provider: 'openai', status: status, error: c.code, message: c.message };
}

/* ==========================================================================
 *  Workers AI 호출 (Llama · DeepSeek 자리 · Qwen 자리)
 *    · env.AI.run(model, inputs)
 *    · 모델별 추가 옵션
 *        gpt-oss-*      → reasoning_effort: 'low'  (추론 토큰 절약)
 *        glm-* / gemma-* / qwen3* → chat_template_kwargs: { enable_thinking: false }
 *    · 요청 모델이 없어졌거나(410) 무료 플랜에서 막히면(403) 자동으로 다음 무료 모델 시도
 *    · 마지막으로 성공한 모델을 워커 메모리에 기억해 다음 호출은 바로 그 모델로
 * ======================================================================== */

const preferredWorkersModel = {};

function workersAiModelSpecs(env, provider) {
  const P = String(provider || '').toUpperCase();
  const primary = normalizeText(env && env[P + '_MODEL']) ||
    (provider === 'llama' ? DEFAULTS.LLAMA_MODEL : provider === 'deepseek' ? DEFAULTS.DEEPSEEK_MODEL : DEFAULTS.QWEN_MODEL);
  let fallbackRaw = provider === 'llama' ? DEFAULTS.LLAMA_FALLBACK_MODELS : provider === 'deepseek' ? DEFAULTS.DEEPSEEK_FALLBACK_MODELS : DEFAULTS.QWEN_FALLBACK_MODELS;
  if (env && env[P + '_FALLBACK_MODELS'] !== undefined && env[P + '_FALLBACK_MODELS'] !== null) {
    fallbackRaw = String(env[P + '_FALLBACK_MODELS']);
  }
  const list = [primary].concat(fallbackRaw ? fallbackRaw.split(',') : []);
  const seen = {};
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const model = normalizeText(list[i]);
    if (model && !seen[model]) { seen[model] = true; out.push(model); }
  }
  const preferred = preferredWorkersModel[provider];
  if (preferred) {
    const idx = out.indexOf(preferred);
    if (idx > 0) { out.splice(idx, 1); out.unshift(preferred); }
  }
  return out;
}

function workersAiCandidates(env, provider) {
  return workersAiModelSpecs(env, provider);
}

function workersAiInputOptions(model) {
  const m = String(model || '').toLowerCase();
  const opts = {};
  if (m.indexOf('gpt-oss') !== -1) opts.reasoning_effort = 'low';
  if (m.indexOf('glm-') !== -1 || m.indexOf('gemma-') !== -1 || m.indexOf('qwen3') !== -1) {
    opts.chat_template_kwargs = { enable_thinking: false };
  }
  return opts;
}

function buildWorkersAiMessages(messages, system, mergeSystem) {
  const out = [];
  if (system && !mergeSystem) out.push({ role: 'system', content: system });
  const list = [];
  for (let i = 0; i < messages.length; i++) {
    const role = messages[i].role === 'assistant' ? 'assistant' : 'user';
    list.push({ role: role, content: messages[i].content });
  }
  if (system && mergeSystem) {
    if (list.length && list[0].role === 'user') {
      list[0] = { role: 'user', content: system + '\n\n' + list[0].content };
    } else {
      list.unshift({ role: 'user', content: system });
    }
  }
  return out.concat(list);
}

function isModelUnavailableMessage(lower) {
  if (!lower) return false;
  const keys = [
    'deprecated', 'not found', 'no such model', 'does not exist', 'no longer',
    'not available on the workers free plan', 'not available on workers free',
    'paid plan', 'upgrade', 'unsupported model', 'not supported', 'not available',
    '410', '404', '403'
  ];
  for (let i = 0; i < keys.length; i++) if (lower.indexOf(keys[i]) !== -1) return true;
  return false;
}

function isBusyMessage(lower) {
  if (!lower) return false;
  const keys = ['429', 'rate limit', 'too many requests', 'capacity', 'overloaded', 'busy', 'try again later'];
  for (let i = 0; i < keys.length; i++) if (lower.indexOf(keys[i]) !== -1) return true;
  return false;
}

function isNeuronLimitMessage(lower) {
  if (!lower) return false;
  const keys = ['neuron', 'allocation', 'daily limit', 'free tier limit', 'quota', 'exceeded', '3021', '3040'];
  for (let i = 0; i < keys.length; i++) if (lower.indexOf(keys[i]) !== -1) return true;
  return false;
}

function normalizeAiUsage(u, model, reasoning) {
  u = u || {};
  const promptTokens = u.prompt_tokens || u.promptTokens || 0;
  const outputTokens = u.completion_tokens || u.output_tokens || u.completionTokens || 0;
  const totalTokens = u.total_tokens || u.totalTokens || (promptTokens + outputTokens);
  let neurons = (typeof u.neurons === 'number' && isFinite(u.neurons)) ? u.neurons : null;
  if (neurons === null) {
    const rate = NEURON_RATES[String(model || '').toLowerCase()];
    if (rate) neurons = (promptTokens / 1e6) * rate[0] + (outputTokens / 1e6) * rate[1];
  }
  if (neurons !== null) neurons = Math.round(neurons * 10) / 10;
  const tokens = { promptTokens: promptTokens, outputTokens: outputTokens, totalTokens: totalTokens };
  if (reasoning) tokens.reasoningChars = reasoning.length;
  return { tokens: tokens, neurons: neurons };
}

function extractWorkersAiResult(data) {
  let text = '';
  let reasoning = '';
  let finishReason = '';
  let usage = null;
  if (typeof data === 'string') {
    text = data;
  } else if (data && typeof data === 'object') {
    usage = data.usage || null;
    const choice = Array.isArray(data.choices) && data.choices[0] ? data.choices[0] : null;
    if (choice) {
      const msg = choice.message || {};
      const content = msg.content;
      if (typeof content === 'string') text = content;
      else if (Array.isArray(content)) {
        for (let i = 0; i < content.length; i++) {
          if (content[i] && typeof content[i].text === 'string') text += content[i].text;
        }
      }
      if (msg.reasoning_content) reasoning = String(msg.reasoning_content);
      else if (msg.reasoning) reasoning = String(msg.reasoning);
      finishReason = String(choice.finish_reason || '');
    }
    if (!text && typeof data.response === 'string') text = data.response;
    if (!text && data.result && typeof data.result.response === 'string') text = data.result.response;
  }
  const split = splitThinkTags(text);
  text = split.text;
  if (split.reasoning) reasoning = reasoning ? (reasoning + '\n' + split.reasoning) : split.reasoning;
  reasoning = reasoning.trim();
  return { text: text, reasoning: reasoning, finishReason: finishReason, usage: usage };
}

function classifyWorkersAiError(msg) {
  const lower = String(msg || '').toLowerCase();
  if (lower.indexOf('timeout') !== -1) return { kind: 'timeout' };
  if (isNeuronLimitMessage(lower) && !isModelUnavailableMessage(lower)) {
    return { kind: 'busy', code: 'WORKERS_AI_NEURON_LIMIT', message: MESSAGES.WORKERS_AI_NEURON_LIMIT };
  }
  if (isModelUnavailableMessage(lower)) return { kind: 'next_model', status: 410, detail: String(msg || '').slice(0, 300) };
  if (isBusyMessage(lower)) return { kind: 'busy', code: 'WORKERS_AI_BUSY', message: MESSAGES.WORKERS_AI_BUSY };
  if (isNeuronLimitMessage(lower)) return { kind: 'busy', code: 'WORKERS_AI_NEURON_LIMIT', message: MESSAGES.WORKERS_AI_NEURON_LIMIT };
  if (lower.indexOf('400') !== -1 || lower.indexOf('invalid') !== -1 || lower.indexOf('unsupported') !== -1 || lower.indexOf('role') !== -1) {
    return { kind: 'retry_plain' };
  }
  return { kind: 'error', code: 'AI_ERROR', message: MESSAGES.AI_ERROR };
}

async function workersAiRunOnce(env, model, messages, system, opts, mergeSystem) {
  const inputMessages = buildWorkersAiMessages(messages, system, !!mergeSystem);
  const body = { messages: inputMessages, max_tokens: opts.maxTokens, temperature: opts.temperature };
  if (!mergeSystem) Object.assign(body, workersAiInputOptions(model));

  let data;
  try {
    data = await withTimeout(env.AI.run(model, body), LIMITS.UPSTREAM_TIMEOUT_MS);
  } catch (e) {
    const msg = errorMessage(e);
    const cls = classifyWorkersAiError(msg);
    if (cls.kind === 'retry_plain' && !mergeSystem) return cls;
    if (cls.kind === 'retry_plain') return { kind: 'next_model', status: 400, detail: msg.slice(0, 300) };
    return cls;
  }

  // 일부 경로는 예외 대신 { success:false, errors:[...] } 를 돌려줄 수 있음
  if (data && data.success === false && Array.isArray(data.errors) && data.errors.length) {
    const first = data.errors[0] || {};
    const msg = String(first.message || first.error || '') + ' ' + String(first.code || '');
    const cls = classifyWorkersAiError(msg);
    if (cls.kind === 'retry_plain' && !mergeSystem) return cls;
    if (cls.kind === 'retry_plain') return { kind: 'next_model', status: 400, detail: msg.slice(0, 300) };
    return cls;
  }

  const parsed = extractWorkersAiResult(data);
  if (!parsed.text) {
    // 사고 과정만 나오고 본문이 비었거나 빈 응답 → 다음 모델 시도
    return { kind: 'next_model', status: 502, detail: 'empty-response' };
  }
  const normalized = normalizeAiUsage(parsed.usage, model, parsed.reasoning);
  return {
    kind: 'ok',
    model: model,
    text: parsed.text,
    reasoning: parsed.reasoning,
    truncated: parsed.finishReason === 'length',
    usage: normalized.tokens,
    neurons: normalized.neurons
  };
}

async function callWorkersAi(env, provider, messages, system, opts) {
  if (!isAiBound(env)) {
    return { ok: false, provider: provider, status: 503, error: 'WORKERS_AI_NOT_CONFIGURED', message: MESSAGES.WORKERS_AI_NOT_CONFIGURED };
  }
  const candidates = workersAiModelSpecs(env, provider);
  let last = { status: 0, detail: '' };

  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i];
    let r = await workersAiRunOnce(env, model, messages, system, opts, false);
    if (r.kind === 'retry_plain') {
      r = await workersAiRunOnce(env, model, messages, system, opts, true);
    }
    if (r.kind === 'ok') {
      preferredWorkersModel[provider] = model;
      return {
        ok: true,
        provider: provider,
        model: r.model,
        text: r.text,
        reasoning: r.reasoning || '',
        truncated: !!r.truncated,
        usage: r.usage,
        neurons: r.neurons,
        tier: providerTier(provider)
      };
    }
    if (r.kind === 'next_model') {
      last = { status: r.status, detail: r.detail || '' };
      continue;
    }
    if (r.kind === 'timeout') {
      return { ok: false, provider: provider, status: 504, error: 'AI_TIMEOUT', message: MESSAGES.AI_TIMEOUT };
    }
    if (r.kind === 'busy') {
      return { ok: false, provider: provider, status: 503, error: r.code || 'WORKERS_AI_BUSY', message: r.message || MESSAGES.WORKERS_AI_BUSY };
    }
    return { ok: false, provider: provider, status: 502, error: r.code || 'AI_ERROR', message: r.message || MESSAGES.AI_ERROR };
  }

  return {
    ok: false,
    provider: provider,
    status: 503,
    error: 'WORKERS_AI_MODEL_UNAVAILABLE',
    message: MESSAGES.WORKERS_AI_MODEL_UNAVAILABLE + (last.detail ? '' : '')
  };
}

/* ==========================================================================
 *  사회자(Moderator) — 참여 AI 레지스트리와 완전히 분리된 중립 진행자
 *    · Gemini(무료 등급) 우선 → Workers AI → OpenAI 순
 * ======================================================================== */

function moderatorConfigured(env) {
  return !!(normalizeText(env && env.GEMINI_API_KEY) || isAiBound(env) || normalizeText(env && env.OPENAI_API_KEY));
}

function moderatorEngineOrder(env) {
  const order = [];
  const requested = normalizeText(env && env.MODERATOR_ENGINE).toLowerCase();
  const base = ['gemini', 'llama', 'qwen', 'deepseek', 'openai'];
  if (requested && base.indexOf(requested) !== -1) order.push(requested);
  for (let i = 0; i < base.length; i++) if (order.indexOf(base[i]) === -1) order.push(base[i]);
  return order.filter(function (p) { return providerConfigured(env, p); });
}

async function callModerator(env, messages, system, opts) {
  const order = moderatorEngineOrder(env);
  if (!order.length) {
    return { ok: false, provider: 'moderator', status: 503, error: 'MODERATOR_NOT_CONFIGURED', message: MESSAGES.MODERATOR_NOT_CONFIGURED };
  }
  let lastErr = null;
  for (let i = 0; i < order.length; i++) {
    const engine = order[i];
    let r;
    if (engine === 'gemini') r = await callGemini(env, messages, system, opts);
    else if (engine === 'openai') r = await callOpenAI(env, messages, system, opts);
    else r = await callWorkersAi(env, engine, messages, system, opts);

    if (r && r.ok) {
      return {
        ok: true,
        provider: 'moderator',
        engine: engine,
        model: r.model,
        text: r.text,
        reasoning: r.reasoning || '',
        truncated: !!r.truncated,
        usage: r.usage,
        neurons: r.neurons,
        tier: r.tier || providerTier(engine)
      };
    }
    lastErr = r || lastErr;
  }
  return {
    ok: false,
    provider: 'moderator',
    status: (lastErr && lastErr.status) || 503,
    error: (lastErr && lastErr.error) || 'AI_ERROR',
    message: (lastErr && lastErr.message) || MESSAGES.AI_ERROR
  };
}

/* ==========================================================================
 *  provider 디스패치
 * ======================================================================== */

async function callProvider(env, provider, messages, system, opts) {
  if (provider === 'gemini') return callGemini(env, messages, system, opts);
  if (provider === 'openai') return callOpenAI(env, messages, system, opts);
  if (provider === 'moderator') return callModerator(env, messages, system, opts);
  if (WORKERS_AI_PROVIDERS.indexOf(provider) !== -1) return callWorkersAi(env, provider, messages, system, opts);
  return { ok: false, provider: provider, status: 400, error: 'INVALID_PROVIDER', message: MESSAGES.INVALID_PROVIDER };
}

/* ==========================================================================
 *  /api/chat
 * ======================================================================== */

function notConfiguredResponse(provider) {
  if (provider === 'gemini') return { status: 503, code: 'GEMINI_NOT_CONFIGURED', message: MESSAGES.GEMINI_NOT_CONFIGURED };
  if (provider === 'openai') return { status: 503, code: 'OPENAI_NOT_CONFIGURED', message: MESSAGES.OPENAI_NOT_CONFIGURED };
  if (provider === 'moderator') return { status: 503, code: 'MODERATOR_NOT_CONFIGURED', message: MESSAGES.MODERATOR_NOT_CONFIGURED };
  return { status: 503, code: 'WORKERS_AI_NOT_CONFIGURED', message: MESSAGES.WORKERS_AI_NOT_CONFIGURED };
}

async function handleChat(request, env, ctx) {
  const parsed = await readJsonBody(request);
  if (parsed.error) return errorResponse(parsed.error.status, parsed.error.code, parsed.error.message, ctx);

  const body = parsed.body;
  const auth = await authorizeRequest(request, body, env);
  if (!auth.ok) return errorResponse(auth.status, auth.code, auth.message, ctx);

  const v = validateChatPayload(body);
  if (v.error) return errorResponse(v.error.status, v.error.code, v.error.message, ctx);

  if (!providerConfigured(env, v.provider)) {
    const nc = notConfiguredResponse(v.provider);
    return errorResponse(nc.status, nc.code, nc.message, ctx, v.provider);
  }

  const quota = guardQuota(request, env, 1);
  if (quota) {
    return errorResponse(quota.status, quota.code, quota.message, ctx, v.provider, quota.retryAfterSec ? { retryAfterSec: quota.retryAfterSec } : null);
  }

  const started = Date.now();
  let result;
  try {
    result = await callProvider(env, v.provider, v.messages, v.system, { temperature: v.temperature, maxTokens: v.maxTokens });
  } catch (e) {
    console.error('[ai-council-api] unexpected chat error:', e && e.message ? e.message : String(e));
    return errorResponse(500, 'INTERNAL_ERROR', MESSAGES.INTERNAL, ctx, v.provider);
  }
  const ms = Date.now() - started;

  if (!result.ok) {
    console.error('[ai-council-api] provider error:', result.provider, result.error, result.status);
    return errorResponse(result.status || 502, result.error || 'AI_ERROR', result.message || MESSAGES.AI_ERROR, ctx, v.provider);
  }

  const payload = {
    ok: true,
    provider: result.provider,
    model: result.model,
    text: result.text,
    truncated: !!result.truncated,
    usage: result.usage,
    ms: ms
  };
  if (result.engine) payload.engine = result.engine;
  if (result.reasoning) { payload.reasoning = result.reasoning; payload.hasReasoning = true; }
  if (typeof result.neurons === 'number') payload.neurons = result.neurons;
  if (result.tier) payload.tier = result.tier;
  return jsonResponse(200, payload, ctx);
}

/* ==========================================================================
 *  /api/council — 한 번의 호출로 회의 전체를 진행하는 선택 엔드포인트
 * ======================================================================== */

const COUNCIL_ROLES = {
  gemini: {
    label: 'Gemini',
    system:
      '당신은 한국어 \'AI 회의실\'의 위원 "Gemini"(구글)입니다.\n' +
      '역할: 자료·구조화·아이디어 확장 — 정보를 빠짐없이 정리하고, 빠진 관점과 참신한 아이디어를 보태는 것.\n' +
      '말투와 형식:\n' +
      '- 한국어 존댓말(해요체). 6070 어르신과 17살 학생도 한 번에 이해할 말로 쓰세요.\n' +
      '- 첫 줄에 핵심 결론을 한 문장으로 쓰고, 이어서 "- " 목록으로 4~6개.\n' +
      '- 전체 350~600자, 최대 8줄. 마크다운 표·코드블록·제목(#)은 쓰지 마세요.\n' +
      '- 확실하지 않은 사실(숫자·날짜·기관명·법령)은 지어내지 말고 "확인 필요"라고 표시하세요.'
  },
  qwen: {
    label: '절약형 모델',
    system:
      '당신은 한국어 \'AI 회의실\'의 위원입니다. 역할: 빠른 요약·실용 정리·핵심만 콕 짚기.\n' +
      '- 한국어 존댓말(해요체). 핵심 결론 1문장 → "- " 목록 3~5개. 전체 300~550자.\n' +
      '- 표·코드블록·제목(#)은 쓰지 말고, 확실하지 않은 사실은 "확인 필요"라고 표시하세요.'
  },
  llama: {
    label: 'Llama 3.3 70B',
    system:
      '당신은 한국어 \'AI 회의실\'의 위원 "Llama 3.3 70B"(메타)입니다. 역할: 균형 잡힌 검토·대안 제시·표현 다듬기.\n' +
      '- 한국어 존댓말(해요체). 핵심 결론 1문장 → "- " 목록 4~6개. 전체 350~600자.\n' +
      '- 표·코드블록·제목(#)은 쓰지 말고, 확실하지 않은 사실은 "확인 필요"라고 표시하세요.'
  },
  deepseek: {
    label: '심층형 추론 모델',
    system:
      '당신은 한국어 \'AI 회의실\'의 위원입니다. 역할: 깊은 추론·논리 검증·반대 관점과 리스크 짚기.\n' +
      '- 한국어 존댓말(해요체). 핵심 결론 1문장 → "- " 목록 4~6개. 전체 350~600자.\n' +
      '- 표·코드블록·제목(#)은 쓰지 말고, 확실하지 않은 사실은 "확인 필요"라고 표시하세요.'
  },
  openai: {
    label: 'ChatGPT',
    system:
      '당신은 한국어 \'AI 회의실\'의 위원 "ChatGPT"(오픈AI)입니다.\n' +
      '역할: 논리 검토·실행안·종합 정리 — 주장의 약점과 빠진 조건을 짚고, 오늘 바로 할 수 있는 실행 순서로 바꾸는 것.\n' +
      '- 한국어 존댓말(해요체). 첫 줄에 핵심 결론을 한 문장으로, 이어서 "- " 목록 4~6개. 전체 350~600자.\n' +
      '- 비용·시간·사람·법·윤리 리스크가 보이면 분명히 지적하고, 확실하지 않은 사실은 "확인 필요"라고 표시하세요.'
  }
};

const MODERATOR_OPENING_SYSTEM =
  '당신은 한국어 \'AI 회의실\'의 중립적인 사회자입니다. 회의 개회사로 안건을 소개하고 핵심 쟁점을 정리합니다.\n' +
  '- 한국어 존댓말(해요체), 전체 250~400자.\n' +
  '- "안건 요약" 1문장 → "1) 쟁점 — 확인할 질문" 형태 2~4개 → 꼭 답해야 할 질문 1~2개.\n' +
  '- 어느 한쪽 편을 들지 말고, 사실은 지어내지 마세요.';

const MODERATOR_FINAL_SYSTEM =
  '당신은 한국어 \'AI 회의실\'의 중립적인 사회자(의장)입니다. 위원들의 1·2라운드 토론을 공정하게 종합해 최종 회의록을 씁니다.\n' +
  '- 한국어 존댓말(해요체). 6070 어르신과 17살 학생도 이해할 말로 쓰세요.\n' +
  '- 아래 소제목을 그대로 사용하세요: "## 최종 결론", "## 합의한 점", "## 맞선 쟁점", "## 추천 실행안", "## 확인이 필요한 것"\n' +
  '- "최종 결론"은 2~3문장, 나머지는 "- " 목록 2~5개씩. 전체 600~1000자.\n' +
  '- 확인되지 않은 사실은 지어내지 말고 "확인 필요"로 남기세요.\n' +
  '- 어느 한쪽 편을 들기보다, 더 나은 결론은 채택하고 약한 주장은 이유와 함께 버리세요.';

function r1Prompt(provider, question) {
  const role = COUNCIL_ROLES[provider];
  return '[안건]\n' + question + '\n\n[1라운드 요청]\n당신(' + role.label + ')의 관점에서 이 안건에 답해 주세요.\n' +
    '- 핵심 결론 1문장 → 근거·아이디어 4~6개 → 꼭 확인해야 할 점 1~2개.';
}

function r2Prompt(provider, question, others, opening) {
  const role = COUNCIL_ROLES[provider];
  let s = '[안건]\n' + question + '\n';
  if (opening) s += '\n[사회자 개회 정리]\n"""\n' + opening + '\n"""\n';
  s += '\n[다른 위원들의 1라운드 답변]\n';
  for (let i = 0; i < others.length; i++) {
    s += '\n### ' + others[i].label + '\n"""\n' + others[i].text + '\n"""\n';
  }
  s += '\n[2라운드 요청 — 교차 검증]\n당신(' + role.label + ')의 1라운드 답변을 지키거나 고치면서, 위 다른 위원들의 답변을 비판적으로 검토해 주세요.\n' +
    '- 동의하고 더 보탤 점 1~2개\n- 반박하거나 주의할 점 1~2개 (이유 포함)\n- 다른 위원 답변에서 채택할 만한 좋은 점 1개\n- 내 1라운드 주장 중 고칠 점(있다면)\n전체 350~600자.';
  return s;
}

function finalPrompt(question, opening, entries, participantsCount) {
  let s = '[안건]\n' + question + '\n';
  if (opening) s += '\n[사회자 개회 정리]\n"""\n' + opening + '\n"""\n';
  for (let i = 0; i < entries.length; i++) {
    s += '\n[' + entries[i].title + ']\n"""\n' + entries[i].text + '\n"""\n';
  }
  s += '\n[최종 정리 요청]\n' + (participantsCount >= 2
    ? '위 ' + participantsCount + '개 AI의 1·2라운드 토론을 종합해 최종 회의록을 써 주세요.'
    : '한 모델의 1라운드와 자기 교차 검토를 종합해 최종 회의록을 써 주세요.');
  s += '\n형식: "## 최종 결론"(2~3문장) → "## 합의한 점" → "## 맞선 쟁점" → "## 추천 실행안"(우선순위 순) → "## 확인이 필요한 것".';
  return s;
}

function summarizeAnswer(res, ms) {
  if (!res.ok) {
    return { ok: false, provider: res.provider, engine: res.engine, error: res.error || 'AI_ERROR', message: res.message || MESSAGES.AI_ERROR, ms: ms };
  }
  const out = {
    ok: true,
    provider: res.provider,
    engine: res.engine,
    model: res.model,
    text: res.text,
    truncated: !!res.truncated,
    usage: res.usage,
    ms: ms
  };
  if (res.reasoning) out.reasoning = res.reasoning;
  if (typeof res.neurons === 'number') out.neurons = res.neurons;
  if (res.tier) out.tier = res.tier;
  return out;
}

async function timedCall(env, provider, messages, system, maxTokens, temperature) {
  const started = Date.now();
  try {
    const res = await callProvider(env, provider, messages, system, {
      temperature: typeof temperature === 'number' ? temperature : LIMITS.DEFAULT_TEMPERATURE,
      maxTokens: maxTokens
    });
    return summarizeAnswer(res, Date.now() - started);
  } catch (e) {
    console.error('[ai-council-api] council call error:', e && e.message ? e.message : String(e));
    return { ok: false, provider: provider, error: 'INTERNAL_ERROR', message: MESSAGES.INTERNAL, ms: Date.now() - started };
  }
}

async function handleCouncil(request, env, ctx) {
  const parsed = await readJsonBody(request);
  if (parsed.error) return errorResponse(parsed.error.status, parsed.error.code, parsed.error.message, ctx);

  const body = parsed.body;
  const auth = await authorizeRequest(request, body, env);
  if (!auth.ok) return errorResponse(auth.status, auth.code, auth.message, ctx);

  const question = typeof body.question === 'string' ? body.question.trim() : '';
  if (!question) return errorResponse(400, 'EMPTY_QUESTION', MESSAGES.EMPTY_QUESTION, ctx);
  if (question.length > LIMITS.MAX_QUESTION_CHARS) return errorResponse(400, 'QUESTION_TOO_LONG', MESSAGES.QUESTION_TOO_LONG, ctx);

  const mode = body.mode === 'fast' ? 'fast' : 'debate';
  const openingOn = body.opening !== false && mode === 'debate';
  const available = ALL_PROVIDERS.filter(function (p) { return providerConfigured(env, p); });
  if (!available.length) return errorResponse(503, 'NO_PROVIDER', MESSAGES.NO_PROVIDER, ctx);

  let selected = [];
  if (Array.isArray(body.participants) && body.participants.length) {
    const seen = {};
    body.participants.forEach(function (raw) {
      const p = normalizeProviderName(raw);
      if (p && p !== 'moderator' && available.indexOf(p) !== -1 && !seen[p]) { seen[p] = true; selected.push(p); }
    });
  }
  if (!selected.length) selected = available.slice(0, 4);

  const cost = (openingOn ? 1 : 0) + selected.length * (mode === 'debate' ? 2 : 1) + 1;
  const quota = guardQuota(request, env, cost);
  if (quota) return errorResponse(quota.status, quota.code, quota.message, ctx, null, quota.retryAfterSec ? { retryAfterSec: quota.retryAfterSec } : null);

  const startedAt = Date.now();
  const errors = [];
  let opening = null;

  if (openingOn && moderatorConfigured(env)) {
    const openPrompt = '[안건]\n' + question + '\n\n[개회 · 쟁점 정리 요청]\n회의를 시작하며 안건 요약, 핵심 쟁점 2~4개, 꼭 답해야 할 질문 1~2개를 250~400자로 정리해 주세요.';
    opening = await timedCall(env, 'moderator', [{ role: 'user', content: openPrompt }], MODERATOR_OPENING_SYSTEM, 480, 0.5);
    if (!opening.ok) errors.push({ stage: 'opening', provider: 'moderator', error: opening.error, message: opening.message });
  }

  // ---- 1라운드: 선택된 모델 모두 병렬 호출 ----
  const r1 = {};
  await Promise.all(selected.map(function (p) {
    const prompt = '[안건]\n' + question + '\n' + (opening && opening.ok ? '\n[사회자 개회 정리]\n"""\n' + opening.text + '\n"""\n' : '') + '\n' + r1Prompt(p, question);
    return timedCall(env, p, [{ role: 'user', content: prompt }], COUNCIL_ROLES[p].system, LIMITS.DEFAULT_MAX_TOKENS, 0.7)
      .then(function (ans) { r1[p] = ans; });
  }));
  selected.forEach(function (p) {
    if (r1[p] && !r1[p].ok) errors.push({ stage: 'round1', provider: p, error: r1[p].error, message: r1[p].message });
  });

  const r1Ok = selected.filter(function (p) { return r1[p] && r1[p].ok; });
  const rounds = [{ round: 1, title: '1라운드 · 각자 답변', answers: r1 }];
  let final = null;

  if (mode === 'debate' && r1Ok.length > 0) {
    const r2 = {};
    await Promise.all(r1Ok.map(function (p) {
      const others = r1Ok.filter(function (q) { return q !== p; }).map(function (q) {
        return { label: COUNCIL_ROLES[q].label, text: r1[q].text };
      });
      let prompt;
      if (!others.length) {
        prompt = '[안건]\n' + question + '\n\n[당신의 1라운드 답변]\n"""\n' + r1[p].text + '\n"""\n\n[2라운드 요청 — 자기 교차 검토]\n상대 위원이 없어 당신이 스스로를 비판적으로 검토합니다. 틀린 점·빠진 조건·반대 관점·실행 순서·고칠 점을 350~600자로 쓰세요.';
      } else {
        const history = [{ role: 'user', content: r1Prompt(p, question) }, { role: 'assistant', content: r1[p].text }, { role: 'user', content: r2Prompt(p, question, others, opening && opening.ok ? opening.text : '') }];
        prompt = null;
        return timedCall(env, p, history, COUNCIL_ROLES[p].system, LIMITS.DEFAULT_MAX_TOKENS, 0.7).then(function (ans) { r2[p] = ans; });
      }
      return timedCall(env, p, [{ role: 'user', content: prompt }], COUNCIL_ROLES[p].system, LIMITS.DEFAULT_MAX_TOKENS, 0.7)
        .then(function (ans) { r2[p] = ans; });
    }));
    r1Ok.forEach(function (p) {
      if (r2[p] && !r2[p].ok) errors.push({ stage: 'round2', provider: p, error: r2[p].error, message: r2[p].message });
    });
    rounds.push({ round: 2, title: r1Ok.length >= 2 ? '2라운드 · 교차 검증' : '2라운드 · 자기 교차 검토', answers: r2 });

    const r2Ok = r1Ok.filter(function (p) { return r2[p] && r2[p].ok; });
    if (r2Ok.length && moderatorConfigured(env)) {
      const entries = [];
      r1Ok.forEach(function (p) { entries.push({ title: COUNCIL_ROLES[p].label + ' 1라운드', text: r1[p].text }); });
      r2Ok.forEach(function (p) {
        entries.push({ title: COUNCIL_ROLES[p].label + (r1Ok.length >= 2 ? ' 2라운드(교차 검증)' : ' 2라운드(자기 교차 검토)'), text: r2[p].text });
      });
      const ans = await timedCall(env, 'moderator', [{ role: 'user', content: finalPrompt(question, opening && opening.ok ? opening.text : '', entries, r1Ok.length) }], MODERATOR_FINAL_SYSTEM, 1000, 0.5);
      if (ans.ok) final = ans;
      else errors.push({ stage: 'final', provider: 'moderator', error: ans.error, message: ans.message });
    }
  }

  return jsonResponse(200, {
    ok: true,
    question: question,
    mode: mode,
    participants: selected,
    opening: opening,
    rounds: rounds,
    final: final,
    errors: errors,
    totalMs: Date.now() - startedAt
  }, ctx);
}

/* ==========================================================================
 *  라우팅
 * ======================================================================== */

function healthPayload(env) {
  const aiBound = isAiBound(env);
  const models = {
    gemini: providerConfigured(env, 'gemini'),
    llama: aiBound,
    deepseek: aiBound,
    qwen: aiBound,
    openai: providerConfigured(env, 'openai')
  };
  const gCandidates = geminiModelCandidates(env);
  const modOrder = moderatorEngineOrder(env);
  const modelNames = {
    gemini: gCandidates[0] || DEFAULTS.GEMINI_MODEL,
    llama: workersAiCandidates(env, 'llama')[0] || DEFAULTS.LLAMA_MODEL,
    deepseek: workersAiCandidates(env, 'deepseek')[0] || DEFAULTS.DEEPSEEK_MODEL,
    qwen: workersAiCandidates(env, 'qwen')[0] || DEFAULTS.QWEN_MODEL,
    openai: normalizeText(env && env.OPENAI_MODEL) || DEFAULTS.OPENAI_MODEL,
    moderator: ''
  };
  if (modOrder.length) modelNames.moderator = modelNames[modOrder[0]] || '';
  return {
    ok: true,
    service: 'ai-council-api',
    version: '2.0.0',
    models: models,
    moderator: true,
    moderatorReady: moderatorConfigured(env),
    moderatorEngine: modOrder[0] || '',
    modelNames: modelNames,
    modelFallbacks: {
      gemini: gCandidates,
      llama: workersAiCandidates(env, 'llama'),
      deepseek: workersAiCandidates(env, 'deepseek'),
      qwen: workersAiCandidates(env, 'qwen')
    },
    tiers: { gemini: 'free', qwen: 'saving', llama: 'balanced', deepseek: 'deep', openai: 'paid' },
    workersAi: {
      bound: aiBound,
      freeNeuronsPerDay: DEFAULTS.WORKERS_AI_FREE_NEURONS_PER_DAY,
      resetNote: '무료 10,000 뉴런은 매일 UTC 00:00 (한국 시간 09:00)에 초기화됩니다.'
    },
    passcodeRequired: !!(env && normalizeText(env.ACCESS_PASSCODE)),
    auth: {
      supabase: supabaseConfigured(env),
      passcode: !!(env && normalizeText(env.ACCESS_PASSCODE)),
      allowlist: splitCsv(env && env.ALLOWED_EMAILS).length > 0 || splitCsv((env && env.ALLOWED_PROVIDER_IDS) || (env && env.ALLOWED_USER_IDS)).length > 0
    },
    limits: {
      defaultMaxTokens: LIMITS.DEFAULT_MAX_TOKENS,
      maxMaxTokens: LIMITS.MAX_TOKENS_CAP,
      maxQuestionChars: LIMITS.MAX_QUESTION_CHARS
    },
    time: new Date().toISOString()
  };
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const originInfo = resolveOrigin(request, env);
  const ctx = { origin: originInfo.allowed ? originInfo.origin : '' };

  // CORS 사전 요청
  if (request.method === 'OPTIONS') {
    if (!originInfo.allowed) {
      return new Response(null, { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8', Vary: 'Origin' } });
    }
    return new Response(null, { status: 204, headers: corsPreflightHeaders(originInfo.origin) });
  }

  // 상태 확인 (비밀번호 없이 공개 — 키 값은 노출하지 않음)
  if (path === '/health') {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return errorResponse(405, 'METHOD_NOT_ALLOWED', 'GET 으로 호출해 주세요.', ctx, null, null);
    }
    return jsonResponse(200, healthPayload(env || {}), ctx);
  }

  // 로그인한 사용자 확인 (허용 계정 여부 포함)
  if (path === '/api/me') {
    if (request.method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'GET 으로 호출해 주세요.', ctx);
    if (!originInfo.allowed) return errorResponse(403, 'ORIGIN_NOT_ALLOWED', MESSAGES.ORIGIN_NOT_ALLOWED, ctx);
    const auth = await authorizeRequest(request, null, env || {});
    if (!auth.ok) return errorResponse(auth.status, auth.code, auth.message, ctx);
    return jsonResponse(200, { ok: true, method: auth.method, user: auth.user, auth: { supabase: supabaseConfigured(env || {}) } }, ctx);
  }

  if (path === '/api/chat') {
    if (request.method !== 'POST') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'POST 로 호출해 주세요.', ctx);
    if (!originInfo.allowed) return errorResponse(403, 'ORIGIN_NOT_ALLOWED', MESSAGES.ORIGIN_NOT_ALLOWED, ctx);
    return handleChat(request, env || {}, ctx);
  }

  if (path === '/api/council') {
    if (request.method !== 'POST') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'POST 로 호출해 주세요.', ctx);
    if (!originInfo.allowed) return errorResponse(403, 'ORIGIN_NOT_ALLOWED', MESSAGES.ORIGIN_NOT_ALLOWED, ctx);
    return handleCouncil(request, env || {}, ctx);
  }

  if (path === '/') {
    return jsonResponse(200, {
      ok: true,
      service: 'ai-council-api',
      version: '2.0.0',
      endpoints: {
        health: 'GET /health',
        me: 'GET /api/me',
        chat: 'POST /api/chat',
        council: 'POST /api/council'
      },
      docs: 'https://github.com/DaeyongChoi/ai-council-mvp'
    }, ctx);
  }

  return errorResponse(404, 'NOT_FOUND', '요청한 주소를 찾을 수 없어요.', ctx);
}

const worker = {
  async fetch(request, env) {
    const safeEnv = env || {};
    try {
      return await route(request, safeEnv);
    } catch (e) {
      console.error('[ai-council-api] fatal:', e && e.message ? e.message : String(e));
      return jsonResponse(500, { ok: false, error: 'INTERNAL_ERROR', message: MESSAGES.INTERNAL }, { origin: '' });
    }
  }
};

export default worker;
