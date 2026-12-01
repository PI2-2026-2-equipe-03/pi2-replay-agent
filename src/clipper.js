// Recorta os últimos N segundos do buffer de uma câmera. Sem patrocinadores o corte não recodifica;
// com patrocinadores o vídeo é recodificado para receber as logos (marca d'água).
import fs from 'node:fs';
import path from 'node:path';
import { cutWithLogos, runFfmpeg } from './watermark.js';
import { log } from './log.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
 * Gera o vídeo dos `clipSeconds` ANTERIORES a `pressedAt`.
 * `logos` são as logos dos patrocinadores da quadra (ver Logos.forCourt); vazio = sem marca d'água.
 * @returns {Promise<{video:string, thumb:string|null, start:Date, end:Date, segments:number, logos:number}>}
 */
export async function makeClip({ cfg, recorder, pressedAt, id, logos = [] }) {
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
    // 4) Corta a janela exata e gera MP4 pronto para web, com as logos quando houver.
    //    Se a marca d'água falhar, o replay sai sem as logos em vez de ser perdido.
    const offset = Math.max(0, (start - chosen[0].start) / 1000);
    const dur = (end - start) / 1000;
    let applied = 0;
    if (logos.length) {
      try {
        await cutWithLogos({ bin: cfg.ffmpeg, input: joined, output: video, offset, duration: dur, logos });
        applied = logos.length;
      } catch (e) {
        log(`replay ${id}: marca d'água falhou (${e.message}); gerando sem as logos`);
      }
    }
    if (!applied) {
      await runFfmpeg(cfg.ffmpeg, ['-ss', offset.toFixed(2), '-i', joined, '-t', dur.toFixed(2),
        '-c', 'copy', '-movflags', '+faststart', video]);
    }
    // 5) Miniatura (frame do meio).
    let thumbOk = true;
    await runFfmpeg(cfg.ffmpeg, ['-ss', (dur / 2).toFixed(1), '-i', video, '-frames:v', '1', '-q:v', '4', thumb]).catch(() => (thumbOk = false));
    return { video, thumb: thumbOk ? thumb : null, start, end, segments: chosen.length, logos: applied };
  } finally {
    fs.rmSync(list, { force: true });
    fs.rmSync(joined, { force: true });
  }
}
