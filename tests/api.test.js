import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Api, ApiError } from '../src/api.js';
import { tmpDir } from './helpers.js';

const api = () => new Api({ api_url: 'http://api.test', agent_token: 'tok', codigo_arena: 'ARENA-7K3P' });

/** Substitui o fetch global por uma resposta fixa e devolve o mock para inspecionar as chamadas. */
function fakeFetch(t, { status = 200, body = {}, raw } = {}) {
  return t.mock.method(globalThis, 'fetch', async () => new Response(raw ?? JSON.stringify(body), { status }));
}

test('ApiError.permanent: 4xx é definitivo, exceto 408, 409 e 429; 5xx não é', () => {
  for (const status of [400, 401, 403, 404, 410, 422]) assert.equal(new ApiError(status, '').permanent, true, String(status));
  for (const status of [408, 409, 429, 500, 502, 503]) assert.equal(new ApiError(status, '').permanent, false, String(status));
});

test('config() busca a arena pelo código, com o token do agente', async (t) => {
  const fetch = fakeFetch(t, { body: { arena: {}, quadras: [] } });
  await api().config();
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, 'http://api.test/api/agent/arenas/ARENA-7K3P/config');
  assert.equal(options.method, 'GET');
  assert.equal(options.headers.authorization, 'Bearer tok');
  assert.equal(options.headers['content-type'], undefined);
});

test('envia content-type e corpo JSON só quando há corpo', async (t) => {
  const fetch = fakeFetch(t, { body: { id_replay: 'R1' } });
  const pressedAt = new Date('2026-11-28T10:00:00Z');
  await api().createReplay('Q1', pressedAt);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, 'http://api.test/api/agent/replays');
  assert.equal(options.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(options.body), { id_quadra: 'Q1', pressed_at: '2026-11-28T10:00:00.000Z' });
});

test('usa a mensagem do formato padrão de erro do backend', async (t) => {
  fakeFetch(t, { status: 403, body: { error: { code: 'FORBIDDEN', message: 'Recurso pertence a outra arena' } } });
  await assert.rejects(api().config(), (e) => e instanceof ApiError && e.status === 403 && e.message === 'API 403: Recurso pertence a outra arena');
});

test('usa message ou o texto bruto quando o erro não segue o formato padrão', async (t) => {
  fakeFetch(t, { status: 500, body: { message: 'falhou' } });
  await assert.rejects(api().config(), /API 500: falhou/);
  t.mock.restoreAll();
  fakeFetch(t, { status: 502, raw: '<html>Bad Gateway</html>' });
  await assert.rejects(api().config(), /API 502: <html>Bad Gateway<\/html>/);
});

test('falha de rede ou timeout não vira ApiError (é tratada como temporária)', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  });
  await assert.rejects(api().config(), (e) => !(e instanceof ApiError));
});

test('discard limita o motivo a 500 caracteres', async (t) => {
  const fetch = fakeFetch(t);
  await api().discard('R1', 'x'.repeat(800));
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, 'http://api.test/api/agent/replays/R1');
  assert.equal(options.method, 'DELETE');
  assert.equal(JSON.parse(options.body).reason.length, 500);
});

test('put envia o arquivo para a URL pré-assinada e falha com ApiError se ela recusar', async (t) => {
  const file = path.join(tmpDir(t), 'clip.mp4');
  fs.writeFileSync(file, 'video');
  const fetch = fakeFetch(t, { raw: '' });
  await api().put({ url: 'https://r2.test/k', method: 'PUT', headers: { 'Content-Type': 'video/mp4' } }, file);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, 'https://r2.test/k');
  assert.equal(options.headers['Content-Type'], 'video/mp4');
  assert.equal(String(options.body), 'video');
  assert.equal(options.headers.authorization, undefined, 'a URL pré-assinada não recebe o token do agente');

  t.mock.restoreAll();
  fakeFetch(t, { status: 403, raw: 'SignatureDoesNotMatch' });
  await assert.rejects(api().put({ url: 'https://r2.test/k' }, file), (e) => e instanceof ApiError && /upload: SignatureDoesNotMatch/.test(e.message));
});
