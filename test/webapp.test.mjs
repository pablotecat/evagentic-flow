import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rename, rm, rmdir, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { eventually, fixture, records } from './support/instance.mjs';
import { appFetch, createExecution, executionDetail, launchExecution, launchWebapp, replyInteraction } from './support/webapp.mjs';
import { PHOENIX_ALLOWED_ATTRIBUTES, PHOENIX_SPAN_NAMES,
  startPhoenixReceiver } from './support/phoenix-receiver.mjs';
import { startApp } from '../webapp/server.mjs';
import { createEvaluationReader } from '../webapp/evaluation.mjs';

test('el cleanup cierra la app incluso si una aserción falla antes del cierre explícito', async () => {
  const temporary = process.env.OPENCODE_TEST_TMP ?? (process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA, 'Temp/opencode') : tmpdir());
  const root = await mkdtemp(join(temporary, 'webapp-cleanup-'));
  const project = join(root, 'project');
  await mkdir(project);
  const script = `
    import test from 'node:test';
    import assert from 'node:assert/strict';
    import { launchWebapp } from ${JSON.stringify(new URL('./support/webapp.mjs', import.meta.url).href)};
    test('synthetic early failure', async t => {
      await launchWebapp(t, { root: ${JSON.stringify(root)}, projects: [${JSON.stringify(project)}],
        captureDirectory: ${JSON.stringify(join(root, 'capture'))}, url: () => 'http://127.0.0.1:1' });
      assert.fail('synthetic assertion before explicit app.close');
    });
  `;
  const result = await new Promise(resolve => execFile(process.execPath,
    ['--input-type=module', '--eval', script], { timeout: 15000 },
    (error, stdout, stderr) => resolve({ error, stdout, stderr })));
  assert.equal(result.error?.killed, false, result.stderr);
  assert.equal(result.error?.code, 1, 'the failed assertion must remain a normal test failure, not a hung server');
  assert.match(result.stdout + result.stderr, /synthetic assertion before explicit app.close/);
  await assert.rejects(readFile(join(root, 'webapp-data', 'index-review-required')), { code: 'ENOENT' });
});

test('la app lanza una ejecución desde su API y conserva el resultado autorizado', { timeout: 300000 }, async t => {
  const instance = await fixture(t, { simulation: true, config: { secrets: ['synthetic-secret-42'] } });
  const { app, configPath } = await launchWebapp(t, instance);
  const first = await createExecution(app, 'corte-25-uno', 'Encargo sintético del corte. clave synthetic-secret-42.');
  assert.equal(first.status, 201);
  const executionId = first.body.execution.id;
  assert.ok(executionId);
  const completed = await eventually(async () => {
    const detail = await executionDetail(app, executionId);
    return detail.body.execution.status === 'succeeded' ? detail.body : undefined;
  }, 'launched execution did not reach a technical completion', 120000);
  assert.equal(completed.execution.dispatch, 'admitted');
  assert.notEqual(completed.execution.sessionID, executionId);
  assert.match(completed.execution.sessionID, /^ses_/);
  assert.match(completed.execution.promptMessageID, /^msg_/);
  assert.equal(completed.conversation.entries.length, 1);
  assert.equal(completed.conversation.entries[0].text, 'Encargo sintético del corte. clave [REDACTED].');
  assert.equal(completed.conversation.responses.length, 1);
  assert.equal(completed.conversation.responses[0].text, 'Respuesta autorizada. clave [REDACTED].');
  assert.ok(completed.capture.readable);
  assert.ok(completed.capture.captureIDs.length >= 1);
  assert.ok(completed.capture.captureIDs.every(captureID => captureID !== completed.execution.sessionID));
  const retried = await createExecution(app, 'corte-25-uno', 'Encargo sintético del corte. clave synthetic-secret-42.');
  assert.equal(retried.status, 200);
  assert.equal(retried.body.execution.id, executionId);
  const admitted = (await records(instance.captureDirectory)).filter(row =>
    row.type === 'session.inbox.enqueued' && row.content?.role === 'user');
  assert.equal(admitted.length, 1, 'a repeated request key dispatched the assignment twice');

  const held = await createExecution(app, 'corte-25-held', 'SYNTHETIC_HELD_ADMISSION');
  assert.equal(held.status, 201);
  await eventually(async () => (await executionDetail(app, held.body.execution.id))
    .body.execution.sessionID !== null, 'held execution did not confirm its root session');
  const rejected = await createExecution(app, 'corte-25-otro', 'Encargo durante ocupación.');
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.error, 'project-busy');
  assert.equal(rejected.body.execution.id, held.body.execution.id);
  await writeFile(join(instance.root, 'admission-release'), 'release');
  await eventually(async () => (await executionDetail(app, held.body.execution.id))
    .body.execution.status === 'succeeded', 'held execution did not complete after release', 120000);
  const afterBusy = await createExecution(app, 'corte-25-final', 'Encargo tras liberar el proyecto.');
  assert.equal(afterBusy.status, 201);

  await app.close();
  const restarted = await startApp({ configPath });
  t.after(() => restarted.close());
  const listed = await appFetch(restarted, '/api/executions');
  assert.equal(listed.status, 200);
  const keys = listed.body.executions.map(execution => execution.requestKey);
  for (const key of ['corte-25-uno', 'corte-25-held', 'corte-25-final']) {
    assert.ok(keys.includes(key), `history lost ${key} after restart`);
  }
  const persisted = await executionDetail(restarted, executionId);
  assert.equal(persisted.body.execution.status, 'succeeded');
  assert.equal(persisted.body.conversation.entries[0].text, 'Encargo sintético del corte. clave [REDACTED].');
  assert.equal(persisted.body.conversation.responses[0].text, 'Respuesta autorizada. clave [REDACTED].');
  await instance.stop();
  const withoutEngine = await executionDetail(restarted, executionId);
  assert.equal(withoutEngine.body.execution.status, 'succeeded');
  assert.equal(withoutEngine.body.conversation.responses[0].text, 'Respuesta autorizada. clave [REDACTED].');
  const health = await appFetch(restarted, '/api/health');
  assert.equal(health.body.engine.reachable, false);
  assert.equal(health.body.capture.status, 'prepared');
});

test('un desenlace sin comprobar permanece pendiente y no reenvía el trabajo', { timeout: 300000 }, async t => {
  const instance = await fixture(t, { simulation: true, admissionGate: true });
  const { app, configPath } = await launchWebapp(t, instance);
  const held = await createExecution(app, 'perdido-uno', 'SYNTHETIC_HELD_ADMISSION');
  assert.equal(held.status, 201);
  let heldSession = null;
  await eventually(async () => {
    const detail = await executionDetail(app, held.body.execution.id);
    return detail.body.execution.sessionID !== null ? heldSession = detail.body.execution : undefined;
  }, 'held execution did not confirm its root session');
  const rejected = await createExecution(app, 'perdido-dos', 'Encargo durante ocupación.');
  assert.equal(rejected.status, 409);

  await app.close();
  const restarted = await startApp({ configPath });
  t.after(() => restarted.close());
  const retried = await createExecution(restarted, 'perdido-uno', 'SYNTHETIC_HELD_ADMISSION');
  assert.equal(retried.status, 200);
  assert.equal(retried.body.execution.id, held.body.execution.id);
  assert.equal(retried.body.execution.sessionID, heldSession.sessionID);
  assert.equal(retried.body.execution.status, 'pending');
  assert.equal(retried.body.execution.dispatch, 'possibly-sent');
  assert.equal(retried.body.execution.dispatchedAt, null);
  const rejectedAfterRestart = await createExecution(restarted, 'perdido-dos', 'Encargo durante ocupación.');
  assert.equal(rejectedAfterRestart.status, 409);

  await writeFile(join(instance.root, 'admission-release'), 'release');
  await instance.api(`/api/experimental/session/${heldSession.sessionID}/wait`, {});
  await assert.rejects(eventually(async () => {
    const modelTraffic = instance.simulationLog().split('\n').filter(Boolean).map(line => JSON.parse(line))
      .filter(event => event.event === 'request' && event.routeKey === 'model');
    return modelTraffic.length > 0 ? modelTraffic : undefined;
  }, 'no synthetic model traffic', 15000), /no synthetic model traffic/);
  const detail = await executionDetail(restarted, held.body.execution.id);
  assert.equal(detail.body.execution.status, 'pending');
  assert.equal(detail.body.execution.sessionID, heldSession.sessionID);
  const admitted = (await records(instance.captureDirectory)).filter(row =>
    row.type === 'session.inbox.enqueued' && row.content?.role === 'user');
  assert.equal(admitted.length, 0, 'a possibly lost dispatch left admitted work behind');
  const sessions = (await instance.api(
    `/api/session?directory=${encodeURIComponent(instance.projects[0])}`)).data;
  assert.equal(sessions.filter(session => (session.title ?? '').startsWith('Flujo en Proyecto ·')).length, 1,
    'the app created a second root session for a possibly lost dispatch');
  const stillBusy = await createExecution(restarted, 'perdido-tres', 'Encargo tras perder el despacho.');
  assert.equal(stillBusy.status, 409, 'an unchecked outcome released the project');

  await instance.stop();
  const withoutEngine = await executionDetail(restarted, held.body.execution.id);
  assert.equal(withoutEngine.body.execution.status, 'pending');
  assert.equal(withoutEngine.body.conversation.entries.length, 0);
});

test('la app rechaza peticiones ajenas y valida la creación', { timeout: 90000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'webapp-app-'));
  const projectDirectory = join(root, 'project');
  await mkdir(projectDirectory, { recursive: true });
  const socket = net.createServer(client => client.destroy());
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => socket.close(resolve)));
  const deadPort = socket.address().port;
  const configPath = join(root, 'webapp.local.json');
  await writeFile(configPath, JSON.stringify({ version: 1,
    opencodeURL: `http://127.0.0.1:${deadPort}`, opencodePassword: 'synthetic-opencode-password',
    projectDirectory, captureDirectory: join(root, 'captures'), dataDirectory: join(root, 'data') }));
  const app = await startApp({ configPath });
  t.after(() => app.close());

  const post = (headers, body = JSON.stringify({ requestKey: 'seg-uno', text: 'Encargo sintético.' })) =>
    new Promise(resolve => {
      const request = http.request(app.url, { method: 'POST', path: '/api/executions', headers: {
        'content-type': 'application/json', ...headers } }, response => {
        let text = '';
        response.on('data', chunk => { text += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, body: text ? JSON.parse(text) : null }));
      });
      request.end(body);
    });

  assert.equal((await post({ origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({ host: 'evil.example' })).status, 403);
  assert.equal((await post({}, '{}')).status, 400);
  assert.equal((await appFetch(app, '/api/executions/unknown')).status, 404);

  const created = await post({});
  assert.equal(created.status, 201);
  await eventually(async () => (await executionDetail(app, created.body.execution.id))
    .body.execution.status === 'pending', 'unreachable engine did not leave a pending execution');
  const detail = await executionDetail(app, created.body.execution.id);
  assert.equal(detail.body.execution.dispatch, 'unconfirmed');
  assert.equal(detail.body.execution.sessionID, null);
  assert.equal(detail.body.capture.reason, 'session-not-confirmed');
  const retried = await createExecution(app, 'seg-uno', 'Encargo sintético.');
  assert.equal(retried.status, 200);
  assert.equal(retried.body.execution.id, created.body.execution.id);
  const listed = await appFetch(app, '/api/executions');
  assert.equal(listed.body.executions.length, 1, 'an unreachable engine produced duplicate executions');
  const health = await appFetch(app, '/api/health');
  assert.equal(health.body.engine.reachable, false);
  assert.notEqual(health.body.capture.status, 'prepared');

  const page = await fetch(app.url);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('Flujo en Proyecto'));
});

test('la misma clave sigue siendo idempotente al reconciliar el cierre anterior', { timeout: 180000 }, async t => {
  const instance = await fixture(t, { simulation: true });
  const { app } = await launchWebapp(t, instance);
  const previous = await createExecution(app, 'race-previous', 'Encargo previo sintético.');
  await eventually(async () => (await records(instance.captureDirectory))
    .some(row => row.type === 'session.execution.succeeded'), 'previous assignment did not finish');
  const responses = await Promise.all(Array.from({ length: 8 }, () =>
    createExecution(app, 'race-same-key', 'Encargo repetido tras cierre.')));
  assert.equal(responses.filter(response => response.status === 201).length, 1);
  assert.equal(responses.filter(response => response.status === 200).length, 7);
  const ids = new Set(responses.map(response => response.body.execution.id));
  assert.equal(ids.size, 1);
  assert.ok(!ids.has(previous.body.execution.id));
  const id = responses[0].body.execution.id;
  await eventually(async () => (await executionDetail(app, id)).body.execution.status === 'succeeded',
    'raced assignment did not finish');
  const admissions = (await records(instance.captureDirectory)).filter(row => row.type === 'session.inbox.enqueued');
  assert.equal(admissions.length, 2);
});

test('el cierre de la raíz no libera un árbol activo ni una pregunta pendiente', { timeout: 240000 }, async t => {
  const instance = await fixture(t, { simulation: true, admissionGate: true });
  const { app } = await launchWebapp(t, instance);
  const created = await createExecution(app, 'tree-root', 'SYNTHETIC_HELD_ADMISSION');
  const id = created.body.execution.id;
  const root = await eventually(async () => (await executionDetail(app, id)).body.execution.sessionID,
    'missing root session');
  await eventually(async () => readFile(join(instance.root, 'admission-entered'), 'utf8'), 'admission gate not entered');
  const child = (await instance.api('/api/session', { parentID: root,
    location: { directory: instance.projects[0] } })).data;
  await instance.api(`/api/session/${child.id}/prompt`, { text: 'SYNTHETIC_LONG_RUNNING' });
  await eventually(async () => (await records(instance.captureDirectory))
    .some(row => row.sessionID === child.id && row.type === 'session.text.delta'), 'child did not start');
  await writeFile(join(instance.root, 'admission-release'), 'release');
  await eventually(async () => (await records(instance.captureDirectory))
    .some(row => row.sessionID === root && row.type === 'session.execution.succeeded'), 'root did not finish');
  assert.equal((await executionDetail(app, id)).body.execution.status, 'running');
  assert.equal((await createExecution(app, 'tree-other', 'No debe despacharse.')).status, 409);
  const form = (await instance.api(`/api/session/${root}/form`, {
    title: 'Synthetic pending question', fields: [{ key: 'answer', type: 'string' }] })).data;
  await instance.api(`/api/session/${child.id}/interrupt`, { resume: false });
  await instance.api(`/api/experimental/session/${child.id}/wait`, {});
  await eventually(async () => (await records(instance.captureDirectory))
    .some(row => row.sessionID === child.id && row.type === 'session.execution.interrupted'), 'child did not stop');
  await eventually(async () => {
    const detail = (await executionDetail(app, id)).body;
    const rows = (await records(instance.captureDirectory)).filter(row => [root, child.id].includes(row.sessionID));
    const lastObserved = rows.reduce((latest, row) => Math.max(latest, row.observedAt), 0);
    assert.deepEqual(new Set(detail.capture.scope.sessionIDs), new Set([root, child.id]));
    assert.equal(detail.capture.scope.kind, 'observed-session-tree');
    assert.equal(detail.capture.scope.rootSessionID, root);
    assert.ok(detail.capture.omissions.some(row => row.sessionID === child.id));
    return detail.capture.horizon === new Date(lastObserved).toISOString();
  }, 'the public evidence horizon did not include the observed descendant');
  assert.equal((await executionDetail(app, id)).body.execution.status, 'running');
  assert.equal((await createExecution(app, 'tree-question', 'No debe despacharse.')).status, 409);
  await instance.api(`/api/session/${root}/form/${form.id}/reply`, { answer: { answer: 'Synthetic answer' } });
  await eventually(async () => (await executionDetail(app, id)).body.execution.status === 'succeeded',
    'resolved tree did not reach technical completion');
});

test('el cierre no oculta un permiso pendiente en un descendiente', { timeout: 240000 }, async t => {
  const instance = await fixture(t, { simulation: true, syntheticTools: true, admissionGate: true });
  const { app } = await launchWebapp(t, instance);
  const created = await createExecution(app, 'permission-root', 'SYNTHETIC_HELD_ADMISSION');
  const id = created.body.execution.id;
  const root = await eventually(async () => (await executionDetail(app, id)).body.execution.sessionID,
    'missing root session');
  const child = (await instance.api('/api/session', { parentID: root,
    location: { directory: instance.projects[0] },
    permissions: [{ action: 'synthetic.approval', resource: '*', effect: 'ask' }] })).data;
  await instance.api(`/api/session/${child.id}/prompt`, { text: 'SYNTHETIC_HUMAN' });
  const form = await eventually(async () => (await instance.api(`/api/session/${child.id}/form`)).data[0],
    'missing descendant question');
  await instance.api(`/api/session/${child.id}/form/${form.id}/reply`, {
    answer: { [form.fields[0].key]: 'Proceed synthetic-secret-42' } });
  const permission = await eventually(async () => (await instance.api(`/api/session/${child.id}/permission`)).data[0],
    'missing pending permission');
  await writeFile(join(instance.root, 'admission-release'), 'release');
  await eventually(async () => (await records(instance.captureDirectory))
    .some(row => row.sessionID === root && row.type === 'session.execution.succeeded'), 'root did not finish');
  assert.equal((await executionDetail(app, id)).body.execution.status, 'running');
  assert.equal((await createExecution(app, 'permission-other', 'No debe despacharse.')).status, 409);
  await instance.api(`/api/session/${child.id}/permission/${permission.id}/reply`, { decision: 'once' });
  await eventually(async () => (await executionDetail(app, id)).body.execution.status === 'succeeded',
    'approved tree did not finish');
});

for (const failureTarget of ['index', 'directory']) test(`un fallo real de ${failureTarget} no publica cierre ni libera y exige revisión incluso tras reparar y reiniciar`,
  { timeout: 240000 }, async t => {
    const instance = await fixture(t, { simulation: true });
    const { app, configPath } = await launchWebapp(t, instance);
    const created = await createExecution(app, 'index-root', 'SYNTHETIC_LONG_RUNNING');
    const id = created.body.execution.id;
    await eventually(async () => (await executionDetail(app, id)).body.execution.dispatch === 'admitted',
      'admission not confirmed');
    const root = (await executionDetail(app, id)).body.execution.sessionID;
    const index = join(instance.root, 'webapp-data', 'executions.json');
    const target = failureTarget === 'index' ? index : join(instance.root, 'webapp-data');
    const preserved = `${target}.preserved`;
    await rename(target, preserved);
    if (failureTarget === 'index') await mkdir(target);
    else await writeFile(target, 'Synthetic lost data directory');
    await instance.api(`/api/session/${root}/interrupt`, { resume: false });
    await instance.api(`/api/experimental/session/${root}/wait`, {});
    await eventually(async () => (await records(instance.captureDirectory))
      .some(row => row.sessionID === root && row.type === 'session.execution.interrupted'), 'root did not stop');
    await eventually(async () => (await executionDetail(app, id)).status === 500,
      'failed index write was not reported');
    const failed = await executionDetail(app, id);
    assert.equal(failed.body.execution.status, 'running');
    assert.equal(failed.body.execution.finishedAt, null);
    assert.equal((await appFetch(app, '/api/health')).body.index.status, 'review-required');
    assert.equal((await createExecution(app, 'index-other', 'No debe despacharse.')).status, 503);
    if (failureTarget === 'index') await rmdir(target);
    else await unlink(target);
    await rename(preserved, target);
    assert.equal((await executionDetail(app, id)).body.execution.status, 'running');
    assert.equal((await createExecution(app, 'index-other', 'No debe despacharse.')).status, 503);
    await app.close();
    const restarted = await startApp({ configPath });
    t.after(() => restarted.close());
    assert.equal((await executionDetail(restarted, id)).body.execution.status, 'running');
    assert.equal((await createExecution(restarted, 'index-other', 'No debe despacharse.')).status, 503);
    const retry = await createExecution(restarted, 'index-root', 'SYNTHETIC_LONG_RUNNING');
    assert.equal(retry.status, 200);
    assert.equal(retry.body.execution.id, id);
    const admitted = (await records(instance.captureDirectory)).filter(row => row.type === 'session.inbox.enqueued');
    assert.equal(admitted.length, 1);
  });

