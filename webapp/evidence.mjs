import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const reader = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'inspect.mjs');
const INBOX_ENQUEUED = 'session.inbox.enqueued';
const TEXT_ENDED = 'session.text.ended';
const EXECUTION_PREFIX = 'session.execution.';
const cache = new Map();
const pendingReads = new Map();
const TTL = 700;
const READER_TIMEOUT = 20000;
const READER_MAX_OUTPUT = 64 * 1024 * 1024;
const READER_MAX_ERRORS = 4096;
const READER_CONCURRENCY = 4;
let activeReaders = 0;
const waitingReaders = [];

export function latestLifecycle(rows) {
  const events = rows.filter(row => row.type?.startsWith(EXECUTION_PREFIX));
  if (!events.length || events.some(row => row.sourceSequence === null
    || row.sourceAggregateID !== events[0].sourceAggregateID)) return null;
  return events.reduce((latest, row) => row.sourceSequence > latest.sourceSequence ? row : latest).lifecycle?.phase;
}

const spawnReader = (captureDirectory, args) => new Promise(resolve => {
  const child = spawn(process.execPath, [reader, captureDirectory, ...args]);
  let output = '';
  let errors = '';
  let settled = false;
  const finish = value => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(value);
  };
  const abort = reason => {
    child.kill();
    finish({ ok: false, reason });
  };
  const timer = setTimeout(() => abort('reader-timeout'), READER_TIMEOUT);
  child.stdout.setEncoding('utf8').on('data', chunk => {
    output += chunk;
    if (output.length > READER_MAX_OUTPUT) abort('reader-output-too-large');
  });
  child.stderr.setEncoding('utf8').on('data', chunk => {
    if (errors.length < READER_MAX_ERRORS) errors += chunk;
  });
  child.on('error', error => finish({ ok: false, reason: error.message }));
  child.on('close', code => {
    if (code !== 0) return finish({ ok: false, reason: errors.trim() || `reader exited with ${code}` });
    const rows = [];
    const lines = output.split('\n');
    for (let index = 0; index < lines.length; index++) {
      if (!lines[index]) continue;
      try { rows.push(JSON.parse(lines[index])); }
      catch { return finish({ ok: false, reason: `invalid-reader-line:${index + 1}` }); }
    }
    finish({ ok: true, rows });
  });
});

const runReader = async (captureDirectory, args) => {
  if (activeReaders >= READER_CONCURRENCY) await new Promise(resolve => waitingReaders.push(resolve));
  else activeReaders++;
  try { return await spawnReader(captureDirectory, args); }
  finally {
    const next = waitingReaders.shift();
    if (next) next();
    else activeReaders--;
  }
};

const runCached = async (captureDirectory, args) => {
  const key = JSON.stringify([captureDirectory, ...args]);
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < TTL) return cached.value;
  const inFlight = pendingReads.get(key);
  if (inFlight) return inFlight;
  if (cache.size > 50) cache.clear();
  const read = runReader(captureDirectory, args).then(value => {
    cache.set(key, { at: Date.now(), value });
    return value;
  }).finally(() => pendingReads.delete(key));
  pendingReads.set(key, read);
  return read;
};

const sessionTree = (rows, rootSessionID) => {
  const sessionIDs = new Set([rootSessionID]);
  for (let size = -1; size !== sessionIDs.size;) {
    size = sessionIDs.size;
    for (const row of rows) {
      if (row.sessionID && sessionIDs.has(row.parentSessionID)) sessionIDs.add(row.sessionID);
      if (row.childSessionID && sessionIDs.has(row.sessionID)) sessionIDs.add(row.childSessionID);
    }
  }
  const scoped = rows.filter(row => sessionIDs.has(row.sessionID));
  const lastObserved = scoped.reduce((latest, row) =>
    latest === null || row.observedAt > latest ? row.observedAt : latest, null);
  return { sessionIDs, scoped,
    horizon: lastObserved === null ? null : new Date(lastObserved).toISOString() };
};
export async function readRows(captureDirectory, sessionID = null) {
  return runCached(captureDirectory, sessionID ? [sessionID] : []);
}

const readMode = (captureDirectory, sessionID, mode) => runCached(captureDirectory, [sessionID, mode]);

