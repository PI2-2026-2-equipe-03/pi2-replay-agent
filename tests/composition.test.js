import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ART_DIR, baseFilter, needsArt, parseRatio, resolveComposition, videoRect } from '../src/composition.js';
import { tmpDir } from './helpers.js';

const art = (id) => path.join(ART_DIR, `${id}.png`);
const resolve = (raw) => resolveComposition(raw);
const defaults = { ratio: [16, 9], crop: { x: 0.5, y: 0.5, zoom: 1 }, position: 'centro', art: art('padrao') };

test('câmera sem composição usa 16:9, recorte central sem zoom, posição centro e arte padrao', () => {
  for (const raw of [null, undefined, {}, { proporcao: null, recorte: null, posicao_video: null, arte_fundo: null }]) {
    assert.deepEqual(resolve(raw), { composition: defaults, warnings: [] }, JSON.stringify(raw));
  }
});

test('valores da câmera substituem os padrões', () => {
  const raw = { versao: 3, proporcao: '4:5', recorte: { x: 0.42, y: 0.55, zoom: 1.25 }, posicao_video: 'alto', arte_fundo: 'ondas' };
  assert.deepEqual(resolve(raw), {
    composition: { ratio: [4, 5], crop: { x: 0.42, y: 0.55, zoom: 1.25 }, position: 'alto', art: art('ondas') },
    warnings: [],
  });
});

test('as quatro artes do catálogo existem no repositório', () => {
  for (const id of ['padrao', 'ondas', 'quadra', 'liso']) {
    assert.equal(resolve({ arte_fundo: id }).composition.art, art(id), id);
  }
});

test('parseRatio aceita qualquer L:A positivo e recusa o resto', () => {
  assert.deepEqual(parseRatio('16:9'), [16, 9]);
  assert.deepEqual(parseRatio(' 21:9 '), [21, 9]);
  assert.deepEqual(parseRatio('1.91:1'), [1.91, 1]);
  for (const v of ['0:1', '1:0', '-4:5', 'a:b', '16/9', '16:', '', null, 1.77]) assert.equal(parseRatio(v), null, String(v));
});

test('proporção inválida usa 16:9 e avisa', () => {
  const { composition, warnings } = resolve({ proporcao: 'larga' });
  assert.deepEqual(composition.ratio, [16, 9]);
  assert.deepEqual(warnings, ['proporcao inválido ("larga"); usando 16:9']);
});

test('recorte fora da faixa usa o padrão só no campo inválido', () => {
  const { composition, warnings } = resolve({ recorte: { x: 1.5, y: 0.2, zoom: 9 } });
  assert.deepEqual(composition.crop, { x: 0.5, y: 0.2, zoom: 1 });
  assert.deepEqual(warnings, ['recorte.x inválido (1.5); usando 0.5', 'recorte.zoom inválido (9); usando 1']);
});

test('recorte aceita número em texto e recusa texto vazio ou booleano', () => {
  assert.deepEqual(resolve({ recorte: { x: '0.420', y: '1', zoom: '1.25' } }).composition.crop, { x: 0.42, y: 1, zoom: 1.25 });
  assert.equal(resolve({ recorte: { x: '', y: true } }).warnings.length, 2);
});

test('posição desconhecida usa centro e avisa', () => {
  for (const value of ['baixo', 'toString']) {
    const { composition, warnings } = resolve({ posicao_video: value });
    assert.equal(composition.position, 'centro');
    assert.equal(warnings.length, 1);
  }
});

test('arte desconhecida ou com caminho no id cai na padrao', () => {
  for (const id of ['teco', '../marca-dagua/marca-dagua', 'ondas.png', 7]) {
    const { composition, warnings } = resolve({ arte_fundo: id });
    assert.equal(composition.art, art('padrao'), String(id));
    assert.match(warnings[0], /^arte_fundo inválido/);
  }
});

test('sem nenhum arquivo de arte o fundo é liso', (t) => {
  const dir = tmpDir(t);
  const { composition, warnings } = resolveComposition(null, { dir });
  assert.equal(composition.art, null);
  assert.deepEqual(warnings, ['arte padrao.png não encontrada; usando fundo liso']);
  fs.writeFileSync(path.join(dir, 'padrao.png'), '');
  assert.equal(resolveComposition(null, { dir }).composition.art, path.join(dir, 'padrao.png'));
});

