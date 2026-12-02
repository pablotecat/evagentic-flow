import http from 'node:http';
import { once } from 'node:events';

export const PHOENIX_SPAN_NAMES = new Set(['execution', 'session', 'model-step', 'tool-attempt', 'wait']);

export const PHOENIX_ALLOWED_ATTRIBUTES = new Set([
  'openinference.span.kind',
  'evagentic.action',
  'evagentic.status',
  'evagentic.dispatch',
  'evagentic.capture_gap_rows',
  'evagentic.orphaned_references',
  'evagentic.incomplete_sessions_omitted',
  'evagentic.incomplete_intervals_omitted',
  'evagentic.relation',
  'evagentic.phase',
  'evagentic.tools_observed',
  'evagentic.skills_observed',
  'evagentic.steps_without_valid_interval',
  'evagentic.outcome',
  'evagentic.finish',
  'evagentic.tool_attempts_success',
  'evagentic.tool_attempts_error',
  'evagentic.tool_attempts_not_observed',
  'evagentic.tool_attempts_without_valid_interval',
  'evagentic.wait_kind',
  'evagentic.open_waits',
  'evagentic.waits_without_observed_start',
  'evagentic.waits_without_valid_interval',
  'tool.name',
  'llm.model_name',
  'evagentic.provider',
  'llm.token_count.prompt',
  'llm.token_count.completion',
  'evagentic.tokens_basis',
  'evagentic.tokens_source',
  'evagentic.opencode_cost_estimate_usd',
  'evagentic.cost_basis',
  'evagentic.cost_source',
  'evagentic.time_to_first_fragment_ms',
  'openinference.project.name',
  'service.name',
]);

const readVarint = (buffer, offset) => {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buffer.length) {
    const byte = buffer[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, offset: pos };
    shift += 7n;
    if (shift > 63n) throw new Error('varint overflow');
  }
  throw new Error('truncated varint');
};

