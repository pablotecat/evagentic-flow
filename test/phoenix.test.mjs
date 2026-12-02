import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { loadAppConfig } from '../webapp/server.mjs';
import { createPhoenix, phoenixTraceID, phoenixEligibility, projectPhoenixTrace,
  sendPhoenixTrace, verifyPhoenixTrace } from '../webapp/phoenix.mjs';

const temporary = process.env.OPENCODE_TEST_TMP ?? (process.platform === 'win32'
  ? join(process.env.LOCALAPPDATA, 'Temp/opencode') : tmpdir());

const labelMetric = (value, source) => ({ value, status: value === null ? 'unknown' : 'observed',
  source: value === null ? null : source, scope: 'model-step' });

const step = (sessionID, overrides = {}) => ({
  diagnosticVersion: 1, type: 'diagnostic.model-step', sessionID, executionID: null,
  messageID: `msg_${sessionID}_step`, callID: null,
  model: labelMetric({ providerID: 'synthetic', id: 'model-a' }, 'opencode.event.session.step.started.model'),
  tokens: { ...labelMetric({ input: 11, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
    'opencode.event.session.step.ended.tokens'), basis: 'runtime-normalized-unverified', providerReported: null },
  costUSD: { ...labelMetric(0.042, 'opencode.event.session.step.ended.cost'),
    basis: 'runtime-estimate-not-invoice' },
  startedAt: 1700000001000, streamedAt: 1700000002200, endedAt: 1700000004000,
  elapsedMs: 3000, providerBodyMs: 1200, outcome: 'ended', finish: 'stop', error: null,
  state: 'ended', ...overrides,
});

const captureRow = (overrides = {}) => ({ schemaVersion: 1, captureID: 'cap-00000000-0000-0000-0000-000000000001',
  arrival: 1, observedAt: 1700000000123, source: 'opencode.event', eventID: 'evt-synthetic',
  sourceTime: null, sourceSequence: null, sourceVersion: 1, sourceAggregateID: 'agg-root',
  projectID: 'flujolibre', sessionID: null, executionID: null, messageID: null, ordinal: 1,
  content: null, status: 'captured', omissions: [], redactions: [], ...overrides });

const execution = { id: '11111111-2222-3333-4444-555555555555', status: 'succeeded',
  dispatch: 'admitted', createdAt: 1700000000000, finishedAt: 1700000005000 };

const evidence = {
  ok: true,
  recorderFailed: false,
  rows: [
    captureRow({ type: 'session.execution.started', sessionID: 'ses_ROOTAAAA', sourceTime: 1700000000001,
      sourceSequence: 1, lifecycle: { phase: 'started', reason: null, error: null, pendingWork: null } }),
    captureRow({ type: 'session.inbox.enqueued', sessionID: 'ses_ROOTAAAA', messageID: 'msg_assignment1',
      sourceTime: 1700000000050, sourceSequence: 2,
      content: { role: 'user', text: 'Encargo sintético. clave synthetic-secret-42. C:\\real\\path.txt' } }),
    captureRow({ type: 'session.text.ended', sessionID: 'ses_ROOTAAAA', messageID: 'msg_response1',
      sourceTime: 1700000004500, sourceSequence: 3,
      content: { role: 'assistant', text: 'Respuesta con synthetic-secret-42' } }),
    captureRow({ type: 'session.execution.succeeded', sessionID: 'ses_ROOTAAAA', sourceTime: 1700000004999,
      sourceSequence: 4, lifecycle: { phase: 'succeeded', reason: null, error: null, pendingWork: null } }),
    captureRow({ type: 'session.execution.started', sessionID: 'ses_CHILDAABB', parentSessionID: 'ses_ROOTAAAA',
      sourceAggregateID: 'agg-child', sourceTime: 1700000000400, sourceSequence: 1,
      lifecycle: { phase: 'started', reason: null, error: null, pendingWork: null } }),
    captureRow({ type: 'session.execution.interrupted', sessionID: 'ses_CHILDAABB', parentSessionID: 'ses_ROOTAAAA',
      sourceAggregateID: 'agg-child', sourceTime: 1700000003900, sourceSequence: 2,
      lifecycle: { phase: 'interrupted', reason: 'user', error: null, pendingWork: null } }),
    captureRow({ type: 'session.execution.started', sessionID: 'ses_SIBLINGAA', parentSessionID: 'ses_ROOTAAAA',
      sourceAggregateID: 'agg-sibling', sourceTime: 1700000000600, sourceSequence: 1,
      lifecycle: { phase: 'started', reason: null, error: null, pendingWork: null } }),
  ],
  gaps: [{ captureID: 'cap-00000000-0000-0000-0000-000000000002', arrival: 9, observedAt: 1700000003000,
    scope: 'capture', reason: 'unrecognized-session-envelope' }],
};

const trace = {
  ok: true,
  readable: true,
  selectedSessionID: 'ses_ROOTAAAA',
  tree: {
    sessionIDs: ['ses_ROOTAAAA', 'ses_CHILDAABB', 'ses_SIBLINGAA'],
    nodes: [
      { sessionID: 'ses_ROOTAAAA', isViewRoot: true, agentIDs: ['build'], observedParents: [],
        delegations: [], relation: 'view-root' },
      { sessionID: 'ses_CHILDAABB', isViewRoot: false, agentIDs: [], observedParents: ['ses_ROOTAAAA'],
        delegations: [{ parentSessionID: 'ses_ROOTAAAA', callID: 'cal_delegat1',
          evidence: { captureID: 'cap-1', arrival: 5, eventID: null, type: 'session.tool.called' } }],
        relation: 'delegation-call-observed' },
      { sessionID: 'ses_SIBLINGAA', isViewRoot: false, agentIDs: [], observedParents: ['ses_ROOTAAAA'],
        delegations: [], relation: 'parent-observed-call-unknown' },
    ],
  },
  metrics: {
    steps: [
      step('ses_ROOTAAAA'),
      step('ses_CHILDAABB', { messageID: null, startedAt: null, endedAt: null, streamedAt: null,
        providerBodyMs: null, elapsedMs: null }),
    ],
  },
  tools: { attempts: [{ sessionID: 'ses_ROOTAAAA', toolName: 'synthetic.actions.inspect' },
    { sessionID: 'ses_ROOTAAAA', toolName: 'hidden_tool' }] },
  skills: { observed: [{ sessionID: 'ses_ROOTAAAA', skill: { id: 'observed' } },
    { sessionID: 'ses_ROOTAAAA', skill: { id: 'not_listed' } }] },
};

const traceWithForeignStep = { ...trace, metrics: { steps: [...trace.metrics.steps,
  step('ses_ROOTAAAA', { messageID: 'msg_foreignstep',
    model: labelMetric({ providerID: 'openai', id: 'gpt-x' }, 'opencode.event.session.step.started.model'),
    outcome: 'failed', finish: 'error', tokens: { ...labelMetric(null, ''), basis: 'runtime-normalized-unverified',
      providerReported: null }, costUSD: { ...labelMetric(null, ''),
      basis: 'runtime-estimate-not-invoice' } })] } };

const phoenix = createPhoenix({ baseURL: 'http://127.0.0.1:6100', syntheticProviders: ['synthetic'],
  labels: { providers: ['synthetic'], models: ['synthetic/model-a'],
    tools: ['synthetic.actions.inspect'], skills: ['observed'] } });

test('phoenix sólo se habilita con destino loopback y proveedores sintéticos declarados', () => {
  assert.equal(createPhoenix(), null);
  assert.equal(createPhoenix(null), null);
  assert.throws(() => createPhoenix({ baseURL: 'http://phoenix.example.com:6006', syntheticProviders: ['synthetic'] }),
    /baseURL must target loopback/);
  assert.throws(() => createPhoenix({ baseURL: 'http://127.0.0.1:6006/traces', syntheticProviders: ['synthetic'] }),
    /baseURL must target loopback/);
  assert.throws(() => createPhoenix({ baseURL: 'http://0.0.0.0:6006', syntheticProviders: ['synthetic'] }),
    /baseURL must target loopback/);
  assert.throws(() => createPhoenix({ baseURL: 'http://127.0.0.1:6006' }), /syntheticProviders/);
  assert.throws(() => createPhoenix({ baseURL: 'http://127.0.0.1:6006', syntheticProviders: [] }), /syntheticProviders/);
  assert.throws(() => createPhoenix({ baseURL: 'http://127.0.0.1:6006', syntheticProviders: ['synthetic'],
    labels: { models: ['bad label value with newlines\n'] } }), /labels/);
  assert.throws(() => createPhoenix({ baseURL: 'http://127.0.0.1:6006', syntheticProviders: ['synthetic'],
    unexpected: true }), /unknown keys/);
  assert.ok(phoenix);
});

test('la configuración local no versionada no puede habilitar la exportación a phoenix', async () => {
  const root = await mkdtemp(join(temporary, 'phoenix-config-'));
  const project = join(root, 'project');
  await mkdir(project, { recursive: true });
  const config = { version: 1, opencodeURL: 'http://127.0.0.1:4096', opencodePassword: 'x',
    projectDirectory: project, captureDirectory: join(root, 'capture'),
    dataDirectory: join(root, 'data'), phoenix: { baseURL: 'http://127.0.0.1:6006' } };
  const configPath = join(root, 'webapp.local.json');
  await writeFile(configPath, JSON.stringify(config));
  await assert.rejects(loadAppConfig(configPath), /unknown keys/);
});

test('la proyección contiene sólo campos estructurales de la lista permitida', () => {
  const projection = projectPhoenixTrace({ execution, evidence, trace: traceWithForeignStep, phoenix });
  assert.ok(projection.ok);
  const allowedAttributes = new Set(['openinference.span.kind', 'evagentic.action',
    'evagentic.status', 'evagentic.dispatch', 'evagentic.capture_gap_rows', 'evagentic.orphaned_references',
    'evagentic.relation', 'evagentic.phase', 'evagentic.tools_observed', 'evagentic.skills_observed',
    'evagentic.steps_without_observed_start', 'evagentic.outcome', 'evagentic.finish',
    'llm.model_name', 'evagentic.provider', 'llm.token_count.prompt', 'llm.token_count.completion',
    'llm.token_count.total', 'evagentic.tokens_basis', 'evagentic.tokens_source',
    'evagentic.opencode_cost_estimate_usd', 'evagentic.cost_basis', 'evagentic.cost_source',
    'evagentic.time_to_first_fragment_ms', 'openinference.project.name', 'service.name']);
  const allowedSpanKeys = new Set(['traceId', 'spanId', 'parentSpanId', 'name', 'kind',
    'startTimeUnixNano', 'endTimeUnixNano', 'status', 'attributes']);
  const scopeSpans = projection.payload.resourceSpans[0].scopeSpans;
  assert.equal(scopeSpans.length, 1);
  assert.equal(scopeSpans[0].scope.name, 'evagentic.webapp.phoenix');
  const spans = scopeSpans[0].spans;
  assert.ok(spans.length >= 5);
  const resourceAttributes = projection.payload.resourceSpans[0].resource.attributes;
  assert.deepEqual(resourceAttributes.map(attribute => attribute.key).sort(),
    ['openinference.project.name', 'service.name']);
  assert.deepEqual(resourceAttributes.find(attribute => attribute.key === 'openinference.project.name'),
    { key: 'openinference.project.name', value: { stringValue: 'Flujo en Proyecto' } });
  for (const span of spans) {
    for (const key of Object.keys(span)) assert.ok(allowedSpanKeys.has(key), `unexpected span key ${key}`);
    for (const attribute of span.attributes) {
      assert.ok(allowedAttributes.has(attribute.key), `unexpected attribute ${attribute.key}`);
    }
    assert.match(span.traceId, /^[0-9a-f]{32}$/);
    assert.match(span.spanId, /^[0-9a-f]{16}$/);
    assert.match(span.startTimeUnixNano, /^\d+$/);
    assert.equal(span.traceId, projection.traceID);
  }
  const serialized = JSON.stringify(projection.payload);
  for (const forbidden of ['ses_ROOTAAAA', 'ses_CHILDAABB', 'ses_SIBLINGAA', 'msg_assignment1', 'msg_response1',
    'msg_foreignstep', 'cal_delegat1', 'flujolibre', 'synthetic-secret-42', 'real\\path.txt', 'hidden_tool',
    'not_listed', 'openai', 'gpt-x', 'agg-root', 'cap-00000000', 'Encargo sintético', 'Respuesta con',
    'build', 'evt-synthetic']) {
    assert.ok(!serialized.includes(forbidden), `payload leaked ${forbidden}`);
  }
});

test('la correlación usa identificadores opacos, estables y relaciones acreditadas', () => {
  const projection = projectPhoenixTrace({ execution, evidence, trace: traceWithForeignStep, phoenix });
  const spans = projection.payload.resourceSpans[0].scopeSpans[0].spans;
  const byName = name => spans.filter(span => span.name === name);
  const executionSpan = byName('execution');
  assert.equal(executionSpan.length, 1);
  assert.equal(executionSpan[0].parentSpanId, undefined);
  assert.equal(executionSpan[0].status.code, 1);
  const sessions = byName('session');
  assert.equal(sessions.length, 3);
  const byRelation = relation => sessions.find(span =>
    span.attributes.some(attribute => attribute.key === 'evagentic.relation'
      && attribute.value.stringValue === relation));
  assert.equal(byRelation('view-root').parentSpanId, executionSpan[0].spanId);
  const delegated = byRelation('delegation-call-observed');
  assert.equal(delegated.parentSpanId, byRelation('view-root').spanId);
  const parentObserved = byRelation('parent-observed-call-unknown');
  assert.equal(parentObserved.parentSpanId, executionSpan[0].spanId);
  const rootSession = byRelation('view-root');
  const phase = rootSession.attributes.find(attribute => attribute.key === 'evagentic.phase');
  assert.equal(phase.value.stringValue, 'succeeded');
  const childSession = byRelation('delegation-call-observed');
  const childPhase = childSession.attributes.find(attribute => attribute.key === 'evagentic.phase');
  assert.equal(childPhase.value.stringValue, 'interrupted');
  const steps = byName('model-step');
  assert.equal(steps.length, 2);
  for (const stepSpan of steps) assert.ok(sessions.some(session => session.spanId === stepSpan.parentSpanId));
  const repeated = projectPhoenixTrace({ execution, evidence, trace: traceWithForeignStep, phoenix });
  assert.deepEqual(repeated.payload, projection.payload);
  const other = projectPhoenixTrace({ execution: { ...execution, id: '99999999-8888-7777-6666-555555555555' },
    evidence, trace: traceWithForeignStep, phoenix });
  assert.notEqual(other.traceID, projection.traceID);
});

test('la traza mínima conserva modelo, tokens normalizados y coste estimado con su fuente', () => {
  const projection = projectPhoenixTrace({ execution, evidence, trace: traceWithForeignStep, phoenix });
  const spans = projection.payload.resourceSpans[0].scopeSpans[0].spans;
  const executionSpan = spans.find(span => span.name === 'execution');
  const gapRows = executionSpan.attributes.find(attribute => attribute.key === 'evagentic.capture_gap_rows');
  assert.equal(gapRows.value.intValue, '1');
  const childSession = spans.find(span => span.attributes.some(attribute =>
    attribute.key === 'evagentic.relation' && attribute.value.stringValue === 'delegation-call-observed'));
  const childGaps = childSession.attributes.find(attribute =>
    attribute.key === 'evagentic.steps_without_observed_start');
  assert.equal(childGaps.value.intValue, '1');
  const foreign = spans.find(span => span.attributes.some(attribute =>
    attribute.key === 'evagentic.outcome' && attribute.value.stringValue === 'failed'));
  assert.equal(foreign.status.code, 2);
  assert.ok(foreign.attributes.every(attribute => attribute.key !== 'llm.model_name'));
  assert.ok(foreign.attributes.every(attribute => attribute.key !== 'llm.token_count.prompt'));
  assert.ok(foreign.attributes.every(attribute => attribute.key !== 'evagentic.opencode_cost_estimate_usd'));
  const admitted = spans.find(span => span.attributes.some(attribute =>
    attribute.key === 'llm.model_name' && attribute.value.stringValue === 'synthetic/model-a'));
  const valueOf = key => admitted.attributes.find(attribute => attribute.key === key)?.value;
  assert.deepEqual(valueOf('evagentic.provider'), { stringValue: 'synthetic' });
  assert.deepEqual(valueOf('llm.token_count.prompt'), { intValue: '11' });
  assert.deepEqual(valueOf('llm.token_count.completion'), { intValue: '7' });
  assert.deepEqual(valueOf('llm.token_count.total'), { intValue: '18' });
  assert.deepEqual(valueOf('evagentic.opencode_cost_estimate_usd'), { doubleValue: 0.042 });
  assert.deepEqual(valueOf('evagentic.tokens_basis'), { stringValue: 'runtime-normalized-unverified' });
  assert.deepEqual(valueOf('evagentic.cost_basis'), { stringValue: 'runtime-estimate-not-invoice' });
  assert.deepEqual(valueOf('evagentic.tokens_source'),
    { stringValue: 'opencode.event.session.step.ended.tokens' });
  assert.deepEqual(valueOf('evagentic.time_to_first_fragment_ms'), { intValue: '1200' });
  const rootSession = spans.find(span => span.attributes.some(attribute =>
    attribute.key === 'evagentic.relation' && attribute.value.stringValue === 'view-root'));
  const tools = rootSession.attributes.find(attribute => attribute.key === 'evagentic.tools_observed');
  assert.deepEqual(tools.value, { arrayValue: [{ stringValue: 'synthetic.actions.inspect' }] });
  const skills = rootSession.attributes.find(attribute => attribute.key === 'evagentic.skills_observed');
  assert.deepEqual(skills.value, { arrayValue: [{ stringValue: 'observed' }] });
});

test('las etiquetas ausentes de las listas cerradas no se exportan', () => {
  const empty = createPhoenix({ baseURL: 'http://127.0.0.1:6100', syntheticProviders: ['synthetic'] });
  const projection = projectPhoenixTrace({ execution, evidence, trace, phoenix: empty });
  const serialized = JSON.stringify(projection.payload);
  assert.ok(!serialized.includes('llm.model_name'));
  assert.ok(!serialized.includes('evagentic.provider'));
  assert.ok(!serialized.includes('evagentic.tools_observed'));
  assert.ok(!serialized.includes('evagentic.skills_observed'));
});

test('la elegibilidad exige pasos sintéticos acreditados y excluye proveedor ajeno', () => {
  assert.deepEqual(phoenixEligibility(phoenix, trace), { ok: true });
  const foreignOnly = { ...trace, metrics: { steps: [step('ses_ROOTAAAA',
    { model: labelMetric({ providerID: 'openai', id: 'gpt-x' }, 'x') })] } };
  assert.equal(phoenixEligibility(phoenix, foreignOnly).ok, false);
  assert.equal(phoenixEligibility(phoenix, foreignOnly).reason, 'execution-not-synthetic');
  const unknownOnly = { ...trace, metrics: { steps: [step('ses_ROOTAAAA', { model: labelMetric(null, '') })] } };
  assert.equal(phoenixEligibility(phoenix, unknownOnly).reason, 'execution-not-synthetic');
  assert.equal(phoenixEligibility(phoenix, { ...trace, metrics: { steps: [] } }).reason, 'execution-not-synthetic');
});

const startReceiver = (t, handler) => new Promise(resolve => {
  const requests = [];
  let closed = false;
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ url: request.url, body });
      handler(request, response, body);
    });
  });
  const close = async () => {
    if (closed) return;
    closed = true;
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  };
  server.listen(0, '127.0.0.1', () => {
    t.after(close);
    resolve({ baseURL: `http://127.0.0.1:${server.address().port}`, requests, close });
  });
});

