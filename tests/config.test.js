import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { tmpDir } from './helpers.js';

const base = { api_url: 'http://localhost:3000', agent_token: 'token', codigo_arena: 'ARENA-7K3P' };

function load(t, data, raw) {
  const file = path.join(tmpDir(t), 'config.json');
  fs.writeFileSync(file, raw ?? JSON.stringify(data));
  return loadConfig(file);
}

test('aceita o codigo_arena válido e remove a barra final do api_url', (t) => {
  const cfg = load(t, { ...base, api_url: 'http://localhost:3000/' });
  assert.equal(cfg.codigo_arena, 'ARENA-7K3P');
  assert.equal(cfg.api_url, 'http://localhost:3000');
});

test('normaliza espaços e minúsculas do codigo_arena', (t) => {
  assert.equal(load(t, { ...base, codigo_arena: '  arena-7k3p ' }).codigo_arena, 'ARENA-7K3P');
});

test('avisa quando o config.json ainda usa id_arena', (t) => {
  const { codigo_arena, ...old } = base;
  assert.throws(() => load(t, { ...old, id_arena: '31000000-0000-0000-0000-000000000001' }), /id_arena foi substituído por codigo_arena/);
});

test('exige api_url, agent_token e codigo_arena', (t) => {
  for (const field of ['api_url', 'agent_token', 'codigo_arena']) {
    assert.throws(() => load(t, { ...base, [field]: '' }), /preencha api_url, agent_token e codigo_arena/, field);
  }
});

test('recusa códigos fora do formato ARENA-XXXX', (t) => {
  for (const code of ['ARENA-0O1I', 'ARENA-7K3', 'ARENA-7K3PX', 'ARENA7K3P', '31000000-0000-0000-0000-000000000001']) {
    assert.throws(() => load(t, { ...base, codigo_arena: code }), /inválido; use o formato ARENA-XXXX/, code);
  }
});

test('aplica os limites mínimos de tempo', (t) => {
  const cfg = load(t, { ...base, segment_seconds: 0, clip_seconds: 1, buffer_seconds: 1, stall_seconds: 1 });
  assert.equal(cfg.segment_seconds, 1);
  assert.equal(cfg.clip_seconds, 5);
  assert.equal(cfg.buffer_seconds, 5 + 4 * 1);
  assert.equal(cfg.stall_seconds, 3);
});

test('o buffer sempre comporta o clipe e uma folga de pedaços', (t) => {
  const cfg = load(t, { ...base, segment_seconds: 2, clip_seconds: 30, buffer_seconds: 10 });
  assert.equal(cfg.buffer_seconds, 38);
});

test('resolve o data_dir em relação à pasta do config.json', (t) => {
  const cfg = load(t, { ...base, data_dir: './dados' });
  assert.equal(cfg.data_dir, path.join(path.dirname(cfg.configPath), 'dados'));
});

test('aceita config.json salvo com BOM pelo Notepad', (t) => {
  assert.equal(load(t, null, '﻿' + JSON.stringify(base)).codigo_arena, 'ARENA-7K3P');
});

test('informa quando o config.json não existe', (t) => {
  assert.throws(() => loadConfig(path.join(tmpDir(t), 'inexistente.json')), /config.json não encontrado/);
});

test('recusa campos numéricos inválidos, indicando qual', (t) => {
  for (const [field, value] of [['clip_seconds', 'abc'], ['segment_seconds', null], ['debounce_seconds', true], ['listen_port', ''], ['stall_seconds', {}]]) {
    assert.throws(() => load(t, { ...base, [field]: value }), new RegExp(`${field} deve ser um número`), field);
  }
});

test('aceita números escritos como texto', (t) => {
  assert.equal(load(t, { ...base, clip_seconds: '20' }).clip_seconds, 20);
});

test('recusa listen_port fora do intervalo de portas', (t) => {
  for (const port of [-1, 70000, 80.5]) {
    assert.throws(() => load(t, { ...base, listen_port: port }), /listen_port deve ser uma porta/, String(port));
  }
});
