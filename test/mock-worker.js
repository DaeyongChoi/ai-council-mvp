/* 테스트 미리보기 전용 모의 Worker (test/preview.html 전용 — 실제 서비스 아님) */
(function () {
  'use strict';
  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  var params = new URLSearchParams(window.location.search);
  var scenario = params.get('scenario') || 'solo';
  var BASE = window.location.origin + window.location.pathname.replace(/[^/]*$/, '') + 'mock-api';
  var callCount = 0;

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function json(status, obj) {
    return new Response(JSON.stringify(obj), { status: status, headers: { 'Content-Type': 'application/json' } });
  }

  window.fetch = async function (url, init) {
    url = String(url);
    init = init || {};
    if (url.indexOf(BASE) !== 0) return realFetch(url, init);
    var path = url.slice(BASE.length);
    var headers = init.headers || {};
    var pass = headers['X-Council-Passcode'] || '';

    if (scenario === 'offline') throw new TypeError('Failed to fetch');

    if (path === '/health') {
      await sleep(120);
      if (scenario === 'nokey') {
        return json(200, { ok: true, models: { gemini: false, openai: false }, passcodeRequired: false, modelNames: {}, auth: { supabase: true, passcode: false, allowlist: true } });
      }
      if (scenario === 'duo' || scenario === 'error') {
        return json(200, { ok: true, models: { gemini: true, openai: true }, passcodeRequired: false, modelNames: { gemini: 'gemini-2.5-flash', openai: 'gpt-4o-mini' }, auth: { supabase: true, passcode: false, allowlist: true } });
      }
      if (scenario === 'passcode') {
        return json(200, { ok: true, models: { gemini: true, openai: false }, passcodeRequired: true, modelNames: { gemini: 'gemini-2.5-flash', openai: 'gpt-4o-mini' }, auth: { supabase: false, passcode: true, allowlist: false } });
      }
      return json(200, { ok: true, models: { gemini: true, openai: false }, passcodeRequired: false, modelNames: { gemini: 'gemini-2.5-flash', openai: 'gpt-4o-mini' }, auth: { supabase: true, passcode: false, allowlist: true } });
    }

    if (path === '/api/me') {
      if (scenario === 'passcode' && pass !== 'demo123') {
        return json(401, { ok: false, error: 'PASSCODE_REQUIRED', message: '접속 비밀번호가 필요해요.' });
      }
      return json(200, { ok: true, method: scenario === 'passcode' ? 'passcode' : 'open', user: null });
    }

    if (path === '/api/chat') {
      if (scenario === 'passcode' && pass !== 'demo123') {
        return json(401, { ok: false, error: 'PASSCODE_REQUIRED', message: '접속 비밀번호가 필요해요. 화면의 비밀번호 입력창에 비밀번호를 넣어 주세요.' });
      }
      var body = {};
      try { body = JSON.parse(init.body); } catch (e) { body = {}; }
      var p = body.provider;
      var sys = body.system || '';
      callCount += 1;
      await sleep(900);
      if (scenario === 'error' && p === 'openai') {
        return json(402, { ok: false, error: 'AI_QUOTA', message: 'OpenAI API 크레딧이 부족해요. OpenAI Platform 에서 크레딧을 충전하면 바로 다시 작동해요.' });
      }
      var text;
      if (sys.indexOf('정리자') !== -1) {
        text = '## 최종 결론\n세 가지 활동을 3차시로 나누면 좋습니다.\n\n## 합의한 점\n- 쉬운 말과 사례가 중요합니다.\n- 참여 활동이 필요합니다.\n\n## 맞선 쟁점\n- 이론과 실습의 비중\n\n## 추천 실행안\n1. 사례 카드로 시작\n2. 짝 활동\n3. 한 줄 다짐\n\n## 확인이 필요한 것\n- 수강생 수와 기자재 **확인 필요**';
      } else if (sys.indexOf('2라운드 검토자') !== -1) {
        text = '1라운드 답을 다른 관점으로 다시 보았습니다.\n- **과한 주장**: 3차시에 모든 윤리를 다루겠다는 부분은 과합니다.\n- **빠진 조건**: 기자재와 수강생 수 **확인 필요**\n- **반대 우려**: 추상적인 이론은 지루해질 수 있습니다.\n- **실행 순서**: ① 사례 카드 ② 짝 토의 ③ 한 줄 다짐';
      } else if (sys.indexOf('교차 검증') !== -1 || sys.indexOf('2라운드') !== -1) {
        text = p === 'gemini'
          ? '상대 답변을 검토했습니다.\n- **동의**: 사례 중심이 좋습니다.\n- **반박**: 실행 순서가 빠져 있습니다.\n- **채택**: 체크리스트 아이디어.'
          : '논리적으로 보완합니다.\n- **동의**: 쉬운 말이 먼저입니다.\n- **주의**: 시간 배분 계획이 필요합니다.\n- **실행**: 1단계로 사례 카드부터.';
      } else {
        text = p === 'gemini'
          ? '핵심 결론: 3차시는 "AI와 함께 지키는 약속"으로 잡으면 좋습니다.\n- 쉬운 사례 3개\n- 짝 활동\n- 한 줄 다짐\n**확인 필요**: 수강생 수'
          : '핵심 결론: 3차시는 실습 중심으로 30분 이내로 설계합니다.\n- 도입 사례\n- 위험 점검\n- 실행 순서 3개\n**확인 필요**: 기자재';
      }
      return json(200, {
        ok: true,
        provider: p,
        model: p === 'gemini' ? 'gemini-2.5-flash' : 'gpt-4o-mini',
        text: text,
        truncated: false,
        usage: { promptTokens: 120, outputTokens: 240, totalTokens: 360 + callCount },
        ms: 900
      });
    }
    return json(404, { ok: false, error: 'NOT_FOUND', message: '없는 주소예요.' });
  };
})();
