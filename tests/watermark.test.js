import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Logos, MAX_LOGOS, appMarkFiles, cutVertical, logoSlots, normalizeScale, verticalFilter } from '../src/watermark.js';
import { cutAttempts, makeClip } from '../src/clipper.js';
import { resolveComposition } from '../src/composition.js';
import { logged, quiet, tmpDir } from './helpers.js';

const logMock = quiet();
const FFMPEG = 'ffmpeg';
// Vídeo ocupando a saída toda: os testes de logos e de marca conferem pixels sobre o vídeo.
const fullFrame = resolveComposition({ proporcao: '9:16' }).composition;
const noFfmpeg = spawnSync(FFMPEG, ['-version'], { windowsHide: true }).status !== 0 && 'ffmpeg não encontrado no PATH';

const sponsor = (id, extra = {}) => ({ id_patrocinador: id, nome: `Patrocinador ${id}`, foto_url: `http://x/${id}.png`, duracao: 10, ...extra });

// ---- Layout e filtro do ffmpeg (replay vertical) ----

test('logoSlots monta uma linha única e centralizada acima dos controles', () => {
  // 720x1280: faixa de 1020 a 1120 px, entre as margens de 27 px.
  assert.deepEqual(logoSlots(0), []);
  assert.deepEqual(logoSlots(1), [{ cx: 360, cy: 1070, boxW: 266, boxH: 80 }]);
  assert.deepEqual(logoSlots(2).map((s) => [s.cx, s.boxW]), [[193, 266], [527, 266]]);
  assert.deepEqual(logoSlots(3).map((s) => [s.cx, s.boxW]), [[138, 178], [360, 178], [582, 178]]);
  assert.deepEqual(logoSlots(4).map((s) => [s.cx, s.boxW]), [[110, 134], [277, 134], [443, 134], [610, 134]]);
});

test('logoSlots mantém as logos dentro das margens e acima dos controles, sem sobreposição', () => {
  for (const out of [{ width: 720, height: 1280 }, { width: 1080, height: 1920 }]) {
    for (let n = 1; n <= MAX_LOGOS; n++) {
      const slots = logoSlots(n, out);
      const label = `${n} logo(s) em ${out.width}x${out.height}`;
      assert.ok(slots.every((s) => s.cy === slots[0].cy && s.cy + s.boxH / 2 <= out.height * 0.9), `${label}: uma linha, acima dos controles`);
      assert.ok(slots[0].cx - slots[0].boxW / 2 >= 0 && slots.at(-1).cx + slots.at(-1).boxW / 2 <= out.width, `${label}: dentro da largura`);
      assert.ok(slots.slice(1).every((s, i) => s.cx - s.boxW / 2 >= slots[i].cx + slots[i].boxW / 2), `${label}: sem sobreposição`);
    }
  }
});

test('normalizeScale aceita 0 < escala <= 1 e usa 1 no resto', () => {
  assert.equal(normalizeScale(0.75), 0.75);
  assert.equal(normalizeScale(1), 1);
  for (const v of [undefined, null, 0, -0.5, 1.5, '0.5', NaN]) assert.equal(normalizeScale(v), 1, String(v));
});

test('verticalFilter recorta o centro em 9:16 e aplica as logos com escala e duração', () => {
  const parts = verticalFilter({ composition: fullFrame, logos: [{ duracao: 10 }, { duracao: 30, escala: 0.5 }] }).split(';');
  assert.equal(parts[0], "[0:v]crop=w='max(2,trunc(min(iw,ih*9/16)/1/2)*2)':h='max(2,trunc(min(ih,iw*16/9)/1/2)*2)':x='trunc(clip(0.5*iw-ow/2,0,iw-ow)/2)*2':y='trunc(clip(0.5*ih-oh/2,0,ih-oh)/2)*2',scale=720:1280,setsar=1[base]");
  // Caixa de 266x80 (duas logos); a escala 0,5 reduz a caixa da segunda logo, mantendo a proporção.
  assert.equal(parts[1], '[1:v]scale=w=266:h=80:force_original_aspect_ratio=decrease,format=rgba,colorchannelmixer=aa=0.85[l0]');
  assert.match(parts[2], /^\[base\]\[l0\]overlay=x=193-w\/2:y=1070-h\/2:enable='lt\(t,10\)'\[m2\]$/);
  assert.equal(parts[3], '[2:v]scale=w=134:h=40:force_original_aspect_ratio=decrease,format=rgba,colorchannelmixer=aa=0.85[l1]');
  assert.match(parts[4], /overlay=x=527-w\/2:y=1070-h\/2:enable='lt\(t,30\)'/);
  assert.equal(parts.at(-1), '[m4]format=yuv420p[v]');
});

