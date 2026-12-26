# Cloudflare Worker — `ai-council-api` v2.0 (AI 회의실 중계 서버)

브라우저(GitHub Pages)에서 **API 키를 숨기고** Gemini · Workers AI 무료 모델 · OpenAI 를 호출해 주는 무료 Cloudflare Worker입니다.
의존성 없이 `worker.js` 한 파일(ES Module)로 동작하며, **`[ai] binding = "AI"`** 하나로 Workers AI(무료 10,000 Neurons/일)를 씁니다.

- 주소: <https://ai-council-api.cdaeyong.workers.dev>
- 웹 화면의 `config.js` → `API_BASE` 값과 같은 주소여야 합니다.

---

## 1. 엔드포인트

| 메서드 | 경로 | 설명 |
|---|---|---|
| `GET` | `/health` | 상태 확인. `models: { gemini, llama, deepseek, qwen, openai }`, `moderator: true`, `moderatorEngine`, `modelNames`, `modelFallbacks`, `tiers`, `workersAi`, `auth` 를 공개 (키 값 아님). 인증 불필요 |
| `GET` | `/api/me` | 로그인한 사용자 확인 + **허용 계정 화이트리스트 검사**. `Authorization: Bearer <token>` 필요 |
| `POST` | `/api/chat` | 모델 1회 호출. `{ provider: "gemini" \| "llama" \| "deepseek" \| "qwen" \| "openai" \| "moderator", messages, system?, temperature?, maxTokens?, passcode? }` |
| `POST` | `/api/council` | (선택) 한 번의 호출로 회의 전체 진행. `{ question, participants?, mode?: "debate" \| "fast", opening? }` |
| `OPTIONS` | `*` | CORS 사전 요청 |

### 응답 예시

`GET /health`

```json
{
  "ok": true,
  "service": "ai-council-api",
  "version": "2.0.0",
  "models": { "gemini": true, "llama": true, "deepseek": true, "qwen": true, "openai": false },
  "moderator": true,
  "moderatorReady": true,
  "moderatorEngine": "gemini",
  "modelNames": {
    "gemini": "gemini-2.5-flash",
    "llama": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "deepseek": "@cf/openai/gpt-oss-120b",
    "qwen": "@cf/zai-org/glm-4.7-flash",
    "openai": "gpt-4o-mini",
    "moderator": "gemini-2.5-flash"
  },
  "tiers": { "gemini": "free", "qwen": "saving", "llama": "balanced", "deepseek": "deep", "openai": "paid" },
  "workersAi": { "bound": true, "freeNeuronsPerDay": 10000 },
  "auth": { "supabase": true, "passcode": false, "allowlist": true }
}
```

`POST /api/chat` → `200`

```json
{
  "ok": true,
  "provider": "qwen",
  "model": "@cf/zai-org/glm-4.7-flash",
  "text": "…한국어 답변…",
  "reasoning": "…(있을 때만) 사고 과정…",
  "truncated": false,
  "usage": { "promptTokens": 412, "outputTokens": 290, "totalTokens": 702 },
  "neurons": 11.2,
  "tier": "saving",
  "ms": 1640
}
```

- `provider: "moderator"` 로 호출하면 응답에 `"provider": "moderator"`, `"engine": "gemini" | "llama" | "qwen" | "deepseek" | "openai"` 가 함께 옵니다.
- 오류는 `{ "ok": false, "error": "코드", "message": "한국어 안내" }` 형태입니다.
  - `401 AUTH_REQUIRED` / `401 TOKEN_INVALID` / `403 ACCOUNT_NOT_ALLOWED`
  - `503 GEMINI_NOT_CONFIGURED` / `503 WORKERS_AI_NOT_CONFIGURED` / `503 OPENAI_NOT_CONFIGURED` / `503 MODERATOR_NOT_CONFIGURED`
  - `503 WORKERS_AI_NEURON_LIMIT` (하루 10,000 뉴런 소진) / `503 WORKERS_AI_BUSY` / `503 WORKERS_AI_MODEL_UNAVAILABLE`
  - `429 RATE_LIMITED` / `DAILY_LIMITED`, `504 AI_TIMEOUT`, `502 AI_*`

