import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../src/server.js';

/** Agente falso: o servidor só depende destes métodos. */
function fakeAgent(overrides = {}) {
  return {
    state: 'ok',
    press: (q) => ({ code: 202, body: { id: 'r1', quadra: q, status: 'processando' } }),
    status: () => ({ estado: 'ok', cameras: [] }),
    replays: () => [{ id: 'r1' }],
    queue: { get: (id) => (id === 'r1' ? { id } : null) },
    dto: (r) => ({ id: r.id, status: 'enviado' }),
    ...overrides,
  };
}

async function serve(t, agent = fakeAgent()) {
  const server = await startServer(agent, 0);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('POST /api/replay repassa o clique ao agente', async (t) => {
  const base = await serve(t);
  const res = await fetch(`${base}/api/replay?quadra=1`, { method: 'POST' });
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { id: 'r1', quadra: '1', status: 'processando' });
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
});

test('POST /api/replay responde 503 enquanto o agente não está pronto', async (t) => {
  const base = await serve(t, fakeAgent({ state: 'aguardando a API' }));
  const res = await fetch(`${base}/api/replay?quadra=1`, { method: 'POST' });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, 'AGENT_NOT_READY');
});

test('/api/replay aceita só POST', async (t) => {
  const base = await serve(t);
  const res = await fetch(`${base}/api/replay?quadra=1`);
  assert.equal(res.status, 405);
  assert.equal((await res.json()).error.code, 'METHOD_NOT_ALLOWED');
});

test('status, lista e detalhe dos replays', async (t) => {
  const base = await serve(t);
  assert.deepEqual(await (await fetch(`${base}/api/status`)).json(), { estado: 'ok', cameras: [] });
  assert.deepEqual(await (await fetch(`${base}/api/replays`)).json(), [{ id: 'r1' }]);
  assert.deepEqual(await (await fetch(`${base}/api/replays/r1`)).json(), { id: 'r1', status: 'enviado' });
  const missing = await fetch(`${base}/api/replays/r2`);
  assert.equal(missing.status, 404);
});

test('serve o painel na raiz e 404 para rotas desconhecidas', async (t) => {
  const base = await serve(t);
  const panel = await fetch(`${base}/`);
  assert.equal(panel.status, 200);
  assert.match(panel.headers.get('content-type'), /text\/html/);
  assert.equal((await fetch(`${base}/nada`)).status, 404);
});

test('erro inesperado no agente vira 500 no formato padrão', async (t) => {
  const base = await serve(t, fakeAgent({ press: () => { throw new Error('quebrou'); } }));
  const res = await fetch(`${base}/api/replay?quadra=1`, { method: 'POST' });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: { code: 'INTERNAL_ERROR', message: 'quebrou' } });
});

test('startServer rejeita com EADDRINUSE quando a porta já está em uso', async (t) => {
  const base = await serve(t);
  const port = Number(new URL(base).port);
  await assert.rejects(startServer(fakeAgent(), port), { code: 'EADDRINUSE' });
});
