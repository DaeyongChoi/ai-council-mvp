/**
 * ============================================================================
 *  AI 회의실 (AI Council MVP) — Cloudflare Worker 중계 서버
 * ----------------------------------------------------------------------------
 *  · GET  /health      : 상태 확인 (키 등록 여부만 공개, 키 값은 절대 아님)
 *  · GET  /api/me      : 로그인한 사용자 확인 (소셜 로그인·허용 계정 검사)
 *  · POST /api/chat    : { provider: 'gemini'|'openai', messages: [...], system?, temperature?, maxTokens? }
 *  · POST /api/council : { question, mode?: 'debate'|'fast' } — 한 번의 호출로 회의 전체 진행(선택)
 *  · OPTIONS *         : CORS 사전 요청
 *
 *  [보안 원칙]
 *  · API 키는 코드에 적지 않습니다. Cloudflare Secret 으로만 등록합니다.
 *        GEMINI_API_KEY, OPENAI_API_KEY, ACCESS_PASSCODE
 *  · 로그인 검증(기본): env.SUPABASE_URL · env.SUPABASE_ANON_KEY 가 있으면
 *    Authorization: Bearer <Supabase access_token> 을 Supabase /auth/v1/user 로 확인합니다.
 *    · env.ALLOWED_EMAILS      (쉼표 구분, 소문자 비교) — 예: you@example.com
 *    · env.ALLOWED_PROVIDER_IDS (쉼표 구분) — 카카오 등 provider 사용자 ID
 *    · 둘 중 하나라도 설정되면 "하나라도 일치"해야 통과(아니면 403). 둘 다 비면 로그인된 모든 사용자 허용.
 *  · env.ACCESS_PASSCODE 는 보조 수단: Bearer 없이 X-Council-Passcode(또는 본문 passcode)가 맞으면 통과.
 *  · OPENAI_API_KEY 가 비어 있어도 정상 동작합니다. (/health 의 models.openai = false,
 *    Gemini 단독 모드. 나중에 Secret 만 추가하면 코드 수정 없이 2개 모델 토론으로 전환)
 *
 *  [배포]
 *    Dashboard: Workers & Pages → Create Worker → 이름 ai-council-api → 이 파일 붙여넣기
 *    CLI      : cd worker && npx wrangler deploy
 * ============================================================================
 */

const DEFAULTS = {
  GEMINI_MODEL: 'gemini-2.5-flash',
  GEMINI_FALLBACK_MODELS: 'gemini-flash-latest,gemini-3.5-flash-lite',
  OPENAI_MODEL: 'gpt-4o-mini',
  ALLOWED_ORIGIN: 'https://daeyongchoi.github.io,http://localhost,http://127.0.0.1',
  GEMINI_API_BASE: 'https://generativelanguage.googleapis.com/v1beta/models',
  OPENAI_API_BASE: 'https://api.openai.com/v1/chat/completions'
};

