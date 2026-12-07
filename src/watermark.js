// Replay vertical (9:16) e marca d'água: recorte central da câmera, logos dos patrocinadores
// (cache local + grade de até 2x2 na faixa de baixo, cada uma até a sua `duracao`) e a marca
// fixa da aplicação no canto superior direito (arte do pi2-frontend#184, em assets/marca-dagua).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT } from './config.js';
import { log } from './log.js';

/** Resolução de saída do replay: vertical 9:16, perto da resolução real do recorte de uma câmera 1080p. */
export const OUTPUT = { width: 720, height: 1280 };
export const MAX_LOGOS = 4;
// Faixa dos patrocinadores: de 68% a 82% da altura, acima dos controles do player e da legenda.
const BAND_TOP = 0.68;
const BAND_HEIGHT = 0.14;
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

/** Executa o ffmpeg e devolve o stderr; rejeita se sair com erro (exceto quando `allowFail`). */
export function runFfmpeg(bin, args, { timeoutMs = 60000, allowFail = false, loglevel = 'error' } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ['-hide_banner', '-loglevel', loglevel, '-nostdin', '-y', ...args], { windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    const t = setTimeout(() => p.kill(), timeoutMs);
    p.on('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
    p.on('exit', (code) => {
      clearTimeout(t);
      if (code === 0 || allowFail) resolve(err);
      else reject(new Error(err.trim().split('\n').slice(-3).join(' ') || `ffmpeg saiu com código ${code}`));
    });
  });
}

/** Escala do patrocinador (0 < escala <= 1); ausente ou inválida vale 1. */
export const normalizeScale = (v) => (typeof v === 'number' && v > 0 && v <= 1 ? v : 1);

/**
 * Células das logos na faixa de baixo: até 2 por linha (cada uma com metade da largura) e até
 * 2 linhas; linha com uma logo só fica centralizada. Devolve o centro e a caixa máxima de cada uma.
 */
export function logoSlots(n, { width, height } = OUTPUT) {
  const rows = n > 2 ? 2 : 1;
  const rowH = (height * BAND_HEIGHT) / rows;
  return Array.from({ length: n }, (_, i) => {
    const row = Math.floor(i / 2);
    const inRow = row === 0 ? Math.min(n, 2) : n - 2;
    const cx = inRow === 1 ? width / 2 : (width / 2) * ((i % 2) + 0.5);
    return { cx: Math.round(cx), cy: Math.round(height * BAND_TOP + rowH * (row + 0.5)), boxW: even((width / 2) * CELL_FILL), boxH: even(rowH * CELL_FILL) };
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
 * de entrada da marca (se houver) e o PNG final. Saída: [v].
 * @param {{logos?:Array<{duracao:number, escala?:number}>, appMark?:{intro?:string|null, introSeconds?:number}|null}} o
 */
export function verticalFilter({ logos = [], appMark = null } = {}, out = OUTPUT) {
  const { width: W, height: H } = out;
  // recorte central 9:16 (ou a imagem inteira, se ela já for mais estreita) e SAR 1:1
  const parts = [`[0:v]crop=w='min(iw,trunc(ih*9/16/2)*2)':h='min(ih,trunc(iw*16/9/2)*2)',scale=${W}:${H},setsar=1[base]`];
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
function markInputs({ logos = [], appMark = null }) {
  const args = logos.flatMap((l) => ['-i', l.file]);
  if (appMark?.intro) args.push('-c:v', 'libvpx-vp9', '-i', appMark.intro);
  if (appMark) args.push('-loop', '1', '-framerate', '30', '-i', appMark.still);
  return args;
}

/**
 * Recorta `input` a partir de `offset` por `duration` segundos em 9:16, aplicando as logos e a
 * marca da aplicação. Sempre recodifica (o recorte vertical exige).
 * @param {{bin:string, input:string, output:string, offset:number, duration:number,
 *   logos?:Array<{file:string, duracao:number, escala?:number}>, appMark?:{still:string, intro?:string|null, introSeconds?:number}|null}} o
 */
export async function cutVertical({ bin, input, output, offset, duration, logos = [], appMark = null }) {
  await runFfmpeg(bin, [
    '-ss', offset.toFixed(2), '-i', input,
    ...markInputs({ logos, appMark }),
    '-t', duration.toFixed(2),
    '-filter_complex', verticalFilter({ logos, appMark }), '-map', '[v]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-an',
    '-movflags', '+faststart', output,
  ], { timeoutMs: 180000 });
}

/** Confere se o ffmpeg consegue decodificar a imagem (formato não suportado é recusado no download). */
const decodes = (bin) => (file) => runFfmpeg(bin, ['-i', file, '-frames:v', '1', '-f', 'null', '-']);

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
      throw new Error(`imagem inválida (${e.message})`);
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
