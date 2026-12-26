# Cloudflare Worker — `ai-council-api` (AI 회의실 중계 서버)

브라우저(GitHub Pages)에서 **API 키를 숨기고** Gemini·ChatGPT를 호출해 주는 무료 Cloudflare Worker입니다.
의존성 없이 `worker.js` 한 파일(ES Module)로 동작합니다.

- 예상 주소: `https://ai-council-api.<workers.dev 서브도메인>.workers.dev`
  (이 계정은 `cdaeyong.workers.dev` 서브도메인을 쓰고 있어 `https://ai-council-api.cdaeyong.workers.dev` 가 됩니다)
- 웹 화면의 `config.js` → `API_BASE` 값과 같은 주소여야 합니다.

---

## 1. 엔드포인트

| 메서드 | 경로 | 설명 |
|---|---|---|
| `GET` | `/health` | 상태 확인. `models: { gemini, openai }`, `passcodeRequired`, `auth: { supabase, passcode, allowlist }` 만 공개 (키 값 아님). 인증 불필요 |
| `GET` | `/api/me` | 로그인한 사용자 확인 + **허용 계정 화이트리스트 검사**. `Authorization: Bearer <token>` 필요 |
| `POST` | `/api/chat` | 모델 1회 호출. `{ provider: "gemini" \| "openai", messages: [{role, content}], system?, temperature?, maxTokens?, passcode? }` |
| `POST` | `/api/council` | (선택) 한 번의 호출로 회의 전체 진행. `{ question, mode?: "debate" \| "fast", passcode? }` |
| `OPTIONS` | `*` | CORS 사전 요청 |

### 응답 예시

`GET /health`

```json
{
  "ok": true,
  "service": "ai-council-api",
  "version": "1.0.0",
  "models": { "gemini": true, "openai": false },
  "passcodeRequired": false,
  "modelNames": { "gemini": "gemini-2.5-flash", "openai": "gpt-4o-mini" },
  "auth": { "supabase": true, "passcode": false, "allowlist": true },
  "limits": { "defaultMaxTokens": 900, "maxMaxTokens": 1500, "maxQuestionChars": 1500 },
  "time": "2026-12-27T00:00:00.000Z"
}
```

`POST /api/chat` → `200`

```json
{
  "ok": true,
  "provider": "gemini",
  "model": "gemini-2.5-flash",
  "text": "…답변…",
  "truncated": false,
  "usage": { "promptTokens": 123, "outputTokens": 456, "totalTokens": 579 },
  "ms": 4210
}
```

오류는 `{ "ok": false, "error": "코드", "message": "한국어 안내" }` 형태입니다.

- `401 AUTH_REQUIRED` / `401 TOKEN_INVALID` — 로그인이 필요하거나 토큰이 만료됨
- `403 ACCOUNT_NOT_ALLOWED` — 허용된 계정이 아님
- `401 PASSCODE_REQUIRED` / `403 PASSCODE_INVALID` — (비밀번호 방식) 비밀번호가 필요/불일치
- `503 PROVIDER_NOT_CONFIGURED` — 해당 모델 키가 아직 없음 (`OPENAI_API_KEY` 없으면 ChatGPT 자리만 비어 있고 앱은 Gemini 단독으로 동작)
- `402/503 AI_QUOTA`, `503 AI_BUSY`, `504 AI_TIMEOUT`, `502 AI_*`, `429 RATE_LIMITED` / `DAILY_LIMITED`

### curl 로 확인하기

```bash
# 1) 상태
curl https://ai-council-api.cdaeyong.workers.dev/health

# 2) 로그인 없이 비밀번호(ACCESS_PASSCODE) 보조 수단으로 호출
curl -X POST https://ai-council-api.cdaeyong.workers.dev/api/chat \
  -H "Content-Type: application/json" \
  -H "X-Council-Passcode: <ACCESS_PASSCODE>" \
  -d '{"provider":"gemini","messages":[{"role":"user","content":"안녕하세요, 한 문장으로 인사해 주세요."}],"maxTokens":200}'

# 3) 소셜 로그인 토큰으로 호출 (브라우저 localStorage 의 세션 access_token)
curl -X POST https://ai-council-api.cdaeyong.workers.dev/api/chat \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <SUPABASE_ACCESS_TOKEN>" \
  -d '{"provider":"gemini","messages":[{"role":"user","content":"안녕하세요"}]}'
```

