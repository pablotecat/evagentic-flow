import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { eventually, fixture, records } from './support/instance.mjs';
import { startPhoenixForwardProxy } from './support/phoenix-proxy.mjs';
import { appFetch, createExecution, executionDetail, launchWebapp } from './support/webapp.mjs';

const RAW_PHOENIX_URL = process.env.EVAGENTIC_PHOENIX_REAL_URL?.trim() ?? '';
const RESTART_COMMAND = process.env.EVAGENTIC_PHOENIX_RESTART_CMD?.trim() ?? '';
const SKIP_REASON = 'set EVAGENTIC_PHOENIX_REAL_URL=http://127.0.0.1:<port> to run against the coordinated local Phoenix instance';
const RESTART_SKIP_REASON = `${SKIP_REASON} and EVAGENTIC_PHOENIX_RESTART_CMD=<command that restarts Phoenix with the same storage>`;
const EXPECTED_PROJECT_NAME = 'Flujo en Proyecto';
const LOOPBACK_HTTP_URL = /^http:\/\/127\.0\.0\.1(?::(\d+))?$/;

const parseLoopbackPhoenix = raw => {
  const match = LOOPBACK_HTTP_URL.exec(raw);
  assert.ok(match, 'EVAGENTIC_PHOENIX_REAL_URL must target http://127.0.0.1[:port] without a path');
  const port = match[1] !== undefined ? Number(match[1]) : 80;
  assert.ok(Number.isInteger(port) && port >= 1 && port <= 65535, 'EVAGENTIC_PHOENIX_REAL_URL port out of range');
  return { baseURL: raw, port };
};

const INSPECT_TRACE_QUERY = [
  'query InspectPhoenixTrace($projectName: String!, $traceId: ID!) {',
  '  projects(first: 50, filter: { col: name, value: $projectName }) {',
  '    edges {',
  '      node {',
  '        id',
  '        name',
  '        trace(traceId: $traceId) {',
  '          id',
  '          traceId',
  '          numSpans',
  '          spans(first: 50) {',
  '            edges {',
  '              node {',
  '                spanId',
  '                parentId',
  '                name',
  '                spanKind',
  '                tokenCountPrompt',
  '                tokenCountCompletion',
  '                cumulativeTokenCountPrompt',
  '                cumulativeTokenCountCompletion',
  '                attributes',
  '              }',
  '            }',
  '          }',
  '        }',
  '      }',
  '    }',
  '  }',
  '}',
].join('\n');

const SYNTHETIC_PHOENIX_OPTIONS = baseURL => ({
  baseURL,
  syntheticProviders: ['synthetic'],
  labels: { providers: ['synthetic'], models: ['synthetic/synthetic'] },
});

const flattenAttributes = (value, prefix = '', result = {}) => {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
  for (const [key, entry] of Object.entries(parsed)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      flattenAttributes(entry, fullKey, result);
    } else {
      result[fullKey] = entry;
    }
  }
  return result;
};

const loopbackRequest = (port, method, path, contentType, body) => new Promise((resolve, reject) => {
  const request = http.request({
    host: '127.0.0.1',
    port,
    path,
    method,
    headers: contentType === null ? {} : {
      'content-type': contentType,
      'content-length': String(body.byteLength),
    },
    signal: AbortSignal.timeout(30000),
  }, response => {
    const chunks = [];
    response.on('data', chunk => chunks.push(chunk));
    response.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({ status: response.statusCode ?? 0, text });
    });
    response.on('error', reject);
  });
  request.on('error', reject);
  request.end(contentType === null ? undefined : body);
});

const postLoopbackJson = (phoenix, path, payload) => loopbackRequest(phoenix.port, 'POST', path,
  'application/json', Buffer.from(JSON.stringify(payload), 'utf8'));

