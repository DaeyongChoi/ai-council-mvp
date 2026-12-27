# AI 회의실 v2.1 — 0원 4모델 × 사회자 × Q&A × 외부 AI 웹 릴레이

**Gemini · Llama 3.3 70B · GLM 4.7 Flash · GPT-OSS 120B** 무료 모델 중 원하는 AI를 고르면,
독립된 **사회자(Moderator) AI**가 회의를 열고 → 각자 답하고 → 서로 검토한 뒤 → 최종 회의록으로 정리합니다.
회의가 끝난 뒤에도 **실시간 추가 질문(Q&A)** 과 **내 의견(사람 참여)** 으로 한계 없이 이어서 대화할 수 있고,
**Claude · ChatGPT** 는 API 키 없이 **0원 무료 웹 릴레이(복붙 참여)** 로 의견을 더할 수 있습니다.

- **웹 화면 (GitHub Pages)**: <https://daeyongchoi.github.io/ai-council-mvp/>
- **중계 서버 (Cloudflare Worker)**: <https://ai-council-api.cdaeyong.workers.dev>
- **소스 저장소**: <https://github.com/DaeyongChoi/ai-council-mvp>

```
┌────────────────────────────┐        ┌──────────────────────────────────────┐        ┌──────────────────────────┐
│  브라우저 (GitHub Pages)    │  HTTPS │  Cloudflare Worker ai-council-api     │  HTTPS │  Google Gemini (무료 등급) │
│  index.html · app.js       │ ─────▶ │  · Supabase 토큰 검증(+허용 계정)      │ ─────▶ ├──────────────────────────┤
│  styles.css · config.js    │ Bearer │  · 비밀번호 보조 수단(선택)            │ env.AI │  Workers AI (일 10,000뉴런)│
│  Supabase Auth (Google·Kakao)│      │  · 길이/토큰/속도 제한                 │ ─────▶ │  Llama · GLM · GPT-OSS    │
└────────────────────────────┘        │  · API 키는 Secret 에만 보관           │        ├──────────────────────────┤
                                      └──────────────────────────────────────┘        │  OpenAI (키 등록 시 합류)  │
                                                                                       └──────────────────────────┘
```

> **API 키는 이 저장소 어디에도 없습니다.** `GEMINI_API_KEY` · `OPENAI_API_KEY` 는 Cloudflare Worker 의 Secret 에만 저장하고,
> Worker 가 대신 호출합니다. 브라우저는 Supabase 로그인 토큰만 Worker 에 보냅니다.

---

## 1. v2.0 기능

### 🧩 4자 선택형 무료 멀티 모델 (+ ChatGPT 자리 유지)
| 자리(provider) | 실제 모델 (2026-12-27 기준 무료) | 안내 배지 | 역할 |
|---|---|---|---|
| **Gemini** (`gemini`) | Google `gemini-2.5-flash` (무료 등급, `GEMINI_API_KEY`) | 무료 등급 | 자료·구조화·아이디어 확장 · **사회자 기본 엔진** |
| **Qwen 자리** (`qwen`) | `@cf/zai-org/glm-4.7-flash` (Workers AI) | 절약형 | 빠른 요약·실용 정리 |
| **Llama 3.3 70B** (`llama`) | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | 균형형 | 균형 잡힌 검토·대안 제시 |
| **DeepSeek 자리** (`deepseek`) | `@cf/openai/gpt-oss-120b` (Workers AI, `reasoning_effort: low`) | 심층형 | 깊은 추론·논리 검증·반대 관점 |
| **ChatGPT** (`openai`) | `gpt-4o-mini` (`OPENAI_API_KEY` 미등록 시 “키 대기 중”) | 키 대기 | 나중에 Secret 하나만 넣으면 자동 합류 |