export async function readSession(captureDirectory, sessionID) {
  const read = await readRows(captureDirectory);
  if (!read.ok) return { ok: false, reason: read.reason };
  const rows = read.rows.filter(row => row.sessionID === sessionID);
  const { sessionIDs, scoped, horizon } = sessionTree(read.rows, sessionID);
  const reference = row => ({ captureID: row.captureID, arrival: row.arrival, observedAt: row.observedAt });
  const interactionKey = row =>
    `${row.sessionID}\u0000${row.interaction.kind}\u0000${row.interaction.requestID}`;
  const resolvedKeys = new Set();
  for (const row of scoped) {
    if (row.interaction?.requestID && row.interaction.phase !== 'requested') resolvedKeys.add(interactionKey(row));
  }
  const requests = new Map();
  const resolved = [];
  const identity = entry => `${entry.sessionID}\u0000${entry.kind}\u0000${entry.requestID}`;
  for (const row of scoped) {
    const interaction = row.interaction;
    if (!interaction?.requestID) continue;
    const entry = {
      kind: interaction.kind,
      sessionID: row.sessionID,
      requestID: interaction.requestID,
      request: interaction.request ?? null,
      observedAt: row.observedAt,
    };
    if (interaction.phase !== 'requested') resolved.push({ ...entry,
      phase: interaction.phase, response: interaction.response ?? null });
    else requests.set(identity(entry), entry);
  }
  for (const entry of resolved) entry.request = requests.get(identity(entry))?.request ?? entry.request;
  const pending = [...requests.entries()]
    .filter(([key]) => !resolvedKeys.has(key))
    .map(([, entry]) => entry);
  return {
    ok: true,
    rows: read.rows,
    admission: rows.find(row => row.type === INBOX_ENQUEUED && row.messageID),
    entries: rows.filter(row => row.type === INBOX_ENQUEUED && row.content?.role === 'user')
      .map(row => ({ text: row.content.text })),
    responses: rows.filter(row => row.type === TEXT_ENDED && row.content?.role === 'assistant')
      .map(row => ({ text: row.content.text })),
    captureIDs: [...new Set(scoped.map(row => row.captureID).filter(Boolean))],
    recorderFailed: read.rows.some(row => row.type === 'recorder.failed'),
    scope: { kind: 'observed-session-tree', rootSessionID: sessionID, sessionIDs: [...sessionIDs] },
    gaps: read.rows.filter(row => row.type === 'recorder.gap')
      .map(row => ({ ...reference(row), scope: 'capture', reason: row.reason })),
    omissions: scoped.filter(row => row.omissions?.length)
      .map(row => ({ ...reference(row), sessionID: row.sessionID, type: row.type, omissions: row.omissions })),
    horizon,
    interactions: { pending, resolved },
  };
}

const OBSERVATION_STAGES = {
  admitted: 'admitted-skill',
  available: 'availability',
  runtimeDefinition: 'runtime-definition',
  deployedFile: 'deployed-file',
  environment: 'environment',
};
const TRACE_MODES = ['--tree', '--tools', '--metrics', '--coverage'];

const traceNodes = (scoped, sessionIDs, selectedSessionID, reference) => [...sessionIDs].map(sessionID => {
  const sessionRows = scoped.filter(row => row.sessionID === sessionID);
  const present = value => value !== null && value !== undefined;
  const agentIDs = [...new Set(sessionRows.map(row => row.agentID).filter(present))];
  const observedParents = [...new Set(sessionRows.map(row => row.parentSessionID).filter(present))];
  const delegations = scoped.filter(row => row.childSessionID === sessionID)
    .map(row => ({ parentSessionID: row.sessionID, callID: row.callID ?? null,
      evidence: { ...reference(row), type: row.type } }));
  return {
    sessionID,
    isViewRoot: sessionID === selectedSessionID,
    agentIDs,
    observedParents,
    delegations,
    relation: sessionID === selectedSessionID ? 'view-root'
      : delegations.length ? 'delegation-call-observed'
      : observedParents.length ? 'parent-observed-call-unknown' : 'unknown',
  };
});