test('verticalFilter sem imagens só recorta, e a marca da aplicação troca a animação pelo PNG', () => {
  assert.equal(verticalFilter({ composition: fullFrame }).split(';').at(-1), '[base]format=yuv420p[v]');

  // Com uma logo: clipe na entrada 2 e PNG na entrada 3, reduzidos a 1/3 (arte em 2x para 1080).
  const parts = verticalFilter({ composition: fullFrame, logos: [{ duracao: 10 }], appMark: { intro: 'i.webm', still: 's.png', introSeconds: 4.63 } }).split(';');
  assert.equal(parts[3], '[2:v]scale=w=iw*0.33333:h=ih*0.33333,format=rgba[ai]');
  assert.match(parts[4], /\[ai\]overlay=x=436:y=56:eof_action=pass/);
  assert.equal(parts[5], '[3:v]scale=w=iw*0.33333:h=ih*0.33333,format=rgba[as]');
  assert.match(parts[6], /\[as\]overlay=x=436:y=56:enable='gte\(t,4.63\)'/);

  // Sem o clipe, o PNG aparece desde o início.
  const still = verticalFilter({ composition: fullFrame, appMark: { intro: null, still: 's.png' } }).split(';');
  assert.equal(still[1], '[1:v]scale=w=iw*0.33333:h=ih*0.33333,format=rgba[as]');
  assert.match(still[2], /overlay=x=436:y=56\[/);
});

test('cutAttempts tenta sem a animação e depois sem imagens, e só quando faz sentido', () => {
  const logos = [{ file: 'a.png', duracao: 10 }];
  const app = { intro: 'i.webm', still: 's.png' };
  const full = cutAttempts(logos, app);
  assert.deepEqual(full.map((a) => a.label), ['completo', 'sem a animação da marca', "sem a marca d'água"]);
  assert.equal(full[1].appMark.intro, null);
  assert.equal(full[1].appMark.still, 's.png');
  assert.deepEqual(cutAttempts(logos, null).map((a) => a.label), ['completo', "sem a marca d'água"]);
  assert.deepEqual(cutAttempts([], null).map((a) => a.label), ['completo']);
});

test('appMarkFiles encontra a arte do repositório e exige o PNG final', (t) => {
  const repo = appMarkFiles();
  assert.ok(repo && fs.existsSync(repo.still) && fs.existsSync(repo.intro), 'assets/marca-dagua presente');
  const dir = tmpDir(t);
  assert.equal(appMarkFiles(dir), null, 'sem o PNG, sem marca');
  fs.writeFileSync(path.join(dir, 'marca-dagua.png'), 'x');
  assert.deepEqual(appMarkFiles(dir), { still: path.join(dir, 'marca-dagua.png'), intro: null, introSeconds: 4.63 });
});

// ---- Cache das logos ----

/** Servidor HTTP local que serve as "logos" dos testes e conta as requisições. */
async function logoServer(t) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url.startsWith('/png/')) return res.writeHead(200, { 'content-type': 'image/png' }).end(`png ${req.url}`);
    if (req.url === '/html') return res.writeHead(200, { 'content-type': 'text/html' }).end('<html>');
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { hits, url: (p) => `http://127.0.0.1:${server.address().port}${p}` };
}

const court = (id, patrocinadores) => ({ id_quadra: id, nome: id, camera: null, patrocinadores });

test('sync baixa as logos uma vez e reaproveita o cache', async (t) => {
  const srv = await logoServer(t);
  const dir = tmpDir(t);
  const quadras = [court('Q1', [sponsor('A', { foto_url: srv.url('/png/a') })]), court('Q2', [sponsor('A', { foto_url: srv.url('/png/a') })])];
  const logos = new Logos({ data_dir: dir, ffmpeg: FFMPEG }, { validate: async () => {} });

  await logos.sync(quadras);
  assert.deepEqual(srv.hits, ['/png/a'], 'logo compartilhada por duas quadras é baixada uma vez');
  const [ready] = logos.forCourt('Q1');
  assert.equal(fs.readFileSync(ready.file, 'utf8'), 'png /png/a');
  assert.equal(path.extname(ready.file), '.png');

  // Nova instância (agente reiniciado) usa o índice salvo, sem baixar de novo.
  const restarted = new Logos({ data_dir: dir, ffmpeg: FFMPEG }, { validate: async () => {} });
  await restarted.sync(quadras);
  assert.equal(srv.hits.length, 1);
  assert.equal(restarted.forCourt('Q2')[0].file, ready.file);
});

