const http = require('node:http');
let heldAdmissions = 0;
const retriesServed = new Map();
let laterHookRequests = 0;
http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/control/context-provenance') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ laterHookRequests }));
  }
  if (req.method === 'GET' && req.url === '/control/held-admissions') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ count: heldAdmissions }));
  }
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    res.writeHead(501, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Outside the synthetic contract' }));
  }
  const body = req.body;
  if ((body?.model !== 'synthetic' && body?.model !== 'secondary') || !Array.isArray(body.messages)) {
    res.writeHead(400, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Expected synthetic chat messages' }));
  }
  const input = JSON.stringify(body.messages);
  if (input.includes('Synthetic later hook instructions.')) laterHookRequests++;
  const cookieText = input.includes('SYNTHETIC_COOKIE_HEADERS')
    ? 'Cookie: session=synthetic-first-cookie; auth=synthetic-second-cookie\r\n'
      + 'sEt-CoOkIe: id="synthetic-set-cookie"; Path=/synthetic-cookie-path; HttpOnly, next=synthetic-next-cookie\r\n'
      + 'Cookie: fold=synthetic-fold-first;\r\n auth=synthetic-fold-second\r\nWork after cookies.' : null;
  if (input.includes('SYNTHETIC_HELD_ADMISSION')) heldAdmissions++;
  const system = body.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
  const retryScope = system.match(/Working directory: ([^\r\n]+)/)?.[1];
  const retryServed = retriesServed.get(retryScope) ?? 0;
  if (body.stream && retryScope && input.includes('SYNTHETIC_PROVIDER_RETRY') && retryServed < 3) {
    retriesServed.set(retryScope, retryServed + 1);
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
    return res.end(JSON.stringify({ error: { message: 'Synthetic retry synthetic-secret-42 Bearer synthetic-retry-token', type: 'rate_limit' } }));
  }
  if (input.includes('SYNTHETIC_AGENT_FAILURE')) {
    res.writeHead(400, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'Synthetic agent failure', type: 'invalid_request_error' } }));
  }
  const text = 'Respuesta autorizada. clave synthetic-secret-42.';
  const base = { id: 'chatcmpl-synthetic', created: 1, model: 'synthetic' };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ...base, object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ ...base,
    object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  const usage = () => {
    if (!input.includes('SYNTHETIC_USAGE_')) return;
    const [prompt_tokens, completion_tokens] = input.includes('SYNTHETIC_USAGE_B') ? [31, 13] : [11, 7];
    res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [],
      usage: { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens } })}\n\n`);
  };
  const delegate = body.tools?.find(tool => tool.function?.name === 'subagent');
  const unknownInput = input.includes('SYNTHETIC_ACTION_UNKNOWN');
  const action = body.tools?.find(tool => tool.function?.name === 'synthetic_actions_inspect');
  const actionResults = body.messages.filter(message => message.role === 'tool').length;
  const artifact = body.tools?.find(tool => tool.function?.name === 'synthetic_deliverable');
  const turn = body.messages.slice(body.messages.findLastIndex(message => message.role === 'user'));
  const artifactInput = JSON.stringify(turn);
  if (artifact && delegate && input.includes('SYNTHETIC_DELIVERABLE_TREE') && actionResults === 0
    && !turn.some(message => message.role === 'tool')) {
    const prompts = ['SYNTHETIC_DELIVERABLE_PRODUCE delegated child',
      'SYNTHETIC_DELIVERABLE_LIMITS delegated child', 'Hijo observado sin entregables'];
    send({ role: 'assistant', tool_calls: [
      { index: 0, id: 'call_synthetic_deliverable', type: 'function',
        function: { name: artifact.function.name, arguments: JSON.stringify({ mode: 'produce' }) } },
      ...prompts.map((prompt, index) => ({ index: index + 1,
        id: `call_synthetic_delegate_${index}`, type: 'function', function: { name: delegate.function.name,
          arguments: JSON.stringify({ agent: 'synthetic-branch', description: 'Synthetic delegated work',
            prompt: `${prompt} synthetic-secret-42`, background: true }) } })),
    ] });
    send({}, 'tool_calls');
    return res.end('data: [DONE]\n\n');
  }
  if (artifact && artifactInput.includes('SYNTHETIC_DELIVERABLE_') && !turn.some(message => message.role === 'tool')) {
    send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_synthetic_deliverable', type: 'function',
      function: { name: artifact.function.name, arguments: JSON.stringify({ mode: artifactInput.includes('SYNTHETIC_DELIVERABLE_LIMITS')
        ? 'limits' : artifactInput.includes('SYNTHETIC_DELIVERABLE_CONSULT') ? 'consult' : 'produce' }) } }] });
    send({}, 'tool_calls');
    return res.end('data: [DONE]\n\n');
  }
  const recovering = input.includes('SYNTHETIC_ACTION_RECOVERY');
  const fileOnly = input.includes('SYNTHETIC_ACTION_FILE');
  const human = input.includes('SYNTHETIC_HUMAN');
  const question = body.tools?.find(tool => tool.function?.name === 'question');
  const skill = body.tools?.find(tool => tool.function?.name === 'skill');
  const execute = body.tools?.find(tool => tool.function?.name === 'execute' && tool.function.parameters?.properties?.code);
  const write = body.tools?.find(tool => tool.function?.name === 'write');
  const nativeRead = body.tools?.find(tool => tool.function?.name === 'read');
  if (write && nativeRead && input.includes('SYNTHETIC_NATIVE_DELIVERABLE') && actionResults < 2) {
    send({ role: 'assistant', tool_calls: [{ index: 0, id: actionResults ? 'call_synthetic_read' : 'call_synthetic_write', type: 'function',
      function: { name: (actionResults ? nativeRead : write).function.name, arguments: JSON.stringify({
        path: 'native.txt', ...actionResults ? {} : { content: 'Synthetic native result.' },
      }) } }] });
    send({}, 'tool_calls');
    return res.end('data: [DONE]\n\n');
  }
  if (input.includes('SYNTHETIC_SKILL_LOAD') && actionResults === 0 && (skill || execute)) {
    send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_synthetic_skill', type: 'function',
      function: { name: (skill || execute).function.name, arguments: JSON.stringify(skill ? { id: 'transformed' }
        : { code: 'return await tools.skill({ id: "transformed" })' }) } }] });
    send({}, 'tool_calls');
    return res.end('data: [DONE]\n\n');
  }
  if (human && question && actionResults === 0) {
    send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_synthetic_question', type: 'function',
      function: { name: question.function.name, arguments: JSON.stringify({ questions: [{
        question: 'Choose synthetic-secret-42', header: 'Synthetic question',
        options: [{ label: 'Proceed synthetic-secret-42', description: 'Authorized option' }] }] }) } }] });
    send({}, 'tool_calls');
    return res.end('data: [DONE]\n\n');
  }
  if ((input.includes('SYNTHETIC_ACTION_SUCCESS') || input.includes('SYNTHETIC_ACTION_HOLD') || recovering || human || fileOnly || unknownInput)
    && action && actionResults < (recovering || human ? 2 : 1)) {
    send({ role: 'assistant', tool_calls: [{ index: 0,
      id: recovering ? `call_synthetic_action_${actionResults + 1}` : 'call_synthetic_action', type: 'function',
      function: { name: action.function.name, arguments: JSON.stringify({ mode: human ? 'approval'
        : input.includes('SYNTHETIC_ACTION_HOLD') ? 'hold' : fileOnly ? 'file'
          : recovering && actionResults === 0 ? 'failure' : 'success', payload: {
        ...(cookieText ? { cookieText } : {}),
        ...(input.includes('SYNTHETIC_SCALAR_VALUES') ? { code: 986120443, enabled: true, disabled: false,
          safe: 42, cookieText: '986120443' } : {}),
        ...(unknownInput ? { opaque: Array.from({ length: 40 }).reduce(value => ({ nested: value }),
          { text: 'synthetic-unknown-payload-secret' }) } : {}),
        work: 'Authorized synthetic-secret-42', escaped: 'synthetic-escaped-"credential"', nested: { password: 'synthetic-input-password',
          authorization: 'synthetic-input-authorization', headers: { 'X-Api-Key': 'synthetic-x-api-key' } } } }) } }] });
    send({}, 'tool_calls');
    return res.end('data: [DONE]\n\n');
  }
  if (delegate && input.includes('SYNTHETIC_USAGE_TREE') && !body.messages.some(message => message.role === 'tool')) {
    send({ role: 'assistant', tool_calls: [0, 1].map(index => ({ index,
      id: `call_synthetic_usage_${index}`, type: 'function', function: { name: delegate.function.name,
        arguments: JSON.stringify({ agent: 'synthetic-branch', description: 'Synthetic usage tree child',
          prompt: 'SYNTHETIC_USAGE_B delegated child synthetic-secret-42', background: true }) } })) });
    send({}, 'tool_calls');
    return res.end('data: [DONE]\n\n');
  }
  if (delegate && !body.messages.some(message => message.role === 'tool')) {
    const prompts = input.includes('SYNTHETIC_TREE_ROOT')
      ? ['SYNTHETIC_TREE_BRANCH nested', 'SYNTHETIC_TREE_LEAF sibling']
      : input.includes('SYNTHETIC_TREE_BRANCH') ? ['SYNTHETIC_TREE_LEAF nested'] : [];
    if (prompts.length) {
      send({ role: 'assistant', tool_calls: prompts.map((prompt, index) => ({ index,
        id: `call_synthetic_delegate_${index}`, type: 'function', function: { name: delegate.function.name,
          arguments: JSON.stringify({ agent: 'synthetic-branch', description: 'Synthetic delegated work',
            prompt: `${prompt} synthetic-secret-42${input.includes('SYNTHETIC_LONG_RUNNING') ? ' SYNTHETIC_LONG_RUNNING' : ''}`,
            background: true }) } })) });
      send({}, 'tool_calls');
      return res.end('data: [DONE]\n\n');
    }
  }
  const tool = body.tools?.find(tool => tool.function?.name === 'execute' && tool.function.parameters?.properties?.code);
  if (input.includes('SYNTHETIC_TOOL_FAILURE') && tool && !body.messages.some(message => message.role === 'tool')) {
    send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_synthetic_failure', type: 'function',
      function: { name: tool.function.name, arguments: JSON.stringify({ code: 'throw new Error("Synthetic tool failure")' }) } }] });
    send({}, 'tool_calls');
    return res.end('data: [DONE]\n\n');
  }
  send({ role: 'assistant', content: 'Respuesta autorizada. clave synthetic-' });
  await new Promise(resolve => {
    const timer = setTimeout(resolve, input.includes('SYNTHETIC_LONG_RUNNING') ? 30000
      : input.includes('SYNTHETIC_TREE_LEAF') ? 1200 : 300);
    res.on('close', () => { clearTimeout(timer); resolve(); });
  });
  if (res.destroyed) return;
  send({ content: 'secret-42.' + (cookieText ? '\n' + cookieText : '') });
  send({}, input.includes('SYNTHETIC_BLOCKED') ? 'content_filter' : 'stop');
  usage();
  res.end('data: [DONE]\n\n');
}).listen(process.env.PORT);
