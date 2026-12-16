// Prévia visual do replay vertical, sem câmera nem API. Gera os casos separados por pasta, com o
// mesmo filtro do ffmpeg usado no replay.
//
//   npm run preview:watermark                      (logos de exemplo geradas pelo ffmpeg)
//   npm run preview:watermark -- a.png b.jpg ...   (até 4 logos reais)
//
// Saída em data/preview/ (as pastas são recriadas a cada execução):
//   composicao/<proporção>/<posição>/<arte>.png   todas as combinações de proporção, posição e arte
//   recorte/<proporção>/zoom-<z>/<ponto>.png      zoom 1, 2 e 3 com o centro em 9 pontos do frame
//   camera-4x3/<proporção>.png                    fonte 4:3 (DVR analógico) em cada proporção
//   sem-arte/<proporção>.png                      fundo azul liso, usado quando nenhuma arte pode ser lida
//   logos/                                        um .mp4 por cenário e watermark-preview.png (linhas =
//     cenários; colunas = frames em 1 s (entrada da marca), 2,5 s (marca em cor) e 6 s (marca em cinza,
//     e a 2ª logo já sumiu pela duração)
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, defaultFfmpeg } from '../src/config.js';
import { needsArt, resolveComposition } from '../src/composition.js';
import { runFfmpeg } from '../src/ffmpeg.js';
import { MAX_LOGOS, appMarkFiles, cutVertical, verticalFilter } from '../src/watermark.js';

const bin = defaultFfmpeg();
const root = path.join(ROOT, 'data', 'preview');
const out = path.join(root, 'logos');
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

const RATIOS = ['9:16', '4:5', '1:1', '4:3', '16:9'];
const POSITIONS = ['centro', 'alto'];
const ARTS = ['padrao', 'ondas', 'quadra', 'liso'];
const ZOOMS = [1, 2, 3];
const POINTS = { y: [['cima', 0], ['meio', 0.5], ['baixo', 1]], x: [['esquerda', 0], ['centro', 0.5], ['direita', 1]] };

/** Frame de câmera em 9 blocos de cores diferentes, para dar para ver qual região o recorte pegou. */
async function cameraFrame(file, w, h) {
  const colors = ['0xe53935', '0xfb8c00', '0xfdd835', '0x43a047', '0x00897b', '0x1e88e5', '0x3949ab', '0x8e24aa', '0x6d4c41'];
  const cells = colors.map((c, i) => `drawbox=x=${(i % 3) * w / 3}:y=${Math.floor(i / 3) * h / 3}:w=${w / 3}:h=${h / 3}:c=${c}:t=fill`);
  await runFfmpeg(bin, ['-f', 'lavfi', '-i', `color=s=${w}x${h}`, '-vf', [...cells, `drawgrid=w=${w / 12}:h=${h / 12}:t=2:c=white@0.35`].join(','), '-frames:v', '1', '-update', '1', file]);
}

/** Um frame do replay com a composição dada, pelo mesmo filtro do recorte real. */
async function still(source, file, composition) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await runFfmpeg(bin, ['-i', source, ...(needsArt(composition) ? ['-i', composition.art] : []),
    '-filter_complex', verticalFilter({ composition }), '-map', '[v]', '-frames:v', '1', '-update', '1', file]);
  return 1;
}

async function compositionCases() {
  const wide = path.join(root, 'camera-16x9.png');
  const narrow = path.join(root, 'camera-4x3.png');
  await cameraFrame(wide, 1920, 1080);
  await cameraFrame(narrow, 1440, 1080);
  const of = (raw) => resolveComposition(raw).composition;
  const dir = (name) => {
    fs.rmSync(path.join(root, name), { recursive: true, force: true });
    return path.join(root, name);
  };
  const done = (name, n) => console.log(`${name}: ${n} imagens em ${path.join(root, name)}`);
  const slug = (ratio) => ratio.replace(':', 'x');

  let n = 0, base = dir('composicao');
  for (const proporcao of RATIOS) for (const posicao_video of POSITIONS) for (const arte_fundo of ARTS) {
    n += await still(wide, path.join(base, slug(proporcao), posicao_video, `${arte_fundo}.png`), of({ proporcao, posicao_video, arte_fundo }));
  }
  done('composicao', n);

  n = 0; base = dir('recorte');
  for (const proporcao of RATIOS) for (const zoom of ZOOMS) for (const [row, y] of POINTS.y) for (const [col, x] of POINTS.x) {
    n += await still(wide, path.join(base, slug(proporcao), `zoom-${zoom}`, `${row}-${col}.png`), of({ proporcao, recorte: { x, y, zoom } }));
  }
  done('recorte', n);

  n = 0; base = dir('camera-4x3');
  for (const proporcao of RATIOS) n += await still(narrow, path.join(base, `${slug(proporcao)}.png`), of({ proporcao }));
  done('camera-4x3', n);

  n = 0; base = dir('sem-arte');
  for (const proporcao of RATIOS) n += await still(wide, path.join(base, `${slug(proporcao)}.png`), { ...of({ proporcao }), art: null });
  done('sem-arte', n);

  for (const f of [wide, narrow]) fs.rmSync(f, { force: true });
}

async function main() {
  fs.mkdirSync(root, { recursive: true });
  await compositionCases();
  fs.rmSync(out, { recursive: true, force: true });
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