const queryPhoenixTrace = async (phoenix, traceID) => {
  const response = await postLoopbackJson(phoenix, '/graphql', {
    query: INSPECT_TRACE_QUERY,
    variables: { projectName: EXPECTED_PROJECT_NAME, traceId: traceID },
  });
  assert.equal(response.status, 200, `Phoenix GraphQL returned HTTP ${response.status}`);
  const parsed = JSON.parse(response.text);
  assert.ok(!Array.isArray(parsed.errors) || parsed.errors.length === 0,
    'Phoenix GraphQL returned errors while inspecting the trace');
  const projectEdge = (parsed?.data?.projects?.edges ?? [])
    .find(edge => edge?.node?.name === EXPECTED_PROJECT_NAME);
  assert.ok(projectEdge, 'the synthetic project was not found in Phoenix');
  const trace = projectEdge.node.trace;
  assert.ok(trace && typeof trace.traceId === 'string', 'the exported trace was not found in Phoenix');
  assert.equal(trace.traceId.toLowerCase(), traceID.toLowerCase());
  const spanEdges = trace?.spans?.edges;
  assert.ok(Array.isArray(spanEdges), 'Phoenix trace did not return spans.edges');
  return {
    projectGlobalID: projectEdge.node.id,
    traceGlobalID: trace.id,
    traceID: trace.traceId,
    numSpans: trace.numSpans,
    spans: spanEdges.map(edge => ({
      spanId: edge.node.spanId,
      parentId: edge.node.parentId ?? null,
      name: edge.node.name,
      spanKind: edge.node.spanKind,
      tokenCountPrompt: edge.node.tokenCountPrompt,
      tokenCountCompletion: edge.node.tokenCountCompletion,
      cumulativeTokenCountPrompt: edge.node.cumulativeTokenCountPrompt,
      cumulativeTokenCountCompletion: edge.node.cumulativeTokenCountCompletion,
      attributes: flattenAttributes(edge.node.attributes),
    })).sort((left, right) => left.spanId.localeCompare(right.spanId)),
  };
};

const assertTraceCarriesConsumption = inspected => {
  const modelSteps = inspected.spans.filter(span => span.name === 'model-step');
  assert.ok(modelSteps.length >= 1, 'the exported trace has no model-step spans to protect');
  const prompt = modelSteps.reduce((sum, span) => sum + (span.attributes['llm.token_count.prompt'] ?? 0), 0);
  const completion = modelSteps.reduce((sum, span) => sum + (span.attributes['llm.token_count.completion'] ?? 0), 0);
  const cost = modelSteps.reduce((sum, span) => sum + (span.attributes['evagentic.opencode_cost_estimate_usd'] ?? 0), 0);
  assert.ok(prompt > 0, 'the exported trace carries no prompt tokens to protect from duplication');
  assert.ok(completion > 0, 'the exported trace carries no completion tokens to protect from duplication');
  assert.ok(cost > 0, 'the exported trace carries no cost estimate to protect from duplication');
  const phoenixPrompt = modelSteps.reduce((sum, span) => sum + (span.tokenCountPrompt ?? 0), 0);
  const phoenixCompletion = modelSteps.reduce((sum, span) => sum + (span.tokenCountCompletion ?? 0), 0);
  assert.equal(phoenixPrompt, prompt,
    'Phoenix did not materialize the prompt token counts the trace attributes carry');
  assert.equal(phoenixCompletion, completion,
    'Phoenix did not materialize the completion token counts the trace attributes carry');
};

const postRawOtlp = (phoenix, raw) => loopbackRequest(phoenix.port, 'POST', '/v1/traces',
  'application/x-protobuf', raw);

const deletePhoenixProject = async phoenix => {
  const response = await loopbackRequest(phoenix.port, 'DELETE',
    `/v1/projects/${encodeURIComponent(EXPECTED_PROJECT_NAME)}`, null, undefined);
  assert.ok(response.status === 204 || response.status === 404,
    `deleting the synthetic project failed with HTTP ${response.status}: ${response.text}`);
  return response.status;
};

const awaitSucceededExecution = async (app, executionId) => eventually(async () => {
  const detail = await executionDetail(app, executionId);
  return detail.body.execution.status === 'succeeded' && detail.body.execution.promptMessageID !== null
    ? detail : undefined;
}, 'synthetic execution did not complete', 240000);

const executionCount = async app =>
  (await appFetch(app, '/api/executions')).body.executions.length;

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

