# AI 회의실 — Gemini × ChatGPT MVP

두 AI가 **각자 답하고 → 서로 검토하고 → 하나의 회의록으로 정리**하는 한국어 웹앱입니다.

- **웹 화면 (GitHub Pages)**: <https://daeyongchoi.github.io/ai-council-mvp/>
- **중계 서버 (Cloudflare Worker)**: `https://ai-council-api.<workers.dev 서브도메인>.workers.dev`
  (이 계정은 `cdaeyong.workers.dev` 서브도메인 → `https://ai-council-api.cdaeyong.workers.dev`)
- **소스 저장소**: <https://github.com/DaeyongChoi/ai-council-mvp>

```
┌────────────────────────────┐        ┌──────────────────────────────────┐        ┌──────────────────┐
│  브라우저 (GitHub Pages)    │  HTTPS │  Cloudflare Worker                │  HTTPS │  Google Gemini   │
│  index.html · app.js       │ ─────▶ │  ai-council-api                   │ ─────▶ │  gemini-2.5-flash│
│  styles.css · config.js    │ Bearer │  · Supabase 토큰 검증(+허용 계정)  │        └──────────────────┘
│                            │        │  · 비밀번호 보조 수단(선택)        │        ┌──────────────────┐
│  Supabase Auth             │        │  · 길이/토큰/속도 제한             │ ─────▶ │  OpenAI          │
│  (Google · Kakao 로그인)   │        │  · API 키는 Secret 에만 보관       │        │  gpt-4o-mini     │
└────────────────────────────┘        └──────────────────────────────────┘        └──────────────────┘
```

> **API 키는 이 저장소 어디에도 없습니다.** `GEMINI_API_KEY` · `OPENAI_API_KEY` 는 Cloudflare Worker 의 Secret 에만 저장하고,
> Worker 가 대신 호출합니다. 브라우저는 Supabase 로그인 토큰만 Worker 에 보냅니다.

---

## 1. 기능

### 🔐 로그인 (기본: Google · Kakao 소셜 로그인)
- **Google 계정으로 계속하기 / 카카오 계정으로 계속하기** 버튼 (Supabase Auth, PKCE)
- 로그인 후 상단에 **이름·이메일·제공자 배지·로그아웃** 표시
- Worker 가 Supabase `/auth/v1/user` 로 토큰을 검증하고 **허용 계정 화이트리스트**를 확인
  - 허용되지 않은 계정은 `403` → 화면에 “이 MVP는 허용된 관리자 계정만 이용할 수 있습니다.” + **다른 계정으로 로그인** 버튼
- 보조 수단: Worker 에 `ACCESS_PASSCODE` 를 두면 로그인 화면의 **“접속 비밀번호로 들어가기”** 로도 입장 가능(기본은 소셜 로그인)

### 🏛 두 모델, 두 가지 진행 방식
| 진행 방식 | 두 모델 모두 연결 | 한 모델만 연결(예: ChatGPT 키 대기 중) |
|---|---|---|
| **2라운드 · 교차 검증** (기본) | 1라운드 Gemini·ChatGPT 병렬 답변 → 2라운드 서로의 답을 읽고 반박·보완 → 최종 종합 결론(정리자 ChatGPT, 실패 시 Gemini) — 호출 약 5회 | Gemini 1라운드 → **Gemini 자기 교차 검토**(ChatGPT 관점으로 비판) → Gemini 최종 정리 — 호출 약 3회 |
| **1라운드만 · 빠른 비교** | 각자 답변만 나란히 — 호출 2회 | 답변 1개만 — 호출 1회 |

- 모델 역할
  - **Gemini (Google)** — 자료·구조화·아이디어 확장 (`gemini-2.5-flash`, env `GEMINI_MODEL`)
  - **ChatGPT (OpenAI)** — 논리 검토·실행안·종합 정리 (`gpt-4o-mini`, env `OPENAI_MODEL`)
- **ChatGPT 키가 없어도 앱은 막히지 않습니다.** `/health` 의 `models: { gemini: true, openai: false }` 를 읽어
  상단 배지에 **`Gemini 연결됨` / `ChatGPT 키 대기 중`** 을 표시하고, ChatGPT 자리에는 “키 대기 중” 카드를 보여 줍니다.
  나중에 Worker Secret 에 `OPENAI_API_KEY` 만 추가하면 **코드 수정 0줄**로 교차 토론 모드가 자동 활성화됩니다.
- 추천 안건 칩 3개(누르면 안건이 채워짐)
  1. 6070 어르신 AI 윤리 수업 3차시 커리큘럼
  2. 이랑협동조합 초기 수익 모델 검증
  3. 김대중 정신, 17살 눈높이 숏폼 아이디어

