import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { eventually, fixture } from './support/instance.mjs';
import { startPhoenixForwardProxy } from './support/phoenix-proxy.mjs';
import { decodeOtlpTraceRequest } from './support/phoenix-receiver.mjs';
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

const PROJECT_TRACE_COUNT_QUERY = [
  'query ProjectTraceCount($projectName: String!) {',
  '  projects(first: 50, filter: { col: name, value: $projectName }) {',
  '    edges {',
  '      node {',
  '        name',
  '        traceCount',
  '      }',
  '    }',
  '  }',
  '}',
].join('\n');

const INSPECT_TRACE_QUERY = [
  'query InspectPhoenixTrace($projectName: String!, $traceId: ID!) {',
  '  projects(first: 50, filter: { col: name, value: $projectName }) {',
  '    edges {',
  '      node {',
  '        id',
  '        name',
  '        traceCount',
  '        trace(traceId: $traceId) {',
  '          id',
  '          traceId',
  '          numSpans',
  '          spans(first: 100) {',
  '            pageInfo {',
  '              hasNextPage',
  '            }',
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

const hashCapture = async directory => {
  const names = (await readdir(directory)).filter(name => name.endsWith('.jsonl')).sort();
  assert.ok(names.length >= 1, 'capture directory has no JSONL files to protect');
  const parts = [];
  for (const name of names) {
    parts.push(name, createHash('sha256').update(await readFile(join(directory, name))).digest('hex'));
  }
  return parts.join('\n');
};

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

const loopbackRequest = (port, method, path, contentType, body, timeoutMs = 30000) => new Promise((resolve, reject) => {
  const request = http.request({
    host: '127.0.0.1',
    port,
    path,
    method,
    headers: contentType === null ? {} : {
      'content-type': contentType,
      'content-length': String(body.byteLength),
    },
    signal: AbortSignal.timeout(timeoutMs),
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

const postLoopbackJson = (phoenix, path, payload, timeoutMs = 30000) => loopbackRequest(
  phoenix.port, 'POST', path, 'application/json', Buffer.from(JSON.stringify(payload), 'utf8'), timeoutMs);

const queryProjectTraceCount = async phoenix => {
  const response = await postLoopbackJson(phoenix, '/graphql', {
    query: PROJECT_TRACE_COUNT_QUERY,
    variables: { projectName: EXPECTED_PROJECT_NAME },
  });
  assert.equal(response.status, 200, `Phoenix GraphQL returned HTTP ${response.status}`);
  const parsed = JSON.parse(response.text);
  assert.ok(!Array.isArray(parsed.errors) || parsed.errors.length === 0,
    'Phoenix GraphQL returned errors while reading project traceCount');
  const projectEdge = (parsed?.data?.projects?.edges ?? [])
    .find(edge => edge?.node?.name === EXPECTED_PROJECT_NAME);
  if (!projectEdge) return 0;
  assert.equal(typeof projectEdge.node.traceCount, 'number',
    'Phoenix GraphQL did not return a numeric traceCount');
  return projectEdge.node.traceCount;
};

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
  assert.equal(projectEdge.node.traceCount, 1,
    `expected exactly 1 trace in project "${EXPECTED_PROJECT_NAME}", found ${projectEdge.node.traceCount}`);
  const trace = projectEdge.node.trace;
  assert.ok(trace && typeof trace.traceId === 'string', 'the exported trace was not found in Phoenix');
  assert.equal(trace.traceId.toLowerCase(), traceID.toLowerCase());
  assert.equal(typeof trace.numSpans, 'number', 'Phoenix trace did not return numeric numSpans');
  assert.equal(trace.spans?.pageInfo?.hasNextPage, false,
    'Phoenix trace spans were truncated by pagination');
  const spanEdges = trace?.spans?.edges;
  assert.ok(Array.isArray(spanEdges), 'Phoenix trace did not return spans.edges');
  assert.equal(spanEdges.length, trace.numSpans,
    `Phoenix returned ${spanEdges.length} spans but numSpans is ${trace.numSpans}`);
  return {
    projectGlobalID: projectEdge.node.id,
    traceCount: projectEdge.node.traceCount,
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

const deletePhoenixTrace = async (phoenix, traceID) => {
  const response = await loopbackRequest(phoenix.port, 'DELETE',
    `/v1/traces/${encodeURIComponent(traceID)}`, null, undefined);
  assert.ok(response.status === 204 || response.status === 404,
    `deleting the synthetic trace failed with HTTP ${response.status}: ${response.text}`);
  return response.status;
};

const runRestartObservingDowntime = async (phoenix, command, timeoutMs = 240000) => {
  let sawDowntime = false;
  let running = true;
  const stdout = [];
  const stderr = [];
  const child = spawn(command, { shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', chunk => stdout.push(chunk));
  child.stderr.on('data', chunk => stderr.push(chunk));

  const exitPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`the Phoenix restart command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      running = false;
      resolve({ code, signal });
    });
  });

  const probeLoop = (async () => {
    while (running) {
      try {
        const probe = await postLoopbackJson(phoenix, '/graphql',
          { query: '{ projects(first: 1) { edges { node { id } } } }' }, 500);
        if (probe.status !== 200) sawDowntime = true;
      } catch {
        sawDowntime = true;
      }
      if (running) await delay(50);
    }
  })();

  const [result] = await Promise.all([exitPromise, probeLoop]);
  assert.equal(result.code, 0,
    `the Phoenix restart command failed (code=${result.code}, signal=${result.signal})\nstdout: ${Buffer.concat(stdout).toString('utf8')}\nstderr: ${Buffer.concat(stderr).toString('utf8')}`);
  assert.equal(sawDowntime, true,
    'Phoenix was never observed down during EVAGENTIC_PHOENIX_RESTART_CMD; a no-op command does not prove a restart');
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

const assertInvariantsUntouched = async (app, instance, executionId, { captureHashBefore, trafficBefore, executionsBefore }) => {
  const detail = await executionDetail(app, executionId);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.execution.status, 'succeeded');
  assert.ok(detail.body.capture.readable);
  assert.equal(await executionCount(app), executionsBefore,
    'failing or retrying the export created another execution');
  assert.equal(await hashCapture(instance.captureDirectory), captureHashBefore,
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
    assert.equal(await queryProjectTraceCount(phoenix), 0,
      'the synthetic project already has traces before the test started; refusing to proceed');

    let createdTraceID = null;
    t.after(async () => {
      if (createdTraceID) await deletePhoenixTrace(phoenix, createdTraceID);
    });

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
      captureHashBefore: await hashCapture(instance.captureDirectory),
      trafficBefore: instance.simulationLog().split('\n').filter(Boolean).length,
      executionsBefore: await executionCount(unreachable.app),
    };
    const fresh = await appFetch(unreachable.app, `/api/executions/${executionId}/phoenix`);
    assert.equal(fresh.body.closed, true);
    assert.equal(fresh.body.query, 'phoenix-unreachable');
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
    createdTraceID = decodeOtlpTraceRequest(deliveredRaw).resourceSpans[0].scopeSpans[0].spans[0].traceId;
    await assertInvariantsUntouched(app, instance, executionId, invariants);

    const visible = await eventually(async () => {
      const state = await appFetch(app, `/api/executions/${executionId}/phoenix`);
      return state.body.query === 'verified' ? state : undefined;
    }, 'the delivered trace never became accredited in Phoenix', 60000);
    const traceID = visible.body.trace.traceID;
    assert.equal(traceID, createdTraceID);
    const viewerURL = visible.body.trace.viewerURL;
    assert.equal(viewerURL, `${proxy.baseURL}/redirects/traces/${traceID}`);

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
    assert.equal(retriedAgain.body.phoenix.viewerURL, viewerURL);
    assert.equal(proxy.deliveries().length, 1);
    const finalDetail = await assertInvariantsUntouched(app, instance, executionId, invariants);
    assert.equal(finalDetail.body.conversation.entries[0].text,
      'Encargo sintético de reenvío. SYNTHETIC_USAGE_A clave [REDACTED].');
    assert.ok(!JSON.stringify(beforeReplay).includes(rootSessionID),
      'the inspected trace leaked the raw session identifier');

    await deletePhoenixTrace(phoenix, traceID);
    const afterDeletion = await eventually(async () => {
      const state = await appFetch(app, `/api/executions/${executionId}/phoenix`);
      return state.body.query === 'trace-not-verified' ? state : undefined;
    }, 'the trace stayed accredited after it was deleted', 60000);
    assert.equal(afterDeletion.body.trace, null);
    assert.equal(await queryProjectTraceCount(phoenix), 0);
  });

test('Phoenix real: reiniciar con almacenamiento persistente conserva la traza y el enlace exacto',
  { skip: !RAW_PHOENIX_URL ? RESTART_SKIP_REASON : !RESTART_COMMAND ? RESTART_SKIP_REASON : false,
    timeout: 420000 }, async t => {
    const phoenix = parseLoopbackPhoenix(RAW_PHOENIX_URL);
    assert.equal(await queryProjectTraceCount(phoenix), 0,
      'the synthetic project already has traces before the restart test started; refusing to proceed');

    let createdTraceID = null;
    t.after(async () => {
      if (createdTraceID) await deletePhoenixTrace(phoenix, createdTraceID);
    });

    const instance = await fixture(t, { simulation: true, modelCost: { input: 1, output: 2 },
      config: { secrets: ['synthetic-secret-42'] } });
    const { app } = await launchWebapp(t, instance, { phoenix: SYNTHETIC_PHOENIX_OPTIONS(RAW_PHOENIX_URL) });

    const created = await createExecution(app, 'phoenix-57-reinicio',
      'Encargo sintético de reinicio. SYNTHETIC_USAGE_A clave synthetic-secret-42.');
    assert.equal(created.status, 201);
    const executionId = created.body.execution.id;
    await awaitSucceededExecution(app, executionId);

    const invariants = {
      captureHashBefore: await hashCapture(instance.captureDirectory),
      trafficBefore: instance.simulationLog().split('\n').filter(Boolean).length,
      executionsBefore: await executionCount(app),
    };

    const sent = await appFetch(app, `/api/executions/${executionId}/phoenix/export`, { method: 'POST' });
    assert.equal(sent.status, 200);
    assert.equal(sent.body.phoenix.delivery, 'otlp');
    const traceID = sent.body.phoenix.traceID;
    createdTraceID = traceID;
    const expectedUpstreamViewerURL = `${phoenix.baseURL}/redirects/traces/${traceID}`;
    assert.equal(sent.body.phoenix.viewerURL, expectedUpstreamViewerURL);
    const beforeRestart = await queryPhoenixTrace(phoenix, traceID);
    assertTraceCarriesConsumption(beforeRestart);

    await runRestartObservingDowntime(phoenix, RESTART_COMMAND);
    await eventually(async () => {
      const probe = await postLoopbackJson(phoenix, '/graphql',
        { query: '{ projects(first: 1) { edges { node { id } } } }' });
      return probe.status === 200;
    }, 'Phoenix did not serve GraphQL again after the restart', 240000);

    const stateAfter = await appFetch(app, `/api/executions/${executionId}/phoenix`);
    assert.equal(stateAfter.body.query, 'verified');
    assert.equal(stateAfter.body.trace.traceID, traceID);
    assert.equal(stateAfter.body.trace.viewerURL, expectedUpstreamViewerURL);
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
    assert.equal(await link.getAttribute('href'), expectedUpstreamViewerURL);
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

    await deletePhoenixTrace(phoenix, traceID);
    const afterDeletion = await eventually(async () => {
      const state = await appFetch(app, `/api/executions/${executionId}/phoenix`);
      return state.body.query === 'trace-not-verified' ? state : undefined;
    }, 'the trace stayed accredited after it was deleted', 60000);
    assert.equal(afterDeletion.body.trace, null);
    assert.equal(await queryProjectTraceCount(phoenix), 0);
  });