---

## 2. 환경변수 / Secret

| 이름 | 필수 | 어디에 | 설명 |
|---|---|---|---|
| `GEMINI_API_KEY` | ✅ | **Secret** | Google AI Studio(Gemini API) 키. `gemini-2.5-flash` 호출 |
| `OPENAI_API_KEY` | 나중에 | **Secret** | ChatGPT(OpenAI) 키. **비어 있어도 앱은 정상 동작**(Gemini 단독 모드). 추가하는 순간 ChatGPT 자동 합류 |
| `SUPABASE_URL` | ✅ (로그인 검증) | Secret 또는 Variable | 예: `https://your-project.supabase.co` |
| `SUPABASE_ANON_KEY` | ✅ (로그인 검증) | Secret 또는 Variable | Supabase **publishable/anon 공개 키**. `/auth/v1/user` 검증에만 사용 |
| `ALLOWED_EMAILS` | 권장 | **Secret** | 허용할 Google 이메일, 쉼표 구분·소문자 비교. 예: `you@example.com` |
| `ALLOWED_PROVIDER_IDS` (별칭 `ALLOWED_USER_IDS`) | 권장 | **Secret** | 허용할 카카오 provider 사용자 ID 등, 쉼표 구분. 예: `1234567890` |
| `ACCESS_PASSCODE` | 선택 | **Secret** | 소셜 로그인 없이 쓰는 **보조 비밀번호**(`X-Council-Passcode` 헤더 또는 본문 `passcode`). 비우면 비밀번호 방식 꺼짐 |
| `GEMINI_MODEL` | 선택 | Variable | 기본 `gemini-2.5-flash` |
| `GEMINI_FALLBACK_MODELS` | 선택 | Variable | 기본 `gemini-flash-latest,gemini-3.5-flash-lite` (404/429 시 자동 재시도) |
| `OPENAI_MODEL` | 선택 | Variable | 기본 `gpt-4o-mini` |
| `ALLOWED_ORIGIN` | 선택 | Variable | CORS 허용 출처, 쉼표 구분. 기본 `https://daeyongchoi.github.io` (localhost·127.0.0.1 은 항상 허용) |
| `RATE_LIMIT_PER_MINUTE` | 선택 | Variable | 같은 IP 기준 1분 모델 호출 상한. 기본 `30`, `0`=끄기 |
| `DAILY_REQUEST_LIMIT` | 선택 | Variable | 워커 인스턴스당 하루 모델 호출 상한(근사치). 기본 `600`, `0`=끄기 |

> **실제 이메일·카카오 ID·비밀번호는 GitHub 공개 저장소 파일에 쓰지 말고 Cloudflare 화면/CLI 에서만 입력하세요.**
> 위 예시(`you@example.com`, `1234567890`)는 자리 표시용입니다.

### 허용 계정(화이트리스트) 규칙

- `ALLOWED_EMAILS` 와 `ALLOWED_PROVIDER_IDS` **둘 중 하나라도 설정**돼 있으면,
  아래 값들 중 **하나라도 일치**해야 통과합니다. 아니면 `403 ACCOUNT_NOT_ALLOWED`.
- 둘 다 비어 있으면 **로그인된 모든 사용자**를 허용합니다(권장하지 않음).
- 비교에 쓰는 값들 (Supabase `/auth/v1/user` 응답에서 안전하게 모두 수집):
  - 이메일: `email`, `user_metadata.email`, `identities[].identity_data.email`
  - ID: `user.id`, `user_metadata.provider_id`, `user_metadata.sub`, `user_metadata.id`, `user_metadata.user_id`, `user_metadata.kakao_id`,
    `identities[].id`, `identities[].user_id`, `identities[].identity_data.sub|id|provider_id|user_id`
- 예) Google 은 이메일로, Kakao 는 provider 사용자 ID(카카오 회원번호)로 통과시키려면:
  `ALLOWED_EMAILS = "you@example.com"`, `ALLOWED_PROVIDER_IDS = "1234567890"`

