/*!
 * AI 회의실 MVP — 프런트엔드 (index.html + styles.css + config.js + app.js)
 * ----------------------------------------------------------------------------
 *  · 로그인: Supabase Auth (Google · Kakao) — 공개 publishable 키 사용
 *  · API 호출: Cloudflare Worker(/api/chat) — Authorization: Bearer <access_token>
 *              (ACCESS_PASSCODE 보조 수단도 fallback 으로 지원)
 *  · API 키(GEMINI/OPENAI)는 Worker Secret 에만 있고 이 파일에는 없습니다.
 *  · 토큰·비밀번호는 console 에 찍지 않습니다.
 */
(function () {
  'use strict';

  /* ========================================================================
   *  설정
   * ====================================================================== */

  var CFG = window.AI_COUNCIL_CONFIG || {};
  var SUPABASE_ESM_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
  var STORAGE = { passcode: 'ai_council_passcode', theme: 'ai_council_theme' };
  var MAX_QUESTION = 1500;

  function resolveApiBase() {
    var base = String(CFG.API_BASE || '').replace(/\/+$/, '');
    try {
      var m = /[?&]api=([^&#]+)/.exec(window.location.search || '');
      if (m) {
        var cand = decodeURIComponent(m[1]).replace(/\/+$/, '');
        if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(cand)) base = cand;
      }
    } catch (e) { /* 무시 */ }
    return base;
  }
  var API_BASE = resolveApiBase();

  // esprima 같은 구형 파서가 동적 import 를 만나지 않도록 Function 으로 감쌉니다.
  var dynamicImport = null;
  try { dynamicImport = new Function('u', 'return import(u);'); } catch (e) { dynamicImport = null; }

  /* ========================================================================
   *  역할 · 프롬프트
   * ====================================================================== */

  var PROVIDERS = {
    gemini: {
      key: 'gemini',
      label: 'Gemini',
      vendor: 'Google',
      monogram: 'G',
      role: '자료·구조화·아이디어 확장',
      system: [
        '당신은 한국어 \'AI 회의실\'의 위원 "Gemini"(구글)입니다.',
        '역할: 자료·구조화·아이디어 확장 — 정보를 빠짐없이 정리하고, 빠진 관점과 참신한 아이디어를 보태는 것.',
        '',
        '말투와 형식:',
        '- 한국어 존댓말(해요체). 6070 어르신과 17살 학생도 한 번에 이해할 말로 쓰세요.',
        '- 첫 줄에 핵심 결론을 한 문장으로 쓰고, 이어서 "- " 목록으로 4~6개를 쓰세요.',
        '- 전체 350~600자, 최대 8줄. 마크다운 표·코드블록·제목(#)은 쓰지 마세요.',
        '- 숫자·날짜·기관명·법령처럼 확실하지 않은 사실은 지어내지 말고 "확인 필요"라고 표시하세요.',
        '- 안건과 관계없는 요청에는 짧게 거절하고 안건으로 돌아오세요.'
      ].join('\n')
    },
    openai: {
      key: 'openai',
      label: 'ChatGPT',
      vendor: 'OpenAI',
      monogram: 'C',
      role: '논리 검토·실행안·종합 정리',
      system: [
        '당신은 한국어 \'AI 회의실\'의 위원 "ChatGPT"(오픈AI)입니다.',
        '역할: 논리 검토·실행안·종합 정리 — 주장의 약점과 빠진 조건을 짚고, 오늘 바로 할 수 있는 실행 순서로 바꾸는 것.',
        '',
        '말투와 형식:',
        '- 한국어 존댓말(해요체). 6070 어르신과 17살 학생도 한 번에 이해할 말로 쓰세요.',
        '- 첫 줄에 핵심 결론을 한 문장으로 쓰고, 이어서 "- " 목록으로 4~6개를 쓰세요.',
        '- 전체 350~600자, 최대 8줄. 마크다운 표·코드블록·제목(#)은 쓰지 마세요.',
        '- 비용·시간·사람·법·윤리 리스크가 보이면 분명히 지적하세요.',
        '- 확실하지 않은 사실은 지어내지 말고 "확인 필요"라고 표시하세요.'
      ].join('\n')
    }
  };
  var PROVIDER_ORDER = ['gemini', 'openai'];

  // 한 모델만 연결됐을 때 2라운드에서 "다른 관점"으로 갈아입는 검토자 지침
  var SELF_REVIEW = {
    gemini: {
      lensText: 'ChatGPT 관점(논리 검토·반박·실행안)',
      system: [
        '당신은 한국어 \'AI 회의실\'의 2라운드 검토자입니다. 지금은 ChatGPT(OpenAI)와 연결되지 않아, Gemini가 1라운드의 "자료·구조화·아이디어 확장" 관점을 벗어나 "ChatGPT 관점(논리 검토·반박·실행안)"으로 자기 답변을 다시 검토합니다.',
        '',
        '형식:',
        '- 한국어 존댓말(해요체), 전체 350~600자, 최대 8줄, "- " 목록 중심.',
        '- 1라운드 답변에서 틀리거나 과한 주장, 빠진 조건·리스크를 1~2개 지적하세요.',
        '- 반대 관점에서 가장 큰 우려 1~2개와 더 나은 대안을 쓰세요.',
        '- 오늘 바로 할 실행 순서 3개를 넣으세요.',
        '- 내 1라운드에서 고칠 점을 한 줄로 정리하세요.',
        '- 마크다운 표·코드블록·제목(#)은 쓰지 마세요.'
      ].join('\n')
    },
    openai: {
      lensText: 'Gemini 관점(자료·구조화·아이디어 확장)',
      system: [
        '당신은 한국어 \'AI 회의실\'의 2라운드 검토자입니다. 지금은 Gemini(구글)와 연결되지 않아, ChatGPT가 1라운드의 "논리 검토·실행안" 관점을 벗어나 "Gemini 관점(자료·구조화·아이디어 확장)"으로 자기 답변을 다시 검토합니다.',
        '',
        '형식:',
        '- 한국어 존댓말(해요체), 전체 350~600자, 최대 8줄, "- " 목록 중심.',
        '- 1라운드 답변에서 빠진 관점·자료·아이디어를 2~3개 보태세요.',
        '- 내가 놓친 반대 사례나 다른 분야의 사례를 1~2개 들어 보완하세요.',
        '- 독자가 바로 이해할 수 있는 비유나 예시를 1개 넣으세요.',
        '- 내 1라운드에서 고칠 점을 한 줄로 정리하세요.',
        '- 마크다운 표·코드블록·제목(#)은 쓰지 마세요.'
      ].join('\n')
    }
  };

  var SYNTH_SYSTEM = [
    '당신은 한국어 \'AI 회의실\'의 정리자(의장)입니다. 위원들의 1·2라운드 토론을 공정하게 종합해 최종 회의록을 씁니다.',
    '- 한국어 존댓말(해요체). 6070 어르신과 17살 학생도 이해할 말로 쓰세요.',
    '- 아래 소제목을 그대로 사용하세요: "## 최종 결론", "## 합의한 점", "## 맞선 쟁점", "## 추천 실행안", "## 확인이 필요한 것"',
    '- "최종 결론"은 2~3문장, 나머지는 "- " 목록 2~5개씩. 전체 600~1000자.',
    '- 확인되지 않은 사실은 지어내지 말고 "확인 필요"로 남기세요.',
    '- 어느 한쪽 편을 들기보다, 더 나은 결론은 채택하고 약한 주장은 이유와 함께 버리세요.'
  ].join('\n');

  var AGENDA_CHIPS = [
    '6070 어르신 AI 윤리 수업 3차시는 무엇을 다루면 좋을까요? 1·2차시는 스마트폰 기초와 AI와의 첫 대화였습니다. 3차시에 윤리·인성을 다룰 때 6070 어르신 눈높이에 맞는 주제와 활동, 강의 흐름을 짜 주세요.',
    '이랑협동조합(일반협동조합, 조합원 8명, AI·스마트폰 강의와 컨설팅 중심)의 초기 수익 모델이 현실적인지 검증해 주세요. 가능한 수익원, 예상 난관, 우선순위와 첫 3개월 실행 계획을 제안해 주세요.',
    '김대중 대통령의 정신(민주·인권·평화, 실사구시, 학이시습·교학상장)을 17살 학생들이 이해하기 쉽게 전하는 30초 세로 숏폼 아이디어를 주세요. 제목, 첫 3초 후킹, 장면 구성, 마지막 한 문장을 제안해 주세요.'
  ];

  function r1UserPrompt(provider, question, soloNote) {
    var p = PROVIDERS[provider];
    var s = '[안건]\n' + question + '\n\n[1라운드 요청]\n당신(' + p.label + ')의 관점 — ' + p.role + ' — 에서 이 안건에 답해 주세요.\n' +
      '- 핵심 결론 1문장 → 근거·아이디어 4~6개 → 꼭 확인해야 할 점 1~2개.';
    if (soloNote) {
      s += '\n지금은 두 모델 중 ' + p.label + '만 연결되어 있습니다. 1라운드에서는 당신의 본래 관점에 집중해 주세요. 2라운드에서 다른 관점으로 자기 검토를 따로 요청할게요.';
    }
    return s;
  }

  function r2UserPrompt(provider, question, otherProvider, otherText) {
    var me = PROVIDERS[provider];
    var other = PROVIDERS[otherProvider];
    return '[안건]\n' + question + '\n\n[상대 위원 ' + other.label + '의 1라운드 답변]\n"""\n' + otherText + '\n"""\n\n' +
      '[2라운드 요청 — 교차 검증]\n당신(' + me.label + ')의 1라운드 답변을 지키거나 고치면서, 위 상대 답변을 비판적으로 검토해 주세요.\n' +
      '- 동의하고 더 보탤 점 1~2개\n- 반박하거나 주의할 점 1~2개 (이유를 함께)\n- 상대 답변에서 채택할 만한 좋은 점 1개\n- 내 1라운드 주장 중 고칠 점(있다면)\n전체 350~600자. 서로 다른 점을 분명히 드러내세요.';
  }

  function selfReviewUserPrompt(question, ownText, provider) {
    var lens = SELF_REVIEW[provider].lensText;
    return '[안건]\n' + question + '\n\n[당신의 1라운드 답변]\n"""\n' + ownText + '\n"""\n\n' +
      '[2라운드 요청 — 자기 교차 검토]\n당신은 지금 "' + lens + '"으로 갈아입었습니다. 1라운드 답변을 냉정하게 다시 보세요.\n' +
      '- 틀리거나 과한 주장, 빠진 조건·리스크 1~2개\n- 반대 관점의 가장 큰 우려와 더 나은 대안\n- 오늘 바로 할 실행 순서 3개\n- 내 1라운드에서 고칠 점 한 줄\n전체 350~600자.';
  }

  function finalUserPrompt(question, entries, solo) {
    var s = '[안건]\n' + question + '\n';
    for (var i = 0; i < entries.length; i++) {
      s += '\n[' + entries[i].title + ']\n"""\n' + entries[i].text + '\n"""\n';
    }
    s += '\n[최종 정리 요청]\n' + (solo
      ? '한 모델이 1라운드와 자기 교차 검토를 거쳤습니다. 두 내용을 종합해 최종 회의록을 써 주세요.'
      : '두 AI의 1·2라운드 토론을 종합해 최종 회의록을 써 주세요.');
    s += '\n형식: "## 최종 결론"(2~3문장) → "## 합의한 점" → "## 맞선 쟁점" → "## 추천 실행안"(우선순위 순 3~5개) → "## 확인이 필요한 것". 전체 600~1000자.';
    return s;
  }

  /* ========================================================================
   *  공통 유틸
   * ====================================================================== */

  function $(id) { return document.getElementById(id); }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }

  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  function fmtNum(n) {
    try { return Number(n).toLocaleString('ko-KR'); } catch (e) { return String(n); }
  }
  function fmtSec(ms) {
    var v = Math.max(0, Number(ms) || 0) / 1000;
    return v.toFixed(1) + '초';
  }
  function formatDateTime(d) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function formatStamp(d) {
    return '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '-' + pad2(d.getHours()) + pad2(d.getMinutes());
  }

  var toastTimer = null;
  function showToast(msg, kind) {
    var t = $('toast');
    if (!t) return;
    t.textContent = msg || '';
    t.className = 'toast' + (kind ? ' toast-' + kind : '');
    t.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 3200);
  }

  function copyText(text) {
    if (!text) return Promise.resolve(false);
    function fallback() {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        try { ta.focus(); ta.select(); } catch (e) { /* 무시 */ }
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
        document.body.removeChild(ta);
        return !!ok;
      } catch (e) { return false; }
    }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return fallback(); });
      }
    } catch (e) { /* fallback */ }
    return Promise.resolve(fallback());
  }

  function downloadFile(name, content, mime) {
    try {
      var blob = new Blob([content], { type: mime + ';charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () {
        try { document.body.removeChild(a); } catch (e) { /* 무시 */ }
        try { URL.revokeObjectURL(url); } catch (e2) { /* 무시 */ }
      }, 600);
      return true;
    } catch (e) { return false; }
  }

  function fetchWithTimeout(url, options, timeoutMs, externalSignal) {
    return new Promise(function (resolve, reject) {
      var controller = null;
      var timer = null;
      var finished = false;
      function onExternalAbort() {
        try { if (controller) controller.abort(); } catch (e) { /* 무시 */ }
        var err = new Error('ABORTED');
        err.name = 'AbortError';
        finish(reject, err);
      }
      function finish(fn, val) {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
          try { externalSignal.removeEventListener('abort', onExternalAbort); } catch (e) { /* 무시 */ }
        }
        fn(val);
      }
      try {
        controller = new AbortController();
        if (externalSignal) {
          if (externalSignal.aborted) { onExternalAbort(); return; }
          externalSignal.addEventListener('abort', onExternalAbort);
        }
        timer = setTimeout(function () {
          try { controller.abort(); } catch (e) { /* 무시 */ }
          var err = new Error('TIMEOUT');
          err.name = 'TimeoutError';
          finish(reject, err);
        }, timeoutMs || 30000);
        var opts = Object.assign({}, options, { signal: controller.signal });
        fetch(url, opts).then(function (res) { finish(resolve, res); }, function (err) {
          if (err && err.name === 'AbortError' && !(externalSignal && externalSignal.aborted)) {
            var terr = new Error('TIMEOUT');
            terr.name = 'TimeoutError';
            finish(reject, terr);
            return;
          }
          finish(reject, err);
        });
      } catch (e) { finish(reject, e); }
    });
  }

  /* ========================================================================
   *  상태 변수
   * ====================================================================== */

  var health = { state: 'idle', models: {}, passcodeRequired: false, modelNames: {}, auth: {} };

  var authClient = null;
  var authLoadPromise = null;
  var passcode = '';
  var pendingRestart = null;
  var modalOpts = null;
  var authTransition = false;
  var authState = { mode: 'boot', user: null, session: null, lastToken: '', verifying: false };

  var current = {
    runId: 0, running: false, starting: false, aborted: false, authPrompted: false,
    question: '', mode: 'debate', configured: [],
    cards: { r1: {}, r2: {}, final: null },
    results: { r1: {}, r2: {}, final: null },
    controllers: [], hadError: false, duoActual: false
  };

  /* ========================================================================
   *  테마
   * ====================================================================== */

  function initTheme() {
    var saved = '';
    try { saved = localStorage.getItem(STORAGE.theme) || ''; } catch (e) { saved = ''; }
    if (saved === 'dark' || saved === 'light') document.documentElement.setAttribute('data-theme', saved);
    updateThemeButton();
    try {
      var mq = window.matchMedia('(prefers-color-scheme: dark)');
      if (mq && mq.addEventListener) mq.addEventListener('change', updateThemeButton);
    } catch (e) { /* 무시 */ }
  }
  function currentTheme() {
    var attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'dark' || attr === 'light') return attr;
    try {
      return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch (e) { return 'light'; }
  }
  function updateThemeButton() {
    var btn = $('btn-theme');
    if (!btn) return;
    var t = currentTheme();
    btn.textContent = t === 'dark' ? '☀️' : '🌙';
    btn.setAttribute('aria-label', t === 'dark' ? '라이트 모드로 바꾸기' : '다크 모드로 바꾸기');
  }
  function toggleTheme() {
    var next = currentTheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem(STORAGE.theme, next); } catch (e) { /* 무시 */ }
    updateThemeButton();
  }

  /* ========================================================================
   *  비밀번호 저장 (보조 수단)
   * ====================================================================== */

  function loadPasscode() {
    try {
      return sessionStorage.getItem(STORAGE.passcode) || localStorage.getItem(STORAGE.passcode) || '';
    } catch (e) { return ''; }
  }
  function savePasscode(val, remember) {
    passcode = val || '';
    try {
      sessionStorage.removeItem(STORAGE.passcode);
      localStorage.removeItem(STORAGE.passcode);
      if (!passcode) return;
      if (remember) localStorage.setItem(STORAGE.passcode, passcode);
      else sessionStorage.setItem(STORAGE.passcode, passcode);
    } catch (e) { /* 저장이 막혀도 이번 화면에서는 사용 */ }
  }
  function clearPasscode() {
    passcode = '';
    try { sessionStorage.removeItem(STORAGE.passcode); localStorage.removeItem(STORAGE.passcode); } catch (e) { /* 무시 */ }
  }

  /* ========================================================================
   *  Supabase 로그인
   * ====================================================================== */

  function loadSupabase() {
    if (authClient) return Promise.resolve(authClient);
    if (authLoadPromise) return authLoadPromise;
    authLoadPromise = dynamicImport(SUPABASE_ESM_URL).then(function (mod) {
      if (!mod || typeof mod.createClient !== 'function') throw new Error('supabase-js createClient 없음');
      authClient = mod.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, {
        auth: {
          flowType: 'pkce',
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
          storageKey: 'ai_council_supabase_auth_v1'
        }
      });
      return authClient;
    }).catch(function (e) {
      authLoadPromise = null;
      throw e;
    });
    return authLoadPromise;
  }

  function redirectUrl() {
    if (CFG.AUTH_REDIRECT_URL) return CFG.AUTH_REDIRECT_URL;
    return window.location.origin + window.location.pathname;
  }

  function showAuthBlock(name) {
    var names = ['auth-loading', 'auth-actions', 'auth-denied', 'auth-error'];
    names.forEach(function (id) {
      var node = $(id);
      if (node) node.hidden = (id !== 'auth-' + name);
    });
  }

  function setAuthStatus(msg, kind) {
    var node = $('auth-status');
    if (!node) return;
    node.textContent = msg || '';
    node.className = 'form-status' + (kind ? ' ' + kind : '');
  }

  function readOAuthError() {
    try {
      var raw = (window.location.hash && window.location.hash.length > 1 ? window.location.hash.slice(1) : '') + '&' +
        (window.location.search && window.location.search.length > 1 ? window.location.search.slice(1) : '');
      var m = /(?:^|&)error_description=([^&]+)/.exec(raw) || /(?:^|&)error=([^&]+)/.exec(raw);
      if (m) return decodeURIComponent(m[1].replace(/\+/g, ' '));
    } catch (e) { /* 무시 */ }
    return '';
  }

  function mapUser(u) {
    if (!u) return null;
    var md = u.user_metadata || {};
    return {
      id: u.id || '',
      email: u.email || '',
      name: md.full_name || md.name || md.nickname || md.preferred_username || '',
      provider: (u.app_metadata && u.app_metadata.provider) || ''
    };
  }

  function mergeUser(local, server) {
    var out = Object.assign({}, local || {});
    if (server) {
      if (server.email) out.email = server.email;
      if (server.name) out.name = server.name;
      if (server.provider) out.provider = server.provider;
    }
    return out;
  }

  async function signInWithProvider(provider) {
    var label = provider === 'kakao' ? '카카오' : 'Google';
    var btns = [$('btn-google'), $('btn-kakao')];
    btns.forEach(function (b) { if (b) b.disabled = true; });
    setAuthStatus(label + ' 로그인 화면으로 이동합니다…', 'info');
    try {
      var client = await loadSupabase();
      var opts = { redirectTo: redirectUrl() };
      if (provider === 'google') opts.scopes = 'email profile';
      var res = await client.auth.signInWithOAuth({ provider: provider, options: opts });
      if (res && res.error) throw res.error;
      // 리디렉션되므로 여기에 도달하지 않습니다. (도달하면 사용자가 중간에 돌아온 경우)
    } catch (e) {
      btns.forEach(function (b) { if (b) b.disabled = false; });
      setAuthStatus('로그인을 시작하지 못했어요. ' + ((e && e.message) || '') + ' 잠시 후 다시 시도해 주세요.', 'error');
    }
  }

  async function handleSession(session) {
    if (!session || !session.access_token) return;
    if (authState.verifying) return;
    if (authState.mode === 'supabase' && authState.lastToken === session.access_token) return;
    authState.verifying = true;
    authState.lastToken = session.access_token;
    authState.session = session;
    authState.user = mapUser(session.user);
    // /api/me 호출 전에 모드를 먼저 supabase 로 둡니다. (아래 401 처리에서 실패 시 signed_out 으로 되돌림)
    // 진단용 기록 (토큰 값은 절대 저장하지 않음): 로그인 확인 실패 시 원인 코드만 남깁니다.
    var diag = {
      hasToken: !!(session && session.access_token),
      tokenLen: session && session.access_token ? session.access_token.length : 0,
      email: session && session.user ? (session.user.email || '') : '',
      provider: session && session.user && session.user.app_metadata ? (session.user.app_metadata.provider || '') : '',
      at: new Date().toISOString()
    };
    function saveDiag(extra) {
      try {
        var out = Object.assign({}, diag, extra || {});
        sessionStorage.setItem('ai_council_last_me', JSON.stringify(out));
      } catch (e) { /* 무시 */ }
    }
    try {
      // /api/me 호출 전에 모드를 먼저 supabase 로 둡니다. (실패 시 아래에서 signed_out/denied 로 정리)
      authState.mode = 'supabase';
      if (!API_BASE) {
        enterApp();
        return;
      }
      var res = await apiCall('/api/me', { method: 'GET', retryOnAuth: true });
      saveDiag({ meOk: !!res.ok, meStatus: res.status || 0, meCode: res.code || '', meMethod: res.data && res.data.method ? res.data.method : '' });
      if (res.ok) {
        authState.mode = 'supabase';
        if (res.data && res.data.user) authState.user = mergeUser(authState.user, res.data.user);
        enterApp();
        return;
      }
      if (res.status === 403 && res.code === 'ACCOUNT_NOT_ALLOWED') {
        showDenied();
        return;
      }
      if (res.status === 401) {
        try { if (authClient) await authClient.auth.signOut(); } catch (e) { /* 무시 */ }
        handleSignedOut();
        setAuthStatus('로그인이 만료됐어요. 다시 로그인해 주세요.', 'error');
        return;
      }
      // 서버 연결 실패·기타 오류: 로그인 화면 게이트는 통과시키고 상단 배너로 안내
      authState.mode = 'supabase';
      enterApp();
    } finally {
      authState.verifying = false;
    }
  }

  function handleSignedOut() {
    authState.mode = 'signed_out';
    authState.user = null;
    authState.session = null;
    authState.lastToken = '';
    authState.verifying = false;
    $('app-screen').hidden = true;
    $('auth-screen').hidden = false;
    showAuthBlock('actions');
  }

  function showDenied() {
    authState.mode = 'denied';
    $('app-screen').hidden = true;
    $('auth-screen').hidden = false;
    showAuthBlock('denied');
    var acct = '-';
    if (authState.user) acct = authState.user.email || (authState.user.provider === 'kakao' ? '카카오 계정' : (authState.user.name || '-'));
    if ((!acct || acct === '-') && authState.session && authState.session.user) {
      var su = authState.session.user;
      acct = su.email || (su.user_metadata && (su.user_metadata.email || su.user_metadata.nickname)) || '카카오 계정';
    }
    $('denied-account-value').textContent = acct;
    $('btn-denied-passcode').hidden = !(CFG.PASSCODE_FALLBACK && API_BASE);
  }

  async function initAuth() {
    if (!CFG.REQUIRE_AUTH) {
      authState.mode = 'passcode';
      enterApp();
      return;
    }
    $('auth-screen').hidden = false;
    $('app-screen').hidden = true;
    showAuthBlock('loading');
    if (!CFG.SUPABASE_URL || !CFG.SUPABASE_ANON_KEY || !dynamicImport) {
      showAuthBlock('error');
      $('auth-error-text').textContent = 'config.js 에 SUPABASE_URL · SUPABASE_ANON_KEY 가 비어 있어요. README 의 로그인 설정을 확인해 주세요.';
      return;
    }
    try {
      await loadSupabase();
    } catch (e) {
      showAuthBlock('error');
      $('auth-error-text').textContent = '로그인 라이브러리를 불러오지 못했어요. 인터넷 연결을 확인한 뒤 다시 시도해 주세요.';
      return;
    }
    authClient.auth.onAuthStateChange(function (event, session) {
      setTimeout(function () {
        if (event === 'SIGNED_OUT') { handleSignedOut(); return; }
        if (!session) return;
        if (event === 'SIGNED_IN') {
          if (authState.mode !== 'supabase') handleSession(session);
          else authState.session = session;
          return;
        }
        if (event === 'TOKEN_REFRESHED') { authState.session = session; }
      }, 0);
    });
    try {
      var sessRes = await authClient.auth.getSession();
      var session = sessRes && sessRes.data ? sessRes.data.session : null;
      if (session && session.access_token) {
        await handleSession(session);
      } else {
        authState.mode = 'signed_out';
        showAuthBlock('actions');
        var oerr = readOAuthError();
        if (oerr) setAuthStatus('로그인에 실패했어요: ' + oerr, 'error');
      }
    } catch (e) {
      authState.mode = 'signed_out';
      showAuthBlock('actions');
      setAuthStatus('로그인 상태를 확인하지 못했어요. 다시 시도해 주세요.', 'error');
    }
  }

  function updateUserChip() {
    var chip = $('user-chip');
    if (!chip) return;
    if (authState.mode !== 'supabase' || !authState.user) { chip.hidden = true; return; }
    var u = authState.user;
    var name = u.name || (u.email ? u.email.split('@')[0] : '로그인됨');
    $('user-name').textContent = name;
    $('user-email').textContent = u.email || '';
    $('user-email').hidden = !u.email;
    $('user-avatar').textContent = (name.charAt(0) || '나').toUpperCase();
    var prov = String(u.provider || '').toLowerCase();
    var provLabel = prov === 'google' ? 'Google' : (prov === 'kakao' ? 'Kakao' : '');
    var badge = $('user-provider');
    badge.textContent = provLabel;
    badge.hidden = !provLabel;
    chip.title = u.email || name;
    chip.hidden = false;
  }

  async function logoutToAuthScreen(message) {
    try { if (authClient) await authClient.auth.signOut(); } catch (e) { /* 무시 */ }
    handleSignedOut();
    setAuthStatus(message || '', message ? 'info' : '');
  }

  async function goAuthLost() {
    if (authTransition) return;
    authTransition = true;
    try { if (authClient) await authClient.auth.signOut(); } catch (e) { /* 무시 */ }
    handleSignedOut();
    setAuthStatus('로그인이 만료됐어요. 다시 로그인해 주세요.', 'error');
    authTransition = false;
  }

  function enterApp() {
    var authScreen = $('auth-screen');
    if (authScreen) authScreen.hidden = true;
    $('app-screen').hidden = false;
    updateUserChip();
    renderPasscodeBar();
    refreshHealth();
    updateStartState();
  }

  /* ========================================================================
   *  접속 비밀번호 모달 (로그인 fallback · 비밀번호 모드)
   * ====================================================================== */

  function openPasscodeModal(opts) {
    modalOpts = opts || {};
    $('passcode-modal-title').textContent = modalOpts.title || '접속 비밀번호';
    $('passcode-modal-desc').textContent = modalOpts.desc || 'API 서버가 비밀번호를 요구해요. 한 번 입력하면 이 브라우저에 저장됩니다.';
    $('passcode-modal-input').value = '';
    $('passcode-remember').checked = false;
    $('passcode-modal-error').textContent = modalOpts.message || '';
    $('passcode-modal-save').disabled = false;
    $('passcode-modal').hidden = false;
    setTimeout(function () { try { $('passcode-modal-input').focus(); } catch (e) { /* 무시 */ } }, 30);
  }

  function closePasscodeModal(restore) {
    var opts = modalOpts;
    modalOpts = null;
    $('passcode-modal').hidden = true;
    if (restore && opts && typeof opts.onCancel === 'function') opts.onCancel();
  }

  async function submitPasscodeModal(ev) {
    if (ev && ev.preventDefault) ev.preventDefault();
    var input = $('passcode-modal-input');
    var errEl = $('passcode-modal-error');
    var val = (input.value || '').trim();
    if (!val) { errEl.textContent = '비밀번호를 입력해 주세요.'; try { input.focus(); } catch (e) { /* 무시 */ } return; }
    var saveBtn = $('passcode-modal-save');
    saveBtn.disabled = true;
    errEl.textContent = '';
    var opts = modalOpts || {};
    var result = { ok: true };
    if (typeof opts.verify === 'function') {
      try { result = await opts.verify(val); } catch (e) { result = { ok: false, message: '확인하지 못했어요. 다시 시도해 주세요.' }; }
    }
    saveBtn.disabled = false;
    if (!result || !result.ok) {
      errEl.textContent = (result && result.message) || '비밀번호가 일치하지 않아요.';
      return;
    }
    savePasscode(val, $('passcode-remember').checked);
    var onSaved = opts.onSaved;
    modalOpts = null;
    $('passcode-modal').hidden = true;
    renderPasscodeBar();
    if (typeof onSaved === 'function') onSaved();
  }

  async function verifyPasscodeDirect(val) {
    if (!API_BASE) return { ok: false, message: 'API 서버 주소(config.js API_BASE)가 비어 있어요.' };
    var res;
    try {
      res = await fetchWithTimeout(API_BASE + '/api/me', { method: 'GET', headers: { 'X-Council-Passcode': val }, cache: 'no-store' }, CFG.HEALTH_TIMEOUT_MS || 8000);
    } catch (e) {
      return { ok: false, message: '중계 서버에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.' };
    }
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (res.ok && data && data.ok) {
      if (data.method === 'passcode') return { ok: true };
      return { ok: false, message: '서버에 비밀번호 방식이 설정되어 있지 않아요. Google·카카오 로그인을 이용해 주세요.' };
    }
    if (data && data.error === 'PASSCODE_INVALID') return { ok: false, message: '비밀번호가 일치하지 않아요.' };
    if (data && (data.error === 'PASSCODE_REQUIRED' || data.error === 'AUTH_REQUIRED')) {
      return { ok: false, message: '서버에 비밀번호 방식이 설정되어 있지 않아요. Google·카카오 로그인을 이용해 주세요.' };
    }
    if (data && data.error === 'ACCOUNT_NOT_ALLOWED') return { ok: false, message: '허용되지 않은 계정입니다.' };
    return { ok: false, message: (data && data.message) || ('확인하지 못했어요. (HTTP ' + res.status + ')') };
  }

  function onShowPasscodeFromLogin() {
    openPasscodeModal({
      title: '접속 비밀번호로 들어가기',
      desc: 'Worker 에 설정된 접속 비밀번호를 입력해 주세요. 소셜 로그인 대신 쓰는 보조 수단입니다.',
      verify: verifyPasscodeDirect,
      onSaved: function () {
        authState.mode = 'passcode';
        authState.user = null;
        enterApp();
      }
    });
  }

  function onPasscodeChange() {
    openPasscodeModal({
      title: '접속 비밀번호 변경',
      desc: '새 접속 비밀번호를 입력해 주세요. Cloudflare Worker 의 ACCESS_PASSCODE 와 같아야 합니다.',
      verify: verifyPasscodeDirect,
      onSaved: function () { showToast('접속 비밀번호를 저장했어요.'); renderPasscodeBar(); }
    });
  }

  function onPasscodeLogout() {
    clearPasscode();
    authState.mode = 'signed_out';
    handleSignedOut();
    setAuthStatus('로그아웃했어요.', 'info');
  }

  function renderPasscodeBar() {
    var bar = $('passcode-bar');
    if (!bar) return;
    var show = false;
    var text = '';
    if (authState.mode === 'passcode') {
      if (passcode) { show = true; text = '🔒 접속 비밀번호로 이용 중이에요.'; }
      else if (health.state === 'ok' && health.passcodeRequired) { show = true; text = '🔒 이 서버는 접속 비밀번호를 요구해요. 회의를 시작할 때 입력합니다.'; }
      else if (!CFG.REQUIRE_AUTH) { show = true; text = '접속 비밀번호가 아직 설정되지 않았어요.'; }
    }
    bar.hidden = !show;
    $('passcode-bar-text').textContent = text;
    $('btn-passcode-logout').hidden = !CFG.REQUIRE_AUTH;
  }

  /* ========================================================================
   *  API 호출 (인증 헤더 · 토큰 갱신 · 오류 정리)
   * ====================================================================== */

  async function getAuthHeaders() {
    var h = {};
    // 비밀번호 fallback 모드에서는 소셜 토큰이 남아 있어도 비밀번호만 보냅니다.
    if (authState.mode === 'passcode') {
      if (passcode) h['X-Council-Passcode'] = passcode;
      return h;
    }
    // 방금 OAuth 콜백으로 받은 세션(authState.session)이 있으면 모드와 관계없이 항상 Bearer 를 붙입니다.
    // (handleSession 이 /api/me 를 호출하는 시점에는 아직 모드가 supabase 로 바뀌기 전일 수 있음)
    var token = authState.session && authState.session.access_token ? authState.session.access_token : '';
    if (authClient && (authState.mode === 'supabase' || authState.mode === 'boot' || authState.verifying)) {
      try {
        var res = await authClient.auth.getSession();
        var s = res && res.data ? res.data.session : null;
        if (s && s.access_token) token = s.access_token;
      } catch (e) { /* 위에 캐시된 토큰 사용 */ }
    }
    if (token) {
      h['Authorization'] = 'Bearer ' + token;
      return h;
    }
    if (passcode) h['X-Council-Passcode'] = passcode;
    return h;
  }

  async function tryRefreshSession() {
    if (!authClient) return false;
    try {
      var res = await authClient.auth.refreshSession();
      var s = res && res.data ? res.data.session : null;
      if (s && s.access_token) { authState.session = s; return true; }
    } catch (e) { /* 무시 */ }
    return false;
  }

  async function apiCall(path, opts) {
    opts = opts || {};
    if (!API_BASE) return { ok: false, status: 0, code: 'NO_API_BASE', message: 'API 서버 주소(config.js API_BASE)가 비어 있어요.' };
    var headers = await getAuthHeaders();
    var init = { method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'), headers: headers, cache: 'no-store' };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    if (opts.signal) init.signal = opts.signal;
    var res;
    try {
      res = await fetchWithTimeout(API_BASE + path, init, CFG.REQUEST_TIMEOUT_MS || 55000, opts.signal || null);
    } catch (err) {
      if (err && err.name === 'AbortError') return { ok: false, status: 0, code: 'ABORTED', message: '회의를 중지했어요.' };
      if (err && err.name === 'TimeoutError') return { ok: false, status: 0, code: 'TIMEOUT', message: '응답이 오래 걸려 시간이 초과됐어요. 다시 시도해 주세요.' };
      return { ok: false, status: 0, code: 'NETWORK', message: '중계 서버에 연결하지 못했어요. 인터넷 연결과 Worker 배포 상태를 확인해 주세요.' };
    }
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (res.ok && data && data.ok !== false) return { ok: true, status: res.status, data: data };
    var code = data && data.error ? data.error : ('HTTP_' + res.status);
    var message = data && data.message ? data.message : ('요청을 처리하지 못했어요. (HTTP ' + res.status + ')');
    if (opts.retryOnAuth !== false && authState.mode === 'supabase' && res.status === 401 && (code === 'TOKEN_INVALID' || code === 'AUTH_REQUIRED')) {
      var refreshed = await tryRefreshSession();
      if (refreshed) {
        var again = Object.assign({}, opts, { retryOnAuth: false });
        return apiCall(path, again);
      }
    }
    return { ok: false, status: res.status, code: code, message: message };
  }

  function handleAuthFailure(res, run) {
    if (!res) return false;
    var isToken = res.status === 401 && (res.code === 'TOKEN_INVALID' || res.code === 'AUTH_REQUIRED');
    var isDenied = res.status === 403 && (res.code === 'ACCOUNT_NOT_ALLOWED' || res.code === 'ORIGIN_NOT_ALLOWED');
    var isPass = (res.status === 401 && res.code === 'PASSCODE_REQUIRED') || (res.status === 403 && res.code === 'PASSCODE_INVALID');
    if (!isToken && !isDenied && !isPass) return false;
    if (run) {
      if (run.authPrompted) return true;
      run.authPrompted = true;
      run.aborted = true;
    }
    if (isToken) {
      authState.mode = 'signed_out';
      goAuthLost();
      return true;
    }
    if (isDenied) {
      showDenied();
      return true;
    }
    // 비밀번호 방식
    pendingRestart = run ? { question: run.question, mode: run.mode } : pendingRestart;
    openPasscodeModal({
      title: '접속 비밀번호',
      message: res.message || '',
      desc: '이 회의실은 접속 비밀번호로 보호되고 있어요. 비밀번호를 입력하면 저장하고 회의를 이어서 시작합니다.',
      verify: verifyPasscodeDirect,
      onSaved: function () {
        var pr = pendingRestart;
        pendingRestart = null;
        if (pr) restartWith(pr);
      }
    });
    return true;
  }

  function restartWith(pr) {
    if (!pr) return;
    $('question-input').value = pr.question;
    var radio = document.querySelector('input[name="mode"][value="' + (pr.mode === 'fast' ? 'fast' : 'debate') + '"]');
    if (radio) radio.checked = true;
    if (authState.mode === 'signed_out' || authState.mode === 'denied' || authState.mode === 'boot') {
      authState.mode = 'passcode';
      enterApp();
    }
    syncChips();
    updateStartState();
    startMeeting();
  }

  /* ========================================================================
   *  서버 상태(/health) · 배지 · 배너
   * ====================================================================== */

  async function refreshHealth(opts) {
    opts = opts || {};
    if (!API_BASE) {
      health = { state: 'error', models: {}, error: 'no_base', passcodeRequired: false, modelNames: {}, auth: {} };
      renderHealth();
      return health;
    }
    if (!opts.silent) {
      health.state = 'checking';
      renderHealth();
    }
    try {
      var res = await fetchWithTimeout(API_BASE + '/health', { method: 'GET', cache: 'no-store' }, CFG.HEALTH_TIMEOUT_MS || 8000);
      var data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      if (!res.ok || !data || data.ok !== true) throw new Error('bad_health');
      health = {
        state: 'ok',
        models: data.models || {},
        passcodeRequired: !!data.passcodeRequired,
        modelNames: data.modelNames || {},
        auth: data.auth || {},
        error: ''
      };
    } catch (e) {
      health = {
        state: 'error',
        models: {}, passcodeRequired: false, modelNames: {}, auth: {},
        error: (e && e.name === 'TimeoutError') ? 'timeout' : 'network'
      };
    }
    renderHealth();
    return health;
  }

  function hasAnyModel() {
    return health.state === 'ok' && !!(health.models.gemini || health.models.openai);
  }

  function configuredProvidersFromHealth() {
    if (health.state !== 'ok') return [];
    return PROVIDER_ORDER.filter(function (p) { return !!health.models[p]; });
  }

  function updatePill(node, state, text, title) {
    if (!node) return;
    node.setAttribute('data-state', state);
    var t = node.querySelector('.pill-text');
    if (t) t.textContent = text;
    if (title) node.title = title; else node.removeAttribute('title');
  }

  function renderHealth() {
    var g = health.state === 'ok' && !!health.models.gemini;
    var o = health.state === 'ok' && !!health.models.openai;
    if (health.state === 'ok') {
      updatePill($('pill-gemini'), g ? 'ok' : 'warn', g ? 'Gemini 연결됨' : 'Gemini 키 없음', g ? (health.modelNames.gemini || '') : 'Worker에 GEMINI_API_KEY를 등록해 주세요');
      updatePill($('pill-openai'), o ? 'ok' : 'idle', o ? 'ChatGPT 연결됨' : 'ChatGPT 키 대기 중', o ? (health.modelNames.openai || '') : 'Worker에 OPENAI_API_KEY를 추가하면 바로 켜집니다');
    } else if (health.state === 'error') {
      updatePill($('pill-gemini'), 'error', '서버 확인 불가', '중계 서버에 연결할 수 없어요');
      updatePill($('pill-openai'), 'error', '서버 확인 불가', '중계 서버에 연결할 수 없어요');
    } else {
      updatePill($('pill-gemini'), 'checking', 'Gemini 확인 중…', '');
      updatePill($('pill-openai'), 'checking', 'ChatGPT 확인 중…', '');
    }
    renderServerBanner();
    renderSoloBanner();
    updateModeText();
    renderPasscodeBar();
    updateStartState();
  }

  function setBanner(node, tone, title, desc, actionLabel, actionFn) {
    node.textContent = '';
    node.className = 'banner banner-' + tone;
    var icon = el('span', 'banner-icon', tone === 'info' ? 'i' : '!');
    icon.setAttribute('aria-hidden', 'true');
    var body = el('div', 'banner-body');
    body.appendChild(el('strong', 'banner-title', title));
    if (desc) body.appendChild(el('p', 'banner-desc', desc));
    node.appendChild(icon);
    node.appendChild(body);
    if (actionLabel && actionFn) {
      var b = el('button', 'btn-secondary btn-compact banner-action', actionLabel);
      b.type = 'button';
      b.addEventListener('click', actionFn);
      node.appendChild(b);
    }
    node.hidden = false;
  }

  function renderServerBanner() {
    var banner = $('server-banner');
    if (!banner) return;
    if (health.state === 'checking' || health.state === 'idle') { banner.hidden = true; return; }
    if (health.state === 'error') {
      setBanner(banner, 'error', '중계 서버에 연결할 수 없어요',
        'API 서버(config.js의 API_BASE)가 아직 배포되지 않았거나 인터넷이 끊겼어요. Cloudflare Worker를 배포한 뒤 다시 확인해 주세요.',
        '다시 확인', function () { refreshHealth(); });
      return;
    }
    if (!hasAnyModel()) {
      setBanner(banner, 'error', '서버에 AI 키가 아직 없어요',
        'Cloudflare Worker Secret에 GEMINI_API_KEY(와 나중에 OPENAI_API_KEY)를 등록해 주세요.',
        '다시 확인', function () { refreshHealth(); });
      return;
    }
    if (CFG.REQUIRE_AUTH && health.auth && health.auth.supabase === false) {
      setBanner(banner, 'warn', '로그인 검증이 서버에 아직 설정되지 않았어요',
        'Worker에 SUPABASE_URL · SUPABASE_ANON_KEY · ALLOWED_EMAILS · ALLOWED_PROVIDER_IDS 를 등록하면 로그인한 허용 계정만 호출할 수 있어요.',
        '다시 확인', function () { refreshHealth(); });
      return;
    }
    banner.hidden = true;
  }

  function renderSoloBanner() {
    var solo = $('solo-banner');
    if (!solo) return;
    if (health.state !== 'ok') { solo.hidden = true; return; }
    var g = !!health.models.gemini;
    var o = !!health.models.openai;
    if (g && !o) {
      solo.textContent = '';
      solo.appendChild(el('strong', 'banner-title', '지금은 Gemini만 연결돼 있어요.'));
      solo.appendChild(document.createTextNode(' 2라운드에서는 Gemini가 1라운드 답을 스스로 비판·보완하는 ‘자기 교차 검토’로 진행하고, 최종 정리도 Gemini가 맡습니다. Worker Secret에 OPENAI_API_KEY를 추가하면 코드 수정 없이 ChatGPT와 교차 토론으로 바뀝니다.'));
      solo.hidden = false;
    } else if (!g && o) {
      solo.textContent = '';
      solo.appendChild(el('strong', 'banner-title', '지금은 ChatGPT만 연결돼 있어요.'));
      solo.appendChild(document.createTextNode(' 2라운드에서는 ChatGPT가 다른 관점으로 스스로 비판·보완하는 ‘자기 교차 검토’로 진행합니다. Worker Secret에 GEMINI_API_KEY를 추가하면 코드 수정 없이 Gemini와 교차 토론으로 바뀝니다.'));
      solo.hidden = false;
    } else {
      solo.hidden = true;
    }
  }

  function updateModeText() {
    var desc = $('mode-debate-desc');
    if (!desc) return;
    var g = health.state === 'ok' && !!health.models.gemini;
    var o = health.state === 'ok' && !!health.models.openai;
    if (g && o) desc.textContent = '각자 답변 → 서로 반박·보완 → 최종 종합 (기본)';
    else if (g && !o) desc.textContent = 'Gemini 답변 → 자기 반박·보완 → 최종 종합 (ChatGPT 키 대기 중)';
    else if (!g && o) desc.textContent = 'ChatGPT 답변 → 자기 반박·보완 → 최종 종합 (Gemini 키 대기 중)';
    else desc.textContent = '각자 답변 → 서로 반박·보완 → 최종 종합 (기본)';
  }

  function currentMode() {
    var r = document.querySelector('input[name="mode"]:checked');
    return r && r.value === 'fast' ? 'fast' : 'debate';
  }

  function updateStartState() {
    var btn = $('btn-start');
    var hint = $('setup-hint');
    if (!btn || !hint) return;
    var q = ($('question-input').value || '').trim();
    var mode = currentMode();
    if (current.running || current.starting) {
      btn.disabled = true;
      hint.textContent = current.starting ? '서버 상태를 확인하고 있어요…' : '회의가 진행 중이에요…';
      return;
    }
    btn.disabled = !(health.state === 'ok' && hasAnyModel() && q.length > 0);
    if (health.state === 'checking' || health.state === 'idle') { hint.textContent = '서버 상태를 확인하고 있어요…'; return; }
    if (health.state === 'error') { hint.textContent = '중계 서버에 연결되면 회의를 시작할 수 있어요.'; return; }
    if (!hasAnyModel()) { hint.textContent = '서버에 AI 키를 등록하면 시작할 수 있어요.'; return; }
    if (!q) { hint.textContent = '안건을 입력하거나 추천 안건을 눌러 주세요.'; return; }
    var duo = !!(health.models.gemini && health.models.openai);
    if (mode === 'debate') {
      hint.textContent = duo
        ? '두 AI가 각자 답한 뒤 서로 검토하고 최종 정리까지 진행합니다 — 모델 호출 약 5회.'
        : PROVIDERS[configuredProvidersFromHealth()[0]].label + '가 답한 뒤 스스로 검토하고 최종 정리까지 진행합니다 — 모델 호출 약 3회.';
    } else {
      hint.textContent = duo
        ? '두 AI의 답변만 받아 나란히 비교합니다 — 모델 호출 2회.'
        : '답변 1개만 받아 빠르게 확인합니다 — 모델 호출 1회.';
    }
  }

  function syncChips() {
    var v = ($('question-input').value || '').trim();
    Array.prototype.slice.call(document.querySelectorAll('.chip')).forEach(function (chip) {
      var idx = Number(chip.getAttribute('data-chip'));
      if (v && AGENDA_CHIPS[idx] === v) chip.classList.add('is-picked');
      else chip.classList.remove('is-picked');
    });
  }

  /* ========================================================================
   *  답변 카드
   * ====================================================================== */

  function appendInline(parent, text) {
    var parts = String(text).split(/(\*\*[^*]+\*\*)/g);
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part) continue;
      if (/^\*\*[^*]+\*\*$/.test(part)) {
        parent.appendChild(el('strong', null, part.slice(2, -2)));
      } else {
        parent.appendChild(document.createTextNode(part));
      }
    }
  }

  function setRichText(container, text) {
    container.textContent = '';
    var lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var trimmed = line.replace(/^\s+/, '');
      var isHeading = /^#{1,4}\s+/.test(trimmed);
      var span = el('span', isHeading ? 'md-h' : 'md-line');
      appendInline(span, isHeading ? trimmed.replace(/^#{1,4}\s+/, '') : line);
      container.appendChild(span);
      if (!isHeading && i < lines.length - 1) container.appendChild(document.createTextNode('\n'));
    }
  }

  function createSeatCard(provider, opts) {
    opts = opts || {};
    var p = PROVIDERS[provider];
    var root = el('article', 'msg-card provider-' + provider);
    root.setAttribute('data-state', 'waiting');

    var card = { provider: provider, root: root, state: 'waiting', text: '', timer: null, startedAt: 0 };

    var head = el('header', 'msg-head');
    var av = el('span', 'avatar', p.monogram);
    av.setAttribute('aria-hidden', 'true');
    var idBox = el('div', 'msg-id');
    var nameEl = el('h4', 'msg-name');
    nameEl.appendChild(el('span', 'model-name', p.label));
    if (opts.lensLabel) nameEl.appendChild(el('span', 'lens-label', ' · ' + opts.lensLabel));
    nameEl.appendChild(el('span', 'vendor', p.vendor));
    var roleEl = el('p', 'role', opts.roleText || p.role);
    idBox.appendChild(nameEl);
    idBox.appendChild(roleEl);

    var badge = el('span', 'state-badge');
    var badgeSpin = el('span', 'badge-spinner');
    badgeSpin.hidden = true;
    badgeSpin.setAttribute('aria-hidden', 'true');
    var badgeText = el('span', 'badge-text', '대기');
    badge.appendChild(badgeSpin);
    badge.appendChild(badgeText);

    head.appendChild(av);
    head.appendChild(idBox);
    head.appendChild(badge);

    var meta = el('div', 'msg-meta');
    meta.hidden = true;
    var body = el('div', 'msg-body is-placeholder');
    var foot = el('footer', 'msg-foot');
    foot.hidden = true;
    var copyBtn = el('button', 'btn-mini', '답변 복사');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', function () {
      copyText(card.text).then(function (ok) {
        showToast(ok ? p.label + ' 답변을 복사했어요.' : '복사가 막혀 있어요. 회의록 저장을 이용해 주세요.');
      });
    });
    foot.appendChild(copyBtn);

    root.appendChild(head);
    root.appendChild(body);
    root.appendChild(meta);
    root.appendChild(foot);

    card._badgeText = badgeText;
    card._badgeSpin = badgeSpin;
    card._body = body;
    card._meta = meta;
    card._foot = foot;
    card._nameEl = nameEl;
    card._roleEl = roleEl;

    card.stopTimer = function () {
      if (card.timer) { clearInterval(card.timer); card.timer = null; }
    };
    card.setBadge = function (state, text) {
      card.state = state;
      root.setAttribute('data-state', state);
      badgeText.textContent = text;
      badgeSpin.hidden = state !== 'active';
    };
    card.setWaiting = function (text) {
      card.stopTimer();
      card.text = '';
      card.setBadge('waiting', '대기');
      body.className = 'msg-body is-placeholder';
      body.textContent = text || '아직 차례가 아니에요.';
      meta.hidden = true; meta.textContent = '';
      foot.hidden = true;
    };
    card.setActive = function (text) {
      card.stopTimer();
      card.startedAt = Date.now();
      card.setBadge('active', '생각 중');
      body.className = 'msg-body is-placeholder';
      body.textContent = '';
      var sp = el('span', 'spinner');
      sp.setAttribute('aria-hidden', 'true');
      var label = el('span', 'active-label', (text || '답변을 쓰고 있어요') + ' · ');
      var elapsed = el('span', 'elapsed', '0.0초');
      body.appendChild(sp);
      body.appendChild(document.createTextNode(' '));
      body.appendChild(label);
      body.appendChild(elapsed);
      meta.hidden = true; meta.textContent = '';
      foot.hidden = true;
      card.timer = setInterval(function () {
        elapsed.textContent = fmtSec(Date.now() - card.startedAt);
      }, 100);
    };
    card.setDone = function (data) {
      card.stopTimer();
      card.text = data.text || '';
      card.setBadge('done', '완료');
      body.className = 'msg-body';
      setRichText(body, card.text);
      meta.textContent = '';
      if (data.model) meta.appendChild(el('span', 'meta-chip meta-model', data.model));
      if (typeof data.ms === 'number') meta.appendChild(el('span', 'meta-chip', fmtSec(data.ms)));
      if (data.usage && data.usage.totalTokens) meta.appendChild(el('span', 'meta-chip', fmtNum(data.usage.totalTokens) + ' 토큰'));
      if (data.truncated) meta.appendChild(el('span', 'meta-chip meta-warn', '길이 제한에 닿아 일부 생략'));
      meta.hidden = false;
      foot.hidden = false;
    };
    card.setError = function (code, message) {
      card.stopTimer();
      card.text = '';
      card.setBadge('error', '오류');
      body.className = 'msg-body';
      body.textContent = '';
      body.appendChild(el('p', 'error-title', '답변을 받지 못했어요'));
      body.appendChild(el('p', 'error-msg', message || '알 수 없는 오류가 났어요.'));
      meta.hidden = true; meta.textContent = '';
      foot.hidden = true;
    };
    card.setAbsent = function (title, desc) {
      card.stopTimer();
      card.text = '';
      card.setBadge('absent', '키 대기 중');
      body.className = 'msg-body is-placeholder';
      body.textContent = '';
      if (title) body.appendChild(el('p', 'absent-title', title));
      if (desc) body.appendChild(el('p', 'absent-desc', desc));
      meta.hidden = true; meta.textContent = '';
      foot.hidden = true;
      root.setAttribute('aria-label', p.label + ' 자리 — 키 대기 중');
    };
    card.setSkipped = function (text) {
      card.stopTimer();
      card.text = '';
      card.setBadge('skipped', '건너뜀');
      body.className = 'msg-body is-placeholder';
      body.textContent = text || '이 단계는 진행하지 않았어요.';
      meta.hidden = true; meta.textContent = '';
      foot.hidden = true;
    };
    card.setStopped = function () {
      card.stopTimer();
      card.text = '';
      card.setBadge('skipped', '중지');
      body.className = 'msg-body is-placeholder';
      body.textContent = '중지했어요.';
      meta.hidden = true; meta.textContent = '';
      foot.hidden = true;
    };
    return card;
  }

  function createFinalCard(provider, note) {
    var p = PROVIDERS[provider];
    var card = createSeatCard(provider, {
      roleText: '정리자 · ' + p.label + (note ? ' (' + note + ')' : '') + ' — 합의점·쟁점·추천 실행안·확인 필요 사항을 한 장으로 정리합니다.'
    });
    card.root.classList.add('final-card');
    var nameEl = card._nameEl;
    nameEl.textContent = '';
    nameEl.appendChild(el('span', 'model-name', '최종 종합 결론'));
    nameEl.appendChild(el('span', 'lens-label', ' · ' + p.label + ' 정리'));
    return card;
  }

  /* ========================================================================
   *  회의 진행 UI
   * ====================================================================== */

  function setStep(key, state) {
    var node = $('step-' + key);
    if (!node) return;
    node.setAttribute('data-state', state);
    var icon = node.querySelector('.step-icon');
    if (!icon) return;
    if (state === 'active') {
      icon.textContent = '';
      var sp = el('span', 'spinner spinner-sm');
      sp.setAttribute('aria-hidden', 'true');
      icon.appendChild(sp);
    } else if (state === 'done') {
      icon.textContent = '✓';
    } else if (state === 'error') {
      icon.textContent = '!';
    } else if (state === 'skipped') {
      icon.textContent = '–';
    } else {
      icon.textContent = key === 'r1' ? '1' : (key === 'r2' ? '2' : '3');
    }
  }

  function applyRound2Labels(soloNow) {
    $('round2-title').textContent = soloNow ? '2라운드 · 자기 교차 검토' : '2라운드 · 교차 검증';
    $('round2-note').textContent = soloNow
      ? '1라운드 답을 다른 관점으로 스스로 비판·보완합니다'
      : '상대 답변을 읽고 반박·보완합니다';
    $('step-r2-name').textContent = soloNow ? '2라운드 · 자기 교차 검토' : '2라운드 · 교차 검증';
  }

  function updateStepNames(solo, label) {
    $('round1-title').textContent = solo ? '1라운드 · 답변' : '1라운드 · 각자 답변';
    $('step-r1-name').textContent = solo ? '1라운드 · ' + label + ' 답변' : '1라운드 · 각자 답변';
    applyRound2Labels(solo);
    $('step-final-name').textContent = '최종 종합';
  }

  function buildRound1Grid(run) {
    var grid = $('round1-grid');
    grid.textContent = '';
    run.cards.r1 = {};
    PROVIDER_ORDER.forEach(function (p) {
      var configured = run.configured.indexOf(p) !== -1;
      var card = createSeatCard(p);
      run.cards.r1[p] = card;
      grid.appendChild(card.root);
      if (configured) {
        card.setWaiting('곧 답변을 시작해요.');
      } else {
        card.setAbsent(PROVIDERS[p].label + ' 키 대기 중', p === 'openai'
          ? 'OpenAI API 키가 아직 Worker에 등록되지 않았어요. Worker Secret에 OPENAI_API_KEY를 추가하면 이 자리에서 ChatGPT가 합류합니다.'
          : 'Gemini API 키가 아직 Worker에 등록되지 않았어요. Cloudflare Secret에 GEMINI_API_KEY를 추가해 주세요.');
      }
    });
  }

  function buildRound2Grid(run, soloNow, r1Ok) {
    var grid = $('round2-grid');
    grid.textContent = '';
    run.cards.r2 = {};
    applyRound2Labels(soloNow);
    PROVIDER_ORDER.forEach(function (p) {
      var card;
      if (r1Ok.indexOf(p) !== -1) {
        if (soloNow) {
          var lens = SELF_REVIEW[p].lensText;
          card = createSeatCard(p, {
            lensLabel: '자기 교차 검토',
            roleText: '1라운드 답을 떼어 놓고 ' + lens + '으로 스스로 비판·보완합니다.'
          });
          card.setWaiting('곧 검토를 시작해요.');
        } else {
          var other = r1Ok.filter(function (q) { return q !== p; })[0];
          card = createSeatCard(p, {
            lensLabel: PROVIDERS[other].label + ' 답변 검토',
            roleText: PROVIDERS[other].label + '의 1라운드 답변을 읽고 동의·반박·보완할 점을 짚습니다.'
          });
          card.setWaiting('곧 검토를 시작해요.');
        }
      } else if (run.configured.indexOf(p) !== -1) {
        card = createSeatCard(p);
        card.setSkipped('1라운드에서 답변을 받지 못해 2라운드를 건너뛰었어요.');
      } else {
        card = createSeatCard(p);
        card.setAbsent(PROVIDERS[p].label + ' 키 대기 중', '키가 등록되면 여기서 상대 답변을 검토합니다.');
      }
      run.cards.r2[p] = card;
      grid.appendChild(card.root);
    });
  }

  function buildFinalPlaceholder(run, text) {
    var grid = $('final-grid');
    grid.textContent = '';
    var card = createSeatCard('gemini', { lensLabel: '정리자', roleText: '최종 종합을 만들지 못했어요.' });
    card.root.classList.add('final-card');
    card.setSkipped(text);
    grid.appendChild(card.root);
    run.cards.final = card;
    $('final-note').textContent = '';
  }

  function callChat(run, payload) {
    var controller = null;
    if (typeof AbortController === 'function') {
      controller = new AbortController();
      run.controllers.push(controller);
    }
    return apiCall('/api/chat', { method: 'POST', body: payload, signal: controller ? controller.signal : null }).then(function (res) {
      if (!res.ok && run === current) {
        var handled = handleAuthFailure(res, run);
        if (handled) res.authHandled = true;
      }
      return res;
    });
  }

  async function doRound1(run, p, soloStart) {
    var card = run.cards.r1[p];
    if (!card) return;
    if (run.aborted) { card.setStopped(); return; }
    card.setActive('1라운드 답변을 쓰고 있어요');
    var prompt = r1UserPrompt(p, run.question, soloStart);
    var res = await callChat(run, {
      provider: p,
      messages: [{ role: 'user', content: prompt }],
      system: PROVIDERS[p].system,
      temperature: 0.7,
      maxTokens: 900
    });
    if (run !== current) return;
    if (res.ok) {
      run.results.r1[p] = {
        ok: true, provider: p, text: res.data.text, model: res.data.model,
        usage: res.data.usage, ms: res.data.ms, truncated: res.data.truncated
      };
      card.setDone(run.results.r1[p]);
    } else {
      run.results.r1[p] = { ok: false, provider: p, error: res.code, message: res.message };
      if (res.code === 'ABORTED') card.setStopped(); else card.setError(res.code, res.message);
      if (!res.authHandled) run.hadError = true;
    }
  }

  async function doRound2(run, p, r1Ok, soloNow) {
    var card = run.cards.r2[p];
    if (!card) return;
    if (run.aborted) { card.setStopped(); return; }
    card.setActive(soloNow ? '스스로 비판·보완하고 있어요' : '상대 답변을 검토하고 있어요');
    var own = run.results.r1[p];
    var messages;
    var system;
    if (soloNow) {
      messages = [
        { role: 'user', content: r1UserPrompt(p, run.question, true) },
        { role: 'assistant', content: own.text },
        { role: 'user', content: selfReviewUserPrompt(run.question, own.text, p) }
      ];
      system = SELF_REVIEW[p].system;
    } else {
      var other = r1Ok.filter(function (q) { return q !== p; })[0];
      var otherText = run.results.r1[other].text;
      messages = [
        { role: 'user', content: r1UserPrompt(p, run.question, false) },
        { role: 'assistant', content: own.text },
        { role: 'user', content: r2UserPrompt(p, run.question, other, otherText) }
      ];
      system = PROVIDERS[p].system;
    }
    var res = await callChat(run, { provider: p, messages: messages, system: system, temperature: 0.7, maxTokens: 900 });
    if (run !== current) return;
    if (res.ok) {
      run.results.r2[p] = {
        ok: true, provider: p, text: res.data.text, model: res.data.model,
        usage: res.data.usage, ms: res.data.ms, truncated: res.data.truncated
      };
      card.setDone(run.results.r2[p]);
    } else {
      run.results.r2[p] = { ok: false, provider: p, error: res.code, message: res.message };
      if (res.code === 'ABORTED') card.setStopped(); else card.setError(res.code, res.message);
      if (!res.authHandled) run.hadError = true;
    }
  }

  async function doFinal(run, r1Ok, r2Ok, soloNow) {
    var order = [];
    if (r1Ok.indexOf('openai') !== -1) order.push('openai');
    if (r1Ok.indexOf('gemini') !== -1) order.push('gemini');
    var entries = [];
    r1Ok.forEach(function (p) {
      entries.push({ title: PROVIDERS[p].label + ' 1라운드', text: run.results.r1[p].text });
    });
    r2Ok.forEach(function (p) {
      var title;
      if (soloNow) {
        title = PROVIDERS[p].label + ' 2라운드 (자기 교차 검토)';
      } else {
        var other = r1Ok.filter(function (q) { return q !== p; })[0];
        title = PROVIDERS[p].label + ' 2라운드 (' + PROVIDERS[other].label + ' 답변 검토)';
      }
      entries.push({ title: title, text: run.results.r2[p].text });
    });
    var prompt = finalUserPrompt(run.question, entries, soloNow);
    var grid = $('final-grid');
    var lastErr = null;
    for (var i = 0; i < order.length; i++) {
      var sp = order[i];
      var note = i > 0 ? (PROVIDERS[order[0]].label + ' 대신 ' + PROVIDERS[sp].label + '가 정리') : '';
      var fcard = createFinalCard(sp, note);
      grid.textContent = '';
      grid.appendChild(fcard.root);
      run.cards.final = fcard;
      if (run.aborted) { fcard.setStopped(); return; }
      fcard.setActive('회의록을 정리하고 있어요');
      var res = await callChat(run, {
        provider: sp,
        messages: [{ role: 'user', content: prompt }],
        system: SYNTH_SYSTEM,
        temperature: 0.5,
        maxTokens: 1200
      });
      if (run !== current) return;
      if (res.ok) {
        run.results.final = {
          ok: true, provider: sp, text: res.data.text, model: res.data.model,
          usage: res.data.usage, ms: res.data.ms, truncated: res.data.truncated
        };
        fcard.setDone(run.results.final);
        $('final-note').textContent = '정리자: ' + PROVIDERS[sp].label + (note ? ' (' + note + ')' : '');
        return;
      }
      if (res.code === 'ABORTED') { fcard.setStopped(); return; }
      if (res.authHandled) { fcard.setStopped(); return; }
      lastErr = res;
      run.hadError = true;
      fcard.setError(res.code, res.message);
    }
    run.results.final = { ok: false, error: lastErr ? lastErr.code : 'ERROR', message: lastErr ? lastErr.message : '최종 종합을 만들지 못했어요.' };
  }

  async function executeRun(run) {
    try {
      setStep('r1', 'active');
      $('round1').hidden = false;
      var r1Providers = run.configured.slice();
      var soloStart = r1Providers.length === 1;
      await Promise.all(r1Providers.map(function (p) { return doRound1(run, p, soloStart); }));
      if (run !== current) return;
      var r1Ok = r1Providers.filter(function (p) { return run.results.r1[p] && run.results.r1[p].ok; });
      if (run.aborted) return;
      setStep('r1', r1Ok.length ? 'done' : 'error');
      run.r1Ok = r1Ok;

      if (!r1Ok.length) {
        run.hadError = true;
        setStep('r2', 'skipped');
        setStep('final', 'skipped');
        if (run.mode === 'debate') {
          buildRound2Grid(run, true, []);
          $('round2').hidden = false;
          run.cards.r2 = {};
          $('round2-grid').textContent = '';
          PROVIDER_ORDER.forEach(function (p) {
            var c = createSeatCard(p);
            c.setSkipped('1라운드 응답이 없어 2라운드를 진행하지 않았어요.');
            run.cards.r2[p] = c;
            $('round2-grid').appendChild(c.root);
          });
          buildFinalPlaceholder(run, '1라운드 응답이 없어 최종 종합을 만들지 못했어요. 위 오류 안내를 확인한 뒤 다시 시도해 주세요.');
          $('round-final').hidden = false;
        }
        return;
      }

      if (run.mode === 'fast') {
        setStep('r2', 'skipped');
        setStep('final', 'skipped');
        return;
      }

      var soloNow = r1Ok.length < 2;
      buildRound2Grid(run, soloNow, r1Ok);
      $('round2').hidden = false;
      setStep('r2', 'active');
      var r2Providers = soloNow ? [r1Ok[0]] : r1Ok;
      await Promise.all(r2Providers.map(function (p) { return doRound2(run, p, r1Ok, soloNow); }));
      if (run !== current) return;
      var r2Ok = r2Providers.filter(function (p) { return run.results.r2[p] && run.results.r2[p].ok; });
      if (run.aborted) return;
      setStep('r2', r2Ok.length ? 'done' : 'error');

      $('round-final').hidden = false;
      if (!r2Ok.length) {
        run.hadError = true;
        setStep('final', 'skipped');
        buildFinalPlaceholder(run, '2라운드 응답이 없어 최종 종합을 만들지 못했어요. 위 오류 안내를 확인한 뒤 다시 시도해 주세요.');
        return;
      }

      setStep('final', 'active');
      await doFinal(run, r1Ok, r2Ok, soloNow);
      if (run !== current) return;
      if (run.aborted) return;
      setStep('final', run.results.final && run.results.final.ok ? 'done' : 'error');
    } catch (err) {
      run.hadError = true;
      try { console.error('[ai-council] run error:', err && err.message ? err.message : String(err)); } catch (e) { /* 무시 */ }
    } finally {
      if (run === current) finishRun(run);
    }
  }

  function markLeftoverCards(run) {
    var i, p;
    for (i = 0; i < PROVIDER_ORDER.length; i++) {
      p = PROVIDER_ORDER[i];
      var c1 = run.cards.r1[p];
      if (c1 && c1.state === 'waiting') c1.setSkipped(run.aborted ? '중지되어 진행하지 않았어요.' : '진행하지 않았어요.');
      if (c1 && c1.state === 'active') c1.setStopped();
      var c2 = run.cards.r2[p];
      if (c2 && c2.state === 'waiting') c2.setSkipped(run.aborted ? '중지되어 진행하지 않았어요.' : '진행하지 않았어요.');
      if (c2 && c2.state === 'active') c2.setStopped();
    }
    var cf = run.cards.final;
    if (cf) {
      if (cf.state === 'waiting') cf.setSkipped(run.aborted ? '중지되어 진행하지 않았어요.' : '진행하지 않았어요.');
      if (cf.state === 'active') cf.setStopped();
    }
    var keys = ['r1', 'r2', 'final'];
    for (i = 0; i < keys.length; i++) {
      var node = $('step-' + keys[i]);
      if (node && node.getAttribute('data-state') === 'active') setStep(keys[i], 'skipped');
    }
  }

  function finishRun(run) {
    if (run !== current) return;
    run.running = false;
    run.starting = false;
    setRunning(false);
    markLeftoverCards(run);
    var r1OkCount = PROVIDER_ORDER.filter(function (p) { return run.results.r1[p] && run.results.r1[p].ok; }).length;
    run.duoActual = r1OkCount >= 2;
    var hasAnyText = r1OkCount > 0 || !!(run.results.final && run.results.final.ok);
    var showBar = hasAnyText || run.hadError || run.aborted;
    $('export-bar').hidden = !showBar;
    $('btn-copy-all').hidden = !hasAnyText;
    $('btn-download-md').hidden = !hasAnyText;
    $('btn-download-txt').hidden = !hasAnyText;
    $('btn-retry').hidden = !(run.hadError || run.aborted);
    var appVisible = $('app-screen') && !$('app-screen').hidden;
    if (appVisible) {
      if (run.aborted && !run.authPrompted) showToast('회의를 중지했어요.');
      else if (!run.aborted && run.hadError) showToast('일부 단계에 문제가 있었어요. 안내를 확인해 주세요.');
      else if (hasAnyText && !run.aborted) showToast('회의가 끝났어요. 회의록을 복사하거나 저장해 보세요.');
    }
    updateStartState();
    if (hasAnyText && !run.aborted) {
      try { $('export-bar').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) { /* 무시 */ }
    }
  }

  function setRunning(on) {
    var startBtn = $('btn-start');
    var stopBtn = $('btn-stop');
    if (startBtn) startBtn.hidden = !!on;
    if (stopBtn) stopBtn.hidden = !on;
    if (startBtn) startBtn.disabled = !!on;
    updateStartState();
  }

  async function startMeeting() {
    if (current.running || current.starting) return;
    var q = ($('question-input').value || '').trim();
    if (!q) { showToast('회의 안건을 먼저 입력해 주세요.'); try { $('question-input').focus(); } catch (e) { /* 무시 */ } return; }
    if (q.length > MAX_QUESTION) { showToast('안건은 1500자 이내로 입력해 주세요.'); return; }
    current.starting = true;
    updateStartState();
    var h = await refreshHealth({ silent: true });
    if (h.state !== 'ok') {
      current.starting = false;
      updateStartState();
      showToast('중계 서버에 연결할 수 없어요. 잠시 후 다시 시도해 주세요.');
      return;
    }
    var configured = PROVIDER_ORDER.filter(function (p) { return h.models && h.models[p]; });
    if (!configured.length) {
      current.starting = false;
      updateStartState();
      showToast('서버에 등록된 AI 키가 아직 없어요.');
      return;
    }
    var mode = currentMode();
    current.starting = false;
    launchRun(q, mode, configured);
  }

  function launchRun(q, mode, configured) {
    var nextId = (current && current.runId ? current.runId : 0) + 1;
    current = {
      runId: nextId, running: true, starting: false, aborted: false, authPrompted: false,
      question: q, mode: mode, configured: configured.slice(),
      cards: { r1: {}, r2: {}, final: null },
      results: { r1: {}, r2: {}, final: null },
      controllers: [], hadError: false, duoActual: false
    };
    var run = current;
    var solo = configured.length === 1;
    $('how-card').hidden = true;
    $('meeting').hidden = false;
    $('meeting-question').textContent = q;
    var duoStart = configured.length >= 2;
    if (mode === 'debate') {
      $('meeting-mode').textContent = duoStart ? '2라운드 교차 검증 · Gemini × ChatGPT' : '2라운드 자기 교차 검토 · ' + PROVIDERS[configured[0]].label + ' 단독';
      if (!duoStart) $('meeting-mode').textContent += ' (ChatGPT 키 대기 중)';
    } else {
      $('meeting-mode').textContent = duoStart ? '1라운드 빠른 비교 · Gemini × ChatGPT' : '1라운드 빠른 비교 · ' + PROVIDERS[configured[0]].label;
    }
    $('round1').hidden = false;
    $('round2').hidden = true;
    $('round-final').hidden = true;
    $('round2-grid').textContent = '';
    $('final-grid').textContent = '';
    $('final-note').textContent = '';
    $('export-bar').hidden = true;
    setStep('r1', 'waiting');
    setStep('r2', 'waiting');
    setStep('final', 'waiting');
    updateStepNames(solo, PROVIDERS[configured[0]].label);
    buildRound1Grid(run);
    setRunning(true);
    try { $('meeting').scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { /* 무시 */ }
    executeRun(run);
  }

  function stopMeeting() {
    if (!current.running) return;
    current.aborted = true;
    var list = current.controllers.slice();
    for (var i = 0; i < list.length; i++) {
      try { list[i].abort(); } catch (e) { /* 무시 */ }
    }
    showToast('회의를 중지하고 있어요…');
  }

  function onNewMeeting() {
    if (current.running) return;
    $('meeting').hidden = true;
    $('how-card').hidden = false;
    $('question-input').value = '';
    $('round1-grid').textContent = '';
    $('round2-grid').textContent = '';
    $('final-grid').textContent = '';
    $('export-bar').hidden = true;
    current.results = { r1: {}, r2: {}, final: null };
    current.cards = { r1: {}, r2: {}, final: null };
    current.hadError = false;
    current.aborted = false;
    current.question = '';
    syncChips();
    updateStartState();
    try { $('question-input').focus(); } catch (e) { /* 무시 */ }
  }

  /* ========================================================================
   *  회의록 내보내기
   * ====================================================================== */

  function describeRunMode(run) {
    var r1ok = PROVIDER_ORDER.filter(function (p) { return run.results.r1[p] && run.results.r1[p].ok; });
    var duo = r1ok.length >= 2;
    if (run.mode === 'fast') {
      var names = r1ok.map(function (p) { return PROVIDERS[p].label; });
      if (!names.length) names = run.configured.map(function (p) { return PROVIDERS[p].label; });
      return '1라운드 빠른 비교 · ' + names.join(' × ') + (duo ? '' : ' 단독');
    }
    if (duo) return '2라운드 교차 검증 · Gemini × ChatGPT';
    var who = r1ok.length ? PROVIDERS[r1ok[0]].label : (run.configured.length ? PROVIDERS[run.configured[0]].label : '');
    return '2라운드 자기 교차 검토 · ' + who + ' 단독';
  }

  function buildTranscript(run, format) {
    var md = format !== 'txt';
    var L = [];
    var now = new Date();
    L.push(md ? '# AI 회의실 회의록' : 'AI 회의실 회의록');
    L.push('');
    L.push('- 일시: ' + formatDateTime(now));
    L.push('- 안건: ' + run.question);
    L.push('- 진행 방식: ' + describeRunMode(run));
    L.push('- 연결된 모델: ' + run.configured.map(function (p) { return PROVIDERS[p].label; }).join(', '));

    function pushAnswer(res, title) {
      L.push('');
      if (res && res.ok) {
        var meta = [];
        if (res.model) meta.push(res.model);
        if (typeof res.ms === 'number') meta.push(fmtSec(res.ms));
        if (res.usage && res.usage.totalTokens) meta.push(fmtNum(res.usage.totalTokens) + ' 토큰');
        var suffix = meta.length ? ' (' + meta.join(' · ') + ')' : '';
        L.push(md ? ('### ' + title + suffix) : ('■ ' + title + suffix));
        L.push(res.text || '');
        if (res.truncated) L.push('(길이 제한에 닿아 일부 생략됨)');
      } else {
        L.push(md ? ('### ' + title + ' — 응답 없음') : ('■ ' + title + ' — 응답 없음'));
        L.push('사유: ' + (res && res.message ? res.message : '응답을 받지 못했어요.'));
      }
    }

    L.push('');
    L.push(md ? ('## 1라운드 · ' + (run.duoActual ? '각자 답변' : '답변')) : ('[1라운드 · ' + (run.duoActual ? '각자 답변' : '답변') + ']'));
    var anyR1 = false;
    PROVIDER_ORDER.forEach(function (p) {
      var res = run.results.r1[p];
      if (res) { anyR1 = true; pushAnswer(res, PROVIDERS[p].label + ' 1라운드'); }
    });
    if (!anyR1) { L.push(''); L.push('(1라운드 응답이 없어요.)'); }

    if (run.mode === 'debate') {
      var r1Ok = PROVIDER_ORDER.filter(function (p) { return run.results.r1[p] && run.results.r1[p].ok; });
      var duo = r1Ok.length >= 2;
      L.push('');
      L.push(md ? ('## 2라운드 · ' + (duo ? '교차 검증' : '자기 교차 검토')) : ('[2라운드 · ' + (duo ? '교차 검증' : '자기 교차 검토') + ']'));
      if (r1Ok.length) {
        r1Ok.forEach(function (p) {
          var res = run.results.r2[p];
          if (!res) return;
          var title;
          if (duo) {
            var other = r1Ok.filter(function (q) { return q !== p; })[0];
            title = PROVIDERS[p].label + ' — ' + PROVIDERS[other].label + ' 답변 검토';
          } else {
            title = PROVIDERS[p].label + ' — 자기 교차 검토';
          }
          pushAnswer(res, title);
        });
      } else {
        L.push('');
        L.push('(1라운드 응답이 없어 2라운드를 진행하지 않았어요.)');
      }

      L.push('');
      L.push(md ? '## 최종 종합 결론' : '[최종 종합 결론]');
      var f = run.results.final;
      if (f && f.ok) {
        var fmeta = [];
        if (f.model) fmeta.push(f.model);
        if (typeof f.ms === 'number') fmeta.push(fmtSec(f.ms));
        if (f.usage && f.usage.totalTokens) fmeta.push(fmtNum(f.usage.totalTokens) + ' 토큰');
        var line = '정리자: ' + PROVIDERS[f.provider].label + (fmeta.length ? ' (' + fmeta.join(' · ') + ')' : '');
        L.push(md ? ('_' + line + '_') : line);
        L.push('');
        L.push(f.text || '');
      } else {
        L.push('');
        L.push('사유: ' + (f && f.message ? f.message : '최종 종합을 만들지 못했어요.'));
      }
    }

    L.push('');
    L.push('---');
    L.push('생성: AI 회의실 MVP · https://daeyongchoi.github.io/ai-council-mvp/');
    return L.join('\n');
  }

  function onCopyAll() {
    if (!current || !current.question) return;
    var text = buildTranscript(current, 'md');
    copyText(text).then(function (ok) {
      showToast(ok ? '회의록 전체를 복사했어요.' : '복사가 막혀 있어요. .txt 저장을 눌러 주세요.');
    });
  }

  function onDownload(format) {
    if (!current || !current.question) return;
    var text = buildTranscript(current, format);
    var name = 'ai-council-' + formatStamp(new Date()) + '.' + (format === 'txt' ? 'txt' : 'md');
    var ok = downloadFile(name, text, format === 'txt' ? 'text/plain' : 'text/markdown');
    showToast(ok ? name + ' 파일을 저장했어요.' : '파일 저장을 시작하지 못했어요.');
  }

  /* ========================================================================
   *  이벤트 · 시작
   * ====================================================================== */

  function bindEvents() {
    $('btn-theme').addEventListener('click', toggleTheme);

    $('btn-google').addEventListener('click', function () { signInWithProvider('google'); });
    $('btn-kakao').addEventListener('click', function () { signInWithProvider('kakao'); });
    $('btn-show-passcode').addEventListener('click', onShowPasscodeFromLogin);
    $('btn-denied-switch').addEventListener('click', function () { logoutToAuthScreen('다른 계정으로 로그인해 주세요.'); });
    $('btn-denied-passcode').addEventListener('click', onShowPasscodeFromLogin);
    $('btn-auth-retry').addEventListener('click', function () { initAuth(); });
    $('btn-logout').addEventListener('click', function () { logoutToAuthScreen('로그아웃했어요.'); });

    $('btn-passcode-change').addEventListener('click', onPasscodeChange);
    $('btn-passcode-logout').addEventListener('click', onPasscodeLogout);

    $('passcode-modal-form').addEventListener('submit', submitPasscodeModal);
    $('passcode-modal-cancel').addEventListener('click', function () { closePasscodeModal(false); });
    $('passcode-modal').addEventListener('click', function (ev) {
      if (ev.target === $('passcode-modal')) closePasscodeModal(false);
    });

    $('question-input').addEventListener('input', function () { syncChips(); updateStartState(); });
    $('question-input').addEventListener('keydown', function (ev) {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
        ev.preventDefault();
        startMeeting();
      }
    });

    Array.prototype.slice.call(document.querySelectorAll('.chip')).forEach(function (chip) {
      chip.addEventListener('click', function () {
        var idx = Number(chip.getAttribute('data-chip'));
        $('question-input').value = AGENDA_CHIPS[idx] || '';
        syncChips();
        updateStartState();
        try { $('question-input').focus(); } catch (e) { /* 무시 */ }
      });
    });
    Array.prototype.slice.call(document.querySelectorAll('input[name="mode"]')).forEach(function (r) {
      r.addEventListener('change', function () { updateStartState(); });
    });

    $('btn-start').addEventListener('click', startMeeting);
    $('btn-stop').addEventListener('click', stopMeeting);
    $('btn-copy-all').addEventListener('click', onCopyAll);
    $('btn-download-md').addEventListener('click', function () { onDownload('md'); });
    $('btn-download-txt').addEventListener('click', function () { onDownload('txt'); });
    $('btn-retry').addEventListener('click', function () { startMeeting(); });
    $('btn-new-meeting').addEventListener('click', onNewMeeting);

    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && $('passcode-modal') && !$('passcode-modal').hidden) closePasscodeModal(false);
    });
    window.addEventListener('online', function () {
      if ($('app-screen') && !$('app-screen').hidden) refreshHealth({ silent: true });
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && $('app-screen') && !$('app-screen').hidden && !current.running) refreshHealth({ silent: true });
    });
  }

  function init() {
    initTheme();
    bindEvents();
    passcode = loadPasscode();
    renderHealth();
    initAuth().catch(function (e) {
      try { console.error('[ai-council] auth init error:', e && e.message ? e.message : String(e)); } catch (e2) { /* 무시 */ }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

})();