- **모델 ID 변경 안내 (2026-11-20 Workers AI 카탈로그 개편)**
  - 요청했던 `@cf/deepseek-ai/deepseek-r1-distill-qwen-32b` 와 `@cf/qwen/qwen3-30b-a3b-fp8` 는
    2026-11-20 자로 **deprecated(HTTP 410)** 되어 호출 불가임을 실측 확인했습니다.
  - `@cf/deepseek-ai/deepseek-v4.1-flash-1214` 등 DeepSeek V4 계열은 **Workers Paid 전용(HTTP 403)** 입니다.
  - 그래서 같은 역할의 **무료 모델**로 자동 연결했습니다: 심층형 → **GPT-OSS 120B**(무료 추론 모델, `reasoning_effort: low`),
    절약형 → **GLM 4.7 Flash**(5,500/36,400 뉴런 per 1M 토큰 — 옛 Qwen 3 30B와 같은 가격대, 사고 토큰 끄고 사용).
  - `worker/wrangler.toml` 의 `LLAMA_MODEL` · `DEEPSEEK_MODEL` · `QWEN_MODEL`(및 `*_FALLBACK_MODELS`)로 언제든 바꿀 수 있고,
    카탈로그가 또 바뀌어도 **자동 대체 모델 체인**(예: GPT-OSS 120B → GPT-OSS 20B → Qwen 3.8 27B)으로 계속 동작합니다.
- UI에서 **체크박스/칩으로 1~4개 자유 선택** (기본 추천: **Gemini + Qwen 자리 + Llama**). 선택은 브라우저에 기억됩니다.
- **일일 무료 한도 10,000 Neurons 안내**: 응답 카드마다 실제 사용 뉴런(`usage.neurons`)과 회의 전체 합계·하루 한도 대비 %를 표시합니다.
  - `gpt-oss-*` → `reasoning_effort: 'low'` (추론 토큰 절약)
  - `glm-*` / `gemma-*` / `qwen3*` → `chat_template_kwargs: { enable_thinking: false }` (사고 과정을 본문에 섞지 않고 바로 답변)
  - 응답 토큰 상한: 기본 900 · 하드 상한 1500 (모델별 800~900, 사회자 최종 1100)
  - `[think]...[/think]` 사고 과정 태그는 서버에서 본문과 분리(`reasoning`)해 카드 안 **“사고 과정 보기” 접기 토글**로만 보여 줍니다.

### 🎙 독립된 사회자(Moderator) AI — 참여 AI 레지스트리와 완전 분리
- Worker 의 `provider: "moderator"` 역할 · 프런트의 별도 `MODERATOR_*` 프롬프트로 구현했습니다(토론자 목록에 없음).
- 엔진 자동 선택: **Gemini(무료 등급, Workers AI 뉴런 0) 우선** → Llama → Qwen 자리 → DeepSeek 자리 → OpenAI.
- 진행 단계
  1. **사회자 개회 · 쟁점 정리** (경량 250~400자, 체크박스로 생략 가능)
  2. **1라운드** — 선택한 AI들이 각자 역할로 동시에 답변
  3. **2라운드** — 다른 AI들의 1라운드 답변을 모두 읽고 **동의·반박·보완** (1개만 성공하면 자기 교차 검토)
  4. **최종 결론** — 사회자가 `## 최종 결론 / ## 합의한 점 / ## 맞선 쟁점 / ## 추천 실행안 / ## 확인이 필요한 것` 형식으로 정리

### 💬 회의 후 실시간 Q&A + 내 의견(사람 참여)
- 회의가 끝나면 하단에 **Q&A 카드**가 열립니다.
  - 대상 칩: **사회자(전체 정리)** / 선택한 각 토론 AI / **내 의견 추가 · 사람(최대용)**
  - 질문하면 **앞선 전체 회의 맥락**(안건 + 개회 + 1·2라운드 + 최종 결론 + 앞선 Q&A + 내 의견)을 그대로 유지한 채 실제 AI가 이어서 답합니다.
    (맥락이 길어지면 라운드 본문을 자동으로 줄여 Worker 한도 안에서 안정적으로 전송)
  - **내 의견 추가**는 사람 말풍선으로 회의록에 기록되고, 이어지는 질문·**“이 의견 반영해 사회자 재정리”** 요청 시 모든 AI가 내 의견을 반영합니다.
  - 전체 복사 / `.md` / `.txt` 저장에 Q&A와 내 의견이 모두 포함됩니다.

