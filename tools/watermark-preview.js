// Prévia visual do replay vertical: gera replays sintéticos a partir de fontes 16:9, cada um com uma
// composição (proporção, recorte, posição e arte de fundo), as logos dos patrocinadores e a marca da
// aplicação, e uma grade de frames para conferir o resultado sem câmera nem API.
//
//   npm run preview:watermark                      (logos de exemplo geradas pelo ffmpeg)
//   npm run preview:watermark -- a.png b.jpg ...   (até 4 logos reais)
//
// Saída em data/preview/: um .mp4 por cenário e watermark-preview.png (linhas = cenários;
// colunas = frames em 1 s (entrada da marca), 2,5 s (marca em cor) e 6 s (marca em cinza, e
// a 2ª logo já sumiu pela duração).
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, defaultFfmpeg } from '../src/config.js';
import { resolveComposition } from '../src/composition.js';
import { runFfmpeg } from '../src/ffmpeg.js';
import { MAX_LOGOS, appMarkFiles, cutVertical } from '../src/watermark.js';

const bin = defaultFfmpeg();
const out = path.join(ROOT, 'data', 'preview');
const CLIP_SECONDS = 12;
const FRAMES_AT = [1, 2.5, 6];
const DURATIONS = [10, 4, 12, 8]; // duração de cada logo, em segundos (a 2ª some antes do frame de 6 s)
const SCALES = [1, 0.75, 0.5, 1]; // escala de cada logo (campo escala do patrocinador)

// Fundos: barras de teste, quadra (verde com linhas) e fundo claro, para conferir o contraste.
const BACKGROUNDS = {
  barras: (w, h) => `testsrc2=size=${w}x${h}:rate=30`,
  quadra: (w, h) => `color=c=0x2e7d32:s=${w}x${h}:r=30,drawgrid=w=${w / 4}:h=${h / 3}:t=4:c=white@0.7`,
  claro: (w, h) => `color=c=0xf2f2f2:s=${w}x${h}:r=30`,
};

// `composicao` no formato da API; null = câmera não configurada (padrão).
const SCENARIOS = [
  { name: '720p-padrao-sem-logos', size: [1280, 720], bg: 'quadra', logos: 0, composicao: null },
  { name: '720p-9x16-1-logo', size: [1280, 720], bg: 'barras', logos: 1, composicao: { proporcao: '9:16' } },
  { name: '720p-4x3-alto-ondas-2-logos', size: [1280, 720], bg: 'quadra', logos: 2, composicao: { proporcao: '4:3', posicao_video: 'alto', arte_fundo: 'ondas' } },
  { name: '1080p-1x1-quadra-3-logos', size: [1920, 1080], bg: 'claro', logos: 3, composicao: { proporcao: '1:1', arte_fundo: 'quadra' } },
  { name: '1080p-4x5-zoom-liso-4-logos', size: [1920, 1080], bg: 'barras', logos: 4, composicao: { proporcao: '4:5', recorte: { x: 0.3, y: 0.3, zoom: 1.6 }, arte_fundo: 'liso' } },
];

// Logos de exemplo: faixa larga, círculo com transparência, vertical e pequena.
const SAMPLE_LOGOS = [
  ['larga.png', 'color=c=0xe53935:s=600x150,drawbox=x=20:y=20:w=560:h=110:color=white:t=8'],
  ['circulo.png', "color=c=black@0:s=200x200,format=rgba,geq=r='255':g='200':b='0':a='if(lt(hypot(X-100\\,Y-100)\\,90)\\,255\\,0)'"],
  ['vertical.png', 'color=c=0x1e88e5:s=150x400,drawbox=x=15:y=15:w=120:h=370:color=white:t=6'],
  ['pequena.png', 'color=c=white:s=64x32,drawbox=x=0:y=0:w=64:h=32:color=black:t=3'],
];

async function sampleLogos() {
  const files = [];
  for (const [name, source] of SAMPLE_LOGOS) {
    const file = path.join(out, name);
    await runFfmpeg(bin, ['-f', 'lavfi', '-i', source, '-frames:v', '1', file]);
    files.push(file);
  }
  return files;
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const given = process.argv.slice(2).map((f) => path.resolve(f));
  for (const f of given) if (!fs.existsSync(f)) throw new Error(`logo não encontrada: ${f}`);
  if (given.length > MAX_LOGOS) console.log(`usando só as ${MAX_LOGOS} primeiras logos (limite por replay)`);
  const files = given.length ? given.slice(0, MAX_LOGOS) : await sampleLogos();
  const appMark = appMarkFiles();
  if (!appMark) console.log('marca da aplicação não encontrada em assets/marca-dagua; prévia sem ela');

  const frames = [];
  for (const s of SCENARIOS) {
    const logos = files.slice(0, s.logos).map((file, i) => ({ file, duracao: DURATIONS[i], escala: SCALES[i] }));
    const [w, h] = s.size;
    const source = path.join(out, `${s.name}.src.ts`);
    const video = path.join(out, `${s.name}.mp4`);
    await runFfmpeg(bin, ['-f', 'lavfi', '-i', BACKGROUNDS[s.bg](w, h), '-t', String(CLIP_SECONDS),
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '30', '-f', 'mpegts', source]);
    await cutVertical({ bin, input: source, output: video, offset: 0, duration: CLIP_SECONDS, logos, appMark, composition: resolveComposition(s.composicao).composition });
    fs.rmSync(source, { force: true });

    for (const at of FRAMES_AT) {
      const frame = path.join(out, `${s.name}.${at}s.png`);
      await runFfmpeg(bin, ['-ss', String(at), '-i', video, '-frames:v', '1', '-vf', 'scale=360:640', '-update', '1', frame]);
      frames.push(frame);
    }
    const shown = (at) => logos.filter((l) => at < l.duracao).length;
    console.log(`${s.name}: ${video} (logos visíveis: ${FRAMES_AT.map((at) => `${shown(at)} em ${at}s`).join(', ')})`);
  }

  // Grade: cada linha junta os frames do cenário lado a lado; as linhas são empilhadas.
  const cols = FRAMES_AT.length;
  const rows = frames.length / cols;
  const graph = [];
  for (let r = 0; r < rows; r++) {
    const inputs = Array.from({ length: cols }, (_, c) => `[${r * cols + c}:v]`).join('');
    graph.push(`${inputs}hstack=inputs=${cols}[r${r}]`);
  }
  graph.push(rows > 1 ? `${Array.from({ length: rows }, (_, r) => `[r${r}]`).join('')}vstack=inputs=${rows}[g]` : '[r0]copy[g]');
  const sheet = path.join(out, 'watermark-preview.png');
  await runFfmpeg(bin, [...frames.flatMap((f) => ['-i', f]), '-filter_complex', graph.join(';'), '-map', '[g]', '-update', '1', sheet]);
  for (const f of frames) fs.rmSync(f, { force: true });
  console.log(`grade de frames: ${sheet}`);
}

main().catch((e) => {
  console.error(`prévia falhou: ${e.message}`);
  process.exitCode = 1;
});
