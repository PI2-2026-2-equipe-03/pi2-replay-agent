// Composição do replay por câmera: proporção e região do recorte, posição do vídeo na saída e arte
// de fundo. Vem de `quadras[].camera.composicao` na configuração da API; o que faltar usa o padrão.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';

/** Resolução de saída do replay: vertical 9:16. */
export const OUTPUT = { width: 720, height: 1280 };

export const ART_DIR = path.join(ROOT, 'assets', 'fundos');
export const DEFAULT_ART = 'padrao';
/** Fundo usado quando nenhuma arte pode ser lida. */
export const SOLID_COLOR = '0x0B2A75';

const DEFAULTS = { ratio: [16, 9], crop: { x: 0.5, y: 0.5, zoom: 1 }, position: 'centro' };
const CROP_LIMITS = { x: [0, 1], y: [0, 1], zoom: [1, 3] };
// Fração do espaço livre que fica acima do vídeo.
const POSITIONS = { centro: 0.5, alto: 0.3 };

const even = (n) => Math.max(2, 2 * Math.round(n / 2));
// Deslocamentos também são pares: em yuv420p um valor ímpar seria arredondado pelo próprio ffmpeg.
const evenOffset = (n) => 2 * Math.floor(n / 2);

/** "L:A" (dois números positivos) em [L, A], ou null. */
export function parseRatio(value) {
  const m = typeof value === 'string' && /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(value.trim());
  if (!m) return null;
  const ratio = [Number(m[1]), Number(m[2])];
  return ratio.every((n) => Number.isFinite(n) && n > 0) ? ratio : null;
}

/** Número ou texto numérico (o NUMERIC do Postgres pode chegar como texto); o resto é NaN. */
const toNumber = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim()) ? Number(v) : NaN);

function artFile(id, dir) {
  if (typeof id !== 'string' || !/^[a-z0-9-]+$/.test(id)) return null;
  const file = path.join(dir, `${id}.png`);
  return fs.existsSync(file) ? file : null;
}

/**
 * Composição pronta para o recorte a partir do valor bruto da API (null = câmera não configurada).
 * Campo ausente ou nulo usa o padrão; campo inválido também, e entra em `warnings`.
 * @returns {{composition: {ratio:number[], crop:{x:number, y:number, zoom:number}, position:string, art:string|null}, warnings:string[]}}
 */
export function resolveComposition(raw, { dir = ART_DIR } = {}) {
  const warnings = [];
  const invalid = (field, value, fallback) => warnings.push(`${field} inválido (${JSON.stringify(value)}); usando ${fallback}`);
  const src = raw ?? {};

  let ratio = DEFAULTS.ratio;
  if (src.proporcao != null) {
    const parsed = parseRatio(src.proporcao);
    if (parsed) ratio = parsed;
    else invalid('proporcao', src.proporcao, '16:9');
  }

  const crop = { ...DEFAULTS.crop };
  for (const [key, [min, max]] of Object.entries(CROP_LIMITS)) {
    const value = src.recorte?.[key];
    if (value == null) continue;
    const n = toNumber(value);
    if (n >= min && n <= max) crop[key] = n;
    else invalid(`recorte.${key}`, value, crop[key]);
  }

  let position = DEFAULTS.position;
  if (src.posicao_video != null) {
    if (Object.hasOwn(POSITIONS, src.posicao_video)) position = src.posicao_video;
    else invalid('posicao_video', src.posicao_video, position);
  }

  let art = src.arte_fundo == null ? null : artFile(src.arte_fundo, dir);
  if (src.arte_fundo != null && !art) invalid('arte_fundo', src.arte_fundo, DEFAULT_ART);
  if (!art) {
    art = artFile(DEFAULT_ART, dir);
    if (!art) warnings.push(`arte ${DEFAULT_ART}.png não encontrada; usando fundo liso`);
  }

  return { composition: { ratio, crop, position, art }, warnings };
}

/** Descrição curta para o log. */
export function describeComposition({ ratio, crop, position, art }) {
  return `${ratio.join(':')}, recorte x=${crop.x} y=${crop.y} zoom=${crop.zoom}, posição ${position}, arte ${art ? path.basename(art, '.png') : 'lisa'}`;
}

/** Retângulo ocupado pelo vídeo na saída: largura total, ou altura total se a proporção for mais estreita. */
export function videoRect(ratio, position, { width: W, height: H } = OUTPUT) {
  const r = ratio[0] / ratio[1];
  let w = W, h = even(W / r);
  if (h > H) [w, h] = [Math.min(W, even(H * r)), H];
  return { x: evenOffset((W - w) / 2), y: evenOffset((H - h) * POSITIONS[position]), w, h };
}

/** Indica se o filtro precisa da imagem de fundo como entrada (o vídeo não ocupa a saída toda). */
export function needsArt(composition, out = OUTPUT) {
  const { w, h } = videoRect(composition.ratio, composition.position, out);
  return Boolean(composition.art) && (w < out.width || h < out.height);
}

/**
 * Partes do filtro do ffmpeg que levam a câmera ([0:v]) até [base], já na resolução de saída.
 * O recorte usa iw/ih no próprio filtro, porque o PC da arena não tem ffprobe.
 * `artInput` é o índice da entrada com a arte, usado só quando needsArt() é verdadeiro.
 */
export function baseFilter(composition, artInput, out = OUTPUT) {
  const [L, A] = composition.ratio;
  const { x: cx, y: cy, zoom } = composition.crop;
  const { x, y, w, h } = videoRect(composition.ratio, composition.position, out);
  const crop = [
    `crop=w='max(2,trunc(min(iw,ih*${L}/${A})/${zoom}/2)*2)'`,
    `h='max(2,trunc(min(ih,iw*${A}/${L})/${zoom}/2)*2)'`,
    `x='trunc(clip(${cx}*iw-ow/2,0,iw-ow)/2)*2'`,
    `y='trunc(clip(${cy}*ih-oh/2,0,ih-oh)/2)*2'`,
  ].join(':');
  const video = `[0:v]${crop},scale=${w}:${h},setsar=1`;
  const { width: W, height: H } = out;

  if (w === W && h === H) return [`${video}[base]`];
  if (!needsArt(composition, out)) return [`${video},pad=${W}:${H}:${x}:${y}:color=${SOLID_COLOR}[base]`];
  // A tela de fundo sai de uma cópia do próprio vídeo, para o fps ser o da câmera: se a imagem fosse
  // a entrada principal do overlay, ela ditaria o fps da saída.
  return [
    `${video},split[vid][clock]`,
    `[${artInput}:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,format=yuv420p[art]`,
    `[clock]scale=${W}:${H},setsar=1[canvas]`,
    '[canvas][art]overlay=eof_action=repeat[bg]',
    `[bg][vid]overlay=x=${x}:y=${y}[base]`,
  ];
}