### 📊 상태 표시 · 내보내기
- 단계별 스피너, 카드별 **경과 시간(0.1초 단위)**, **모델명**, **사용 토큰**, 길이 제한으로 잘린 경우 안내
- 오류는 친절한 한국어 메시지(크레딧 부족·한도·시간 초과·키 미설정·네트워크 등)
- **전체 복사**, **.md 저장**, **.txt 저장**, **같은 안건으로 다시 시도**, **새 회의**
- 라이트/다크 모드(🌙/☀️ 버튼 + 시스템 설정 자동), 모바일 세로 우선 · 데스크톱 2열 반응형

### 🔑 접속 비밀번호 (보조 수단)
- Worker 가 `PASSCODE_REQUIRED` / `PASSCODE_INVALID` 를 돌려주면 비밀번호 입력 모달이 자연스럽게 열리고,
  저장(세션 또는 localStorage 선택) 후 회의를 자동으로 다시 시작합니다.
- `config.js` 의 `PASSCODE_FALLBACK: false` 로 끌 수 있습니다.

---

## 2. 저장소 구조

```
ai-council-mvp/
├─ index.html          화면 (로그인 화면 · 앱 화면 · 비밀번호 모달)
├─ styles.css          라이트/다크 디자인
├─ config.js           ★ API_BASE · Supabase 공개 키 · REQUIRE_AUTH (공개 값만)
├─ app.js              로그인·상태 확인·회의 진행·내보내기
├─ README.md           이 문서
└─ worker/
   ├─ worker.js        Cloudflare Worker (인증 + Gemini/OpenAI 중계 + /api/council)
   ├─ wrangler.toml    Worker 이름(ai-council-api) · 모델 · CORS 설정
   └─ README.md        Worker 배포·Secret 등록 자세한 안내
```

---

## 3. 배포 현황과 설정

### ✅ 라이브 (2026-12-27 확인)
- **GitHub Public 저장소 + GitHub Pages**: <https://daeyongchoi.github.io/ai-council-mvp/> (`main` 루트, HTTPS 강제)
- **Cloudflare Worker `ai-council-api`**: <https://ai-council-api.cdaeyong.workers.dev>
  - Secret 등록됨: `GEMINI_API_KEY`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `ALLOWED_EMAILS`, `ALLOWED_PROVIDER_IDS`
  - `/health` 확인 결과: `"models": { "gemini": true, "openai": false }`, `"auth": { "supabase": true, "passcode": false, "allowlist": true }`
- **Supabase Redirect URL**: `https://daeyongchoi.github.io/ai-council-mvp/` 추가됨
- **허용 계정**: 이 MVP의 주인 계정(Google 이메일 1개 + 카카오 provider 사용자 ID 1개)만 통과하도록 Worker 환경변수로 설정됨
  — 값은 공개 저장소에 적지 않습니다.
- **라이브 검증 완료**: Google 로그인 → 우리 페이지 복귀 → `/api/me` 허용 계정 통과 → **Gemini 실호출**
  (1라운드 → 자기 교차 검토 → 최종 종합 3회, 실제 한국어 답변·모델명·토큰·시간 표시, `.md` 저장) → 로그아웃

### ⬜ 나중에 — OpenAI(ChatGPT) 연결
OpenAI Platform 에서 크레딧 충전 → API 키 발급 → Worker Secret 에 **`OPENAI_API_KEY` 하나만** 추가 → Deploy.
끝. 화면 상단 배지가 “ChatGPT 키 대기 중” → “ChatGPT 연결됨” 으로 바뀌고, 그때부터 2개 모델 교차 토론이 자동으로 켜집니다(코드 수정 0줄).
그 전까지는 **Gemini 단독 모드**(Gemini가 1라운드 답을 스스로 비판·보완하는 자기 교차 검토)로 정상 동작합니다.

### ⬜ 선택 — 접속 비밀번호 보조 수단
Worker Secret 에 `ACCESS_PASSCODE` 를 추가하면 로그인 화면의 **“접속 비밀번호로 들어가기”** 로도 입장할 수 있습니다(기본은 소셜 로그인).
비우면 비밀번호 방식은 꺼집니다.

