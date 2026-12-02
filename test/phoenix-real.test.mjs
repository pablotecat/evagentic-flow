import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { eventually, fixture } from './support/instance.mjs';
import { PHOENIX_ALLOWED_ATTRIBUTES, PHOENIX_SPAN_NAMES } from './support/phoenix-receiver.mjs';
import { appFetch, createExecution, executionDetail, launchWebapp } from './support/webapp.mjs';

const RAW_PHOENIX_URL = process.env.EVAGENTIC_PHOENIX_REAL_URL?.trim() ?? '';
const SKIP_REASON = 'set EVAGENTIC_PHOENIX_REAL_URL=http://127.0.0.1:<port> to run against a real local Phoenix instance';
const EXPECTED_PROJECT_NAME = 'Flujo en Proyecto';
const EXPECTED_SPAN_KINDS = { execution: 'chain', session: 'chain', 'model-step': 'llm' };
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
  '          spans(first: 50) {',
  '            edges {',
  '              node {',
  '                spanId',
  '                parentId',
  '                name',
  '                spanKind',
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

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

const hashCapture = async directory => {
  const names = (await readdir(directory)).filter(name => name.endsWith('.jsonl')).sort();
  const parts = [];
  for (const name of names) {
    parts.push(name, createHash('sha256').update(await readFile(join(directory, name))).digest('hex'));
  }
  return parts.join('\n');
};

const inspectMetrics = (instance, sessionID) => execFileSync(process.execPath,
  [join(instance.packageDirectory, 'scripts/inspect.mjs'), instance.captureDirectory, sessionID, '--metrics'],
  { encoding: 'utf8', stdio: 'pipe', maxBuffer: 16 * 1024 * 1024 })
  .trim().split('\n').filter(Boolean).map(JSON.parse);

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

