// Recorta os últimos N segundos do buffer de uma câmera e gera o replay vertical, na composição da
// câmera (ver composition.js) e com as logos dos patrocinadores e a marca da aplicação (ver watermark.js).
import fs from 'node:fs';
import path from 'node:path';
import { resolveComposition } from './composition.js';
import { cutVertical, decodes } from './watermark.js';
import { runFfmpeg } from './ffmpeg.js';
import { log } from './log.js';
import { sleep } from './util.js';

/**
 * Pedaços do buffer que cobrem [start, end]. Se o buffer ainda está enchendo, o início
 * é adiantado para o primeiro pedaço disponível.
 * @returns {{chosen: Array<{path:string, start:Date}>, start: Date}}
 */
export function selectSegments(segs, start, end, segMs) {
  const chosen = segs.filter((s) => s.start <= end && s.start.getTime() + segMs + 1000 >= start.getTime());
  if (!chosen.length) throw new Error('nenhum pedaço cobre o intervalo solicitado');
  return { chosen, start: chosen[0].start > start ? chosen[0].start : start };
}

/**
 * Tentativas do recorte, da mais completa para a mais simples: se a marca d'água falhar, o replay
 * sai sem a animação da marca (ffmpeg sem libvpx) e depois sem nenhuma imagem. Se nem assim sair,
 * a última tentativa troca a composição pelo recorte central sem zoom, com fundo liso.
 */
export function cutAttempts(logos, appMark, composition = null) {
  const attempts = [{ logos, appMark, label: 'completo' }];
  if (appMark?.intro) attempts.push({ logos, appMark: { ...appMark, intro: null }, label: 'sem a animação da marca' });
  if (logos.length || appMark) attempts.push({ logos: [], appMark: null, label: "sem a marca d'água" });
  if (composition) {
    const safe = { ...composition, crop: { x: 0.5, y: 0.5, zoom: 1 }, position: 'centro', art: null };
    attempts.push({ logos: [], appMark: null, composition: safe, label: 'com o recorte central e fundo liso' });
  }
  return attempts;
}

/**
 * Gera o vídeo dos `clipSeconds` ANTERIORES a `pressedAt`.
 * `logos` são as logos dos patrocinadores da quadra (ver Logos.forCourt) e `appMark` a marca da
 * aplicação (ver appMarkFiles); vazios = replay sem essas imagens. `composition` é a composição
 * resolvida da câmera (ver resolveComposition); ausente = padrão.
 * @returns {Promise<{video:string, thumb:string|null, start:Date, end:Date, segments:number, logos:number, appMark:boolean}>}
 */
export async function makeClip({ cfg, recorder, pressedAt, id, logos = [], appMark = null, composition = resolveComposition(null).composition }) {
  // Arte ilegível vira fundo liso já aqui: se falhasse no recorte, levaria junto as logos e a marca.
  if (composition.art) {
    try {
      await decodes(cfg.ffmpeg)(composition.art);
    } catch (e) {
      log(`replay ${id}: arte de fundo ilegível (${e.message}); usando fundo liso`);
      composition = { ...composition, art: null };
    }
  }
  const segMs = cfg.segment_seconds * 1000;
  const end = new Date(pressedAt.getTime() - cfg.latency_compensation_seconds * 1000);
  let start = new Date(end.getTime() - cfg.clip_seconds * 1000);

  // 1) Espera o pedaço que contém o clique fechar (existir pedaço iniciado depois de `end`).
  const deadline = Date.now() + 3 * segMs + 3000;
  for (;;) {
    const segs = recorder.segments();
    if (segs.length && segs[segs.length - 1].start > end) break;
    if (Date.now() > deadline) throw new Error('buffer sem pedaços recentes (câmera parada?)');
    await sleep(250);
  }

  // 2) Pedaços que cobrem [start, end].
  const selected = selectSegments(recorder.segments(), start, end, segMs);
  const chosen = selected.chosen;
  start = selected.start;

  const outDir = path.join(cfg.data_dir, 'clips');
  fs.mkdirSync(outDir, { recursive: true });
  const list = path.join(outDir, `${id}.txt`);
  const joined = path.join(outDir, `${id}.joined.ts`);
  const video = path.join(outDir, `${id}.mp4`);
  const thumb = path.join(outDir, `${id}.jpg`);

  try {
    fs.writeFileSync(list, chosen.map((s) => `file '${s.path.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n') + '\n');
    // 3) Junta os pedaços.
    await runFfmpeg(cfg.ffmpeg, ['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', joined]);
    // 4) Corta a janela exata e gera o MP4 vertical pronto para web, com as imagens quando houver.
    //    Se a marca d'água falhar, tenta de novo sem ela em vez de perder o replay.
    const offset = Math.max(0, (start - chosen[0].start) / 1000);
    const dur = (end - start) / 1000;
    const attempts = cutAttempts(logos, appMark, composition);
    let used;
    for (const [i, attempt] of attempts.entries()) {
      try {
        await cutVertical({ bin: cfg.ffmpeg, input: joined, output: video, offset, duration: dur, composition, ...attempt });
        used = attempt;
        break;
      } catch (e) {
        const next = attempts[i + 1];
        if (!next) throw e;
        log(`replay ${id}: ${next.composition ? 'recorte' : "marca d'água"} falhou (${e.message}); gerando ${next.label}`);
      }
    }
    // 5) Miniatura (frame do meio).
    let thumbOk = true;
    await runFfmpeg(cfg.ffmpeg, ['-ss', (dur / 2).toFixed(1), '-i', video, '-frames:v', '1', '-q:v', '4', thumb]).catch(() => (thumbOk = false));
    return { video, thumb: thumbOk ? thumb : null, start, end, segments: chosen.length, logos: used.logos.length, appMark: Boolean(used.appMark) };
  } catch (e) {
    // Recorte que falhou não deixa vídeo pela metade em data/clips.
    fs.rmSync(video, { force: true });
    fs.rmSync(thumb, { force: true });
    throw e;
  } finally {
    fs.rmSync(list, { force: true });
    fs.rmSync(joined, { force: true });
  }
}
