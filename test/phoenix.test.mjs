import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { loadAppConfig, startApp } from '../webapp/server.mjs';
import { PHOENIX_PROJECT_NAME, createPhoenix, encodeOtlpTraceRequest, phoenixTraceID,
  phoenixEligibility, projectPhoenixTrace, sendPhoenixTrace, verifyPhoenixTrace } from '../webapp/phoenix.mjs';
import { PHOENIX_ALLOWED_ATTRIBUTES, PHOENIX_SPAN_NAMES, decodeOtlpTraceRequest,
  startPhoenixReceiver } from './support/phoenix-receiver.mjs';
import { startPhoenixForwardProxy } from './support/phoenix-proxy.mjs';
import { assertProjectHasZeroTraces, expectedPhoenixTraceID, queryPhoenixTrace,
  runRestartObservingDowntime } from './support/phoenix-retry-harness.mjs';

const temporary = process.env.OPENCODE_TEST_TMP ?? (process.platform === 'win32'
  ? join(process.env.LOCALAPPDATA, 'Temp/opencode') : tmpdir());

const labelMetric = (value, source) => ({ value, status: value === null ? 'unknown' : 'observed',
  source: value === null ? null : source, scope: 'model-step' });

const step = (sessionID, overrides = {}) => ({
  diagnosticVersion: 1, type: 'diagnostic.model-step', sessionID, executionID: null,
  messageID: `msg_${sessionID}_step`, callID: null,
  model: labelMetric({ providerID: 'synthetic', id: 'model-a' }, 'opencode.event.session.step.started.model'),
  tokens: { ...labelMetric({ input: 11, output: 7, reasoning: 3, cache: { read: 5, write: 2 } },
    'opencode.event.session.step.ended.tokens'), basis: 'runtime-normalized-unverified', providerReported: null },
  costUSD: { ...labelMetric(0.042, 'opencode.event.session.step.ended.cost'),
    basis: 'runtime-estimate-not-invoice' },
  startedAt: 1700000001000, streamedAt: 1700000002200, endedAt: 1700000004000,
  elapsedMs: 3000, providerBodyMs: 1200, firstFragmentAt: 1700000001200, firstFragmentMs: 200,
  outcome: 'ended', finish: 'stop', error: null,
  state: 'ended', ...overrides,
});

const interval = (sessionID, startedAt, endedAt, overrides = {}) => ({
  type: 'diagnostic.execution-interval',
  sessionID,
  startedAt,
  endedAt,
  elapsedMs: startedAt !== null && endedAt !== null ? endedAt - startedAt : null,
  durationSource: 'opencode.event.sourceTime',
  outcome: 'succeeded',
  state: 'concluded',
  ...overrides,
});

const captureRow = (overrides = {}) => ({ schemaVersion: 1, captureID: 'cap-00000000-0000-0000-0000-000000000001',
  arrival: 1, observedAt: 1700000000123, source: 'opencode.event', eventID: 'evt-synthetic',
  sourceTime: null, sourceSequence: null, sourceVersion: 1, sourceAggregateID: 'agg-root',
  projectID: 'flujolibre', sessionID: null, executionID: null, messageID: null, ordinal: 1,
  content: null, status: 'captured', omissions: [], redactions: [], ...overrides });

const execution = { id: '11111111-2222-3333-4444-555555555555', status: 'succeeded',
  dispatch: 'admitted', createdAt: 1600000000000, finishedAt: 1800000000000 };