### Workers AI 모델 (v2 기본값, 무료 한도)

| 자리 | 기본 모델 | 비고 |
|---|---|---|
| `llama` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | 요청 모델 그대로 사용 (26,668/204,805 뉴런 per 1M 토큰) |
| `deepseek` | `@cf/openai/gpt-oss-120b` (`reasoning_effort: low`) | **DeepSeek R1 32B(`deepseek-r1-distill-qwen-32b`)는 2026-11-20 종료(410)** · DeepSeek V4.1 Flash는 Workers Paid 전용(403) → 무료 심층 추론 모델로 대체 |
| `qwen` | `@cf/zai-org/glm-4.7-flash` (`enable_thinking: false`) | **Qwen 3 30B(`qwen3-30b-a3b-fp8`)는 2026-11-20 종료(410)** → 같은 가격대(5,500/36,400 뉴런 per 1M 토큰) 초절약 다국어 모델로 대체 |

- 자동 대체 체인(기본값):
  - `LLAMA_FALLBACK_MODELS = "@cf/meta/llama-4-scout-17b-16e-instruct,@cf/qwen/qwen3.8-27b"`
  - `DEEPSEEK_FALLBACK_MODELS = "@cf/openai/gpt-oss-20b,@cf/qwen/qwen3.8-27b"`
  - `QWEN_FALLBACK_MODELS = "@cf/google/gemma-4-26b-a4b-it,@cf/qwen/qwen3.8-27b"`
- 모델이 없어졌거나(410) 무료 플랜에서 막히면(403) 다음 후보로 자동 시도하고, 성공한 모델을 워커 메모리에 기억합니다.
- `[think]...[/think]` 태그는 본문과 분리해 `reasoning` 으로 돌려줍니다(프런트에서 접기 토글).
- `usage.neurons` 가 있으면 그대로, 없으면 공개 단가표로 추정해 `neurons` 로 돌려줍니다.

---

## 2. 환경변수 / Secret

| 이름 | 필수 | 어디에 | 설명 |
|---|---|---|---|
| `GEMINI_API_KEY` | ✅ | **Secret** | Google AI Studio(Gemini API) 무료 등급 키. 참여 + 사회자 기본 엔진 |
| `OPENAI_API_KEY` | 나중에 | **Secret** | ChatGPT(OpenAI) 키. 비어 있어도 정상 동작. 추가하면 ChatGPT 칩이 자동 합류 |
| `SUPABASE_URL` | ✅ (로그인 검증) | Secret 또는 Variable | 예: `https://your-project.supabase.co` |
| `SUPABASE_ANON_KEY` | ✅ (로그인 검증) | Secret 또는 Variable | Supabase **publishable/anon 공개 키** |
| `ALLOWED_EMAILS` | 권장 | **Secret** | 허용할 Google 이메일, 쉼표 구분·소문자 비교 |
| `ALLOWED_PROVIDER_IDS` (별칭 `ALLOWED_USER_IDS`) | 권장 | **Secret** | 허용할 카카오 provider 사용자 ID 등, 쉼표 구분 |
| `ACCESS_PASSCODE` | 선택 | **Secret** | 소셜 로그인 없이 쓰는 보조 비밀번호(`X-Council-Passcode`) |
| `GEMINI_MODEL` | 선택 | Variable | 기본 `gemini-2.5-flash` |
| `GEMINI_FALLBACK_MODELS` | 선택 | Variable | 기본 `gemini-flash-latest,gemini-3.5-flash-lite` |
| `LLAMA_MODEL` / `LLAMA_FALLBACK_MODELS` | 선택 | Variable | 위 표 기본값 |
| `DEEPSEEK_MODEL` / `DEEPSEEK_FALLBACK_MODELS` | 선택 | Variable | 위 표 기본값 |
| `QWEN_MODEL` / `QWEN_FALLBACK_MODELS` | 선택 | Variable | 위 표 기본값 |
| `OPENAI_MODEL` | 선택 | Variable | 기본 `gpt-4o-mini` |
| `MODERATOR_ENGINE` | 선택 | Variable | 사회자 우선 엔진. 기본 `gemini` (없으면 gemini → llama → qwen → deepseek → openai 자동) |
| `ALLOWED_ORIGIN` | 선택 | Variable | CORS 허용 출처, 쉼표 구분. 기본 `https://daeyongchoi.github.io` |
| `RATE_LIMIT_PER_MINUTE` | 선택 | Variable | 같은 IP 기준 1분 모델 호출 상한. 기본 `30`, `0`=끄기 |
| `DAILY_REQUEST_LIMIT` | 선택 | Variable | 워커 인스턴스당 하루 모델 호출 상한(근사치). 기본 `600`, `0`=끄기 |