### 인증 규칙 (요약)

1. `SUPABASE_URL` 과 `SUPABASE_ANON_KEY` 가 있으면 → `Authorization: Bearer <Supabase access_token>` 을
   Supabase `GET /auth/v1/user` 로 확인(결과 60초 캐시) → 화이트리스트 검사 → 통과.
2. Bearer 가 없어도 `ACCESS_PASSCODE` 가 설정돼 있고 `X-Council-Passcode`(또는 본문 `passcode`)가 맞으면 통과(보조 수단).
3. Supabase 설정이 없으면 → 기존처럼 `ACCESS_PASSCODE` 만 검사(둘 다 없으면 열림 — 개발용, 배포 시 피하세요).

---

## 3. 배포 방법

### 방법 A · Cloudflare 대시보드 (CLI 설치 없이)

1. <https://dash.cloudflare.com> → 왼쪽 **Workers & Pages** → **Create** → **Create Worker**
2. 이름을 **`ai-council-api`** 로 입력 → **Deploy**
3. **Edit code** → 기본 코드를 지우고 이 폴더의 `worker/worker.js` 내용을 그대로 붙여넣기 → **Deploy**
4. 다시 해당 Worker → **Settings** → **Variables and Secrets** → **Add** 에서 아래를 하나씩 추가 → **Deploy**
   - `GEMINI_API_KEY` (Secret)
   - `SUPABASE_URL` / `SUPABASE_ANON_KEY` (Secret 또는 Text)
   - `ALLOWED_EMAILS` (Secret) — 예: `you@example.com`
   - `ALLOWED_PROVIDER_IDS` (Secret) — 예: `1234567890`
   - (선택) `ACCESS_PASSCODE` (Secret) — 비밀번호 보조 수단을 쓸 경우
   - (선택, Text) `GEMINI_MODEL`=`gemini-2.5-flash`, `OPENAI_MODEL`=`gpt-4o-mini`, `ALLOWED_ORIGIN`=`https://daeyongchoi.github.io`
5. 주소 `https://ai-council-api.cdaeyong.workers.dev/health` 를 열어
   `"models":{"gemini":true,"openai":false}` 와 `"auth":{"supabase":true,…,"allowlist":true}` 를 확인

> 나중에 OpenAI 크레딧을 충전하면 **`OPENAI_API_KEY` Secret 하나만 추가**하고 Deploy 하면 됩니다. 코드·프론트 수정은 0줄입니다.

### 방법 B · Wrangler CLI

```bash
cd worker
npm install -g wrangler        # 또는 npx wrangler
wrangler login
wrangler deploy                # wrangler.toml → 이름 ai-council-api

wrangler secret put GEMINI_API_KEY
wrangler secret put SUPABASE_URL
wrangler secret put SUPABASE_ANON_KEY
wrangler secret put ALLOWED_EMAILS
wrangler secret put ALLOWED_PROVIDER_IDS
# 나중에: wrangler secret put OPENAI_API_KEY
# 선택:   wrangler secret put ACCESS_PASSCODE
```

로컬 테스트: `wrangler dev` → `http://localhost:8787/health`.
로컬 `.dev.vars` 파일에 위 Secret 들을 넣어 테스트할 수 있습니다(`.gitignore` 에 포함됨, 커밋 금지).

---

## 4. 요금 폭탄 방지 안전장치

- `maxTokens`: 기본 **900**, 하드 상한 **1500** (더 크게 요청해도 1500으로 잘림)
- 요청 본문 48,000자, 메시지 전체 24,000자, 메시지 한 건 12,000자, 시스템 지침 6,000자 상한
- 같은 IP 기준 1분 30회(기본) 속도 제한, 워커 인스턴스당 하루 600회(기본) 호출 상한(근사치)
  - `/api/council` 은 토론 5회(두 모델)·3회(한 모델), 빠른 비교 2회·1회로 계산
- 허용 출처(Origin) 밖의 브라우저 요청 거부(CORS), Supabase 로그인 + 허용 계정 검사
- 오류 응답에 내부 키·업스트림 본문을 싣지 않음