const LIMITS = {
  MAX_BODY_CHARS: 48000,          // 요청 본문 전체 크기 상한
  MAX_MESSAGES: 12,               // 한 요청에 담을 수 있는 메시지 수
  MAX_ITEM_CHARS: 12000,          // 메시지 한 건의 최대 글자 수
  MAX_TOTAL_MESSAGE_CHARS: 24000, // 메시지 전체 글자 수 상한
  MAX_SYSTEM_CHARS: 6000,         // 시스템 프롬프트 상한
  MAX_QUESTION_CHARS: 1500,       // /api/council 안건 길이 상한
  DEFAULT_MAX_TOKENS: 900,        // 기본 출력 토큰
  MAX_TOKENS_CAP: 1500,           // 출력 토큰 하드 상한 (요금 폭탄 방지)
  DEFAULT_TEMPERATURE: 0.7,
  MAX_TEMPERATURE: 1.5,
  RATE_LIMIT_PER_MINUTE: 30,      // 같은 IP 에서 1분에 호출 가능한 모델 호출 수(기본값)
  RATE_WINDOW_MS: 60000,
  DAILY_REQUEST_LIMIT: 600,       // 워커 인스턴스당 하루 모델 호출 상한(근사치). 0 = 끄기
  UPSTREAM_TIMEOUT_MS: 50000      // Gemini/OpenAI 응답 대기 상한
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
  INVALID_PROVIDER: 'provider 는 gemini 또는 openai 여야 해요.',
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
  NO_PROVIDER: 'Gemini·ChatGPT 어느 키도 워커에 등록되지 않았어요. Cloudflare Secret 에 GEMINI_API_KEY 를 추가해 주세요.',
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
 *    - 의존성 없이 Supabase /auth/v1/user 를 fetch 1회로 확인합니다.
 *    - 키 값(이메일·provider ID)은 Worker 환경변수/Secret 으로만 받습니다.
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

/**
 * Supabase user 객체에서 계정을 식별할 수 있는 값들(이메일·provider 사용자 ID 등)을 모읍니다.
 * 카카오 ID 는 identities[].id, user_metadata.provider_id / sub, user.id 등 위치가
 * Supabase 버전에 따라 달라서 모두 안전하게 모아 비교합니다.
 */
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

/**
 * 허용 계정 검사
 *   - ALLOWED_EMAILS 나 ALLOWED_PROVIDER_IDS 중 하나라도 설정돼 있으면
 *     "둘 중 하나라도 일치"해야 통과합니다. 아니면 403.
 *   - 둘 다 비어 있으면 로그인된 모든 사용자를 허용합니다.
 */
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

/**
 * 요청 인증/인가 통합 검사.
 *  1) Supabase 가 설정돼 있으면: Bearer 토큰을 검증(+허용 계정) → 통과.
 *     Bearer 가 없고 ACCESS_PASSCODE 가 있으면 비밀번호 보조 수단 허용.
 *  2) Supabase 가 없으면: ACCESS_PASSCODE 가 있으면 비밀번호 검사, 없으면 통과(개발용).
 */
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

function providerConfigured(env, provider) {
  if (provider === 'gemini') return !!normalizeText(env && env.GEMINI_API_KEY);
  if (provider === 'openai') return !!normalizeText(env && env.OPENAI_API_KEY);
  return false;
}

function providerDisplayName(provider) {
  return provider === 'openai' ? 'ChatGPT' : 'Gemini';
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
        usage: r.usage
      };
    }
    if (r.kind === 'next_model') {
      last = { status: r.status, detail: r.detail };
      continue;
    }
    if (r.kind === 'retry_no_thinking') {
      // thinking 파라미터를 빼도 400 이면 이 모델은 건너뜀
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
        }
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
  const status = lastStatus === 429 ? 503 : (lastStatus === 401 || lastStatus === 403 ? 502 : (lastStatus === 404 ? 502 : 502));
  return { ok: false, provider: 'openai', status: status, error: c.code, message: c.message };
}

async function callProvider(env, provider, messages, system, opts) {
  if (provider === 'gemini') return callGemini(env, messages, system, opts);
  return callOpenAI(env, messages, system, opts);
}

/* ==========================================================================
 *  /api/chat
 * ======================================================================== */