> **실제 이메일·카카오 ID·비밀번호는 GitHub 공개 저장소 파일에 쓰지 말고 Cloudflare 화면/CLI 에서만 입력하세요.**

### 인증 규칙 (요약)

1. `SUPABASE_URL` 과 `SUPABASE_ANON_KEY` 가 있으면 → `Authorization: Bearer <Supabase access_token>` 을 Supabase `GET /auth/v1/user` 로 확인(60초 캐시) → 화이트리스트 검사 → 통과.
2. Bearer 가 없어도 `ACCESS_PASSCODE` 가 설정돼 있고 `X-Council-Passcode`(또는 본문 `passcode`)가 맞으면 통과(보조 수단).
3. Supabase 설정이 없으면 → `ACCESS_PASSCODE` 만 검사(둘 다 없으면 열림 — 개발용, 배포 시 피하세요).

---

## 3. 배포 방법

### 방법 A · Wrangler CLI (권장)

```bash
cd worker
npm install -g wrangler
wrangler login
wrangler deploy          # wrangler.toml: name = "ai-council-api", [ai] binding = "AI"

wrangler secret put GEMINI_API_KEY
wrangler secret put SUPABASE_URL
wrangler secret put SUPABASE_ANON_KEY
wrangler secret put ALLOWED_EMAILS
wrangler secret put ALLOWED_PROVIDER_IDS
# 나중에: wrangler secret put OPENAI_API_KEY
```

### 방법 B · Cloudflare API 로 업로드 (v2 배포에 실제 사용한 방법)

`accounts/{account_id}/workers/scripts/ai-council-api` 에 multipart PUT:

- `metadata` (application/json):
  ```json
  {
    "main_module": "worker.js",
    "compatibility_date": "2026-12-01",
    "workers_dev": true,
    "keep_bindings": ["secret_text"],
    "bindings": [{ "type": "ai", "name": "AI" }]
  }
  ```
- `worker.js` (application/javascript+module): 이 폴더의 `worker.js`

`keep_bindings: ["secret_text"]` 로 기존 Secret 5개가 그대로 유지되고 `AI` 바인딩이 추가됩니다.
업로드 후 `GET https://ai-council-api.cdaeyong.workers.dev/health` 에서 `"llama": true, "deepseek": true, "qwen": true` 를 확인하세요.

> Dashboard 에서 할 때는 Worker → Settings → **Bindings** → Add → **Workers AI** → 변수 이름 `AI` 로 추가하고, `worker.js` 를 Edit code 에 붙여넣고 Deploy 합니다.

---

## 4. 안전장치

- `maxTokens`: 기본 **900**, 하드 상한 **1500**
- 요청 본문 96,000자, 메시지 전체 36,000자, 메시지 한 건 16,000자, 시스템 지침 8,000자 상한 (Q&A 회의 맥락 대비)
- 같은 IP 기준 1분 30회(기본) 속도 제한, 워커 인스턴스당 하루 600회(기본) 호출 상한(근사치)
- 허용 출처(Origin) 밖의 브라우저 요청 거부(CORS), Supabase 로그인 + 허용 계정 검사
- 오류 응답에 내부 키·업스트림 본문을 싣지 않음
- Workers AI 무료 10,000 뉴런/일 (UTC 00:00 초기화) — 초과 시 `WORKERS_AI_NEURON_LIMIT` 안내
