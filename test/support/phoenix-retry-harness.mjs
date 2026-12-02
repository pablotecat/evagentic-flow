import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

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

export const expectedPhoenixTraceID = executionID => createHash('sha256')
  .update(`evagentic-phoenix-trace\u0000${executionID}`, 'utf8')
  .digest('hex')
  .slice(0, 32);

export const loopbackRequest = (port, method, path, contentType, body, timeoutMs = 30000, signal = null) =>
  new Promise((resolve, reject) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
    const request = http.request({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers: contentType === null ? {} : {
        'content-type': contentType,
        'content-length': String(body.byteLength),
      },
      signal: requestSignal,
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

export const postLoopbackJson = (phoenix, path, payload, timeoutMs = 30000, signal = null) => loopbackRequest(
  phoenix.port, 'POST', path, 'application/json', Buffer.from(JSON.stringify(payload), 'utf8'), timeoutMs, signal);

export const listProjectTraces = async (phoenix, projectName, limit = 2, timeoutMs = 30000) => {
  const response = await loopbackRequest(
    phoenix.port,
    'GET',
    `/v1/projects/${encodeURIComponent(projectName)}/traces?limit=${limit}`,
    null,
    undefined,
    timeoutMs,
  );
  if (response.status === 404) return { exists: false, traces: [], nextCursor: null };
  assert.equal(response.status, 200,
    `Phoenix REST project traces returned HTTP ${response.status}: ${response.text}`);
  const parsed = JSON.parse(response.text);
  assert.ok(Array.isArray(parsed?.data), 'Phoenix REST project traces did not return a data array');
  assert.ok(parsed.next_cursor === null || parsed.next_cursor === undefined || typeof parsed.next_cursor === 'string',
    'Phoenix REST project traces returned an invalid next_cursor');
  return {
    exists: true,
    traces: parsed.data,
    nextCursor: parsed.next_cursor ?? null,
  };
};

export const assertProjectHasZeroTraces = async (phoenix, projectName, message) => {
  const listed = await listProjectTraces(phoenix, projectName, 2);
  assert.equal(listed.traces.length, 0,
    `${message} (found ${listed.traces.length} trace(s) via REST list)`);
  assert.equal(listed.nextCursor, null,
    `${message} (REST list returned a pagination cursor)`);
};

export const queryPhoenixTrace = async (phoenix, projectName, traceID) => {
  const response = await postLoopbackJson(phoenix, '/graphql', {
    query: INSPECT_TRACE_QUERY,
    variables: { projectName, traceId: traceID },
  });
  assert.equal(response.status, 200, `Phoenix GraphQL returned HTTP ${response.status}`);
  const parsed = JSON.parse(response.text);
  assert.ok(!Array.isArray(parsed.errors) || parsed.errors.length === 0,
    'Phoenix GraphQL returned errors while inspecting the trace');
  const projectEdge = (parsed?.data?.projects?.edges ?? [])
    .find(edge => edge?.node?.name === projectName);
  assert.ok(projectEdge, 'the synthetic project was not found in Phoenix');
  assert.equal(projectEdge.node.traceCount, 1,
    `expected exactly 1 trace in project "${projectName}", found ${projectEdge.node.traceCount}`);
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
  const listed = await listProjectTraces(phoenix, projectName, 2);
  assert.equal(listed.exists, true, 'the synthetic project was not found in Phoenix REST traces');
  assert.equal(listed.nextCursor, null,
    `expected exactly 1 trace in project "${projectName}", REST list returned extra pages`);
  assert.equal(listed.traces.length, 1,
    `expected exactly 1 trace in project "${projectName}", REST list returned ${listed.traces.length}`);
  assert.equal(listed.traces[0]?.trace_id?.toLowerCase(), traceID.toLowerCase(),
    'Phoenix REST list returned a different trace identifier');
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

export const deletePhoenixTrace = async (phoenix, traceID, timeoutMs = 30000) => {
  const response = await loopbackRequest(
    phoenix.port,
    'DELETE',
    `/v1/traces/${encodeURIComponent(traceID)}`,
    null,
    undefined,
    timeoutMs,
  );
  assert.ok(response.status === 204 || response.status === 404,
    `deleting the synthetic trace failed with HTTP ${response.status}: ${response.text}`);
  return response.status;
};

export const runRestartObservingDowntime = async (phoenix, command, options = {}) => {
  const timeoutMs = options.timeoutMs ?? 240000;
  const drainMs = options.drainMs ?? 1000;
  const probeIntervalMs = options.probeIntervalMs ?? 50;
  const probeTimeoutMs = options.probeTimeoutMs ?? 500;

  let sawDowntime = false;
  let running = true;
  let exited = false;
  let closed = false;
  const stdout = [];
  const stderr = [];
  const probeAbort = new AbortController();
  const child = spawn(command, { shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', chunk => stdout.push(chunk));
  child.stderr.on('data', chunk => stderr.push(chunk));
  child.stdout.on('error', () => {});
  child.stderr.on('error', () => {});

  const closedPromise = new Promise(resolve => {
    child.once('close', () => {
      closed = true;
      resolve();
    });
  });

  const exitPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!exited) child.kill();
      reject(new Error(`the Phoenix restart command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      exited = true;
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });

  const probeLoop = (async () => {
    while (running) {
      try {
        const probe = await postLoopbackJson(
          phoenix,
          '/graphql',
          { query: '{ projects(first: 1) { edges { node { id } } } }' },
          probeTimeoutMs,
          probeAbort.signal,
        );
        if (probe.status !== 200) sawDowntime = true;
      } catch {
        if (!probeAbort.signal.aborted) sawDowntime = true;
      }
      if (!running) break;
      try {
        await delay(probeIntervalMs, undefined, { signal: probeAbort.signal });
      } catch {
        break;
      }
    }
  })();

  let result;
  try {
    result = await exitPromise;
    if (!closed) {
      let drainTimer;
      await Promise.race([
        closedPromise,
        new Promise(resolve => { drainTimer = setTimeout(resolve, drainMs); }),
      ]);
      clearTimeout(drainTimer);
    }
  } finally {
    running = false;
    probeAbort.abort();
    await probeLoop;
    child.on('error', () => {});
    if (!closed) {
      for (const pipe of child.stdio) pipe?.destroy();
      child.unref();
    }
  }

  assert.equal(result.code, 0,
    `the Phoenix restart command failed (code=${result.code}, signal=${result.signal})\nstdout: ${Buffer.concat(stdout).toString('utf8')}\nstderr: ${Buffer.concat(stderr).toString('utf8')}`);
  assert.equal(sawDowntime, true,
    'Phoenix was never observed down during EVAGENTIC_PHOENIX_RESTART_CMD; a no-op command does not prove a restart');
};