const projection = () => projectPhoenixTrace({ execution, evidence, trace, phoenix });

const receiverPhoenix = baseURL => createPhoenix({ baseURL,
  syntheticProviders: ['synthetic'], labels: { providers: ['synthetic'], models: ['synthetic/model-a'] } });

test('el envío a phoenix exige acreditar la traza concreta tras un 2xx OTLP', async t => {
  const exported = new Set();
  const state = { find: false };
  const receiver = await startReceiver(t, (request, response, body) => {
    if (request.url === '/v1/traces') {
      exported.add(JSON.parse(body).resourceSpans[0].scopeSpans[0].spans[0].traceId);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
      return;
    }
    const traceID = /trace\(traceId: "([0-9a-f]{32})"\)/.exec(JSON.parse(body).query)?.[1];
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: { projects: [{ trace: (state.find && exported.has(traceID))
      ? { traceId: traceID } : null }] } }));
  });
  const receiverPhx = receiverPhoenix(receiver.baseURL);
  const denied = await sendPhoenixTrace(receiverPhx, projection());
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'trace-not-verified');
  state.find = true;
  const verified = await sendPhoenixTrace(receiverPhx, projection());
  assert.equal(verified.ok, true);
  assert.ok(verified.traceID);
  assert.equal(verified.viewerURL, `${receiver.baseURL}/traces?traceid=${verified.traceID}`);
  const direct = await verifyPhoenixTrace(receiverPhx, verified.traceID);
  assert.deepEqual(direct, { ok: true });
});

