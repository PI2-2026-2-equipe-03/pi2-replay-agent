import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Logos, MAX_LOGOS, cutWithLogos, watermarkFilter } from '../src/watermark.js';
import { makeClip } from '../src/clipper.js';
import { logged, quiet, tmpDir } from './helpers.js';

const logMock = quiet();
const FFMPEG = 'ffmpeg';
const noFfmpeg = spawnSync(FFMPEG, ['-version'], { windowsHide: true }).status !== 0 && 'ffmpeg não encontrado no PATH';

const sponsor = (id, extra = {}) => ({ id_patrocinador: id, nome: `Patrocinador ${id}`, foto_url: `http://x/${id}.png`, duracao: 10, ...extra });

// ---- Filtro do ffmpeg ----

test('watermarkFilter distribui as logos em fatias iguais na faixa de baixo', () => {
  const filter = watermarkFilter([{ duracao: 10 }, { duracao: 30 }], { width: 1280, height: 720 });
  const parts = filter.split(';');
  // Caixa de cada logo: 80% da fatia (640 px) por 12% da altura, preservando a proporção.
  assert.equal(parts[0], '[1:v]scale=w=512:h=86:force_original_aspect_ratio=decrease,format=rgba,colorchannelmixer=aa=0.85[l0]');
  assert.match(parts[1], /^\[2:v\]scale=w=512:h=86/);
  // Centro de cada fatia, faixa a 10% da borda de baixo; cada logo some ao fim da sua duração.
  assert.equal(parts[2], "[0:v][l0]overlay=x=320-w/2:y=562+(86-h)/2:enable='lt(t,10)'[v0]");
  assert.equal(parts[3], "[v0][l1]overlay=x=960-w/2:y=562+(86-h)/2:enable='lt(t,30)',format=yuv420p[v]");
});

test('watermarkFilter com uma logo centraliza no vídeo', () => {
  const filter = watermarkFilter([{ duracao: 5 }], { width: 1920, height: 1080 });
  assert.match(filter, /overlay=x=960-w\/2:.*enable='lt\(t,5\)',format=yuv420p\[v\]$/);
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
  await logos.sync([court('Q1', ids.map((id, i) => sponsor(id, { foto_url: srv.url(`/png/${id}`), duracao: i + 1 })))]);
  const ready = logos.forCourt('Q1');
  assert.deepEqual(ready.map((l) => l.nome), ['A', 'B', 'C', 'D'].map((id) => `Patrocinador ${id}`));
  assert.deepEqual(ready.map((l) => l.duracao), [1, 2, 3, 4]);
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

const near = (actual, expected, label) =>
  assert.ok(actual.every((c, i) => Math.abs(c - expected[i]) <= 40), `${label}: esperado ~${expected}, obtido ${actual}`);

const GRAY = [128, 128, 128];
// Logo opaca com 85% de opacidade sobre o fundo cinza.
const MAGENTA = [236, 19, 236];
const CYAN = [19, 236, 236];

/** Fundo cinza 640x360 em pedaços .ts de 2 s (como o buffer do recorder) e duas logos sólidas. */
function fixtures(dir) {
  ff('-f', 'lavfi', '-i', 'color=c=gray:s=640x360:r=30', '-t', '10', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p', '-g', '30', '-f', 'segment', '-segment_time', '2', '-segment_format', 'mpegts',
    '-reset_timestamps', '1', path.join(dir, 'seg%d.ts'));
  ff('-f', 'lavfi', '-i', 'color=c=magenta:s=400x100', '-frames:v', '1', path.join(dir, 'magenta.png'));
  // Logo com fundo transparente: quadrado ciano no meio de uma área sem alfa.
  ff('-f', 'lavfi', '-i', 'color=c=cyan:s=60x60', '-vf', 'format=rgba,pad=100:100:20:20:color=black@0', '-frames:v', '1', path.join(dir, 'cyan.png'));
  return { segs: [0, 1, 2, 3, 4].map((i) => path.join(dir, `seg${i}.ts`)), magenta: path.join(dir, 'magenta.png'), cyan: path.join(dir, 'cyan.png') };
}

// 640x360 com 2 logos: fatias de 320 px (centros em x=160 e x=480); faixa de 44 px com centro em y=302.
const BAND_Y = 302;

test('cutWithLogos desenha as logos na faixa de baixo e respeita a duração de cada uma', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = fixtures(dir);
  const video = path.join(dir, 'out.mp4');
  await cutWithLogos({
    bin: FFMPEG, input: fx.segs[0], output: video, offset: 0, duration: 2,
    logos: [{ file: fx.magenta, duracao: 1 }, { file: fx.cyan, duracao: 2 }],
  });

  near(pixel(video, 0.5, 160, BAND_Y), MAGENTA, 'logo 1 no início');
  near(pixel(video, 0.5, 480, BAND_Y), CYAN, 'logo 2 no início');
  near(pixel(video, 0.5, 320, 180), GRAY, 'centro do vídeo (área de jogo) sem logo');
  near(pixel(video, 0.5, 160, 250), GRAY, 'acima da faixa das logos');
  near(pixel(video, 0.5, 480 + 18, BAND_Y), GRAY, 'parte transparente da logo 2 mostra o vídeo');
  near(pixel(video, 1.5, 160, BAND_Y), GRAY, 'logo 1 some depois de 1 s');
  near(pixel(video, 1.5, 480, BAND_Y), CYAN, 'logo 2 continua até 2 s');
});

/** Recorder falso com os pedaços .ts terminando logo depois do clique. */
function fakeRecorder(segs, pressedAt) {
  const list = segs.map((p, i) => ({ path: p, start: new Date(pressedAt.getTime() - 7000 + i * 2000) }));
  return { segments: () => list };
}

const clipCfg = (dir) => ({ ffmpeg: FFMPEG, data_dir: dir, segment_seconds: 2, clip_seconds: 4, latency_compensation_seconds: 0 });

test('makeClip aplica as logos da quadra e gera a miniatura do vídeo final', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = fixtures(dir);
  const pressedAt = new Date();
  const res = await makeClip({
    cfg: clipCfg(dir), recorder: fakeRecorder(fx.segs, pressedAt), pressedAt, id: 'wm',
    logos: [{ file: fx.magenta, duracao: 30 }],
  });
  assert.equal(res.logos, 1);
  near(pixel(res.video, 1, 320, BAND_Y), MAGENTA, 'logo única centralizada');
  near(pixel(res.thumb, 0, 320, BAND_Y), MAGENTA, 'miniatura com a logo');
});

test('makeClip sem patrocinadores gera o vídeo sem logo', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = fixtures(dir);
  const pressedAt = new Date();
  const res = await makeClip({ cfg: clipCfg(dir), recorder: fakeRecorder(fx.segs, pressedAt), pressedAt, id: 'plain' });
  assert.equal(res.logos, 0);
  near(pixel(res.video, 1, 320, BAND_Y), GRAY, 'faixa de baixo sem logo');
});

test('makeClip gera o replay sem as logos se a marca d\'água falhar', { skip: noFfmpeg }, async (t) => {
  const dir = tmpDir(t);
  const fx = fixtures(dir);
  const pressedAt = new Date();
  const res = await makeClip({
    cfg: clipCfg(dir), recorder: fakeRecorder(fx.segs, pressedAt), pressedAt, id: 'fallback',
    logos: [{ file: path.join(dir, 'nao-existe.png'), duracao: 10 }],
  });
  assert.equal(res.logos, 0);
  assert.ok(fs.statSync(res.video).size > 0);
  assert.match(logged(logMock).join('\n'), /replay fallback: marca d'água falhou/);
});
