import { createHash } from 'node:crypto';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { latestLifecycle } from './evidence.mjs';

export const PHOENIX_PROJECT_NAME = 'Flujo en Proyecto';

const LOOPBACK_HTTP_URL = /^http:\/\/127\.0\.0\.1(?::(\d+))?$/;
const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:#/ -]{0,63}$/;
const HEX_TRACE_ID = /^[0-9a-f]{32}$/;
const HEX_SPAN_ID = /^[0-9a-f]{16}$/;
const LABEL_KINDS = ['providers', 'models', 'tools', 'skills'];
const REQUEST_TIMEOUT = 10000;
const VERIFY_TIMEOUT_MS = 1500;
const VERIFY_INTERVAL_MS = 150;
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;

const ALLOWED_EXECUTION_STATUSES = new Set(['succeeded', 'failed', 'interrupted']);
const ALLOWED_DISPATCH_STATES = new Set([
  'admitted', 'session-confirmed', 'possibly-sent', 'unconfirmed', 'selection-unavailable',
]);
const ALLOWED_RELATIONS = new Set([
  'view-root', 'delegation-call-observed', 'parent-observed-call-unknown', 'unknown',
]);
const ALLOWED_PHASES = new Set(['started', 'succeeded', 'failed', 'interrupted']);
const ALLOWED_STEP_OUTCOMES = new Set(['ended', 'failed', 'ambiguous', 'not-observed']);
const ALLOWED_STEP_FINISHES = new Set([
  'stop', 'length', 'content-filter', 'tool-calls', 'error', 'other', 'unknown',
]);
const ALLOWED_ATTEMPT_OUTCOMES = new Set(['success', 'error', 'not-observed']);
const ALLOWED_WAIT_KINDS = new Set(['form', 'permission']);
const ALLOWED_WAIT_OUTCOMES = new Set(['replied', 'cancelled']);
const ALLOWED_TOKEN_BASES = new Set(['runtime-normalized-unverified', 'unknown']);
const ALLOWED_TOKEN_SOURCES = new Set([
  'opencode.event.session.step.ended.tokens', 'opencode.event.session.step.failed.tokens', 'unknown',
]);
const ALLOWED_COST_BASES = new Set(['runtime-estimate-not-invoice', 'unknown']);
const ALLOWED_COST_SOURCES = new Set([
  'opencode.event.session.step.ended.cost', 'opencode.event.session.step.failed.cost', 'unknown',
]);

const VERIFY_TRACE_QUERY = [
  'query VerifyPhoenixTrace($projectName: String!, $traceId: ID!, $spanFirst: Int!) {',
  '  projects(first: 50, filter: { col: name, value: $projectName }) {',
  '    edges {',
  '      node {',
  '        name',
  '        trace(traceId: $traceId) {',
  '          traceId',
  '          numSpans',
  '          spans(first: $spanFirst) {',
  '            edges {',
  '              node {',
  '                spanId',
  '              }',
  '            }',
  '          }',
  '        }',
  '      }',
  '    }',
  '  }',
  '}',
].join('\n');

export function createPhoenix(options) {
  if (options === null || options === undefined) return null;
  const invalid = message => { throw new Error(`App: invalid phoenix options: ${message}`); };
  if (typeof options !== 'object' || Array.isArray(options)) invalid('must be an object');
  for (const key of Object.keys(options)) {
    if (!['baseURL', 'syntheticProviders', 'labels'].includes(key)) invalid('unknown keys');
  }
  if (typeof options.baseURL !== 'string') invalid('baseURL must target http://127.0.0.1 without a path');
  const match = LOOPBACK_HTTP_URL.exec(options.baseURL);
  if (!match) invalid('baseURL must target http://127.0.0.1 without a path');
  const port = match[1] !== undefined ? Number(match[1]) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    invalid('baseURL port must be between 1 and 65535');
  }
  const parsed = new URL(options.baseURL);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.pathname !== '/'
    || parsed.search !== '' || parsed.hash !== '' || parsed.username !== '' || parsed.password !== '') {
    invalid('baseURL must target http://127.0.0.1 without a path');
  }
  const labelList = (value, maximum) => Array.isArray(value) && value.length <= maximum
    && value.every(item => typeof item === 'string' && LABEL_PATTERN.test(item));
  if (!labelList(options.syntheticProviders, 16) || options.syntheticProviders.length < 1) {
    invalid('syntheticProviders must be a non-empty list of stable labels');
  }
  const labels = options.labels ?? {};
  if (typeof labels !== 'object' || labels === null || Array.isArray(labels)
    || !Object.keys(labels).every(kind => LABEL_KINDS.includes(kind))) invalid('labels keys');
  for (const kind of LABEL_KINDS) {
    if (labels[kind] !== undefined && !labelList(labels[kind], 64)) invalid(`labels.${kind}`);
  }
  return {
    baseURL: options.baseURL,
    port,
    syntheticProviders: new Set(options.syntheticProviders),
    labels: Object.fromEntries(LABEL_KINDS.map(kind => [kind, new Set(labels[kind] ?? [])])),
  };
}