async function handleChat(request, env, ctx) {
  const parsed = await readJsonBody(request);
  if (parsed.error) return errorResponse(parsed.error.status, parsed.error.code, parsed.error.message, ctx);

  const body = parsed.body;
  const auth = await authorizeRequest(request, body, env);
  if (!auth.ok) return errorResponse(auth.status, auth.code, auth.message, ctx);

  const v = validateChatPayload(body);
  if (v.error) return errorResponse(v.error.status, v.error.code, v.error.message, ctx);

  if (!providerConfigured(env, v.provider)) {
    const code = v.provider === 'gemini' ? 'GEMINI_NOT_CONFIGURED' : 'OPENAI_NOT_CONFIGURED';
    const message = v.provider === 'gemini' ? MESSAGES.GEMINI_NOT_CONFIGURED : MESSAGES.OPENAI_NOT_CONFIGURED;
    return errorResponse(503, code, message, ctx, v.provider);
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

  return jsonResponse(200, {
    ok: true,
    provider: result.provider,
    model: result.model,
    text: result.text,
    truncated: !!result.truncated,
    usage: result.usage,
    ms: ms
  }, ctx);
}

/* ==========================================================================
 *  /api/council — 한 번의 호출로 회의 전체를 진행하는 선택 엔드포인트
 *  (웹 화면은 단계별 /api/chat 을 순차 호출해 말풍선을 실시간으로 채웁니다)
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
  openai: {
    label: 'ChatGPT',
    system:
      '당신은 한국어 \'AI 회의실\'의 위원 "ChatGPT"(오픈AI)입니다.\n' +
      '역할: 논리 검토·실행안·종합 정리 — 주장의 약점과 빠진 조건을 짚고, 오늘 바로 할 수 있는 실행 순서로 바꾸는 것.\n' +
      '말투와 형식:\n' +
      '- 한국어 존댓말(해요체). 6070 어르신과 17살 학생도 한 번에 이해할 말로 쓰세요.\n' +
      '- 첫 줄에 핵심 결론을 한 문장으로 쓰고, 이어서 "- " 목록으로 4~6개.\n' +
      '- 전체 350~600자, 최대 8줄. 마크다운 표·코드블록·제목(#)은 쓰지 마세요.\n' +
      '- 비용·시간·사람·법·윤리 리스크가 보이면 분명히 지적하고, 확실하지 않은 사실은 "확인 필요"라고 표시하세요.'
  }
};

const SELF_REVIEW_SYSTEM =
  '당신은 한국어 \'AI 회의실\'의 2라운드 검토자입니다. 지금은 ChatGPT(OpenAI)와 연결되지 않아 Gemini 가 1라운드의 "자료·구조화·확장" 관점을 벗어나 "논리 검토·반박·실행안" 관점으로 자기 답변을 다시 검토합니다.\n' +
  '형식:\n' +
  '- 한국어 존댓말(해요체), 전체 350~600자, "- " 목록 중심.\n' +
  '- 1라운드에서 틀리거나 과한 주장, 빠진 조건을 지적하세요.\n' +
  '- 반대 관점에서 가장 큰 우려 1~2개와 더 나은 대안을 쓰세요.\n' +
  '- 오늘 바로 할 실행 순서 3개, 내 1라운드에서 고칠 점 한 줄을 꼭 넣으세요.'

const SYNTH_SYSTEM =
  '당신은 한국어 \'AI 회의실\'의 정리자(의장)입니다. 위원들의 1·2라운드 토론을 공정하게 종합해 최종 회의록을 씁니다.\n' +
  '- 한국어 존댓말(해요체). 6070 어르신과 17살 학생도 이해할 말로 쓰세요.\n' +
  '- 아래 소제목을 그대로 사용하세요: "## 최종 결론", "## 합의한 점", "## 맞선 쟁점", "## 추천 실행안", "## 확인이 필요한 것"\n' +
  '- 전체 600~1000자. 확인되지 않은 사실은 지어내지 말고 "확인 필요"로 남기세요.'

function r1Prompt(provider, question) {
  const role = COUNCIL_ROLES[provider];
  return '[안건]\n' + question + '\n\n[1라운드 요청]\n당신(' + role.label + ')의 관점에서 이 안건에 답해 주세요.\n' +
    '- 핵심 결론 1문장 → 근거·아이디어 4~6개 → 꼭 확인해야 할 점 1~2개.';
}

function r2Prompt(provider, question, otherProvider, otherR1) {
  const role = COUNCIL_ROLES[provider];
  const other = COUNCIL_ROLES[otherProvider];
  return '[안건]\n' + question + '\n\n[상대 위원 ' + other.label + '의 1라운드 답변]\n"""\n' + otherR1 + '\n"""\n\n' +
    '[2라운드 요청 — 교차 검증]\n당신(' + role.label + ')의 1라운드 답변을 지키거나 고치면서 위 상대 답변을 비판적으로 검토해 주세요.\n' +
    '- 동의하고 더 보탤 점 1~2개\n- 반박하거나 주의할 점 1~2개(이유 포함)\n- 상대 답변에서 채택할 만한 좋은 점 1개\n- 내 1라운드 주장 중 고칠 점(있다면)\n전체 350~600자.';
}

function selfReviewPrompt(question, ownR1) {
  return '[안건]\n' + question + '\n\n[당신의 1라운드 답변]\n"""\n' + ownR1 + '\n"""\n\n' +
    '[2라운드 요청 — 자기 교차 검토]\n당신은 지금 "ChatGPT 관점(논리 검토·실행안·비판)"으로 갈아입었습니다. 1라운드 답변을 냉정하게 다시 보세요.\n' +
    '- 틀리거나 과한 주장, 빠진 조건·리스크 1~2개\n- 반대 관점의 가장 큰 우려와 더 나은 대안\n- 오늘 바로 할 실행 순서 3개\n- 내 1라운드에서 고칠 점 한 줄\n전체 350~600자.';
}

function synthPrompt(question, entries, solo) {
  let s = '[안건]\n' + question + '\n';
  for (let i = 0; i < entries.length; i++) {
    s += '\n[' + entries[i].title + ']\n"""\n' + entries[i].text + '\n"""\n';
  }
  s += '\n[최종 정리 요청]\n' + (solo
    ? '한 모델(Gemini)이 1라운드와 자기 교차 검토를 거쳤습니다. 두 내용을 종합해 최종 회의록을 써 주세요.'
    : '두 AI의 1·2라운드 토론을 종합해 최종 회의록을 써 주세요.');
  return s;
}

function summarizeAnswer(res, ms) {
  if (!res.ok) {
    return { ok: false, provider: res.provider, error: res.error || 'AI_ERROR', message: res.message || MESSAGES.AI_ERROR, ms: ms };
  }
  return {
    ok: true,
    provider: res.provider,
    model: res.model,
    text: res.text,
    truncated: !!res.truncated,
    usage: res.usage,
    ms: ms
  };
}

async function timedCall(env, provider, messages, system, maxTokens) {
  const started = Date.now();
  try {
    const res = await callProvider(env, provider, messages, system, { temperature: LIMITS.DEFAULT_TEMPERATURE, maxTokens: maxTokens });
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
  const hasGemini = providerConfigured(env, 'gemini');
  const hasOpenAI = providerConfigured(env, 'openai');
  if (!hasGemini && !hasOpenAI) return errorResponse(503, 'NO_PROVIDER', MESSAGES.NO_PROVIDER, ctx);

  // 예상 모델 호출 수: 토론(둘 다) 5회, 토론(한쪽) 3회, 빠른 비교 2회/1회
  let cost = 1;
  if (mode === 'debate') cost = (hasGemini && hasOpenAI) ? 5 : 3;
  else cost = (hasGemini && hasOpenAI) ? 2 : 1;
  const quota = guardQuota(request, env, cost);
  if (quota) return errorResponse(quota.status, quota.code, quota.message, ctx, null, quota.retryAfterSec ? { retryAfterSec: quota.retryAfterSec } : null);

  const startedAt = Date.now();
  const errors = [];
  const configured = [];
  if (hasGemini) configured.push('gemini');
  if (hasOpenAI) configured.push('openai');

  // ---- 1라운드: 설정된 모델 모두 병렬 호출 ----
  const r1 = {};
  const r1Jobs = configured.map(function (p) {
    return timedCall(env, p, [{ role: 'user', content: r1Prompt(p, question) }], COUNCIL_ROLES[p].system, LIMITS.DEFAULT_MAX_TOKENS)
      .then(function (ans) { r1[p] = ans; });
  });
  await Promise.all(r1Jobs);
  configured.forEach(function (p) {
    if (r1[p] && !r1[p].ok) errors.push({ stage: 'round1', provider: p, error: r1[p].error, message: r1[p].message });
  });

  const r1Ok = configured.filter(function (p) { return r1[p] && r1[p].ok; });
  const round1 = { round: 1, title: '1라운드 · 각자 답변', answers: r1 };
  const rounds = [round1];
  let final = null;
  let modeDetail = r1Ok.length >= 2 ? 'duo' : (r1Ok.length === 1 ? 'solo' : 'none');

  if (mode === 'debate' && r1Ok.length > 0) {
    const r2 = {};
    if (r1Ok.length >= 2) {
      const jobs = r1Ok.map(function (p) {
        const other = r1Ok.filter(function (q) { return q !== p; })[0];
        const msgs = [
          { role: 'user', content: r1Prompt(p, question) },
          { role: 'assistant', content: r1[p].text },
          { role: 'user', content: r2Prompt(p, question, other, r1[other].text) }
        ];
        return timedCall(env, p, msgs, COUNCIL_ROLES[p].system, LIMITS.DEFAULT_MAX_TOKENS)
          .then(function (ans) { r2[p] = ans; });
      });
      await Promise.all(jobs);
    } else {
      const p = r1Ok[0];
      const isGeminiSolo = p === 'gemini';
      const msgs = [
        { role: 'user', content: r1Prompt(p, question) },
        { role: 'assistant', content: r1[p].text },
        { role: 'user', content: isGeminiSolo ? selfReviewPrompt(question, r1[p].text) : '[안건]\n' + question + '\n\n[2라운드 요청 — 자기 교차 검토]\n상대 위원이 없어 당신이 스스로를 비판적으로 검토합니다. 틀린 점·빠진 점·반대 관점·실행 순서·고칠 점을 350~600자로 쓰세요.' }
      ];
      const sys = isGeminiSolo ? SELF_REVIEW_SYSTEM : COUNCIL_ROLES[p].system;
      r2[p] = await timedCall(env, p, msgs, sys, LIMITS.DEFAULT_MAX_TOKENS);
    }
    configured.forEach(function (p) {
      if (r2[p] && !r2[p].ok) errors.push({ stage: 'round2', provider: p, error: r2[p].error, message: r2[p].message });
    });
    rounds.push({ round: 2, title: modeDetail === 'duo' ? '2라운드 · 교차 검증' : '2라운드 · 자기 교차 검토', answers: r2 });

    const r2Ok = Object.keys(r2).filter(function (p) { return r2[p] && r2[p].ok; });
    if (r2Ok.length > 0) {
      // 정리자: ChatGPT 우선, 실패·미설정이면 Gemini
      const synthOrder = [];
      if (r1Ok.indexOf('openai') !== -1) synthOrder.push('openai');
      if (r1Ok.indexOf('gemini') !== -1) synthOrder.push('gemini');
      const entries = [];
      r1Ok.forEach(function (p) { entries.push({ title: COUNCIL_ROLES[p].label + ' 1라운드', text: r1[p].text }); });
      r2Ok.forEach(function (p) {
        const solo = modeDetail !== 'duo';
        entries.push({ title: COUNCIL_ROLES[p].label + (solo ? ' 2라운드(자기 교차 검토)' : ' 2라운드(교차 검증)'), text: r2[p].text });
      });
      const prompt = synthPrompt(question, entries, modeDetail !== 'duo');
      for (let i = 0; i < synthOrder.length; i++) {
        const sp = synthOrder[i];
        const ans = await timedCall(env, sp, [{ role: 'user', content: prompt }], SYNTH_SYSTEM, 1200);
        if (ans.ok) {
          ans.synthesizer = sp;
          final = ans;
          break;
        }
        errors.push({ stage: 'final', provider: sp, error: ans.error, message: ans.message });
      }
    }
  }

  return jsonResponse(200, {
    ok: true,
    question: question,
    mode: mode,
    modeDetail: modeDetail,
    participants: configured,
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
  const models = {
    gemini: providerConfigured(env, 'gemini'),
    openai: providerConfigured(env, 'openai')
  };
  const gCandidates = geminiModelCandidates(env);
  return {
    ok: true,
    service: 'ai-council-api',
    version: '1.0.0',
    models: models,
    passcodeRequired: !!(env && normalizeText(env.ACCESS_PASSCODE)),
    modelNames: {
      gemini: gCandidates[0] || DEFAULTS.GEMINI_MODEL,
      openai: normalizeText(env && env.OPENAI_MODEL) || DEFAULTS.OPENAI_MODEL
    },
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
