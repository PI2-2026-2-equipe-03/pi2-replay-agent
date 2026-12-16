// Replay vertical e marca d'água: vídeo na composição da câmera (ver composition.js), logos dos patrocinadores
// (cache local + linha única acima dos controles do player, cada uma até a sua `duracao`) e a marca
// fixa da aplicação no canto superior direito (arte do pi2-frontend#184, em assets/marca-dagua).
import fs from 'node:fs';
import path from 'node:path';
import { OUTPUT, baseFilter, needsArt, resolveComposition } from './composition.js';
import { ROOT } from './config.js';
import { runFfmpeg } from './ffmpeg.js';
import { log } from './log.js';

export { OUTPUT };
export const MAX_LOGOS = 4;
// Faixa dos patrocinadores, definida em 1080x1920: y de 1530 a 1680, logo acima dos controles do
// player (últimos 10%), com 40 px de margem lateral.
const BAND_TOP = 1530 / 1920;
const BAND_HEIGHT = 150 / 1920;
const BAND_MARGIN = 40 / 1080;
const CELL_FILL = 0.8; // tamanho máximo da logo dentro da sua célula (metade da largura x uma linha)
const OPACITY = 0.85;
const MAX_BYTES = 5 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15000;
const IMAGE_TYPES = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };

// Marca da aplicação (briefing do pi2-frontend#184): arquivos em 2x para 1080 de largura, com a
// caixa (logo + folga do halo) em x = 654, y = 84 de 1080x1920; a animação dura 4,63 s.
export const APP_MARK_DIR = path.join(ROOT, 'assets', 'marca-dagua');
const APP_MARK = { intro: 'marca-dagua-intro.webm', still: 'marca-dagua.png', x: 654 / 1080, y: 84 / 1920, fileWidth: 2160, introSeconds: 4.63 };

const even = (n) => Math.max(2, 2 * Math.round(n / 2));

/** Escala do patrocinador (0 < escala <= 1); ausente ou inválida vale 1. */
export const normalizeScale = (v) => (typeof v === 'number' && v > 0 && v <= 1 ? v : 1);

/**
 * Células das logos: uma linha única acima dos controles, com as logos lado a lado e o conjunto
 * centralizado (uma logo sozinha ocupa a largura de duas). Devolve o centro e a caixa máxima de cada uma.
 */
export function logoSlots(n, { width, height } = OUTPUT) {
  const cellW = (width * (1 - 2 * BAND_MARGIN)) / Math.max(n, 2);
  const bandH = height * BAND_HEIGHT;
  const cy = Math.round(height * BAND_TOP + bandH / 2);
  return Array.from({ length: n }, (_, i) => {
    const cx = width / 2 + (i - (n - 1) / 2) * cellW;
    return { cx: Math.round(cx), cy, boxW: even(cellW * CELL_FILL), boxH: even(bandH * CELL_FILL) };
  });
}

/** Arquivos da marca da aplicação; sem o PNG final não há marca, e o clipe de entrada é opcional. */
export function appMarkFiles(dir = APP_MARK_DIR) {
  const still = path.join(dir, APP_MARK.still);
  const intro = path.join(dir, APP_MARK.intro);
  if (!fs.existsSync(still)) return null;
  return { still, intro: fs.existsSync(intro) ? intro : null, introSeconds: APP_MARK.introSeconds };
}

/**
 * Filtro do ffmpeg do replay vertical. Entradas: 0 = vídeo da câmera; 1..n = logos; depois o clipe
 * de entrada da marca (se houver), o PNG final e, por último, a arte de fundo (se houver). Saída: [v].
 * @param {{logos?:Array<{duracao:number, escala?:number}>, appMark?:{intro?:string|null, introSeconds?:number}|null,
 *   composition?:ReturnType<typeof resolveComposition>['composition']}} o
 */
export function verticalFilter({ logos = [], appMark = null, composition = resolveComposition(null).composition } = {}, out = OUTPUT) {
  const { width: W, height: H } = out;
  const artInput = 1 + logos.length + (appMark ? (appMark.intro ? 2 : 1) : 0);
  const parts = baseFilter(composition, artInput, out);
  let cur = 'base';
  const overlay = (input, args) => {
    const next = `m${parts.length}`;
    parts.push(`[${cur}][${input}]overlay=${args}[${next}]`);
    cur = next;
  };

  logoSlots(logos.length, out).forEach((s, i) => {
    const k = normalizeScale(logos[i].escala);
    parts.push(`[${i + 1}:v]scale=w=${even(s.boxW * k)}:h=${even(s.boxH * k)}:force_original_aspect_ratio=decrease,format=rgba,colorchannelmixer=aa=${OPACITY}[l${i}]`);
    overlay(`l${i}`, `x=${s.cx}-w/2:y=${s.cy}-h/2:enable='lt(t,${Number(logos[i].duracao)})'`);
  });

  if (appMark) {
    const x = Math.round(W * APP_MARK.x), y = Math.round(H * APP_MARK.y), k = (W / APP_MARK.fileWidth).toFixed(5);
    let input = logos.length + 1;
    const scaled = (label) => parts.push(`[${input++}:v]scale=w=iw*${k}:h=ih*${k},format=rgba[${label}]`);
    if (appMark.intro) {
      scaled('ai');
      overlay('ai', `x=${x}:y=${y}:eof_action=pass`);
    }
    scaled('as');
    overlay('as', appMark.intro ? `x=${x}:y=${y}:enable='gte(t,${appMark.introSeconds ?? APP_MARK.introSeconds})'` : `x=${x}:y=${y}`);
  }
  parts.push(`[${cur}]format=yuv420p[v]`);
  return parts.join(';');
}

