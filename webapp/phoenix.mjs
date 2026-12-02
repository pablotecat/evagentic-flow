import { createHash } from 'node:crypto';
import { latestLifecycle } from './evidence.mjs';

const LOOPBACK_URL = /^[a-z]+:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:#/ -]{0,63}$/;
const LABEL_KINDS = ['providers', 'models', 'tools', 'skills'];
const REQUEST_TIMEOUT = 10000;
const MAX_PAYLOAD_CHARS = 4 * 1024 * 1024;

export function createPhoenix(options) {
  if (options === null || options === undefined) return null;
  const invalid = message => { throw new Error(`App: invalid phoenix options: ${message}`); };
  if (typeof options !== 'object' || Array.isArray(options)) invalid('must be an object');
  for (const key of Object.keys(options)) {
    if (!['baseURL', 'syntheticProviders', 'labels'].includes(key)) invalid('unknown keys');
  }
  if (typeof options.baseURL !== 'string' || !LOOPBACK_URL.test(options.baseURL)) {
    invalid('baseURL must target loopback without a path');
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
const arrayAttribute = (key, values) => ({ key, value: { arrayValue: values.map(item => ({ stringValue: item })) } });

const stepStatusCode = outcome => outcome === 'ended' ? 1 : outcome === 'failed' ? 2 : 0;
const executionStatusCode = status => status === 'succeeded' ? 1 : status === 'failed' ? 2 : 0;

export const PHOENIX_EXPORT_REASONS = ['phoenix-unreachable', 'phoenix-rejected',
  'trace-not-verified', 'invalid-verification-response', 'export-too-large'];

export const phoenixViewerURL = (phoenix, traceID) =>
  `${phoenix.baseURL}/traces?traceid=${traceID}`;

export async function verifyPhoenixTrace(phoenix, traceID) {
  let response;
  try {
    response = await fetch(`${phoenix.baseURL}/graphql`, { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: `{ projects { trace(traceId: "${traceID}") { traceId } } }` }),
      redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT) });
  } catch {
    return { ok: false, reason: 'phoenix-unreachable' };
  }
  if (!response.ok) return { ok: false, reason: 'phoenix-rejected' };
  let body;
  try { body = await response.json(); }
  catch { return { ok: false, reason: 'invalid-verification-response' }; }
  const projects = body?.data?.projects;
  if (!Array.isArray(projects)) return { ok: false, reason: 'invalid-verification-response' };
  const accredited = projects.some(project => typeof project?.trace?.traceId === 'string'
    && project.trace.traceId.toLowerCase() === traceID.toLowerCase());
  return accredited ? { ok: true } : { ok: false, reason: 'trace-not-verified' };
}

export async function sendPhoenixTrace(phoenix, projection) {
  const body = JSON.stringify(projection.payload);
  if (body.length > MAX_PAYLOAD_CHARS) return { ok: false, reason: 'export-too-large' };
  let response;
  try {
    response = await fetch(`${phoenix.baseURL}/v1/traces`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body,
      redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT) });
  } catch {
    return { ok: false, reason: 'phoenix-unreachable' };
  }
  if (!response.ok) return { ok: false, reason: 'phoenix-rejected' };
  await response.arrayBuffer().catch(() => {});
  const verified = await verifyPhoenixTrace(phoenix, projection.traceID);
  if (!verified.ok) return verified;
  return { ok: true, traceID: projection.traceID, viewerURL: phoenixViewerURL(phoenix, projection.traceID) };
}

export function phoenixEligibility(phoenix, trace) {
  const steps = Array.isArray(trace?.metrics?.steps) ? trace.metrics.steps : [];
  let synthetic = 0;
  let foreign = 0;
  for (const step of steps) {
    const model = step.model?.status !== 'unknown' && step.model?.value ? step.model.value : null;
    if (model === null) continue;
    if (phoenix.syntheticProviders.has(model.providerID)) synthetic++;
    else foreign++;
  }
  return synthetic > 0 && foreign === 0 ? { ok: true } : { ok: false, reason: 'execution-not-synthetic' };
}