const selectionFixtureOptions = {
  simulation: true,
  syntheticCommands: true,
  config: { secrets: ['synthetic-secret-42'] },
  serverConfig: {
    agents: {
      'synthetic-choice': {
        mode: 'all',
        description: 'Agente sintético de selección',
        system: 'Instrucciones sintéticas del agente elegido.',
      },
    },
  },
};

test('la app expone opciones de la instancia y lanza un encargo con agente, modelo y comando elegidos', { timeout: 300000 }, async t => {
  const instance = await fixture(t, selectionFixtureOptions);
  const { app, configPath } = await launchWebapp(t, instance);

  const options = await appFetch(app, '/api/options');
  assert.equal(options.status, 200);
  assert.equal(options.body.state, 'ready');
  assert.ok(options.body.agents.some(agent => agent.id === 'synthetic-choice'));
  assert.ok(options.body.agents.some(agent => agent.id === 'build'));
  assert.ok(options.body.models.some(model => model.value === 'synthetic/synthetic#low'));
  assert.ok(options.body.commands.some(command => command.name === 'synthetic-echo'));
  assert.ok(options.body.commands.some(command => command.name === 'review'));

  const request = { requestKey: 'corte-27-uno',
    agent: 'synthetic-choice', model: 'synthetic/synthetic#low',
    command: { name: 'synthetic-echo', arguments: 'argumento-alfa valor-beta synthetic-secret-42',
      extra: { secret: 'synthetic-extra-secret' } } };
  const created = await launchExecution(app, request);
  assert.equal(created.status, 201);
  const id = created.body.execution.id;
  assert.equal(created.body.execution.requestedAgent, 'synthetic-choice');
  assert.equal(created.body.execution.requestedModel, 'synthetic/synthetic#low');
  assert.equal(created.body.execution.requestedCommand.name, 'synthetic-echo');
  assert.deepEqual(created.body.execution.requestedCommand, { name: 'synthetic-echo' });

  const completed = await eventually(async () => {
    const detail = await executionDetail(app, id);
    return detail.body.execution.status === 'succeeded' ? detail.body : undefined;
  }, 'launched command execution did not reach a technical completion', 120000);
  assert.equal(completed.execution.dispatch, 'admitted');
  assert.equal(completed.execution.knownAgent, 'synthetic-choice');
  assert.equal(completed.execution.knownAgentSource, 'public-session');
  assert.equal(completed.execution.knownModel.value, 'synthetic/synthetic#low');
  assert.equal(completed.execution.knownModelSource, 'public-session');
  assert.ok(completed.execution.selectionObservedAt);
  assert.equal(completed.conversation.entries.length, 1);
  assert.equal(completed.conversation.entries[0].text, 'Encargo sintético de comando: argumento-alfa valor-beta [REDACTED]');
  assert.equal(completed.conversation.responses.length, 1);
  assert.match(completed.conversation.responses[0].text, /respuesta autorizada/i);

  const traffic = instance.simulationLog().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(event => event.event === 'request' && event.routeKey === 'model');
  assert.ok(traffic.length >= 1, 'no synthetic model traffic for the command execution');

  const retried = await launchExecution(app, request);
  assert.equal(retried.status, 200);
  assert.equal(retried.body.execution.id, id);
  const admitted = (await records(instance.captureDirectory)).filter(row =>
    row.type === 'session.inbox.enqueued' && row.content?.text === 'Encargo sintético de comando: argumento-alfa valor-beta [REDACTED]');
  assert.equal(admitted.length, 1, 'a repeated request key dispatched the command twice');
  const sessions = (await instance.api(
    `/api/session?directory=${encodeURIComponent(instance.projects[0])}`)).data;
  assert.equal(sessions.filter(session => (session.title ?? '').startsWith('Flujo en Proyecto ·')).length, 1,
    'the idempotent retry created a second root session');

  const indexPath = join(instance.root, 'webapp-data', 'executions.json');
  const index = await readFile(indexPath, 'utf8');
  for (const exposed of [index, JSON.stringify(completed), JSON.stringify((await appFetch(app, '/api/executions')).body)]) {
    assert.ok(!exposed.includes('synthetic-secret-42'));
    assert.ok(!exposed.includes('synthetic-extra-secret'));
    assert.ok(!exposed.includes('"arguments"'));
  }

  await rm(join(instance.root, 'config/opencode/commands/synthetic-echo.md'));
  await eventually(async () => !(await appFetch(app, '/api/options')).body.commands
    .some(command => command.name === 'synthetic-echo'), 'deleted command still listed', 30000);
  const vanishedRetry = await launchExecution(app, request);
  assert.equal(vanishedRetry.status, 200);
  assert.equal(vanishedRetry.body.execution.id, id);
  await instance.stop();
  const offlineRetry = await launchExecution(app, request);
  assert.equal(offlineRetry.status, 200);
  assert.equal(offlineRetry.body.execution.id, id);

  await app.close();
  const legacy = JSON.parse(index);
  legacy.executions[0].requestedCommand = request.command;
  const legacyText = JSON.stringify(legacy);
  await writeFile(indexPath, legacyText);
  const restarted = await startApp({ configPath });
  t.after(() => restarted.close());
  const legacyDetail = await executionDetail(restarted, id);
  assert.deepEqual(legacyDetail.body.execution.requestedCommand, { name: 'synthetic-echo' });
  for (const body of [legacyDetail.body, (await appFetch(restarted, '/api/executions')).body,
    (await launchExecution(restarted, request)).body]) {
    assert.ok(!JSON.stringify(body).includes('synthetic-secret-42'));
    assert.ok(!JSON.stringify(body).includes('synthetic-extra-secret'));
  }
  assert.equal(await readFile(indexPath, 'utf8'), legacyText, 'loading history must not destroy legacy evidence');
  const captureBefore = JSON.stringify(await records(instance.captureDirectory));
  assert.equal((await createExecution(restarted, 'legacy-next-offline', 'Otro encargo sintético.')).status, 201);
  const rewritten = await readFile(indexPath, 'utf8');
  assert.ok(!rewritten.includes('synthetic-secret-42'));
  assert.ok(!rewritten.includes('synthetic-extra-secret'));
  assert.ok(!rewritten.includes('"arguments"'));
  assert.equal(JSON.stringify(await records(instance.captureDirectory)), captureBefore,
    'sanitizing the app index must not modify recorder evidence');
});

test('un error 404 ajeno al comando conserva el envío posible y la exclusión', { timeout: 180000 }, async t => {
  const instance = await fixture(t, { ...selectionFixtureOptions, removeCommandSession: true });
  const { app } = await launchWebapp(t, instance);
  const options = await appFetch(app, '/api/options');
  assert.ok(options.body.commands.some(command => command.name === 'synthetic-echo'));
  const request = { requestKey: 'ambiguous-command', command: {
    name: 'synthetic-echo', arguments: 'Encargo sin sesión disponible.' } };
  const created = await launchExecution(app, request);
  assert.equal(created.status, 201);
  const sessionID = await eventually(async () => readFile(join(instance.root, 'command-session-removed'), 'utf8'),
    'the real plugin did not remove the session');
  const response = await fetch(`${instance.url()}/api/session/${sessionID}/command`, {
    method: 'POST', headers: { 'content-type': 'application/json',
      authorization: `Basic ${Buffer.from('opencode:synthetic-instance-password').toString('base64')}` },
    body: JSON.stringify({ name: 'synthetic-echo', text: request.command.arguments }),
  });
  const error = await response.text();
  assert.equal(response.status, 404, error);
  assert.ok(!error.includes('CommandNotFoundError'), error);
  await eventually(async () => (await executionDetail(app, created.body.execution.id))
    .body.execution.dispatch === 'possibly-sent', 'command was not attempted');
  const detail = await executionDetail(app, created.body.execution.id);
  assert.equal(detail.body.execution.status, 'pending');
  assert.equal(detail.body.execution.finishedAt, null);
  assert.equal((await createExecution(app, 'ambiguous-other', 'No debe lanzarse.')).status, 409);
  const retry = await launchExecution(app, request);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.execution.id, created.body.execution.id);
  assert.equal(await readFile(join(instance.root, 'command-session-removed'), 'utf8'), sessionID,
    'an ambiguous response must not create another root session');
});

test('una opción elegida que no está expuesta se rechaza explícitamente sin despachar el encargo', { timeout: 300000 }, async t => {
  const instance = await fixture(t, selectionFixtureOptions);
  const { app } = await launchWebapp(t, instance);
  const before = (await instance.api(
    `/api/session?directory=${encodeURIComponent(instance.projects[0])}`)).data.length;

  for (const selection of [
    { agent: 'missing-agent', body: { text: 'Encargo con agente incompatible.' } },
    { model: 'missing/model', body: { text: 'Encargo con modelo incompatible.' } },
    { commandName: 'missing-command', body: { command: { name: 'missing-command', arguments: 'x' } } },
  ]) {
    const rejected = await launchExecution(app, { requestKey: `corte-27-rechazo-${selection.agent ?? selection.model ?? selection.commandName}`,
      ...selection.body, ...(selection.agent ? { agent: selection.agent } : {}), ...(selection.model ? { model: selection.model } : {}) });
    assert.equal(rejected.status, 422);
    assert.equal(rejected.body.error, 'selection-unavailable');
  }

  assert.equal((await appFetch(app, '/api/executions')).body.executions.length, 0,
    'a rejected selection created an execution');
  const admitted = (await records(instance.captureDirectory)).filter(row =>
    row.type === 'session.inbox.enqueued' && row.content?.role === 'user');
  assert.equal(admitted.length, 0, 'a rejected selection dispatched work');
  const sessions = (await instance.api(
    `/api/session?directory=${encodeURIComponent(instance.projects[0])}`)).data;
  assert.equal(sessions.length, before, 'a rejected selection created a session');

  await rm(join(instance.root, 'config/opencode/commands/synthetic-echo.md'));
  const gone = await eventually(async () => {
    const options = await appFetch(app, '/api/options');
    return options.body.commands.some(command => command.name === 'synthetic-echo') ? undefined : options.body.commands;
  }, 'the deleted synthetic command stayed listed', 30000);
  assert.ok(gone.some(command => command.name === 'review'));

  const vanished = await launchExecution(app, { requestKey: 'corte-27-desaparecido',
    command: { name: 'synthetic-echo', arguments: 'no debe despacharse' } });
  assert.equal(vanished.status, 422);
  assert.equal(vanished.body.error, 'selection-unavailable');
  assert.equal(vanished.body.kind, 'command');
  assert.equal((await appFetch(app, '/api/executions')).body.executions.length, 0,
    'a vanished command created an execution');

  const valid = await launchExecution(app, { requestKey: 'corte-27-valido',
    command: { name: 'review', arguments: 'encargo tras la opción desaparecida' } });
  assert.equal(valid.status, 201, 'a vanished option left the project locked');
  await eventually(async () => (await executionDetail(app, valid.body.execution.id))
    .body.execution.status === 'succeeded', 'execution after the vanished option did not complete', 120000);

  await instance.stop();
  const offline = await appFetch(app, '/api/options');
  assert.equal(offline.status, 200);
  assert.equal(offline.body.state, 'engine-unreachable');
  assert.equal(offline.body.agents, null);
});

const pendingInteraction = (app, id, filter) => eventually(async () => {
  const detail = (await executionDetail(app, id)).body;
  return detail.interactions?.pending?.find(filter) ?? undefined;
}, 'pending interaction was not surfaced');

const answerValue = field => {
  if (field.type === 'boolean') return true;
  if (field.type === 'number' || field.type === 'integer') return 1;
  const first = (field.options ?? [])[0];
  if (field.type === 'multiselect') return [first?.value ?? first?.label ?? 'Proceed'].filter(Boolean);
  return first?.value ?? first?.label ?? 'Continuar sintético';
};

test('la app responde preguntas y permisos nativos de la raíz y subejecuciones sin doble respuesta ni solicitudes ajenas',
  { timeout: 480000 }, async t => {
    const instance = await fixture(t, { simulation: true, syntheticTools: true,
      config: { secrets: ['synthetic-secret-42'] } });
    const { app, configPath } = await launchWebapp(t, instance);
    const created = await createExecution(app, 'intervencion-raiz', 'SYNTHETIC_HUMAN');
    assert.equal(created.status, 201);
    const id = created.body.execution.id;
    const root = await eventually(async () => {
      const sessionID = (await executionDetail(app, id)).body.execution.sessionID;
      return sessionID ?? undefined;
    }, 'root session was not confirmed');
    const rootQuestion = await pendingInteraction(app, id,
      item => item.kind === 'form' && item.sessionID === root);
    assert.ok(rootQuestion.requestID);
    assert.ok(rootQuestion.request.fields.length >= 1);
    assert.equal(typeof rootQuestion.request.title, 'string');
    const rootField = rootQuestion.request.fields[0];
    let detail = (await executionDetail(app, id)).body;
    assert.equal(detail.execution.status, 'running', 'an execution waiting for intervention was not running');
    assert.equal(detail.execution.sessionID, root);
    const rootRequest = (await records(instance.captureDirectory))
      .find(row => row.type === 'form.created' && row.sessionID === root);
    assert.equal(rootRequest.interaction.requestID, rootQuestion.requestID);

    const child = (await instance.api('/api/session', { parentID: root,
      location: { directory: instance.projects[0] },
      permissions: [{ action: 'synthetic.approval', resource: '*', effect: 'ask' }] })).data;
    await instance.api(`/api/session/${child.id}/prompt`, { text: 'SYNTHETIC_HUMAN' });
    const childQuestion = await pendingInteraction(app, id,
      item => item.kind === 'form' && item.sessionID === child.id);
    assert.notEqual(childQuestion.sessionID, root);
    const childField = childQuestion.request.fields[0];

    const foreign = (await instance.api('/api/session',
      { location: { directory: instance.projects[0] } })).data;
    const foreignForm = (await instance.api(`/api/session/${foreign.id}/form`, {
      title: 'Pregunta ajena sintética', fields: [{ key: 'answer', type: 'string' }] })).data;
    detail = (await executionDetail(app, id)).body;
    assert.ok(!detail.interactions.pending.some(item => item.sessionID === foreign.id),
      'a foreign interaction leaked into the execution detail');
    const foreignReply = await replyInteraction(app, id, { kind: 'form', sessionID: foreign.id,
      requestID: foreignForm.id, answer: { answer: 'Respuesta ajena' } });
    assert.equal(foreignReply.status, 403);
    assert.equal(foreignReply.body.error, 'session-not-in-execution');
    const foreignPending = (await instance.api(`/api/session/${foreign.id}/form`)).data;
    assert.equal(foreignPending.length, 1, 'a foreign interaction was answered from the app');
    assert.ok(!(await records(instance.captureDirectory))
      .some(row => row.type === 'form.replied' && row.sessionID === foreign.id));

    const unauthorized = await replyInteraction(app, id, { kind: 'form', sessionID: root,
      requestID: rootQuestion.requestID, answer: { [rootField.key]: 'x', ajeno: 'y' } });
    assert.equal(unauthorized.status, 400);
    assert.equal(unauthorized.body.error, 'answer-fields-not-authorized');
    const missing = await replyInteraction(app, id, { kind: 'form', sessionID: root,
      requestID: 'frm_missing', answer: { [rootField.key]: 'x' } });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, 'unknown-interaction');

    const childAnswer = await replyInteraction(app, id, { kind: 'form', sessionID: child.id,
      requestID: childQuestion.requestID, answer: { [childField.key]: answerValue(childField) } });
    assert.equal(childAnswer.status, 200);
    assert.equal(childAnswer.body.interaction.phase, 'replied');
    const childPermission = await pendingInteraction(app, id,
      item => item.kind === 'permission' && item.sessionID === child.id);
    assert.equal(childPermission.request.action, 'synthetic.approval');
    assert.deepEqual(childPermission.request.resources, ['Synthetic resource [REDACTED]']);
    const badDecision = await replyInteraction(app, id, { kind: 'permission', sessionID: child.id,
      requestID: childPermission.requestID, decision: 'forever' });
    assert.equal(badDecision.status, 400);
    assert.equal(badDecision.body.error, 'invalid-request');
    const childDecision = await replyInteraction(app, id, { kind: 'permission', sessionID: child.id,
      requestID: childPermission.requestID, decision: 'once' });
    assert.equal(childDecision.status, 200);

    await app.close();
    const restarted = await startApp({ configPath });
    t.after(() => restarted.close());
    const rebuilt = await pendingInteraction(restarted, id,
      item => item.kind === 'form' && item.sessionID === root);
    assert.equal(rebuilt.requestID, rootQuestion.requestID, 'a reload did not rebuild pending interactions');

    const rootAnswer = await replyInteraction(restarted, id, { kind: 'form', sessionID: root,
      requestID: rootQuestion.requestID, answer: { [rootField.key]: answerValue(rootField) } });
    assert.equal(rootAnswer.status, 200);
    const duplicated = await replyInteraction(restarted, id, { kind: 'form', sessionID: root,
      requestID: rootQuestion.requestID, answer: { [rootField.key]: answerValue(rootField) } });
    assert.equal(duplicated.status, 409);
    assert.equal(duplicated.body.error, 'interaction-resolved');
    const rootReplies = await eventually(async () => {
      const replies = (await records(instance.captureDirectory)).filter(row =>
        row.type === 'form.replied' && row.sessionID === root
        && row.interaction.requestID === rootQuestion.requestID);
      return replies.length ? replies : undefined;
    }, 'the root reply was not captured');
    assert.equal(rootReplies.length, 1, 'the same interaction was replied twice');

    const maybeRootPermission = await eventually(async () => {
      const current = (await executionDetail(restarted, id)).body;
      if (current.execution.status === 'succeeded') return 'closed';
      return current.interactions.pending.find(
        item => item.kind === 'permission' && item.sessionID === root) ?? false;
    }, 'the root neither finished nor asked for intervention', 30000).catch(() => false);
    if (maybeRootPermission !== 'closed' && maybeRootPermission !== false) {
      const rootDecision = await replyInteraction(restarted, id, { kind: 'permission',
        sessionID: root, requestID: maybeRootPermission.requestID, decision: 'once' });
      assert.equal(rootDecision.status, 200);
    }

    await eventually(async () => (await executionDetail(restarted, id)).body.execution.status === 'succeeded',
      'the execution did not continue after answering its interactions', 240000);
    detail = (await executionDetail(restarted, id)).body;
    assert.equal(detail.interactions.pending.length, 0);
    const resolvedChild = detail.interactions.resolved.find(item =>
      item.kind === 'form' && item.requestID === childQuestion.requestID);
    assert.ok(resolvedChild);
    const expectedAnswer = { [childField.key]: answerValue(childField) };
    assert.deepEqual(resolvedChild.response,
      JSON.parse(JSON.stringify(expectedAnswer).replaceAll('synthetic-secret-42', '[REDACTED]')));
    assert.ok(detail.interactions.resolved.some(item => item.kind === 'permission'
      && item.sessionID === child.id && item.response.decision === 'once'));
    assert.equal(detail.execution.id, id);
    if (maybeRootPermission !== 'closed' && maybeRootPermission !== false) {
      assert.ok(detail.interactions.resolved.some(item => item.kind === 'permission'
        && item.sessionID === root && item.requestID === maybeRootPermission.requestID));
    }
    const admitted = (await records(instance.captureDirectory)).filter(row =>
      row.type === 'session.inbox.enqueued' && row.sessionID === root && row.content?.role === 'user');
    assert.equal(admitted.length, 1, 'answering an interaction dispatched the assignment again');
    const sessions = (await instance.api(
      `/api/session?directory=${encodeURIComponent(instance.projects[0])}`)).data;
    assert.equal(sessions.filter(session =>
      (session.title ?? '').startsWith('Flujo en Proyecto ·')).length, 1,
      'answering an interaction created a second root session');
  });