test('sync baixa de novo quando a URL muda e apaga a logo de patrocinador removido', async (t) => {
  const srv = await logoServer(t);
  const logos = new Logos({ data_dir: tmpDir(t), ffmpeg: FFMPEG }, { validate: async () => {} });
  await logos.sync([court('Q1', [sponsor('A', { foto_url: srv.url('/png/a1') }), sponsor('B', { foto_url: srv.url('/png/b') })])]);
  const oldB = logos.forCourt('Q1')[1].file;

  await logos.sync([court('Q1', [sponsor('A', { foto_url: srv.url('/png/a2') })])]);
  assert.deepEqual(srv.hits, ['/png/a1', '/png/b', '/png/a2']);
  assert.equal(fs.readFileSync(logos.forCourt('Q1')[0].file, 'utf8'), 'png /png/a2');
  assert.equal(fs.existsSync(oldB), false, 'logo de patrocinador desvinculado é apagada');
});

test('sync ignora logos sem URL, fora de http(s), com erro, de outro formato ou inválidas', async (t) => {
  const srv = await logoServer(t);
  const logos = new Logos({ data_dir: tmpDir(t), ffmpeg: FFMPEG }, {
    validate: async (file) => {
      if (fs.readFileSync(file, 'utf8').includes('corrompida')) throw new Error('não decodifica');
    },
  });
  await logos.sync([court('Q1', [
    sponsor('OK', { foto_url: srv.url('/png/ok') }),
    sponsor('SEM', { foto_url: null }),
    sponsor('REL', { foto_url: '/uploads/logo.png' }),
    sponsor('404', { foto_url: srv.url('/nada') }),
    sponsor('HTML', { foto_url: srv.url('/html') }),
    sponsor('RUIM', { foto_url: srv.url('/png/corrompida') }),
  ])]);

  assert.deepEqual(logos.forCourt('Q1').map((l) => l.nome), ['Patrocinador OK']);
  const msgs = logged(logMock).join('\n');
  assert.match(msgs, /"Patrocinador REL" ignorada: URL não é http\(s\)/);
  assert.match(msgs, /"Patrocinador 404" ignorada: download falhou \(HTTP 404\)/);
  assert.match(msgs, /"Patrocinador HTML" ignorada: formato não suportado \(text\/html\)/);
  assert.match(msgs, /"Patrocinador RUIM" ignorada: imagem inválida/);
  assert.doesNotMatch(msgs, /Patrocinador SEM/, 'patrocinador sem logo é ignorado em silêncio');
});

test(`forCourt usa no máximo ${MAX_LOGOS} logos, na ordem da API`, async (t) => {
  const srv = await logoServer(t);
  const logos = new Logos({ data_dir: tmpDir(t), ffmpeg: FFMPEG }, { validate: async () => {} });
  const ids = ['A', 'B', 'C', 'D', 'E'];
  const escalas = [0.5, undefined, 2, 1, 1];
  await logos.sync([court('Q1', ids.map((id, i) => sponsor(id, { foto_url: srv.url(`/png/${id}`), duracao: i + 1, escala: escalas[i] })))]);
  const ready = logos.forCourt('Q1');
  assert.deepEqual(ready.map((l) => l.nome), ['A', 'B', 'C', 'D'].map((id) => `Patrocinador ${id}`));
  assert.deepEqual(ready.map((l) => l.duracao), [1, 2, 3, 4]);
  assert.deepEqual(ready.map((l) => l.escala), [0.5, 1, 1, 1], 'escala ausente ou inválida vale 1');
  assert.deepEqual(logos.forCourt('Q-sem-patrocinador'), []);
});

// ---- Verificação visual com o ffmpeg (pixels do vídeo gerado) ----

const ff = (...args) => {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true });
  if (r.status !== 0) throw new Error(String(r.stderr));
  return r.stdout;
};