const traceSkills = (scoped, reference) => {
  const observation = stage => scoped
    .filter(row => row.type === 'recorder.observation' && row.stage === stage)
    .map(row => ({ observationTime: row.observationTime, source: row.source,
      identity: row.identity ?? null, sessionID: row.sessionID, messageID: row.messageID ?? null,
      eventID: row.eventID ?? null, status: row.status, omissions: row.omissions,
      redactions: row.redactions, value: row.value, sha256: row.sha256 ?? null,
      hashBasis: row.hashBasis, evidence: reference(row) }));
  return {
    observed: scoped.filter(row => row.skill)
      .map(row => ({ sessionID: row.sessionID, messageID: row.messageID ?? null,
        callID: row.callID ?? null, type: row.type, skill: row.skill, evidence: reference(row) })),
    admitted: observation(OBSERVATION_STAGES.admitted),
    available: observation(OBSERVATION_STAGES.available),
    definitions: [...observation(OBSERVATION_STAGES.runtimeDefinition),
      ...observation(OBSERVATION_STAGES.deployedFile)],
    environment: observation(OBSERVATION_STAGES.environment),
  };
};

const traceDiagnostics = (metrics, tools, coverage) => {
  const ofType = type => metrics.rows.filter(row => row.type === type);
  const steps = ofType('diagnostic.model-step');
  return {
    timeline: { intervals: ofType('diagnostic.execution-interval'), waits: ofType('diagnostic.wait') },
    tools: { attempts: tools.rows },
    metrics: {
      steps,
      models: modelUsage(steps),
      measurements: ofType('diagnostic.measurement'),
      pendingInbox: ofType('diagnostic.pending-inbox'),
      coverage: metrics.rows.find(row => row.type === 'diagnostic.metric-coverage') ?? null,
    },
    captureDiagnostics: coverage.rows.find(row => row.type === 'diagnostic.capture-coverage') ?? null,
  };
};

const finiteNumber = value => typeof value === 'number' && Number.isFinite(value);

const emptyTokenSum = () => ({ input: null, output: null, reasoning: null, cache: { read: null, write: null } });

const addFinite = (sum, value) => (finiteNumber(value) ? (sum ?? 0) + value : sum);

const addTokenSum = (sum, value) => {
  sum.input = addFinite(sum.input, value.input);
  sum.output = addFinite(sum.output, value.output);
  sum.reasoning = addFinite(sum.reasoning, value.reasoning);
  sum.cache.read = addFinite(sum.cache.read, value.cache?.read);
  sum.cache.write = addFinite(sum.cache.write, value.cache?.write);
};

const hasObservedTokens = value => value !== null && typeof value === 'object'
  && [value.input, value.output, value.reasoning, value.cache?.read, value.cache?.write].some(finiteNumber);

function modelUsage(steps) {
  const groups = new Map();
  const groupKey = model => (model === null ? null : JSON.stringify([model.providerID, model.id]));
  for (const [index, step] of steps.entries()) {
    const model = step.model?.value ?? null;
    const key = groupKey(model);
    if (!groups.has(key)) groups.set(key, { model, steps: [], tokens: null, costUSD: null });
    const group = groups.get(key);
    const ambiguous = step.outcome === 'ambiguous';
    const tokensObserved = !ambiguous && hasObservedTokens(step.tokens?.value ?? null);
    const costObserved = !ambiguous && finiteNumber(step.costUSD?.value);
    group.steps.push({ index, sessionID: step.sessionID, messageID: step.messageID ?? null,
      outcome: step.outcome, tokensObserved, costObserved });
    if (tokensObserved) {
      group.tokens ??= emptyTokenSum();
      addTokenSum(group.tokens, step.tokens.value);
    }
    if (costObserved) group.costUSD = (group.costUSD ?? 0) + step.costUSD.value;
  }
  const label = model => `${model.providerID}/${model.id}`;
  return [...groups.values()].map(group => ({
    model: group.model,
    steps: group.steps,
    tokens: {
      value: group.tokens,
      contributingSteps: group.steps.filter(step => step.tokensObserved).length,
      unknownSteps: group.steps.filter(step => !step.tokensObserved && step.outcome !== 'ambiguous').length,
    },
    costUSD: {
      value: group.costUSD,
      contributingSteps: group.steps.filter(step => step.costObserved).length,
      unknownSteps: group.steps.filter(step => !step.costObserved && step.outcome !== 'ambiguous').length,
    },
    ambiguousSteps: group.steps.filter(step => step.outcome === 'ambiguous').length,
    failedWithConsumption: group.steps
      .filter(step => step.outcome === 'failed' && (step.tokensObserved || step.costObserved)).length,
  })).sort((a, b) => {
    if (a.model === null) return b.model === null ? 0 : 1;
    if (b.model === null) return -1;
    return label(a.model) < label(b.model) ? -1 : label(a.model) > label(b.model) ? 1 : 0;
  });
}