### 🌐 외부 AI 무료 웹 릴레이 (Claude · ChatGPT 0원 복붙 참여) — v2.1
- **API 자동 호출이 아닙니다.** Cloudflare Worker·Secret·모델 설정은 전혀 건드리지 않고, 프런트엔드(`index.html` · `app.js` · `styles.css` · `README.md`)만으로 구현한 0원 방식입니다.
- 회의가 끝나면 **Q&A 카드 바로 위**에 `🌐 외부 AI 의견 추가 (Claude · ChatGPT 0원 웹 릴레이)` 카드가 열립니다.
  - **대상 선택 2개**: `Claude`([claude.ai/new](https://claude.ai/new) 새 창, 테라코타) · `ChatGPT`([chatgpt.com](https://chatgpt.com/) 새 창, 에메랄드)
  - **`1️⃣ 질문 프롬프트 복사`** — 현재 회의의 **안건 + 사회자 개회 + 1·2라운드 각 AI 핵심 요약 + 내 의견 + 기존 외부 AI 의견 + 최종 결론(+최신 재정리)** 을 한국어 프롬프트로 자동 조립해 클립보드에 복사합니다.
    `navigator.clipboard.writeText` 실패 시 `execCommand('copy')` → 그래도 막히면 프롬프트 상자를 펼쳐 직접 복사하도록 안내합니다. 복사 성공 시 `"Claude용 프롬프트를 복사했어요! 새 창에서 붙여넣고 답변을 가져오세요."` 토스트와 새 창 열기 버튼을 보여 줍니다.
  - **`2️⃣ 답변 붙여넣기` + `회의록에 추가`** — 붙여넣은 답변을 **`Claude · 무료 웹 릴레이`** / **`ChatGPT · 무료 웹 릴레이`** 배지의 전용 말풍선(브랜드 컬러)으로 회의록에 추가합니다. 말풍선 안에 **`답변 복사`** · **`이 의견 반영해 사회자 재정리`** 버튼이 있습니다.
- **사회자·다른 4개 AI 맥락 연동**: 추가된 의견은 `Claude (외부 웹 릴레이)` · `ChatGPT (외부 웹 릴레이)` 라는 **정식 발언자**로 회의 맥락(`buildMeetingContext`)에 들어가, 이어지는 **사회자 재정리**·**모든 AI Q&A**·**`.md`/`.txt` 내보내기**·**전체 복사**에 빠짐없이 반영됩니다.
- 상단 상태 바에는 `Claude · ChatGPT 웹 릴레이 지원` 필(무료·복붙 참여, API 자동 호출 아님 안내 툴팁)이 가볍게 표시되고, 설정 화면의 `ChatGPT (키 대기 중)` 카드에는 `또는 회의 후 무료 웹 릴레이(복붙)로 바로 참여 가능` 안내가 붙습니다.

### 🔐 로그인 · 보안 (v1 그대로 유지)
- Google · Kakao 소셜 로그인(Supabase Auth PKCE), 허용 계정 화이트리스트(`ALLOWED_EMAILS`·`ALLOWED_PROVIDER_IDS`), 비밀번호 보조 수단(`ACCESS_PASSCODE`).
- CORS 허용 출처 `https://daeyongchoi.github.io`, Bearer 토큰 검증, 속도·길이·토큰 제한, 오류에 업스트림 키/본문 미노출.
- 모델 답변은 `textContent` 로만 렌더링(HTML 실행 없음).
- 라이트/다크 테마, 모바일 반응형 유지.

---

## 2. 저장소 구조

```
ai-council-mvp/
├─ index.html          화면 (로그인 · 안건/모델 선택 · 회의 · Q&A · 비밀번호 모달)
├─ styles.css          라이트/다크 디자인 (v2 모델 선택·사회자·Q&A·사고 과정 토글)
├─ config.js           ★ API_BASE · Supabase 공개 키 · REQUIRE_AUTH (공개 값만)
├─ app.js              로그인·상태 확인·회의 진행·Q&A·외부 AI 웹 릴레이·내보내기
├─ README.md           이 문서
└─ worker/
   ├─ worker.js        Cloudflare Worker v2 (인증 + Gemini/OpenAI/Workers AI/사회자 중계)
   ├─ wrangler.toml    Worker 이름 · [ai] binding = "AI" · 모델 · CORS 설정
   └─ README.md        Worker 배포·Secret 등록 자세한 안내
```

---

## 3. 배포 현황 (2026-12-27)

- **GitHub Public 저장소 + GitHub Pages**: <https://daeyongchoi.github.io/ai-council-mvp/> (`main` 루트, v2.1 웹 릴레이 포함)
- **Cloudflare Worker `ai-council-api`** v2.0.0: <https://ai-council-api.cdaeyong.workers.dev>
  - 바인딩: `AI` (Workers AI, `[ai] binding = "AI"`)
  - Secret: `GEMINI_API_KEY`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `ALLOWED_EMAILS`, `ALLOWED_PROVIDER_IDS` (값은 저장소에 없음)
  - `GET /health`: `models: { gemini: true, llama: true, deepseek: true, qwen: true, openai: false }`, `moderator: true`, `moderatorEngine: "gemini"`
- **Supabase Redirect URL**: `https://daeyongchoi.github.io/ai-council-mvp/` (기존 `irangcoop.kr` URL 유지)
- **나중에 — OpenAI(ChatGPT) 연결**: OpenAI Platform 크레딧 충전 → Worker Secret 에 `OPENAI_API_KEY` 하나만 추가 → Deploy.
  그때부터 상단 배지가 “ChatGPT 연결됨”으로 바뀌고 ChatGPT 칩을 선택할 수 있습니다(코드 수정 0줄).

### 비용 (0원)
| 모델 | 과금 | 이 앱에서의 역할 |
|---|---|---|
| `gemini-2.5-flash` | Google AI Studio 무료 등급 (프로젝트별 RPM/RPD 한도) | 참여 + 사회자 기본 엔진 (Workers AI 뉴런 0) |
| `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Workers AI 무료 한도 (10,000 뉴런/일) — 26,668/204,805 뉴런 per 1M 토큰 | 균형형 토론자 |
| `@cf/zai-org/glm-4.7-flash` | Workers AI 무료 — 5,500/36,400 뉴런 per 1M 토큰 | 절약형 토론자 (사고 토큰 끔) |
| `@cf/openai/gpt-oss-120b` | Workers AI 무료 — 31,818/68,182 뉴런 per 1M 토큰 | 심층형 토론자 (`reasoning_effort: low`) |
| `gpt-4o-mini` | 유료 종량제 (크레딧 충전 시에만) | 키 대기 중 |

- Workers AI 무료 10,000 뉴런은 매일 **UTC 00:00 (한국 시간 09:00)** 초기화됩니다. 한도에 걸리면 Worker 가 친절한 한국어 안내를 돌려주고,
  그동안에도 Gemini(무료 등급)는 계속 쓸 수 있습니다.
- 요금 폭탄 방지: `maxTokens` 기본 900·상한 1500, 입력 길이 상한, IP 분당 30회, 하루 600회(근사) 상한, 허용 계정 제한 — 모두 Worker 에서 강제합니다.

---

## 4. Worker API 요약

| 메서드 | 경로 | 설명 |
|---|---|---|
| `GET` | `/health` | `{ ok, version, models: { gemini, llama, deepseek, qwen, openai }, moderator, moderatorEngine, modelNames, modelFallbacks, tiers, workersAi, auth, limits }` |
| `GET` | `/api/me` | 로그인 사용자·허용 계정 확인 |
| `POST` | `/api/chat` | `{ provider: "gemini" \| "llama" \| "deepseek" \| "qwen" \| "openai" \| "moderator", messages, system?, temperature?, maxTokens? }` → `{ ok, provider, engine?, model, text, reasoning?, hasReasoning?, truncated, usage, neurons?, tier?, ms }` |
| `POST` | `/api/council` | `{ question, participants?, mode?: "debate" \| "fast", opening? }` → 개회·라운드·최종 정리 한 번에 (선택) |

자세한 요청·응답 예시와 Secret 목록은 [`worker/README.md`](worker/README.md) 를 보세요.

---

## 5. 로컬 미리보기

```bash
cd ai-council-mvp
python3 -m http.server 8000
# 브라우저: http://localhost:8000/
```

- 로컬 Worker 를 붙이려면: `cd worker && wrangler dev` (→ `http://localhost:8787`) 후
  `http://localhost:8000/?api=http://localhost:8787` 로 열면 API 주소만 바꿔서 테스트할 수 있습니다.

## 6. 한계

- 대화 기록은 서버에 저장하지 않습니다(브라우저 새로고침 시 사라짐 — `.md`/`.txt` 로 저장하세요).
- 한 번의 회의는 안건 1개 단위이며, 새 회의는 이전 회의 맥락을 이어받지 않습니다(Q&A 는 그 회의 안에서만 이어짐).
- Workers AI 모델 카탈로그·가격·무료 한도는 Cloudflare 정책에 따라 바뀔 수 있습니다. 모델이 사라지면 자동 대체 체인으로 넘어가고,
  `/health` 의 `modelNames` 와 화면 배지가 실제 모델을 보여 줍니다.
