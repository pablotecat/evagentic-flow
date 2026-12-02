import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PHOENIX_PROJECT_NAME, createPhoenix, phoenixTraceID } from '../webapp/phoenix.mjs';
import { eventually, fixture } from './support/instance.mjs';
import { appFetch, createExecution, executionDetail, launchWebapp } from './support/webapp.mjs';

const RAW_PHOENIX_URL = process.env.EVAGENTIC_PHOENIX_REAL_URL?.trim() ?? '';
const SKIP_REASON = 'set EVAGENTIC_PHOENIX_REAL_URL=http://127.0.0.1:<port> to run against a real local Phoenix instance';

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
    variables: { projectName: PHOENIX_PROJECT_NAME, traceId: traceID },
  });
  assert.equal(response.status, 200, `Phoenix GraphQL returned HTTP ${response.status}`);
  const parsed = JSON.parse(response.text);
  assert.ok(!Array.isArray(parsed.errors) || parsed.errors.length === 0,
    'Phoenix GraphQL returned errors while inspecting the exported trace');
  const edges = parsed?.data?.projects?.edges;
  assert.ok(Array.isArray(edges), 'Phoenix GraphQL response did not include projects.edges');
  const projectEdge = edges.find(edge => edge?.node?.name === PHOENIX_PROJECT_NAME);
  assert.ok(projectEdge, 'Phoenix project node was not found');
  const trace = projectEdge.node.trace;
  assert.ok(trace && typeof trace.traceId === 'string', 'Phoenix trace was not found in the expected project');
  assert.equal(trace.traceId.toLowerCase(), traceID.toLowerCase());
  const spanEdges = trace?.spans?.edges;
  assert.ok(Array.isArray(spanEdges), 'Phoenix trace did not return spans.edges');
  return {
    projectGlobalID: projectEdge.node.id ?? null,
    traceGlobalID: trace.id ?? null,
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

const awaitStatus = (page, fragment, timeout = 180000) =>
  page.waitForFunction(value =>
    document.querySelector('main [data-execution-status]')?.textContent?.includes(value) ?? false,
  fragment, { timeout });

test('Phoenix real: envío manual acreditado, traza exacta en otra pestaña, modelo/consumo y diario intacto',
  { skip: !RAW_PHOENIX_URL ? SKIP_REASON : false, timeout: 420000 }, async t => {
    const phoenixOptions = SYNTHETIC_PHOENIX_OPTIONS(RAW_PHOENIX_URL);
    const phoenix = createPhoenix(phoenixOptions);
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
    await awaitStatus(page, 'Completada');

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
    const expectedTraceID = phoenixTraceID(executionId);
    const expectedViewerURL = `${phoenix.baseURL}/redirects/traces/${expectedTraceID}`;
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(await link.getAttribute('data-phoenix-trace'), expectedTraceID);
    assert.equal(await link.getAttribute('href'), expectedViewerURL);

    const readerMetrics = inspectMetrics(instance, rootSessionID);
    const readerStep = readerMetrics.find(row => row.type === 'diagnostic.model-step'
      && row.tokens?.status !== 'unknown' && row.costUSD?.status !== 'unknown');
    assert.ok(readerStep, 'independent reader did not observe model-step consumption metrics');

    const inspected = await queryPhoenixTrace(phoenix, expectedTraceID);
    assert.ok(inspected.spans.some(span => span.name === 'execution'));
    assert.ok(inspected.spans.some(span => span.name === 'session'));
    const modelSpans = inspected.spans.filter(span => span.name === 'model-step');
    assert.ok(modelSpans.length >= 1, 'Phoenix trace did not contain any model-step span');
    const matchedStep = modelSpans.find(span => span.attributes['llm.model_name'] === 'synthetic/synthetic');
    assert.ok(matchedStep, 'Phoenix model-step span did not preserve llm.model_name');
    assert.equal(matchedStep.attributes['evagentic.provider'], 'synthetic');
    assert.equal(matchedStep.attributes['llm.token_count.prompt'], readerStep.tokens.value.input);
    assert.equal(matchedStep.attributes['llm.token_count.completion'], readerStep.tokens.value.output);
    assert.equal(matchedStep.attributes['evagentic.tokens_basis'], 'runtime-normalized-unverified');
    assert.ok(['opencode.event.session.step.ended.tokens', 'opencode.event.session.step.failed.tokens']
      .includes(matchedStep.attributes['evagentic.tokens_source']));
    const exportedCost = matchedStep.attributes['evagentic.opencode_cost_estimate_usd'];
    assert.equal(typeof exportedCost, 'number');
    assert.ok(Math.abs(exportedCost - readerStep.costUSD.value) < 1e-9,
      'Phoenix opencode cost estimate did not match the independent reader');
    assert.equal(matchedStep.attributes['evagentic.cost_basis'], 'runtime-estimate-not-invoice');
    assert.ok(['opencode.event.session.step.ended.cost', 'opencode.event.session.step.failed.cost']
      .includes(matchedStep.attributes['evagentic.cost_source']));

    const forbidden = [
      ['synthetic secret', 'synthetic-secret-42'],
      ['prompt text', 'Encargo sintético de Phoenix real'],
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
    await popup.waitForFunction(() => !window.location.pathname.startsWith('/redirects/traces/'), null,
      { timeout: 30000 });
    const finalURL = new URL(popup.url());
    assert.equal(finalURL.origin, phoenix.baseURL);
    assert.ok(finalURL.pathname !== '/' && finalURL.pathname !== '/projects' && finalURL.pathname !== '/projects/',
      'Phoenix link opened a landing page instead of the trace view');
    assert.ok(finalURL.pathname.includes('/projects/'), 'Phoenix trace redirect did not resolve to a project route');
    const targetsExactTrace = finalURL.href.includes(expectedTraceID)
      || (inspected.traceGlobalID !== null && (finalURL.href.includes(inspected.traceGlobalID)
        || finalURL.href.includes(encodeURIComponent(inspected.traceGlobalID))))
      || finalURL.pathname.includes('/traces/');
    assert.ok(targetsExactTrace, 'Phoenix trace redirect did not target the exact trace');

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
    const sendButton = page.getByRole('button', { name: 'Enviar a Phoenix' });
    await sendButton.waitFor({ timeout: 30000 });
    assert.equal(await page.getByRole('link', { name: 'Ver en Phoenix' }).count(), 0);

    await sendButton.click();
    const errorNotice = page.locator('[data-phoenix-error="phoenix-unreachable"]');
    await errorNotice.waitFor({ timeout: 30000 });
    assert.ok((await errorNotice.innerText()).includes('Phoenix local no está accesible'));
    assert.equal(await page.getByRole('link', { name: 'Ver en Phoenix' }).count(), 0);
    await page.getByRole('tabpanel').waitFor();
    assert.ok((await page.getByRole('tabpanel').innerText())
      .includes('Encargo sintético sin Phoenix. SYNTHETIC_USAGE_A clave [REDACTED].'));

    assert.equal(await hashCapture(instance.captureDirectory), captureHashBefore,
      'failed Phoenix export altered the capture journal');
    assert.equal(instance.simulationLog().split('\n').filter(Boolean).length, trafficBefore,
      'failed Phoenix export dispatched synthetic model traffic');
  });