/** Cor RGB de um pixel do vídeo no instante `t`. */
const pixel = (video, t, x, y) => [...ff('-ss', String(t), '-i', video, '-frames:v', '1', '-vf', `format=rgb24,crop=1:1:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-')];

/** Resolução do vídeo, lida do cabeçalho que o ffmpeg imprime. */
const size = (video) => /Video:.*?\b(\d{2,5}x\d{2,5})\b/.exec(String(spawnSync(FFMPEG, ['-hide_banner', '-i', video], { windowsHide: true }).stderr))?.[1];

const near = (actual, expected, label) =>
  assert.ok(actual.every((c, i) => Math.abs(c - expected[i]) <= 40), `${label}: esperado ~${expected}, obtido ${actual}`);

const GRAY = [128, 128, 128];
// Logo opaca com 85% de opacidade sobre o fundo cinza.
const MAGENTA = [236, 19, 236];
const CYAN = [19, 236, 236];
const RED = [255, 0, 0];
const BLUE = [0, 0, 255];

/**
 * Fundo cinza 640x360 (16:9) em pedaços .ts de 2 s (como o buffer do recorder), duas logos sólidas
 * e uma marca da aplicação sintética: clipe vermelho de 1 s com alfa e PNG azul, ambos 300x120.
 */
function fixtures(dir) {
  ff('-f', 'lavfi', '-i', 'color=c=gray:s=640x360:r=30', '-t', '10', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p', '-g', '30', '-f', 'segment', '-segment_time', '2', '-segment_format', 'mpegts',
    '-reset_timestamps', '1', path.join(dir, 'seg%d.ts'));
  ff('-f', 'lavfi', '-i', 'color=c=magenta:s=400x100', '-frames:v', '1', path.join(dir, 'magenta.png'));
  // Logo com fundo transparente: quadrado ciano no meio de uma área sem alfa.
  ff('-f', 'lavfi', '-i', 'color=c=cyan:s=60x60', '-vf', 'format=rgba,pad=100:100:20:20:color=black@0', '-frames:v', '1', path.join(dir, 'cyan.png'));
  ff('-f', 'lavfi', '-i', 'color=c=red:s=300x120:r=30:d=1', '-vf', 'format=yuva420p', '-c:v', 'libvpx-vp9', path.join(dir, 'intro.webm'));
  ff('-f', 'lavfi', '-i', 'color=c=blue:s=300x120', '-frames:v', '1', path.join(dir, 'still.png'));
  return {
    segs: [0, 1, 2, 3, 4].map((i) => path.join(dir, `seg${i}.ts`)),
    magenta: path.join(dir, 'magenta.png'),
    cyan: path.join(dir, 'cyan.png'),
    appMark: { intro: path.join(dir, 'intro.webm'), still: path.join(dir, 'still.png'), introSeconds: 1 },
  };
}

// Saída 720x1280. Duas logos: centros em x=193 e x=527, y=1070. Marca da aplicação reduzida a
// 100x40 em (436, 56): centro em (486, 76).
const MARK = [486, 76];

test('cutVertical gera 9:16 com as logos na linha e respeita a duração de cada uma', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = fixtures(dir);
  const video = path.join(dir, 'out.mp4');
  await cutVertical({
    bin: FFMPEG, input: fx.segs[0], output: video, offset: 0, duration: 2, composition: fullFrame,
    logos: [{ file: fx.magenta, duracao: 1 }, { file: fx.cyan, duracao: 2 }],
  });

  assert.equal(size(video), '720x1280');
  near(pixel(video, 0.5, 193, 1070), MAGENTA, 'logo 1 no início');
  near(pixel(video, 0.5, 527, 1070), CYAN, 'logo 2 no início');
  near(pixel(video, 0.5, 360, 640), GRAY, 'centro do vídeo (área de jogo) sem logo');
  near(pixel(video, 0.5, 193, 960), GRAY, 'acima da faixa das logos');
  near(pixel(video, 0.5, 193, 1180), GRAY, 'área dos controles livre');
  near(pixel(video, 0.5, 527 + 32, 1070), GRAY, 'parte transparente da logo 2 mostra o vídeo');
  near(pixel(video, 1.5, 193, 1070), GRAY, 'logo 1 some depois de 1 s');
  near(pixel(video, 1.5, 527, 1070), CYAN, 'logo 2 continua até 2 s');
});

test('cutVertical mostra a animação da marca e depois o PNG final no canto superior direito', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = fixtures(dir);
  const video = path.join(dir, 'mark.mp4');
  await cutVertical({ bin: FFMPEG, input: fx.segs[0], output: video, offset: 0, duration: 2, composition: fullFrame, appMark: fx.appMark });

  near(pixel(video, 0.5, ...MARK), RED, 'animação no início');
  near(pixel(video, 1.5, ...MARK), BLUE, 'PNG final depois da animação');
  near(pixel(video, 1.5, 300, MARK[1]), GRAY, 'à esquerda da marca');
});

test('cutVertical aplica a arte real da marca (WebM com alfa do repositório)', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = fixtures(dir);
  const video = path.join(dir, 'real.mp4');
  await cutVertical({ bin: FFMPEG, input: fx.segs[0], output: video, offset: 0, duration: 2, composition: fullFrame, appMark: appMarkFiles() });
  assert.equal(size(video), '720x1280');
  // Aos 0 s a marca ainda está invisível (aparece em 0,6 s): o canto continua cinza.
  near(pixel(video, 0, ...MARK), GRAY, 'canto antes da entrada da marca');
});

/** Recorder falso com os pedaços .ts terminando logo depois do clique. */
function fakeRecorder(segs, pressedAt) {
  const list = segs.map((p, i) => ({ path: p, start: new Date(pressedAt.getTime() - 7000 + i * 2000) }));
  return { segments: () => list };
}

const clipCfg = (dir) => ({ ffmpeg: FFMPEG, data_dir: dir, segment_seconds: 2, clip_seconds: 4, latency_compensation_seconds: 0 });

test('makeClip aplica as logos e a marca e gera a miniatura do vídeo final', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = fixtures(dir);
  const pressedAt = new Date();
  const res = await makeClip({
    cfg: clipCfg(dir), recorder: fakeRecorder(fx.segs, pressedAt), pressedAt, id: 'wm', composition: fullFrame,
    logos: [{ file: fx.magenta, duracao: 30 }], appMark: fx.appMark,
  });
  assert.equal(res.logos, 1);
  assert.equal(res.appMark, true);
  near(pixel(res.video, 1.5, 360, 1070), MAGENTA, 'logo única centralizada');
  near(pixel(res.video, 1.5, ...MARK), BLUE, 'marca da aplicação');
  assert.equal(size(res.thumb), '720x1280');
  near(pixel(res.thumb, 0, 360, 1070), MAGENTA, 'miniatura com a logo');
});

test('makeClip sem patrocinadores nem marca gera o vídeo vertical sem imagens', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = fixtures(dir);
  const pressedAt = new Date();
  const res = await makeClip({ cfg: clipCfg(dir), recorder: fakeRecorder(fx.segs, pressedAt), pressedAt, id: 'plain', composition: fullFrame });
  assert.equal(res.logos, 0);
  assert.equal(res.appMark, false);
  assert.equal(size(res.video), '720x1280');
  near(pixel(res.video, 1, 360, 1070), GRAY, 'faixa de baixo sem logo');
});

test('makeClip gera o replay sem as imagens se a marca d\'água falhar', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = fixtures(dir);
  const pressedAt = new Date();
  const res = await makeClip({
    cfg: clipCfg(dir), recorder: fakeRecorder(fx.segs, pressedAt), pressedAt, id: 'fallback', composition: fullFrame,
    logos: [{ file: path.join(dir, 'nao-existe.png'), duracao: 10 }],
  });
  assert.equal(res.logos, 0);
  assert.equal(size(res.video), '720x1280');
  assert.match(logged(logMock).join('\n'), /replay fallback: marca d'água falhou .*; gerando sem a marca d'água/s);
});

test('makeClip mantém o PNG da marca se só a animação falhar', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = fixtures(dir);
  const pressedAt = new Date();
  const res = await makeClip({
    cfg: clipCfg(dir), recorder: fakeRecorder(fx.segs, pressedAt), pressedAt, id: 'semintro', composition: fullFrame,
    logos: [{ file: fx.magenta, duracao: 30 }], appMark: { ...fx.appMark, intro: fx.magenta }, // PNG no lugar do WebM
  });
  assert.equal(res.logos, 1);
  assert.equal(res.appMark, true);
  near(pixel(res.video, 0.5, ...MARK), BLUE, 'PNG desde o início');
  assert.match(logged(logMock).join('\n'), /replay semintro: marca d'água falhou .*; gerando sem a animação da marca/s);
});

// ---- Composição por câmera no replay gerado ----

/** Fixtures + uma arte de fundo magenta em cima e azul embaixo, no lugar das artes do catálogo. */
function compositionFixtures(dir, raw) {
  const fx = fixtures(dir);
  const art = path.join(dir, 'arte.png');
  ff('-f', 'lavfi', '-i', 'color=c=magenta:s=1080x1920', '-vf', 'drawbox=y=960:h=960:w=1080:c=blue:t=fill', '-frames:v', '1', art);
  return { ...fx, art, composition: { ...resolveComposition(raw).composition, art } };
}

test('cutAttempts termina no recorte central com fundo liso, sem imagens', () => {
  const composition = resolveComposition({ recorte: { x: 0.1, y: 0.9, zoom: 3 }, posicao_video: 'alto' }).composition;
  const last = cutAttempts([], null, composition).at(-1);
  assert.equal(last.label, 'com o recorte central e fundo liso');
  assert.deepEqual(last.composition, { ratio: [16, 9], crop: { x: 0.5, y: 0.5, zoom: 1 }, position: 'centro', art: null });
});

test('cutVertical em 16:9 põe o vídeo no centro e a arte nas sobras', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = compositionFixtures(dir, null);
  const video = path.join(dir, 'centro.mp4');
  await cutVertical({ bin: FFMPEG, input: fx.segs[0], output: video, offset: 0, duration: 2, composition: fx.composition });

  assert.equal(size(video), '720x1280');
  near(pixel(video, 1, 360, 200), MAGENTA, 'arte acima do vídeo');
  near(pixel(video, 1, 360, 639), GRAY, 'vídeo no centro');
  near(pixel(video, 1, 360, 1200), BLUE, 'arte abaixo do vídeo');
});

test('cutVertical na posição alto sobe o vídeo', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = compositionFixtures(dir, { posicao_video: 'alto' });
  const video = path.join(dir, 'alto.mp4');
  await cutVertical({ bin: FFMPEG, input: fx.segs[0], output: video, offset: 0, duration: 2, composition: fx.composition });

  near(pixel(video, 1, 360, 300), GRAY, 'vídeo onde no centro haveria arte');
  near(pixel(video, 1, 360, 780), BLUE, 'arte onde no centro haveria vídeo');
});

test('cutVertical aplica logos e marca por cima da arte', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = compositionFixtures(dir, null);
  const video = path.join(dir, 'tudo.mp4');
  await cutVertical({
    bin: FFMPEG, input: fx.segs[0], output: video, offset: 0, duration: 2, composition: fx.composition,
    logos: [{ file: fx.cyan, duracao: 2 }], appMark: fx.appMark,
  });

  near(pixel(video, 0.5, 360, 1070), CYAN, 'logo sobre a arte');
  near(pixel(video, 1.5, ...MARK), BLUE, 'PNG da marca depois da animação');
  near(pixel(video, 1.5, 100, 200), MAGENTA, 'arte fora da marca');
});

test('cutVertical com arte mantém o fps da câmera', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = compositionFixtures(dir, null);
  const input = path.join(dir, '15fps.ts');
  ff('-f', 'lavfi', '-i', 'color=c=gray:s=640x360:r=15', '-t', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-f', 'mpegts', input);
  const video = path.join(dir, '15fps.mp4');
  await cutVertical({ bin: FFMPEG, input, output: video, offset: 0, duration: 2, composition: fx.composition });

  const r = spawnSync(FFMPEG, ['-hide_banner', '-i', video], { windowsHide: true, encoding: 'utf8' });
  assert.match(r.stderr, /\b15 fps\b/);
});

test('cutVertical sem arte preenche as sobras com o azul liso', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = fixtures(dir);
  const video = path.join(dir, 'liso.mp4');
  const composition = { ...resolveComposition(null).composition, art: null };
  await cutVertical({ bin: FFMPEG, input: fx.segs[0], output: video, offset: 0, duration: 2, composition });

  near(pixel(video, 1, 360, 200), [11, 42, 117], 'fundo liso');
  near(pixel(video, 1, 360, 639), GRAY, 'vídeo no centro');
});

test('makeClip com a arte corrompida usa fundo liso e mantém logos e marca', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = compositionFixtures(dir, null);
  fs.writeFileSync(fx.art, 'isto não é um PNG');
  const pressedAt = new Date();
  const res = await makeClip({
    cfg: clipCfg(dir), recorder: fakeRecorder(fx.segs, pressedAt), pressedAt, id: 'artebad', composition: fx.composition,
    logos: [{ file: fx.magenta, duracao: 30 }], appMark: fx.appMark,
  });

  assert.equal(res.logos, 1);
  assert.equal(res.appMark, true);
  near(pixel(res.video, 1.5, 100, 300), [11, 42, 117], 'fundo liso');
  near(pixel(res.video, 1.5, 360, 1070), MAGENTA, 'logo continua');
  assert.match(logged(logMock).join('\n'), /replay artebad: arte de fundo ilegível .*; usando fundo liso/s);
});