const assertInvariantsUntouched = async (app, instance, executionId, { journalBefore, trafficBefore, executionsBefore }) => {
  const detail = await executionDetail(app, executionId);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.execution.status, 'succeeded');
  assert.ok(detail.body.capture.readable);
  assert.equal(await executionCount(app), executionsBefore,
    'failing or retrying the export created another execution');
  assert.equal(JSON.stringify(await records(instance.captureDirectory)), journalBefore,
    'an export failure, retry or duplicate delivery altered the capture journal');
  assert.equal(instance.simulationLog().split('\n').filter(Boolean).length, trafficBefore,
    'an export failure, retry or duplicate delivery dispatched synthetic traffic');
  return detail;
};

const decodeSegment = segment => {
  try { return decodeURIComponent(segment); }
  catch { return segment; }
};

const isExactTraceIdentifier = (value, traceGlobalID, traceID) => typeof value === 'string'
  && value.length > 0
  && (value === traceGlobalID || value.toLowerCase() === traceID.toLowerCase());

const assertResolvedPhoenixTraceURL = (urlText, { baseURL, projectGlobalID, traceGlobalID, traceID }) => {
  const finalURL = new URL(urlText);
  assert.equal(finalURL.origin, baseURL);
  assert.ok(!finalURL.pathname.startsWith('/redirects/traces/'),
    'Phoenix link stayed on the pre-redirect route');
  const segments = finalURL.pathname.split('/').filter(Boolean).map(decodeSegment);
  const projectIndex = segments.indexOf('projects');
  assert.ok(projectIndex !== -1 && projectIndex + 1 < segments.length,
    'Phoenix trace redirect did not resolve to a project route');
  assert.equal(segments[projectIndex + 1], projectGlobalID,
    'Phoenix trace redirect resolved to a different project');
  const tracesIndex = segments.indexOf('traces', projectIndex + 2);
  const pathTrace = tracesIndex !== -1 ? segments[tracesIndex + 1] : null;
  const queryTraces = [...finalURL.searchParams.values()];
  const hasExactTrace = isExactTraceIdentifier(pathTrace, traceGlobalID, traceID)
    || queryTraces.some(value => isExactTraceIdentifier(value, traceGlobalID, traceID));
  assert.ok(hasExactTrace, 'Phoenix trace redirect did not resolve to the exact trace identifier');
};