const digested = (namespace, ...parts) => createHash('sha256')
  .update([namespace, ...parts].join('\u0000'), 'utf8').digest('hex');

export const phoenixTraceID = executionID => digested('evagentic-phoenix-trace', executionID).slice(0, 32);

const phoenixSpanID = (executionID, kind, key) =>
  digested('evagentic-phoenix-span', executionID, kind, key).slice(0, 16);

const nanos = milliseconds => (BigInt(Math.round(milliseconds)) * 1000000n).toString();

const stringAttribute = (key, value) => ({ key, value: { stringValue: value } });
const intAttribute = (key, value) => ({ key, value: { intValue: String(value) } });
const doubleAttribute = (key, value) => ({ key, value: { doubleValue: value } });
const arrayAttribute = (key, values) => ({
  key,
  value: { arrayValue: { values: values.map(item => ({ stringValue: item })) } },
});

const stepStatusCode = outcome => outcome === 'ended' ? 1 : outcome === 'failed' ? 2 : 0;
const attemptStatusCode = outcome => outcome === 'success' ? 1 : outcome === 'error' ? 2 : 0;
const executionStatusCode = status => status === 'succeeded' ? 1 : status === 'failed' ? 2 : 0;

const validInterval = (startMs, endMs) => typeof startMs === 'number' && Number.isFinite(startMs)
  && startMs > 0 && typeof endMs === 'number' && Number.isFinite(endMs) && endMs >= startMs;

const encodeVarint = input => {
  let value = BigInt.asUintN(64, BigInt(input));
  const bytes = [];
  do {
    let byte = Number(value & 0x7fn);
    value >>= 7n;
    if (value !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (value !== 0n);
  return Buffer.from(bytes);
};

const encodeTag = (fieldNumber, wireType) => encodeVarint((fieldNumber << 3) | wireType);

const encodeBytesField = (fieldNumber, buffer) => Buffer.concat([
  encodeTag(fieldNumber, 2),
  encodeVarint(buffer.length),
  buffer,
]);

const encodeStringField = (fieldNumber, text) => encodeBytesField(fieldNumber, Buffer.from(text, 'utf8'));

const encodeVarintField = (fieldNumber, value) => Buffer.concat([
  encodeTag(fieldNumber, 0),
  encodeVarint(value),
]);

const encodeFixed64Field = (fieldNumber, value) => {
  const bytes = Buffer.allocUnsafe(8);
  bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), 0);
  return Buffer.concat([encodeTag(fieldNumber, 1), bytes]);
};

const encodeDoubleField = (fieldNumber, value) => {
  const bytes = Buffer.allocUnsafe(8);
  bytes.writeDoubleLE(value, 0);
  return Buffer.concat([encodeTag(fieldNumber, 1), bytes]);
};

const encodeAnyValue = value => {
  if (typeof value?.stringValue === 'string') return encodeStringField(1, value.stringValue);
  if (typeof value?.boolValue === 'boolean') return encodeVarintField(2, value.boolValue ? 1 : 0);
  if (value?.intValue !== undefined && value?.intValue !== null) return encodeVarintField(3, value.intValue);
  if (typeof value?.doubleValue === 'number') return encodeDoubleField(4, value.doubleValue);
  if (Array.isArray(value?.arrayValue?.values)) {
    const items = value.arrayValue.values.map(item => encodeBytesField(1, encodeAnyValue(item)));
    return encodeBytesField(5, Buffer.concat(items));
  }
  return Buffer.alloc(0);
};

const encodeKeyValue = attribute => Buffer.concat([
  encodeStringField(1, attribute.key),
  encodeBytesField(2, encodeAnyValue(attribute.value)),
]);

const encodeStatus = status => {
  const parts = [];
  if (typeof status?.message === 'string' && status.message.length > 0) {
    parts.push(encodeStringField(2, status.message));
  }
  if (typeof status?.code === 'number' && status.code !== 0) {
    parts.push(encodeVarintField(3, status.code));
  }
  return Buffer.concat(parts);
};

const encodeSpan = span => {
  const parts = [
    encodeBytesField(1, Buffer.from(span.traceId, 'hex')),
    encodeBytesField(2, Buffer.from(span.spanId, 'hex')),
  ];
  if (typeof span.parentSpanId === 'string' && span.parentSpanId.length > 0) {
    parts.push(encodeBytesField(4, Buffer.from(span.parentSpanId, 'hex')));
  }
  parts.push(
    encodeStringField(5, span.name),
    encodeVarintField(6, span.kind ?? 1),
    encodeFixed64Field(7, span.startTimeUnixNano),
    encodeFixed64Field(8, span.endTimeUnixNano),
  );
  for (const attribute of span.attributes ?? []) {
    parts.push(encodeBytesField(9, encodeKeyValue(attribute)));
  }
  const encodedStatus = encodeStatus(span.status);
  if (encodedStatus.length > 0) parts.push(encodeBytesField(15, encodedStatus));
  return Buffer.concat(parts);
};