const resolveSelection = async (captureDirectory, rootSessionID, requestedSessionID) => {
  if (requestedSessionID !== null && (typeof requestedSessionID !== 'string' || !requestedSessionID
    || requestedSessionID.startsWith('--'))) return { ok: false, notInExecution: true };
  const selectedSessionID = requestedSessionID ?? rootSessionID;
  const session = await readSession(captureDirectory, rootSessionID);
  if (!session.ok) return { ok: false, reason: session.reason };
  if (selectedSessionID !== rootSessionID && !session.scope.sessionIDs.includes(selectedSessionID)) {
    return { ok: false, notInExecution: true };
  }
  return { ok: true, selectedSessionID, session };
};

export async function readTrace(captureDirectory, rootSessionID, requestedSessionID = null) {
  const selection = await resolveSelection(captureDirectory, rootSessionID, requestedSessionID);
  if (!selection.ok) return selection;
  const { selectedSessionID } = selection;
  const reads = await Promise.all(TRACE_MODES.map(mode => readMode(captureDirectory, selectedSessionID, mode)));
  for (const read of reads) {
    if (!read.ok) return { ok: false, reason: read.reason };
  }
  const [tree, tools, metrics, coverage] = reads;
  const { sessionIDs, scoped, horizon } = sessionTree(tree.rows, selectedSessionID);
  const reference = row => ({ captureID: row.captureID, arrival: row.arrival, eventID: row.eventID ?? null });
  return {
    ok: true,
    readable: true,
    selectedSessionID,
    tree: { nodes: traceNodes(scoped, sessionIDs, selectedSessionID, reference),
      sessionIDs: [...sessionIDs] },
    ...traceDiagnostics(metrics, tools, coverage),
    skills: traceSkills(scoped, reference),
    horizon,
  };
}

export async function readTreeToolAttempts(captureDirectory, rootSessionID) {
  const read = await readMode(captureDirectory, rootSessionID, '--metrics');
  if (!read.ok) return { ok: false, reason: read.reason };
  return {
    ok: true,
    attempts: read.rows
      .filter(row => row.type === 'diagnostic.tool-attempt')
      .map(row => ({
        sessionID: row.sessionID ?? null,
        messageID: row.messageID ?? null,
        callID: row.callID ?? null,
        toolName: row.toolName ?? null,
        outcome: row.outcome ?? 'not-observed',
        calledAt: row.calledAt ?? null,
        endedAt: row.endedAt ?? null,
      })),
  };
}

export async function readDeliverables(captureDirectory, rootSessionID, requestedSessionID = null) {
  const selection = await resolveSelection(captureDirectory, rootSessionID, requestedSessionID);
  if (!selection.ok) return selection;
  const { selectedSessionID, session } = selection;
  const targetSessions = requestedSessionID === null ? session.scope.sessionIDs : [selectedSessionID];
  const reads = await Promise.all(targetSessions
    .map(sessionID => readMode(captureDirectory, sessionID, '--deliverables')));
  const reference = row => ({ captureID: row.captureID, arrival: row.arrival, observedAt: row.observedAt });
  const texts = (sessionID, type, role) => session.rows
    .filter(row => row.type === type && row.sessionID === sessionID && row.content?.role === role)
    .map(row => ({ text: row.content.text }));
  const sessions = targetSessions.map((sessionID, index) => ({
    sessionID,
    isRoot: sessionID === rootSessionID,
    entries: texts(sessionID, INBOX_ENQUEUED, 'user'),
    responses: texts(sessionID, TEXT_ENDED, 'assistant'),
    ...reads[index].ok ? { readable: true } : { readable: false, reason: reads[index].reason },
    deliverables: (reads[index].ok ? reads[index].rows : []).map(row => ({
      source: row.source,
      identity: row.identity ?? null,
      status: row.status,
      value: row.status === 'captured' ? row.value : null,
      sha256: row.sha256 ?? null,
      hashBasis: row.hashBasis ?? null,
      observationTime: row.observationTime,
      sessionID: row.sessionID,
      messageID: row.messageID ?? null,
      eventID: row.eventID ?? null,
      omissions: row.omissions ?? [],
      redactions: row.redactions ?? [],
      evidence: reference(row),
    })),
  }));
  return {
    ok: true,
    readable: true,
    selectedSessionID,
    query: {
      mode: requestedSessionID !== null ? 'selected-session' : 'known-sessions-explicit',
      sessions: targetSessions,
    },
    sessions,
    scope: session.scope,
    horizon: session.horizon,
  };
}