test('Phoenix real: reenvío, reintento y doble entrega no duplican la traza ni el consumo',
  { skip: !RAW_PHOENIX_URL ? SKIP_REASON : false, timeout: 420000 }, async t => {
    const phoenix = parseLoopbackPhoenix(RAW_PHOENIX_URL);
    const instance = await fixture(t, { simulation: true, modelCost: { input: 1, output: 2 },
      config: { secrets: ['synthetic-secret-42'] } });

    const closedPort = await freePort();
    const unreachable = await launchWebapp(t, instance,
      { phoenix: SYNTHETIC_PHOENIX_OPTIONS(`http://127.0.0.1:${closedPort}`) });
    const created = await createExecution(unreachable.app, 'phoenix-57-reenvio',
      'Encargo sintético de reenvío. SYNTHETIC_USAGE_A clave synthetic-secret-42.');
    assert.equal(created.status, 201);
    const executionId = created.body.execution.id;
    const detail = await awaitSucceededExecution(unreachable.app, executionId);
    const rootSessionID = detail.body.execution.sessionID;

    const invariants = {
      journalBefore: JSON.stringify(await records(instance.captureDirectory)),
      trafficBefore: instance.simulationLog().split('\n').filter(Boolean).length,
      executionsBefore: await executionCount(unreachable.app),
    };
    const fresh = await appFetch(unreachable.app, `/api/executions/${executionId}/phoenix`);
    assert.equal(fresh.body.closed, true);
    assert.equal(fresh.body.query, 'trace-not-verified');
    assert.equal(fresh.body.trace, null);

    const down = await appFetch(unreachable.app, `/api/executions/${executionId}/phoenix/export`,
      { method: 'POST' });
    assert.equal(down.status, 502);
    assert.equal(down.body.error, 'export-unconfirmed');
    assert.equal(down.body.reason, 'phoenix-unreachable');
    await assertInvariantsUntouched(unreachable.app, instance, executionId, invariants);
    await unreachable.app.close();

    const proxy = await startPhoenixForwardProxy(t, RAW_PHOENIX_URL, { silent: true });
    const { app } = await launchWebapp(t, instance, { phoenix: SYNTHETIC_PHOENIX_OPTIONS(proxy.baseURL) });

    const landed = await appFetch(app, `/api/executions/${executionId}/phoenix/export`, { method: 'POST' });
    assert.equal(landed.status, 502);
    assert.equal(landed.body.error, 'export-unconfirmed');
    assert.equal(landed.body.reason, 'phoenix-unreachable');
    assert.equal(proxy.deliveries().length, 1);
    const deliveredRaw = proxy.deliveries()[0].raw;
    assert.ok(deliveredRaw.byteLength > 0);
    await assertInvariantsUntouched(app, instance, executionId, invariants);

    const visible = await eventually(async () => {
      const state = await appFetch(app, `/api/executions/${executionId}/phoenix`);
      return state.body.query === 'verified' ? state : undefined;
    }, 'the delivered trace never became accredited in Phoenix', 60000);
    const traceID = visible.body.trace.traceID;
    const viewerURL = visible.body.trace.viewerURL;
    assert.equal(viewerURL, `${phoenix.baseURL}/redirects/traces/${traceID}`);

    proxy.state.silent = false;
    const retried = await appFetch(app, `/api/executions/${executionId}/phoenix/export`, { method: 'POST' });
    assert.equal(retried.status, 200);
    assert.equal(retried.body.phoenix.delivery, 'already-verified');
    assert.equal(retried.body.phoenix.traceID, traceID);
    assert.equal(retried.body.phoenix.viewerURL, viewerURL);
    assert.equal(proxy.deliveries().length, 1,
      'the retry after the trace arrived re-delivered the OTLP payload');
    await assertInvariantsUntouched(app, instance, executionId, invariants);

    const beforeReplay = await queryPhoenixTrace(phoenix, traceID);
    assertTraceCarriesConsumption(beforeReplay);
    assert.equal(beforeReplay.spans.filter(span => span.name === 'execution').length, 1);
    assert.ok(beforeReplay.spans.some(span => span.name === 'session'));

    const replay = await postRawOtlp(phoenix, deliveredRaw);
    assert.ok(replay.status >= 200 && replay.status < 300,
      `the duplicate OTLP delivery was rejected with HTTP ${replay.status}`);
    await delay(2000);
    assert.deepEqual(await queryPhoenixTrace(phoenix, traceID), beforeReplay,
      'the duplicate delivery changed the trace right after ingestion');
    await delay(2000);
    assert.deepEqual(await queryPhoenixTrace(phoenix, traceID), beforeReplay,
      'the duplicate delivery duplicated spans, counts or consumption in Phoenix');

    const retriedAgain = await appFetch(app, `/api/executions/${executionId}/phoenix/export`, { method: 'POST' });
    assert.equal(retriedAgain.status, 200);
    assert.equal(retriedAgain.body.phoenix.delivery, 'already-verified');
    assert.equal(proxy.deliveries().length, 1);
    const finalDetail = await assertInvariantsUntouched(app, instance, executionId, invariants);
    assert.equal(finalDetail.body.conversation.entries[0].text,
      'Encargo sintético de reenvío. SYNTHETIC_USAGE_A clave [REDACTED].');
    assert.ok(!JSON.stringify(beforeReplay).includes(rootSessionID),
      'the inspected trace leaked the raw session identifier');

    await deletePhoenixProject(phoenix);
    const afterDeletion = await eventually(async () => {
      const state = await appFetch(app, `/api/executions/${executionId}/phoenix`);
      return state.body.query === 'trace-not-verified' ? state : undefined;
    }, 'the trace stayed accredited after the synthetic project was deleted', 60000);
    assert.equal(afterDeletion.body.trace, null);
  });