const readFields = buffer => {
  const fields = [];
  let offset = 0;
  while (offset < buffer.length) {
    const tag = readVarint(buffer, offset);
    offset = tag.offset;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 0x7n);
    if (fieldNumber <= 0) throw new Error('invalid field number');
    if (wireType === 0) {
      const value = readVarint(buffer, offset);
      offset = value.offset;
      fields.push({ fieldNumber, wireType, value: value.value });
    } else if (wireType === 1) {
      if (offset + 8 > buffer.length) throw new Error('truncated 64-bit field');
      fields.push({ fieldNumber, wireType, value: buffer.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wireType === 2) {
      const len = readVarint(buffer, offset);
      offset = len.offset;
      const length = Number(len.value);
      if (length < 0 || offset + length > buffer.length) throw new Error('truncated length-delimited field');
      fields.push({ fieldNumber, wireType, value: buffer.subarray(offset, offset + length) });
      offset += length;
    } else if (wireType === 5) {
      if (offset + 4 > buffer.length) throw new Error('truncated 32-bit field');
      fields.push({ fieldNumber, wireType, value: buffer.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      throw new Error(`unsupported wire type ${wireType}`);
    }
  }
  return fields;
};

const decodeAnyValue = buffer => {
  const result = {};
  for (const field of readFields(buffer)) {
    if (field.fieldNumber === 1 && field.wireType === 2) result.stringValue = field.value.toString('utf8');
    else if (field.fieldNumber === 2 && field.wireType === 0) result.boolValue = field.value !== 0n;
    else if (field.fieldNumber === 3 && field.wireType === 0) {
      result.intValue = BigInt.asIntN(64, field.value).toString();
    } else if (field.fieldNumber === 4 && field.wireType === 1) {
      result.doubleValue = field.value.readDoubleLE(0);
    } else if (field.fieldNumber === 5 && field.wireType === 2) {
      const values = [];
      for (const item of readFields(field.value)) {
        if (item.fieldNumber === 1 && item.wireType === 2) values.push(decodeAnyValue(item.value));
      }
      result.arrayValue = { values };
    }
  }
  return result;
};

const decodeKeyValue = buffer => {
  let key = '';
  let value = {};
  for (const field of readFields(buffer)) {
    if (field.fieldNumber === 1 && field.wireType === 2) key = field.value.toString('utf8');
    else if (field.fieldNumber === 2 && field.wireType === 2) value = decodeAnyValue(field.value);
  }
  return { key, value };
};

const decodeStatus = buffer => {
  const status = { code: 0 };
  for (const field of readFields(buffer)) {
    if (field.fieldNumber === 2 && field.wireType === 2) status.message = field.value.toString('utf8');
    else if (field.fieldNumber === 3 && field.wireType === 0) status.code = Number(field.value);
  }
  return status;
};

const decodeSpan = buffer => {
  const span = { attributes: [], status: { code: 0 } };
  for (const field of readFields(buffer)) {
    if (field.fieldNumber === 1 && field.wireType === 2) {
      if (field.value.length !== 16) throw new Error('trace_id must be 16 bytes');
      span.traceId = field.value.toString('hex');
    } else if (field.fieldNumber === 2 && field.wireType === 2) {
      if (field.value.length !== 8) throw new Error('span_id must be 8 bytes');
      span.spanId = field.value.toString('hex');
    } else if (field.fieldNumber === 4 && field.wireType === 2) {
      if (field.value.length !== 8) throw new Error('parent_span_id must be 8 bytes');
      span.parentSpanId = field.value.toString('hex');
    } else if (field.fieldNumber === 5 && field.wireType === 2) {
      span.name = field.value.toString('utf8');
    } else if (field.fieldNumber === 6 && field.wireType === 0) {
      span.kind = Number(field.value);
    } else if (field.fieldNumber === 7 && field.wireType === 1) {
      span.startTimeUnixNano = field.value.readBigUInt64LE(0).toString();
    } else if (field.fieldNumber === 8 && field.wireType === 1) {
      span.endTimeUnixNano = field.value.readBigUInt64LE(0).toString();
    } else if (field.fieldNumber === 9 && field.wireType === 2) {
      span.attributes.push(decodeKeyValue(field.value));
    } else if (field.fieldNumber === 15 && field.wireType === 2) {
      span.status = decodeStatus(field.value);
    }
  }
  if (!span.traceId || !span.spanId) throw new Error('missing span identifiers');
  return span;
};

const decodeScopeSpans = buffer => {
  const scope = {};
  const spans = [];
  for (const field of readFields(buffer)) {
    if (field.fieldNumber === 1 && field.wireType === 2) {
      for (const scopeField of readFields(field.value)) {
        if (scopeField.fieldNumber === 1 && scopeField.wireType === 2) scope.name = scopeField.value.toString('utf8');
        else if (scopeField.fieldNumber === 2 && scopeField.wireType === 2) scope.version = scopeField.value.toString('utf8');
      }
    } else if (field.fieldNumber === 2 && field.wireType === 2) {
      spans.push(decodeSpan(field.value));
    }
  }
  return { scope, spans };
};

const decodeResourceSpans = buffer => {
  const attributes = [];
  const scopeSpans = [];
  for (const field of readFields(buffer)) {
    if (field.fieldNumber === 1 && field.wireType === 2) {
      for (const resField of readFields(field.value)) {
        if (resField.fieldNumber === 1 && resField.wireType === 2) attributes.push(decodeKeyValue(resField.value));
      }
    } else if (field.fieldNumber === 2 && field.wireType === 2) {
      scopeSpans.push(decodeScopeSpans(field.value));
    }
  }
  return { resource: { attributes }, scopeSpans };
};

export function decodeOtlpTraceRequest(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('empty protobuf payload');
  const resourceSpans = [];
  for (const field of readFields(buffer)) {
    if (field.fieldNumber === 1 && field.wireType === 2) {
      resourceSpans.push(decodeResourceSpans(field.value));
    }
  }
  if (resourceSpans.length === 0) throw new Error('missing resource_spans');
  return { resourceSpans };
}

export function startPhoenixReceiver(t, options = {}) {
  return new Promise(resolve => {
    const requests = [];
    const byProject = new Map();
    const state = {
      find: options.find ?? true,
      findAfter: options.findAfter ?? 0,
      graphqlQueries: 0,
    };
    let closed = false;
    const server = http.createServer((request, response) => {
      const chunks = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        const raw = Buffer.concat(chunks);
        const contentType = request.headers['content-type'] ?? '';
        if (request.url === '/v1/traces') {
          if (contentType !== 'application/x-protobuf') {
            requests.push({ url: request.url, contentType, raw, decoded: null });
            response.writeHead(415, { 'content-type': 'text/plain' });
            response.end(`Unsupported content type: ${contentType}`);
            return;
          }
          let decoded;
          try {
            decoded = decodeOtlpTraceRequest(raw);
          } catch {
            requests.push({ url: request.url, contentType, raw, decoded: null });
            response.writeHead(422, { 'content-type': 'text/plain' });
            response.end('Request body is invalid ExportTraceServiceRequest');
            return;
          }
          requests.push({ url: request.url, contentType, raw, decoded });
          for (const resourceSpan of decoded.resourceSpans) {
            const projectAttr = resourceSpan.resource.attributes
              .find(attribute => attribute.key === 'openinference.project.name');
            const projectName = projectAttr?.value?.stringValue || 'default';
            if (!byProject.has(projectName)) byProject.set(projectName, new Map());
            const projectTraces = byProject.get(projectName);
            for (const scopeSpan of resourceSpan.scopeSpans) {
              for (const span of scopeSpan.spans) {
                if (!projectTraces.has(span.traceId)) projectTraces.set(span.traceId, new Set());
                projectTraces.get(span.traceId).add(span.spanId);
              }
            }
          }
          response.writeHead(200, { 'content-type': 'application/x-protobuf' });
          response.end(Buffer.alloc(0));
          return;
        }
        if (request.url === '/graphql') {
          state.graphqlQueries++;
          const bodyText = raw.toString('utf8');
          requests.push({ url: request.url, contentType, raw, body: bodyText });
          let parsed;
          try { parsed = JSON.parse(bodyText); }
          catch {
            response.writeHead(400, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ errors: [{ message: 'invalid json' }] }));
            return;
          }
          const query = parsed?.query ?? '';
          if (!query.includes('edges') || !query.includes('node')) {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ errors: [{ message: 'projects must select Relay Connection edges/node' }] }));
            return;
          }
          const projectFilter = parsed?.variables?.projectName ?? null;
          const traceID = parsed?.variables?.traceId ?? null;
          const spanFirst = typeof parsed?.variables?.spanFirst === 'number' && parsed.variables.spanFirst > 0
            ? parsed.variables.spanFirst : 50;
          const visible = state.find && state.graphqlQueries > state.findAfter;
          const edges = [];
          for (const [name, traces] of byProject.entries()) {
            if (typeof projectFilter === 'string' && !name.toLowerCase().includes(projectFilter.toLowerCase())) {
              continue;
            }
            const storedSpans = visible && typeof traceID === 'string' ? traces.get(traceID) : null;
            const visibleSpans = storedSpans && typeof state.visibleSpanLimit === 'number'
              ? [...storedSpans].slice(0, state.visibleSpanLimit)
              : storedSpans ? [...storedSpans] : [];
            edges.push({
              node: {
                name,
                trace: visibleSpans.length > 0
                  ? {
                    traceId: traceID,
                    numSpans: visibleSpans.length,
                    spans: {
                      edges: visibleSpans.slice(0, spanFirst).map(spanId => ({ node: { spanId } })),
                    },
                  } : null,
              },
            });
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ data: { projects: { edges } } }));
          return;
        }
        requests.push({ url: request.url, contentType, raw });
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end('{}');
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
      resolve({ baseURL: `http://127.0.0.1:${server.address().port}`,
        requests, byProject, state, close, port: server.address().port });
    });
  });
}