test('responder con el motor caído falla de forma explícita sin conceder permisos ni relanzar',
  { timeout: 300000 }, async t => {
    const instance = await fixture(t, { simulation: true, syntheticTools: true });
    const { app } = await launchWebapp(t, instance);
    const created = await createExecution(app, 'intervencion-sin-motor', 'SYNTHETIC_HUMAN');
    assert.equal(created.status, 201);
    const id = created.body.execution.id;
    const root = await eventually(async () => {
      const sessionID = (await executionDetail(app, id)).body.execution.sessionID;
      return sessionID ?? undefined;
    }, 'root session was not confirmed');
    const question = await pendingInteraction(app, id,
      item => item.kind === 'form' && item.sessionID === root);
    const field = question.request.fields[0];

    await instance.stop();
    const reply = await replyInteraction(app, id, { kind: 'form', sessionID: root,
      requestID: question.requestID, answer: { [field.key]: answerValue(field) } });
    assert.equal(reply.status, 503);
    assert.equal(reply.body.error, 'engine-unreachable');
    const evidence = await records(instance.captureDirectory);
    assert.ok(!evidence.some(row => row.type === 'form.replied' && row.sessionID === root),
      'an unreachable engine produced a reply');
    const detail = (await executionDetail(app, id)).body;
    assert.equal(detail.execution.status, 'running');
    assert.equal(detail.interactions.pending.length, 1, 'the visible wait was lost with the engine down');
    assert.deepEqual(detail.interactions.readErrors, [{ error: 'engine-unreachable' }]);
    assert.notEqual((await createExecution(app, 'intervencion-otro', 'No debe lanzarse.')).status, 201,
      'a failed reply released the project');
  });

const stopCall = (app, executionId) => appFetch(app, `/api/executions/${executionId}/stop`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: '{}',
});

test('la detención interrumpe el árbol delegado verificado sin tocar sesiones ajenas', { timeout: 300000 }, async t => {
  const instance = await fixture(t, { simulation: true });
  const { app } = await launchWebapp(t, instance);
  const created = await createExecution(app, 'detencion-arbol', 'Encargo raíz largo. SYNTHETIC_LONG_RUNNING');
  assert.equal(created.status, 201);
  const id = created.body.execution.id;
  const root = await eventually(async () => (await executionDetail(app, id)).body.execution.sessionID,
    'root session was not confirmed');
  await eventually(async () => (await records(instance.captureDirectory))
    .some(row => row.sessionID === root && row.type === 'session.text.delta'), 'root work did not start');
  const child = (await instance.api('/api/session', { parentID: root,
    location: { directory: instance.projects[0] } })).data;
  await instance.api(`/api/session/${child.id}/prompt`, { text: 'SYNTHETIC_LONG_RUNNING Hijo delegado' });
  await eventually(async () => (await records(instance.captureDirectory))
    .some(row => row.sessionID === child.id && row.type === 'session.text.delta'), 'child work did not start');
  const foreign = (await instance.api('/api/session', { location: { directory: instance.projects[0] } })).data;
  await instance.api(`/api/session/${foreign.id}/prompt`, { text: 'SYNTHETIC_LONG_RUNNING Sesión ajena al alcance' });
  const finished = (await instance.api('/api/session', { parentID: root,
    location: { directory: instance.projects[0] } })).data;
  await instance.api(`/api/session/${finished.id}/prompt`, { text: 'Hijo delegado que termina solo' });
  await eventually(async () => (await records(instance.captureDirectory))
    .some(row => row.sessionID === finished.id && row.type === 'session.execution.succeeded'),
    'the finished child did not complete before the stop');

  assert.equal((await stopCall(app, 'urn:not-an-execution')).status, 404);
  assert.equal((await stopCall(app, 'urn:not-an-execution')).body.error, 'unknown-execution');

  const stopped = await stopCall(app, id);
  assert.equal(stopped.status, 200);
  const entries = new Map(stopped.body.stop.sessions.map(entry => [entry.sessionID, entry]));
  assert.deepEqual(new Set(entries.keys()), new Set([root, child.id, finished.id]),
    'the stop scope did not match the verified execution tree');
  for (const entry of [entries.get(root), entries.get(child.id)]) {
    assert.ok(['accepted', 'not-running', 'already-interrupted'].includes(entry.result),
      `unexpected stop request result: ${entry.result}`);
    assert.equal(entry.stop, 'confirmed', `a stopped session remained unconfirmed: ${entry.sessionID}`);
  }
  assert.equal(entries.get(finished.id).result, 'not-running');
  assert.equal(entries.get(finished.id).stop, 'unconfirmed',
    'a session ended on its own was presented as stopped by the request');
  assert.equal(((await instance.api(`/api/session/${child.id}`)).data).outcome, 'interrupted');
  const foreignData = (await instance.api(`/api/session/${foreign.id}`)).data;
  assert.notEqual(foreignData.outcome, 'interrupted', 'the app interrupted a foreign session');
  assert.equal(foreignData.metadata?.evagenticRecorder, undefined);

  const detail = await eventually(async () => {
    const body = (await executionDetail(app, id)).body;
    const finishedEntry = (body.stop.sessions ?? []).find(session => session.sessionID === finished.id);
    return body.execution.status === 'interrupted'
      && (body.stop.sessions ?? []).every(session => session.sessionID === finished.id
        ? session.stop === 'unconfirmed' : session.stop === 'confirmed')
      && body.stop.sessions.length === 3 ? body : undefined;
  }, 'a stopped execution did not reach an observed, confirmed stop state', 120000);
  assert.equal(detail.execution.stop.requested, true);
  assert.ok(detail.execution.stop.requestedAt);
  assert.equal(detail.stop.requested, true);
  assert.equal(detail.conversation.entries.length, 1);
  assert.ok(detail.conversation.entries[0].text.includes('Encargo raíz largo.'));
  assert.ok(detail.execution.finishedAt, 'the interrupted execution lost its real terminal timestamp');
  assert.ok(detail.conversation.responses.length <= 1, 'an interrupted execution invented final responses');
  const indexPath = join(instance.root, 'webapp-data', 'executions.json');
  const indexText = await readFile(indexPath, 'utf8');
  assert.ok(indexText.includes('"stopRequested": true'), 'the stop request was not persisted as metadata');
  assert.ok(!indexText.includes('Encargo raíz largo.'), 'the index persisted stop content out of the capture');

  assert.equal((await stopCall(app, id)).status, 409);
  assert.equal((await stopCall(app, id)).body.error, 'execution-terminal');
  const next = await createExecution(app, 'detencion-despues', 'Encargo tras liberar la detención.');
  assert.equal(next.status, 201, 'a confirmed and reconciled stop did not release the project');
});

test('un fallo público del registrador sin fila de captura nunca libera el proyecto', { timeout: 300000 }, async t => {
  const instance = await fixture(t, { simulation: true });
  const { app } = await launchWebapp(t, instance);
  const created = await createExecution(app, 'fallo-publico', 'Encargo corto antes del fallo público.');
  assert.equal(created.status, 201);
  const id = created.body.execution.id;
  const root = await eventually(async () => (await executionDetail(app, id)).body.execution.sessionID,
    'root session was not confirmed');
  await instance.api(`/api/session/${root}`, { metadata: { evagenticRecorder: {
    status: 'failed', reason: 'synthetic-public-failure', reviewRequired: true, pilotReady: false,
    notice: 'Revisar antes de volver a ejecutar.', interruption: { requested: true, result: 'accepted', stop: 'confirmed' } } } }, 'PATCH');
  await instance.api(`/api/experimental/session/${root}/wait`, {});
  const rows = await eventually(async () => {
    const all = await records(instance.captureDirectory);
    return all.some(row => row.sessionID === root && row.type === 'session.execution.succeeded') && all;
  }, 'the execution did not reach a terminal capture phase');
  assert.ok(!rows.some(row => row.type === 'recorder.failed'), 'the failure was recorded in the capture');
  for (let index = 0; index < 3; index++) {
    const body = (await executionDetail(app, id)).body;
    assert.equal(body.recorder.status, 'failed');
    assert.equal(body.recorder.reviewRequired, true);
    assert.ok(!['interrupted', 'succeeded', 'failed'].includes(body.execution.status),
      `a public recorder failure closed the execution as ${body.execution.status}`);
  }
  assert.notEqual((await createExecution(app, 'fallo-publico-otro', 'No debe lanzarse.')).status, 201,
    'a public recorder failure released the project');
});
test('la detención sin sesión confirmada no interrumpe nada y lo dice', { timeout: 90000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'webapp-stop-'));
  const projectDirectory = join(root, 'project');
  await mkdir(projectDirectory, { recursive: true });
  const socket = net.createServer(client => client.destroy());
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => socket.close(resolve)));
  const deadPort = socket.address().port;
  const configPath = join(root, 'webapp.local.json');
  await writeFile(configPath, JSON.stringify({ version: 1,
    opencodeURL: `http://127.0.0.1:${deadPort}`, opencodePassword: 'synthetic-opencode-password',
    projectDirectory, captureDirectory: join(root, 'captures'), dataDirectory: join(root, 'data') }));
  const app = await startApp({ configPath });
  t.after(() => app.close());
  const created = await createExecution(app, 'detencion-sin-sesion', 'Encargo sintético.');
  assert.equal(created.status, 201);
  await eventually(async () => (await executionDetail(app, created.body.execution.id))
    .body.execution.sessionID === null, 'the execution did not stay without a session');
  const stop = await stopCall(app, created.body.execution.id);
  assert.equal(stop.status, 409);
  assert.equal(stop.body.error, 'session-not-confirmed');
  const indexText = await readFile(join(root, 'data', 'executions.json'), 'utf8');
  assert.ok(!indexText.includes('stopRequested'), 'a rejected stop request persisted stop metadata');
  assert.equal((await createExecution(app, 'detencion-sin-sesion', 'Encargo repetido.')).status, 200);
  assert.equal((await createExecution(app, 'detencion-distinta', 'Encargo distinto.')).status, 409,
    'a stop without a confirmed session must not release the project');
});