/** Entradas do ffmpeg na ordem esperada por verticalFilter. O clipe só tem alfa com o decodificador libvpx. */
function imageInputs({ logos, appMark, composition }) {
  const args = logos.flatMap((l) => ['-i', l.file]);
  if (appMark?.intro) args.push('-c:v', 'libvpx-vp9', '-i', appMark.intro);
  if (appMark) args.push('-loop', '1', '-framerate', '30', '-i', appMark.still);
  if (needsArt(composition)) args.push('-i', composition.art);
  return args;
}

/**
 * Recorta `input` a partir de `offset` por `duration` segundos, na composição da câmera (sem ela,
 * o padrão), aplicando as logos e a marca da aplicação. Sempre recodifica.
 * @param {{bin:string, input:string, output:string, offset:number, duration:number,
 *   logos?:Array<{file:string, duracao:number, escala?:number}>, appMark?:{still:string, intro?:string|null, introSeconds?:number}|null,
 *   composition?:ReturnType<typeof resolveComposition>['composition']}} o
 */
export async function cutVertical({ bin, input, output, offset, duration, logos = [], appMark = null, composition = resolveComposition(null).composition }) {
  await runFfmpeg(bin, [
    '-ss', offset.toFixed(2), '-i', input,
    ...imageInputs({ logos, appMark, composition }),
    '-t', duration.toFixed(2),
    '-filter_complex', verticalFilter({ logos, appMark, composition }), '-map', '[v]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-an',
    '-movflags', '+faststart', output,
  ], { timeoutMs: 180000 });
}

/** Confere se o ffmpeg consegue decodificar a imagem (formato não suportado é recusado no download). */
export const decodes = (bin) => (file) => runFfmpeg(bin, ['-i', file, '-frames:v', '1', '-f', 'null', '-']);

/** Cache local das logos dos patrocinadores, por quadra (data/logos). */
export class Logos {
  /** @param {{data_dir:string, ffmpeg:string}} cfg */
  constructor(cfg, { validate = decodes(cfg.ffmpeg) } = {}) {
    this.dir = path.join(cfg.data_dir, 'logos');
    this.indexFile = path.join(this.dir, 'index.json');
    this.validate = validate;
    this.index = this.readIndex(); // id_patrocinador -> { url, file }
    this.courts = new Map(); // id_quadra -> patrocinadores da API
  }

  readIndex() {
    try {
      return JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
    } catch {
      return {};
    }
  }

  /**
   * Atualiza os patrocinadores de cada quadra e baixa as logos novas ou com URL alterada.
   * A lista por quadra é trocada antes dos downloads: logos já em cache valem na hora.
   */
  async sync(quadras) {
    this.courts = new Map(quadras.map((q) => [q.id_quadra, q.patrocinadores ?? []]));
    const wanted = new Map();
    for (const list of this.courts.values()) for (const p of list) wanted.set(p.id_patrocinador, p);
    fs.mkdirSync(this.dir, { recursive: true });

    for (const [id, p] of wanted) {
      const cached = this.index[id];
      if (cached && cached.url === p.foto_url && fs.existsSync(path.join(this.dir, cached.file))) continue;
      this.forget(id);
      if (!p.foto_url) continue;
      try {
        this.index[id] = { url: p.foto_url, file: await this.download(id, p.foto_url) };
        log(`logo do patrocinador "${p.nome}" baixada`);
      } catch (e) {
        log(`logo do patrocinador "${p.nome}" ignorada: ${e.message}`);
      }
    }
    for (const id of Object.keys(this.index)) if (!wanted.has(id)) this.forget(id);
    fs.writeFileSync(this.indexFile, JSON.stringify(this.index, null, 2));
  }

  forget(id) {
    const cached = this.index[id];
    if (!cached) return;
    fs.rmSync(path.join(this.dir, cached.file), { force: true });
    delete this.index[id];
  }

  async download(id, url) {
    if (!/^https?:\/\//i.test(url)) throw new Error(`URL não é http(s): ${url}`);
    const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`download falhou (HTTP ${res.status})`);
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const ext = IMAGE_TYPES[type];
    if (!ext) throw new Error(`formato não suportado (${type || 'sem content-type'})`);
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > MAX_BYTES) throw new Error(`imagem maior que ${MAX_BYTES / 1024 / 1024} MB`);

    const file = `${id}${ext}`;
    const tmp = path.join(this.dir, `${file}.tmp`);
    fs.writeFileSync(tmp, data);
    try {
      await this.validate(tmp);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`imagem inválida (${e.message})`, { cause: e });
    }
    fs.renameSync(tmp, path.join(this.dir, file));
    return file;
  }

  /** Logos prontas da quadra, na ordem da API, limitadas a MAX_LOGOS. */
  forCourt(id) {
    return (this.courts.get(id) ?? [])
      .filter((p) => this.index[p.id_patrocinador])
      .slice(0, MAX_LOGOS)
      .map((p) => ({
        nome: p.nome,
        duracao: p.duracao,
        escala: normalizeScale(p.escala),
        file: path.join(this.dir, this.index[p.id_patrocinador].file),
      }));
  }
}