### 처음부터 다시 배포해야 할 때 (참고)
1. **Worker**: Cloudflare 대시보드 → Workers & Pages → Create Worker → 이름 `ai-council-api` → `worker/worker.js` 붙여넣기 → Deploy (또는 `cd worker && wrangler deploy`)
2. **Secret**: `GEMINI_API_KEY`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `ALLOWED_EMAILS`, `ALLOWED_PROVIDER_IDS` (+나중에 `OPENAI_API_KEY`, 선택 `ACCESS_PASSCODE`)

   | 이름 | 종류 | 값 예시 |
   |---|---|---|
   | `GEMINI_API_KEY` | Secret | Google AI Studio 키 |
   | `SUPABASE_URL` | Secret/Text | `https://your-project.supabase.co` |
   | `SUPABASE_ANON_KEY` | Secret/Text | Supabase publishable/anon 공개 키 |
   | `ALLOWED_EMAILS` | Secret | `you@example.com` (허용할 Google 이메일, 소문자) |
   | `ALLOWED_PROVIDER_IDS` | Secret | `1234567890` (허용할 카카오 provider 사용자 ID) |
   | `ACCESS_PASSCODE` | Secret (선택) | 비밀번호 보조 수단을 쓸 경우 |
   | `OPENAI_API_KEY` | Secret (나중에) | OpenAI 크레딧 충전 후 추가 |

   > 실제 이메일·카카오 ID·비밀번호는 이 저장소 파일에 적지 않습니다. Cloudflare 화면에서만 입력하세요.
3. **Supabase Redirect URLs** (`irangcoop-auth` 프로젝트 → Authentication → URL Configuration):
   - `https://daeyongchoi.github.io/ai-council-mvp/`  ← 필수 (웹 화면의 `redirectTo` 는 `origin + pathname` = 이 주소)
   - (로컬 테스트용) `http://localhost:8000/`
   - Google·Kakao 개발자 콘솔의 redirect URI 는 이미 Supabase 콜백(`https://<project>.supabase.co/auth/v1/callback`)이라 추가 변경이 필요 없습니다.

### config.js 한 줄
다른 이름/다른 계정의 Worker 로 옮길 때는 `config.js` 의 이 한 줄만 바꾸면 됩니다.

```js
API_BASE: 'https://ai-council-api.cdaeyong.workers.dev',
```

---

## 4. 비용 절감 팁

| 모델 | 단가(공개 기준) | 이 앱에서의 역할 |
|---|---|---|
| `gemini-2.5-flash` | Google AI Studio **무료 등급** 범위에서 사용 (무료 한도는 프로젝트마다 다르며 AI Studio 의 Rate limits 에서 확인) | 1라운드, 2라운드 |
| `gpt-4o-mini` | 유료 종량제 — 100만 토큰당 입력 **$0.15**, 출력 **$0.60** 수준(OpenAI 가격 페이지·2026-12 기준, 바뀔 수 있음) | 1라운드, 2라운드, 최종 정리 |

- 2라운드 회의 1회 = 모델 호출 약 5회. `gpt-4o-mini` 호출 3회에 쓰이는 토큰이 대략 입력 5~8천 + 출력 2천 정도라
  **한 회의에 수센트(1원 미만~수 원) 수준**입니다. **$5 충전이면 1,000회 넘게** 돌릴 수 있습니다.
- 무료 Gemini 한도는 하루 요청 수(RPD)·분당 요청 수(RPM)가 있어, 한도에 걸리면 Worker 가
  “Gemini 무료 한도에 걸렸어요. 1분쯤 뒤에 다시 시도해 주세요.” 또는 자동으로 대체 모델(`gemini-flash-latest`, `gemini-3.5-flash-lite`)을 시도합니다.
- 요금 폭탄 방지: `maxTokens` 기본 900·상한 1500, 입력 길이 상한, IP 분당 30회, 하루 600회(근사) 상한,
  허용 계정 제한 — 모두 Worker 에서 강제합니다 (`worker/README.md` 4절).
- OpenAI Platform 의 **월 사용 한도(Project limit)** 를 낮게(예: $5) 걸어 두면 더 안전합니다.
- 비용을 더 줄이려면 `worker/wrangler.toml` 의 `OPENAI_MODEL` 을 다른 소형 모델로 바꿀 수 있습니다(키가 지원하는 모델인지 확인).

---

## 5. 보안 설명

- **키 격리**: `GEMINI_API_KEY`, `OPENAI_API_KEY` 는 Cloudflare Worker Secret 에만 있고 클라이언트 HTML/JS·저장소에는 없습니다.
- **공개 저장소 주의**: GitHub Pages 는 공개 URL 이므로, Worker 는 ① 허용 출처(Origin) CORS ② Supabase 로그인 토큰 검증
  ③ 허용 계정 화이트리스트(기본) ④ (선택) 접속 비밀번호 ⑤ 속도·길이·토큰 제한을 모두 거쳐야 모델을 호출합니다.
- **토큰**: 브라우저는 Supabase access token 만 `Authorization: Bearer` 로 보내고, Worker 는 60초 캐시로 `/auth/v1/user` 검증 결과를 재사용합니다.
  토큰 값은 로그·화면에 출력하지 않습니다.