export function projectPhoenixTrace({ execution, evidence, trace, phoenix }) {
  if (typeof execution?.id !== 'string' || !execution.id) return { ok: false, reason: 'invalid-execution' };
  const traceID = phoenixTraceID(execution.id);
  const executionSpanID = phoenixSpanID(execution.id, 'execution', '');
  const nodes = Array.isArray(trace?.tree?.nodes) ? trace.tree.nodes : [];
  const spanIDs = new Map(nodes.map(node => [node.sessionID, phoenixSpanID(execution.id, 'session', node.sessionID)]));
  const steps = Array.isArray(trace?.metrics?.steps) ? trace.metrics.steps : [];
  const stepsWithoutStart = new Map();
  let orphanedReferences = 0;

  for (const step of steps) {
    if (!spanIDs.has(step.sessionID)) orphanedReferences++;
    else if (step.startedAt === null || step.startedAt === undefined) {
      stepsWithoutStart.set(step.sessionID, (stepsWithoutStart.get(step.sessionID) ?? 0) + 1);
    }
  }

  const spans = [];
  const executionAttributes = [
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
  spans.push({
    traceId: traceID,
    spanId: executionSpanID,
    name: 'execution',
    kind: 1,
    startTimeUnixNano: nanos(execution.createdAt),
    ...(execution.finishedAt !== null && execution.finishedAt !== undefined
      ? { endTimeUnixNano: nanos(execution.finishedAt) } : {}),
    status: { code: executionStatusCode(execution.status) },
    attributes: executionAttributes,
  });

  for (const node of nodes) {
    const sessionRows = (evidence?.rows ?? []).filter(row => row.sessionID === node.sessionID);
    const times = sessionRows
      .map(row => (typeof row.sourceTime === 'number' && Number.isFinite(row.sourceTime) ? row.sourceTime : null))
      .filter(value => value !== null);
    if (!times.length) {
      orphanedReferences++;
      continue;
    }
    const attributes = [
      stringAttribute('openinference.span.kind', 'CHAIN'),
      stringAttribute('evagentic.action', 'session'),
      stringAttribute('evagentic.relation', node.relation),
    ];
    const phase = latestLifecycle(sessionRows);
    if (phase !== null) attributes.push(stringAttribute('evagentic.phase', phase));
    const toolLabels = [...new Set((trace.tools?.attempts ?? [])
      .filter(attempt => attempt.sessionID === node.sessionID && attempt.toolName !== null)
      .map(attempt => attempt.toolName))].filter(name => phoenix.labels.tools.has(name));
    if (toolLabels.length) attributes.push(arrayAttribute('evagentic.tools_observed', toolLabels));
    const skillLabels = [...new Set((trace.skills?.observed ?? [])
      .filter(record => record.sessionID === node.sessionID && record.skill)
      .map(record => record.skill.id))].filter(name => phoenix.labels.skills.has(name));
    if (skillLabels.length) attributes.push(arrayAttribute('evagentic.skills_observed', skillLabels));
    const withoutStart = stepsWithoutStart.get(node.sessionID) ?? 0;
    if (withoutStart) attributes.push(intAttribute('evagentic.steps_without_observed_start', withoutStart));
    const delegationParent = node.relation === 'delegation-call-observed'
      && spanIDs.has(node.delegations?.[0]?.parentSessionID)
      ? spanIDs.get(node.delegations[0].parentSessionID) : null;
    spans.push({
      traceId: traceID,
      spanId: spanIDs.get(node.sessionID),
      parentSpanId: delegationParent ?? executionSpanID,
      name: 'session',
      kind: 1,
      startTimeUnixNano: nanos(Math.min(...times)),
      endTimeUnixNano: nanos(Math.max(...times)),
      status: { code: 0 },
      attributes,
    });
  }

  let sessionModelSteps = 0;
  steps.forEach((step, index) => {
    if (!spanIDs.has(step.sessionID)) return;
    if (step.startedAt === null || step.startedAt === undefined) return;
    sessionModelSteps++;
    const attributes = [
      stringAttribute('openinference.span.kind', 'LLM'),
      stringAttribute('evagentic.action', 'model-step'),
      stringAttribute('evagentic.outcome', step.outcome),
    ];
    if (step.finish !== null && step.finish !== undefined) {
      attributes.push(stringAttribute('evagentic.finish', step.finish));
    }
    const model = step.model?.status !== 'unknown' && step.model?.value ? step.model.value : null;
    if (model !== null) {
      const name = `${model.providerID}/${model.id}`;
      if (phoenix.labels.models.has(name)) attributes.push(stringAttribute('llm.model_name', name));
      if (phoenix.labels.providers.has(model.providerID)) {
        attributes.push(stringAttribute('evagentic.provider', model.providerID));
      }
    }
    const tokens = step.tokens?.status !== 'unknown' && typeof step.tokens?.value === 'object'
      && step.tokens?.value !== null ? step.tokens.value : null;
    if (tokens !== null && typeof tokens === 'object') {
      if (typeof tokens.input === 'number') attributes.push(intAttribute('llm.token_count.prompt', tokens.input));
      if (typeof tokens.output === 'number') attributes.push(intAttribute('llm.token_count.completion', tokens.output));
      if (typeof tokens.input === 'number' && typeof tokens.output === 'number') {
        attributes.push(intAttribute('llm.token_count.total', tokens.input + tokens.output));
      }
      attributes.push(stringAttribute('evagentic.tokens_basis', step.tokens.basis ?? 'unknown'));
      attributes.push(stringAttribute('evagentic.tokens_source', step.tokens.source ?? 'unknown'));
    }
    const cost = step.costUSD?.status !== 'unknown' && typeof step.costUSD?.value === 'number'
      ? step.costUSD.value : null;
    if (typeof cost === 'number') {
      attributes.push(doubleAttribute('evagentic.opencode_cost_estimate_usd', cost));
      attributes.push(stringAttribute('evagentic.cost_basis', step.costUSD.basis ?? 'unknown'));
      attributes.push(stringAttribute('evagentic.cost_source', step.costUSD.source ?? 'unknown'));
    }
    if (typeof step.providerBodyMs === 'number') {
      attributes.push(intAttribute('evagentic.time_to_first_fragment_ms', step.providerBodyMs));
    }
    spans.push({
      traceId: traceID,
      spanId: phoenixSpanID(execution.id, 'model-step', step.messageID ?? `#${index}`),
      parentSpanId: spanIDs.get(step.sessionID),
      name: 'model-step',
      kind: 1,
      startTimeUnixNano: nanos(step.startedAt),
      ...(step.endedAt !== null && step.endedAt !== undefined
        ? { endTimeUnixNano: nanos(step.endedAt) } : {}),
      status: { code: stepStatusCode(step.outcome) },
      attributes,
    });
  });

  return {
    ok: true,
    traceID,
    spanCount: spans.length,
    sessionModelSteps,
    payload: {
      resourceSpans: [{
        resource: { attributes: [
          stringAttribute('openinference.project.name', 'Flujo en Proyecto'),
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