test('un phoenix apagado o que rechaza produce errores sanitizados de vocabulario cerrado', async t => {
  const receiver = await startReceiver(t, (request, response) => {
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end('boom at C:\\phoenix\\secret-path');
  });
  const sent = await sendPhoenixTrace(receiverPhoenix(receiver.baseURL), projection());
  assert.equal(sent.ok, false);
  assert.equal(sent.reason, 'phoenix-rejected');
  await receiver.close();
  const unreachable = await sendPhoenixTrace(receiverPhoenix(receiver.baseURL), projection());
  assert.equal(unreachable.reason, 'phoenix-unreachable');
  assert.ok(!JSON.stringify(unreachable).includes('secret-path'));
});

test('la verificación sin respuesta interpretable se reporta sin exponer detalles', async t => {
  const plain = await startReceiver(t, (request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('not-json-at-all');
  });
  const result = await sendPhoenixTrace(receiverPhoenix(plain.baseURL), projection());
  assert.equal(result.reason, 'invalid-verification-response');
  const projects = await startReceiver(t, (request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: { projects: null } }));
  });
  const missing = await verifyPhoenixTrace(receiverPhoenix(projects.baseURL), phoenixTraceID(execution.id));
  assert.equal(missing.reason, 'invalid-verification-response');
});

test('el envío no sigue redirecciones del receptor local', async t => {
  let redirected = 0;
  const target = await startReceiver(t, (request, response) => {
    redirected++;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  });
  const receiver = await startReceiver(t, (request, response) => {
    response.writeHead(302, { location: `${target.baseURL}/v1/traces` });
    response.end();
  });
  const result = await sendPhoenixTrace(receiverPhoenix(receiver.baseURL), projection());
  assert.equal(result.reason, 'phoenix-unreachable');
  assert.equal(redirected, 0);
  assert.equal(receiver.requests.length, 1);
});