export function encodeOtlpTraceRequest(payload) {
  const resourceSpanBuffers = [];
  for (const resourceSpan of payload?.resourceSpans ?? []) {
    const parts = [];
    const resourceAttributes = (resourceSpan.resource?.attributes ?? [])
      .map(attribute => encodeBytesField(1, encodeKeyValue(attribute)));
    if (resourceAttributes.length > 0) {
      parts.push(encodeBytesField(1, Buffer.concat(resourceAttributes)));
    }
    for (const scopeSpan of resourceSpan.scopeSpans ?? []) {
      const scopeParts = [];
      const scopeFields = [];
      if (typeof scopeSpan.scope?.name === 'string' && scopeSpan.scope.name.length > 0) {
        scopeFields.push(encodeStringField(1, scopeSpan.scope.name));
      }
      if (typeof scopeSpan.scope?.version === 'string' && scopeSpan.scope.version.length > 0) {
        scopeFields.push(encodeStringField(2, scopeSpan.scope.version));
      }
      if (scopeFields.length > 0) {
        scopeParts.push(encodeBytesField(1, Buffer.concat(scopeFields)));
      }
      for (const span of scopeSpan.spans ?? []) {
        scopeParts.push(encodeBytesField(2, encodeSpan(span)));
      }
      parts.push(encodeBytesField(2, Buffer.concat(scopeParts)));
    }
    resourceSpanBuffers.push(encodeBytesField(1, Buffer.concat(parts)));
  }
  return Buffer.concat(resourceSpanBuffers);
}

const loopbackLookup = (hostname, options, callback) => {
  const done = typeof options === 'function' ? options : callback;
  if (hostname !== '127.0.0.1') {
    done(new Error('non-loopback host forbidden'));
    return;
  }
  if (typeof options === 'object' && options?.all) {
    done(null, [{ address: '127.0.0.1', family: 4 }]);
    return;
  }
  done(null, '127.0.0.1', 4);
};

const postLoopback = (phoenix, path, contentType, body) => new Promise(resolve => {
  let settled = false;
  const finish = value => {
    if (settled) return;
    settled = true;
    resolve(value);
  };
  const request = http.request({
    host: '127.0.0.1',
    port: phoenix.port,
    path,
    method: 'POST',
    headers: {
      host: `127.0.0.1:${phoenix.port}`,
      'content-type': contentType,
      'content-length': String(body.byteLength),
    },
    lookup: loopbackLookup,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  }, response => {
    const status = response.statusCode ?? 0;
    const chunks = [];
    let size = 0;
    response.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) {
        response.destroy();
        finish({ ok: false, reason: 'invalid-verification-response' });
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => {
      if (status >= 300 && status < 400) {
        finish({ ok: false, reason: 'phoenix-unreachable' });
        return;
      }
      if (status < 200 || status >= 300) {
        finish({ ok: false, reason: 'phoenix-rejected' });
        return;
      }
      finish({ ok: true, status, body: Buffer.concat(chunks) });
    });
    response.on('error', () => finish({ ok: false, reason: 'phoenix-unreachable' }));
  });
  request.on('error', () => finish({ ok: false, reason: 'phoenix-unreachable' }));
  request.end(body);
});

export const PHOENIX_EXPORT_REASONS = ['phoenix-unreachable', 'phoenix-rejected',
  'trace-not-verified', 'invalid-verification-response', 'export-too-large'];

export const phoenixViewerURL = (phoenix, traceID) =>
  `${phoenix.baseURL}/redirects/traces/${encodeURIComponent(traceID)}`;

export function projectionSpanIDs(projection) {
  const ids = [];
  for (const resourceSpan of projection?.payload?.resourceSpans ?? []) {
    for (const scopeSpan of resourceSpan?.scopeSpans ?? []) {
      for (const span of scopeSpan?.spans ?? []) {
        if (typeof span?.spanId === 'string') ids.push(span.spanId);
      }
    }
  }
  return ids;
}

