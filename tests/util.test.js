import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLimiter, freeBytes } from '../src/util.js';
import { tmpDir, until } from './helpers.js';

/** Tarefa controlada pelo teste: só termina quando `finish` é chamado. */
function deferred() {
  let finish;
  const done = new Promise((resolve) => (finish = resolve));
  return { done, finish };
}

test('createLimiter roda no máximo N tarefas ao mesmo tempo, na ordem de chegada', async () => {
  const run = createLimiter(2);
  const tasks = [deferred(), deferred(), deferred()];
  const started = [];
  const results = tasks.map((d, i) => run(() => (started.push(i), d.done.then(() => i))));
  await until(() => started.length === 2);
  assert.deepEqual(started, [0, 1]);
  assert.deepEqual(run.stats(), { active: 2, waiting: 1 });
  tasks[1].finish();
  await until(() => started.length === 3);
  assert.deepEqual(started, [0, 1, 2]);
  tasks[0].finish();
  tasks[2].finish();
  assert.deepEqual(await Promise.all(results), [0, 1, 2]);
  assert.deepEqual(run.stats(), { active: 0, waiting: 0 });
});

test('createLimiter libera a vaga quando a tarefa falha', async () => {
  const run = createLimiter(1);
  await assert.rejects(run(async () => { throw new Error('falhou'); }), /falhou/);
  await assert.rejects(run(() => { throw new Error('síncrono'); }), /síncrono/);
  assert.equal(await run(async () => 'ok'), 'ok');
});

test('freeBytes mede o disco da pasta e devolve null se não conseguir', (t) => {
  assert.ok(freeBytes(tmpDir(t)) > 0);
  assert.equal(freeBytes('Z:/pasta/que/nao/existe/xyz'), null);
});