- **허용 계정 기본값**: 이 프로젝트는 **본인 계정(Google 이메일 1개 + 카카오 provider 사용자 ID 1개)만** 통과하도록
  `ALLOWED_EMAILS`·`ALLOWED_PROVIDER_IDS` 를 Worker 환경변수로 두는 것을 전제로 합니다. 값은 공개 파일에 적지 않습니다.
- **오류 처리**: 업스트림 오류 본문·키는 응답에 싣지 않고 코드+한국어 안내만 돌려줍니다.
- **모델 답변 주입**: 화면은 모델 답변을 `textContent` 로만 렌더링(HTML 실행 없음)하고, `**굵게**`/`## 제목` 정도만 안전하게 서식화합니다.

---

## 6. 문제 해결

| 화면에 보이는 것 | 원인 | 해결 |
|---|---|---|
| “중계 서버에 연결할 수 없어요” | Worker 미배포·주소 다름·오프라인 | Worker 배포 후 `config.js` `API_BASE` 확인 → 상단 **다시 확인** |
| “서버에 AI 키가 아직 없어요” | `GEMINI_API_KEY` 미등록 | Worker Secret 에 등록 → **다시 확인** |
| “로그인 검증이 서버에 아직 설정되지 않았어요” | Worker 에 `SUPABASE_URL`·`SUPABASE_ANON_KEY` 미등록 | 등록 + `ALLOWED_EMAILS`·`ALLOWED_PROVIDER_IDS` → **다시 확인** |
| “허용되지 않은 계정이에요” (403) | 화이트리스트에 없는 계정으로 로그인 | **다른 계정으로 로그인** 또는 Worker 의 `ALLOWED_EMAILS`/`ALLOWED_PROVIDER_IDS` 확인 |
| Google 로그인 후 `redirect_uri_mismatch` 또는 사이트로 안 돌아옴 | Supabase Redirect URLs 에 주소 없음 | `https://daeyongchoi.github.io/ai-council-mvp/` 추가 |
| “로그인이 만료됐어요” | 토큰 만료·세션 삭제 | 다시 로그인 |
| “OpenAI API 크레딧이 부족해요” | OpenAI 크레딧 $0 | 충전 후 재시도(그 전까지 Gemini 단독 모드로 사용) |
| “Gemini 무료 한도에 걸렸어요” | 무료 등급 RPM/RPD 초과 | 1분~하루 뒤 재시도 |
| `ChatGPT 키 대기 중` 배지 | `OPENAI_API_KEY` 미등록 | 정상 동작(Gemini 단독 모드). 나중에 키만 추가 |
| 비밀번호 모달이 계속 뜸 | Worker 에 `ACCESS_PASSCODE` 설정됨 | 올바른 비밀번호 입력 또는 소셜 로그인 사용 |

---

## 7. Worker API 요약

| 메서드 | 경로 | 설명 |
|---|---|---|
| `GET` | `/health` | `{ ok, models: { gemini, openai }, passcodeRequired, modelNames, auth, limits }` |
| `GET` | `/api/me` | 로그인 사용자·허용 계정 확인 (Bearer 토큰 / 비밀번호) |
| `POST` | `/api/chat` | `{ provider: "gemini" \| "openai", messages, system?, temperature?, maxTokens? }` → `{ ok, provider, model, text, usage, ms }` |
| `POST` | `/api/council` | `{ question, mode?: "debate" \| "fast" }` → 라운드별 답변·최종 정리 한 번에 (선택) |

자세한 요청·응답 예시와 Secret 목록은 [`worker/README.md`](worker/README.md) 를 보세요.

---

## 8. 로컬 미리보기

```bash
cd ai-council-mvp
python3 -m http.server 8000
# 브라우저: http://localhost:8000/
```

- 로컬 Worker 를 붙이려면: `cd worker && wrangler dev` (→ `http://localhost:8787`) 후
  `http://localhost:8000/?api=http://localhost:8787` 로 열면 API 주소만 바꿔서 테스트할 수 있습니다. (`localhost`/`127.0.0.1` 만 허용)
- 로컬 OAuth 테스트 시 Supabase Redirect URLs 에 `http://localhost:8000/` 도 추가하세요.

## 9. 한계

- MVP 이므로 대화 기록은 서버에 저장하지 않습니다(브라우저 새로고침 시 회의 내용 사라짐 — 필요하면 .md/.txt 로 저장).
- 한 번의 회의는 안건 1개 단위이며, 이전 회의의 맥락을 이어받지 않습니다.
- `/api/council` 은 편의용 API 이고, 웹 화면은 단계별 `/api/chat` 을 순차 호출해 말풍선을 실시간으로 채웁니다.
- 무료 등급 한도·요금·모델 이름은 Google/OpenAI 정책에 따라 달라질 수 있습니다.
