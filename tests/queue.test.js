import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Queue } from '../src/queue.js';
import { tmpDir } from './helpers.js';

const queueFile = (t) => path.join(tmpDir(t), 'db', 'replays.json');
const replay = (id, status, seconds) => ({ id, status, quadra: 'Q1', pressed_at: new Date(2026, 10, 28, 10, 0, seconds) });

test('persiste e recarrega a fila, restaurando as datas como Date', (t) => {
  const file = queueFile(t);
  const uploadedAt = new Date(2026, 10, 28, 10, 1, 0);
  new Queue(file).save({ ...replay('r1', 'enviado', 0), clip_start: new Date(2026, 10, 28, 9, 59, 30), uploaded_at: uploadedAt });

  const reloaded = new Queue(file).get('r1');
  for (const field of ['pressed_at', 'clip_start', 'uploaded_at']) assert.ok(reloaded[field] instanceof Date, field);
  assert.equal(reloaded.uploaded_at.getTime(), uploadedAt.getTime());
});

test('get devolve uma cópia: alterar o retorno não muda a fila', (t) => {
  const queue = new Queue(queueFile(t));
  queue.save(replay('r1', 'pendente', 0));
  queue.get('r1').status = 'erro';
  assert.equal(queue.get('r1').status, 'pendente');
  assert.equal(queue.get('inexistente'), null);
});

test('list ordena do mais recente para o mais antigo e respeita o limite', (t) => {
  const queue = new Queue(queueFile(t));
  for (const [id, s] of [['a', 1], ['c', 3], ['b', 2]]) queue.save(replay(id, 'pendente', s));
  assert.deepEqual(queue.list().map((r) => r.id), ['c', 'b', 'a']);
  assert.deepEqual(queue.list(2).map((r) => r.id), ['c', 'b']);
});

test('byStatus filtra pelo status', (t) => {
  const queue = new Queue(queueFile(t));
  queue.save(replay('a', 'pendente', 1));
  queue.save(replay('b', 'enviado', 2));
  assert.deepEqual(queue.byStatus('pendente').map((r) => r.id), ['a']);
});

test('prune mantém os 500 resolvidos mais recentes e nunca descarta pendentes', (t) => {
  const queue = new Queue(queueFile(t));
  for (let i = 0; i < 502; i++) queue.items.set(`done-${i}`, replay(`done-${i}`, i % 2 ? 'enviado' : 'erro', i));
  queue.items.set('pendente-antigo', replay('pendente-antigo', 'pendente', -100));
  queue.save(replay('novo', 'pendente', 600));

  assert.equal(queue.byStatus('enviado').length + queue.byStatus('erro').length, 500);
  assert.equal(queue.get('done-0'), null, 'o resolvido mais antigo sai');
  assert.equal(queue.get('done-1'), null);
  assert.ok(queue.get('done-2'));
  assert.ok(queue.get('pendente-antigo'), 'pendentes ficam mesmo sendo antigos');
});
