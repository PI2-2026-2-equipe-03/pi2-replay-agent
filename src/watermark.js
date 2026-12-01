// Marca d'água dos patrocinadores: cache local das logos e montagem do filtro do ffmpeg.
// As logos ficam lado a lado na parte de baixo do vídeo (até 4), e cada uma aparece do
// início do replay até a sua `duracao` (segundos).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { log } from './log.js';

export const MAX_LOGOS = 4;
const LOGO_HEIGHT = 0.12; // altura da faixa das logos, em fração da altura do vídeo
const SLOT_FILL = 0.8; // largura máxima da logo dentro da sua fatia horizontal
const BOTTOM_MARGIN = 0.10; // distância da faixa até a borda de baixo, em fração da altura
const OPACITY = 0.85;
const MAX_BYTES = 5 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15000;
const IMAGE_TYPES = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };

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

/** Largura e altura do primeiro fluxo de vídeo, lidas do cabeçalho que o ffmpeg imprime. */
export async function videoSize(bin, file) {
  const info = await runFfmpeg(bin, ['-i', file], { allowFail: true, loglevel: 'info' });
  const m = /Video:.*?\b(\d{2,5})x(\d{2,5})\b/.exec(info);
  if (!m) throw new Error(`não foi possível ler a resolução de ${path.basename(file)}`);
  return { width: Number(m[1]), height: Number(m[2]) };
}

/**
 * Filtro do ffmpeg que sobrepõe as logos ao vídeo da entrada 0. A logo i vem da entrada i + 1.
 * O vídeo é dividido em fatias iguais (uma por logo) e cada logo fica centralizada na sua fatia,
 * dentro de uma caixa de altura fixa, preservando a proporção. Saída: [v].
 * @param {Array<{duracao:number}>} logos
 */
export function watermarkFilter(logos, { width, height }) {
  const slot = width / logos.length;
  const boxW = even(slot * SLOT_FILL);
  const boxH = even(height * LOGO_HEIGHT);
  const top = Math.round(height * (1 - BOTTOM_MARGIN)) - boxH;
  const parts = logos.map(
    (_, i) => `[${i + 1}:v]scale=w=${boxW}:h=${boxH}:force_original_aspect_ratio=decrease,format=rgba,colorchannelmixer=aa=${OPACITY}[l${i}]`,
  );
  logos.forEach((logo, i) => {
    const input = i === 0 ? '0:v' : `v${i - 1}`;
    const center = Math.round(slot * (i + 0.5));
    const tail = i === logos.length - 1 ? ',format=yuv420p[v]' : `[v${i}]`;
    parts.push(`[${input}][l${i}]overlay=x=${center}-w/2:y=${top}+(${boxH}-h)/2:enable='lt(t,${Number(logo.duracao)})'${tail}`);
  });
  return parts.join(';');
}

/**
 * Recorta `input` a partir de `offset` por `duration` segundos, aplicando as logos e recodificando.
 * @param {{bin:string, input:string, output:string, offset:number, duration:number, logos:Array<{file:string, duracao:number}>}} o
 */
export async function cutWithLogos({ bin, input, output, offset, duration, logos }) {
  const size = await videoSize(bin, input);
  await runFfmpeg(bin, [
    '-ss', offset.toFixed(2), '-i', input,
    ...logos.flatMap((l) => ['-i', l.file]),
    '-t', duration.toFixed(2),
    '-filter_complex', watermarkFilter(logos, size), '-map', '[v]',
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
      .map((p) => ({ nome: p.nome, duracao: p.duracao, file: path.join(this.dir, this.index[p.id_patrocinador].file) }));
  }
}
