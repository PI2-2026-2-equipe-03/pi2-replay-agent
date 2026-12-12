import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initLog, log } from '../src/log.js';
import { quiet, tmpDir } from './helpers.js';

quiet();

const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

test('grava cada linha com data e hora no agent.log', (t) => {
  const dir = tmpDir(t);
  initLog(dir);
  log('primeira', { quadra: 1 });
  assert.match(read(path.join(dir, 'agent.log')), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} primeira \{"quadra":1\}\n$/);
});

test('rotaciona durante a execução ao passar do tamanho máximo', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'agent.log');
  initLog(dir, { maxBytes: 100 });
  for (let i = 0; i < 5; i++) log(`linha ${i} ${'x'.repeat(30)}`);
  assert.ok(fs.existsSync(file + '.1'), 'o anterior vira agent.log.1');
  assert.ok(fs.statSync(file).size <= 100 + 60, 'o atual recomeça pequeno');
  assert.match(read(file), /linha 4/);
  assert.doesNotMatch(read(file), /linha 0/);
});

test('continua o tamanho do arquivo existente ao iniciar', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'agent.log');
  fs.writeFileSync(file, 'x'.repeat(200));
  initLog(dir, { maxBytes: 100 });
  log('nova');
  assert.equal(read(file + '.1').length, 200);
  assert.match(read(file), /nova/);
});
