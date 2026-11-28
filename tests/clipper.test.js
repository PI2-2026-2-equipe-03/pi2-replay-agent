import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectSegments } from '../src/clipper.js';

const T0 = new Date(2026, 10, 28, 10, 0, 0).getTime();
const SEG_MS = 2000;
const at = (s) => new Date(T0 + s * 1000);
/** Pedaços de 2 s começando nos segundos informados. */
const segs = (from, to) => {
  const list = [];
  for (let s = from; s <= to; s += 2) list.push({ path: `${s}.ts`, start: at(s) });
  return list;
};

test('seleciona os pedaços que cobrem os 30 s anteriores ao clique', () => {
  const { chosen, start } = selectSegments(segs(0, 50), at(10), at(40), SEG_MS);
  assert.equal(chosen[0].path, '8.ts', 'inclui o pedaço que contém o início da janela');
  assert.equal(chosen.at(-1).path, '40.ts', 'inclui o pedaço que contém o clique');
  assert.equal(start.getTime(), at(10).getTime(), 'buffer cheio: o início não muda');
});

test('não inclui pedaços posteriores ao clique', () => {
  const { chosen } = selectSegments(segs(0, 50), at(10), at(40), SEG_MS);
  assert.ok(chosen.every((s) => s.start <= at(40)));
});

test('com o buffer ainda enchendo, adianta o início para o primeiro pedaço', () => {
  const { chosen, start } = selectSegments(segs(20, 50), at(10), at(40), SEG_MS);
  assert.equal(chosen[0].path, '20.ts');
  assert.equal(start.getTime(), at(20).getTime());
});

test('falha quando nenhum pedaço cobre a janela', () => {
  assert.throws(() => selectSegments(segs(42, 50), at(10), at(40), SEG_MS), /nenhum pedaço cobre o intervalo/);
  assert.throws(() => selectSegments([], at(10), at(40), SEG_MS), /nenhum pedaço cobre o intervalo/);
});
