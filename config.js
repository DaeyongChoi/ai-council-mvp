/*
 * AI 회의실 MVP — 화면 설정 (공개돼도 되는 값만!)
 * ============================================================================
 *  ※ 여기에는 "공개돼도 되는 값"만 둡니다.
 *    API 키(GEMINI_API_KEY, OPENAI_API_KEY)와 ACCESS_PASSCODE, 허용 계정 목록
 *    (ALLOWED_EMAILS, ALLOWED_PROVIDER_IDS)은 Cloudflare Worker 의 Secret/환경변수에만
 *    저장하세요. 이 파일이나 GitHub 저장소에는 절대 넣지 않습니다.
 *
 *  배포 순서
 *    1) Cloudflare Worker 배포 (worker/worker.js) → https://ai-council-api.cdaeyong.workers.dev
 *    2) Worker Secret 등록: GEMINI_API_KEY, SUPABASE_URL, SUPABASE_ANON_KEY,
 *       ALLOWED_EMAILS, ALLOWED_PROVIDER_IDS  (+ 나중에 OPENAI_API_KEY, 선택 ACCESS_PASSCODE)
 *    3) Supabase 대시보드 → Authentication → URL Configuration → Redirect URLs 에
 *       https://daeyongchoi.github.io/ai-council-mvp/ 를 추가
 *    4) 이 파일의 API_BASE 한 줄만 Worker 주소와 같은지 확인
 * ============================================================================
 */
window.AI_COUNCIL_CONFIG = {
  /* 1) Cloudflare Worker 주소 — 다른 이름으로 배포했다면 이 한 줄만 바꾸면 됩니다. */
  API_BASE: 'https://ai-council-api.cdaeyong.workers.dev',

  /* 2) Supabase 소셜 로그인 (Google · Kakao)
   *    irangcoop-auth 프로젝트의 공개(publishable) 키입니다. 비밀키가 아닙니다. */
  SUPABASE_URL: 'https://uzpqqgdawihgiqwpvndt.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_S-E5XhAkxjXIgSfyKI5XLw_yS7j9G4-',

  /* 3) 소셜 로그인 필수 여부 (기본: 로그인해야 사용) */
  REQUIRE_AUTH: true,

  /* 4) OAuth 로그인 후 돌아올 주소. 비우면 현재 페이지 주소(origin + pathname)를 씁니다.
   *    예: https://daeyongchoi.github.io/ai-council-mvp/ */
  AUTH_REDIRECT_URL: '',

  /* 5) Worker 에 ACCESS_PASSCODE 를 둔 경우, 로그인 대신 비밀번호로도 들어올 수 있게 할지 */
  PASSCODE_FALLBACK: true,

  /* 6) 요청 시간 제한 */
  HEALTH_TIMEOUT_MS: 8000,
  REQUEST_TIMEOUT_MS: 55000
};

/*
 * 로컬 미리보기 팁
 *  - python3 -m http.server 8000 으로 띄운 뒤
 *    http://localhost:8000/?api=http://localhost:8787 처럼 ?api= 로 로컬 Worker
 *    (npx wrangler dev) 주소를 넘길 수 있습니다. (localhost/127.0.0.1 만 허용)
 */
