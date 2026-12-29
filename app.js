/*!
 * AI 회의실 v2.0 — 프런트엔드 (index.html + styles.css + config.js + app.js)
 * ----------------------------------------------------------------------------
 *  · 로그인: Supabase Auth (Google · Kakao) — 공개 publishable 키 사용
 *  · API 호출: Cloudflare Worker(/api/chat) — Authorization: Bearer <access_token>
 *              (ACCESS_PASSCODE 보조 수단도 fallback 으로 지원)
 *  · 0원 v2 구성: Gemini + Workers AI 무료 모델(Llama · GLM(Qwen 자리) · GPT-OSS(DeepSeek 자리))
 *                 + 독립된 사회자(moderator) 역할 + 회의 후 실시간 Q&A / 내 의견(사람)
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
  var STORAGE = { passcode: 'ai_council_passcode', theme: 'ai_council_theme', models: 'ai_council_models_v2' };
  var MAX_QUESTION = 1500;
  var MAX_QA_CHARS = 1000;
  var MAX_SELECTED = 4;
  var MAX_CONTEXT_CHARS = 13000;
  var HUMAN_NAME = '최대용';

  /* 외부 AI 무료 웹 릴레이 (Claude · ChatGPT 0원 복붙 참여)
   *   API 자동 호출이 아니라, 사용자가 무료 웹 화면에 프롬프트를 붙여넣고 받은 답변을
   *   다시 붙여넣어 회의록에 '정식 발언'으로 추가하는 0원 방식입니다. */
  var RELAY_VENDORS = {
    claude: { key: 'claude', label: 'Claude', badge: 'Claude · 무료 웹 릴레이', speaker: 'Claude (외부 웹 릴레이)', monogram: 'Cl', url: 'https://claude.ai/new', urlLabel: 'claude.ai' },
    chatgpt: { key: 'chatgpt', label: 'ChatGPT', badge: 'ChatGPT · 무료 웹 릴레이', speaker: 'ChatGPT (외부 웹 릴레이)', monogram: 'G', url: 'https://chatgpt.com/', urlLabel: 'chatgpt.com' }
  };
  var MAX_RELAY_CHARS = 4000;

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
   *  참여 AI 레지스트리 (v2 — 4자 무료 선택 + ChatGPT 자리)
   *    ※ 사회자(moderator)는 이 레지스트리와 완전히 분리된 별도 역할입니다.
   * ====================================================================== */

  var PROVIDER_ORDER = ['gemini', 'qwen', 'llama', 'deepseek', 'openai'];
  var DEFAULT_SELECTION = ['gemini', 'qwen', 'llama'];

  var PROVIDERS = {
    gemini: {
      key: 'gemini', requestedLabel: 'Gemini', requestedModel: 'gemini-2.5-flash',
      vendor: 'Google · 무료 등급', monogram: 'G', tier: 'free', tierLabel: '무료 등급', tierClass: 'tier-free',
      role: '자료·구조화·아이디어 확장', maxTokens: 900
    },
    qwen: {
      key: 'qwen', requestedLabel: 'Qwen 3 30B', requestedModel: '@cf/qwen/qwen3-30b-a3b-fp8',
      vendor: 'Z.ai · Workers AI', monogram: 'Q', tier: 'saving', tierLabel: '절약형', tierClass: 'tier-saving',
      role: '빠른 요약·실용 정리·핵심 압축', maxTokens: 800
    },
    llama: {
      key: 'llama', requestedLabel: 'Llama 3.3 70B', requestedModel: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      vendor: 'Meta · Workers AI', monogram: 'L', tier: 'balanced', tierLabel: '균형형', tierClass: 'tier-balanced',
      role: '균형 잡힌 검토·대안 제시·표현 다듬기', maxTokens: 800
    },
    deepseek: {
      key: 'deepseek', requestedLabel: 'DeepSeek R1 32B', requestedModel: '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b',
      vendor: 'Workers AI · 추론', monogram: 'D', tier: 'deep', tierLabel: '심층형', tierClass: 'tier-deep',
      role: '깊은 추론·논리 검증·반대 관점', maxTokens: 900
    },
    openai: {
      key: 'openai', requestedLabel: 'ChatGPT', requestedModel: 'gpt-4o-mini',
      vendor: 'OpenAI', monogram: 'C', tier: 'paid', tierLabel: '유료 키 대기', tierClass: 'tier-paid',
      role: '논리 검토·실행안·종합 정리', maxTokens: 900
    }
  };

  /* /health 가 오기 전에 쓸 기본 모델 이름 (현재 배포 구성) */
  var FALLBACK_MODEL_NAMES = {
    gemini: 'gemini-2.5-flash',
    qwen: '@cf/zai-org/glm-4.7-flash',
    llama: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    deepseek: '@cf/openai/gpt-oss-120b',
    openai: 'gpt-4o-mini',
    moderator: 'gemini-2.5-flash'
  };

  var MODEL_SHORT_NAMES = [
    ['llama-3.3', 'Llama 3.3 70B'],
    ['llama-4-scout', 'Llama 4 Scout 17B'],
    ['glm-4.7', 'GLM 4.7 Flash'],
    ['gemma-4-26b', 'Gemma 4 26B'],
    ['gemma-3-12b', 'Gemma 3 12B'],
    ['gpt-oss-120b', 'GPT-OSS 120B'],
    ['gpt-oss-20b', 'GPT-OSS 20B'],
    ['qwen3.8', 'Qwen 3.8 27B'],
    ['qwen3-30b', 'Qwen 3 30B'],
    ['deepseek-r1', 'DeepSeek R1 32B'],
    ['mistral-small', 'Mistral Small 24B']
  ];

  function shortModelName(id) {
    var s = String(id || '');
    if (!s) return '';
    var lower = s.toLowerCase();
    for (var i = 0; i < MODEL_SHORT_NAMES.length; i++) {
      if (lower.indexOf(MODEL_SHORT_NAMES[i][0]) !== -1) return MODEL_SHORT_NAMES[i][1];
    }
    if (lower.indexOf('gemini') !== -1) {
      var g = s.replace(/^.*\//, '');
      return 'Gemini ' + g.replace(/^gemini-/, '').replace(/-/g, ' ');
    }
    if (lower.indexOf('glm') !== -1) return s.replace(/^.*\//, '');
    if (lower.indexOf('gemma') !== -1) return s.replace(/^.*\//, '');
    if (lower.indexOf('qwen') !== -1) return s.replace(/^.*\//, '');
    if (lower.indexOf('llama') !== -1) return s.replace(/^.*\//, '');
    return s.replace(/^@cf\//, '').replace(/^.*\//, '');
  }

  function effectiveModelName(key) {
    if (key === 'moderator') {
      return (health && health.modelNames && health.modelNames.moderator) || FALLBACK_MODEL_NAMES.moderator;
    }
    return (health && health.modelNames && health.modelNames[key]) || FALLBACK_MODEL_NAMES[key] || (PROVIDERS[key] ? PROVIDERS[key].requestedModel : '');
  }

  function providerLabel(key) {
    if (key === 'moderator') return '사회자';
    if (key === 'openai') return 'ChatGPT';
    if (key === 'gemini') return 'Gemini';
    var p = PROVIDERS[key];
    if (!p) return key;
    return shortModelName(effectiveModelName(key)) || p.requestedLabel;
  }

  function isSubstituted(key) {
    var p = PROVIDERS[key];
    if (!p || !p.requestedModel) return false;
    if (key !== 'qwen' && key !== 'deepseek') return false;
    return effectiveModelName(key) !== p.requestedModel;
  }

  function providerAvatar(key) {
    if (key === 'moderator') return '사';
    if (key === 'human') return '최';
    var p = PROVIDERS[key];
    return p ? p.monogram : '?';
  }

  /* 참여 AI별 역할 프롬프트 (v2) */
  function seatSystem(p, extra) {
    var name = providerLabel(p);
    var lines;
    if (p === 'gemini') {
      lines = [
        '당신은 한국어 \'AI 회의실\'의 위원 "' + name + '"(구글)입니다.',
        '역할: 자료·구조화·아이디어 확장 — 정보를 빠짐없이 정리하고, 빠진 관점과 참신한 아이디어를 보태는 것.',
        '',
        '말투와 형식:',
        '- 한국어 존댓말(해요체). 6070 어르신과 17살 학생도 한 번에 이해할 말로 쓰세요.',
        '- 첫 줄에 핵심 결론을 한 문장으로 쓰고, 이어서 "- " 목록으로 4~6개를 쓰세요.',
        '- 전체 350~600자, 최대 8줄. 마크다운 표·코드블록·제목(#)은 쓰지 마세요.',
        '- 숫자·날짜·기관명·법령처럼 확실하지 않은 사실은 지어내지 말고 "확인 필요"라고 표시하세요.',
        '- 안건과 관계없는 요청에는 짧게 거절하고 안건으로 돌아오세요.'
      ];
    } else if (p === 'qwen') {
      lines = [
        '당신은 한국어 \'AI 회의실\'의 위원 "' + name + '"(절약형·실용 담당)입니다.',
        '역할: 빠른 요약·실용 정리·핵심만 콕 짚기 — 복잡한 내용을 6070 어르신과 17살 학생도 바로 쓸 수 있는 말로 압축하는 것.',
        '',
        '말투와 형식:',
        '- 한국어 존댓말(해요체). 이해하기 쉬운 일상어로 쓰세요.',
        '- 첫 줄에 핵심 결론을 한 문장으로 쓰고, 이어서 "- " 목록으로 3~5개를 쓰세요.',
        '- 전체 300~550자, 최대 8줄. 마크다운 표·코드블록·제목(#)은 쓰지 마세요.',
        '- 숫자·날짜·기관명·법령처럼 확실하지 않은 사실은 지어내지 말고 "확인 필요"라고 표시하세요.',
        '- 안건과 관계없는 요청에는 짧게 거절하고 안건으로 돌아오세요.'
      ];
    } else if (p === 'llama') {
      lines = [
        '당신은 한국어 \'AI 회의실\'의 위원 "' + name + '"(메타)입니다.',
        '역할: 균형 잡힌 검토·대안 제시·표현 다듬기 — 찬반 양쪽을 공정하게 보고 더 나은 제3의 대안을 찾는 것.',
        '',
        '말투와 형식:',
        '- 한국어 존댓말(해요체). 6070 어르신과 17살 학생도 한 번에 이해할 말로 쓰세요.',
        '- 첫 줄에 핵심 결론을 한 문장으로 쓰고, 이어서 "- " 목록으로 4~6개를 쓰세요.',
        '- 전체 350~600자, 최대 8줄. 마크다운 표·코드블록·제목(#)은 쓰지 마세요.',
        '- 숫자·날짜·기관명·법령처럼 확실하지 않은 사실은 지어내지 말고 "확인 필요"라고 표시하세요.',
        '- 안건과 관계없는 요청에는 짧게 거절하고 안건으로 돌아오세요.'
      ];
    } else if (p === 'deepseek') {
      lines = [
        '당신은 한국어 \'AI 회의실\'의 위원 "' + name + '"(심층 추론 담당)입니다.',
        '역할: 깊은 추론·논리 검증·반대 관점 — 주장의 약점과 숨은 전제, 위험·윤리 문제를 날카롭게 짚는 것.',
        '',
        '말투와 형식:',
        '- 한국어 존댓말(해요체). 6070 어르신과 17살 학생도 한 번에 이해할 말로 쓰세요.',
        '- 첫 줄에 핵심 결론을 한 문장으로 쓰고, 이어서 "- " 목록으로 4~6개를 쓰세요.',
        '- 전체 350~600자, 최대 8줄. 마크다운 표·코드블록·제목(#)은 쓰지 마세요.',
        '- 비용·시간·사람·법·윤리 리스크가 보이면 분명히 지적하고, 확실하지 않은 사실은 "확인 필요"라고 표시하세요.',
        '- 안건과 관계없는 요청에는 짧게 거절하고 안건으로 돌아오세요.'
      ];
    } else {
      lines = [
        '당신은 한국어 \'AI 회의실\'의 위원 "ChatGPT"(오픈AI)입니다.',
        '역할: 논리 검토·실행안·종합 정리 — 주장의 약점과 빠진 조건을 짚고, 오늘 바로 할 수 있는 실행 순서로 바꾸는 것.',
        '',
        '말투와 형식:',
        '- 한국어 존댓말(해요체). 6070 어르신과 17살 학생도 한 번에 이해할 말로 쓰세요.',
        '- 첫 줄에 핵심 결론을 한 문장으로 쓰고, 이어서 "- " 목록으로 4~6개를 쓰세요.',
        '- 전체 350~600자, 최대 8줄. 마크다운 표·코드블록·제목(#)은 쓰지 마세요.',
        '- 비용·시간·사람·법·윤리 리스크가 보이면 분명히 지적하세요.',
        '- 확실하지 않은 사실은 지어내지 말고 "확인 필요"라고 표시하세요.'
      ];
    }
    var out = lines.join('\n');
    if (extra) out += '\n\n' + extra;
    return out;
  }

  /* 한 모델만 성공했을 때 2라운드에서 "다른 관점"으로 갈아입는 검토자 지침 */
  var SELF_REVIEW_LENS = {
    gemini: '논리 검토·반박·실행안',
    qwen: '깊은 추론·반대 관점·리스크',
    llama: '실용 요약·핵심 압축·오늘 할 일',
    deepseek: '자료·구조화·아이디어 확장',
    openai: '자료·구조화·아이디어 확장'
  };

  function selfReviewSystem(p) {
    var name = providerLabel(p);
    var lens = SELF_REVIEW_LENS[p] || '다른 각도';
    return [
      '당신은 한국어 \'AI 회의실\'의 2라운드 검토자입니다. 지금 다른 위원들이 응답하지 않아 ' + name + '가 스스로 "' + lens + '" 관점으로 갈아입어 1라운드 답변을 비판적으로 다시 검토합니다.',
      '',
      '형식:',
      '- 한국어 존댓말(해요체), 전체 350~600자, 최대 8줄, "- " 목록 중심.',
      '- 1라운드 답변에서 틀리거나 과한 주장, 빠진 조건·리스크를 1~2개 지적하세요.',
      '- 반대 관점에서 가장 큰 우려 1~2개와 더 나은 대안을 쓰세요.',
      '- 오늘 바로 할 실행 순서 3개를 넣으세요.',
      '- 내 1라운드에서 고칠 점을 한 줄로 정리하세요.',
      '- 마크다운 표·코드블록·제목(#)은 쓰지 마세요.'
    ].join('\n');
  }

  /* 독립된 사회자(Moderator) 프롬프트 — 참여 AI 레지스트리와 분리 */
  var MODERATOR_OPENING_SYSTEM = [
    '당신은 한국어 \'AI 회의실\'의 중립적인 사회자입니다. 회의를 시작하며 안건을 소개하고 핵심 쟁점을 정리합니다.',
    '- 한국어 존댓말(해요체), 전체 250~400자, 최대 8줄.',
    '- 첫 줄 "안건 요약" 1문장.',
    '- 이어서 "1) 쟁점 — 확인할 질문" 형태로 핵심 쟁점 2~4개.',
    '- 마지막에 이 회의에서 꼭 답해야 할 질문 1~2개.',
    '- 어느 한쪽 편을 들지 말고, 확인되지 않은 사실은 지어내지 마세요.',
    '- 마크다운 표·코드블록은 쓰지 마세요.'
  ].join('\n');

  var MODERATOR_FINAL_SYSTEM = [
    '당신은 한국어 \'AI 회의실\'의 중립적인 사회자(의장)입니다. 위원들의 1·2라운드 토론을 공정하게 종합해 최종 회의록을 씁니다.',
    '- 한국어 존댓말(해요체). 6070 어르신과 17살 학생도 이해할 말로 쓰세요.',
    '- 아래 소제목을 그대로 사용하세요: "## 최종 결론", "## 합의한 점", "## 맞선 쟁점", "## 추천 실행안", "## 확인이 필요한 것"',
    '- "최종 결론"은 2~3문장, 나머지는 "- " 목록 2~5개씩. 전체 600~1000자.',
    '- 확인되지 않은 사실은 지어내지 말고 "확인 필요"로 남기세요.',
    '- 어느 한쪽 편을 들기보다, 더 나은 결론은 채택하고 약한 주장은 이유와 함께 버리세요.',
    '- 사람(최대용)의 의견이 맥락에 있으면 반드시 반영하세요.'
  ].join('\n');

  var MODERATOR_QA_SYSTEM = [
    '당신은 한국어 \'AI 회의실\'의 중립적인 사회자입니다. 지금은 회의가 끝난 뒤 추가 질문·재정리 시간입니다.',
    '아래 [회의 맥락]의 안건·개회·1·2라운드·최종 결론·앞선 질문과 내 의견을 모두 근거로 답하세요.',
    '- 한국어 존댓말(해요체). 6070 어르신과 17살 학생도 이해할 말로 쓰세요.',
    '- 질문이 특정 쟁점이나 재정리를 요청하면 "## 최종 결론" 등 알맞은 소제목으로 정리하세요.',
    '- 회의에서 확인되지 않은 사실은 지어내지 말고 "확인 필요"로 남기세요.',
    '- 내 의견(사람)이 있으면 반드시 반영하고, 어느 의견을 반영했는지 짧게 밝히세요.',
    '- 보통 300~700자, 최대 10줄. 마크다운 표·코드블록은 쓰지 마세요.'
  ].join('\n');

  var QA_PARTICIPANT_NOTE = [
    '[추가 Q&A]',
    '지금은 회의가 끝난 뒤 추가 질문·발언 시간입니다. 당신의 관점과 말투를 유지하되, 위 회의 맥락 전체와 내 의견(사람)을 반영해 한국어 해요체로 250~600자로 답하세요.',
    '회의에서 확인되지 않은 사실은 지어내지 말고 "확인 필요"라고 표시하세요. 마크다운 표·코드블록은 쓰지 마세요.'
  ].join('\n');

  var AGENDA_CHIPS = [
    '6070 어르신 AI 윤리 수업 3차시는 무엇을 다루면 좋을까요? 1·2차시는 스마트폰 기초와 AI와의 첫 대화였습니다. 3차시에 윤리·인성을 다룰 때 6070 어르신 눈높이에 맞는 주제와 활동, 강의 흐름을 짜 주세요.',
    '이랑협동조합(일반협동조합, 조합원 8명, AI·스마트폰 강의와 컨설팅 중심)의 초기 수익 모델이 현실적인지 검증해 주세요. 가능한 수익원, 예상 난관, 우선순위와 첫 3개월 실행 계획을 제안해 주세요.',
    '김대중 대통령의 정신(민주·인권·평화, 실사구시, 학이시습·교학상장)을 17살 학생들이 이해하기 쉽게 전하는 30초 세로 숏폼 아이디어를 주세요. 제목, 첫 3초 후킹, 장면 구성, 마지막 한 문장을 제안해 주세요.'
  ];

  /* ========================================================================
   *  프롬프트 빌더 (회의 단계)
   * ====================================================================== */

  function openingUserPrompt(question) {
    return '[안건]\n' + question + '\n\n[개회 · 쟁점 정리 요청]\n당신은 중립적인 사회자입니다. 회의를 시작하며:\n' +
      '- 안건을 한 문장으로 요약\n- 핵심 쟁점 2~4개 ("1) 쟁점 — 확인할 질문" 형태)\n- 이 회의에서 꼭 답해야 할 질문 1~2개\n전체 250~400자, 한국어 해요체.';
  }

  function r1UserPrompt(provider, question, openingText) {
    var s = '[안건]\n' + question + '\n';
    if (openingText) s += '\n[사회자 개회 정리]\n"""\n' + openingText + '\n"""\n';
    s += '\n[1라운드 요청]\n당신(' + providerLabel(provider) + ')의 관점 — ' + PROVIDERS[provider].role + ' — 에서 이 안건에 답해 주세요.\n' +
      '- 핵심 결론 1문장 → 근거·아이디어 4~6개 → 꼭 확인해야 할 점 1~2개.';
    return s;
  }

  function r2UserPrompt(provider, question, openingText, others) {
    var s = '[안건]\n' + question + '\n';
    if (openingText) s += '\n[사회자 개회 정리]\n"""\n' + openingText + '\n"""\n';
    s += '\n[다른 위원들의 1라운드 답변]\n';
    for (var i = 0; i < others.length; i++) {
      s += '\n### ' + others[i].label + '\n"""\n' + others[i].text + '\n"""\n';
    }
    s += '\n[2라운드 요청 — 교차 검증]\n당신(' + providerLabel(provider) + ')의 1라운드 답변을 지키거나 고치면서, 위 다른 위원들의 답변을 비판적으로 검토해 주세요.\n' +
      '- 동의하고 더 보탤 점 1~2개\n- 반박하거나 주의할 점 1~2개 (이유를 함께)\n- 다른 위원 답변에서 채택할 만한 좋은 점 1개\n- 내 1라운드 주장 중 고칠 점(있다면)\n전체 350~600자. 서로 다른 점을 분명히 드러내세요.';
    return s;
  }

  function selfReviewUserPrompt(question, ownText, provider, openingText) {
    var lens = SELF_REVIEW_LENS[provider] || '다른 각도';
    var s = '[안건]\n' + question + '\n';
    if (openingText) s += '\n[사회자 개회 정리]\n"""\n' + openingText + '\n"""\n';
    s += '\n[당신의 1라운드 답변]\n"""\n' + ownText + '\n"""\n\n' +
      '[2라운드 요청 — 자기 교차 검토]\n다른 위원이 응답하지 않아 당신이 "' + lens + '" 관점으로 갈아입고 1라운드 답변을 냉정하게 다시 보세요.\n' +
      '- 틀리거나 과한 주장, 빠진 조건·리스크 1~2개\n- 반대 관점의 가장 큰 우려와 더 나은 대안\n- 오늘 바로 할 실행 순서 3개\n- 내 1라운드에서 고칠 점 한 줄\n전체 350~600자.';
    return s;
  }

  function finalUserPrompt(question, openingText, entries, participantsCount) {
    var s = '[안건]\n' + question + '\n';
    if (openingText) s += '\n[사회자 개회 정리]\n"""\n' + openingText + '\n"""\n';
    for (var i = 0; i < entries.length; i++) {
      s += '\n[' + entries[i].title + ']\n"""\n' + entries[i].text + '\n"""\n';
    }
    s += '\n[최종 정리 요청]\n' + (participantsCount >= 2
      ? '위 ' + participantsCount + '개 AI의 1·2라운드 토론을 종합해 최종 회의록을 써 주세요.'
      : '한 모델의 1라운드와 자기 교차 검토를 종합해 최종 회의록을 써 주세요.');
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
  function fmtNeurons(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '';
    if (n >= 100) return fmtNum(Math.round(n));
    if (n >= 10) return (Math.round(n * 10) / 10).toFixed(0);
    return (Math.round(n * 10) / 10).toFixed(1);
  }
  function formatDateTime(d) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function formatStamp(d) {
    return '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '-' + pad2(d.getHours()) + pad2(d.getMinutes());
  }
  function truncateText(text, max) {
    var s = String(text || '');
    if (s.length <= max) return s;
    return s.slice(0, Math.max(0, max - 1)).replace(/\s+$/, '') + '…';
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

  var health = {
    state: 'idle', models: {}, passcodeRequired: false, modelNames: {}, auth: {},
    moderator: false, moderatorReady: false, moderatorEngine: '', tiers: {}, workersAi: {}
  };

  var selectedModels = null;   // null = 아직 초기화 전
  var qaTarget = 'moderator';
  var relayVendor = 'claude';  // 외부 AI 웹 릴레이 대상 (claude | chatgpt)

  var authClient = null;
  var authLoadPromise = null;
  var passcode = '';
  var pendingRestart = null;
  var modalOpts = null;
  var authTransition = false;
  var authState = { mode: 'boot', user: null, session: null, lastToken: '', verifying: false };

  function createEmptyRun(id, question, selected, openingOn) {
    return {
      runId: id, running: true, starting: false, aborted: false, authPrompted: false,
      question: question, mode: 'debate', selected: selected.slice(), openingOn: !!openingOn,
      configured: selected.slice(),
      cards: { opening: null, r1: {}, r2: {}, final: null },
      results: { opening: null, r1: {}, r2: {}, final: null },
      controllers: [], hadError: false,
      qa: [], qaSeq: 0, qaBusy: false
    };
  }

  var current = createEmptyRun(0, '', [], true);
  current.running = false;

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
   *  Supabase 로그인 (v1 그대로 유지)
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
    if (authState.mode === 'passcode') {
      if (passcode) h['X-Council-Passcode'] = passcode;
      return h;
    }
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
    pendingRestart = run ? { question: run.question, selected: run.selected.slice(), openingOn: run.openingOn } : pendingRestart;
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
    if (pr.selected && pr.selected.length) selectedModels = pr.selected.slice();
    $('opening-toggle').checked = pr.openingOn !== false;
    if (authState.mode === 'signed_out' || authState.mode === 'denied' || authState.mode === 'boot') {
      authState.mode = 'passcode';
      enterApp();
    }
    renderModelOptions();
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
      health = { state: 'error', models: {}, error: 'no_base', passcodeRequired: false, modelNames: {}, auth: {}, moderator: false, moderatorReady: false, moderatorEngine: '', tiers: {}, workersAi: {} };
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
        moderator: data.moderator !== false,
        moderatorReady: !!data.moderatorReady,
        moderatorEngine: data.moderatorEngine || '',
        tiers: data.tiers || {},
        workersAi: data.workersAi || {},
        error: ''
      };
    } catch (e) {
      health = {
        state: 'error', models: {}, passcodeRequired: false, modelNames: {}, auth: {},
        moderator: false, moderatorReady: false, moderatorEngine: '', tiers: {}, workersAi: {},
        error: (e && e.name === 'TimeoutError') ? 'timeout' : 'network'
      };
    }
    if (health.state === 'ok') initModelSelection();
    renderHealth();
    return health;
  }

  function isModelAvailable(p) {
    if (health.state !== 'ok') return false;
    return !!health.models[p];
  }

  function availableModels() {
    return PROVIDER_ORDER.filter(function (p) { return isModelAvailable(p); });
  }

  function hasAnyModel() {
    return health.state === 'ok' && availableModels().length > 0;
  }

  function saveSelection() {
    try { localStorage.setItem(STORAGE.models, JSON.stringify(selectedModels || [])); } catch (e) { /* 무시 */ }
  }

  function initModelSelection() {
    var avail = availableModels();
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(STORAGE.models) || 'null'); } catch (e) { saved = null; }
    var next = [];
    if (Array.isArray(saved)) {
      saved.forEach(function (p) {
        if (avail.indexOf(p) !== -1 && next.indexOf(p) === -1 && next.length < MAX_SELECTED) next.push(p);
      });
    }
    if (!next.length) {
      DEFAULT_SELECTION.forEach(function (p) {
        if (avail.indexOf(p) !== -1 && next.length < MAX_SELECTED) next.push(p);
      });
    }
    if (!next.length) next = avail.slice(0, MAX_SELECTED);
    selectedModels = next;
  }

  function toggleModel(p) {
    if (current.running || current.starting) return;
    if (!isModelAvailable(p)) {
      showToast(p === 'openai' ? 'ChatGPT 는 OPENAI_API_KEY 를 등록하면 자동으로 합류해요.' : '지금은 이 모델을 사용할 수 없어요.');
      return;
    }
    if (!selectedModels) selectedModels = [];
    var idx = selectedModels.indexOf(p);
    if (idx !== -1) {
      if (selectedModels.length <= 1) { showToast('참여 AI 는 최소 1개 이상 선택해 주세요.'); return; }
      selectedModels.splice(idx, 1);
    } else {
      if (selectedModels.length >= MAX_SELECTED) { showToast('참여 AI 는 최대 ' + MAX_SELECTED + '개까지 선택할 수 있어요.'); return; }
      selectedModels.push(p);
    }
    // 순서는 항상 PROVIDER_ORDER 기준으로 정렬
    selectedModels = PROVIDER_ORDER.filter(function (k) { return selectedModels.indexOf(k) !== -1; });
    saveSelection();
    renderModelOptions();
    updateStartState();
  }

  function updatePill(node, state, text, title) {
    if (!node) return;
    node.setAttribute('data-state', state);
    var t = node.querySelector('.pill-text');
    if (t) t.textContent = text;
    if (title) node.title = title; else node.removeAttribute('title');
  }

  function renderModelOptions() {
    var wrap = $('model-options');
    if (!wrap) return;
    wrap.textContent = '';
    PROVIDER_ORDER.forEach(function (p) {
      var info = PROVIDERS[p];
      var avail = isModelAvailable(p);
      var isSel = avail && selectedModels && selectedModels.indexOf(p) !== -1;
      var btn = el('button', 'model-option provider-' + p + (isSel ? ' is-selected' : '') + (avail ? '' : ' is-disabled'));
      btn.type = 'button';
      btn.setAttribute('data-model', p);
      btn.setAttribute('aria-pressed', isSel ? 'true' : 'false');
      if (!avail) btn.setAttribute('aria-disabled', 'true');

      var av = el('span', 'model-avatar', info.monogram);
      av.setAttribute('aria-hidden', 'true');
      btn.appendChild(av);

      var main = el('span', 'model-main');
      var top = el('span', 'model-top');
      top.appendChild(el('strong', 'model-label', providerLabel(p)));
      var tierLabel = info.tierLabel;
      var tierClass = info.tierClass;
      if (!avail) {
        if (p === 'openai') { tierLabel = '키 대기 중'; tierClass = 'tier-idle'; }
        else { tierLabel = '사용 불가'; tierClass = 'tier-idle'; }
      }
      top.appendChild(el('span', 'tier-badge ' + tierClass, tierLabel));
      main.appendChild(top);
      main.appendChild(el('span', 'model-vendor', info.vendor + (avail ? '' : (p === 'openai' ? ' · OPENAI_API_KEY 등록 시 자동 합류' : ' · Workers AI 바인딩 필요'))));
      main.appendChild(el('span', 'model-role', info.role));
      if (!avail && p === 'openai') {
        main.appendChild(el('span', 'model-relay-note', '또는 회의 후 무료 웹 릴레이(복붙)로 바로 참여 가능'));
      }
      if (isSubstituted(p)) {
        main.appendChild(el('span', 'model-sub', info.requestedLabel + ' 는 2026-11-20 카탈로그 종료 → ' + shortModelName(effectiveModelName(p)) + ' 로 연결'));
      }
      btn.appendChild(main);

      var check = el('span', 'model-check', '✓');
      check.setAttribute('aria-hidden', 'true');
      btn.appendChild(check);

      btn.addEventListener('click', function () { toggleModel(p); });
      wrap.appendChild(btn);
    });

    // footnote
    var note = $('model-note');
    if (note && health.state === 'ok') {
      note.textContent = '';
      note.appendChild(document.createTextNode('무료 모델만으로 회의를 열어요. Workers AI 는 '));
      note.appendChild(el('b', null, '하루 10,000 뉴런'));
      note.appendChild(document.createTextNode('까지 무료예요. 심층형(추론) 모델은 사고 과정 때문에 뉴런을 더 쓰고, Gemini 는 Workers AI 뉴런을 쓰지 않아요.'));
      if (selectedModels) {
        var n = selectedModels.filter(function (k) { return k !== 'gemini' && k !== 'openai'; }).length;
        if (n) {
          note.appendChild(document.createTextNode(' (지금 선택: Workers AI 모델 ' + n + '개)'));
        }
      }
      var qSub = isSubstituted('qwen');
      var dSub = isSubstituted('deepseek');
      if (qSub || dSub) {
        note.appendChild(document.createElement('br'));
        note.appendChild(document.createTextNode('※ ' + (dSub ? 'DeepSeek R1 32B' : '') + (qSub && dSub ? ' · ' : '') + (qSub ? 'Qwen 3 30B' : '') + ' 는 2026-11-20 Workers AI 카탈로그에서 종료돼, 같은 역할의 무료 모델로 자동 연결했어요.'));
      }
    }
  }

  function renderModeratorPanel() {
    var desc = $('moderator-desc');
    if (!desc) return;
    if (health.state !== 'ok') {
      desc.textContent = '중립 진행자 — 개회·쟁점 정리와 최종 결론을 맡아요.';
      return;
    }
    var eng = health.moderatorEngine || '';
    if (eng === 'gemini') {
      desc.textContent = '중립 진행자 — 개회·쟁점 정리와 최종 결론을 맡아요. 엔진: Gemini (' + (health.modelNames.gemini || 'gemini-2.5-flash') + ' · 무료 등급, Workers AI 뉴런 0)';
    } else if (eng) {
      desc.textContent = '중립 진행자 — 개회·쟁점 정리와 최종 결론을 맡아요. 엔진: ' + providerLabel(eng) + ' (' + (health.modelNames[eng] || '') + ') · Gemini 가 연결되지 않으면 사용 가능한 모델로 자동 대체돼요.';
    } else {
      desc.textContent = '중립 진행자 — 개회·쟁점 정리와 최종 결론을 맡아요. 지금은 사회자를 맡길 AI 가 없어요.';
    }
  }

  function renderHealth() {
    if (health.state === 'ok') {
      var g = !!health.models.gemini;
      updatePill($('pill-gemini'), g ? 'ok' : 'warn', g ? 'Gemini 연결됨' : 'Gemini 키 없음', g ? (health.modelNames.gemini || '') : 'Worker에 GEMINI_API_KEY를 등록해 주세요');
      var ai = !!health.models.llama || !!health.models.qwen || !!health.models.deepseek;
      updatePill($('pill-qwen'), ai ? 'ok' : 'warn', ai ? providerLabel('qwen') + ' 연결됨' : 'Workers AI 미연결', ai ? (health.modelNames.qwen || '') : 'wrangler.toml [ai] binding = "AI" 배포가 필요해요');
      updatePill($('pill-llama'), ai ? 'ok' : 'warn', ai ? providerLabel('llama') + ' 연결됨' : 'Workers AI 미연결', ai ? (health.modelNames.llama || '') : 'wrangler.toml [ai] binding = "AI" 배포가 필요해요');
      updatePill($('pill-deepseek'), ai ? 'ok' : 'warn', ai ? providerLabel('deepseek') + ' 연결됨' : 'Workers AI 미연결', ai ? (health.modelNames.deepseek || '') : 'wrangler.toml [ai] binding = "AI" 배포가 필요해요');
      var o = !!health.models.openai;
      updatePill($('pill-openai'), o ? 'ok' : 'idle', o ? 'ChatGPT 연결됨' : 'ChatGPT 키 대기 중', o ? (health.modelNames.openai || '') : 'Worker에 OPENAI_API_KEY를 추가하면 바로 켜집니다');
    } else if (health.state === 'error') {
      ['pill-gemini', 'pill-qwen', 'pill-llama', 'pill-deepseek', 'pill-openai'].forEach(function (id) {
        updatePill($(id), 'error', '서버 확인 불가', '중계 서버에 연결할 수 없어요');
      });
    } else {
      updatePill($('pill-gemini'), 'checking', 'Gemini 확인 중…', '');
      updatePill($('pill-qwen'), 'checking', '절약 모델 확인 중…', '');
      updatePill($('pill-llama'), 'checking', 'Llama 확인 중…', '');
      updatePill($('pill-deepseek'), 'checking', '심층 모델 확인 중…', '');
      updatePill($('pill-openai'), 'checking', 'ChatGPT 확인 중…', '');
    }
    renderServerBanner();
    renderSoloBanner();
    renderModelOptions();
    renderModeratorPanel();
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
      setBanner(banner, 'error', '서버에 쓸 수 있는 AI 가 아직 없어요',
        'Cloudflare Worker Secret 에 GEMINI_API_KEY 를 등록하거나 Workers AI [ai] 바인딩을 연결해 주세요.',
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
    var ai = !!health.models.llama || !!health.models.qwen || !!health.models.deepseek;
    if (!ai && g) {
      solo.textContent = '';
      solo.appendChild(el('strong', 'banner-title', '지금은 Gemini만 연결돼 있어요.'));
      solo.appendChild(document.createTextNode(' Workers AI 바인딩(wrangler.toml [ai] binding = "AI")을 배포하면 Llama·Qwen 자리·DeepSeek 자리 무료 모델이 자동으로 켜지고, 사회자도 계속 Gemini가 맡아요.'));
      solo.hidden = false;
    } else if (ai && !g) {
      solo.textContent = '';
      solo.appendChild(el('strong', 'banner-title', 'Gemini 키가 없어 Workers AI 모델로 운영돼요.'));
      solo.appendChild(document.createTextNode(' 사회자와 Gemini 자리는 사용 가능한 Workers AI 모델이 대신 맡아요. Worker Secret 에 GEMINI_API_KEY 를 추가하면 무료 등급 Gemini 가 코드 수정 없이 자동 합류합니다.'));
      solo.hidden = false;
    } else {
      solo.hidden = true;
    }
  }

  function updateStartState() {
    var btn = $('btn-start');
    var hint = $('setup-hint');
    if (!btn || !hint) return;
    var q = ($('question-input').value || '').trim();
    var sel = (selectedModels || []).filter(isModelAvailable);
    if (current.running || current.starting) {
      btn.disabled = true;
      hint.textContent = current.starting ? '서버 상태를 확인하고 있어요…' : '회의가 진행 중이에요…';
      return;
    }
    btn.disabled = !(health.state === 'ok' && hasAnyModel() && sel.length > 0 && q.length > 0);
    if (health.state === 'checking' || health.state === 'idle') { hint.textContent = '서버 상태를 확인하고 있어요…'; return; }
    if (health.state === 'error') { hint.textContent = '중계 서버에 연결되면 회의를 시작할 수 있어요.'; return; }
    if (!hasAnyModel()) { hint.textContent = '서버에 AI 키 또는 Workers AI 바인딩을 연결하면 시작할 수 있어요.'; return; }
    if (!sel.length) { hint.textContent = '참여 AI 를 1개 이상 선택해 주세요.'; return; }
    if (!q) { hint.textContent = '안건을 입력하거나 추천 안건을 눌러 주세요.'; return; }
    var openingOn = $('opening-toggle') ? $('opening-toggle').checked : true;
    var calls = (openingOn ? 1 : 0) + sel.length * 2 + 1;
    var names = sel.map(function (p) { return providerLabel(p); }).join(' + ');
    var modName = health.moderatorEngine === 'gemini' ? 'Gemini' : (health.moderatorEngine ? providerLabel(health.moderatorEngine) : '사회자');
    var tip = names + ' + 사회자(' + modName + ') · AI 호출 약 ' + calls + '회';
    if (sel.indexOf('deepseek') !== -1) tip += ' · 심층형은 추론 토큰만큼 뉴런을 더 써요';
    hint.textContent = tip + '.';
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
   *  답변 카드 (회의 라운드 · 사회자 공용)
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

  function createReasoningBox(reasoning) {
    var details = el('details', 'reasoning-box');
    details.appendChild(el('summary', null, '사고 과정 보기 (' + fmtNum(String(reasoning || '').length) + '자)'));
    var body = el('div', 'reasoning-body', String(reasoning || ''));
    details.appendChild(body);
    return details;
  }

  function createSeatCard(provider, opts) {
    opts = opts || {};
    var isMod = provider === 'moderator';
    var info = isMod ? null : PROVIDERS[provider];
    var label = opts.label || (isMod ? '사회자' : providerLabel(provider));
    var vendor = isMod ? '중립 진행자' : info.vendor;
    var monogram = opts.monogram || providerAvatar(provider);
    var roleText = opts.roleText || (isMod ? '중립 진행자 — 회의를 진행하고 정리합니다.' : info.role);

    var root = el('article', 'msg-card provider-' + provider);
    root.setAttribute('data-state', 'waiting');

    var card = { provider: provider, label: label, root: root, state: 'waiting', text: '', timer: null, startedAt: 0 };

    var head = el('header', 'msg-head');
    var av = el('span', 'avatar', monogram);
    av.setAttribute('aria-hidden', 'true');
    var idBox = el('div', 'msg-id');
    var nameEl = el('h4', 'msg-name');
    nameEl.appendChild(el('span', 'model-name', label));
    if (opts.lensLabel) nameEl.appendChild(el('span', 'lens-label', ' · ' + opts.lensLabel));
    nameEl.appendChild(el('span', 'vendor', vendor));
    var roleEl = el('p', 'role', roleText);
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
    var reasoningHost = el('div', 'reasoning-host');
    var foot = el('footer', 'msg-foot');
    foot.hidden = true;
    var copyBtn = el('button', 'btn-mini', '답변 복사');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', function () {
      copyText(card.text).then(function (ok) {
        showToast(ok ? label + ' 답변을 복사했어요.' : '복사가 막혀 있어요. 회의록 저장을 이용해 주세요.');
      });
    });
    foot.appendChild(copyBtn);

    root.appendChild(head);
    root.appendChild(body);
    root.appendChild(reasoningHost);
    root.appendChild(meta);
    root.appendChild(foot);

    card._badgeText = badgeText;
    card._badgeSpin = badgeSpin;
    card._body = body;
    card._reasoningHost = reasoningHost;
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
      reasoningHost.textContent = '';
      meta.hidden = true; meta.textContent = '';
      foot.hidden = true;
    };
    card.setActive = function (text) {
      card.stopTimer();
      card.startedAt = Date.now();
      card.setBadge('active', '생각 중');
      body.className = 'msg-body is-placeholder';
      body.textContent = '';
      reasoningHost.textContent = '';
      var sp = el('span', 'spinner');
      sp.setAttribute('aria-hidden', 'true');
      var labelEl = el('span', 'active-label', (text || '답변을 쓰고 있어요') + ' · ');
      var elapsed = el('span', 'elapsed', '0.0초');
      body.appendChild(sp);
      body.appendChild(document.createTextNode(' '));
      body.appendChild(labelEl);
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
      reasoningHost.textContent = '';
      if (data.reasoning) reasoningHost.appendChild(createReasoningBox(data.reasoning));
      setRichText(body, card.text);
      meta.textContent = '';
      if (data.model) meta.appendChild(el('span', 'meta-chip meta-model', data.model));
      if (data.engine) meta.appendChild(el('span', 'meta-chip', '엔진: ' + data.engine));
      if (typeof data.ms === 'number') meta.appendChild(el('span', 'meta-chip', fmtSec(data.ms)));
      if (data.usage && data.usage.totalTokens) meta.appendChild(el('span', 'meta-chip', fmtNum(data.usage.totalTokens) + ' 토큰'));
      if (typeof data.neurons === 'number') meta.appendChild(el('span', 'meta-chip meta-neurons', '≈ ' + fmtNeurons(data.neurons) + ' 뉴런'));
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
      reasoningHost.textContent = '';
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
      reasoningHost.textContent = '';
      if (title) body.appendChild(el('p', 'absent-title', title));
      if (desc) body.appendChild(el('p', 'absent-desc', desc));
      meta.hidden = true; meta.textContent = '';
      foot.hidden = true;
      root.setAttribute('aria-label', label + ' 자리 — 키 대기 중');
    };
    card.setSkipped = function (text) {
      card.stopTimer();
      card.text = '';
      card.setBadge('skipped', '건너뜀');
      body.className = 'msg-body is-placeholder';
      body.textContent = text || '이 단계는 진행하지 않았어요.';
      reasoningHost.textContent = '';
      meta.hidden = true; meta.textContent = '';
      foot.hidden = true;
    };
    card.setStopped = function () {
      card.stopTimer();
      card.text = '';
      card.setBadge('skipped', '중지');
      body.className = 'msg-body is-placeholder';
      body.textContent = '중지했어요.';
      reasoningHost.textContent = '';
      meta.hidden = true; meta.textContent = '';
      foot.hidden = true;
    };
    return card;
  }

  function createFinalCard(note) {
    var card = createSeatCard('moderator', {
      label: '사회자 최종 결론',
      lensLabel: '중립 정리',
      roleText: '합의점·쟁점·추천 실행안·확인 필요 사항을 회의록 한 장으로 정리합니다.' + (note ? ' (' + note + ')' : '')
    });
    card.root.classList.add('final-card');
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
      icon.textContent = node.getAttribute('data-num') || '';
    }
  }

  function applyRound2Labels(soloNow) {
    $('round2-title').textContent = soloNow ? '2라운드 · 자기 교차 검토' : '2라운드 · 교차 검증';
    $('round2-note').textContent = soloNow
      ? '1라운드 답을 다른 관점으로 스스로 비판·보완합니다'
      : '다른 AI들의 답변을 읽고 반박·보완합니다';
    $('step-r2-name').textContent = soloNow ? '2라운드 · 자기 교차 검토' : '2라운드 · 교차 검증';
  }

  function buildRound1Grid(run) {
    var grid = $('round1-grid');
    grid.textContent = '';
    run.cards.r1 = {};
    run.selected.forEach(function (p) {
      var card = createSeatCard(p);
      run.cards.r1[p] = card;
      grid.appendChild(card.root);
      card.setWaiting('곧 답변을 시작해요.');
    });
    // ChatGPT 자리 유지: OPENAI_API_KEY 미등록 시 "키 대기 중" 카드
    if (!isModelAvailable('openai') && run.selected.indexOf('openai') === -1) {
      var oc = createSeatCard('openai');
      oc.setAbsent('ChatGPT 키 대기 중', 'OPENAI_API_KEY 가 아직 Worker 에 등록되지 않았어요. Worker Secret 에 추가하면 이 자리에서 ChatGPT 가 합류합니다.');
      grid.appendChild(oc.root);
    }
  }

  function buildRound2Grid(run, soloNow, r1Ok) {
    var grid = $('round2-grid');
    grid.textContent = '';
    run.cards.r2 = {};
    applyRound2Labels(soloNow);
    run.selected.forEach(function (p) {
      var card;
      if (r1Ok.indexOf(p) !== -1) {
        if (soloNow) {
          var lens = SELF_REVIEW_LENS[p] || '다른 각도';
          card = createSeatCard(p, {
            lensLabel: '자기 교차 검토',
            roleText: '1라운드 답을 떼어 놓고 "' + lens + '" 관점으로 스스로 비판·보완합니다.'
          });
        } else {
          var others = r1Ok.filter(function (q) { return q !== p; }).map(function (q) { return providerLabel(q); });
          card = createSeatCard(p, {
            lensLabel: others.join('·') + ' 답변 검토',
            roleText: others.join(', ') + '의 1라운드 답변을 읽고 동의·반박·보완할 점을 짚습니다.'
          });
        }
        card.setWaiting('곧 검토를 시작해요.');
      } else {
        card = createSeatCard(p);
        card.setSkipped('1라운드에서 답변을 받지 못해 2라운드를 건너뛰었어요.');
      }
      run.cards.r2[p] = card;
      grid.appendChild(card.root);
    });
  }

  function buildFinalPlaceholder(run, text) {
    var grid = $('final-grid');
    grid.textContent = '';
    var card = createFinalCard('');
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

  function pickResult(p, res) {
    return {
      ok: true, provider: res.data.provider || p, engine: res.data.engine || '', model: res.data.model,
      text: res.data.text, reasoning: res.data.reasoning || '', truncated: res.data.truncated,
      usage: res.data.usage, neurons: res.data.neurons, ms: res.data.ms, tier: res.data.tier
    };
  }

  async function doOpening(run) {
    var card = run.cards.opening;
    if (!card) return;
    if (run.aborted) { card.setStopped(); return; }
    card.setActive('사회자가 개회·쟁점을 정리하고 있어요');
    var res = await callChat(run, {
      provider: 'moderator',
      messages: [{ role: 'user', content: openingUserPrompt(run.question) }],
      system: MODERATOR_OPENING_SYSTEM,
      temperature: 0.5,
      maxTokens: 500
    });
    if (run !== current) return;
    if (res.ok) {
      run.results.opening = pickResult('moderator', res);
      card.setDone(run.results.opening);
    } else {
      run.results.opening = { ok: false, provider: 'moderator', error: res.code, message: res.message };
      if (res.code === 'ABORTED') card.setStopped(); else card.setError(res.code, res.message);
      if (!res.authHandled) run.hadError = true;
    }
  }

  function openingTextOf(run) {
    return (run.results.opening && run.results.opening.ok) ? run.results.opening.text : '';
  }

  async function doRound1(run, p) {
    var card = run.cards.r1[p];
    if (!card) return;
    if (run.aborted) { card.setStopped(); return; }
    card.setActive('1라운드 답변을 쓰고 있어요');
    var res = await callChat(run, {
      provider: p,
      messages: [{ role: 'user', content: r1UserPrompt(p, run.question, openingTextOf(run)) }],
      system: seatSystem(p),
      temperature: 0.7,
      maxTokens: PROVIDERS[p].maxTokens
    });
    if (run !== current) return;
    if (res.ok) {
      run.results.r1[p] = pickResult(p, res);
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
    card.setActive(soloNow ? '스스로 비판·보완하고 있어요' : '다른 AI들의 답변을 검토하고 있어요');
    var own = run.results.r1[p];
    var messages;
    var system;
    if (soloNow) {
      messages = [
        { role: 'user', content: r1UserPrompt(p, run.question, openingTextOf(run)) },
        { role: 'assistant', content: own.text },
        { role: 'user', content: selfReviewUserPrompt(run.question, own.text, p, openingTextOf(run)) }
      ];
      system = selfReviewSystem(p);
    } else {
      var others = r1Ok.filter(function (q) { return q !== p; }).map(function (q) {
        return { key: q, label: providerLabel(q), text: run.results.r1[q].text };
      });
      messages = [{ role: 'user', content: r2UserPrompt(p, run.question, openingTextOf(run), others) }];
      system = seatSystem(p);
    }
    var res = await callChat(run, { provider: p, messages: messages, system: system, temperature: 0.7, maxTokens: PROVIDERS[p].maxTokens });
    if (run !== current) return;
    if (res.ok) {
      run.results.r2[p] = pickResult(p, res);
      card.setDone(run.results.r2[p]);
    } else {
      run.results.r2[p] = { ok: false, provider: p, error: res.code, message: res.message };
      if (res.code === 'ABORTED') card.setStopped(); else card.setError(res.code, res.message);
      if (!res.authHandled) run.hadError = true;
    }
  }

  async function doFinal(run, r1Ok, r2Ok, soloNow) {
    var grid = $('final-grid');
    grid.textContent = '';
    var fcard = createFinalCard('');
    grid.appendChild(fcard.root);
    run.cards.final = fcard;
    if (run.aborted) { fcard.setStopped(); return; }
    fcard.setActive('사회자가 회의록을 정리하고 있어요');

    var entries = [];
    r1Ok.forEach(function (p) {
      entries.push({ title: providerLabel(p) + ' 1라운드', text: run.results.r1[p].text });
    });
    r2Ok.forEach(function (p) {
      var title;
      if (soloNow) title = providerLabel(p) + ' 2라운드 (자기 교차 검토)';
      else {
        var others = r1Ok.filter(function (q) { return q !== p; }).map(function (q) { return providerLabel(q); });
        title = providerLabel(p) + ' 2라운드 (' + others.join('·') + ' 답변 검토)';
      }
      entries.push({ title: title, text: run.results.r2[p].text });
    });
    var prompt = finalUserPrompt(run.question, openingTextOf(run), entries, r1Ok.length);
    var res = await callChat(run, {
      provider: 'moderator',
      messages: [{ role: 'user', content: prompt }],
      system: MODERATOR_FINAL_SYSTEM,
      temperature: 0.5,
      maxTokens: 1100
    });
    if (run !== current) return;
    if (res.ok) {
      run.results.final = pickResult('moderator', res);
      fcard.setDone(run.results.final);
      $('final-note').textContent = '사회자 정리 · ' + (run.results.final.engine ? ('엔진 ' + run.results.final.engine + ' · ') : '') + (run.results.final.model || '');
      return;
    }
    if (res.code === 'ABORTED') { fcard.setStopped(); return; }
    if (res.authHandled) { fcard.setStopped(); return; }
    run.hadError = true;
    fcard.setError(res.code, res.message);
    run.results.final = { ok: false, error: res.code, message: res.message };
  }

  async function executeRun(run) {
    try {
      // ① 사회자 개회 · 쟁점 정리
      if (run.openingOn) {
        setStep('open', 'active');
        $('round-open').hidden = false;
        $('open-grid').textContent = '';
        var openCard = createSeatCard('moderator', {
          label: '사회자',
          lensLabel: '개회 · 쟁점 정리',
          roleText: '중립 진행자 — 안건을 소개하고 핵심 쟁점과 확인할 질문을 정리합니다.'
        });
        run.cards.opening = openCard;
        $('open-grid').appendChild(openCard.root);
        await doOpening(run);
        if (run !== current) return;
        if (run.aborted) return;
        setStep('open', run.results.opening && run.results.opening.ok ? 'done' : 'error');
      } else {
        setStep('open', 'skipped');
        $('round-open').hidden = true;
      }

      // ② 1라운드 · 각자 답변
      setStep('r1', 'active');
      $('round1').hidden = false;
      await Promise.all(run.selected.map(function (p) { return doRound1(run, p); }));
      if (run !== current) return;
      var r1Ok = run.selected.filter(function (p) { return run.results.r1[p] && run.results.r1[p].ok; });
      if (run.aborted) return;
      setStep('r1', r1Ok.length ? 'done' : 'error');
      run.r1Ok = r1Ok;

      if (!r1Ok.length) {
        run.hadError = true;
        setStep('r2', 'skipped');
        setStep('final', 'skipped');
        buildRound2Grid(run, true, []);
        $('round2').hidden = false;
        buildFinalPlaceholder(run, '1라운드 응답이 없어 사회자 최종 결론을 만들지 못했어요. 위 오류 안내를 확인한 뒤 다시 시도해 주세요.');
        $('round-final').hidden = false;
        return;
      }

      // ③ 2라운드 · 교차 검증 (또는 자기 교차 검토)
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
        buildFinalPlaceholder(run, '2라운드 응답이 없어 사회자 최종 결론을 만들지 못했어요. 위 오류 안내를 확인한 뒤 다시 시도해 주세요.');
        return;
      }

      // ④ 사회자 최종 결론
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
    var c1, c2;
    if (run.cards.opening) {
      if (run.cards.opening.state === 'waiting') run.cards.opening.setSkipped(run.aborted ? '중지되어 진행하지 않았어요.' : '진행하지 않았어요.');
      if (run.cards.opening.state === 'active') run.cards.opening.setStopped();
    }
    run.selected.forEach(function (p) {
      c1 = run.cards.r1[p];
      if (c1 && c1.state === 'waiting') c1.setSkipped(run.aborted ? '중지되어 진행하지 않았어요.' : '진행하지 않았어요.');
      if (c1 && c1.state === 'active') c1.setStopped();
      c2 = run.cards.r2[p];
      if (c2 && c2.state === 'waiting') c2.setSkipped(run.aborted ? '중지되어 진행하지 않았어요.' : '진행하지 않았어요.');
      if (c2 && c2.state === 'active') c2.setStopped();
    });
    var cf = run.cards.final;
    if (cf) {
      if (cf.state === 'waiting') cf.setSkipped(run.aborted ? '중지되어 진행하지 않았어요.' : '진행하지 않았어요.');
      if (cf.state === 'active') cf.setStopped();
    }
    ['open', 'r1', 'r2', 'final'].forEach(function (k) {
      var node = $('step-' + k);
      if (node && node.getAttribute('data-state') === 'active') setStep(k, 'skipped');
    });
  }

  function sumNeurons(run) {
    var total = 0, count = 0;
    function add(res) {
      if (res && res.ok && typeof res.neurons === 'number' && isFinite(res.neurons)) { total += res.neurons; count++; }
    }
    add(run.results.opening);
    run.selected.forEach(function (p) { add(run.results.r1[p]); add(run.results.r2[p]); });
    add(run.results.final);
    (run.qa || []).forEach(function (item) { if (item.type === 'qa') add(item); });
    return { total: total, count: count };
  }

  function updateNeurons(run) {
    if (!run) return;
    var s = sumNeurons(run);
    var line = $('meeting-neurons');
    var note = $('export-note');
    if (s.count > 0) {
      var pct = Math.min(100, Math.round((s.total / 10000) * 100));
      var text = 'Workers AI 사용량: 약 ' + fmtNeurons(s.total) + ' 뉴런 · 하루 무료 10,000 뉴런의 약 ' + pct + '%';
      if (line) { line.textContent = text; line.hidden = false; }
      if (note) { note.textContent = '이번 회의 + Q&A 예상 사용량 — ' + text; note.hidden = false; }
    } else {
      if (line) { line.hidden = true; line.textContent = ''; }
      if (note) { note.hidden = true; note.textContent = ''; }
    }
  }

  function finishRun(run) {
    if (run !== current) return;
    run.running = false;
    run.starting = false;
    setRunning(false);
    markLeftoverCards(run);
    var r1OkCount = run.selected.filter(function (p) { return run.results.r1[p] && run.results.r1[p].ok; }).length;
    var finalOk = !!(run.results.final && run.results.final.ok);
    var hasAnyText = r1OkCount > 0 || finalOk;
    var showBar = hasAnyText || run.hadError || run.aborted;
    $('export-bar').hidden = !showBar;
    $('btn-copy-all').hidden = !hasAnyText;
    $('btn-download-md').hidden = !hasAnyText;
    var memMeetingBtn = $('btn-mem-from-meeting');
    if (memMeetingBtn) memMeetingBtn.hidden = !finalOk;
    $('btn-download-txt').hidden = !hasAnyText;
    $('btn-retry').hidden = !(run.hadError || run.aborted);
    updateNeurons(run);
    if (hasAnyText && !run.aborted) {
      qaTarget = 'moderator';
      $('qa-card').hidden = false;
      renderQaTargets(run);
      renderQaAll(run);
      updateQaForm();
      var relayCard = $('relay-card');
      if (relayCard) relayCard.hidden = false;
      renderRelayTargets();
    } else {
      $('qa-card').hidden = true;
      var relayCardOff = $('relay-card');
      if (relayCardOff) relayCardOff.hidden = true;
    }
    var appVisible = $('app-screen') && !$('app-screen').hidden;
    if (appVisible) {
      if (run.aborted && !run.authPrompted) showToast('회의를 중지했어요.');
      else if (!run.aborted && run.hadError) showToast('일부 단계에 문제가 있었어요. 안내를 확인해 주세요.');
      else if (hasAnyText && !run.aborted) showToast('회의가 끝났어요. 외부 AI(Claude·ChatGPT) 의견을 더하거나 Q&A로 이어서 물어보세요.');
    }
    updateStartState();
    if (hasAnyText && !run.aborted) {
      var scrollTarget = $('relay-card');
      if (!scrollTarget || scrollTarget.hidden) scrollTarget = $('qa-card');
      try { scrollTarget.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { /* 무시 */ }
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
    var sel = (selectedModels || []).filter(isModelAvailable);
    if (!sel.length) { showToast('참여 AI 를 1개 이상 선택해 주세요.'); return; }
    current.starting = true;
    updateStartState();
    var h = await refreshHealth({ silent: true });
    if (h.state !== 'ok') {
      current.starting = false;
      updateStartState();
      showToast('중계 서버에 연결할 수 없어요. 잠시 후 다시 시도해 주세요.');
      return;
    }
    sel = sel.filter(isModelAvailable);
    if (!sel.length) {
      current.starting = false;
      updateStartState();
      showToast('선택한 모델을 지금 사용할 수 없어요. 참여 AI 를 다시 선택해 주세요.');
      return;
    }
    var openingOn = $('opening-toggle') ? $('opening-toggle').checked : true;
    current.starting = false;
    launchRun(q, sel, openingOn);
  }

  function launchRun(q, sel, openingOn) {
    var nextId = (current && current.runId ? current.runId : 0) + 1;
    current = createEmptyRun(nextId, q, sel, openingOn);
    var run = current;
    var solo = sel.length === 1;

    $('how-card').hidden = true;
    $('meeting').hidden = false;
    $('meeting-question').textContent = q;
    var modName = health.moderatorEngine === 'gemini' ? 'Gemini' : (health.moderatorEngine ? providerLabel(health.moderatorEngine) : '사회자');
    $('meeting-mode').textContent = (solo ? '1개 AI 자기 교차 검토' : sel.length + '개 AI 교차 검증') + ' + 사회자(' + modName + ')';
    $('step-open-name').textContent = openingOn ? '사회자 개회' : '사회자 개회 (생략)';
    $('step-r1-name').textContent = solo ? '1라운드 · 답변' : '1라운드 · 각자 답변';
    $('step-final-name').textContent = '사회자 최종 결론';
    applyRound2Labels(solo);

    $('round-open').hidden = true;
    $('open-grid').textContent = '';
    $('round1').hidden = true;
    $('round1-grid').textContent = '';
    $('round2').hidden = true;
    $('round2-grid').textContent = '';
    $('round-final').hidden = true;
    $('final-grid').textContent = '';
    $('final-note').textContent = '';
    $('qa-card').hidden = true;
    $('qa-list').textContent = '';
    $('qa-targets').textContent = '';
    $('qa-input').value = '';
    resetRelayPanel();
    $('export-bar').hidden = true;
    $('meeting-neurons').hidden = true;
    $('meeting-neurons').textContent = '';
    setStep('open', 'waiting');
    setStep('r1', 'waiting');
    setStep('r2', 'waiting');
    setStep('final', 'waiting');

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
    $('round-open').hidden = true;
    $('open-grid').textContent = '';
    $('round1-grid').textContent = '';
    $('round2-grid').textContent = '';
    $('final-grid').textContent = '';
    $('qa-card').hidden = true;
    $('qa-list').textContent = '';
    $('qa-targets').textContent = '';
    resetRelayPanel();
    $('export-bar').hidden = true;
    $('meeting-neurons').hidden = true;
    current = createEmptyRun(current.runId || 0, '', [], true);
    current.running = false;
    qaTarget = 'moderator';
    syncChips();
    updateStartState();
    try { $('question-input').focus(); } catch (e) { /* 무시 */ }
  }

  /* ========================================================================
   *  실시간 Q&A + 내 의견(사람)
   * ====================================================================== */

  function qaTargetName(target) {
    if (target === 'moderator') return '사회자 · 전체 정리';
    if (target === 'human') return '내 의견 · ' + HUMAN_NAME + ' (사람)';
    return providerLabel(target);
  }

  function qaTargetsFor(run) {
    var list = ['moderator'];
    run.selected.forEach(function (p) { list.push(p); });
    list.push('human');
    return list;
  }

  function renderQaTargets(run) {
    var wrap = $('qa-targets');
    if (!wrap) return;
    wrap.textContent = '';
    var targets = qaTargetsFor(run);
    if (targets.indexOf(qaTarget) === -1) qaTarget = 'moderator';
    targets.forEach(function (t) {
      var b = el('button', 'qa-target qtarget-' + t + (t === qaTarget ? ' is-active' : ''));
      b.type = 'button';
      b.setAttribute('data-target', t);
      b.setAttribute('aria-pressed', t === qaTarget ? 'true' : 'false');
      b.appendChild(el('span', 'qdot'));
      var text;
      if (t === 'moderator') text = '사회자 · 전체 정리';
      else if (t === 'human') text = '내 의견 추가 · 사람(' + HUMAN_NAME + ')';
      else text = providerLabel(t);
      b.appendChild(el('span', null, text));
      b.addEventListener('click', function () {
        qaTarget = t;
        renderQaTargets(run);
        updateQaForm();
      });
      wrap.appendChild(b);
    });
  }

  function updateQaForm() {
    var input = $('qa-input');
    var send = $('btn-qa-send');
    var hint = $('qa-hint');
    if (!input || !send || !hint) return;
    var isHuman = qaTarget === 'human';
    send.textContent = isHuman ? '의견 추가' : (qaTarget === 'moderator' ? '사회자에게 묻기' : providerLabel(qaTarget) + '에게 묻기');
    if (isHuman) {
      input.placeholder = '회의록에 남길 내 의견을 적어 주세요. 예) 저는 2차시 활동을 먼저 넣자는 의견에 동의합니다.';
      hint.textContent = '내 의견은 회의록에 사람 발언으로 남고, 이후 모든 AI 답변과 재정리에 반영돼요.';
    } else if (qaTarget === 'moderator') {
      input.placeholder = '예) 2라운드에서 갈린 쟁점만 다시 정리해 주세요. / 내 의견을 반영해 최종 결론을 다시 정리해 주세요.';
      hint.textContent = '사회자가 전체 회의 맥락과 내 의견을 반영해 답해요 · Ctrl+Enter로 전송';
    } else {
      input.placeholder = '예) 이 아이디어를 6070 어르신 수업에 바로 쓸 때 주의할 점은?';
      hint.textContent = providerLabel(qaTarget) + '의 관점에서 회의 맥락 전체를 기억하고 답해요 · Ctrl+Enter로 전송';
    }
    send.disabled = !!(current && current.qaBusy);
  }

  /* ========================================================================
   *  외부 AI 무료 웹 릴레이 (Claude · ChatGPT 0원 복붙 참여)
   *    · API 자동 호출 없음 — 무료 웹 화면에 프롬프트를 복사해 붙여넣고,
   *      받은 답변을 다시 붙여넣으면 회의록에 '정식 발언'으로 추가됩니다.
   *    · 추가된 의견은 buildMeetingContext(사회자 재정리 · Q&A)와
   *      buildTranscript(.md/.txt · 전체 복사)에 모두 포함됩니다.
   * ====================================================================== */

  function relayInfo(vendor) { return RELAY_VENDORS[vendor] || RELAY_VENDORS.claude; }
  function relayLabel(vendor) { return relayInfo(vendor).label; }
  function relayBadge(vendor) { return relayInfo(vendor).badge; }
  function relaySpeaker(vendor) { return relayInfo(vendor).speaker; }

  function latestResummary(run) {
    var latest = null;
    (run.qa || []).forEach(function (item) {
      if (item && item.type === 'qa' && item.isResummarize && item.target === 'moderator' && !item.pending && item.ok && item.text) latest = item;
    });
    return latest;
  }

  /* 긴 답변을 줄줄이 자르지 않고 '줄 단위 핵심 요약'으로 줄여 줍니다 */
  function relayExcerpt(text, max) {
    var s = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (!s) return '';
    if (s.length <= max) return s;
    var lines = s.split('\n');
    var out = [];
    var total = 0;
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i].replace(/\s+$/, '');
      if (!ln.trim()) continue;
      if (out.length && total + ln.length + 1 > max) break;
      if (!out.length && ln.length > max) { out.push(truncateText(ln, max)); total = max; break; }
      out.push(ln);
      total += ln.length + 1;
    }
    if (total < s.length) out.push('…(이하 생략)');
    return out.join('\n');
  }

  function relayResummaryPrompt(vendor) {
    var v = relayInfo(vendor);
    return '위 회의록에 추가된 ' + v.speaker + ' 의견을 반영해 최종 결론을 다시 정리해 주세요. "## 최종 결론", "## 합의한 점", "## 맞선 쟁점", "## 추천 실행안", "## 확인이 필요한 것" 형식으로 간결하게 업데이트해 주세요.';
  }

  /* 외부 AI(Claude · ChatGPT)에 붙여넣을 질문 프롬프트 자동 조립 */
  function buildRelayPrompt(run, vendor) {
    var v = relayInfo(vendor);
    var L = [];
    L.push('[회의록 — AI 회의실 v2 · 무료 AI 토론 + 사회자]');
    L.push('');
    L.push('[안건]');
    L.push(run.question || '');

    var opening = run.results.opening;
    if (opening && opening.ok && opening.text) {
      L.push('');
      L.push('[사회자 개회 · 쟁점 정리]');
      L.push(relayExcerpt(opening.text, 700));
    }

    var r1Ok = run.selected.filter(function (p) { return run.results.r1[p] && run.results.r1[p].ok; });
    r1Ok.forEach(function (p) {
      L.push('');
      L.push('[1라운드 — ' + providerLabel(p) + ' · 핵심 요약]');
      L.push(relayExcerpt(run.results.r1[p].text, 700));
    });

    var r2Ok = run.selected.filter(function (p) { return run.results.r2[p] && run.results.r2[p].ok; });
    var solo = r1Ok.length < 2;
    r2Ok.forEach(function (p) {
      L.push('');
      L.push('[2라운드 — ' + providerLabel(p) + (solo ? ' · 자기 교차 검토' : ' · 교차 검증') + ' 핵심 요약]');
      L.push(relayExcerpt(run.results.r2[p].text, 700));
    });

    var humanParts = [];
    var relayParts = [];
    var qaBrief = [];
    (run.qa || []).forEach(function (item) {
      if (item.type === 'human' && item.text) {
        humanParts.push(item.text);
      } else if (item.type === 'relay' && item.text) {
        relayParts.push('[' + relaySpeaker(item.vendor) + ']\n' + truncateText(item.text, 1600));
      } else if (item.type === 'qa' && !item.pending && item.ok && item.text && !item.isResummarize) {
        qaBrief.push('Q. ' + truncateText(item.displayQuestion || item.question, 180) + ' → A. ' + truncateText(item.text, 320));
      }
    });
    if (humanParts.length) {
      L.push('');
      L.push('[내 의견 — ' + HUMAN_NAME + '(사람)]');
      L.push(humanParts.join('\n'));
    }
    if (relayParts.length) {
      L.push('');
      L.push('[기존 외부 AI 의견 — 무료 웹 릴레이]');
      L.push(relayParts.join('\n\n'));
    }

    var f = run.results.final;
    if (f && f.ok && f.text) {
      L.push('');
      L.push('[최종 결론 — 사회자]');
      L.push(relayExcerpt(f.text, 1800));
    }
    var latestResum = latestResummary(run);
    if (latestResum) {
      L.push('');
      L.push('[사회자 재정리 — 최신]');
      L.push(relayExcerpt(latestResum.text, 1500));
    }
    if (qaBrief.length) {
      if (qaBrief.length > 3) qaBrief = qaBrief.slice(qaBrief.length - 3);
      L.push('');
      L.push('[앞선 추가 질문 · 답변 (요약)]');
      L.push(qaBrief.join('\n'));
    }

    L.push('');
    L.push('---');
    L.push('[요청]');
    L.push('당신은 ' + v.label + '입니다. 위 회의록은 다른 무료 AI들과 사회자가 토론한 내용입니다. 당신은 이 회의에 참여하지 않았으니, 회의록을 꼼꼼히 읽고 다른 AI들이 놓쳤거나 더 보탤 만한 관점을 한국어로 정리해 주세요.');
    L.push('- 첫 줄: 핵심 의견 한 문장');
    L.push('- "- " 목록 4~6개: 동의하는 점 · 반박하거나 보완할 점 · 빠진 관점 · 바로 할 실행 아이디어');
    L.push('- 마지막: 확인이 필요한 사실이나 꼭 던져야 할 질문 1~2개');
    L.push('- 전체 450~700자, 한국어 해요체(존댓말). 표·코드블록·제목(#)은 쓰지 마세요.');
    L.push('- 확실하지 않은 사실은 지어내지 말고 "확인 필요"라고 표시하세요.');
    return L.join('\n');
  }

  function renderRelayTargets() {
    var v = relayInfo(relayVendor);
    ['claude', 'chatgpt'].forEach(function (k) {
      var a = $('relay-target-' + k);
      if (!a) return;
      var on = k === relayVendor;
      a.classList.toggle('is-active', on);
      if (on) a.setAttribute('aria-current', 'true'); else a.removeAttribute('aria-current');
    });
    var copyHint = $('relay-copy-hint');
    if (copyHint) copyHint.textContent = '대상: ' + v.label + ' — 1단계 버튼을 누르면 ' + v.label + '용 질문 프롬프트가 복사돼요.';
    var openLink = $('relay-open-link');
    if (openLink) { openLink.href = v.url; openLink.textContent = v.label + ' 새 창 열기 (' + v.urlLabel + ') ↗'; }
    var input = $('relay-input');
    if (input) input.placeholder = '예) ' + v.label + '가 답한 내용을 그대로 붙여넣어 주세요.';
    var addHint = $('relay-add-hint');
    if (addHint) addHint.textContent = '대상: ' + v.label + ' · 붙여넣고 [회의록에 추가]를 누르면 ' + v.label + ' 말풍선으로 남아요.';
  }

  function resetRelayPanel() {
    var card = $('relay-card');
    if (card) card.hidden = true;
    var input = $('relay-input');
    if (input) input.value = '';
    var status = $('relay-status');
    if (status) { status.hidden = true; status.className = 'relay-status'; status.textContent = ''; }
    var fb = $('relay-fallback');
    if (fb) fb.hidden = true;
    var fbText = $('relay-fallback-text');
    if (fbText) fbText.value = '';
    var openLink = $('relay-open-link');
    if (openLink) openLink.hidden = true;
    relayVendor = 'claude';
    renderRelayTargets();
  }

  function onRelayCopyPrompt() {
    var run = current;
    if (!run || !run.question) return;
    var v = relayInfo(relayVendor);
    var prompt = buildRelayPrompt(run, relayVendor);
    var fb = $('relay-fallback');
    var fbText = $('relay-fallback-text');
    var status = $('relay-status');
    var openLink = $('relay-open-link');
    if (fbText) fbText.value = prompt;
    copyText(prompt).then(function (ok) {
      if (ok) {
        if (fb) fb.hidden = true;
        if (openLink) { openLink.hidden = false; openLink.href = v.url; openLink.textContent = v.label + ' 새 창 열기 (' + v.urlLabel + ') ↗'; }
        if (status) {
          status.hidden = false;
          status.className = 'relay-status is-ok';
          status.textContent = '✓ ' + v.label + '용 프롬프트를 복사했어요 (' + fmtNum(prompt.length) + '자). 새 창에서 붙여넣고 답변을 가져오세요.';
        }
        showToast(v.label + '용 프롬프트를 복사했어요! 새 창에서 붙여넣고 답변을 가져오세요.');
      } else {
        if (fb) fb.hidden = false;
        if (status) {
          status.hidden = false;
          status.className = 'relay-status is-warn';
          status.textContent = '자동 복사가 막혀 있어요. 아래 프롬프트 상자를 길게 눌러 전체 선택 → 복사 → ' + v.label + ' 새 창에 붙여넣어 주세요.';
        }
        showToast('복사가 막혀 있어요. 아래 프롬프트 상자에서 직접 복사해 주세요.');
        try { if (fbText) { fbText.focus(); fbText.select(); } } catch (e) { /* 무시 */ }
      }
    });
  }

  function addRelayOpinion(run, vendor, text) {
    var v = relayInfo(vendor);
    var item = { id: ++run.qaSeq, type: 'relay', vendor: v.key, text: text, at: Date.now() };
    run.qa.push(item);
    renderQaItem(run, item);
    var input = $('relay-input');
    if (input) input.value = '';
    var status = $('relay-status');
    if (status) {
      status.hidden = false;
      status.className = 'relay-status is-ok';
      status.textContent = '✓ ' + v.badge + ' 의견을 회의록에 추가했어요. 이어지는 Q&A·사회자 재정리·내보내기에 반영돼요.';
    }
    updateNeurons(run);
    try { if (item._el) item._el.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) { /* 무시 */ }
    showToast(v.label + ' 의견을 회의록에 추가했어요. 이어지는 Q&A와 사회자 재정리에 반영돼요.');
  }

  function onRelayAdd() {
    var run = current;
    if (!run || !run.question) return;
    if (run.running) { showToast('회의가 끝난 뒤에 추가할 수 있어요.'); return; }
    var input = $('relay-input');
    var text = (input ? input.value || '' : '').trim();
    if (!text) {
      showToast(relayLabel(relayVendor) + ' 답변을 먼저 붙여넣어 주세요.');
      try { if (input) input.focus(); } catch (e) { /* 무시 */ }
      return;
    }
    if (text.length > MAX_RELAY_CHARS) { showToast('답변은 ' + fmtNum(MAX_RELAY_CHARS) + '자 이내로 붙여넣어 주세요.'); return; }
    addRelayOpinion(run, relayVendor, text);
  }

  function renderRelayItem(run, item, turn) {
    var rv = relayInfo(item.vendor);
    var rel = el('article', 'qa-answer relay-answer provider-' + rv.key);
    rel.setAttribute('data-relay-vendor', rv.key);
    rel.setAttribute('aria-label', rv.badge);

    var rhead = el('div', 'qa-answer-head');
    var rav = el('span', 'avatar', rv.monogram);
    rav.setAttribute('aria-hidden', 'true');
    rhead.appendChild(rav);
    rhead.appendChild(el('span', 'qa-answer-name', rv.label));
    rhead.appendChild(el('span', 'relay-badge', rv.badge));
    rel.appendChild(rhead);

    var rmeta = el('div', 'qa-answer-meta');
    rmeta.appendChild(el('span', 'meta-chip', '외부 AI 의견 · 0원 웹 릴레이(복붙) · ' + formatDateTime(new Date(item.at || Date.now()))));
    rel.appendChild(rmeta);

    var rbody = el('div', 'qa-answer-body');
    setRichText(rbody, item.text || '');
    rel.appendChild(rbody);

    var rfoot = el('div', 'qa-answer-foot');
    var rcopy = el('button', 'btn-mini', '답변 복사');
    rcopy.type = 'button';
    rcopy.addEventListener('click', function () {
      copyText(item.text).then(function (ok) { showToast(ok ? rv.label + ' 답변을 복사했어요.' : '복사가 막혀 있어요. 회의록 저장을 이용해 주세요.'); });
    });
    rfoot.appendChild(rcopy);
    var rresum = el('button', 'btn-mini btn-resummarize', '이 의견 반영해 사회자 재정리');
    rresum.type = 'button';
    rresum.addEventListener('click', function () {
      sendQa({ target: 'moderator', text: relayResummaryPrompt(item.vendor), isResummarize: true, displayQuestion: '외부 AI 의견 반영해 사회자 재정리 — ' + rv.badge });
    });
    rfoot.appendChild(rresum);
    rel.appendChild(rfoot);

    turn.appendChild(rel);
  }

  /* 회의 맥락 조립 (Q&A·재정리 시 모든 AI가 공유) */
  function buildMeetingContext(run) {
    var r1Ok = run.selected.filter(function (p) { return run.results.r1[p] && run.results.r1[p].ok; });
    var r2Ok = run.selected.filter(function (p) { return run.results.r2[p] && run.results.r2[p].ok; });
    var finalOk = run.results.final && run.results.final.ok;
    var openingOk = run.results.opening && run.results.opening.ok;

    var headParts = [];
    headParts.push('[안건]\n' + run.question);
    if (openingOk) headParts.push('[사회자 개회 · 쟁점 정리]\n' + truncateText(run.results.opening.text, 800));

    // 내 의견(사람) · 외부 AI 웹 릴레이 의견은 항상 온전히 포함
    var latestResum = latestResummary(run);
    var humanParts = [];
    var relayParts = [];
    var otherQaParts = [];
    (run.qa || []).forEach(function (item) {
      if (item.type === 'human') {
        humanParts.push('[내 의견 — ' + HUMAN_NAME + '(사람)]\n' + item.text);
      } else if (item.type === 'relay' && item.text) {
        relayParts.push('[' + relaySpeaker(item.vendor) + ' — 무료 웹 릴레이]\n' + truncateText(item.text, 1400));
      } else if (item.type === 'qa' && !item.pending && item.ok && item.text) {
        if (item === latestResum) return; // 최신 재정리는 [최종 결론 재정리]로 따로 포함
        var qLabel = item.isResummarize ? '재정리 요청' : truncateText(item.question, 240);
        otherQaParts.push('[Q → ' + qaTargetName(item.target) + '] ' + qLabel + '\n[A] ' + truncateText(item.text, 450));
      }
    });
    if (otherQaParts.length > 5) otherQaParts = otherQaParts.slice(otherQaParts.length - 5);

    var tailParts = [];
    if (humanParts.length) tailParts.push('[내 의견 기록 — 반드시 반영]\n' + humanParts.join('\n'));
    if (relayParts.length) tailParts.push('[외부 AI 의견 — Claude·ChatGPT 무료 웹 릴레이 · 반드시 반영]\n' + relayParts.join('\n\n'));
    if (finalOk) tailParts.push('[최종 결론 — 사회자]\n' + truncateText(run.results.final.text, latestResum ? 1400 : 2200));
    if (latestResum) tailParts.push('[최종 결론 재정리 — 사회자(최신) · 반드시 반영]\n' + truncateText(latestResum.text, 2000));
    if (otherQaParts.length) tailParts.push('[앞선 추가 질문 · 답변]\n' + otherQaParts.join('\n\n'));

    var fixedLen = headParts.join('\n\n').length + tailParts.join('\n\n').length + 40;
    var entries = [];
    r1Ok.forEach(function (p) { entries.push({ head: '[1라운드 — ' + providerLabel(p) + ']\n', text: run.results.r1[p].text }); });
    r2Ok.forEach(function (p) {
      var solo = r1Ok.length < 2;
      entries.push({ head: '[2라운드 — ' + providerLabel(p) + (solo ? ' (자기 교차 검토)' : ' (교차 검증)') + ']\n', text: run.results.r2[p].text });
    });
    var remaining = MAX_CONTEXT_CHARS - fixedLen;
    var per = entries.length ? Math.floor(remaining / entries.length) : 0;
    per = Math.max(350, Math.min(1400, per));
    var roundParts = entries.map(function (e) { return e.head + truncateText(e.text, per); });

    var parts = headParts.concat(roundParts, tailParts);
    return parts.join('\n\n');
  }

  function buildQaPayload(run, target, question, isResummarize) {
    var context = buildMeetingContext(run);
    var system;
    var requestLead;
    if (target === 'moderator') {
      system = MODERATOR_QA_SYSTEM;
      requestLead = isResummarize
        ? '위 회의 맥락에 정리된 [내 의견 기록]과 [외부 AI 의견 — Claude·ChatGPT 무료 웹 릴레이]을 모두 반영해 최종 결론을 다시 정리해 주세요. "## 최종 결론", "## 합의한 점", "## 맞선 쟁점", "## 추천 실행안", "## 확인이 필요한 것" 형식으로 간결하게 업데이트해 주세요.'
        : '사회자로서 위 회의 맥락 전체를 반영해 아래 질문에 답해 주세요.';
    } else {
      system = seatSystem(target, QA_PARTICIPANT_NOTE);
      requestLead = '위 회의 맥락 전체와 내 의견(사람)·외부 AI 웹 릴레이 의견을 반영해, 당신(' + providerLabel(target) + ')의 관점에서 아래 질문에 답해 주세요.';
    }
    var content = '[회의 맥락]\n' + context + '\n\n[요청]\n' + requestLead + '\n질문: ' + question;
    return {
      provider: target === 'moderator' ? 'moderator' : target,
      messages: [{ role: 'user', content: content }],
      system: system,
      temperature: target === 'moderator' ? 0.5 : 0.6,
      maxTokens: target === 'moderator' ? 1000 : (PROVIDERS[target] ? PROVIDERS[target].maxTokens : 900)
    };
  }

  function renderQaAll(run) {
    var list = $('qa-list');
    if (!list) return;
    list.textContent = '';
    (run.qa || []).forEach(function (item) { renderQaItem(run, item); });
  }

  function renderQaItem(run, item) {
    var list = $('qa-list');
    if (!list) return;
    var turn = el('div', 'qa-turn');
    turn.setAttribute('data-qa-id', String(item.id));
    item._el = turn;

    if (item.type === 'relay') {
      renderRelayItem(run, item, turn);
      list.appendChild(turn);
      return;
    }

    if (item.type === 'human') {
      var q = el('div', 'qa-question is-human');
      q.appendChild(el('span', 'qa-q-meta', '내 의견 · ' + HUMAN_NAME + ' (사람)'));
      q.appendChild(document.createTextNode(item.text));
      turn.appendChild(q);

      var actions = el('div', 'qa-human-actions');
      var b1 = el('button', 'btn-mini', '이 의견 반영해 사회자 재정리');
      b1.type = 'button';
      b1.addEventListener('click', function () {
        sendQa({ target: 'moderator', text: RESUMMARIZE_PROMPT, isResummarize: true, displayQuestion: '내 의견 반영해 사회자 재정리' });
      });
      actions.appendChild(b1);
      turn.appendChild(actions);
      list.appendChild(turn);
      return;
    }

    // 질문 말풍선
    var qb = el('div', 'qa-question');
    qb.appendChild(el('span', 'qa-q-meta', '질문 → ' + qaTargetName(item.target)));
    qb.appendChild(document.createTextNode(item.displayQuestion || item.question));
    turn.appendChild(qb);

    // 답변 말풍선 (상태는 updateQaAnswerDom 이 채움)
    var ans = el('article', 'qa-answer provider-' + (item.provider || item.target));
    turn.appendChild(ans);
    item._ans = ans;
    list.appendChild(turn);
    updateQaAnswerDom(run, item);
  }

  function qaAnswerHead(item) {
    var head = el('div', 'qa-answer-head');
    var isMod = item.provider === 'moderator';
    var key = isMod ? 'moderator' : (item.provider || item.target);
    if (key === 'moderator' && item.engine) key = item.engine;
    var av = el('span', 'avatar', isMod ? '사' : providerAvatar(item.provider || item.target));
    av.setAttribute('aria-hidden', 'true');
    head.appendChild(av);
    var nameText = isMod ? '사회자' : providerLabel(item.provider || item.target);
    head.appendChild(el('span', 'qa-answer-name', nameText));
    if (item.model) head.appendChild(el('span', 'qa-answer-model', item.model));
    return head;
  }

  function updateQaAnswerDom(run, item) {
    var ans = item._ans;
    if (!ans) return;
    ans.className = 'qa-answer provider-' + (item.provider || item.target);
    ans.textContent = '';

    if (item.type === 'qa' && item.pending) {
      ans.classList.add('is-placeholder');
      ans.appendChild(qaAnswerHead(item));
      var body = el('div', 'qa-answer-body is-placeholder');
      var sp = el('span', 'spinner');
      sp.setAttribute('aria-hidden', 'true');
      body.appendChild(sp);
      body.appendChild(el('span', null, qaTargetName(item.target) + ' 답변을 쓰고 있어요 · '));
      var elapsed = el('span', 'elapsed', '0.0초');
      body.appendChild(elapsed);
      ans.appendChild(body);
      if (item._timer) clearInterval(item._timer);
      item._timer = setInterval(function () {
        try { elapsed.textContent = fmtSec(Date.now() - item.startedAt); } catch (e) { /* 무시 */ }
      }, 100);
      return;
    }
    if (item._timer) { clearInterval(item._timer); item._timer = null; }

    if (item.ok) {
      ans.appendChild(qaAnswerHead(item));
      var meta = el('div', 'qa-answer-meta');
      if (item.engine) meta.appendChild(el('span', 'meta-chip', '엔진: ' + item.engine));
      if (typeof item.ms === 'number') meta.appendChild(el('span', 'meta-chip', fmtSec(item.ms)));
      if (item.usage && item.usage.totalTokens) meta.appendChild(el('span', 'meta-chip', fmtNum(item.usage.totalTokens) + ' 토큰'));
      if (typeof item.neurons === 'number') meta.appendChild(el('span', 'meta-chip meta-neurons', '≈ ' + fmtNeurons(item.neurons) + ' 뉴런'));
      if (item.truncated) meta.appendChild(el('span', 'meta-chip meta-warn', '길이 제한에 닿아 일부 생략'));
      if (meta.childNodes.length) ans.appendChild(meta);
      if (item.reasoning) ans.appendChild(createReasoningBox(item.reasoning));
      var rb = el('div', 'qa-answer-body');
      setRichText(rb, item.text || '');
      ans.appendChild(rb);
      var foot = el('div', 'qa-answer-foot');
      var copyBtn = el('button', 'btn-mini', '답변 복사');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', function () {
        copyText(item.text).then(function (ok) { showToast(ok ? '답변을 복사했어요.' : '복사가 막혀 있어요. 회의록 저장을 이용해 주세요.'); });
      });
      foot.appendChild(copyBtn);
      ans.appendChild(foot);
      return;
    }

    // 오류
    ans.appendChild(qaAnswerHead(item));
    var eb = el('div', 'qa-answer-body');
    eb.appendChild(el('p', 'error-title', '답변을 받지 못했어요'));
    eb.appendChild(el('p', 'error-msg', item.message || '알 수 없는 오류가 났어요.'));
    ans.appendChild(eb);
    if (item.error !== 'ABORTED') {
      var efoot = el('div', 'qa-answer-foot');
      var retry = el('button', 'btn-mini', '다시 시도');
      retry.type = 'button';
      retry.addEventListener('click', function () { retryQa(run, item); });
      efoot.appendChild(retry);
      ans.appendChild(efoot);
    }
  }

  var RESUMMARIZE_PROMPT = '위 \'내 의견(최대용)\'을 반영해 최종 결론을 다시 정리해 주세요. "## 최종 결론", "## 합의한 점", "## 맞선 쟁점", "## 추천 실행안", "## 확인이 필요한 것" 형식으로 간결하게 업데이트해 주세요.';

  function addHumanOpinion(run, text) {
    var item = { id: ++run.qaSeq, type: 'human', text: text, at: Date.now(), author: HUMAN_NAME };
    run.qa.push(item);
    renderQaItem(run, item);
    $('qa-input').value = '';
    updateNeurons(run);
    try { item._el.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) { /* 무시 */ }
    showToast('내 의견을 회의록에 남겼어요. 이어지는 질문과 재정리에 반영돼요.');
  }

  async function runQaRequest(run, item) {
    item.pending = true;
    item.startedAt = Date.now();
    item.ok = false;
    item.error = '';
    item.message = '';
    run.qaBusy = true;
    updateQaAnswerDom(run, item);
    updateQaForm();

    var payload = buildQaPayload(run, item.target, item.rawQuestion || item.question, !!item.isResummarize);
    var res = await callChat(run, payload);
    item.pending = false;

    if (run !== current) return;
    if (res.ok) {
      var picked = pickResult(item.target === 'moderator' ? 'moderator' : item.target, res);
      item.ok = true;
      item.text = picked.text;
      item.reasoning = picked.reasoning || '';
      item.model = picked.model;
      item.ms = picked.ms;
      item.usage = picked.usage;
      item.neurons = picked.neurons;
      item.truncated = picked.truncated;
      item.provider = picked.provider;
      item.engine = picked.engine || '';
    } else {
      item.ok = false;
      item.error = res.code;
      item.message = res.message;
      item.provider = item.target;
      if (res.code !== 'ABORTED' && !res.authHandled) run.hadError = true;
    }
    run.qaBusy = false;
    updateQaAnswerDom(run, item);
    updateQaForm();
    updateNeurons(run);
    try { if (item._el) item._el.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) { /* 무시 */ }
  }

  async function sendQa(opts) {
    opts = opts || {};
    var run = current;
    if (!run || !run.question || run.running) return;
    if (run.qaBusy) { showToast('앞선 답변을 기다리고 있어요.'); return; }

    var target = opts.target || qaTarget;
    var input = $('qa-input');
    var text = (opts.text !== undefined ? String(opts.text) : (input.value || '')).trim();
    if (!text) { showToast(target === 'human' ? '남길 의견을 입력해 주세요.' : '질문을 입력해 주세요.'); try { input.focus(); } catch (e) { /* 무시 */ } return; }
    if (text.length > MAX_QA_CHARS && opts.text === undefined) { showToast('질문·의견은 1000자 이내로 입력해 주세요.'); return; }

    if (target === 'human') {
      addHumanOpinion(run, text);
      return;
    }

    var item = {
      id: ++run.qaSeq, type: 'qa', target: target, question: text, rawQuestion: text,
      displayQuestion: opts.displayQuestion || '', isResummarize: !!opts.isResummarize,
      pending: true, startedAt: Date.now(), at: Date.now()
    };
    run.qa.push(item);
    if (opts.text === undefined) input.value = '';
    renderQaItem(run, item);
    runQaRequest(run, item);
  }

  function retryQa(run, item) {
    if (!run || run.qaBusy) return;
    runQaRequest(run, item);
  }

  /* ========================================================================
   *  회의록 내보내기 (Q&A · 내 의견 포함)
   * ====================================================================== */

  function describeRunMode(run) {
    var r1ok = run.selected.filter(function (p) { return run.results.r1[p] && run.results.r1[p].ok; });
    var names = r1ok.map(function (p) { return providerLabel(p); });
    if (!names.length) names = run.selected.map(function (p) { return providerLabel(p); });
    var kind = r1ok.length >= 2 ? '2라운드 교차 검증' : (r1ok.length === 1 ? '2라운드 자기 교차 검토' : '회의');
    return kind + ' + 사회자(' + (run.results.final && run.results.final.engine ? '엔진 ' + run.results.final.engine + ' · ' : '') + '중립 정리) · ' + names.join(' × ');
  }

  function buildTranscript(run, format) {
    var md = format !== 'txt';
    var L = [];
    var now = new Date();
    L.push(md ? '# AI 회의실 v2 회의록' : 'AI 회의실 v2 회의록');
    L.push('');
    L.push('- 일시: ' + formatDateTime(now));
    L.push('- 안건: ' + run.question);
    L.push('- 진행 방식: ' + describeRunMode(run));
    L.push('- 참여 AI: ' + run.selected.map(function (p) {
      return providerLabel(p) + (effectiveModelName(p) ? ' (' + effectiveModelName(p) + ')' : '');
    }).join(', '));
    var relayItems = (run.qa || []).filter(function (it) { return it.type === 'relay'; });
    if (relayItems.length) {
      var relayNames = [];
      relayItems.forEach(function (it) { var nm = relaySpeaker(it.vendor); if (relayNames.indexOf(nm) === -1) relayNames.push(nm); });
      L.push('- 외부 AI 의견(무료 웹 릴레이): ' + relayNames.join(', '));
    }

    function pushAnswer(res, title) {
      L.push('');
      if (res && res.ok) {
        var meta = [];
        if (res.model) meta.push(res.model);
        if (res.engine) meta.push('엔진 ' + res.engine);
        if (typeof res.ms === 'number') meta.push(fmtSec(res.ms));
        if (res.usage && res.usage.totalTokens) meta.push(fmtNum(res.usage.totalTokens) + ' 토큰');
        if (typeof res.neurons === 'number') meta.push('≈ ' + fmtNeurons(res.neurons) + ' 뉴런');
        var suffix = meta.length ? ' (' + meta.join(' · ') + ')' : '';
        L.push(md ? ('### ' + title + suffix) : ('■ ' + title + suffix));
        L.push(res.text || '');
        if (res.reasoning) L.push('_(사고 과정 ' + fmtNum(res.reasoning.length) + '자는 접어서 보관)_');
        if (res.truncated) L.push('(길이 제한에 닿아 일부 생략됨)');
      } else {
        L.push(md ? ('### ' + title + ' — 응답 없음') : ('■ ' + title + ' — 응답 없음'));
        L.push('사유: ' + (res && res.message ? res.message : '응답을 받지 못했어요.'));
      }
    }

    if (run.results.opening) {
      L.push('');
      L.push(md ? '## 사회자 개회 · 쟁점 정리' : '[사회자 개회 · 쟁점 정리]');
      pushAnswer(run.results.opening, '사회자');
    }

    var r1Ok = run.selected.filter(function (p) { return run.results.r1[p] && run.results.r1[p].ok; });
    L.push('');
    L.push(md ? ('## 1라운드 · ' + (r1Ok.length >= 2 ? '각자 답변' : '답변')) : ('[1라운드 · ' + (r1Ok.length >= 2 ? '각자 답변' : '답변') + ']'));
    var anyR1 = false;
    run.selected.forEach(function (p) {
      var res = run.results.r1[p];
      if (res) { anyR1 = true; pushAnswer(res, providerLabel(p) + ' 1라운드'); }
    });
    if (!anyR1) { L.push(''); L.push('(1라운드 응답이 없어요.)'); }

    var r2Ok = run.selected.filter(function (p) { return run.results.r2[p] && run.results.r2[p].ok; });
    if (r2Ok.length || r1Ok.length) {
      var solo = r1Ok.length < 2;
      L.push('');
      L.push(md ? ('## 2라운드 · ' + (solo ? '자기 교차 검토' : '교차 검증')) : ('[2라운드 · ' + (solo ? '자기 교차 검토' : '교차 검증') + ']'));
      r2Ok.forEach(function (p) {
        var title;
        if (solo) title = providerLabel(p) + ' — 자기 교차 검토';
        else {
          var others = r1Ok.filter(function (q) { return q !== p; }).map(function (q) { return providerLabel(q); });
          title = providerLabel(p) + ' — ' + others.join('·') + ' 답변 검토';
        }
        pushAnswer(run.results.r2[p], title);
      });
    }

    L.push('');
    L.push(md ? '## 최종 결론' : '[최종 결론]');
    var f = run.results.final;
    if (f && f.ok) {
      var fmeta = [];
      if (f.engine) fmeta.push('엔진 ' + f.engine);
      if (f.model) fmeta.push(f.model);
      if (typeof f.ms === 'number') fmeta.push(fmtSec(f.ms));
      if (f.usage && f.usage.totalTokens) fmeta.push(fmtNum(f.usage.totalTokens) + ' 토큰');
      if (typeof f.neurons === 'number') fmeta.push('≈ ' + fmtNeurons(f.neurons) + ' 뉴런');
      var line = '정리: 사회자 (' + fmeta.join(' · ') + ')';
      L.push(md ? ('_' + line + '_') : line);
      L.push('');
      L.push(f.text || '');
    } else {
      L.push('');
      L.push('사유: ' + (f && f.message ? f.message : '최종 결론을 만들지 못했어요.'));
    }

    // 추가 질문 · 내 의견 · 외부 AI 웹 릴레이
    if (run.qa && run.qa.length) {
      L.push('');
      L.push(md ? '## 추가 질문 · 내 의견 · 외부 AI 웹 릴레이 (Q&A)' : '[추가 질문 · 내 의견 · 외부 AI 웹 릴레이 (Q&A)]');
      run.qa.forEach(function (item) {
        L.push('');
        if (item.type === 'relay') {
          L.push(md ? ('**' + relayBadge(item.vendor) + ' — 외부 AI 의견:**') : (relayBadge(item.vendor) + ' — 외부 AI 의견:'));
          L.push(item.text || '');
          return;
        }
        if (item.type === 'human') {
          L.push(md ? ('**내 의견 — ' + HUMAN_NAME + ' (사람):** ' + item.text) : ('내 의견 — ' + HUMAN_NAME + ' (사람): ' + item.text));
          return;
        }
        var qText = item.displayQuestion || item.question;
        L.push(md ? ('**Q. (' + qaTargetName(item.target) + ') ' + qText + '**') : ('Q. (' + qaTargetName(item.target) + ') ' + qText));
        if (item.ok) {
          var am = [];
          if (item.engine) am.push('엔진 ' + item.engine);
          if (item.model) am.push(item.model);
          if (typeof item.ms === 'number') am.push(fmtSec(item.ms));
          if (item.usage && item.usage.totalTokens) am.push(fmtNum(item.usage.totalTokens) + ' 토큰');
          if (typeof item.neurons === 'number') am.push('≈ ' + fmtNeurons(item.neurons) + ' 뉴런');
          L.push('A. (' + qaTargetName(item.target) + (am.length ? ' · ' + am.join(' · ') : '') + ')');
          L.push(item.text || '');
        } else {
          L.push('A. 응답 없음 — ' + (item.message || '오류'));
        }
      });
    }

    var s = sumNeurons(run);
    L.push('');
    L.push('---');
    if (s.count > 0) L.push('Workers AI 예상 사용량: 약 ' + fmtNeurons(s.total) + ' 뉴런 (하루 무료 10,000 뉴런)');
    L.push('생성: AI 회의실 v2.0 · https://daeyongchoi.github.io/ai-council-mvp/');
    return L.join('\n');
  }

  function onCopyAll() {
    if (!current || !current.question) return;
    var text = buildTranscript(current, 'md');
    copyText(text).then(function (ok) {
      showToast(ok ? '회의록 전체(Q&A·내 의견·외부 AI 웹 릴레이 포함)를 복사했어요.' : '복사가 막혀 있어요. .txt 저장을 눌러 주세요.');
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

    var openingToggle = $('opening-toggle');
    if (openingToggle) openingToggle.addEventListener('change', function () { updateStartState(); });

    $('btn-start').addEventListener('click', startMeeting);
    $('btn-stop').addEventListener('click', stopMeeting);
    $('btn-copy-all').addEventListener('click', onCopyAll);
    $('btn-download-md').addEventListener('click', function () { onDownload('md'); });
    $('btn-download-txt').addEventListener('click', function () { onDownload('txt'); });
    var memMeetingBtn = $('btn-mem-from-meeting');
    if (memMeetingBtn) memMeetingBtn.addEventListener('click', saveMeetingToMemory);
    $('btn-retry').addEventListener('click', function () { startMeeting(); });
    $('btn-new-meeting').addEventListener('click', onNewMeeting);

    // 기억함 (v2.2)
    var memAddBtn = $('btn-mem-add');
    if (memAddBtn) memAddBtn.addEventListener('click', addMemoryFromForm);
    var memCopyAllBtn = $('btn-mem-copy-all');
    if (memCopyAllBtn) memCopyAllBtn.addEventListener('click', copyAllMemories);
    var memInput = $('mem-input');
    if (memInput) memInput.addEventListener('keydown', function (ev) {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
        ev.preventDefault();
        addMemoryFromForm();
      }
    });
    Array.prototype.slice.call(document.querySelectorAll('.mem-filter')).forEach(function (btn) {
      btn.addEventListener('click', function () {
        memFilter = btn.getAttribute('data-cat') || '전체';
        Array.prototype.slice.call(document.querySelectorAll('.mem-filter')).forEach(function (b) {
          b.classList.toggle('is-active', b === btn);
        });
        renderMemories();
      });
    });

    $('btn-qa-send').addEventListener('click', function () { sendQa(); });
    $('qa-input').addEventListener('keydown', function (ev) {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
        ev.preventDefault();
        sendQa();
      }
    });

    // 외부 AI 무료 웹 릴레이 (Claude · ChatGPT 복붙 참여)
    ['claude', 'chatgpt'].forEach(function (k) {
      var a = $('relay-target-' + k);
      if (a) a.addEventListener('click', function () { relayVendor = k; renderRelayTargets(); });
    });
    var relayCopyBtn = $('btn-relay-copy');
    if (relayCopyBtn) relayCopyBtn.addEventListener('click', onRelayCopyPrompt);
    var relayAddBtn = $('btn-relay-add');
    if (relayAddBtn) relayAddBtn.addEventListener('click', onRelayAdd);
    var relayInput = $('relay-input');
    if (relayInput) relayInput.addEventListener('keydown', function (ev) {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
        ev.preventDefault();
        onRelayAdd();
      }
    });
    var relayFbText = $('relay-fallback-text');
    if (relayFbText) relayFbText.addEventListener('focus', function () { try { relayFbText.select(); } catch (e) { /* 무시 */ } });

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

  /* =====================================================================
   *  기억함 (v2.2 — localStorage 브라우저 저장)
   * ===================================================================== */
  var MEM_STORAGE_KEY = 'ai_council_memory_v1';
  var memFilter = '전체';

  function loadMemories() {
    try {
      var raw = localStorage.getItem(MEM_STORAGE_KEY);
      if (!raw) return [];
      var arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function saveMemories(list) {
    try { localStorage.setItem(MEM_STORAGE_KEY, JSON.stringify(list)); } catch (e) { /* 무시 */ }
  }

  function fmtMemDate(ts) {
    var d = new Date(ts || Date.now());
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function addMemoryItem(cat, text) {
    var clean = String(text || '').trim();
    if (!clean) return false;
    var list = loadMemories();
    list.unshift({
      id: 'm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      cat: cat || '결정',
      text: clean.slice(0, 2000),
      createdAt: Date.now()
    });
    saveMemories(list);
    renderMemories();
    return true;
  }

  function addMemoryFromForm() {
    var catEl = $('mem-cat');
    var inputEl = $('mem-input');
    if (!inputEl) return;
    var text = inputEl.value.trim();
    if (!text) {
      showToast('기억할 내용을 입력해 주세요.', 'warn');
      try { inputEl.focus(); } catch (e) { /* 무시 */ }
      return;
    }
    addMemoryItem(catEl ? catEl.value : '결정', text);
    inputEl.value = '';
    showToast('기억함에 담았어요.', 'ok');
  }

  function saveMeetingToMemory() {
    var run = current;
    var latest = latestResummary(run);
    var body = latest && latest.text ? latest.text : (run && run.results && run.results.final && run.results.final.ok ? run.results.final.text : '');
    if (!body) {
      showToast('담을 최종 결론이 아직 없어요.', 'warn');
      return;
    }
    var topic = run && run.question ? ('[안건] ' + run.question.trim().slice(0, 120) + '\n\n') : '';
    var summary = body.trim().slice(0, 1800);
    addMemoryItem('결정', topic + summary);
    showToast('회의 결론을 기억함에 담았어요!', 'ok');
    var card = $('memory-card');
    if (card) { try { card.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { /* 무시 */ } }
  }

  function copyAllMemories() {
    var list = loadMemories();
    if (!list.length) return;
    var out = ['# AI 회의실 기억함 (' + list.length + '건)', ''];
    list.forEach(function (item) {
      out.push('- [' + (item.cat || '결정') + '] (' + fmtMemDate(item.createdAt) + ') ' + item.text);
    });
    copyText(out.join('\n')).then(function (ok) {
      showToast(ok ? '전체 기억을 복사했어요.' : '복사에 실패했어요.', ok ? 'ok' : 'warn');
    });
  }

  function renderMemories() {
    var listEl = $('mem-list');
    var countEl = $('mem-count');
    var copyAllBtn = $('btn-mem-copy-all');
    if (!listEl) return;

    var all = loadMemories();
    if (countEl) countEl.textContent = all.length + '개';
    if (copyAllBtn) copyAllBtn.disabled = all.length === 0;

    var shown = memFilter === '전체' ? all : all.filter(function (item) { return item.cat === memFilter; });
    listEl.innerHTML = '';
    if (!shown.length) {
      var empty = el('div', 'mem-empty', all.length ? '선택한 분류에 저장된 기억이 없어요.' : '아직 저장된 기억이 없어요. 위에서 직접 추가하거나 회의가 끝난 뒤 [결론 기억함에 담기]를 눌러 보세요.');
      listEl.appendChild(empty);
      return;
    }

    shown.forEach(function (item) {
      var row = el('article', 'mem-item');
      var head = el('div', 'mem-item-head');
      var badge = el('span', 'mem-cat-badge', item.cat || '결정');
      badge.setAttribute('data-cat', item.cat || '결정');
      head.appendChild(badge);
      head.appendChild(el('span', 'mem-date', fmtMemDate(item.createdAt)));
      row.appendChild(head);
      row.appendChild(el('p', 'mem-text', item.text || ''));

      var actions = el('div', 'mem-item-actions');
      var copyBtn = el('button', 'btn-mini', '복사');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', function () {
        copyText('[' + (item.cat || '결정') + '] ' + (item.text || '')).then(function (ok) {
          showToast(ok ? '기억을 복사했어요.' : '복사에 실패했어요.', ok ? 'ok' : 'warn');
        });
      });
      var delBtn = el('button', 'btn-mini mem-del', '삭제');
      delBtn.type = 'button';
      delBtn.addEventListener('click', function () {
        var next = loadMemories().filter(function (x) { return x.id !== item.id; });
        saveMemories(next);
        renderMemories();
        showToast('기억을 삭제했어요.', 'ok');
      });
      actions.appendChild(copyBtn);
      actions.appendChild(delBtn);
      row.appendChild(actions);
      listEl.appendChild(row);
    });
  }

  function init() {
    initTheme();
    bindEvents();
    passcode = loadPasscode();
    renderRelayTargets();
    renderMemories();
    renderHealth();
    initAuth().catch(function (e) {
      try { console.error('[ai-council] auth init error:', e && e.message ? e.message : String(e)); } catch (e2) { /* 무시 */ }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

})();