const runReader = (instance, sessionID, mode) => execFileSync(process.execPath,
  [fileURLToPath(new URL('../scripts/inspect.mjs', import.meta.url)), instance.captureDirectory, sessionID, mode],
  { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map(JSON.parse);

const traceOf = (app, executionId, sessionID) => appFetch(app,
  `/api/executions/${executionId}/trace${sessionID ? `?session=${sessionID}` : ''}`);

const deliverablesOf = (app, executionId, sessionID) => appFetch(app,
  `/api/executions/${executionId}/deliverables${sessionID ? `?session=${sessionID}` : ''}`);

test('la traza expone árbol, intervalos y herramientas de la delegación anidada sin mezclar ejecuciones',
  { timeout: 480000 }, async t => {
    const instance = await fixture(t, { simulation: true, modelCost: { input: 1, output: 2 },
      config: { secrets: ['synthetic-secret-42'] },
      serverConfig: { experimental: { subagent_depth: 3 }, agents: { 'synthetic-branch': { mode: 'all',
        description: 'Synthetic branching agent',
        permissions: [{ action: 'subagent', resource: 'synthetic-branch', effect: 'allow' }] } } } });
    const { app } = await launchWebapp(t, instance);
    const created = await createExecution(app, 'traza-arbol', 'Encargo delegado anidado. SYNTHETIC_TREE_ROOT');
    assert.equal(created.status, 201);
    const executionId = created.body.execution.id;
    const completed = await eventually(async () => {
      const body = (await executionDetail(app, executionId)).body;
      return body.execution.sessionID && body.execution.status === 'succeeded' ? body : undefined;
    }, 'the delegated execution did not finish', 300000);
    const root = completed.execution.sessionID;

    const tree = await eventually(async () => {
      const body = (await traceOf(app, executionId)).body;
      return body?.readable === true && body.tree?.nodes?.length === 4 ? body : undefined;
    }, 'the trace did not expose the four delegated sessions', 120000);
    const readerRows = runReader(instance, root, '--tree');
    const readerSessions = [...new Set(readerRows.map(row => row.sessionID).filter(Boolean))];
    assert.deepEqual(new Set(tree.tree.sessionIDs), new Set(readerSessions),
      'the trace tree diverged from the independent reader');
    assert.deepEqual(new Set(tree.tree.sessionIDs), new Set(completed.capture.scope.sessionIDs));
    const nodes = new Map(tree.tree.nodes.map(node => [node.sessionID, node]));
    assert.equal(nodes.get(root).relation, 'view-root');
    assert.ok(!nodes.get(root).delegations.length, 'an external parent was turned into a delegation link');
    const children = [...nodes.values()].filter(node => node.observedParents.includes(root));
    assert.equal(children.length, 2, 'the root did not expose both concurrent branches');
    assert.ok(children.every(node => node.agentIDs.includes('synthetic-branch')));
    assert.ok(children.every(node => node.delegations.length === 1
      && node.delegations[0].parentSessionID === root), 'a child lacked its observed delegation call');
    assert.ok(new Set(children.map(node => node.delegations[0].callID))
      .has('call_synthetic_delegate_0'), 'the delegation call identity was lost');
    const grandchild = [...nodes.values()].find(node => !node.isViewRoot
      && node.observedParents.length === 1 && !node.observedParents.includes(root));
    assert.ok(grandchild, 'the nested grandchild was not represented');
    assert.equal(grandchild.relation, 'delegation-call-observed');
    assert.equal(grandchild.delegations[0].callID, 'call_synthetic_delegate_0');

    const intervals = tree.timeline.intervals;
    assert.deepEqual(new Set(intervals.map(interval => interval.sessionID)),
      new Set(tree.tree.sessionIDs), 'the sessions with intervals diverged from the tree');
    const siblings = intervals.filter(interval => children
      .some(child => child.sessionID === interval.sessionID));
    assert.equal(new Set(siblings.map(interval => interval.sessionID)).size, 2,
      'both concurrent branches must expose intervals');
    const firstRound = sessionID => siblings.filter(interval => interval.sessionID === sessionID)
      .sort((a, b) => a.startedAt - b.startedAt)[0];
    const [firstSibling, secondSibling] = children.map(child => firstRound(child.sessionID));
    assert.ok(firstSibling.startedAt < secondSibling.endedAt
      && secondSibling.startedAt < firstSibling.endedAt,
      'sibling intervals did not overlap');
    assert.ok(intervals.every(interval => interval.durationSource === 'opencode.event.sourceTime'));
    assert.ok(intervals.every(interval => interval.evidence.length >= 2
      && interval.intervalRef?.captureID));

    const attempts = tree.tools.attempts;
    assert.equal(attempts.length, 2, 'the root tool attempts were not exposed');
    assert.ok(attempts.every(attempt => attempt.sessionID === root && attempt.outcome === 'success'));
    assert.deepEqual(new Set(attempts.map(attempt => attempt.callID)),
      new Set(['call_synthetic_delegate_0', 'call_synthetic_delegate_1']));
    assert.ok(attempts.every(attempt => attempt.consumption === null && attempt.retryOf === null
      && attempt.operationID === null));
    assert.ok(attempts.every(attempt => attempt.evidence.length >= 2
      && attempt.evidence.some(ref => ref.type === 'session.tool.input.started')));

    assert.deepEqual(new Set(tree.metrics.steps.map(step => step.sessionID)),
      new Set(tree.tree.sessionIDs), 'model steps did not cover the observed tree');
    assert.ok(tree.metrics.steps.length >= 4);
    assert.ok(tree.metrics.steps.every(step => step.executionID === null
      && step.tokens.providerReported === null
      && (step.tokens.basis === undefined || step.tokens.basis === 'runtime-normalized-unverified')));
    assert.ok(tree.metrics.steps.every(step => ['observed', 'unknown'].includes(step.tokens.status)
      && ['estimated', 'unknown'].includes(step.costUSD.status)));
    assert.equal(tree.metrics.coverage.flowElapsedMs, null);
    assert.ok(tree.metrics.coverage.omissions.includes('no-concurrent-duration-sum'));
    assert.equal(tree.captureDiagnostics.readiness, 'not-assessed');
    assert.deepEqual(new Set(tree.captureDiagnostics.sessions), new Set(tree.tree.sessionIDs));
    assert.ok(!JSON.stringify(tree).includes('synthetic-secret-42'), 'the trace leaked a secret');

    const branchSessionID = grandchild.observedParents[0];
    const scoped = await eventually(async () => {
      const body = (await traceOf(app, executionId, branchSessionID)).body;
      return body?.readable === true && body.selectedSessionID === branchSessionID
        && body.tree?.nodes?.length === 2 ? body : undefined;
    }, 'the sub-execution trace did not scope to its subtree', 120000);
    assert.deepEqual(new Set(scoped.tree.sessionIDs), new Set([branchSessionID, grandchild.sessionID]));
    assert.ok(scoped.timeline.intervals.every(interval =>
      [branchSessionID, grandchild.sessionID].includes(interval.sessionID)),
      'the scoped timeline mixed other executions or branches');
    assert.equal(scoped.tools.attempts.length, 1, 'the branch attempts were not exposed by session');
    assert.equal(scoped.tools.attempts[0].sessionID, branchSessionID);
    assert.equal(scoped.captureDiagnostics.sessions.length, 2);

    const foreign = (await instance.api('/api/session', { location: { directory: instance.projects[0] } })).data;
    await instance.api(`/api/session/${foreign.id}/prompt`, { text: 'Sesión ajena a la ejecución.' });
    const rejected = await traceOf(app, executionId, foreign.id);
    assert.equal(rejected.status, 404);
    assert.equal(rejected.body.error, 'session-not-in-execution');
    assert.equal((await traceOf(app, 'urn:not-an-execution')).status, 404);

    const second = await createExecution(app, 'traza-segunda', 'Encargo corto tras el árbol.');
    assert.equal(second.status, 201, 'a finished execution did not release the project');
    const secondExecutionId = second.body.execution.id;
    const secondRoot = await eventually(async () => (await executionDetail(app, secondExecutionId))
      .body.execution.sessionID, 'the second execution did not confirm its session');
    const secondTrace = await eventually(async () => {
      const body = (await traceOf(app, secondExecutionId)).body;
      return body?.readable === true && body.tree?.nodes?.length === 1 ? body : undefined;
    }, 'the second execution did not expose its single-session tree', 120000);
    assert.ok(!secondTrace.tree.sessionIDs.includes(root),
      'the trace of the second execution mixed the first tree');
    assert.ok(!JSON.stringify(secondTrace.timeline.intervals).includes(root),
      'the timeline of the second execution mixed the first tree');
    const firstAgain = (await traceOf(app, executionId)).body;
    assert.ok(firstAgain.tree.sessionIDs.includes(root));
    assert.ok(!firstAgain.tree.sessionIDs.includes(secondRoot),
      'the trace of the first execution mixed a later execution');
  });

test('el coste estimado y los tokens por modelo cuadran con el lector independiente',
  { timeout: 480000 }, async t => {
    const instance = await fixture(t, { simulation: true,
      modelCost: { input: 1, output: 2 }, secondaryModel: { input: 3, output: 5 },
      config: { secrets: ['synthetic-secret-42'] },
      serverConfig: { experimental: { subagent_depth: 3 }, agents: { 'synthetic-branch': { mode: 'all',
        model: 'synthetic/secondary', description: 'Synthetic branching agent',
        permissions: [{ action: 'subagent', resource: 'synthetic-branch', effect: 'allow' }] } } } });
    const { app } = await launchWebapp(t, instance);
    const created = await createExecution(app, 'coste-por-modelo', 'Encargo con dos modelos. SYNTHETIC_USAGE_TREE');
    assert.equal(created.status, 201);
    const executionId = created.body.execution.id;
    const completed = await eventually(async () => {
      const body = (await executionDetail(app, executionId)).body;
      return body.execution.sessionID && body.execution.status === 'succeeded' ? body : undefined;
    }, 'the two-model execution did not finish', 300000);
    const root = completed.execution.sessionID;

    const trace = await eventually(async () => {
      const body = (await traceOf(app, executionId)).body;
      return body?.readable === true && body.metrics?.steps?.length >= 3 ? body : undefined;
    }, 'the trace did not expose the model steps of the two models', 120000);
    const readerRows = runReader(instance, root, '--metrics');
    const readerSteps = readerRows.filter(row => row.type === 'diagnostic.model-step');
    assert.equal(trace.metrics.steps.length, readerSteps.length,
      'the published steps diverged from the independent reader');

    const emptyTokens = () => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
    const addTokens = (sum, value) => {
      sum.input += value.input;
      sum.output += value.output;
      sum.reasoning += value.reasoning;
      sum.cache.read += value.cache.read;
      sum.cache.write += value.cache.write;
    };
    const expected = new Map();
    for (const step of readerSteps) {
      const model = step.model.value;
      const key = model === null ? null : `${model.providerID}/${model.id}`;
      if (!expected.has(key)) expected.set(key, { model, steps: 0, tokens: null, costUSD: null,
        tokenSteps: 0, costSteps: 0 });
      const group = expected.get(key);
      group.steps++;
      if (step.tokens.value !== null) {
        group.tokens ??= emptyTokens();
        addTokens(group.tokens, step.tokens.value);
        group.tokenSteps++;
      }
      if (step.costUSD.value !== null) {
        group.costUSD = (group.costUSD ?? 0) + step.costUSD.value;
        group.costSteps++;
      }
    }

    const groups = trace.metrics.models;
    assert.equal(groups.length, expected.size, 'the model groups diverged from the reader grouping');
    const sortedKnown = groups.filter(group => group.model !== null)
      .map(group => `${group.model.providerID}/${group.model.id}`);
    assert.deepEqual(sortedKnown, [...sortedKnown].sort(),
      'known models must be sorted and the unknown model kept apart');
    const totalSteps = readerSteps.length;
    assert.equal(groups.reduce((sum, group) => sum + group.steps.length, 0), totalSteps,
      'the model groups lost or duplicated steps');
    for (const group of groups) {
      const key = group.model === null ? null : `${group.model.providerID}/${group.model.id}`;
      const reference = expected.get(key);
      assert.ok(reference, `the webapp published an unexpected model group: ${key}`);
      assert.deepEqual(group.model, reference.model);
      assert.equal(group.steps.length, reference.steps);
      assert.equal(group.tokens.contributingSteps, reference.tokenSteps);
      assert.equal(group.tokens.unknownSteps + group.tokens.contributingSteps + group.ambiguousSteps,
        reference.steps);
      assert.equal(group.costUSD.unknownSteps + group.costUSD.contributingSteps + group.ambiguousSteps,
        reference.steps);
      if (reference.tokens === null) assert.equal(group.tokens.value, null);
      else assert.deepEqual(group.tokens.value, reference.tokens);
      if (reference.costUSD === null) assert.equal(group.costUSD.value, null);
      else assert.ok(Math.abs(group.costUSD.value - reference.costUSD) < 1e-12,
        `the aggregated cost of ${key} diverged from the reader`);
      assert.equal(group.costUSD.contributingSteps, reference.costSteps);
      for (const step of group.steps) {
        assert.ok(step.index >= 0 && step.index < trace.metrics.steps.length,
          `a model group referenced an unknown step index: ${step.index}`);
        assert.equal(trace.metrics.steps[step.index].sessionID, step.sessionID);
        assert.equal(trace.metrics.steps[step.index].outcome, step.outcome);
      }
    }

    const models = new Map(groups.map(group => [group.model?.id ?? null, group]));
    const primary = models.get('synthetic');
    const secondary = models.get('secondary');
    assert.ok(primary && primary.tokens.value && primary.tokens.value.input > 0
      && primary.costUSD.value !== null && primary.costUSD.value > 0,
      'the default model did not expose observed tokens and cost');
    assert.ok(secondary && secondary.tokens.value && secondary.tokens.value.input > 0
      && secondary.costUSD.value !== null && secondary.costUSD.value > 0,
      'the secondary model did not expose observed tokens and cost');
  });

test('la proyección backend por modelo separa desconocido, ambiguo, fallido, ausente vs cero, exclusiones y reencuadre',
  { timeout: 60000 }, async t => {
    const temporary = process.env.OPENCODE_TEST_TMP ?? (process.platform === 'win32'
      ? join(process.env.LOCALAPPDATA, 'Temp/opencode') : tmpdir());
    const root = await mkdtemp(join(temporary, 'webapp-models-projection-'));
    const projectDirectory = join(root, 'project');
    const captureDirectory = join(root, 'captures');
    const dataDirectory = join(root, 'data');
    await Promise.all([
      mkdir(projectDirectory, { recursive: true }),
      mkdir(captureDirectory, { recursive: true }),
      mkdir(dataDirectory, { recursive: true }),
    ]);
    const captureID = '11111111-2222-4333-8444-555555555555';
    const rootSessionID = 'ses_root_proj';
    const childSessionID = 'ses_child_proj';
    const otherSessionID = 'ses_other_proj';
    const executionID = 'exec-models-projection';
    let arrival = 0;
    let clock = 1700000000000;
    const tok = (input, output, reasoning = 0, read = 0, write = 0) => ({ input, output,
      reasoning, cache: { read, write } });
    const rows = [{
      schemaVersion: 1, captureID, arrival: ++arrival, observedAt: clock, type: 'recorder.ready',
      runtimeVersion: '2.1.2', sdkVersion: '2.1.2',
      coverage: { replay: false, content: [], excluded: [], executionID: 'not-exposed',
        ordering: 'arrival-is-not-causality' },
    }];
    const eventRow = (sessionID, messageID, type, extra = {}) => {
      clock += 10;
      const row = {
        schemaVersion: 1, captureID, arrival: ++arrival, observedAt: clock, type,
        source: 'opencode.event', eventID: `evt_${arrival}`, sourceTime: clock,
        sourceSequence: arrival, sourceVersion: 1, sourceAggregateID: sessionID,
        projectID: 'prj_synth', sessionID, executionID: null, messageID, ordinal: 0,
        content: null, status: 'captured', omissions: [], redactions: [],
        ...extra,
      };
      rows.push(row);
    };
    const stepStarted = (sessionID, messageID, model, extra = {}) => eventRow(sessionID, messageID,
      'session.step.started', {
        measurement: { kind: 'model-step', phase: 'started', model, startedAt: clock + 10,
          tokens: null, costUSD: null, finish: null, error: null },
        ...extra,
      });
    const stepEnded = (sessionID, messageID, tokens, costUSD, extra = {}) => eventRow(sessionID, messageID,
      'session.step.ended', {
        measurement: { kind: 'model-step', phase: 'ended', model: null, startedAt: null,
          tokens, costUSD, finish: 'stop', error: null },
        ...extra,
      });
    const stepFailed = (sessionID, messageID, tokens, costUSD, extra = {}) => eventRow(sessionID, messageID,
      'session.step.failed', {
        measurement: { kind: 'model-step', phase: 'failed', model: null, startedAt: null,
          tokens, costUSD, finish: null,
          error: { type: 'http-error', message: 'Synthetic step failure', status: 500 } },
        ...extra,
      });
    const deltaRow = (sessionID, messageID) => eventRow(sessionID, messageID, 'session.text.delta', {
      status: 'omitted', measurement: null, content: null, sourceSequence: null, sourceVersion: null,
      sourceAggregateID: null, omissions: ['event-payload-not-captured'],
    });

    const alpha = { providerID: 'synthetic', id: 'alpha' };
    const zeroModel = { providerID: 'synthetic', id: 'zero' };
    const microModel = { providerID: 'synthetic', id: 'micro' };
    const absentModel = { providerID: 'synthetic', id: 'absent' };
    const childModel = { providerID: 'synthetic', id: 'child' };
    const otherModel = { providerID: 'synthetic', id: 'other' };

    stepStarted(rootSessionID, 'msg_alpha_ok', alpha);
    deltaRow(rootSessionID, 'msg_alpha_ok');
    eventRow(rootSessionID, 'msg_alpha_ok', 'session.step.retried', {
      retry: { kind: 'model', attempt: 1, at: clock + 50,
        error: { type: 'rate-limit', message: 'Synthetic retry', status: 429 } },
    });
    stepStarted(rootSessionID, 'msg_alpha_ok', alpha);
    stepEnded(rootSessionID, 'msg_alpha_ok', tok(100, 20, 1, 4, 2), 0.05);

    stepStarted(rootSessionID, 'msg_alpha_fail_both', alpha);
    stepFailed(rootSessionID, 'msg_alpha_fail_both', tok(25, 5), 0.01);

    stepStarted(rootSessionID, 'msg_alpha_fail_tokens', alpha);
    stepFailed(rootSessionID, 'msg_alpha_fail_tokens', tok(12, 3), null);

    stepStarted(rootSessionID, 'msg_alpha_fail_none', alpha);
    stepFailed(rootSessionID, 'msg_alpha_fail_none', null, null);

    stepStarted(rootSessionID, 'msg_alpha_ambig', alpha);
    stepEnded(rootSessionID, 'msg_alpha_ambig', tok(700, 70), 7);
    stepEnded(rootSessionID, 'msg_alpha_ambig', tok(800, 80), 8);

    stepStarted(rootSessionID, 'msg_zero', zeroModel);
    deltaRow(rootSessionID, 'msg_zero');
    deltaRow(rootSessionID, 'msg_zero');
    stepEnded(rootSessionID, 'msg_zero', tok(10, 5), 0);

    stepStarted(rootSessionID, 'msg_micro', microModel);
    stepEnded(rootSessionID, 'msg_micro', tok(4, 1), 4e-7);

    stepStarted(rootSessionID, 'msg_absent', absentModel);

    stepStarted(rootSessionID, 'msg_unknown_conflict', alpha);
    stepStarted(rootSessionID, 'msg_unknown_conflict', zeroModel);
    stepEnded(rootSessionID, 'msg_unknown_conflict', tok(7, 3), 0.001);

    eventRow(rootSessionID, 'msg_unknown_omitted', 'session.step.started', {
      status: 'omitted', measurement: null,
    });
    stepEnded(rootSessionID, 'msg_unknown_omitted', tok(2, 1), 0.0005);

    eventRow(rootSessionID, null, 'session.usage.updated', {
      sourceVersion: null,
      measurement: { kind: 'session-total', phase: 'updated', model: null, startedAt: null,
        tokens: tok(9999, 999), costUSD: 99, finish: null, error: null },
    });
    eventRow(rootSessionID, null, 'session.compaction.ended', {
      measurement: { kind: 'compaction', phase: 'ended', model: null, startedAt: null,
        tokens: tok(500, 50), costUSD: 5, finish: null, error: null },
    });

    const childRelation = { parentSessionID: rootSessionID, agentID: 'synthetic-branch',
      sessionObservedAt: clock, callID: null, toolName: null, childSessionID: null };
    stepStarted(childSessionID, 'msg_child_ok', childModel, childRelation);
    stepEnded(childSessionID, 'msg_child_ok', tok(30, 6), 0.003, childRelation);

    stepStarted(otherSessionID, 'msg_other_ok', otherModel);
    stepEnded(otherSessionID, 'msg_other_ok', tok(400, 40), 4);

    await writeFile(join(captureDirectory, `${captureID}.jsonl`),
      `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
    await writeFile(join(dataDirectory, 'executions.json'), `${JSON.stringify({
      version: 1,
      executions: [{
        id: executionID, requestKey: 'proj-models', project: projectDirectory,
        status: 'succeeded', dispatch: 'admitted', createdAt: clock, dispatchedAt: clock,
        finishedAt: clock, sessionID: rootSessionID, promptMessageID: 'msg_alpha_ok',
        requestedAgent: null, requestedModel: null, requestedCommand: null,
        knownAgent: null, knownAgentSource: null, knownModel: null, knownModelSource: null,
        selectionObservedAt: null, stop: { requested: false, requestedAt: null },
      }],
    })}\n`);
    const configPath = join(root, 'webapp.local.json');
    await writeFile(configPath, JSON.stringify({
      version: 1, opencodeURL: 'http://127.0.0.1:1', opencodePassword: 'synthetic-password',
      projectDirectory, captureDirectory, dataDirectory,
    }));
    const app = await startApp({ configPath });
    t.after(async () => {
      await app.close();
      await rm(root, { recursive: true, force: true });
    });

    const rootTraceRes = await traceOf(app, executionID);
    assert.equal(rootTraceRes.status, 200);
    const rootTrace = rootTraceRes.body;
    assert.equal(rootTrace.readable, true);

    const readerRows = runReader({ captureDirectory }, rootSessionID, '--metrics');
    const readerSteps = readerRows.filter(row => row.type === 'diagnostic.model-step');
    assert.equal(rootTrace.metrics.steps.length, readerSteps.length);
    const zeroStep = rootTrace.metrics.steps.find(step => step.messageID === 'msg_zero');
    const readerZeroStep = readerSteps.find(step => step.messageID === 'msg_zero');
    assert.equal(zeroStep.firstFragmentMs, 10,
      'a single measured dispatch and one accredited fragment yield the interval (dispatch start is at the started event)');
    assert.equal(zeroStep.firstFragmentMs, readerZeroStep.firstFragmentMs);
    assert.equal(zeroStep.firstFragmentAt, readerZeroStep.firstFragmentAt);
    const alphaStep = rootTrace.metrics.steps.find(step => step.messageID === 'msg_alpha_ok');
    const readerAlphaStep = readerSteps.find(step => step.messageID === 'msg_alpha_ok');
    assert.equal(alphaStep.firstFragmentAt, readerAlphaStep.firstFragmentAt);
    assert.equal(alphaStep.firstFragmentMs, null,
      'a fragment between two dispatches does not attribute an unambiguous interval');
    assert.ok(alphaStep.omissions.includes('first-fragment-order-not-established'));
    assert.equal(rootTrace.metrics.measurements.length, 2,
      'session-total and compaction measurements must stay visible outside model aggregates');

    const byKey = new Map(rootTrace.metrics.models
      .map(group => [group.model ? `${group.model.providerID}/${group.model.id}` : null, group]));
    assert.deepEqual([...byKey.keys()], [
      'synthetic/absent', 'synthetic/alpha', 'synthetic/child', 'synthetic/micro', 'synthetic/zero', null,
    ], 'known models must be sorted, unknown last, and unrelated session excluded');

    const alphaGroup = byKey.get('synthetic/alpha');
    assert.equal(alphaGroup.steps.length, 5);
    assert.deepEqual(alphaGroup.tokens, { value: tok(137, 28, 1, 4, 2), contributingSteps: 3, unknownSteps: 1 });
    assert.equal(alphaGroup.costUSD.contributingSteps, 2);
    assert.equal(alphaGroup.costUSD.unknownSteps, 2);
    assert.ok(Math.abs(alphaGroup.costUSD.value - 0.06) < 1e-12);
    assert.equal(alphaGroup.ambiguousSteps, 1);
    assert.equal(alphaGroup.failedWithConsumption, 2);
    const alphaStepRoles = new Map(alphaGroup.steps.map(step => [step.messageID, step]));
    assert.equal(alphaStepRoles.get('msg_alpha_ambig').outcome, 'ambiguous');
    assert.equal(alphaStepRoles.get('msg_alpha_ambig').tokensObserved, false);
    assert.equal(alphaStepRoles.get('msg_alpha_ambig').costObserved, false);
    assert.equal(alphaStepRoles.get('msg_alpha_fail_tokens').outcome, 'failed');
    assert.equal(alphaStepRoles.get('msg_alpha_fail_tokens').tokensObserved, true);
    assert.equal(alphaStepRoles.get('msg_alpha_fail_tokens').costObserved, false);
    assert.equal(alphaStepRoles.get('msg_alpha_fail_none').outcome, 'failed');
    assert.equal(alphaStepRoles.get('msg_alpha_fail_none').tokensObserved, false);
    assert.equal(alphaStepRoles.get('msg_alpha_fail_none').costObserved, false);

    const zeroGroup = byKey.get('synthetic/zero');
    assert.deepEqual(zeroGroup.tokens, { value: tok(10, 5), contributingSteps: 1, unknownSteps: 0 });
    assert.deepEqual(zeroGroup.costUSD, { value: 0, contributingSteps: 1, unknownSteps: 0 });

    const microGroup = byKey.get('synthetic/micro');
    assert.deepEqual(microGroup.tokens, { value: tok(4, 1), contributingSteps: 1, unknownSteps: 0 });
    assert.equal(microGroup.costUSD.value, 4e-7);
    assert.ok(microGroup.costUSD.value > 0 && microGroup.costUSD.value < 5e-7);

    const absentGroup = byKey.get('synthetic/absent');
    assert.deepEqual(absentGroup.tokens, { value: null, contributingSteps: 0, unknownSteps: 1 });
    assert.deepEqual(absentGroup.costUSD, { value: null, contributingSteps: 0, unknownSteps: 1 });
    assert.equal(absentGroup.ambiguousSteps, 0);
    assert.equal(absentGroup.failedWithConsumption, 0);

    const unknownGroup = byKey.get(null);
    assert.equal(unknownGroup.steps.length, 2);
    assert.deepEqual(unknownGroup.tokens, { value: tok(9, 4), contributingSteps: 2, unknownSteps: 0 });
    assert.ok(Math.abs(unknownGroup.costUSD.value - 0.0015) < 1e-12);

    const childTraceRes = await traceOf(app, executionID, childSessionID);
    assert.equal(childTraceRes.status, 200);
    const childTrace = childTraceRes.body;
    const childReaderSteps = runReader({ captureDirectory }, childSessionID, '--metrics')
      .filter(row => row.type === 'diagnostic.model-step');
    assert.equal(childTrace.metrics.steps.length, childReaderSteps.length);
    assert.equal(childTrace.metrics.models.length, 1);
    assert.deepEqual(childTrace.metrics.models[0].model, childModel);
    assert.deepEqual(childTrace.metrics.models[0].tokens, { value: tok(30, 6), contributingSteps: 1, unknownSteps: 0 });
    assert.deepEqual(childTrace.metrics.models[0].costUSD, { value: 0.003, contributingSteps: 1, unknownSteps: 0 });

    const unrelatedRes = await traceOf(app, executionID, otherSessionID);
    assert.equal(unrelatedRes.status, 404);
    assert.equal(unrelatedRes.body.error, 'session-not-in-execution');
  });

test('el contrato por modelo conserva la suma bruta del coste y distingue cero informado, positivo pequeño y ausencia',
  { timeout: 60000 }, async t => {
    const temporary = process.env.OPENCODE_TEST_TMP ?? (process.platform === 'win32'
      ? join(process.env.LOCALAPPDATA, 'Temp/opencode') : tmpdir());
    const root = await mkdtemp(join(temporary, 'webapp-models-contract-'));
    const projectDirectory = join(root, 'project');
    const captureDirectory = join(root, 'captures');
    const dataDirectory = join(root, 'data');
    await Promise.all([
      mkdir(projectDirectory, { recursive: true }),
      mkdir(captureDirectory, { recursive: true }),
      mkdir(dataDirectory, { recursive: true }),
    ]);
    const captureID = '12121212-3434-4545-8666-777777777777';
    const rootSessionID = 'ses_root_contract';
    const executionID = 'exec-models-contract';
    let arrival = 0;
    let clock = 1710000000000;
    const tok = (input, output, reasoning = 0, read = 0, write = 0) => ({ input, output,
      reasoning, cache: { read, write } });
    const rows = [{
      schemaVersion: 1, captureID, arrival: ++arrival, observedAt: clock, type: 'recorder.ready',
      runtimeVersion: '2.1.2', sdkVersion: '2.1.2',
      coverage: { replay: false, content: [], excluded: [], executionID: 'not-exposed',
        ordering: 'arrival-is-not-causality' },
    }];
    const eventRow = (sessionID, messageID, type, extra = {}) => {
      clock += 10;
      const row = {
        schemaVersion: 1, captureID, arrival: ++arrival, observedAt: clock, type,
        source: 'opencode.event', eventID: `evt_${arrival}`, sourceTime: clock,
        sourceSequence: arrival, sourceVersion: 1, sourceAggregateID: sessionID,
        projectID: 'prj_synth', sessionID, executionID: null, messageID, ordinal: 0,
        content: null, status: 'captured', omissions: [], redactions: [],
        ...extra,
      };
      rows.push(row);
    };
    const stepStarted = (sessionID, messageID, model) => eventRow(sessionID, messageID,
      'session.step.started', {
        measurement: { kind: 'model-step', phase: 'started', model, startedAt: clock + 10,
          tokens: null, costUSD: null, finish: null, error: null },
      });
    const stepEnded = (sessionID, messageID, tokens, costUSD) => eventRow(sessionID, messageID,
      'session.step.ended', {
        measurement: { kind: 'model-step', phase: 'ended', model: null, startedAt: null,
          tokens, costUSD, finish: 'stop', error: null },
      });

    const alpha = { providerID: 'synthetic', id: 'alpha' };
    const microModel = { providerID: 'synthetic', id: 'micro' };
    const zeroModel = { providerID: 'synthetic', id: 'zero' };
    const absentModel = { providerID: 'synthetic', id: 'absent' };

    stepStarted(rootSessionID, 'msg_fmt_a1', alpha);
    stepEnded(rootSessionID, 'msg_fmt_a1', tok(10, 2), 0.05);
    stepStarted(rootSessionID, 'msg_fmt_a2', alpha);
    stepEnded(rootSessionID, 'msg_fmt_a2', tok(5, 1), 0.01);
    stepStarted(rootSessionID, 'msg_fmt_micro', microModel);
    stepEnded(rootSessionID, 'msg_fmt_micro', tok(4, 1), 4e-7);
    stepStarted(rootSessionID, 'msg_fmt_zero', zeroModel);
    stepEnded(rootSessionID, 'msg_fmt_zero', tok(3, 1), 0);
    stepStarted(rootSessionID, 'msg_fmt_absent', absentModel);

    await writeFile(join(captureDirectory, `${captureID}.jsonl`),
      `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
    await writeFile(join(dataDirectory, 'executions.json'), `${JSON.stringify({
      version: 1,
      executions: [{
        id: executionID, requestKey: 'proj-models-contract', project: projectDirectory,
        status: 'succeeded', dispatch: 'admitted', createdAt: clock, dispatchedAt: clock,
        finishedAt: clock, sessionID: rootSessionID, promptMessageID: 'msg_fmt_a1',
        requestedAgent: null, requestedModel: null, requestedCommand: null,
        knownAgent: null, knownAgentSource: null, knownModel: null, knownModelSource: null,
        selectionObservedAt: null, stop: { requested: false, requestedAt: null },
      }],
    })}\n`);
    const configPath = join(root, 'webapp.local.json');
    await writeFile(configPath, JSON.stringify({
      version: 1, opencodeURL: 'http://127.0.0.1:1', opencodePassword: 'synthetic-password',
      projectDirectory, captureDirectory, dataDirectory,
    }));
    const app = await startApp({ configPath });
    t.after(async () => {
      await app.close();
      await rm(root, { recursive: true, force: true });
    });

    const traceRes = await traceOf(app, executionID);
    assert.equal(traceRes.status, 200);
    const trace = traceRes.body;
    assert.equal(trace.readable, true);

    const readerRows = runReader({ captureDirectory }, rootSessionID, '--metrics');
    const readerSteps = readerRows.filter(row => row.type === 'diagnostic.model-step');
    assert.equal(trace.metrics.steps.length, readerSteps.length,
      'the published steps diverged from the independent reader');
    for (const messageID of ['msg_fmt_a1', 'msg_fmt_a2', 'msg_fmt_micro', 'msg_fmt_zero']) {
      const published = trace.metrics.steps.find(step => step.messageID === messageID);
      const readerStep = readerSteps.find(step => step.messageID === messageID);
      assert.equal(published.costUSD.value, readerStep.costUSD.value,
        `the original evidence value of ${messageID} must not change`);
      assert.deepEqual(published.tokens.value, readerStep.tokens.value);
    }
    const absentStep = trace.metrics.steps.find(step => step.messageID === 'msg_fmt_absent');
    assert.equal(absentStep.tokens.value, null);
    assert.equal(absentStep.costUSD.value, null);
    assert.ok(absentStep.evidence.length >= 1, 'the original evidence reference of the absent step must stay');

    const byKey = new Map(trace.metrics.models
      .map(group => [group.model ? `${group.model.providerID}/${group.model.id}` : null, group]));
    assert.deepEqual([...byKey.keys()],
      ['synthetic/absent', 'synthetic/alpha', 'synthetic/micro', 'synthetic/zero']);

    const alphaGroup = byKey.get('synthetic/alpha');
    assert.equal(alphaGroup.costUSD.value, 0.05 + 0.01,
      'the aggregate must preserve the raw decimal sum, not a rounded value');
    assert.notEqual(alphaGroup.costUSD.value, 0.06,
      'the contract must not silently absorb the floating-point noise of the sum');
    assert.deepEqual(alphaGroup.tokens.value, tok(15, 3));
    assert.equal(alphaGroup.tokens.contributingSteps, 2);
    assert.equal(alphaGroup.costUSD.contributingSteps, 2);
    assert.equal(alphaGroup.tokens.unknownSteps, 0);
    assert.equal(alphaGroup.costUSD.unknownSteps, 0);
    assert.equal(alphaGroup.ambiguousSteps, 0);
    assert.equal(alphaGroup.failedWithConsumption, 0);
    for (const category of ['input', 'output', 'reasoning']) {
      assert.equal(typeof alphaGroup.tokens.value[category], 'number');
    }
    assert.equal(typeof alphaGroup.tokens.value.cache.read, 'number');
    assert.equal(typeof alphaGroup.tokens.value.cache.write, 'number');

    const microGroup = byKey.get('synthetic/micro');
    assert.equal(microGroup.costUSD.value, 4e-7);
    assert.ok(microGroup.costUSD.value > 0 && microGroup.costUSD.value < 5e-7,
      'a positive cost below 5e-7 must stay a small positive number, never zero nor null');

    const zeroGroup = byKey.get('synthetic/zero');
    assert.equal(zeroGroup.costUSD.value, 0,
      'a reported zero must stay an observed zero, distinct from absence');
    assert.deepEqual(zeroGroup.tokens.value, tok(3, 1));
    assert.equal(zeroGroup.costUSD.contributingSteps, 1);
    assert.equal(zeroGroup.costUSD.unknownSteps, 0);

    const absentGroup = byKey.get('synthetic/absent');
    assert.equal(absentGroup.tokens.value, null,
      'an absent tokens figure must be null, not an object of fabricated zeros');
    assert.equal(absentGroup.costUSD.value, null);
    assert.equal(absentGroup.tokens.contributingSteps, 0);
    assert.equal(absentGroup.tokens.unknownSteps, 1);
    assert.equal(absentGroup.costUSD.contributingSteps, 0);
    assert.equal(absentGroup.costUSD.unknownSteps, 1);
    assert.equal(absentGroup.ambiguousSteps, 0);

    assert.equal(trace.metrics.models
      .reduce((sum, group) => sum + group.steps.length, 0), readerSteps.length,
      'the model groups lost or duplicated steps');
  });

test('la traza mantiene desconocidas una llamada sin desenlace y una relación sin llamada observada',
  { timeout: 480000 }, async t => {
    const instance = await fixture(t, { simulation: true, syntheticTools: true,
      config: { secrets: ['synthetic-secret-42'] } });
    const { app } = await launchWebapp(t, instance);
    const created = await createExecution(app, 'traza-desconocido', 'Encargo retenido. SYNTHETIC_ACTION_HOLD');
    assert.equal(created.status, 201);
    const executionId = created.body.execution.id;
    const root = await eventually(async () => (await executionDetail(app, executionId))
      .body.execution.sessionID, 'root session was not confirmed');

    const openCall = await eventually(async () => {
      const body = (await traceOf(app, executionId)).body;
      return body?.tools?.attempts?.find(attempt => attempt.callID === 'call_synthetic_action') ?? undefined;
    }, 'the open tool call did not surface in the trace', 120000);
    assert.equal(openCall.outcome, 'not-observed');
    assert.equal(openCall.sessionID, root);
    assert.ok(openCall.messageID);
    assert.equal(openCall.consumption, null);
    assert.equal(openCall.retryOf, null);
    assert.equal(openCall.operationID, null);
    assert.deepEqual(openCall.incident, { kind: 'outcome-not-observed', cause: null });
    assert.ok(openCall.evidence.some(ref => ref.type === 'session.tool.input.started'));
    assert.ok(openCall.evidence.some(ref => ref.type === 'session.tool.called'));
    const readerAttempt = runReader(instance, root, '--tools')
      .find(row => row.callID === 'call_synthetic_action');
    assert.equal(readerAttempt.outcome, 'not-observed');
    assert.equal(readerAttempt.startedAt, openCall.startedAt);
    assert.deepEqual(readerAttempt.evidence, openCall.evidence);

    const child = (await instance.api('/api/session', { parentID: root,
      location: { directory: instance.projects[0] } })).data;
    await instance.api(`/api/session/${child.id}/prompt`, { text: 'Hijo observado sin llamada de delegación.' });
    const traced = await eventually(async () => {
      const body = (await traceOf(app, executionId)).body;
      return body?.tree?.nodes?.some(node => node.sessionID === child.id) ? body : undefined;
    }, 'the parent-observed child did not join the tree', 120000);
    const childNode = traced.tree.nodes.find(node => node.sessionID === child.id);
    assert.equal(childNode.relation, 'parent-observed-call-unknown');
    assert.deepEqual(childNode.observedParents, [root]);
    assert.equal(childNode.delegations.length, 0,
      'a creation call was invented for a child without an observed link');
    const rootNode = traced.tree.nodes.find(node => node.sessionID === root);
    assert.equal(rootNode.delegations.length, 0,
      'the open call without outcome was linked to a child session');
    const stillOpen = traced.tools.attempts.find(attempt => attempt.callID === 'call_synthetic_action');
    assert.ok(stillOpen);
    assert.equal(stillOpen.outcome, 'not-observed');
    assert.ok(!JSON.stringify(traced).includes('synthetic-secret-42'), 'the trace leaked a secret');

    const stopped = await stopCall(app, executionId);
    assert.equal(stopped.status, 200);
    await eventually(async () => (await executionDetail(app, executionId)).body.execution.status
      === 'interrupted', 'the stopped execution did not close', 180000);

    const recovered = await createExecution(app, 'traza-recuperado',
      'Encargo con fallo recuperado. SYNTHETIC_ACTION_RECOVERY');
    assert.equal(recovered.status, 201);
    const recoveredTrace = await eventually(async () => {
      const body = (await traceOf(app, recovered.body.execution.id)).body;
      return body?.tools?.attempts?.length === 2 ? body : undefined;
    }, 'the recovered attempts did not surface separately', 120000);
    assert.equal(new Set(recoveredTrace.tools.attempts.map(attempt => attempt.toolName)).size, 1,
      'attempts of the same tool were not expected');
    assert.equal(recoveredTrace.tools.attempts.filter(attempt => attempt.outcome === 'error').length, 1);
    assert.equal(recoveredTrace.tools.attempts.filter(attempt => attempt.outcome === 'success').length, 1);
    assert.ok(recoveredTrace.tools.attempts.every(attempt => attempt.retryOf === null
      && attempt.operationID === null && attempt.consumption === null),
      'retries were grouped by name or arguments instead of observed links');
    assert.equal(recoveredTrace.tools.attempts.filter(attempt => attempt.incident?.kind === 'tool-error').length, 1);
    assert.equal(recoveredTrace.tools.attempts[0].callID, 'call_synthetic_action_1');
    assert.equal(recoveredTrace.tools.attempts[1].callID, 'call_synthetic_action_2');
  });

test('los entregables consultan snapshots por sesión del árbol acreditado sin mezclar ejecuciones',
  { timeout: 480000 }, async t => {
    const instance = await fixture(t, { simulation: true, syntheticDeliverables: true,
      config: { secrets: ['synthetic-deliverable-secret', 'synthetic-secret-42'] },
      serverConfig: { experimental: { subagent_depth: 3 }, agents: { 'synthetic-branch': { mode: 'all',
        description: 'Synthetic branching agent',
        permissions: [{ action: 'subagent', resource: 'synthetic-branch', effect: 'allow' }] } } } });
    const directory = instance.projects[0];
    await mkdir(join(directory, 'directory'));
    await writeFile(join(directory, 'binary.bin'), Buffer.from([0, 255, 1, 2]));
    await writeFile(join(instance.projects[1], 'outside.txt'), 'synthetic-outside-deliverable');
    await symlink(instance.projects[1], join(directory, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    const { app } = await launchWebapp(t, instance);
    const created = await createExecution(app, 'entregables-arbol',
      'Encargo con entregables delegados. SYNTHETIC_DELIVERABLE_TREE');
    assert.equal(created.status, 201);
    const executionId = created.body.execution.id;
    const completed = await eventually(async () => {
      const body = (await executionDetail(app, executionId)).body;
      return body.execution.sessionID && body.execution.status === 'failed' ? body : undefined;
    }, 'the deliverable execution did not fail with partial results', 300000);
    const root = completed.execution.sessionID;
    assert.equal(completed.execution.dispatch, 'admitted');
    assert.equal(completed.capture.scope.sessionIDs.length, 4,
      'the synthetic deliverable tree did not expose root and three children');

    const overview = await eventually(async () => {
      const body = (await deliverablesOf(app, executionId)).body;
      return body?.readable === true && body.sessions?.length === 4 ? body : undefined;
    }, 'the deliverables overview did not gather the known sessions', 120000);
    assert.equal(overview.query.mode, 'known-sessions-explicit');
    assert.deepEqual(overview.query.sessions, completed.capture.scope.sessionIDs);
    const bySession = new Map(overview.sessions.map(group => [group.sessionID, group]));
    const readerDeliverables = sessionID => runReader(instance, sessionID, '--deliverables');
    for (const group of overview.sessions) {
      const reader = readerDeliverables(group.sessionID);
      assert.equal(group.deliverables.length, reader.length,
        `the webapp diverged from the independent reader for ${group.sessionID}`);
      for (const deliverable of group.deliverables) {
        const row = reader.find(reader => reader.sha256 === deliverable.sha256
          || (reader.value?.path === deliverable.value?.path && reader.observationTime === deliverable.observationTime));
        assert.ok(row, `a webapp deliverable of ${group.sessionID} was not backed by the reader`);
      }
    }
    const rootGroup = bySession.get(root);
    assert.equal(rootGroup.isRoot, true);
    assert.equal(rootGroup.deliverables.length, 1);
    const rootDeliverable = rootGroup.deliverables[0];
    assert.equal(rootDeliverable.source, 'opencode.session.tool.content');
    assert.equal(rootDeliverable.value.content, 'Synthetic produced result. [REDACTED]\n[REDACTED]');
    assert.equal(rootDeliverable.value.acquisition, 'post-event-file-read');
    assert.equal(rootDeliverable.value.role, 'output');
    assert.equal(rootDeliverable.value.finality, null);
    assert.equal(rootDeliverable.value.callID, 'call_synthetic_deliverable');
    assert.equal(rootDeliverable.value.path, 'result.txt');
    assert.match(rootDeliverable.sha256, /^[0-9a-f]{64}$/);
    assert.equal(rootDeliverable.hashBasis, 'redacted-json-utf8');
    assert.ok(rootDeliverable.evidence.captureID && rootDeliverable.evidence.arrival >= 1);
    assert.ok(rootDeliverable.omissions.includes('file-read-is-not-runtime-version'));
    assert.equal(rootGroup.responses.length, 0,
      'the failed root must expose an absent response, not a reconstructed one');
    const responded = overview.sessions.find(group => group.responses.length > 0);
    assert.ok(responded && responded.responses.some(item => item.text.includes('[REDACTED].')),
      'no session preserved an authorized filtered response');

    const produceSession = overview.sessions.find(group => group.sessionID !== root
      && group.deliverables.some(item => item.value?.content !== null && item.value?.content !== undefined
        && item.value.content.includes('Synthetic produced result')))?.sessionID;
    assert.ok(produceSession, 'no child session produced a deliverable snapshot');
    const emptySession = overview.sessions.find(group => !group.isRoot
      && group.deliverables.length === 0 && group.responses.length > 0)?.sessionID;
    assert.ok(emptySession, 'no child session with an explicit deliverable absence');
    const limitsGroup = overview.sessions.find(group => group.deliverables.some(item =>
      item.value?.acquisition === 'not-acquired')) ?? undefined;
    assert.ok(limitsGroup, 'no child session exposed not-acquired deliverable references');
    const escape = limitsGroup.deliverables.find(item => item.value?.path === join('escape', 'outside.txt'));
    assert.ok(escape && escape.value.content === null
      && escape.omissions.includes('deliverable-outside-project'), 'the escaping reference was captured or resolved');
    const missing = limitsGroup.deliverables.find(item => item.value?.path === 'missing.txt');
    assert.ok(missing && missing.value.acquisition === 'not-acquired'
      && missing.omissions.includes('deliverable-reference-unavailable'));
    const binary = limitsGroup.deliverables.find(item => item.value?.path === 'binary.bin');
    assert.ok(binary && binary.omissions.includes('deliverable-format-not-supported'));

    const rootOnly = await deliverablesOf(app, executionId, root);
    assert.equal(rootOnly.status, 200);
    assert.equal(rootOnly.body.query.mode, 'selected-session');
    assert.deepEqual(rootOnly.body.query.sessions, [root]);
    assert.equal(rootOnly.body.sessions.length, 1);
    assert.ok(!rootOnly.body.sessions.some(group => group.sessionID === produceSession),
      'a root deliverables query included a descendant');
    const childOnly = await deliverablesOf(app, executionId, limitsGroup.sessionID);
    assert.equal(childOnly.status, 200);
    assert.equal(childOnly.body.sessions.length, 1);
    assert.equal(childOnly.body.sessions[0].sessionID, limitsGroup.sessionID);

    const foreign = (await instance.api('/api/session', { location: { directory } })).data;
    await instance.api(`/api/session/${foreign.id}/prompt`, { text: 'Sesión ajena a la ejecución.' });
    const rejected = await deliverablesOf(app, executionId, foreign.id);
    assert.equal(rejected.status, 404);
    assert.equal(rejected.body.error, 'session-not-in-execution');
    assert.equal((await deliverablesOf(app, 'urn:not-an-execution')).status, 404);

    await writeFile(join(directory, 'result.txt'), 'Synthetic later unobserved revision.');
    const afterChange = await deliverablesOf(app, executionId, root);
    assert.equal(afterChange.body.sessions[0].deliverables[0].value.content,
      'Synthetic produced result. [REDACTED]\n[REDACTED]');
    assert.equal(afterChange.body.sessions[0].deliverables[0].sha256, rootDeliverable.sha256);
    await rm(join(directory, 'result.txt'));
    const afterDelete = await deliverablesOf(app, executionId, root);
    assert.equal(afterDelete.body.sessions[0].deliverables[0].value.content,
      'Synthetic produced result. [REDACTED]\n[REDACTED]');
    assert.equal(afterDelete.body.sessions[0].deliverables[0].sha256, rootDeliverable.sha256);

    const second = await createExecution(app, 'entregables-segunda', 'Encargo corto sin entregables.');
    assert.equal(second.status, 201, 'a failed execution did not release the project');
    const secondExecutionId = second.body.execution.id;
    const secondRoot = await eventually(async () => {
      const body = (await executionDetail(app, secondExecutionId)).body;
      return body.execution.sessionID && body.execution.status === 'succeeded'
        ? body.execution.sessionID : undefined;
    }, 'the second execution did not finish', 300000);
    const secondDeliverables = await eventually(async () => {
      const body = (await deliverablesOf(app, secondExecutionId)).body;
      return body?.readable === true && body.sessions?.length === 1 ? body : undefined;
    }, 'the second execution did not expose its single session', 120000);
    assert.equal(secondDeliverables.query.mode, 'known-sessions-explicit');
    assert.equal(secondDeliverables.sessions[0].deliverables.length, 0,
      'the second execution inherited deliverables from the first tree');
    assert.ok(secondDeliverables.sessions[0].responses.length, 'the second execution lost its response');
    assert.ok(!secondDeliverables.sessions.some(group => group.sessionID === root
      || group.sessionID === produceSession));
    const firstAgain = (await deliverablesOf(app, executionId)).body;
    assert.ok(!firstAgain.sessions.some(group => group.sessionID === secondRoot),
      'the first execution mixed a later execution session');

    const captureBefore = JSON.stringify(await records(instance.captureDirectory));
    await instance.stop();
    const offline = await deliverablesOf(app, executionId);
    assert.equal(offline.status, 200);
    assert.equal(offline.body.readable, true);
    assert.equal(offline.body.sessions.length, 4);
    assert.equal(offline.body.sessions.find(group => group.sessionID === root)
      .deliverables[0].value.content, 'Synthetic produced result. [REDACTED]\n[REDACTED]');
    const reported = JSON.stringify(overview) + JSON.stringify(afterDelete.body)
      + JSON.stringify(secondDeliverables);
    for (const excluded of ['synthetic-deliverable-secret', 'synthetic-deliverable-token',
      'synthetic-outside-deliverable', 'Synthetic later unobserved revision.']) {
      assert.ok(!reported.includes(excluded), excluded);
    }
    assert.equal(JSON.stringify(await records(instance.captureDirectory)), captureBefore,
      'consulting deliverables altered the recorder evidence');
    const indexPath = join(instance.root, 'webapp-data', 'executions.json');
    const storedIndex = await readFile(indexPath, 'utf8');
    for (const excluded of ['synthetic-deliverable-secret', 'synthetic-deliverable-token',
      'result.txt', 'Synthetic produced result.']) {
      assert.ok(!storedIndex.includes(excluded), `the app index persisted deliverable content: ${excluded}`);
    }
  });

test('un adjunto de entrada posterior conserva snapshot con finalidad nula sin alterar el estado y la consulta valida ?session=',
  { timeout: 300000 }, async t => {
    const instance = await fixture(t, { simulation: true, config: { secrets: ['synthetic-deliverable-secret'] } });
    const directory = instance.projects[0];
    const input = join(directory, 'input.txt');
    await writeFile(input, 'Synthetic attached input. synthetic-deliverable-secret');
    const { app } = await launchWebapp(t, instance);
    const created = await createExecution(app, 'entregables-exito', 'Encargo corto sin herramientas.');
    assert.equal(created.status, 201);
    const executionId = created.body.execution.id;
    const completed = await eventually(async () => {
      const body = (await executionDetail(app, executionId)).body;
      return body.execution.sessionID && body.execution.status === 'succeeded' ? body : undefined;
    }, 'the execution did not succeed', 240000);
    const root = completed.execution.sessionID;
    await instance.api(`/api/session/${root}/prompt`, {
      text: 'Synthetic attached input', files: [{ uri: pathToFileURL(input).href }], resume: false });
    const body = await eventually(async () => {
      const read = (await deliverablesOf(app, executionId)).body;
      return read?.readable && read.sessions?.[0]?.deliverables.length ? read : undefined;
    }, 'the attached snapshot was not exposed', 120000);
    assert.equal((await executionDetail(app, executionId)).body.execution.status, 'succeeded');
    const [snapshot] = body.sessions[0].deliverables;
    assert.equal(snapshot.value.role, 'input');
    assert.equal(snapshot.value.finality, null);
    assert.equal(snapshot.value.content, 'Synthetic attached input. [REDACTED]');
    assert.equal(body.sessions[0].readable, true);
    assert.ok(!JSON.stringify(body).includes('synthetic-deliverable-secret'));
    for (const query of ['?session=', '?session=--tree', `?session=${'x'.repeat(201)}`]) {
      const response = await appFetch(app, `/api/executions/${executionId}/deliverables${query}`);
      assert.equal(response.status, query === '?session=--tree' ? 404 : 400, query);
    }
    assert.equal((await appFetch(app, `/api/executions/${executionId}/trace?session=`)).status, 400);
  });

const syntheticRubricFixtureRows = () => ([
  { rubricID: 'refinamiento-historias', version: '2026-10-31', status: 'approved',
    title: 'Rúbrica sintética de refinamiento',
    criteria: [
      { id: 'cobertura', title: 'Cobertura del encargo', weight: 2, mandatory: false },
      { id: 'verificabilidad', title: 'Criterios de aceptación verificables', weight: 1, mandatory: false },
      { id: 'fidelidad', title: 'Fidelidad a las decisiones', weight: 1, mandatory: true },
    ],
    content: 'Contenido sintético de la versión aprobada de la rúbrica.',
    observedAt: 1764000000000 },
  { rubricID: 'refinamiento-historias', version: '2026-11-12', status: 'draft',
    title: 'Rúbrica sintética de refinamiento',
    criteria: [
      { id: 'cobertura', title: 'Cobertura del encargo', weight: 2, mandatory: false },
    ],
    content: 'Contenido sintético del borrador posterior.',
    observedAt: 1764300000000 },
  { rubricID: 'generacion-codigo', version: null,
    title: 'Rúbrica sintética sin versión identificada',
    criteria: [{ id: 'contratos', title: 'Preservación de contratos', weight: 1, mandatory: false }],
    content: null, observedAt: null },
]);

const syntheticEvaluationFixtureRows = executionID => ([
  { evaluationID: 'eval-sintetica-1', executionID, captureID: 'cap-sintetica',
    captureReference: 'captura sintética de la sesión raíz de la ejecución',
    reevaluationOf: null, evaluatedAt: 1764000001000,
    rubric: { rubricID: 'refinamiento-historias', version: '2026-10-31' },
    versions: { component: 'depurador-historias@1', case: 'caso-refinamiento@1',
      rubric: '2026-10-31', evaluator: 'juez-sintetico@1' },
    criteria: [
      { id: 'cobertura', status: 'evaluated', score: 0.9, weight: 2, mandatory: false,
        evidence: ['cap-sintetica · fila 3 (session.text.ended)'] },
      { id: 'verificabilidad', status: 'evaluated', score: 0.5, weight: 1, mandatory: false,
        evidence: ['cap-sintetica · fila 4 (session.text.ended)'] },
      { id: 'fidelidad', status: 'not-evaluable',
        reason: 'sin evidencia suficiente de la decisión aprobada', weight: 1, mandatory: true },
    ],
    score: { value: 0.77, basis: 'criterios-evaluados' },
    coverage: { evaluatedWeight: 3, applicableWeight: 4 },
    acceptance: 'pending' },
  { evaluationID: 'eval-sintetica-2', executionID, captureID: 'cap-sintetica',
    captureReference: 'captura sintética de la sesión raíz de la ejecución',
    reevaluationOf: 'eval-sintetica-1', evaluatedAt: 1764300001000,
    rubric: { rubricID: 'refinamiento-historias', version: '2026-11-12' },
    versions: { component: 'depurador-historias@1', case: 'caso-refinamiento@1',
      rubric: '2026-11-12', evaluator: null },
    criteria: [
      { id: 'cobertura', status: 'evaluated', score: 0.95, weight: 2, mandatory: false,
        evidence: ['cap-sintetica · fila 5 (session.text.ended)'] },
    ],
    score: { value: 0.95, basis: 'criterios-evaluados' },
    coverage: { evaluatedWeight: 1, applicableWeight: 1 },
    acceptance: null },
  { evaluationID: 'eval-sintetica-3', executionID, captureID: 'cap-sintetica',
    captureReference: 'captura sintética de la sesión raíz de la ejecución',
    reevaluationOf: 'eval-sintetica-1', evaluatedAt: 1764600001000,
    rubric: { rubricID: 'refinamiento-historias', version: '2026-12-01' },
    versions: { component: null, case: null, rubric: '2026-12-01', evaluator: null },
    criteria: [], score: null, coverage: null, acceptance: null },
]);

test('las vistas de rúbricas y evaluaciones muestran ausencia real sin fuente de datos', { timeout: 300000 }, async t => {
  const instance = await fixture(t, { simulation: true });
  const { app } = await launchWebapp(t, instance);
  const created = await createExecution(app, 'rLEN-ausencia', 'Encargo sintético del corte de evaluaciones.');
  assert.equal(created.status, 201);
  const executionId = created.body.execution.id;
  await eventually(async () => (await executionDetail(app, executionId))
    .body.execution.status === 'succeeded', 'execution did not succeed', 240000);
  const evaluations = await appFetch(app, `/api/executions/${executionId}/evaluations`);
  assert.equal(evaluations.status, 200);
  assert.equal(evaluations.body.source, 'none');
  assert.deepEqual(evaluations.body.evaluations, []);
  const rubrics = await appFetch(app, '/api/rubrics');
  assert.equal(rubrics.status, 200);
  assert.equal(rubrics.body.source, 'none');
  assert.deepEqual(rubrics.body.rubrics, []);
  assert.equal((await appFetch(app, '/api/executions/sin-existir/evaluations')).status, 404);
  const configPath = join(instance.root, 'webapp.local.json');
  await writeFile(join(instance.root, 'config-prohibida.json'), JSON.stringify({
    version: 1, opencodeURL: instance.url(), opencodePassword: 'synthetic-instance-password',
    projectDirectory: instance.projects[0], captureDirectory: instance.captureDirectory,
    dataDirectory: join(instance.root, 'webapp-data-prohibida'),
    evaluationFixtures: join(instance.root, 'cualquier-directorio'),
  }));
  await assert.rejects(startApp({ configPath: join(instance.root, 'config-prohibida.json') }),
    /unknown keys/);
});

test('el lector de evaluaciones señala anomalías, reevaluaciones dudosas, errores de lectura y tamaño excesivo', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'evaluation-reader-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const write = (file, rows) => writeFile(join(directory, file), rows.map(row => `${JSON.stringify(row)}\n`).join(''));
  const criterion = (id, weight, status, mandatory = false) => ({ id, weight, status, mandatory, score: status === 'evaluated' ? 1 : null });
  await write('rubrics.jsonl', [
    { rubricID: 'r', version: '1', status: 'approved' },
    { rubricID: 'r', version: '1', status: 'draft' },
    { version: '9', status: 'approved' },
  ]);
  await write('evaluations.jsonl', [
    { evaluationID: 'a', executionID: 'x', captureID: 'c1', rubric: { rubricID: 'r', version: '1' },
      criteria: [criterion('k', 2, 'evaluated'), criterion('m', 1, 'not-evaluable', true)],
      coverage: { evaluatedWeight: 2, applicableWeight: 3 }, acceptance: 'accepted' },
    { evaluationID: 'b', executionID: 'x', captureID: 'c2', reevaluationOf: 'a', rubric: { rubricID: 'r', version: '2' },
      criteria: [criterion('k', 2, 'evaluated')], coverage: { evaluatedWeight: 5, applicableWeight: 5 } },
    { evaluationID: 'c', executionID: 'x', captureID: 'c1', reevaluationOf: 'a', rubric: { rubricID: 'r', version: '2' } },
    { evaluationID: 'd', executionID: 'x', captureID: 'c1', reevaluationOf: 'inexistente', rubric: { rubricID: 'r', version: '2' } },
  ]);
  const reader = createEvaluationReader(directory);
  const rubrics = await reader.rubrics();
  assert.equal(rubrics.anomalies.withoutRubricID, 1);
  assert.deepEqual(rubrics.anomalies.duplicateVersions, [{ rubricID: 'r', version: '1' }]);
  assert.equal(rubrics.rubrics[0].versions.length, 2);
  const [a, b, c, d] = (await reader.evaluations('x')).evaluations;
  assert.equal(a.rubric.versionAmbiguous, true);
  assert.equal(a.rubric.status, null);
  assert.equal(a.coverage.evaluatedWeightMatches, true);
  assert.equal(b.coverage.evaluatedWeightMatches, false);
  assert.equal(c.coverage, null);
  assert.equal(b.reevaluation, 'different-capture');
  assert.equal(c.reevaluation, 'same-capture');
  assert.equal(d.reevaluation, 'missing-target');
  assert.equal(a.reevaluation, null);
  assert.equal(b.rubric.versionAvailable, false);

  await writeFile(join(directory, 'rubrics.jsonl'), '{"rubricID": roto\n');
  const degraded = (await reader.evaluations('x')).evaluations;
  assert.equal(degraded[0].rubric.versionAvailable, null);
  assert.ok(degraded[0].rubric.readError);

  await writeFile(join(directory, 'evaluations.jsonl'), 'x'.repeat(1024 * 1024 + 1));
  const oversized = await reader.evaluations('x');
  assert.equal(oversized.state, 'read-error');
  assert.match(oversized.reason, /size limit/);
});

test('las rúbricas y evaluaciones leen fixtures sintéticos de sólo lectura sin mezclar ejecuciones', { timeout: 300000 }, async t => {
  const instance = await fixture(t, { simulation: true });
  const fixturesDirectory = join(instance.root, 'evaluation-fixtures');
  const { app } = await launchWebapp(t, instance, { evaluationFixtures: fixturesDirectory });
  const created = await createExecution(app, 'rLEN-fixtures', 'Encargo sintético del corte de evaluaciones.');
  const executionId = created.body.execution.id;
  await eventually(async () => (await executionDetail(app, executionId))
    .body.execution.status === 'succeeded', 'execution did not succeed', 240000);
  const writeFixtures = async (rubrics, evaluations) => {
    await mkdir(fixturesDirectory, { recursive: true });
    await writeFile(join(fixturesDirectory, 'rubrics.jsonl'),
      rubrics.map(row => `${JSON.stringify(row)}\n`).join(''));
    await writeFile(join(fixturesDirectory, 'evaluations.jsonl'),
      evaluations.map(row => `${JSON.stringify(row)}\n`).join(''));
  };
  await writeFixtures(syntheticRubricFixtureRows(), syntheticEvaluationFixtureRows(executionId));

  const rubrics = (await appFetch(app, '/api/rubrics')).body;
  assert.equal(rubrics.source, 'synthetic-fixtures');
  assert.equal(rubrics.state, 'ready');
  const refinement = rubrics.rubrics.find(rubric => rubric.rubricID === 'refinamiento-historias');
  assert.ok(refinement);
  assert.deepEqual(refinement.versions.map(version => [version.version, version.status]),
    [['2026-10-31', 'approved'], ['2026-11-12', 'draft']]);
  assert.equal(refinement.versions[0].content, 'Contenido sintético de la versión aprobada de la rúbrica.');
  assert.deepEqual(refinement.versions[0].criteria.map(criterion => criterion.id),
    ['cobertura', 'verificabilidad', 'fidelidad']);
  const unidentified = rubrics.rubrics.find(rubric => rubric.rubricID === 'generacion-codigo');
  assert.equal(unidentified.versions[0].version, null);
  assert.equal(unidentified.versions[0].content, null);

  const evaluations = (await appFetch(app, `/api/executions/${executionId}/evaluations`)).body;
  assert.equal(evaluations.source, 'synthetic-fixtures');
  assert.equal(evaluations.state, 'ready');
  assert.deepEqual(evaluations.evaluations.map(evaluation => evaluation.evaluationID),
    ['eval-sintetica-1', 'eval-sintetica-2', 'eval-sintetica-3']);
  const [first, second, third] = evaluations.evaluations;
  assert.equal(first.rubric.rubricID, 'refinamiento-historias');
  assert.equal(first.rubric.version, '2026-10-31');
  assert.equal(first.rubric.status, 'approved');
  assert.equal(first.rubric.versionAvailable, true);
  assert.equal(first.versions.evaluator, 'juez-sintetico@1');
  assert.equal(first.acceptance, 'pending');
  assert.equal(first.score.value, 0.77);
  assert.equal(first.coverage.evaluatedWeight, 3);
  const notEvaluable = first.criteria.find(criterion => criterion.id === 'fidelidad');
  assert.equal(notEvaluable.status, 'not-evaluable');
  assert.equal(notEvaluable.reason, 'sin evidencia suficiente de la decisión aprobada');
  assert.equal(notEvaluable.score, null);
  const covered = first.criteria.find(criterion => criterion.id === 'cobertura');
  assert.equal(covered.score, 0.9);
  assert.deepEqual(covered.evidence, ['cap-sintetica · fila 3 (session.text.ended)']);
  assert.equal(second.reevaluationOf, 'eval-sintetica-1');
  assert.equal(second.rubric.status, 'draft');
  assert.equal(second.acceptance, null);
  assert.equal(second.versions.evaluator, null);
  assert.equal(third.rubric.version, '2026-12-01');
  assert.equal(third.rubric.status, null);
  assert.equal(third.rubric.versionAvailable, false);
  assert.equal(third.score, null);
  assert.equal(third.coverage, null);
  assert.equal(third.versions.component, null);

  const secondExecution = await createExecution(app, 'rLEN-otra', 'Encargo sintético de otra ejecución.');
  const isolated = (await appFetch(app, `/api/executions/${secondExecution.body.execution.id}/evaluations`)).body;
  assert.deepEqual(isolated.evaluations, []);

  await writeFile(join(fixturesDirectory, 'evaluations.jsonl'), '{"evaluationID": roto\n');
  const broken = (await appFetch(app, `/api/executions/${executionId}/evaluations`)).body;
  assert.equal(broken.state, 'read-error');
  assert.equal(broken.evaluations, null);
  assert.ok(broken.reason.includes('no válida') || broken.reason.includes('is not valid JSON') || broken.reason.length > 0);
  const stillReadable = (await appFetch(app, '/api/rubrics')).body;
  assert.equal(stillReadable.state, 'ready');
  await writeFile(join(fixturesDirectory, 'rubrics.jsonl'), '{"rubricID": roto\n');
  const brokenRubrics = (await appFetch(app, '/api/rubrics')).body;
  assert.equal(brokenRubrics.state, 'read-error');
  assert.equal(brokenRubrics.rubrics, null);
});

test('la exportación manual a Phoenix aísla la proyección y no altera la evidencia', { timeout: 420000 }, async t => {
  const instance = await fixture(t, { simulation: true, modelCost: { input: 1, output: 2 },
    config: { secrets: ['synthetic-secret-42'] } });
  const receiver = await startPhoenixReceiver(t, { find: true });
  const plain = await launchWebapp(t, instance);
  const created = await createExecution(plain.app, 'phoenix-54-uno',
    'Encargo sintético de Phoenix. SYNTHETIC_USAGE_A clave synthetic-secret-42.');
  assert.equal(created.status, 201);
  const executionId = created.body.execution.id;
  const promptMessageID = await eventually(async () => {
    const detail = await executionDetail(plain.app, executionId);
    return detail.body.execution.status === 'succeeded' && detail.body.execution.promptMessageID !== null
      ? detail.body.execution.promptMessageID : undefined;
  }, 'phoenix export execution did not complete', 240000);
  const rootSessionID = (await executionDetail(plain.app, executionId)).body.execution.sessionID;
  const disabledExport = await appFetch(plain.app, `/api/executions/${executionId}/phoenix/export`, { method: 'POST' });
  assert.equal(disabledExport.status, 403);
  assert.equal(disabledExport.body.error, 'phoenix-not-enabled');
  const disabledState = await appFetch(plain.app, `/api/executions/${executionId}/phoenix`);
  assert.equal(disabledState.status, 403);
  assert.equal(disabledState.body.error, 'phoenix-not-enabled');
  const dataDirectory = plain.app.config.dataDirectory;
  await plain.app.close();

  await writeFile(join(dataDirectory, 'index-review-required'), 'unclean\n');
  const degraded = await startApp({ configPath: plain.configPath, phoenix: { baseURL: receiver.baseURL,
    syntheticProviders: ['synthetic'], labels: { providers: ['synthetic'], models: ['synthetic/synthetic'] } } });
  const degradedExport = await appFetch(degraded, `/api/executions/${executionId}/phoenix/export`, { method: 'POST' });
  assert.equal(degradedExport.status, 503);
  assert.equal(degradedExport.body.error, 'index-review-required');
  const degradedState = await appFetch(degraded, `/api/executions/${executionId}/phoenix`);
  assert.equal(degradedState.status, 503);
  assert.equal(degradedState.body.error, 'index-review-required');
  assert.equal(receiver.requests.length, 0);
  await degraded.close();
  await rm(join(dataDirectory, 'index-review-required'));

  const app = await startApp({ configPath: plain.configPath, phoenix: { baseURL: receiver.baseURL,
    syntheticProviders: ['synthetic'], labels: { providers: ['synthetic'], models: ['synthetic/synthetic'] } } });
  t.after(() => app.close());

  const journalBefore = JSON.stringify(await records(instance.captureDirectory));
  const trafficBefore = instance.simulationLog().split('\n').filter(Boolean).length;
  receiver.state.find = false;
  const denied = await appFetch(app, `/api/executions/${executionId}/phoenix/export`, { method: 'POST' });
  assert.equal(denied.status, 502);
  assert.equal(denied.body.error, 'export-unconfirmed');
  assert.equal(denied.body.reason, 'trace-not-verified');
  const deniedState = await appFetch(app, `/api/executions/${executionId}/phoenix`);
  assert.equal(deniedState.body.closed, true);
  assert.equal(deniedState.body.query, 'trace-not-verified');
  assert.equal(deniedState.body.trace, null);

  const retried = await appFetch(app, `/api/executions/${executionId}/phoenix/export`, { method: 'POST' });
  assert.equal(retried.status, 502);
  assert.equal(retried.body.error, 'export-unconfirmed');
  assert.equal(retried.body.reason, 'trace-not-verified');

  receiver.state.find = true;
  const sent = await appFetch(app, `/api/executions/${executionId}/phoenix/export`, { method: 'POST' });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.phoenix.delivery, 'already-verified');
  const traceID = sent.body.phoenix.traceID;
  assert.match(traceID, /^[0-9a-f]{32}$/);
  assert.equal(sent.body.phoenix.viewerURL, `${receiver.baseURL}/redirects/traces/${traceID}`);
  const linked = await appFetch(app, `/api/executions/${executionId}/phoenix`);
  assert.equal(linked.body.query, 'verified');
  assert.equal(linked.body.trace.traceID, traceID);
  assert.equal(linked.body.trace.viewerURL, `${receiver.baseURL}/redirects/traces/${traceID}`);

  const exports = receiver.requests.filter(request => request.url === '/v1/traces');
  assert.equal(exports.length, 2);
  assert.equal(exports[0].contentType, 'application/x-protobuf');
  assert.ok(exports[0].raw.equals(exports[1].raw),
    'the retry re-delivered different bytes for the same capture');
  const payload = exports.at(-1).decoded;
  const spans = payload.resourceSpans[0].scopeSpans[0].spans;
  assert.ok(spans.length >= 3);
  for (const span of spans) {
    assert.ok(PHOENIX_SPAN_NAMES.has(span.name), `unexpected span name ${span.name}`);
    assert.equal(span.traceId, traceID);
    assert.match(span.spanId, /^[0-9a-f]{16}$/);
    assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
    for (const attribute of span.attributes) {
      assert.ok(PHOENIX_ALLOWED_ATTRIBUTES.has(attribute.key), `unexpected attribute ${attribute.key}`);
      assert.notEqual(attribute.key, 'llm.token_count.total');
    }
    assert.ok(span.parentSpanId === undefined || /^[0-9a-f]{16}$/.test(span.parentSpanId));
  }
  const sameIdentitySpans = exports.map(request => request.decoded.resourceSpans[0].scopeSpans[0].spans[0].traceId);
  assert.ok(new Set(sameIdentitySpans).size === 1, 'the same execution exported two trace identities');
  const serialized = [
    ...exports.map(request => JSON.stringify(request.decoded)),
    ...exports.map(request => request.raw.toString('latin1')),
    ...receiver.requests.filter(request => request.body).map(request => request.body),
  ].join('\n');
  for (const forbidden of ['synthetic-secret-42', 'Encargo sintético de Phoenix', 'Respuesta autorizada',
    rootSessionID, promptMessageID, 'SYNTHETIC_USAGE_A', instance.root, 'synthetic-header-secret']) {
    assert.ok(!serialized.includes(forbidden), `the exported trace leaked ${forbidden}`);
  }
  const modelSteps = spans.filter(span => span.name === 'model-step');
  const readerSteps = runReader({ captureDirectory: instance.captureDirectory }, rootSessionID, '--metrics')
    .filter(row => row.type === 'diagnostic.model-step' && typeof row.startedAt === 'number'
      && row.startedAt > 0 && typeof row.endedAt === 'number' && row.endedAt >= row.startedAt);
  assert.equal(modelSteps.length, readerSteps.length);
  assert.ok(readerSteps.some(row => typeof row.firstFragmentMs === 'number'),
    'the synthetic execution did not accredit any first-fragment interval');
  const exportedFirstFragments = modelSteps
    .map(span => span.attributes.find(attribute => attribute.key === 'evagentic.time_to_first_fragment_ms')?.value?.intValue ?? null)
    .sort();
  const readerFirstFragments = readerSteps
    .map(row => (typeof row.firstFragmentMs === 'number' ? String(Math.trunc(row.firstFragmentMs)) : null))
    .sort();
  assert.deepEqual(exportedFirstFragments, readerFirstFragments,
    'Phoenix OTLP evagentic.time_to_first_fragment_ms must match reader firstFragmentMs, never providerBodyMs');
  const withModel = modelSteps.filter(span => span.attributes.some(attribute =>
    attribute.key === 'llm.model_name' && attribute.value.stringValue === 'synthetic/synthetic'));
  assert.ok(withModel.length >= 1, 'the minimal trace lost the model identity');
  assert.ok(modelSteps.some(span => span.attributes.some(attribute =>
    attribute.key === 'llm.token_count.prompt')), 'the minimal trace lost normalized tokens');
  assert.ok(modelSteps.some(span => span.attributes.some(attribute =>
    attribute.key === 'evagentic.opencode_cost_estimate_usd')), 'the minimal trace lost the cost estimate');
  assert.ok(modelSteps.some(span => span.attributes.some(attribute =>
    attribute.key === 'evagentic.cost_basis')), 'the cost estimate lost its opencode provenance');

  assert.equal(JSON.stringify(await records(instance.captureDirectory)), journalBefore,
    'the manual export altered the capture journal');
  assert.equal(instance.simulationLog().split('\n').filter(Boolean).length, trafficBefore,
    'the manual export dispatched synthetic traffic');

  await receiver.close();
  const unreachable = await appFetch(app, `/api/executions/${executionId}/phoenix/export`, { method: 'POST' });
  assert.equal(unreachable.status, 502);
  assert.equal(unreachable.body.reason, 'phoenix-unreachable');
  const unreachableState = await appFetch(app, `/api/executions/${executionId}/phoenix`);
  assert.equal(unreachableState.body.query, 'phoenix-unreachable');
  assert.equal(unreachableState.body.trace, null);
  const detail = await executionDetail(app, executionId);
  assert.equal(detail.status, 200);
  assert.ok(detail.body.capture.readable);
  assert.equal(detail.body.conversation.entries[0].text,
    'Encargo sintético de Phoenix. SYNTHETIC_USAGE_A clave [REDACTED].');
  assert.equal(JSON.stringify(await records(instance.captureDirectory)), journalBefore,
    'a broken export altered the capture journal');

  const held = await createExecution(app, 'phoenix-54-held', 'SYNTHETIC_HELD_ADMISSION');
  assert.equal(held.status, 201);
  await eventually(async () => (await executionDetail(app, held.body.execution.id))
    .body.execution.sessionID !== null, 'held execution did not confirm its root session');
  const beforeClosureExport = await appFetch(app,
    `/api/executions/${held.body.execution.id}/phoenix/export`, { method: 'POST' });
  assert.equal(beforeClosureExport.status, 409);
  assert.equal(beforeClosureExport.body.error, 'execution-not-closed');
  const beforeClosureState = await appFetch(app, `/api/executions/${held.body.execution.id}/phoenix`);
  assert.equal(beforeClosureState.status, 200);
  assert.equal(beforeClosureState.body.closed, false);
  assert.equal(beforeClosureState.body.trace, null);
});

test('la exportación manual a Phoenix proyecta evagentic.time_to_first_fragment_ms sólo desde firstFragmentMs acreditado, nunca providerBodyMs ni texto', async t => {
  const temporary = process.env.OPENCODE_TEST_TMP ?? (process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA, 'Temp/opencode') : tmpdir());
  const root = await mkdtemp(join(temporary, 'evagentic-webapp-phoenix-ff-'));
  const captureDirectory = join(root, 'captures');
  const dataDirectory = join(root, 'data');
  const projectDirectory = join(root, 'project');
  await mkdir(captureDirectory, { recursive: true });
  await mkdir(dataDirectory, { recursive: true });
  await mkdir(projectDirectory, { recursive: true });
  const captureID = '00000000-0000-4000-8000-000000000077';
  const rootSessionID = 'ses_phoenix_ff_root';
  const executionID = '00000000-0000-4000-8000-000000000078';
  const model = { providerID: 'synthetic', id: 'synthetic' };
  const tok = (input, output) => ({ input, output, reasoning: 0, cache: { read: 0, write: 0 } });
  let arrival = 0;
  const rows = [];
  const push = (type, messageID, sourceTime, extra = {}) => {
    arrival += 1;
    rows.push({
      schemaVersion: 1, captureID, arrival, observedAt: sourceTime + 5, type,
      source: 'opencode.event', eventID: `evt_${arrival}`, sourceTime,
      sourceSequence: arrival, sourceVersion: 1, sourceAggregateID: rootSessionID,
      projectID: 'prj_synth', sessionID: rootSessionID, executionID: null, messageID, ordinal: 0,
      content: null, status: 'captured', omissions: [], redactions: [],
      ...extra,
    });
  };
  const stepStart = (messageID, startedAt) => push('session.step.started', messageID, startedAt, {
    measurement: { kind: 'model-step', phase: 'started', model, startedAt,
      tokens: null, costUSD: null, finish: null, error: null },
  });
  const stepStream = (messageID, sourceTime) => push('session.step.streamed', messageID, sourceTime, {
    measurement: { kind: 'model-step', phase: 'streamed', model: null, startedAt: null,
      tokens: null, costUSD: null, finish: null, error: null },
  });
  const stepEnd = (messageID, sourceTime, input, output, costUSD) => push('session.step.ended', messageID, sourceTime, {
    measurement: { kind: 'model-step', phase: 'ended', model: null, startedAt: null,
      tokens: tok(input, output), costUSD, finish: 'stop', error: null },
  });
  const delta = (messageID, sourceTime) => push('session.text.delta', messageID, sourceTime, {
    status: 'omitted', sourceSequence: null, sourceVersion: null, sourceAggregateID: null,
    measurement: null, omissions: ['event-payload-not-captured'],
  });

  push('session.execution.started', null, 1700000000900, {
    lifecycle: { phase: 'started', reason: null, error: null, pendingWork: null },
  });
  stepStart('msg_accredited', 1700000001000);
  delta('msg_accredited', 1700000001035);
  stepStream('msg_accredited', 1700000001200);
  push('session.message.created', 'msg_accredited', 1700000001250, {
    content: { role: 'assistant', text: 'synthetic-fragment-canary-text' },
  });
  stepEnd('msg_accredited', 1700000001300, 100, 20, 0.01);

  stepStart('msg_body_only', 1700000002000);
  stepStream('msg_body_only', 1700000002200);
  stepEnd('msg_body_only', 1700000002300, 110, 21, 0.02);

  stepStart('msg_hidden_retry', 1700000003000);
  delta('msg_hidden_retry', 1700000003040);
  push('session.step.retried', 'msg_hidden_retry', 1700000003050, {
    retry: { kind: 'model', attempt: 1, at: 1700000003060,
      error: { type: 'rate-limit', message: 'Synthetic retry', status: 429 } },
  });
  stepStream('msg_hidden_retry', 1700000003200);
  stepEnd('msg_hidden_retry', 1700000003300, 120, 22, 0.03);

  push('session.execution.succeeded', null, 1700000003400, {
    lifecycle: { phase: 'succeeded', reason: null, error: null, pendingWork: null },
  });

  await writeFile(join(captureDirectory, `${captureID}.jsonl`),
    `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
  await writeFile(join(dataDirectory, 'executions.json'), `${JSON.stringify({
    version: 1,
    executions: [{
      id: executionID, requestKey: 'phoenix-ff-offline', project: projectDirectory,
      status: 'succeeded', dispatch: 'admitted', createdAt: 1700000000900, dispatchedAt: 1700000000900,
      finishedAt: 1700000003400, sessionID: rootSessionID, promptMessageID: 'msg_accredited',
      requestedAgent: null, requestedModel: null, requestedCommand: null,
      knownAgent: null, knownAgentSource: null, knownModel: null, knownModelSource: null,
      selectionObservedAt: null, stop: { requested: false, requestedAt: null },
    }],
  })}\n`);
  const configPath = join(root, 'webapp.local.json');
  await writeFile(configPath, JSON.stringify({
    version: 1, opencodeURL: 'http://127.0.0.1:1', opencodePassword: 'synthetic-password',
    projectDirectory, captureDirectory, dataDirectory,
  }));

  const receiver = await startPhoenixReceiver(t, { find: true });
  const app = await startApp({ configPath, phoenix: { baseURL: receiver.baseURL,
    syntheticProviders: ['synthetic'], labels: { providers: ['synthetic'], models: ['synthetic/synthetic'] } } });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  const sent = await appFetch(app, `/api/executions/${executionID}/phoenix/export`, { method: 'POST' });
  assert.equal(sent.status, 200);
  const exports = receiver.requests.filter(request => request.url === '/v1/traces');
  assert.equal(exports.length, 1);
  const spans = exports[0].decoded.resourceSpans[0].scopeSpans[0].spans;
  const modelSpans = spans.filter(span => span.name === 'model-step');

  const readerSteps = runReader({ captureDirectory }, rootSessionID, '--metrics')
    .filter(row => row.type === 'diagnostic.model-step');
  assert.equal(readerSteps.length, 3);
  assert.equal(modelSpans.length, 3);

  const byPromptTokens = Object.fromEntries(modelSpans.map(span => [
    span.attributes.find(attribute => attribute.key === 'llm.token_count.prompt')?.value?.intValue,
    span.attributes.find(attribute => attribute.key === 'evagentic.time_to_first_fragment_ms')?.value?.intValue ?? null,
  ]));
  const readerByInput = Object.fromEntries(readerSteps.map(step => [
    String(step.tokens.value.input),
    step.firstFragmentMs === null ? null : String(Math.trunc(step.firstFragmentMs)),
  ]));
  assert.deepEqual(readerByInput, { 100: '35', 110: null, 120: null });
  assert.deepEqual(byPromptTokens, readerByInput,
    'Phoenix OTLP must export accredited firstFragmentMs (35), never providerBodyMs (200) or ambiguous retries');

  const serialized = [
    JSON.stringify(exports[0].decoded),
    exports[0].raw.toString('latin1'),
    ...receiver.requests.filter(request => request.body).map(request => request.body),
  ].join('\n');
  assert.ok(!serialized.includes('synthetic-fragment-canary-text'),
    'Phoenix export must never include fragment or assistant text');
});

test('las acciones y esperas proyectadas a Phoenix se contrastan con el lector sin contenido', { timeout: 480000 }, async t => {
  const instance = await fixture(t, { simulation: true, syntheticTools: true,
    config: { secrets: ['synthetic-secret-42'] } });
  const receiver = await startPhoenixReceiver(t, { find: true });
  const { app } = await launchWebapp(t, instance, { phoenix: { baseURL: receiver.baseURL,
    syntheticProviders: ['synthetic'], labels: { providers: ['synthetic'], models: ['synthetic/synthetic'],
      tools: ['synthetic_actions_inspect'] } } });
  const exportedSpans = traceID => receiver.requests
    .filter(request => request.url === '/v1/traces' && request.decoded)
    .flatMap(request => request.decoded.resourceSpans)
    .flatMap(resourceSpan => resourceSpan.scopeSpans.flatMap(scopeSpan => scopeSpan.spans))
    .filter(span => span.traceId === traceID);
  const attrValue = (span, key) => span.attributes.find(attribute =>
    attribute.key === key)?.value?.stringValue ?? null;
  const attrInt = (span, key) => Number(span.attributes.find(attribute =>
    attribute.key === key)?.value?.intValue ?? 0);
  const expectedNanos = milliseconds => String(BigInt(Math.round(milliseconds)) * 1000000n);

  const recovered = await createExecution(app, 'phoenix-55-recuperado',
    'Encargo con fallo recuperado. SYNTHETIC_ACTION_RECOVERY');
  assert.equal(recovered.status, 201);
  const recoveredId = recovered.body.execution.id;
  await eventually(async () => (await executionDetail(app, recoveredId)).body.execution.status
    === 'succeeded', 'recovered execution did not close', 300000);
  const recoveredSession = (await executionDetail(app, recoveredId)).body.execution.sessionID;
  const journalBeforeRecovered = JSON.stringify(await records(instance.captureDirectory));
  const sentRecovered = await appFetch(app, `/api/executions/${recoveredId}/phoenix/export`, { method: 'POST' });
  assert.equal(sentRecovered.status, 200);
  assert.equal(JSON.stringify(await records(instance.captureDirectory)), journalBeforeRecovered,
    'the manual export altered the capture journal');
  const recoveredSpans = exportedSpans(sentRecovered.body.phoenix.traceID);
  for (const span of recoveredSpans) {
    assert.ok(PHOENIX_SPAN_NAMES.has(span.name), `unexpected span name ${span.name}`);
    for (const attribute of span.attributes) {
      assert.ok(PHOENIX_ALLOWED_ATTRIBUTES.has(attribute.key), `unexpected attribute ${attribute.key}`);
      assert.notEqual(attribute.key, 'llm.token_count.total');
    }
    assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
  }
  const readerAttempts = runReader(instance, recoveredSession, '--tools')
    .filter(row => row.type === 'diagnostic.tool-attempt');
  const emittedReaderAttempts = readerAttempts.filter(row => row.calledAt !== null && row.endedAt !== null
    && row.endedAt >= row.calledAt);
  const recoveredSessionSpan = recoveredSpans.find(span => span.name === 'session');
  const recoveredAttemptSpans = recoveredSpans.filter(span => span.name === 'tool-attempt');
  assert.equal(recoveredAttemptSpans.length, emittedReaderAttempts.length,
    'Phoenix tool-attempt count did not match emitted reader attempts');
  assert.equal(recoveredSpans.filter(span => span.name === 'wait').length, 0,
    'a chat execution without interactions produced wait spans');
  for (const attempt of emittedReaderAttempts) {
    const span = recoveredAttemptSpans.find(item => item.startTimeUnixNano === expectedNanos(attempt.calledAt)
      && item.endTimeUnixNano === expectedNanos(attempt.endedAt));
    assert.ok(span, 'a reader attempt had no Phoenix tool-attempt span');
    assert.equal(attrValue(span, 'evagentic.outcome'), attempt.outcome);
    assert.equal(span.status.code, attempt.outcome === 'error' ? 2 : attempt.outcome === 'success' ? 1 : 0);
    assert.equal(span.parentSpanId, recoveredSessionSpan.spanId);
    assert.equal(attrValue(span, 'tool.name'), 'synthetic_actions_inspect');
    assert.ok(span.attributes.every(attribute => attribute.key !== 'llm.token_count.prompt'
      && attribute.key !== 'llm.token_count.completion'
      && attribute.key !== 'evagentic.opencode_cost_estimate_usd'),
      'consumption was attributed to a tool attempt');
  }
  assert.equal(readerAttempts.filter(attempt => attempt.outcome === 'error').length, 1);
  assert.equal(readerAttempts.filter(attempt => attempt.outcome === 'success').length, 1);
  assert.equal(attrInt(recoveredSessionSpan, 'evagentic.tool_attempts_error'), 1);
  assert.equal(attrInt(recoveredSessionSpan, 'evagentic.tool_attempts_success'), 1);
  assert.equal(attrInt(recoveredSessionSpan, 'evagentic.tool_attempts_not_observed'), 0,
    'an attempt without observed outcome was counted as a failure in a rate denominator');
  const failure = recoveredAttemptSpans.find(span => attrValue(span, 'evagentic.outcome') === 'error');
  const later = recoveredAttemptSpans.find(span => attrValue(span, 'evagentic.outcome') === 'success');
  assert.ok(failure && later && failure.spanId !== later.spanId,
    'the recovered failure and its later success were projected as one attempt');
  assert.ok(BigInt(failure.startTimeUnixNano) < BigInt(later.startTimeUnixNano));

  const human = await createExecution(app, 'phoenix-55-espera', 'SYNTHETIC_HUMAN');
  assert.equal(human.status, 201);
  const humanId = human.body.execution.id;
  const humanSession = await eventually(async () => {
    const sessionID = (await executionDetail(app, humanId)).body.execution.sessionID;
    return sessionID ?? undefined;
  }, 'human execution did not confirm its root session');
  const rootForm = await pendingInteraction(app, humanId,
    item => item.kind === 'form' && item.sessionID === humanSession);
  const child = (await instance.api('/api/session', { parentID: humanSession,
    location: { directory: instance.projects[0] },
    permissions: [{ action: 'synthetic.approval', resource: '*', effect: 'ask' }] })).data;
  assert.ok(child?.id, 'the child session with an ask-permission rule was not created');
  await instance.api(`/api/session/${child.id}/prompt`, { text: 'SYNTHETIC_HUMAN' });
  const closed = Date.now() + 300000;
  while (Date.now() < closed) {
    const detail = (await executionDetail(app, humanId)).body;
    if (detail.execution.status === 'succeeded') break;
    const pending = detail.interactions?.pending ?? [];
    if (pending.length) {
      const item = pending[0];
      const reply = item.kind === 'permission'
        ? await replyInteraction(app, humanId, { kind: item.kind, sessionID: item.sessionID,
          requestID: item.requestID, decision: 'once' })
        : await replyInteraction(app, humanId, { kind: item.kind, sessionID: item.sessionID,
          requestID: item.requestID,
          answer: { [item.request.fields[0].key]: answerValue(item.request.fields[0]) } });
      assert.equal(reply.status, 200, 'a pending interaction could not be answered');
      continue;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const humanClosed = (await executionDetail(app, humanId)).body;
  assert.equal(humanClosed.execution.status, 'succeeded',
    'the human execution did not close after answering its interactions');
  assert.equal(humanClosed.interactions.pending.length, 0, 'an interaction stayed pending after closure');
  assert.ok(rootForm.requestID, 'the root form was never surfaced');
  const journalBeforeHuman = JSON.stringify(await records(instance.captureDirectory));
  const trafficBeforeHuman = instance.simulationLog().split('\n').filter(Boolean).length;
  const sentHuman = await appFetch(app, `/api/executions/${humanId}/phoenix/export`, { method: 'POST' });
  assert.equal(sentHuman.status, 200);
  assert.equal(JSON.stringify(await records(instance.captureDirectory)), journalBeforeHuman,
    'the manual export altered the capture journal');
  assert.equal(instance.simulationLog().split('\n').filter(Boolean).length, trafficBeforeHuman,
    'the manual export dispatched synthetic traffic');
  const humanSpans = exportedSpans(sentHuman.body.phoenix.traceID);
  const readerWaits = runReader(instance, humanSession, '--metrics')
    .filter(row => row.type === 'diagnostic.wait');
  const emittedReaderWaits = readerWaits.filter(row => row.startedAt !== null
    && Number.isFinite(row.startedAt) && row.startedAt > 0
    && row.endedAt !== null && row.endedAt >= row.startedAt);
  const humanSessionSpans = humanSpans.filter(span => span.name === 'session');
  assert.ok(humanSessionSpans.length >= 2,
    'the delegated child session with the permission was not projected');
  const sessionSpanIds = new Set(humanSessionSpans.map(span => span.spanId));
  const waitSpans = humanSpans.filter(span => span.name === 'wait');
  assert.equal(waitSpans.length, emittedReaderWaits.length,
    'Phoenix wait count did not match reader waits with both ends observed');
  for (const wait of emittedReaderWaits) {
    const span = waitSpans.find(item => item.startTimeUnixNano === expectedNanos(wait.startedAt)
      && item.endTimeUnixNano === expectedNanos(wait.endedAt));
    assert.ok(span, 'a reader wait with both ends observed had no Phoenix span');
    assert.equal(attrValue(span, 'evagentic.wait_kind'), wait.kind);
    assert.equal(attrValue(span, 'evagentic.outcome'), wait.outcome);
    assert.equal(span.status.code, 0, 'a wait was projected as a success or a failure');
    assert.ok(sessionSpanIds.has(span.parentSpanId), 'a wait span was detached from its session');
  }
  assert.ok(waitSpans.some(span => attrValue(span, 'evagentic.wait_kind') === 'form'
    && attrValue(span, 'evagentic.outcome') === 'replied'));
  assert.ok(waitSpans.some(span => attrValue(span, 'evagentic.wait_kind') === 'permission'
    && attrValue(span, 'evagentic.outcome') === 'replied'),
    'the child permission wait did not close with a replied outcome');
  const humanAttempts = runReader(instance, humanSession, '--metrics')
    .filter(row => row.type === 'diagnostic.tool-attempt'
      && row.calledAt !== null && row.endedAt !== null && row.endedAt >= row.calledAt
      && typeof row.messageID === 'string' && row.messageID.length > 0
      && typeof row.callID === 'string' && row.callID.length > 0);
  const humanAttemptSpans = humanSpans.filter(span => span.name === 'tool-attempt');
  assert.equal(humanAttemptSpans.length, humanAttempts.length,
    'Phoenix tool-attempt count did not match emitted tree reader attempts');
  for (const attempt of humanAttempts) {
    const span = humanAttemptSpans.find(item => item.startTimeUnixNano === expectedNanos(attempt.calledAt)
      && item.endTimeUnixNano === expectedNanos(attempt.endedAt));
    assert.ok(span, 'a tree reader attempt had no Phoenix tool-attempt span');
    assert.equal(attrValue(span, 'evagentic.outcome'), attempt.outcome);
  }
  const humanRootTrace = await appFetch(app, `/api/executions/${humanId}/trace`);
  assert.equal(humanRootTrace.status, 200);
  assert.ok(humanRootTrace.body.tools.attempts.every(attempt => attempt.sessionID === humanSession),
    'webapp tools tab scope must remain limited to the selected root session');
  const humanSerialized = humanSpans.map(span => JSON.stringify(span)).join('\n');
  for (const forbidden of ['synthetic-secret-42', 'Synthetic question', 'Synthetic resource',
    'Synthetic result', 'Synthetic failure', 'synthetic-error-token', 'synthetic-output-token',
    'synthetic-input-password', humanSession, child.id]) {
    assert.ok(!humanSerialized.includes(forbidden), `the exported trace leaked ${forbidden}`);
  }
});

test('delegación concurrente, hijo sin llamada acreditada, tools hijos y skills observadas en Phoenix',
  { timeout: 480000 }, async t => {
    const instance = await fixture(t, {
      simulation: true,
      syntheticTools: true,
      syntheticDefinitions: true,
      config: { secrets: ['synthetic-secret-42', 'synthetic-definition-secret'] },
      serverConfig: {
        experimental: { subagent_depth: 3 },
        agents: {
          'synthetic-branch': {
            mode: 'all',
            description: 'Synthetic branching agent',
            permissions: [{ action: 'subagent', resource: 'synthetic-branch', effect: 'allow' }],
          },
        },
      },
    });
    const receiver = await startPhoenixReceiver(t, { find: true });
    const { app } = await launchWebapp(t, instance, {
      phoenix: {
        baseURL: receiver.baseURL,
        syntheticProviders: ['synthetic'],
        labels: {
          providers: ['synthetic'],
          models: ['synthetic/synthetic'],
          tools: ['subagent', 'skill', 'synthetic_actions_inspect'],
          skills: ['transformed', 'unused', 'observed'],
        },
      },
    });
    const created = await createExecution(app, 'phoenix-55-arbol',
      'Encargo delegado concurrente. SYNTHETIC_TREE_ROOT');
    assert.equal(created.status, 201);
    const executionId = created.body.execution.id;
    await eventually(async () => (await executionDetail(app, executionId)).body.execution.status
      === 'succeeded', 'delegated tree execution did not close', 300000);
    const rootSession = (await executionDetail(app, executionId)).body.execution.sessionID;
    const sibling = (await instance.api('/api/session', {
      parentID: rootSession,
      location: { directory: instance.projects[0] },
    })).data;
    assert.ok(sibling?.id, 'sibling child session without delegation call was not created');
    const skillSibling = (await instance.api('/api/session', {
      parentID: rootSession,
      location: { directory: instance.projects[0] },
    })).data;
    assert.ok(skillSibling?.id, 'skill child session without delegation call was not created');
    await instance.api(`/api/session/${sibling.id}/prompt`, { text: 'SYNTHETIC_ACTION_RECOVERY' });
    await instance.api(`/api/session/${skillSibling.id}/prompt`, { text: 'SYNTHETIC_SKILL_LOAD' });
    await Promise.all([
      instance.api(`/api/experimental/session/${sibling.id}/wait`, {}),
      instance.api(`/api/experimental/session/${skillSibling.id}/wait`, {}),
    ]);
    await eventually(async () => {
      const all = await records(instance.captureDirectory);
      return all.some(row => row.sessionID === sibling.id && row.type === 'session.execution.succeeded')
        && all.some(row => row.sessionID === skillSibling.id && row.type === 'session.execution.succeeded')
        && all.some(row => row.sessionID === skillSibling.id && row.skill?.id === 'transformed');
    }, 'sibling child sessions did not finish their tool and skill turns', 180000);

    const journalBefore = JSON.stringify(await records(instance.captureDirectory));
    const trafficBefore = instance.simulationLog().split('\n').filter(Boolean).length;
    const exported = await appFetch(app, `/api/executions/${executionId}/phoenix/export`, { method: 'POST' });
    assert.equal(exported.status, 200);
    assert.equal(exported.body.phoenix.delivery, 'otlp');
    const verified = await appFetch(app, `/api/executions/${executionId}/phoenix`);
    assert.equal(verified.status, 200);
    assert.equal(verified.body.enabled, true);
    assert.equal(verified.body.closed, true);
    assert.equal(verified.body.query, 'verified');
    assert.deepEqual(verified.body.trace, {
      traceID: exported.body.phoenix.traceID,
      viewerURL: exported.body.phoenix.viewerURL,
    });
    const repeated = await appFetch(app, `/api/executions/${executionId}/phoenix/export`, { method: 'POST' });
    assert.equal(repeated.status, 200);
    assert.equal(repeated.body.phoenix.delivery, 'already-verified');
    assert.equal(repeated.body.phoenix.traceID, exported.body.phoenix.traceID);
    assert.equal(repeated.body.phoenix.viewerURL, exported.body.phoenix.viewerURL);
    assert.equal(receiver.requests.filter(request => request.url === '/v1/traces').length, 1,
      'already-verified delegated trace must not re-deliver OTLP');
    assert.equal(JSON.stringify(await records(instance.captureDirectory)), journalBefore);
    assert.equal(instance.simulationLog().split('\n').filter(Boolean).length, trafficBefore);

    const spans = receiver.requests
      .filter(request => request.url === '/v1/traces' && request.decoded)
      .flatMap(request => request.decoded.resourceSpans)
      .flatMap(resourceSpan => resourceSpan.scopeSpans.flatMap(scopeSpan => scopeSpan.spans))
      .filter(span => span.traceId === exported.body.phoenix.traceID);
    const attrString = (span, key) => span.attributes.find(attribute =>
      attribute.key === key)?.value?.stringValue ?? null;
    const attrArray = (span, key) => (span.attributes.find(attribute =>
      attribute.key === key)?.value?.arrayValue?.values ?? []).map(item => item.stringValue);
    const expectedNanos = milliseconds => String(BigInt(Math.round(milliseconds)) * 1000000n);

    for (const span of spans) {
      assert.ok(PHOENIX_SPAN_NAMES.has(span.name), `unexpected span name ${span.name}`);
      for (const attribute of span.attributes) {
        assert.ok(PHOENIX_ALLOWED_ATTRIBUTES.has(attribute.key), `unexpected attribute ${attribute.key}`);
        assert.notEqual(attribute.key, 'llm.token_count.total');
      }
      assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
    }
    const executionSpan = spans.find(span => span.name === 'execution');
    const sessionSpans = spans.filter(span => span.name === 'session');
    const rootSpan = sessionSpans.find(span => attrString(span, 'evagentic.relation') === 'view-root');
    const delegatedSpans = sessionSpans.filter(span =>
      attrString(span, 'evagentic.relation') === 'delegation-call-observed');
    const parentOnlySpans = sessionSpans.filter(span =>
      attrString(span, 'evagentic.relation') === 'parent-observed-call-unknown');
    assert.equal(rootSpan?.parentSpanId, executionSpan.spanId);
    assert.equal(delegatedSpans.length, 3, 'concurrent children and grandchild must be projected');
    const directChildren = delegatedSpans.filter(span => span.parentSpanId === rootSpan.spanId);
    assert.equal(directChildren.length, 2, 'two concurrent delegated children must hang from root');
    const childStarts = directChildren.map(span => BigInt(span.startTimeUnixNano));
    const childEnds = directChildren.map(span => BigInt(span.endTimeUnixNano));
    assert.ok(childStarts.reduce((a, b) => (a > b ? a : b)) < childEnds.reduce((a, b) => (a < b ? a : b)),
      'concurrent delegated children intervals did not overlap');
    assert.ok(delegatedSpans.some(span => directChildren.some(child => child.spanId === span.parentSpanId)),
      'grandchild session must hang from its delegated parent');
    assert.equal(parentOnlySpans.length, 2);
    assert.ok(parentOnlySpans.every(span => span.parentSpanId === undefined),
      'parent-observed-call-unknown must not invent parentSpanId');

    const readerTreeAttempts = runReader(instance, rootSession, '--metrics')
      .filter(row => row.type === 'diagnostic.tool-attempt'
        && row.calledAt !== null && row.endedAt !== null && row.endedAt >= row.calledAt
        && typeof row.messageID === 'string' && row.messageID.length > 0
        && typeof row.callID === 'string' && row.callID.length > 0);
    const attemptSpans = spans.filter(span => span.name === 'tool-attempt');
    assert.equal(attemptSpans.length, readerTreeAttempts.length,
      'exported tool-attempt spans must match --metrics tree attempts');
    const parentOnlyIDs = new Set(parentOnlySpans.map(span => span.spanId));
    const siblingAttempts = attemptSpans.filter(span => parentOnlyIDs.has(span.parentSpanId));
    assert.ok(siblingAttempts.some(span => attrString(span, 'tool.name') === 'synthetic_actions_inspect'
      && attrString(span, 'evagentic.outcome') === 'error'));
    assert.ok(siblingAttempts.some(span => attrString(span, 'tool.name') === 'synthetic_actions_inspect'
      && attrString(span, 'evagentic.outcome') === 'success'));
    assert.ok(attemptSpans.some(span => directChildren.some(child => child.spanId === span.parentSpanId)
      && attrString(span, 'tool.name') === 'subagent'),
    'delegated child subagent tool-attempt must be exported from --metrics');
    for (const attempt of readerTreeAttempts) {
      assert.ok(attemptSpans.some(span => span.startTimeUnixNano === expectedNanos(attempt.calledAt)
        && span.endTimeUnixNano === expectedNanos(attempt.endedAt)
        && attrString(span, 'evagentic.outcome') === attempt.outcome),
      'a tree reader attempt was missing in Phoenix export');
    }

    assert.ok(parentOnlySpans.some(span =>
      JSON.stringify(attrArray(span, 'evagentic.skills_observed')) === JSON.stringify(['transformed'])),
    'observed skill activation must be exported on its session');
    assert.ok(sessionSpans.every(span => !attrArray(span, 'evagentic.skills_observed').includes('unused')
      && !attrArray(span, 'evagentic.skills_observed').includes('observed')),
    'available-not-observed skills must never be exported as skills_observed');

    const webappTrace = await appFetch(app, `/api/executions/${executionId}/trace`);
    assert.equal(webappTrace.status, 200);
    assert.ok(webappTrace.body.tools.attempts.every(attempt => attempt.sessionID === rootSession),
      'webapp trace tools tab must remain scoped to the selected session');

    const serialized = spans.map(span => JSON.stringify(span)).join('\n');
    for (const forbidden of ['synthetic-secret-42', 'synthetic-definition-secret',
      'Transformed observed body', 'Deployed observed body', rootSession, sibling.id, skillSibling.id]) {
      assert.ok(!serialized.includes(forbidden), `delegated trace export leaked ${forbidden}`);
    }
  });