const evidence = {
  ok: true,
  recorderFailed: false,
  rows: [
    captureRow({ type: 'session.execution.started', sessionID: 'ses_ROOTAAAA', sourceTime: 1700000000100,
      sourceSequence: 1, lifecycle: { phase: 'started', reason: null, error: null, pendingWork: null } }),
    captureRow({ type: 'session.inbox.enqueued', sessionID: 'ses_ROOTAAAA', messageID: 'msg_assignment1',
      sourceTime: 1700000000150, sourceSequence: 2,
      content: { role: 'user', text: 'Encargo sintético. clave synthetic-secret-42. C:\\real\\path.txt' } }),
    captureRow({ type: 'session.text.ended', sessionID: 'ses_ROOTAAAA', messageID: 'msg_response1',
      sourceTime: 1700000004500, sourceSequence: 3,
      content: { role: 'assistant', text: 'Respuesta con synthetic-secret-42' } }),
    captureRow({ type: 'session.execution.succeeded', sessionID: 'ses_ROOTAAAA', sourceTime: 1700000004900,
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
    captureRow({ type: 'session.execution.succeeded', sessionID: 'ses_SIBLINGAA', parentSessionID: 'ses_ROOTAAAA',
      sourceAggregateID: 'agg-sibling', sourceTime: 1700000002600, sourceSequence: 2,
      lifecycle: { phase: 'succeeded', reason: null, error: null, pendingWork: null } }),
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
  timeline: {
    intervals: [
      interval('ses_ROOTAAAA', 1700000000100, 1700000004900),
      interval('ses_CHILDAABB', 1700000000400, 1700000003900, { outcome: 'interrupted', state: 'interrupted' }),
      interval('ses_SIBLINGAA', 1700000000600, 1700000002600),
    ],
    waits: [],
  },
  metrics: {
    steps: [
      step('ses_ROOTAAAA'),
      step('ses_CHILDAABB', { messageID: null, startedAt: null, endedAt: null, streamedAt: null,
        providerBodyMs: null, firstFragmentAt: null, firstFragmentMs: null, elapsedMs: null }),
    ],
    measurements: [],
  },
  tools: { attempts: [{ sessionID: 'ses_ROOTAAAA', toolName: 'synthetic.actions.inspect' },
    { sessionID: 'ses_ROOTAAAA', toolName: 'hidden_tool' }] },
  skills: { observed: [{ sessionID: 'ses_ROOTAAAA', skill: { id: 'observed' } },
    { sessionID: 'ses_ROOTAAAA', skill: { id: 'not_listed' } }] },
};

const traceWithForeignStep = { ...trace, metrics: { ...trace.metrics, steps: [...trace.metrics.steps,
  step('ses_ROOTAAAA', { messageID: 'msg_foreignstep',
    model: labelMetric({ providerID: 'openai', id: 'gpt-x' }, 'opencode.event.session.step.started.model'),
    outcome: 'failed', finish: 'error', tokens: { ...labelMetric(null, ''), basis: 'runtime-normalized-unverified',
      providerReported: null }, costUSD: { ...labelMetric(null, ''),
      basis: 'runtime-estimate-not-invoice' } })] } };

const toolAttempt = (sessionID, overrides = {}) => ({
  diagnosticVersion: 1, type: 'diagnostic.tool-attempt', projectID: 'flujolibre', sessionID,
  executionID: null, messageID: `msg_${sessionID}_attempt`, callID: 'cal_attempt01',
  toolName: 'synthetic.actions.inspect',
  input: { mode: 'failure', payload: { work: 'Authorized synthetic-secret-42',
    nested: { password: 'synthetic-input-password' } } },
  inputText: null, output: null, error: { type: 'http-error',
    message: 'Synthetic failure synthetic-secret-42 Bearer synthetic-error-token' },
  outcome: 'success', startedAt: 1700000001200, calledAt: 1700000001300, endedAt: 1700000001800,
  elapsedMs: 500, durationSource: 'opencode.event.sourceTime.called-to-terminal',
  retryOf: null, operationID: null, consumption: null, incident: null,
  evidence: [], omissions: [], ...overrides,
});

const externalWait = (sessionID, overrides = {}) => ({
  diagnosticVersion: 1, type: 'diagnostic.wait', projectID: 'flujolibre', sessionID,
  executionID: null, messageID: null, callID: null, kind: 'permission', requestID: 'per_000000001',
  startedAt: 1700000000200, endedAt: 1700000000300, elapsedMs: 100, outcome: 'replied',
  durationSource: 'opencode.event.sourceTime', state: 'not-waiting-or-unknown',
  evidence: [], omissions: ['external-actor-not-exposed'], ...overrides,
});

const traceWithActions = {
  ...trace,
  tools: { attempts: [
    toolAttempt('ses_ROOTAAAA', { callID: 'cal_recover1', outcome: 'error',
      calledAt: 1700000001300, endedAt: 1700000001500 }),
    toolAttempt('ses_ROOTAAAA', { callID: 'cal_recover2', outcome: 'success',
      calledAt: 1700000001600, endedAt: 1700000001900, error: null, output: [{ type: 'text',
        text: 'Synthetic result synthetic-secret-42' }] }),
    toolAttempt('ses_ROOTAAAA', { callID: 'cal_open', outcome: 'not-observed',
      calledAt: 1700000002000, endedAt: null, error: null }),
    toolAttempt('ses_ROOTAAAA', { callID: 'cal_nostart', outcome: 'success', startedAt: null,
      calledAt: null, endedAt: 1700000001000, error: null, omissions: ['call-start-not-observed'] }),
  ] },
  timeline: {
    intervals: trace.timeline.intervals,
    waits: [
      externalWait('ses_ROOTAAAA'),
      externalWait('ses_ROOTAAAA', { kind: 'form', requestID: 'for_000000001',
        startedAt: 1700000002200, endedAt: 1700000002400, outcome: 'cancelled' }),
      externalWait('ses_ROOTAAAA', { requestID: 'per_000000002', startedAt: 1700000002500,
        endedAt: null, elapsedMs: null, outcome: 'not-observed', state: 'waiting-external-decision' }),
      externalWait('ses_ROOTAAAA', { kind: 'form', requestID: 'for_000000002', startedAt: null,
        endedAt: 1700000002600, outcome: 'replied' }),
    ],
  },
};

const traceWithPartialEnvelope = {
  ...trace,
  tree: {
    sessionIDs: ['ses_ROOTAAAA', 'ses_STEPONLY1'],
    nodes: [
      trace.tree.nodes[0],
      { sessionID: 'ses_STEPONLY1', isViewRoot: false, agentIDs: [], observedParents: ['ses_ROOTAAAA'],
        delegations: [{ parentSessionID: 'ses_ROOTAAAA', childSessionID: 'ses_STEPONLY1',
          messageID: 'msg_root_del', callID: 'cal_del_steponly',
          evidence: { captureID: 'cap-1', arrival: 9, eventID: null, type: 'session.tool.called' } }],
        relation: 'delegation-call-observed' },
    ],
  },
  timeline: {
    intervals: [interval('ses_ROOTAAAA', 1700000000100, 1700000004900)],
    waits: [externalWait('ses_STEPONLY1', { kind: 'form', requestID: 'for_partial1',
      startedAt: 1700000006500, endedAt: 1700000006700, outcome: 'cancelled' })],
  },
  metrics: {
    steps: [
      step('ses_ROOTAAAA'),
      step('ses_STEPONLY1', { messageID: 'msg_steponly_1', startedAt: 1700000002000,
        streamedAt: 1700000003500, endedAt: 1700000005000, firstFragmentAt: 1700000002100,
        firstFragmentMs: 100, elapsedMs: 3000 }),
    ],
    measurements: [],
  },
  tools: { attempts: [
    toolAttempt('ses_STEPONLY1', { callID: 'cal_partial1', calledAt: 1700000005500,
      endedAt: 1700000006400 }),
  ] },
};

const phoenix = createPhoenix({ baseURL: 'http://127.0.0.1:6100', syntheticProviders: ['synthetic'],
  labels: { providers: ['synthetic'], models: ['synthetic/model-a'],
    tools: ['synthetic.actions.inspect'], skills: ['observed'] } });

test('phoenix sólo acepta destino HTTP literal 127.0.0.1 sin DNS, esquemas arbitrarios ni ruta', () => {
  assert.equal(createPhoenix(), null);
  assert.equal(createPhoenix(null), null);
  assert.throws(() => createPhoenix({ baseURL: 'http://localhost:6006', syntheticProviders: ['synthetic'] }),
    /127\.0\.0\.1/);
  assert.throws(() => createPhoenix({ baseURL: 'https://127.0.0.1:6006', syntheticProviders: ['synthetic'] }),
    /127\.0\.0\.1/);
  assert.throws(() => createPhoenix({ baseURL: 'ftp://127.0.0.1:6006', syntheticProviders: ['synthetic'] }),
    /127\.0\.0\.1/);
  assert.throws(() => createPhoenix({ baseURL: 'http://phoenix.example.com:6006', syntheticProviders: ['synthetic'] }),
    /127\.0\.0\.1/);
  assert.throws(() => createPhoenix({ baseURL: 'http://127.0.0.1:6006/traces', syntheticProviders: ['synthetic'] }),
    /127\.0\.0\.1/);
  assert.throws(() => createPhoenix({ baseURL: 'http://0.0.0.0:6006', syntheticProviders: ['synthetic'] }),
    /127\.0\.0\.1/);
  assert.throws(() => createPhoenix({ baseURL: 'http://127.0.0.1:0', syntheticProviders: ['synthetic'] }),
    /port/);
  assert.throws(() => createPhoenix({ baseURL: 'http://127.0.0.1:70000', syntheticProviders: ['synthetic'] }),
    /port/);
  assert.throws(() => createPhoenix({ baseURL: 'http://127.0.0.1:6006' }), /syntheticProviders/);
  assert.throws(() => createPhoenix({ baseURL: 'http://127.0.0.1:6006', syntheticProviders: [] }), /syntheticProviders/);
  assert.throws(() => createPhoenix({ baseURL: 'http://127.0.0.1:6006', syntheticProviders: ['synthetic'],
    labels: { models: ['bad label value with newlines\n'] } }), /labels/);
  assert.throws(() => createPhoenix({ baseURL: 'http://127.0.0.1:6006', syntheticProviders: ['synthetic'],
    unexpected: true }), /unknown keys/);
  assert.ok(phoenix);
  assert.equal(phoenix.port, 6100);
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

test('la proyección contiene sólo campos estructurales, vocabularios cerrados y sin total de tokens', () => {
  const projection = projectPhoenixTrace({ execution, evidence, trace: traceWithForeignStep, phoenix });
  assert.ok(projection.ok);
  const allowedSpanKeys = new Set(['traceId', 'spanId', 'parentSpanId', 'name', 'kind',
    'startTimeUnixNano', 'endTimeUnixNano', 'status', 'attributes']);
  const scopeSpans = projection.payload.resourceSpans[0].scopeSpans;
  assert.equal(scopeSpans.length, 1);
  assert.equal(scopeSpans[0].scope.name, 'evagentic.webapp.phoenix');
  const spans = scopeSpans[0].spans;
  assert.equal(spans.length, 6);
  const resourceAttributes = projection.payload.resourceSpans[0].resource.attributes;
  assert.deepEqual(resourceAttributes.map(attribute => attribute.key).sort(),
    ['openinference.project.name', 'service.name']);
  assert.deepEqual(resourceAttributes.find(attribute => attribute.key === 'openinference.project.name'),
    { key: 'openinference.project.name', value: { stringValue: PHOENIX_PROJECT_NAME } });
  const spanIDSet = new Set(spans.map(span => span.spanId));
  for (const span of spans) {
    assert.ok(PHOENIX_SPAN_NAMES.has(span.name), `unexpected span name ${span.name}`);
    for (const key of Object.keys(span)) assert.ok(allowedSpanKeys.has(key), `unexpected span key ${key}`);
    for (const attribute of span.attributes) {
      assert.ok(PHOENIX_ALLOWED_ATTRIBUTES.has(attribute.key), `unexpected attribute ${attribute.key}`);
      assert.notEqual(attribute.key, 'llm.token_count.total');
    }
    assert.match(span.traceId, /^[0-9a-f]{32}$/);
    assert.match(span.spanId, /^[0-9a-f]{16}$/);
    assert.match(span.startTimeUnixNano, /^\d+$/);
    assert.match(span.endTimeUnixNano, /^\d+$/);
    assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
    assert.ok(BigInt(span.startTimeUnixNano) > 0n);
    assert.equal(span.traceId, projection.traceID);
    if (span.parentSpanId !== undefined) {
      assert.ok(spanIDSet.has(span.parentSpanId), `dangling parentSpanId ${span.parentSpanId}`);
    }
  }
  const serialized = JSON.stringify(projection.payload);
  for (const forbidden of ['ses_ROOTAAAA', 'ses_CHILDAABB', 'ses_SIBLINGAA', 'msg_assignment1', 'msg_response1',
    'msg_foreignstep', 'cal_delegat1', 'flujolibre', 'synthetic-secret-42', 'real\\path.txt', 'hidden_tool',
    'not_listed', 'openai', 'gpt-x', 'agg-root', 'cap-00000000', 'Encargo sintético', 'Respuesta con',
    'build', 'evt-synthetic', 'llm.token_count.total']) {
    assert.ok(!serialized.includes(forbidden), `payload leaked ${forbidden}`);
  }
});

test('los tiempos proceden sólo del runtime observado y nunca de createdAt/finishedAt del índice', () => {
  const projection = projectPhoenixTrace({ execution, evidence, trace, phoenix });
  assert.ok(projection.ok);
  const spans = projection.payload.resourceSpans[0].scopeSpans[0].spans;
  const executionSpan = spans.find(span => span.name === 'execution');
  assert.equal(executionSpan.startTimeUnixNano, '1700000000100000000');
  assert.equal(executionSpan.endTimeUnixNano, '1700000004900000000');
  assert.notEqual(executionSpan.startTimeUnixNano, '1600000000000000000');
  assert.notEqual(executionSpan.endTimeUnixNano, '1800000000000000000');
  const noIntervalsTrace = { ...trace, timeline: { intervals: [], waits: [] }, metrics: { steps: [], measurements: [] } };
  const rejected = projectPhoenixTrace({ execution, evidence, trace: noIntervalsTrace, phoenix });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'no-observed-runtime-intervals');
});

test('omite spans incompletos sin relaciones colgantes ni falsa causalidad y conserva huecos', () => {
  const brokenTrace = {
    ...trace,
    timeline: {
      intervals: [
        interval('ses_ROOTAAAA', 1700000000100, 1700000004900),
        interval('ses_CHILDAABB', 1700000000400, null),
        interval('ses_SIBLINGAA', 1700000005000, 1700000001000),
      ],
      waits: [],
    },
    metrics: {
      steps: [
        step('ses_ROOTAAAA'),
        step('ses_ROOTAAAA', { messageID: 'msg_no_end', startedAt: 1700000001000, endedAt: null }),
        step('ses_ROOTAAAA', { messageID: 'msg_inverted', startedAt: 1700000004000, endedAt: 1700000001000 }),
        step('ses_CHILDAABB', { messageID: 'msg_child_no_end', startedAt: 1700000000500, endedAt: null }),
      ],
      measurements: [],
    },
  };
  const projection = projectPhoenixTrace({ execution, evidence, trace: brokenTrace, phoenix });
  assert.ok(projection.ok);
  const spans = projection.payload.resourceSpans[0].scopeSpans[0].spans;
  const sessions = spans.filter(span => span.name === 'session');
  assert.equal(sessions.length, 1);
  const modelSteps = spans.filter(span => span.name === 'model-step');
  assert.equal(modelSteps.length, 1);
  const executionSpan = spans.find(span => span.name === 'execution');
  const attr = (span, key) => span.attributes.find(item => item.key === key)?.value;
  assert.deepEqual(attr(executionSpan, 'evagentic.incomplete_sessions_omitted'), { intValue: '2' });
  assert.deepEqual(attr(executionSpan, 'evagentic.incomplete_intervals_omitted'), { intValue: '2' });
  assert.deepEqual(attr(executionSpan, 'evagentic.orphaned_references'), { intValue: '1' });
  assert.deepEqual(attr(sessions[0], 'evagentic.steps_without_valid_interval'), { intValue: '2' });
});

test('la correlación usa identificadores opacos, estables y evita falsa causalidad', () => {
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
  assert.equal(parentObserved.parentSpanId, undefined);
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

test('los vocabularios cerrados filtran valores arbitrarios en atributos exportados', () => {
  const dirtyTrace = {
    ...trace,
    tree: {
      ...trace.tree,
      nodes: [
        { ...trace.tree.nodes[0], relation: 'view-root' },
        { ...trace.tree.nodes[1], relation: 'free-text-secret-relation' },
      ],
    },
    metrics: {
      steps: [
        step('ses_ROOTAAAA', {
          outcome: 'secret-outcome',
          finish: 'secret-free-text-finish',
          tokens: { ...step('ses_ROOTAAAA').tokens, basis: 'secret-basis', source: 'secret-source' },
          costUSD: { ...step('ses_ROOTAAAA').costUSD, basis: 'secret-cost-basis', source: 'secret-cost-source' },
        }),
      ],
      measurements: [],
    },
  };
  const projection = projectPhoenixTrace({ execution, evidence, trace: dirtyTrace, phoenix });
  assert.ok(projection.ok);
  const serialized = JSON.stringify(projection.payload);
  for (const leaked of ['free-text-secret-relation', 'secret-outcome', 'secret-free-text-finish',
    'secret-basis', 'secret-source', 'secret-cost-basis', 'secret-cost-source']) {
    assert.ok(!serialized.includes(leaked), `vocab leaked ${leaked}`);
  }
  const modelSpan = projection.payload.resourceSpans[0].scopeSpans[0].spans.find(span => span.name === 'model-step');
  const valueOf = key => modelSpan.attributes.find(attribute => attribute.key === key)?.value;
  assert.deepEqual(valueOf('evagentic.outcome'), { stringValue: 'not-observed' });
  assert.equal(valueOf('evagentic.finish'), undefined);
  assert.deepEqual(valueOf('evagentic.tokens_basis'), { stringValue: 'unknown' });
  assert.deepEqual(valueOf('evagentic.tokens_source'), { stringValue: 'unknown' });
  assert.deepEqual(valueOf('evagentic.cost_basis'), { stringValue: 'unknown' });
  assert.deepEqual(valueOf('evagentic.cost_source'), { stringValue: 'unknown' });
});

test('la traza mínima conserva modelo, tokens normalizados sin total y coste estimado con su fuente', () => {
  const projection = projectPhoenixTrace({ execution, evidence, trace: traceWithForeignStep, phoenix });
  const spans = projection.payload.resourceSpans[0].scopeSpans[0].spans;
  const executionSpan = spans.find(span => span.name === 'execution');
  const gapRows = executionSpan.attributes.find(attribute => attribute.key === 'evagentic.capture_gap_rows');
  assert.equal(gapRows.value.intValue, '1');
  const childSession = spans.find(span => span.attributes.some(attribute =>
    attribute.key === 'evagentic.relation' && attribute.value.stringValue === 'delegation-call-observed'));
  const childGaps = childSession.attributes.find(attribute =>
    attribute.key === 'evagentic.steps_without_valid_interval');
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
  assert.equal(valueOf('llm.token_count.total'), undefined);
  assert.deepEqual(valueOf('evagentic.opencode_cost_estimate_usd'), { doubleValue: 0.042 });
  assert.deepEqual(valueOf('evagentic.tokens_basis'), { stringValue: 'runtime-normalized-unverified' });
  assert.deepEqual(valueOf('evagentic.cost_basis'), { stringValue: 'runtime-estimate-not-invoice' });
  assert.deepEqual(valueOf('evagentic.tokens_source'),
    { stringValue: 'opencode.event.session.step.ended.tokens' });
  assert.deepEqual(valueOf('evagentic.time_to_first_fragment_ms'), { intValue: '200' });
  const rootSession = spans.find(span => span.attributes.some(attribute =>
    attribute.key === 'evagentic.relation' && attribute.value.stringValue === 'view-root'));
  const tools = rootSession.attributes.find(attribute => attribute.key === 'evagentic.tools_observed');
  assert.deepEqual(tools.value, { arrayValue: { values: [{ stringValue: 'synthetic.actions.inspect' }] } });
  const skills = rootSession.attributes.find(attribute => attribute.key === 'evagentic.skills_observed');
  assert.deepEqual(skills.value, { arrayValue: { values: [{ stringValue: 'observed' }] } });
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

test('el intervalo al primer fragmento se exporta sólo acreditado, nunca como fin del cuerpo del proveedor', () => {
  const bodyOnly = { ...trace, metrics: { ...trace.metrics, steps: [
    step('ses_ROOTAAAA', { providerBodyMs: 1200, firstFragmentAt: null, firstFragmentMs: null }),
  ], measurements: [] } };
  const projection = projectPhoenixTrace({ execution, evidence, trace: bodyOnly, phoenix });
  assert.ok(projection.ok);
  const spans = projection.payload.resourceSpans[0].scopeSpans[0].spans;
  for (const span of spans.filter(candidate => candidate.name === 'model-step')) {
    assert.ok(span.attributes.every(attribute => attribute.key !== 'evagentic.time_to_first_fragment_ms'),
      'the provider body end must not be projected as the first-fragment interval');
  }
  const accredited = projectPhoenixTrace({ execution, evidence, trace, phoenix });
  const modelStep = accredited.payload.resourceSpans[0].scopeSpans[0].spans
    .find(span => span.name === 'model-step');
  const firstFragment = modelStep.attributes.find(attribute =>
    attribute.key === 'evagentic.time_to_first_fragment_ms');
  assert.deepEqual(firstFragment?.value, { intValue: '200' });
});

test('las acciones por sesión proyectan intentos y esperas con desenlace propio y sin contenido', () => {
  const projection = projectPhoenixTrace({ execution, evidence, trace: traceWithActions, phoenix });
  assert.ok(projection.ok);
  const spans = projection.payload.resourceSpans[0].scopeSpans[0].spans;
  for (const span of spans) {
    assert.ok(PHOENIX_SPAN_NAMES.has(span.name), `unexpected span name ${span.name}`);
    for (const attribute of span.attributes) {
      assert.ok(PHOENIX_ALLOWED_ATTRIBUTES.has(attribute.key), `unexpected attribute ${attribute.key}`);
    }
  }
  const attempts = spans.filter(span => span.name === 'tool-attempt');
  assert.equal(attempts.length, 2, 'only the attempts with a valid called-to-terminal interval are spans');
  const waits = spans.filter(span => span.name === 'wait');
  assert.equal(waits.length, 2, 'only the waits with both ends observed are spans');
  const rootSession = spans.find(span => span.attributes.some(attribute =>
    attribute.key === 'evagentic.relation' && attribute.value.stringValue === 'view-root'));
  const valueOf = (span, key) => span.attributes.find(attribute => attribute.key === key)?.value;
  assert.deepEqual(valueOf(rootSession, 'evagentic.tool_attempts_success'), { intValue: '2' });
  assert.deepEqual(valueOf(rootSession, 'evagentic.tool_attempts_error'), { intValue: '1' });
  assert.deepEqual(valueOf(rootSession, 'evagentic.tool_attempts_not_observed'), { intValue: '1' });
  assert.deepEqual(valueOf(rootSession, 'evagentic.tool_attempts_without_valid_interval'), { intValue: '2' });
  assert.deepEqual(valueOf(rootSession, 'evagentic.open_waits'), { intValue: '1' });
  assert.deepEqual(valueOf(rootSession, 'evagentic.waits_without_observed_start'), { intValue: '1' });
  const byAttemptOutcome = outcome => attempts.find(span =>
    span.attributes.some(attribute => attribute.key === 'evagentic.outcome'
      && attribute.value.stringValue === outcome));
  const failed = byAttemptOutcome('error');
  const succeeded = byAttemptOutcome('success');
  assert.ok(failed && succeeded, 'the recovered failure and its later success were not kept apart');
  assert.notEqual(failed.spanId, succeeded.spanId);
  assert.equal(failed.status.code, 2);
  assert.equal(succeeded.status.code, 1);
  assert.ok(BigInt(failed.startTimeUnixNano) < BigInt(succeeded.startTimeUnixNano));
  assert.ok(attempts.every(span => rootSession.spanId === span.parentSpanId));
  assert.ok(attempts.every(span => span.attributes.some(attribute =>
    attribute.key === 'openinference.span.kind' && attribute.value.stringValue === 'TOOL')));
  assert.ok(attempts.every(span => span.attributes.some(attribute =>
    attribute.key === 'tool.name' && attribute.value.stringValue === 'synthetic.actions.inspect')));
  assert.ok(attempts.every(span => span.attributes.every(attribute =>
    !['llm.token_count.prompt', 'llm.token_count.completion', 'evagentic.tokens_basis',
      'evagentic.opencode_cost_estimate_usd'].includes(attribute.key))),
  'consumption was attributed to a tool attempt');
  const permissionWait = waits.find(span => span.attributes.some(attribute =>
    attribute.key === 'evagentic.wait_kind' && attribute.value.stringValue === 'permission'));
  const formWait = waits.find(span => span.attributes.some(attribute =>
    attribute.key === 'evagentic.wait_kind' && attribute.value.stringValue === 'form'));
  assert.ok(permissionWait && formWait);
  assert.deepEqual(valueOf(permissionWait, 'evagentic.outcome'), { stringValue: 'replied' });
  assert.deepEqual(valueOf(formWait, 'evagentic.outcome'), { stringValue: 'cancelled' });
  assert.equal(permissionWait.status.code, 0);
  assert.equal(formWait.status.code, 0);
  assert.equal(permissionWait.startTimeUnixNano, '1700000000200000000');
  assert.equal(permissionWait.endTimeUnixNano, '1700000000300000000');
  assert.ok(waits.every(span => span.parentSpanId === rootSession.spanId));
  assert.ok(!waits.some(span => span.attributes.some(attribute =>
    attribute.key === 'evagentic.outcome' && attribute.value.stringValue === 'not-observed')),
    'an open wait was emitted as a span with an invented end');
  const serialized = JSON.stringify(projection.payload);
  for (const forbidden of ['Synthetic failure', 'Synthetic result', 'synthetic-secret-42',
    'synthetic-input-password', 'synthetic-error-token', 'cal_recover1', 'cal_recover2', 'cal_open',
    'cal_nostart', 'cal_attempt01', 'per_000000001', 'per_000000002', 'for_000000001', 'for_000000002',
    'msg_ses_ROOTAAAA_attempt']) {
    assert.ok(!serialized.includes(forbidden), `payload leaked ${forbidden}`);
  }
  const repeated = projectPhoenixTrace({ execution, evidence, trace: traceWithActions, phoenix });
  assert.deepEqual(repeated.payload, projection.payload);
});

test('los vocabularios cerrados de acciones y esperas filtran valores no reconocidos', () => {
  const dirtyActions = {
    ...trace,
    tools: { attempts: [toolAttempt('ses_ROOTAAAA', { callID: 'cal_dirty', outcome: 'secret-outcome',
      toolName: 'unlisted_tool', calledAt: 1700000001300, endedAt: 1700000001500 })] },
    timeline: {
      intervals: trace.timeline.intervals,
      waits: [externalWait('ses_ROOTAAAA', { kind: 'secret-kind', requestID: 'per_dirty',
        startedAt: 1700000000200, endedAt: 1700000000300, outcome: 'secret-outcome' })],
    },
  };
  const projection = projectPhoenixTrace({ execution, evidence, trace: dirtyActions, phoenix });
  assert.ok(projection.ok);
  const spans = projection.payload.resourceSpans[0].scopeSpans[0].spans;
  const serialized = JSON.stringify(projection.payload);
  for (const leaked of ['secret-outcome', 'unlisted_tool', 'secret-kind', 'per_dirty',
    'synthetic-secret-42', 'synthetic-input-password']) {
    assert.ok(!serialized.includes(leaked), `vocab leaked ${leaked}`);
  }
  const attemptSpan = spans.find(span => span.name === 'tool-attempt');
  assert.ok(attemptSpan);
  assert.deepEqual(attemptSpan.attributes.find(attribute => attribute.key === 'evagentic.outcome')?.value,
    { stringValue: 'not-observed' });
  assert.ok(attemptSpan.attributes.every(attribute => attribute.key !== 'tool.name'));
  assert.equal(attemptSpan.status.code, 0);
  const waitSpan = spans.find(span => span.name === 'wait');
  assert.ok(waitSpan);
  assert.ok(waitSpan.attributes.every(attribute => attribute.key !== 'evagentic.wait_kind'));
  assert.deepEqual(waitSpan.attributes.find(attribute => attribute.key === 'evagentic.outcome')?.value,
    { stringValue: 'not-observed' });
});

test('proyecta intentos de hijos del árbol, distingue skills observadas de disponibles/admitidas y no inventa filiación ni tasas', () => {
  const phoenixWithSkills = createPhoenix({
    baseURL: 'http://127.0.0.1:6100',
    syntheticProviders: ['synthetic'],
    labels: {
      providers: ['synthetic'],
      models: ['synthetic/model-a'],
      tools: ['synthetic.actions.inspect'],
      skills: ['observed', 'available_only', 'admitted_only'],
    },
  });
  const treeTrace = {
    ...trace,
    tools: { attempts: [
      toolAttempt('ses_ROOTAAAA', { callID: 'cal_root_only', calledAt: 1700000001300, endedAt: 1700000001500 }),
    ] },
    skills: {
      observed: [{ sessionID: 'ses_CHILDAABB', skill: { id: 'observed' } }],
      admitted: [{ sessionID: 'ses_ROOTAAAA', value: ['admitted_only'] }],
      available: [{ sessionID: 'ses_ROOTAAAA', value: [{ id: 'available_only' }] }],
    },
    metrics: {
      steps: [
        step('ses_ROOTAAAA', { messageID: 'msg_blocked', finish: 'content-filter', outcome: 'ended' }),
      ],
      measurements: [],
    },
  };
  const treeToolAttempts = [
    toolAttempt('ses_ROOTAAAA', { callID: 'cal_root_only', calledAt: 1700000001300, endedAt: 1700000001500 }),
    toolAttempt('ses_CHILDAABB', { callID: 'cal_child_1', outcome: 'error',
      calledAt: 1700000001400, endedAt: 1700000001600 }),
    toolAttempt('ses_SIBLINGAA', { callID: 'cal_sibling_1', outcome: 'success',
      calledAt: 1700000001500, endedAt: 1700000001700 }),
  ];
  const projection = projectPhoenixTrace({
    execution, evidence, trace: treeTrace, toolAttempts: treeToolAttempts, phoenix: phoenixWithSkills,
  });
  assert.ok(projection.ok);
  const spans = projection.payload.resourceSpans[0].scopeSpans[0].spans;
  const valueOf = (span, key) => span.attributes.find(attribute => attribute.key === key)?.value;
  const sessionByRelation = relation => spans.find(span => span.name === 'session'
    && valueOf(span, 'evagentic.relation')?.stringValue === relation);
  const rootSession = sessionByRelation('view-root');
  const childSession = sessionByRelation('delegation-call-observed');
  const siblingSession = sessionByRelation('parent-observed-call-unknown');
  assert.equal(siblingSession.parentSpanId, undefined, 'parent-observed-call-unknown must not invent parentSpanId');
  const attemptSpans = spans.filter(span => span.name === 'tool-attempt');
  assert.equal(attemptSpans.length, 3, 'tree toolAttempts must export attempts from delegated and sibling child sessions');
  assert.equal(attemptSpans.filter(span => span.parentSpanId === childSession.spanId).length, 1);
  assert.equal(attemptSpans.filter(span => span.parentSpanId === siblingSession.spanId).length, 1);
  assert.deepEqual(valueOf(childSession, 'evagentic.tools_observed'),
    { arrayValue: { values: [{ stringValue: 'synthetic.actions.inspect' }] } });
  assert.deepEqual(valueOf(siblingSession, 'evagentic.tools_observed'),
    { arrayValue: { values: [{ stringValue: 'synthetic.actions.inspect' }] } });
  assert.deepEqual(valueOf(childSession, 'evagentic.skills_observed'),
    { arrayValue: { values: [{ stringValue: 'observed' }] } });
  assert.equal(valueOf(rootSession, 'evagentic.skills_observed'), undefined,
    'available or admitted skills without observed activation must not be exported as skills_observed');
  const serialized = JSON.stringify(projection.payload);
  assert.ok(!serialized.includes('available_only'));
  assert.ok(!serialized.includes('admitted_only'));
  const blockedStep = spans.find(span => span.name === 'model-step');
  assert.deepEqual(valueOf(blockedStep, 'evagentic.finish'), { stringValue: 'content-filter' });
  for (const span of spans) {
    for (const attribute of span.attributes) {
      assert.ok(!/guardrail|eval|rate|percentile/i.test(attribute.key),
        `content-filter must not produce guardrail/eval/rate attribute ${attribute.key}`);
    }
  }
});

test('separa espera abierta de cerrada/inválida y evita filiación con padre ambiguo o identidad insuficiente', () => {
  const edgeTrace = {
    ...trace,
    tree: {
      sessionIDs: ['ses_ROOTAAAA', 'ses_CHILDAABB', 'ses_SIBLINGAA'],
      nodes: [
        trace.tree.nodes[0],
        {
          sessionID: 'ses_CHILDAABB',
          isViewRoot: false,
          agentIDs: [],
          observedParents: ['ses_ROOTAAAA'],
          delegations: [
            { parentSessionID: 'ses_ROOTAAAA', callID: 'cal_del_1', evidence: {} },
            { parentSessionID: 'ses_SIBLINGAA', callID: 'cal_del_2', evidence: {} },
          ],
          relation: 'delegation-call-observed',
        },
        {
          sessionID: 'ses_SIBLINGAA',
          isViewRoot: false,
          agentIDs: [],
          observedParents: ['ses_CHILDAABB'],
          delegations: [
            { parentSessionID: 'ses_ROOTAAAA', callID: 'cal_del_3', evidence: {} },
          ],
          relation: 'delegation-call-observed',
        },
      ],
    },
    timeline: {
      intervals: trace.timeline.intervals,
      waits: [
        externalWait('ses_ROOTAAAA', { requestID: 'per_open', startedAt: 1700000002500,
          endedAt: null, outcome: 'not-observed' }),
        externalWait('ses_ROOTAAAA', { requestID: 'per_inverted', startedAt: 1700000002500,
          endedAt: 1700000002100, outcome: 'replied' }),
        externalWait('ses_ROOTAAAA', { requestID: 'per_closed_no_end', startedAt: 1700000002600,
          endedAt: null, outcome: 'replied' }),
        externalWait('ses_ROOTAAAA', { requestID: null, kind: 'permission',
          startedAt: 1700000002700, endedAt: 1700000002800, outcome: 'replied' }),
      ],
    },
    metrics: {
      steps: [
        step('ses_ROOTAAAA'),
        step('ses_ROOTAAAA', { messageID: null, startedAt: 1700000001100, endedAt: 1700000001200 }),
      ],
      measurements: [],
    },
  };
  const edgeAttempts = [
    toolAttempt('ses_ROOTAAAA', { callID: null, calledAt: 1700000001300, endedAt: 1700000001500 }),
    toolAttempt('ses_ROOTAAAA', { messageID: null, callID: 'cal_no_msg', calledAt: 1700000001600, endedAt: 1700000001800 }),
  ];
  const projection = projectPhoenixTrace({
    execution, evidence, trace: edgeTrace, toolAttempts: edgeAttempts, phoenix,
  });
  assert.ok(projection.ok);
  const spans = projection.payload.resourceSpans[0].scopeSpans[0].spans;
  const valueOf = (span, key) => span.attributes.find(attribute => attribute.key === key)?.value;
  for (const span of spans) {
    assert.ok(PHOENIX_SPAN_NAMES.has(span.name), `unexpected span name ${span.name}`);
    for (const attribute of span.attributes) {
      assert.ok(PHOENIX_ALLOWED_ATTRIBUTES.has(attribute.key), `unexpected attribute ${attribute.key}`);
    }
  }
  const sessions = spans.filter(span => span.name === 'session');
  const rootSession = sessions.find(span => valueOf(span, 'evagentic.relation')?.stringValue === 'view-root');
  const delegatedSessions = sessions.filter(span => valueOf(span, 'evagentic.relation')?.stringValue === 'delegation-call-observed');
  assert.equal(delegatedSessions.length, 2);
  assert.ok(delegatedSessions.every(span => span.parentSpanId === undefined),
    'ambiguous delegation parents must not invent parentSpanId');
  assert.deepEqual(valueOf(rootSession, 'evagentic.open_waits'), { intValue: '1' },
    'inverted or closed waits without valid end must not be counted as open waits');
  assert.deepEqual(valueOf(rootSession, 'evagentic.waits_without_valid_interval'), { intValue: '2' });
  assert.equal(spans.filter(span => span.name === 'wait').length, 0,
    'wait without requestID must not be emitted with fabricated identity');
  assert.equal(spans.filter(span => span.name === 'tool-attempt').length, 0,
    'tool attempts without callID or messageID must not be emitted with fabricated identity');
  assert.equal(spans.filter(span => span.name === 'model-step').length, 1,
    'model-step without messageID must not be emitted with fabricated identity');
  const executionSpan = spans.find(span => span.name === 'execution');
  assert.deepEqual(valueOf(executionSpan, 'evagentic.orphaned_references'), { intValue: '6' });
});

test('la sesión sin intervalo de ejecución conserva la envolvente parcial de pasos y los tiempos exactos de acciones posteriores', () => {
  const projection = projectPhoenixTrace({ execution, evidence, trace: traceWithPartialEnvelope, phoenix });
  assert.ok(projection.ok);
  const spans = projection.payload.resourceSpans[0].scopeSpans[0].spans;
  const valueOf = (span, key) => span.attributes.find(attribute => attribute.key === key)?.value;
  const executionSpan = spans.find(span => span.name === 'execution');
  const sessionSpans = spans.filter(span => span.name === 'session');
  assert.equal(sessionSpans.length, 2, 'both the root and the accredited child without session interval must project');
  const rootSession = sessionSpans.find(span => valueOf(span, 'evagentic.relation')?.stringValue === 'view-root');
  const childSession = sessionSpans.find(
    span => valueOf(span, 'evagentic.relation')?.stringValue === 'delegation-call-observed',
  );
  assert.ok(rootSession && childSession);
  assert.equal(childSession.parentSpanId, rootSession.spanId);
  assert.equal(childSession.startTimeUnixNano, '1700000002000000000',
    'the partial session envelope must start at its first observed step');
  assert.equal(childSession.endTimeUnixNano, '1700000005000000000',
    'the partial session envelope must not stretch to cover actions after the last step');

  const childStep = spans.find(span => span.name === 'model-step' && span.parentSpanId === childSession.spanId);
  assert.ok(childStep);
  assert.equal(childStep.startTimeUnixNano, '1700000002000000000');
  assert.equal(childStep.endTimeUnixNano, '1700000005000000000');

  const lateAttempt = spans.find(span => span.name === 'tool-attempt');
  assert.ok(lateAttempt);
  assert.equal(lateAttempt.parentSpanId, childSession.spanId);
  assert.equal(lateAttempt.startTimeUnixNano, '1700000005500000000',
    'the tool attempt after the last step must keep its exact calledAt');
  assert.equal(lateAttempt.endTimeUnixNano, '1700000006400000000',
    'the tool attempt after the last step must keep its exact endedAt');
  assert.ok(BigInt(lateAttempt.startTimeUnixNano) > BigInt(childSession.endTimeUnixNano),
    'the late action remains outside the unstretched partial session envelope');
  assert.deepEqual(valueOf(childSession, 'evagentic.tool_attempts_success'), { intValue: '1' });

  const lateWait = spans.find(span => span.name === 'wait');
  assert.ok(lateWait);
  assert.equal(lateWait.parentSpanId, childSession.spanId);
  assert.equal(lateWait.startTimeUnixNano, '1700000006500000000',
    'the wait after the last step must keep its exact startedAt');
  assert.equal(lateWait.endTimeUnixNano, '1700000006700000000',
    'the wait after the last step must keep its exact endedAt');
  assert.ok(BigInt(lateWait.startTimeUnixNano) > BigInt(childSession.endTimeUnixNano));

  assert.equal(executionSpan.startTimeUnixNano, '1700000000100000000');
  assert.equal(executionSpan.endTimeUnixNano, '1700000006700000000',
    'the execution envelope must span min(start)..max(end) without summing overlapping branches');
  assert.equal(valueOf(executionSpan, 'evagentic.incomplete_sessions_omitted'), undefined);
  assert.equal(valueOf(executionSpan, 'evagentic.orphaned_references'), undefined);

  const serialized = JSON.stringify(projection.payload);
  for (const forbidden of ['ses_STEPONLY1', 'msg_steponly_1', 'cal_partial1', 'for_partial1']) {
    assert.ok(!serialized.includes(forbidden), `payload leaked ${forbidden}`);
  }
  const repeated = projectPhoenixTrace({ execution, evidence, trace: traceWithPartialEnvelope, phoenix });
  assert.deepEqual(repeated.payload, projection.payload);

  const rootStepOnlyTrace = {
    ...traceWithPartialEnvelope,
    tree: { sessionIDs: ['ses_ROOTAAAA'], nodes: [trace.tree.nodes[0]] },
    timeline: {
      intervals: [],
      waits: [externalWait('ses_ROOTAAAA', { kind: 'form', requestID: 'for_root_late',
        startedAt: 1700000005100, endedAt: 1700000005400, outcome: 'cancelled' })],
    },
    metrics: { steps: [step('ses_ROOTAAAA')], measurements: [] },
    tools: { attempts: [toolAttempt('ses_ROOTAAAA', { callID: 'cal_root_late',
      calledAt: 1700000004300, endedAt: 1700000004800 })] },
  };
  const rootOnly = projectPhoenixTrace({ execution, evidence, trace: rootStepOnlyTrace, phoenix });
  assert.ok(rootOnly.ok, 'a root session without execution interval must still project its observed step and actions');
  const rootOnlySpans = rootOnly.payload.resourceSpans[0].scopeSpans[0].spans;
  const rootOnlySession = rootOnlySpans.find(span => span.name === 'session');
  const rootOnlyAttempt = rootOnlySpans.find(span => span.name === 'tool-attempt');
  const rootOnlyWait = rootOnlySpans.find(span => span.name === 'wait');
  const rootOnlyExecution = rootOnlySpans.find(span => span.name === 'execution');
  assert.equal(rootOnlySession.startTimeUnixNano, '1700000001000000000');
  assert.equal(rootOnlySession.endTimeUnixNano, '1700000004000000000');
  assert.equal(rootOnlyAttempt.startTimeUnixNano, '1700000004300000000');
  assert.equal(rootOnlyAttempt.endTimeUnixNano, '1700000004800000000');
  assert.equal(rootOnlyWait.startTimeUnixNano, '1700000005100000000');
  assert.equal(rootOnlyWait.endTimeUnixNano, '1700000005400000000');
  assert.equal(rootOnlyExecution.startTimeUnixNano, '1700000001000000000');
  assert.equal(rootOnlyExecution.endTimeUnixNano, '1700000005400000000');
});

test('la elegibilidad rechaza fuente desconocida, proveedor ajeno y mediciones no acreditadas', () => {
  assert.deepEqual(phoenixEligibility(phoenix, trace, execution), { ok: true });
  const foreignOnly = { ...trace, metrics: { steps: [step('ses_ROOTAAAA',
    { model: labelMetric({ providerID: 'openai', id: 'gpt-x' }, 'x') })], measurements: [] } };
  assert.equal(phoenixEligibility(phoenix, foreignOnly).reason, 'execution-not-synthetic');
  const mixedUnknown = { ...trace, metrics: { steps: [
    step('ses_ROOTAAAA'),
    step('ses_ROOTAAAA', { messageID: 'msg_unknown', model: labelMetric(null, '') }),
  ], measurements: [] } };
  assert.equal(phoenixEligibility(phoenix, mixedUnknown).reason, 'execution-not-synthetic');
  const unknownMeasurement = { ...trace, metrics: { steps: [step('ses_ROOTAAAA')],
    measurements: [{ kind: 'compaction', model: labelMetric(null, '') }] } };
  assert.equal(phoenixEligibility(phoenix, unknownMeasurement).reason, 'execution-not-synthetic');
  const sessionTotalSnapshot = { ...trace, metrics: { steps: [step('ses_ROOTAAAA')],
    measurements: [{ kind: 'session-total', model: labelMetric(null, '') }] } };
  assert.deepEqual(phoenixEligibility(phoenix, sessionTotalSnapshot, execution), { ok: true });
  const foreignExecution = { ...execution, knownModel: { providerID: 'openai', modelID: 'gpt-x' } };
  assert.equal(phoenixEligibility(phoenix, trace, foreignExecution).reason, 'execution-not-synthetic');
  assert.equal(phoenixEligibility(phoenix, { ...trace, metrics: { steps: [], measurements: [] } }).reason,
    'execution-not-synthetic');
});

test('el contrato OTLP/HTTP Protobuf codifica y decodifica fielmente los bytes según OpenTelemetry', () => {
  const projected = projectPhoenixTrace({ execution, evidence, trace, phoenix });
  assert.ok(projected.ok);
  const encoded = encodeOtlpTraceRequest(projected.payload);
  assert.ok(Buffer.isBuffer(encoded));
  assert.ok(encoded.byteLength > 0);
  const decoded = decodeOtlpTraceRequest(encoded);
  assert.deepEqual(decoded, projected.payload);
});

const startRawReceiver = (t, handler) => new Promise(resolve => {
  const requests = [];
  let closed = false;
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks);
      requests.push({ url: request.url, contentType: request.headers['content-type'] ?? '', raw });
      handler(request, response, raw);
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

test('el envío OTLP Protobuf acredita en GraphQL Relay Connection con consistencia eventual y proyecto exacto', async t => {
  const receiver = await startPhoenixReceiver(t, { find: true, findAfter: 2 });
  const receiverPhx = receiverPhoenix(receiver.baseURL);

  const verified = await sendPhoenixTrace(receiverPhx, projection(), { verifyTimeoutMs: 1000, verifyIntervalMs: 25 });
  assert.equal(verified.ok, true);
  assert.equal(verified.viewerURL, `${receiver.baseURL}/redirects/traces/${verified.traceID}`);
  assert.equal(receiver.state.graphqlQueries, 3);
  const otlpRequest = receiver.requests.find(item => item.url === '/v1/traces');
  assert.equal(otlpRequest.contentType, 'application/x-protobuf');
  assert.deepEqual(otlpRequest.decoded, projection().payload);

  const direct = await verifyPhoenixTrace(receiverPhx, verified.traceID);
  assert.deepEqual(direct, { ok: true });
});

test('el receptor simulado recibe la envolvente parcial sin estirar y las acciones posteriores con sus tiempos exactos', async t => {
  const receiver = await startPhoenixReceiver(t, { find: true });
  const receiverPhx = receiverPhoenix(receiver.baseURL);
  const partial = projectPhoenixTrace({ execution, evidence, trace: traceWithPartialEnvelope, phoenix });
  assert.ok(partial.ok);

  const verified = await sendPhoenixTrace(receiverPhx, partial, { verifyTimeoutMs: 1000, verifyIntervalMs: 25 });
  assert.equal(verified.ok, true);
  assert.equal(verified.delivery, 'otlp');
  assert.equal(verified.viewerURL, `${receiver.baseURL}/redirects/traces/${verified.traceID}`);

  const otlpRequest = receiver.requests.find(item => item.url === '/v1/traces');
  assert.equal(otlpRequest.contentType, 'application/x-protobuf');
  assert.deepEqual(otlpRequest.decoded, partial.payload);
  const spans = otlpRequest.decoded.resourceSpans[0].scopeSpans[0].spans;
  const valueOf = (span, key) => span.attributes.find(attribute => attribute.key === key)?.value;
  for (const span of spans) {
    assert.ok(PHOENIX_SPAN_NAMES.has(span.name), `unexpected span name ${span.name}`);
    for (const attribute of span.attributes) {
      assert.ok(PHOENIX_ALLOWED_ATTRIBUTES.has(attribute.key), `unexpected attribute ${attribute.key}`);
    }
  }
  const executionSpan = spans.find(span => span.name === 'execution');
  const childSession = spans.find(
    span => span.name === 'session' && valueOf(span, 'evagentic.relation')?.stringValue === 'delegation-call-observed',
  );
  const lateAttempt = spans.find(span => span.name === 'tool-attempt');
  const lateWait = spans.find(span => span.name === 'wait');
  assert.equal(spans.filter(span => span.name === 'session').length, 2);
  assert.equal(childSession.startTimeUnixNano, '1700000002000000000');
  assert.equal(childSession.endTimeUnixNano, '1700000005000000000');
  assert.equal(lateAttempt.parentSpanId, childSession.spanId);
  assert.equal(lateAttempt.startTimeUnixNano, '1700000005500000000');
  assert.equal(lateAttempt.endTimeUnixNano, '1700000006400000000');
  assert.equal(lateWait.parentSpanId, childSession.spanId);
  assert.equal(lateWait.startTimeUnixNano, '1700000006500000000');
  assert.equal(lateWait.endTimeUnixNano, '1700000006700000000');
  assert.equal(executionSpan.startTimeUnixNano, '1700000000100000000');
  assert.equal(executionSpan.endTimeUnixNano, '1700000006700000000');
});

test('repetir el envío de una traza ya acreditada no vuelve a entregar OTLP', async t => {
  const receiver = await startPhoenixReceiver(t, { find: true });
  const receiverPhx = receiverPhoenix(receiver.baseURL);

  const first = await sendPhoenixTrace(receiverPhx, projection(), { verifyTimeoutMs: 1000, verifyIntervalMs: 25 });
  assert.equal(first.ok, true);
  assert.equal(first.delivery, 'otlp');
  assert.equal(receiver.requests.filter(item => item.url === '/v1/traces').length, 1);

  const repeated = await sendPhoenixTrace(receiverPhx, projection());
  assert.equal(repeated.ok, true);
  assert.equal(repeated.delivery, 'already-verified');
  assert.equal(repeated.traceID, first.traceID);
  assert.equal(repeated.viewerURL, first.viewerURL);
  assert.equal(receiver.requests.filter(item => item.url === '/v1/traces').length, 1,
    'a repeated export of an accredited trace delivered the OTLP payload again');
});

test('reintentar sin traza visible reenvía la misma carga byte a byte y sin acreditación', async t => {
  const receiver = await startPhoenixReceiver(t, { find: false });
  const receiverPhx = receiverPhoenix(receiver.baseURL);
  const options = { verifyTimeoutMs: 60, verifyIntervalMs: 20 };

  const first = await sendPhoenixTrace(receiverPhx, projection(), options);
  assert.equal(first.ok, false);
  assert.equal(first.reason, 'trace-not-verified');
  assert.equal(first.delivery, undefined);
  const retry = await sendPhoenixTrace(receiverPhx, projection(), options);
  assert.equal(retry.ok, false);
  assert.equal(retry.reason, 'trace-not-verified');

  const exports = receiver.requests.filter(item => item.url === '/v1/traces');
  assert.equal(exports.length, 2);
  assert.equal(exports[0].raw.equals(exports[1].raw), true,
    'the retry re-delivered different bytes for the same capture');
  assert.deepEqual(exports[0].decoded, exports[1].decoded);
  assert.deepEqual(exports[1].decoded, projection().payload);
  assert.equal(new Set(exports.map(item => item.decoded.resourceSpans[0].scopeSpans[0].spans[0].traceId)).size, 1,
    'the retry produced a second trace identity for the same execution');
});

test('existencia parcial reenvía hasta acreditar todos los spans esperados y rechaza excedentes', async t => {
  const receiver = await startPhoenixReceiver(t, { find: true });
  const receiverPhx = receiverPhoenix(receiver.baseURL);
  const projected = projection();
  const expectedSpanIDs = projected.payload.resourceSpans[0].scopeSpans[0].spans.map(span => span.spanId);
  assert.ok(expectedSpanIDs.length >= 3);

  receiver.byProject.set(PHOENIX_PROJECT_NAME, new Map([[projected.traceID, new Set([expectedSpanIDs[0]])]]));
  const partialCheck = await verifyPhoenixTrace(receiverPhx, projected.traceID, expectedSpanIDs);
  assert.deepEqual(partialCheck, { ok: false, reason: 'trace-not-verified' });

  receiver.state.visibleSpanLimit = 1;
  setTimeout(() => { receiver.state.visibleSpanLimit = null; }, 40);
  const resent = await sendPhoenixTrace(receiverPhx, projected, { verifyTimeoutMs: 1000, verifyIntervalMs: 15 });
  assert.equal(resent.ok, true);
  assert.equal(resent.delivery, 'otlp');
  assert.equal(receiver.requests.filter(item => item.url === '/v1/traces').length, 1,
    'a partial trace in Phoenix must trigger an OTLP resend');
  assert.ok(receiver.state.graphqlQueries >= 3,
    'post-send verification must wait until all expected spans are ingested');

  const exactCheck = await verifyPhoenixTrace(receiverPhx, projected.traceID, expectedSpanIDs);
  assert.deepEqual(exactCheck, { ok: true });

  const repeated = await sendPhoenixTrace(receiverPhx, projected);
  assert.equal(repeated.ok, true);
  assert.equal(repeated.delivery, 'already-verified');
  assert.equal(receiver.requests.filter(item => item.url === '/v1/traces').length, 1);

  receiver.byProject.get(PHOENIX_PROJECT_NAME).get(projected.traceID).add('ffffffffffffffff');
  const surplusCheck = await verifyPhoenixTrace(receiverPhx, projected.traceID, expectedSpanIDs);
  assert.deepEqual(surplusCheck, { ok: false, reason: 'trace-not-verified' });
});

test('un 2xx OTLP sin acreditación tras espera acotada o en otro proyecto no ofrece enlace', async t => {
  const receiver = await startPhoenixReceiver(t, { find: false });
  const receiverPhx = receiverPhoenix(receiver.baseURL);
  const denied = await sendPhoenixTrace(receiverPhx, projection(), { verifyTimeoutMs: 60, verifyIntervalMs: 20 });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'trace-not-verified');
  assert.equal(denied.viewerURL, undefined);

  const projected = projection();
  const wrongProjectSpans = projected.payload.resourceSpans[0].scopeSpans[0].spans.map(span => ({
    node: { spanId: span.spanId },
  }));
  const wrongProject = await startRawReceiver(t, (request, response) => {
    if (request.url === '/v1/traces') {
      response.writeHead(200, { 'content-type': 'application/x-protobuf' });
      response.end(Buffer.alloc(0));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      data: {
        projects: {
          edges: [{
            node: {
              name: 'Flujo en Proyecto Copia',
              trace: {
                traceId: projected.traceID,
                numSpans: wrongProjectSpans.length,
                spans: { edges: wrongProjectSpans },
              },
            },
          }],
        },
      },
    }));
  });
  const wrongResult = await sendPhoenixTrace(receiverPhoenix(wrongProject.baseURL), projected,
    { verifyTimeoutMs: 40, verifyIntervalMs: 20 });
  assert.equal(wrongResult.ok, false);
  assert.equal(wrongResult.reason, 'trace-not-verified');
  assert.equal(wrongResult.viewerURL, undefined);
});

test('un phoenix apagado o que rechaza produce errores sanitizados de vocabulario cerrado', async t => {
  const receiver = await startRawReceiver(t, (request, response) => {
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end('boom at C:\\phoenix\\secret-path');
  });
  const sent = await sendPhoenixTrace(receiverPhoenix(receiver.baseURL), projection());
  assert.equal(sent.ok, false);
  assert.equal(sent.reason, 'phoenix-rejected');
  assert.equal(receiver.requests.filter(item => item.url === '/v1/traces').length, 0,
    'a pre-check rejection must not blindly send OTLP');
  await receiver.close();
  const unreachable = await sendPhoenixTrace(receiverPhoenix(receiver.baseURL), projection());
  assert.equal(unreachable.reason, 'phoenix-unreachable');
  assert.ok(!JSON.stringify(unreachable).includes('secret-path'));
});

test('la verificación sin respuesta Relay Connection interpretable se reporta sin exponer detalles', async t => {
  const plain = await startRawReceiver(t, (request, response) => {
    if (request.url === '/v1/traces') {
      response.writeHead(200, { 'content-type': 'application/x-protobuf' });
      response.end(Buffer.alloc(0));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('not-json-at-all');
  });
  const result = await sendPhoenixTrace(receiverPhoenix(plain.baseURL), projection());
  assert.equal(result.reason, 'invalid-verification-response');
  assert.equal(plain.requests.filter(item => item.url === '/v1/traces').length, 0,
    'an invalid verification response during pre-check must not blindly send OTLP');

  const legacyShape = await startRawReceiver(t, (request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: { projects: [{ trace: { traceId: phoenixTraceID(execution.id) } }] } }));
  });
  const missingEdges = await verifyPhoenixTrace(receiverPhoenix(legacyShape.baseURL), phoenixTraceID(execution.id));
  assert.equal(missingEdges.reason, 'invalid-verification-response');

  const gqlErrors = await startRawReceiver(t, (request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: { projects: { edges: [] } }, errors: [{ message: 'schema error' }] }));
  });
  const errored = await verifyPhoenixTrace(receiverPhoenix(gqlErrors.baseURL), phoenixTraceID(execution.id));
  assert.equal(errored.reason, 'invalid-verification-response');
});

test('el receptor rechaza JSON (415) y protobuf inválido (422) según contrato de Phoenix', async t => {
  const receiver = await startPhoenixReceiver(t);
  const jsonReject = await fetch(`${receiver.baseURL}/v1/traces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(jsonReject.status, 415);
  const badProto = await fetch(`${receiver.baseURL}/v1/traces`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-protobuf' },
    body: Buffer.from([0xff, 0xff, 0xff]),
  });
  assert.equal(badProto.status, 422);
});

test('el envío no sigue redirecciones del receptor local', async t => {
  let redirected = 0;
  const target = await startRawReceiver(t, (request, response) => {
    redirected++;
    response.writeHead(200, { 'content-type': 'application/x-protobuf' });
    response.end(Buffer.alloc(0));
  });
  const receiver = await startRawReceiver(t, (request, response) => {
    response.writeHead(302, { location: `${target.baseURL}/v1/traces` });
    response.end();
  });
  const result = await sendPhoenixTrace(receiverPhoenix(receiver.baseURL), projection());
  assert.equal(result.reason, 'phoenix-unreachable');
  assert.equal(redirected, 0);
  assert.equal(receiver.requests.length, 1);
});

test('los endpoints de phoenix rechazan exportar o acreditar cuando el índice está en review-required', async t => {
  const root = await mkdtemp(join(temporary, 'phoenix-review-'));
  const project = join(root, 'project');
  const capture = join(root, 'capture');
  const data = join(root, 'data');
  await mkdir(project, { recursive: true });
  await mkdir(capture, { recursive: true });
  await mkdir(data, { recursive: true });
  await writeFile(join(data, 'executions.json'), JSON.stringify({
    version: 1,
    executions: [{
      id: execution.id,
      requestKey: 'req-review',
      project,
      createdAt: 1700000000000,
      status: 'succeeded',
      dispatch: 'admitted',
      sessionID: 'ses_ROOTAAAA',
      promptMessageID: 'msg_1',
      dispatchedAt: 1700000000050,
      finishedAt: 1700000005000,
    }],
  }));
  await writeFile(join(data, 'index-review-required'), 'unclean\n');
  const configPath = join(root, 'webapp.local.json');
  await writeFile(configPath, JSON.stringify({
    version: 1,
    opencodeURL: 'http://127.0.0.1:4096',
    opencodePassword: 'x',
    projectDirectory: project,
    captureDirectory: capture,
    dataDirectory: data,
  }));
  const receiver = await startPhoenixReceiver(t);
  const app = await startApp({
    configPath,
    phoenix: { baseURL: receiver.baseURL, syntheticProviders: ['synthetic'] },
  });
  t.after(() => app.close());

  const exported = await fetch(`${app.url}/api/executions/${execution.id}/phoenix/export`, { method: 'POST' });
  assert.equal(exported.status, 503);
  assert.deepEqual(await exported.json(), { error: 'index-review-required' });

  const state = await fetch(`${app.url}/api/executions/${execution.id}/phoenix`);
  assert.equal(state.status, 503);
  assert.deepEqual(await state.json(), { error: 'index-review-required' });
  assert.equal(receiver.requests.length, 0);
});

test('el proxy de reenvío valida el puerto loopback y filtra cabeceras hop-by-hop', async t => {
  assert.throws(() => startPhoenixForwardProxy(t, 'http://127.0.0.1:0'), /port/i);
  assert.throws(() => startPhoenixForwardProxy(t, 'http://127.0.0.1:70000'), /port/i);
  assert.throws(() => startPhoenixForwardProxy(t, 'http://localhost:6006'), /127\.0\.0\.1/);

  let observedHeaders = null;
  const upstream = await startRawReceiver(t, (request, response) => {
    observedHeaders = request.headers;
    response.writeHead(200, {
      'content-type': 'application/json',
      connection: 'keep-alive, x-custom-hop',
      'keep-alive': 'timeout=99',
      'proxy-authenticate': 'Basic',
      'x-custom-hop': 'drop-me',
      'x-end-to-end': 'keep-me',
    });
    response.end('{"ok":true}');
  });
  const proxy = await startPhoenixForwardProxy(t, upstream.baseURL);

  const response = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxy.port,
      path: '/graphql',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        connection: 'keep-alive, x-req-hop',
        'keep-alive': 'timeout=5',
        'x-req-hop': 'strip-me',
        'x-keep': 'yes',
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end('{}');
  });

  assert.equal(response.status, 200);
  assert.equal(response.body, '{"ok":true}');
  assert.equal(observedHeaders['x-keep'], 'yes');
  assert.equal(observedHeaders['x-req-hop'], undefined);
  assert.equal(observedHeaders['keep-alive'], undefined);
  assert.equal(response.headers['x-end-to-end'], 'keep-me');
  assert.equal(response.headers['x-custom-hop'], undefined);
  assert.equal(response.headers['proxy-authenticate'], undefined);
  assert.notEqual(response.headers['keep-alive'], 'timeout=99');
});

test('el arnés de reenvío calcula el traceID opaco, comprueba cero trazas contra la lista REST y exige coincidencia en acreditación', async t => {
  const expectedID = expectedPhoenixTraceID(execution.id);
  assert.equal(expectedID, phoenixTraceID(execution.id));
  assert.match(expectedID, /^[0-9a-f]{32}$/);

  let listStatus = 404;
  let listBody = { detail: 'Project not found' };
  let graphqlTraceCount = 1;
  let deleteCalls = 0;

  const mock = await startRawReceiver(t, (request, response) => {
    if (request.method === 'DELETE') {
      deleteCalls++;
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.method === 'GET' && request.url.startsWith('/v1/projects/')) {
      response.writeHead(listStatus, { 'content-type': 'application/json' });
      response.end(JSON.stringify(listBody));
      return;
    }
    if (request.method === 'POST' && request.url === '/graphql') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        data: {
          projects: {
            edges: [{
              node: {
                id: 'UHJvamVjdDox',
                name: PHOENIX_PROJECT_NAME,
                traceCount: graphqlTraceCount,
                trace: {
                  id: 'VHJhY2U6MQ==',
                  traceId: expectedID,
                  numSpans: 1,
                  spans: {
                    pageInfo: { hasNextPage: false },
                    edges: [{
                      node: {
                        spanId: '0123456789abcdef',
                        parentId: null,
                        name: 'execution',
                        spanKind: 'CHAIN',
                        tokenCountPrompt: 0,
                        tokenCountCompletion: 0,
                        cumulativeTokenCountPrompt: 0,
                        cumulativeTokenCountCompletion: 0,
                        attributes: '{}',
                      },
                    }],
                  },
                },
              },
            }],
          },
        },
      }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const phoenixTarget = { baseURL: mock.baseURL, port: Number(new URL(mock.baseURL).port) };

  await assertProjectHasZeroTraces(phoenixTarget, PHOENIX_PROJECT_NAME, 'project missing');

  listStatus = 200;
  listBody = { data: [], next_cursor: null };
  graphqlTraceCount = 1;
  await assertProjectHasZeroTraces(phoenixTarget, PHOENIX_PROJECT_NAME, 'stale traceCount=1 after delete');

  listBody = { data: [{ trace_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }], next_cursor: null };
  graphqlTraceCount = 0;
  await assert.rejects(
    assertProjectHasZeroTraces(phoenixTarget, PHOENIX_PROJECT_NAME, 'stale traceCount=0 hides foreign trace'),
    /stale traceCount=0 hides foreign trace/,
  );
  assert.equal(deleteCalls, 0);

  graphqlTraceCount = 1;
  listBody = { data: [{ trace_id: expectedID }], next_cursor: null };
  const inspected = await queryPhoenixTrace(phoenixTarget, PHOENIX_PROJECT_NAME, expectedID);
  assert.equal(inspected.traceID, expectedID);
  assert.equal(inspected.traceCount, 1);

  listBody = { data: [{ trace_id: expectedID }, { trace_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }], next_cursor: null };
  await assert.rejects(
    queryPhoenixTrace(phoenixTarget, PHOENIX_PROJECT_NAME, expectedID),
    /exactly 1 trace/i,
  );
});

test('runRestartObservingDowntime detiene probeLoop ante timeout, fallo y no-op, y no espera pipes heredados', { timeout: 15000 }, async t => {
  let graphqlStatus = 200;
  let probes = 0;
  const mock = await startRawReceiver(t, (request, response) => {
    if (request.url === '/graphql') {
      probes++;
      response.writeHead(graphqlStatus, { 'content-type': 'application/json' });
      response.end(graphqlStatus === 200 ? '{"data":{"projects":{"edges":[]}}}' : 'down');
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const phoenixTarget = { baseURL: mock.baseURL, port: Number(new URL(mock.baseURL).port) };
  const nodeBin = JSON.stringify(process.execPath);

  await assert.rejects(
    runRestartObservingDowntime(phoenixTarget, `${nodeBin} -e "setTimeout(() => process.exit(0), 2000)"`, {
      timeoutMs: 150, drainMs: 100, probeIntervalMs: 20, probeTimeoutMs: 100,
    }),
    /timed out/,
  );
  await new Promise(resolve => setTimeout(resolve, 30));
  const probesAfterTimeout = probes;
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(probes, probesAfterTimeout, 'probeLoop kept polling after restart timeout');

  await assert.rejects(
    runRestartObservingDowntime(phoenixTarget, `${nodeBin} -e "process.stderr.write('boom'); process.exit(1)"`, {
      timeoutMs: 3000, drainMs: 100, probeIntervalMs: 20, probeTimeoutMs: 100,
    }),
    /code=1.*boom/s,
  );
  await new Promise(resolve => setTimeout(resolve, 30));
  const probesAfterFailure = probes;
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(probes, probesAfterFailure, 'probeLoop kept polling after non-zero restart exit');

  await assert.rejects(
    runRestartObservingDowntime(phoenixTarget, `${nodeBin} -e "process.exit(0)"`, {
      timeoutMs: 3000, drainMs: 100, probeIntervalMs: 20, probeTimeoutMs: 100,
    }),
    /never observed down/,
  );

  const root = await mkdtemp(join(temporary, 'phoenix-restart-'));
  const pidFile = join(root, 'descendant.pid');
  const scriptFile = join(root, 'restart-with-descendant.mjs');
  const stopDescendant = async () => {
    let pid;
    try { pid = Number(await (await import('node:fs/promises')).readFile(pidFile, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    try { process.kill(pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  const watchdog = setTimeout(() => { stopDescendant().catch(() => {}); }, 7000);
  t.after(async () => { clearTimeout(watchdog); await stopDescendant(); });
  await writeFile(scriptFile, [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    `const child = spawn(process.execPath, ['-e', 'process.send(process.pid); setInterval(() => {}, 1000);'], { detached: true, stdio: ['ignore', 1, 2, 'ipc'] });`,
    'child.once("message", pid => {',
    `  writeFileSync(${JSON.stringify(pidFile)}, String(pid));`,
    '  child.disconnect();',
    '  child.unref();',
    '  setTimeout(() => process.exit(0), 120);',
    '});',
  ].join('\n'));

  graphqlStatus = 503;
  const started = Date.now();
  await runRestartObservingDowntime(phoenixTarget, `${nodeBin} ${JSON.stringify(scriptFile)}`, {
    timeoutMs: 5000, drainMs: 150, probeIntervalMs: 20, probeTimeoutMs: 100,
  });
  assert.ok(Date.now() - started < 2500, 'restart waited for descendant-owned pipes');
  await new Promise(resolve => setTimeout(resolve, 30));
  const probesAfterSuccess = probes;
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(probes, probesAfterSuccess, 'probeLoop kept polling after restart completed');
});