export async function verifyPhoenixTrace(phoenix, traceID, expectedSpanIDs = null) {
  if (typeof traceID !== 'string' || !HEX_TRACE_ID.test(traceID)) {
    return { ok: false, reason: 'trace-not-verified' };
  }
  let expected = null;
  if (expectedSpanIDs !== null && expectedSpanIDs !== undefined) {
    const list = [...expectedSpanIDs];
    if (list.length === 0) return { ok: false, reason: 'trace-not-verified' };
    expected = new Set();
    for (const id of list) {
      if (typeof id !== 'string' || !HEX_SPAN_ID.test(id.toLowerCase())) {
        return { ok: false, reason: 'trace-not-verified' };
      }
      expected.add(id.toLowerCase());
    }
    if (expected.size !== list.length) return { ok: false, reason: 'trace-not-verified' };
  }
  const spanFirst = expected ? Math.max(expected.size + 1, 50) : 50;
  const payload = Buffer.from(JSON.stringify({
    query: VERIFY_TRACE_QUERY,
    variables: { projectName: PHOENIX_PROJECT_NAME, traceId: traceID, spanFirst },
  }), 'utf8');
  const response = await postLoopback(phoenix, '/graphql', 'application/json', payload);
  if (!response.ok) return response;
  let body;
  try { body = JSON.parse(response.body.toString('utf8')); }
  catch { return { ok: false, reason: 'invalid-verification-response' }; }
  if (Array.isArray(body?.errors) && body.errors.length > 0) {
    return { ok: false, reason: 'invalid-verification-response' };
  }
  const edges = body?.data?.projects?.edges;
  if (!Array.isArray(edges)) return { ok: false, reason: 'invalid-verification-response' };
  const projectEdge = edges.find(edge => edge?.node?.name === PHOENIX_PROJECT_NAME);
  const trace = projectEdge?.node?.trace;
  if (!trace || typeof trace.traceId !== 'string' || trace.traceId.toLowerCase() !== traceID.toLowerCase()) {
    return { ok: false, reason: 'trace-not-verified' };
  }
  if (typeof trace.numSpans !== 'number' || !Number.isInteger(trace.numSpans) || trace.numSpans < 0
    || !Array.isArray(trace.spans?.edges)) {
    return { ok: false, reason: 'invalid-verification-response' };
  }
  const observed = new Set();
  for (const edge of trace.spans.edges) {
    const spanId = edge?.node?.spanId;
    if (typeof spanId !== 'string') return { ok: false, reason: 'invalid-verification-response' };
    observed.add(spanId.toLowerCase());
  }
  if (expected !== null) {
    if (trace.numSpans !== expected.size || trace.spans.edges.length !== expected.size
      || observed.size !== expected.size) {
      return { ok: false, reason: 'trace-not-verified' };
    }
    for (const id of expected) {
      if (!observed.has(id)) return { ok: false, reason: 'trace-not-verified' };
    }
    return { ok: true };
  }
  return trace.numSpans >= 1 && observed.size >= 1
    ? { ok: true }
    : { ok: false, reason: 'trace-not-verified' };
}

export async function sendPhoenixTrace(phoenix, projection, options = {}) {
  const expected = projectionSpanIDs(projection);
  const accredited = await verifyPhoenixTrace(phoenix, projection.traceID, expected);
  if (accredited.ok) {
    return { ok: true, traceID: projection.traceID,
      viewerURL: phoenixViewerURL(phoenix, projection.traceID), delivery: 'already-verified' };
  }
  if (accredited.reason !== 'trace-not-verified') return accredited;
  const body = encodeOtlpTraceRequest(projection.payload);
  if (body.byteLength > MAX_PAYLOAD_BYTES) return { ok: false, reason: 'export-too-large' };
  const response = await postLoopback(phoenix, '/v1/traces', 'application/x-protobuf', body);
  if (!response.ok) return response;
  const verifyTimeoutMs = typeof options.verifyTimeoutMs === 'number'
    ? options.verifyTimeoutMs : VERIFY_TIMEOUT_MS;
  const verifyIntervalMs = typeof options.verifyIntervalMs === 'number'
    ? options.verifyIntervalMs : VERIFY_INTERVAL_MS;
  const deadline = Date.now() + Math.max(0, verifyTimeoutMs);
  for (;;) {
    const verified = await verifyPhoenixTrace(phoenix, projection.traceID, expected);
    if (verified.ok) {
      return { ok: true, traceID: projection.traceID,
        viewerURL: phoenixViewerURL(phoenix, projection.traceID), delivery: 'otlp' };
    }
    if (verified.reason !== 'trace-not-verified') return verified;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return verified;
    await delay(Math.min(Math.max(1, verifyIntervalMs), remaining));
  }
}

const accreditedSyntheticModel = (phoenix, metric) => {
  if (metric?.status === 'unknown') return false;
  const providerID = metric?.value?.providerID;
  return typeof providerID === 'string' && phoenix.syntheticProviders.has(providerID);
};