const postLoopbackJson = (phoenix, path, payload) => new Promise((resolve, reject) => {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const request = http.request({
    host: '127.0.0.1',
    port: phoenix.port,
    path,
    method: 'POST',
    headers: {
      host: `127.0.0.1:${phoenix.port}`,
      'content-type': 'application/json',
      'content-length': String(body.byteLength),
    },
    signal: AbortSignal.timeout(15000),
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
  request.end(body);
});

const queryPhoenixTrace = async (phoenix, traceID) => {
  const response = await postLoopbackJson(phoenix, '/graphql', {
    query: INSPECT_TRACE_QUERY,
    variables: { projectName: EXPECTED_PROJECT_NAME, traceId: traceID },
  });
  assert.equal(response.status, 200, `Phoenix GraphQL returned HTTP ${response.status}`);
  const parsed = JSON.parse(response.text);
  assert.ok(!Array.isArray(parsed.errors) || parsed.errors.length === 0,
    'Phoenix GraphQL returned errors while inspecting the exported trace');
  const edges = parsed?.data?.projects?.edges;
  assert.ok(Array.isArray(edges), 'Phoenix GraphQL response did not include projects.edges');
  const projectEdge = edges.find(edge => edge?.node?.name === EXPECTED_PROJECT_NAME);
  assert.ok(projectEdge, 'Phoenix project node was not found');
  assert.ok(typeof projectEdge.node.id === 'string' && projectEdge.node.id.length > 0,
    'Phoenix project node did not include a GlobalID');
  const trace = projectEdge.node.trace;
  assert.ok(trace && typeof trace.traceId === 'string', 'Phoenix trace was not found in the expected project');
  assert.ok(typeof trace.id === 'string' && trace.id.length > 0,
    'Phoenix trace node did not include a GlobalID');
  assert.equal(trace.traceId.toLowerCase(), traceID.toLowerCase());
  const spanEdges = trace?.spans?.edges;
  assert.ok(Array.isArray(spanEdges), 'Phoenix trace did not return spans.edges');
  return {
    projectGlobalID: projectEdge.node.id,
    traceGlobalID: trace.id,
    traceID: trace.traceId,
    spans: spanEdges.map(edge => ({
      spanId: edge.node.spanId,
      parentId: edge.node.parentId ?? null,
      name: edge.node.name,
      spanKind: edge.node.spanKind,
      attributes: flattenAttributes(edge.node.attributes),
    })),
  };
};

const assertNoForbiddenValues = (serialized, forbidden, scope) => {
  for (const [label, value] of forbidden) {
    if (typeof value !== 'string' || value.length === 0) continue;
    assert.ok(!serialized.includes(value), `unexpected ${label} exposed in ${scope}`);
  }
};

const awaitTerminalStatus = async (page, expectedStatus, expectedLabel, timeout = 180000) => {
  const handle = await page.waitForFunction(() => {
    const badge = document.querySelector('main [data-execution-status]');
    const status = badge?.getAttribute('data-execution-status') ?? '';
    if (status === 'succeeded' || status === 'failed' || status === 'interrupted') {
      return { status, label: badge.textContent?.trim() ?? '' };
    }
    return null;
  }, null, { timeout });
  const observed = await handle.jsonValue();
  assert.equal(observed.status, expectedStatus);
  assert.equal(observed.label, expectedLabel);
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

const isValidInterval = row => typeof row.startedAt === 'number' && Number.isFinite(row.startedAt)
  && row.startedAt > 0 && typeof row.endedAt === 'number' && Number.isFinite(row.endedAt)
  && row.endedAt >= row.startedAt;

const matchesReaderStep = (span, readerStep) => {
  const attrs = span.attributes;
  if (attrs['evagentic.action'] !== 'model-step') return false;
  if (attrs['evagentic.outcome'] !== (readerStep.outcome ?? 'not-observed')) return false;
  const model = readerStep.model?.status !== 'unknown' ? readerStep.model?.value : null;
  if (model) {
    if (attrs['llm.model_name'] !== `${model.providerID}/${model.id}`) return false;
    if (attrs['evagentic.provider'] !== model.providerID) return false;
  }
  if (readerStep.tokens?.status !== 'unknown' && readerStep.tokens?.value) {
    if (attrs['llm.token_count.prompt'] !== Math.trunc(readerStep.tokens.value.input)) return false;
    if (attrs['llm.token_count.completion'] !== Math.trunc(readerStep.tokens.value.output)) return false;
    if (attrs['evagentic.tokens_basis'] !== 'runtime-normalized-unverified') return false;
    if (attrs['evagentic.tokens_source'] !== readerStep.tokens.source) return false;
  }
  if (readerStep.costUSD?.status !== 'unknown' && typeof readerStep.costUSD?.value === 'number') {
    const exportedCost = attrs['evagentic.opencode_cost_estimate_usd'];
    if (typeof exportedCost !== 'number' || Math.abs(exportedCost - readerStep.costUSD.value) >= 1e-9) {
      return false;
    }
    if (attrs['evagentic.cost_basis'] !== 'runtime-estimate-not-invoice') return false;
    if (attrs['evagentic.cost_source'] !== readerStep.costUSD.source) return false;
  }
  if (typeof readerStep.firstFragmentMs === 'number' && Number.isFinite(readerStep.firstFragmentMs)
    && readerStep.firstFragmentMs >= 0) {
    if (attrs['evagentic.time_to_first_fragment_ms'] !== Math.trunc(readerStep.firstFragmentMs)) return false;
  } else if (Object.hasOwn(attrs, 'evagentic.time_to_first_fragment_ms')) {
    return false;
  }
  return true;
};

test('Phoenix real: envío manual acreditado, traza exacta en otra pestaña, modelo/consumo y diario intacto',
  { skip: !RAW_PHOENIX_URL ? SKIP_REASON : false, timeout: 420000 }, async t => {
    const phoenixOptions = SYNTHETIC_PHOENIX_OPTIONS(RAW_PHOENIX_URL);
    const phoenix = parseLoopbackPhoenix(RAW_PHOENIX_URL);
    const instance = await fixture(t, { simulation: true, modelCost: { input: 1, output: 2 },
      config: { secrets: ['synthetic-secret-42'] } });
    const { app } = await launchWebapp(t, instance, { phoenix: phoenixOptions });

    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    t.after(() => context.close());
    const page = await context.newPage();

    await page.goto(`${app.url}/`);
    await page.getByLabel('Encargo', { exact: true }).fill(
      'Encargo sintético de Phoenix real. SYNTHETIC_USAGE_A clave synthetic-secret-42.');
    await page.getByRole('button', { name: 'Enviar' }).click();
    await awaitTerminalStatus(page, 'succeeded', 'Finalizada');

    const executionMatch = page.url().match(/#\/executions\/([^/]+)/);
    assert.ok(executionMatch, 'webapp did not navigate to the execution detail route');
    const executionId = decodeURIComponent(executionMatch[1]);
    const detail = await executionDetail(app, executionId);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.execution.status, 'succeeded');
    const rootSessionID = detail.body.execution.sessionID;
    const promptMessageID = detail.body.execution.promptMessageID;
    assert.ok(rootSessionID, 'missing root session identifier');

    const sendButton = page.getByRole('button', { name: 'Enviar a Phoenix' });
    await sendButton.waitFor({ timeout: 30000 });
    assert.equal(await page.locator('[data-phoenix-panel]').count(), 1);
    assert.equal(await page.getByRole('link', { name: 'Ver en Phoenix' }).count(), 0);
    const beforeState = await appFetch(app, `/api/executions/${executionId}/phoenix`);
    assert.equal(beforeState.status, 200);
    assert.equal(beforeState.body.closed, true);
    assert.equal(beforeState.body.trace, null);

    const captureHashBefore = await hashCapture(instance.captureDirectory);
    const trafficBefore = instance.simulationLog().split('\n').filter(Boolean).length;

    await sendButton.click();
    const link = page.getByRole('link', { name: 'Ver en Phoenix' });
    await link.waitFor({ timeout: 30000 });
    const afterState = await appFetch(app, `/api/executions/${executionId}/phoenix`);
    assert.equal(afterState.status, 200);
    assert.equal(afterState.body.query, 'verified');
    const expectedTraceID = afterState.body.trace?.traceID;
    assert.match(expectedTraceID ?? '', /^[0-9a-f]{32}$/);
    const expectedViewerURL = `${phoenix.baseURL}/redirects/traces/${expectedTraceID}`;
    assert.equal(afterState.body.trace.viewerURL, expectedViewerURL);
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(await link.getAttribute('data-phoenix-trace'), expectedTraceID);
    assert.equal(await link.getAttribute('href'), expectedViewerURL);

    const readerMetrics = inspectMetrics(instance, rootSessionID);
    const emittedReaderSteps = readerMetrics.filter(row => row.type === 'diagnostic.model-step' && isValidInterval(row));
    assert.ok(emittedReaderSteps.length >= 1, 'independent reader did not observe any emitted model-step');
    assert.ok(emittedReaderSteps.some(row => row.tokens?.status !== 'unknown' && row.costUSD?.status !== 'unknown'),
      'independent reader did not observe model-step consumption metrics');
    assert.ok(emittedReaderSteps.some(row => typeof row.firstFragmentMs === 'number'),
      'independent reader did not accredit any first-fragment interval');

    const inspected = await queryPhoenixTrace(phoenix, expectedTraceID);
    for (const span of inspected.spans) {
      assert.ok(PHOENIX_SPAN_NAMES.has(span.name), `unexpected Phoenix span name ${span.name}`);
      assert.equal(span.spanKind, EXPECTED_SPAN_KINDS[span.name], `unexpected Phoenix spanKind for ${span.name}`);
      for (const key of Object.keys(span.attributes)) {
        assert.notEqual(key, 'llm.token_count.total',
          'Phoenix span attributes unexpectedly included llm.token_count.total');
        assert.ok(!key.startsWith('llm.cost.'),
          `Phoenix span attributes unexpectedly included provider cost attribute ${key}`);
        assert.ok(PHOENIX_ALLOWED_ATTRIBUTES.has(key), `unexpected Phoenix span attribute ${key}`);
      }
    }
    assert.equal(inspected.spans.filter(span => span.name === 'execution').length, 1);
    assert.ok(inspected.spans.some(span => span.name === 'session'));
    const modelSpans = inspected.spans.filter(span => span.name === 'model-step');
    assert.equal(modelSpans.length, emittedReaderSteps.length,
      'Phoenix model-step count did not match emitted reader steps');
    const remainingModelSpans = [...modelSpans];
    for (const readerStep of emittedReaderSteps) {
      const matchIndex = remainingModelSpans.findIndex(span => matchesReaderStep(span, readerStep));
      assert.ok(matchIndex !== -1, 'Phoenix model-step spans did not match an emitted reader step');
      remainingModelSpans.splice(matchIndex, 1);
    }
    assert.equal(remainingModelSpans.length, 0);

    const forbidden = [
      ['synthetic secret', 'synthetic-secret-42'],
      ['prompt text', 'Encargo sintético de Phoenix real'],
      ['assistant fragment text', 'Respuesta autorizada'],
      ['scenario marker', 'SYNTHETIC_USAGE_A'],
      ['root session id', rootSessionID],
      ['prompt message id', promptMessageID],
      ['provider header secret', 'synthetic-header-secret'],
      ['isolated root path', instance.root],
    ];
    assertNoForbiddenValues(JSON.stringify(inspected.spans), forbidden, 'Phoenix GraphQL spans');

    const [popup] = await Promise.all([context.waitForEvent('page'), link.click()]);
    t.after(() => popup.close().catch(() => {}));
    await popup.waitForLoadState('domcontentloaded');
    await popup.waitForURL(url => url.origin === phoenix.baseURL
      && !url.pathname.startsWith('/redirects/traces/'), { timeout: 30000 });
    assertResolvedPhoenixTraceURL(popup.url(), {
      baseURL: phoenix.baseURL,
      projectGlobalID: inspected.projectGlobalID,
      traceGlobalID: inspected.traceGlobalID,
      traceID: expectedTraceID,
    });

    await popup.waitForFunction(() => {
      const text = document.body?.innerText ?? '';
      return text.includes('model-step') || text.includes('execution') || text.includes('synthetic/synthetic');
    }, null, { timeout: 30000 });
    const viewerText = await popup.evaluate(() => document.body?.innerText ?? '');
    assertNoForbiddenValues(viewerText, forbidden, 'Phoenix viewer tab');

    assert.equal(await hashCapture(instance.captureDirectory), captureHashBefore,
      'manual export to real Phoenix altered the capture journal');
    assert.equal(instance.simulationLog().split('\n').filter(Boolean).length, trafficBefore,
      'manual export to real Phoenix dispatched synthetic model traffic');
    const afterDetail = await executionDetail(app, executionId);
    assert.equal(afterDetail.status, 200);
    assert.equal(afterDetail.body.conversation.entries[0].text,
      'Encargo sintético de Phoenix real. SYNTHETIC_USAGE_A clave [REDACTED].');
  });

test('Phoenix real: fallo visible con destino loopback apagado sin alterar evidencia ni relanzar',
  { skip: !RAW_PHOENIX_URL ? SKIP_REASON : false, timeout: 420000 }, async t => {
    const closedPort = await freePort();
    const unreachableOptions = SYNTHETIC_PHOENIX_OPTIONS(`http://127.0.0.1:${closedPort}`);
    const instance = await fixture(t, { simulation: true, modelCost: { input: 1, output: 2 },
      config: { secrets: ['synthetic-secret-42'] } });
    const { app } = await launchWebapp(t, instance, { phoenix: unreachableOptions });

    const created = await createExecution(app, 'phoenix-54-real-down',
      'Encargo sintético sin Phoenix. SYNTHETIC_USAGE_A clave synthetic-secret-42.');
    assert.equal(created.status, 201);
    const executionId = created.body.execution.id;
    await eventually(async () => {
      const detail = await executionDetail(app, executionId);
      return detail.body.execution.status === 'succeeded' && detail.body.execution.promptMessageID !== null;
    }, 'synthetic execution did not complete', 240000);

    const captureHashBefore = await hashCapture(instance.captureDirectory);
    const trafficBefore = instance.simulationLog().split('\n').filter(Boolean).length;

    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(`${app.url}/#/executions/${encodeURIComponent(executionId)}/conversation`);
    await awaitTerminalStatus(page, 'succeeded', 'Finalizada', 30000);
    const sendButton = page.getByRole('button', { name: 'Enviar a Phoenix' });
    await sendButton.waitFor({ timeout: 30000 });
    assert.equal(await page.getByRole('link', { name: 'Ver en Phoenix' }).count(), 0);

    await sendButton.click();
    const errorNotice = page.locator('[data-phoenix-error="phoenix-unreachable"]');
    await errorNotice.waitFor({ timeout: 30000 });
    assert.ok((await errorNotice.innerText()).includes('Phoenix local no está accesible'));
    await awaitTerminalStatus(page, 'succeeded', 'Finalizada', 30000);
    assert.equal(await page.getByRole('link', { name: 'Ver en Phoenix' }).count(), 0);
    await page.getByRole('tabpanel').waitFor();
    assert.ok((await page.getByRole('tabpanel').innerText())
      .includes('Encargo sintético sin Phoenix. SYNTHETIC_USAGE_A clave [REDACTED].'));

    assert.equal(await hashCapture(instance.captureDirectory), captureHashBefore,
      'failed Phoenix export altered the capture journal');
    assert.equal(instance.simulationLog().split('\n').filter(Boolean).length, trafficBefore,
      'failed Phoenix export dispatched synthetic model traffic');
  });