test('Phoenix real: reiniciar con almacenamiento persistente conserva la traza y el enlace exacto',
  { skip: !RAW_PHOENIX_URL ? RESTART_SKIP_REASON : !RESTART_COMMAND ? RESTART_SKIP_REASON : false,
    timeout: 420000 }, async t => {
    const phoenix = parseLoopbackPhoenix(RAW_PHOENIX_URL);
    const instance = await fixture(t, { simulation: true, modelCost: { input: 1, output: 2 },
      config: { secrets: ['synthetic-secret-42'] } });
    const { app } = await launchWebapp(t, instance, { phoenix: SYNTHETIC_PHOENIX_OPTIONS(RAW_PHOENIX_URL) });

    const created = await createExecution(app, 'phoenix-57-reinicio',
      'Encargo sintético de reinicio. SYNTHETIC_USAGE_A clave synthetic-secret-42.');
    assert.equal(created.status, 201);
    const executionId = created.body.execution.id;
    await awaitSucceededExecution(app, executionId);

    const invariants = {
      journalBefore: JSON.stringify(await records(instance.captureDirectory)),
      trafficBefore: instance.simulationLog().split('\n').filter(Boolean).length,
      executionsBefore: await executionCount(app),
    };

    const sent = await appFetch(app, `/api/executions/${executionId}/phoenix/export`, { method: 'POST' });
    assert.equal(sent.status, 200);
    assert.equal(sent.body.phoenix.delivery, 'otlp');
    const traceID = sent.body.phoenix.traceID;
    const beforeRestart = await queryPhoenixTrace(phoenix, traceID);
    assertTraceCarriesConsumption(beforeRestart);

    const restart = spawnSync(RESTART_COMMAND, { shell: true, encoding: 'utf8', timeout: 240000 });
    assert.equal(restart.status, 0,
      `the Phoenix restart command failed\nstdout: ${restart.stdout}\nstderr: ${restart.stderr}`);
    await eventually(async () => {
      const probe = await postLoopbackJson(phoenix, '/graphql',
        { query: '{ projects(first: 1) { edges { node { id } } } }' });
      return probe.status === 200;
    }, 'Phoenix did not serve GraphQL again after the restart', 240000);

    const stateAfter = await appFetch(app, `/api/executions/${executionId}/phoenix`);
    assert.equal(stateAfter.body.query, 'verified');
    assert.equal(stateAfter.body.trace.traceID, traceID);
    assert.equal(stateAfter.body.trace.viewerURL, sent.body.phoenix.viewerURL);
    const afterRestart = await queryPhoenixTrace(phoenix, traceID);
    assert.deepEqual(afterRestart, beforeRestart,
      'the trace changed across the Phoenix restart');

    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    t.after(() => context.close());
    const page = await context.newPage();
    await page.goto(`${app.url}/#/executions/${encodeURIComponent(executionId)}/conversation`);
    const link = page.getByRole('link', { name: 'Ver en Phoenix' });
    await link.waitFor({ timeout: 30000 });
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(await link.getAttribute('data-phoenix-trace'), traceID);
    const [popup] = await Promise.all([context.waitForEvent('page'), link.click()]);
    t.after(() => popup.close().catch(() => {}));
    await popup.waitForLoadState('domcontentloaded');
    await popup.waitForURL(url => url.origin === phoenix.baseURL
      && !url.pathname.startsWith('/redirects/traces/'), { timeout: 30000 });
    assertResolvedPhoenixTraceURL(popup.url(), {
      baseURL: phoenix.baseURL,
      projectGlobalID: afterRestart.projectGlobalID,
      traceGlobalID: afterRestart.traceGlobalID,
      traceID,
    });

    await assertInvariantsUntouched(app, instance, executionId, invariants);

    await deletePhoenixProject(phoenix);
    const afterDeletion = await eventually(async () => {
      const state = await appFetch(app, `/api/executions/${executionId}/phoenix`);
      return state.body.query === 'trace-not-verified' ? state : undefined;
    }, 'the trace stayed accredited after the synthetic project was deleted', 60000);
    assert.equal(afterDeletion.body.trace, null);
  });