export function phoenixEligibility(phoenix, trace, execution = null) {
  if (execution?.knownModel?.providerID && !phoenix.syntheticProviders.has(execution.knownModel.providerID)) {
    return { ok: false, reason: 'execution-not-synthetic' };
  }
  const steps = Array.isArray(trace?.metrics?.steps) ? trace.metrics.steps : [];
  let synthetic = 0;
  for (const step of steps) {
    if (!accreditedSyntheticModel(phoenix, step?.model)) {
      return { ok: false, reason: 'execution-not-synthetic' };
    }
    synthetic++;
  }
  const measurements = Array.isArray(trace?.metrics?.measurements) ? trace.metrics.measurements : [];
  for (const measurement of measurements) {
    if (measurement?.kind === 'session-total' && measurement?.model?.status === 'unknown') continue;
    if (!accreditedSyntheticModel(phoenix, measurement?.model)) {
      return { ok: false, reason: 'execution-not-synthetic' };
    }
  }
  return synthetic > 0 ? { ok: true } : { ok: false, reason: 'execution-not-synthetic' };
}

export function projectPhoenixTrace({ execution, evidence, trace, toolAttempts, phoenix }) {
  if (typeof execution?.id !== 'string' || !execution.id) return { ok: false, reason: 'invalid-execution' };
  if (!ALLOWED_EXECUTION_STATUSES.has(execution.status) || !ALLOWED_DISPATCH_STATES.has(execution.dispatch)) {
    return { ok: false, reason: 'invalid-execution' };
  }
  const traceID = phoenixTraceID(execution.id);
  const executionSpanID = phoenixSpanID(execution.id, 'execution', '');
  const nodes = Array.isArray(trace?.tree?.nodes) ? trace.tree.nodes : [];
  const intervals = Array.isArray(trace?.timeline?.intervals) ? trace.timeline.intervals : [];
  const steps = Array.isArray(trace?.metrics?.steps) ? trace.metrics.steps : [];

  const sessionBounds = new Map();
  const extendBound = (sessionID, startMs, endMs) => {
    const existing = sessionBounds.get(sessionID);
    if (!existing) sessionBounds.set(sessionID, { startMs, endMs });
    else {
      existing.startMs = Math.min(existing.startMs, startMs);
      existing.endMs = Math.max(existing.endMs, endMs);
    }
  };

  let incompleteIntervalsOmitted = 0;
  for (const interval of intervals) {
    if (typeof interval?.sessionID !== 'string' || !interval.sessionID) continue;
    if (validInterval(interval.startedAt, interval.endedAt)) {
      extendBound(interval.sessionID, interval.startedAt, interval.endedAt);
    } else {
      incompleteIntervalsOmitted++;
    }
  }

  const stepsWithoutValidInterval = new Map();
  for (const step of steps) {
    if (typeof step?.sessionID !== 'string' || !step.sessionID) continue;
    if (validInterval(step.startedAt, step.endedAt)) {
      extendBound(step.sessionID, step.startedAt, step.endedAt);
    } else {
      stepsWithoutValidInterval.set(step.sessionID, (stepsWithoutValidInterval.get(step.sessionID) ?? 0) + 1);
    }
  }

  const emittedSessionSpanIDs = new Map();
  let incompleteSessionsOmitted = 0;
  for (const node of nodes) {
    if (sessionBounds.has(node.sessionID)) {
      emittedSessionSpanIDs.set(node.sessionID, phoenixSpanID(execution.id, 'session', node.sessionID));
    } else {
      incompleteSessionsOmitted++;
    }
  }

  if (emittedSessionSpanIDs.size === 0) {
    return { ok: false, reason: 'no-observed-runtime-intervals' };
  }

  let orphanedReferences = 0;
  let traceStartMs = Infinity;
  let traceEndMs = -Infinity;
  const childSpans = [];

  const attempts = Array.isArray(toolAttempts) ? toolAttempts
    : (Array.isArray(trace?.tools?.attempts) ? trace.tools.attempts : []);
  const waits = Array.isArray(trace?.timeline?.waits) ? trace.timeline.waits : [];
  const attemptOutcomeCounts = new Map();
  const attemptsWithoutValidInterval = new Map();
  const openWaits = new Map();
  const waitsWithoutObservedStart = new Map();
  const waitsWithoutValidInterval = new Map();

  for (const attempt of attempts) {
    const sessionID = attempt?.sessionID;
    if (typeof sessionID !== 'string' || !sessionID || !emittedSessionSpanIDs.has(sessionID)) {
      orphanedReferences++;
      continue;
    }
    const outcome = ALLOWED_ATTEMPT_OUTCOMES.has(attempt.outcome) ? attempt.outcome : 'not-observed';
    const counts = attemptOutcomeCounts.get(sessionID)
      ?? { success: 0, error: 0, 'not-observed': 0 };
    counts[outcome]++;
    attemptOutcomeCounts.set(sessionID, counts);
    if (!validInterval(attempt.calledAt, attempt.endedAt)) {
      attemptsWithoutValidInterval.set(sessionID, (attemptsWithoutValidInterval.get(sessionID) ?? 0) + 1);
      continue;
    }
    if (typeof attempt.messageID !== 'string' || !attempt.messageID
      || typeof attempt.callID !== 'string' || !attempt.callID) {
      orphanedReferences++;
      continue;
    }
    traceStartMs = Math.min(traceStartMs, attempt.calledAt);
    traceEndMs = Math.max(traceEndMs, attempt.endedAt);
    const attributes = [
      stringAttribute('openinference.span.kind', 'TOOL'),
      stringAttribute('evagentic.action', 'tool-attempt'),
      stringAttribute('evagentic.outcome', outcome),
    ];
    if (typeof attempt.toolName === 'string' && phoenix.labels.tools.has(attempt.toolName)) {
      attributes.push(stringAttribute('tool.name', attempt.toolName));
    }
    childSpans.push({
      traceId: traceID,
      spanId: phoenixSpanID(execution.id, 'tool-attempt',
        JSON.stringify([sessionID, attempt.messageID, attempt.callID, attempt.calledAt])),
      parentSpanId: emittedSessionSpanIDs.get(sessionID),
      name: 'tool-attempt',
      kind: 1,
      startTimeUnixNano: nanos(attempt.calledAt),
      endTimeUnixNano: nanos(attempt.endedAt),
      status: { code: attemptStatusCode(outcome) },
      attributes,
    });
  }

  for (const wait of waits) {
    const sessionID = wait?.sessionID;
    if (typeof sessionID !== 'string' || !sessionID || !emittedSessionSpanIDs.has(sessionID)) {
      orphanedReferences++;
      continue;
    }
    const startedKnown = typeof wait.startedAt === 'number' && Number.isFinite(wait.startedAt)
      && wait.startedAt > 0;
    if (!startedKnown) {
      waitsWithoutObservedStart.set(sessionID, (waitsWithoutObservedStart.get(sessionID) ?? 0) + 1);
      continue;
    }
    const endObserved = wait.endedAt !== null && wait.endedAt !== undefined;
    const outcomeClosed = ALLOWED_WAIT_OUTCOMES.has(wait.outcome);
    if (!endObserved && !outcomeClosed) {
      openWaits.set(sessionID, (openWaits.get(sessionID) ?? 0) + 1);
      continue;
    }
    if (!validInterval(wait.startedAt, wait.endedAt)) {
      waitsWithoutValidInterval.set(sessionID, (waitsWithoutValidInterval.get(sessionID) ?? 0) + 1);
      continue;
    }
    if (typeof wait.requestID !== 'string' || !wait.requestID
      || typeof wait.kind !== 'string' || !wait.kind) {
      orphanedReferences++;
      continue;
    }
    traceStartMs = Math.min(traceStartMs, wait.startedAt);
    traceEndMs = Math.max(traceEndMs, wait.endedAt);
    const outcome = ALLOWED_WAIT_OUTCOMES.has(wait.outcome) ? wait.outcome : 'not-observed';
    const attributes = [
      stringAttribute('openinference.span.kind', 'CHAIN'),
      stringAttribute('evagentic.action', 'wait'),
      stringAttribute('evagentic.outcome', outcome),
    ];
    if (ALLOWED_WAIT_KINDS.has(wait.kind)) {
      attributes.push(stringAttribute('evagentic.wait_kind', wait.kind));
    }
    childSpans.push({
      traceId: traceID,
      spanId: phoenixSpanID(execution.id, 'wait',
        JSON.stringify([sessionID, wait.kind, wait.requestID, wait.startedAt])),
      parentSpanId: emittedSessionSpanIDs.get(sessionID),
      name: 'wait',
      kind: 1,
      startTimeUnixNano: nanos(wait.startedAt),
      endTimeUnixNano: nanos(wait.endedAt),
      status: { code: 0 },
      attributes,
    });
  }

  for (const node of nodes) {
    const spanID = emittedSessionSpanIDs.get(node.sessionID);
    if (!spanID) continue;
    const bounds = sessionBounds.get(node.sessionID);
    traceStartMs = Math.min(traceStartMs, bounds.startMs);
    traceEndMs = Math.max(traceEndMs, bounds.endMs);
    const relation = ALLOWED_RELATIONS.has(node.relation) ? node.relation : 'unknown';
    const sessionRows = (evidence?.rows ?? []).filter(row => row.sessionID === node.sessionID);
    const attributes = [
      stringAttribute('openinference.span.kind', 'CHAIN'),
      stringAttribute('evagentic.action', 'session'),
      stringAttribute('evagentic.relation', relation),
    ];
    const phase = latestLifecycle(sessionRows);
    if (phase !== null && ALLOWED_PHASES.has(phase)) {
      attributes.push(stringAttribute('evagentic.phase', phase));
    }
    const toolLabels = [...new Set(attempts
      .filter(attempt => attempt?.sessionID === node.sessionID && typeof attempt.toolName === 'string')
      .map(attempt => attempt.toolName))].filter(name => phoenix.labels.tools.has(name));
    if (toolLabels.length) attributes.push(arrayAttribute('evagentic.tools_observed', toolLabels));
    const skillLabels = [...new Set((trace.skills?.observed ?? [])
      .filter(record => record.sessionID === node.sessionID && typeof record.skill?.id === 'string')
      .map(record => record.skill.id))].filter(name => phoenix.labels.skills.has(name));
    if (skillLabels.length) attributes.push(arrayAttribute('evagentic.skills_observed', skillLabels));
    const missingSteps = stepsWithoutValidInterval.get(node.sessionID) ?? 0;
    if (missingSteps) attributes.push(intAttribute('evagentic.steps_without_valid_interval', missingSteps));
    const attemptOutcomes = attemptOutcomeCounts.get(node.sessionID);
    if (attemptOutcomes) {
      attributes.push(intAttribute('evagentic.tool_attempts_success', attemptOutcomes.success));
      attributes.push(intAttribute('evagentic.tool_attempts_error', attemptOutcomes.error));
      attributes.push(intAttribute('evagentic.tool_attempts_not_observed', attemptOutcomes['not-observed']));
    }
    const missingAttempts = attemptsWithoutValidInterval.get(node.sessionID) ?? 0;
    if (missingAttempts) attributes.push(intAttribute('evagentic.tool_attempts_without_valid_interval', missingAttempts));
    const openWaitCount = openWaits.get(node.sessionID) ?? 0;
    if (openWaitCount) attributes.push(intAttribute('evagentic.open_waits', openWaitCount));
    const missingWaitStarts = waitsWithoutObservedStart.get(node.sessionID) ?? 0;
    if (missingWaitStarts) attributes.push(intAttribute('evagentic.waits_without_observed_start', missingWaitStarts));
    const invalidWaitIntervals = waitsWithoutValidInterval.get(node.sessionID) ?? 0;
    if (invalidWaitIntervals) {
      attributes.push(intAttribute('evagentic.waits_without_valid_interval', invalidWaitIntervals));
    }
    let parentSpanId;
    if (relation === 'view-root') {
      parentSpanId = executionSpanID;
    } else if (relation === 'delegation-call-observed') {
      const delegationParents = [...new Set((node.delegations ?? [])
        .map(entry => entry?.parentSessionID)
        .filter(id => typeof id === 'string' && id.length > 0))];
      const observedParents = [...new Set((node.observedParents ?? [])
        .filter(id => typeof id === 'string' && id.length > 0))];
      const consistentObserved = observedParents.length === 0
        || (observedParents.length === 1 && observedParents[0] === delegationParents[0]);
      if (delegationParents.length === 1 && consistentObserved
        && emittedSessionSpanIDs.has(delegationParents[0])) {
        parentSpanId = emittedSessionSpanIDs.get(delegationParents[0]);
      } else {
        orphanedReferences++;
      }
    }
    childSpans.push({
      traceId: traceID,
      spanId: spanID,
      ...(parentSpanId ? { parentSpanId } : {}),
      name: 'session',
      kind: 1,
      startTimeUnixNano: nanos(bounds.startMs),
      endTimeUnixNano: nanos(bounds.endMs),
      status: { code: 0 },
      attributes,
    });
  }

  let sessionModelSteps = 0;
  for (const step of steps) {
    if (!emittedSessionSpanIDs.has(step?.sessionID)) {
      orphanedReferences++;
      continue;
    }
    if (!validInterval(step.startedAt, step.endedAt)) continue;
    if (typeof step.messageID !== 'string' || !step.messageID) {
      orphanedReferences++;
      continue;
    }
    sessionModelSteps++;
    traceStartMs = Math.min(traceStartMs, step.startedAt);
    traceEndMs = Math.max(traceEndMs, step.endedAt);
    const outcome = ALLOWED_STEP_OUTCOMES.has(step.outcome) ? step.outcome : 'not-observed';
    const attributes = [
      stringAttribute('openinference.span.kind', 'LLM'),
      stringAttribute('evagentic.action', 'model-step'),
      stringAttribute('evagentic.outcome', outcome),
    ];
    if (ALLOWED_STEP_FINISHES.has(step.finish)) {
      attributes.push(stringAttribute('evagentic.finish', step.finish));
    }
    const model = step.model?.status !== 'unknown' && step.model?.value ? step.model.value : null;
    if (model !== null && typeof model.providerID === 'string' && typeof model.id === 'string') {
      const name = `${model.providerID}/${model.id}`;
      if (phoenix.labels.models.has(name)) attributes.push(stringAttribute('llm.model_name', name));
      if (phoenix.labels.providers.has(model.providerID)) {
        attributes.push(stringAttribute('evagentic.provider', model.providerID));
      }
    }
    const tokens = step.tokens?.status !== 'unknown' && typeof step.tokens?.value === 'object'
      && step.tokens?.value !== null ? step.tokens.value : null;
    if (tokens !== null) {
      if (typeof tokens.input === 'number' && Number.isFinite(tokens.input) && tokens.input >= 0) {
        attributes.push(intAttribute('llm.token_count.prompt', Math.trunc(tokens.input)));
      }
      if (typeof tokens.output === 'number' && Number.isFinite(tokens.output) && tokens.output >= 0) {
        attributes.push(intAttribute('llm.token_count.completion', Math.trunc(tokens.output)));
      }
      const tokensBasis = ALLOWED_TOKEN_BASES.has(step.tokens.basis) ? step.tokens.basis : 'unknown';
      const tokensSource = ALLOWED_TOKEN_SOURCES.has(step.tokens.source) ? step.tokens.source : 'unknown';
      attributes.push(stringAttribute('evagentic.tokens_basis', tokensBasis));
      attributes.push(stringAttribute('evagentic.tokens_source', tokensSource));
    }
    const cost = step.costUSD?.status !== 'unknown' && typeof step.costUSD?.value === 'number'
      && Number.isFinite(step.costUSD.value) && step.costUSD.value >= 0
      ? step.costUSD.value : null;
    if (cost !== null) {
      attributes.push(doubleAttribute('evagentic.opencode_cost_estimate_usd', cost));
      const costBasis = ALLOWED_COST_BASES.has(step.costUSD.basis) ? step.costUSD.basis : 'unknown';
      const costSource = ALLOWED_COST_SOURCES.has(step.costUSD.source) ? step.costUSD.source : 'unknown';
      attributes.push(stringAttribute('evagentic.cost_basis', costBasis));
      attributes.push(stringAttribute('evagentic.cost_source', costSource));
    }
    if (typeof step.firstFragmentMs === 'number' && Number.isFinite(step.firstFragmentMs)
      && step.firstFragmentMs >= 0) {
      attributes.push(intAttribute('evagentic.time_to_first_fragment_ms', Math.trunc(step.firstFragmentMs)));
    }
    childSpans.push({
      traceId: traceID,
      spanId: phoenixSpanID(execution.id, 'model-step', step.messageID),
      parentSpanId: emittedSessionSpanIDs.get(step.sessionID),
      name: 'model-step',
      kind: 1,
      startTimeUnixNano: nanos(step.startedAt),
      endTimeUnixNano: nanos(step.endedAt),
      status: { code: stepStatusCode(outcome) },
      attributes,
    });
  }

  if (!validInterval(traceStartMs, traceEndMs)) {
    return { ok: false, reason: 'no-observed-runtime-intervals' };
  }

  const executionAttributes = [
    stringAttribute('openinference.span.kind', 'CHAIN'),
    stringAttribute('evagentic.action', 'execution'),
    stringAttribute('evagentic.status', execution.status),
    stringAttribute('evagentic.dispatch', execution.dispatch),
  ];
  if (Array.isArray(evidence?.gaps) && evidence.gaps.length) {
    executionAttributes.push(intAttribute('evagentic.capture_gap_rows', evidence.gaps.length));
  }
  if (orphanedReferences) {
    executionAttributes.push(intAttribute('evagentic.orphaned_references', orphanedReferences));
  }
  if (incompleteSessionsOmitted) {
    executionAttributes.push(intAttribute('evagentic.incomplete_sessions_omitted', incompleteSessionsOmitted));
  }
  if (incompleteIntervalsOmitted) {
    executionAttributes.push(intAttribute('evagentic.incomplete_intervals_omitted', incompleteIntervalsOmitted));
  }

  const spans = [{
    traceId: traceID,
    spanId: executionSpanID,
    name: 'execution',
    kind: 1,
    startTimeUnixNano: nanos(traceStartMs),
    endTimeUnixNano: nanos(traceEndMs),
    status: { code: executionStatusCode(execution.status) },
    attributes: executionAttributes,
  }, ...childSpans];

  return {
    ok: true,
    traceID,
    spanCount: spans.length,
    sessionModelSteps,
    payload: {
      resourceSpans: [{
        resource: { attributes: [
          stringAttribute('openinference.project.name', PHOENIX_PROJECT_NAME),
          stringAttribute('service.name', 'evagentic-webapp'),
        ] },
        scopeSpans: [{
          scope: { name: 'evagentic.webapp.phoenix', version: '1' },
          spans,
        }],
      }],
    },
  };
}