for (const [ratio, centro, alto] of [
  [[9, 16], { x: 0, y: 0, w: 720, h: 1280 }, { x: 0, y: 0, w: 720, h: 1280 }],
  [[4, 5], { x: 0, y: 190, w: 720, h: 900 }, { x: 0, y: 114, w: 720, h: 900 }],
  [[1, 1], { x: 0, y: 280, w: 720, h: 720 }, { x: 0, y: 168, w: 720, h: 720 }],
  [[4, 3], { x: 0, y: 370, w: 720, h: 540 }, { x: 0, y: 222, w: 720, h: 540 }],
  [[16, 9], { x: 0, y: 436, w: 720, h: 406 }, { x: 0, y: 262, w: 720, h: 406 }],
]) {
  test(`videoRect de ${ratio.join(':')} em centro e alto`, () => {
    assert.deepEqual(videoRect(ratio, 'centro'), centro);
    assert.deepEqual(videoRect(ratio, 'alto'), alto);
  });
}

test('videoRect limita pela altura uma proporção mais estreita que 9:16', () => {
  assert.deepEqual(videoRect([1, 2], 'centro'), { x: 40, y: 0, w: 640, h: 1280 });
});

test('só usa a imagem de fundo quando sobra espaço na saída', () => {
  assert.equal(needsArt(defaults), true);
  assert.equal(needsArt({ ...defaults, ratio: [9, 16] }), false);
  assert.equal(needsArt({ ...defaults, art: null }), false);
  assert.match(baseFilter({ ...defaults, art: null }, 1).join(';'), /pad=720:1280:0:436:color=0x0B2A75\[base\]$/);
  assert.match(baseFilter(defaults, 3).join(';'), /\[3:v\]scale=720:1280/);
});

// ---- Região do recorte, conferida com o ffmpeg de verdade ----

const noFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status !== 0 && 'ffmpeg não encontrado no PATH';

/** Aplica só o `crop` da composição num frame iw x ih e devolve [largura, altura, x, y] escolhidos. */
function cropOf([iw, ih], ratio, crop) {
  const filter = baseFilter({ ratio, crop, position: 'centro', art: null }, 1)[0];
  const expr = /^\[0:v\](crop=.*?),scale=/.exec(filter)[1];
  // Imagem em que cada pixel codifica a própria posição: o 1º pixel do recorte revela x e y.
  const source = `nullsrc=s=${iw}x${ih},format=gbrp,geq=r='floor(X/8)':g='floor(Y/8)':b=0`;
  const r = spawnSync('ffmpeg', ['-hide_banner', '-f', 'lavfi', '-i', source, '-frames:v', '1',
    '-vf', `${expr.replace('crop=', 'crop=exact=1:')},showinfo`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
  { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, String(r.stderr));
  const [, w, h] = /s:(\d+)x(\d+)/.exec(String(r.stderr));
  return { w: Number(w), h: Number(h), x: r.stdout[0] * 8, y: r.stdout[1] * 8 };
}

for (const [name, frame, ratio, crop, expected] of [
  ['16:9 sem zoom pega o frame 16:9 inteiro', [640, 360], [16, 9], { x: 0.5, y: 0.5, zoom: 1 }, { w: 640, h: 360, x: 0, y: 0 }],
  ['16:9 numa câmera 4:3 corta a altura', [640, 480], [16, 9], { x: 0.5, y: 0.5, zoom: 1 }, { w: 640, h: 360, x: 0, y: 56 }],
  ['1:1 central', [640, 360], [1, 1], { x: 0.5, y: 0.5, zoom: 1 }, { w: 360, h: 360, x: 136, y: 0 }],
  ['zoom 2 reduz o recorte à metade', [640, 360], [16, 9], { x: 0.5, y: 0.5, zoom: 2 }, { w: 320, h: 180, x: 160, y: 88 }],
  ['centro no canto superior esquerdo para na borda', [640, 360], [1, 1], { x: 0, y: 0, zoom: 2 }, { w: 180, h: 180, x: 0, y: 0 }],
  ['centro no canto inferior direito para na borda', [640, 360], [1, 1], { x: 1, y: 1, zoom: 2 }, { w: 180, h: 180, x: 456, y: 176 }],
  ['zoom 3 mantém dimensões pares', [640, 360], [4, 5], { x: 0.5, y: 0.5, zoom: 3 }, { w: 96, h: 120, x: 272, y: 120 }],
]) {
  test(`recorte: ${name}`, { skip: noFfmpeg }, () => {
    const got = cropOf(frame, ratio, crop);
    assert.deepEqual([got.w, got.h], [expected.w, expected.h]);
    // x e y são lidos em blocos de 8 px.
    assert.ok(Math.abs(got.x - expected.x) < 8 && Math.abs(got.y - expected.y) < 8, JSON.stringify(got));
  });
}
