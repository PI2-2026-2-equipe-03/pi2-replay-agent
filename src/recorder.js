// Buffer circular por câmera: um ffmpeg grava pedaços .ts de N segundos.
// Vigia reinicia o ffmpeg se ele cair ou parar de produzir pedaços.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { log } from './log.js';
import { trackChild, untrackChild } from './instance.js';

const SEG_RE = /^(\d{8})-(\d{6})\.ts$/;

/** Início do pedaço a partir do nome AAAAMMDD-HHMMSS.ts (hora local), ou null se não for um pedaço. */
export function parseSegName(name) {
  const m = SEG_RE.exec(name);
  if (!m) return null;
  const [d, t] = [m[1], m[2]];
  return new Date(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +t.slice(0, 2), +t.slice(2, 4), +t.slice(4, 6));
}

function sanitize(s) {
  return String(s).replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function describeSource(src) {
  // Até o último @ antes do caminho: a própria senha pode ter @.
  if (src.startsWith('rtsp://')) return src.replace(/^rtsp:\/\/[^/]*@/, 'rtsp://***@');
  return src;
}

/**
 * Fonte usada no relógio da imagem de teste, ou null se não houver nenhuma conhecida.
 * O drawtext sem fontfile cai no fontconfig, que no Windows não tem configuração padrão: o ffmpeg
 * trava (código 3221225477) em vez de avisar. Por isso sempre passamos um arquivo de fonte.
 */
export function findOverlayFont(exists = fs.existsSync, env = process.env, platform = process.platform) {
  const win = env.WINDIR || env.SystemRoot || 'C:/Windows';
  const candidates = platform === 'win32'
    ? [`${win}/Fonts/arial.ttf`, `${win}/Fonts/segoeui.ttf`, `${win}/Fonts/tahoma.ttf`]
    : platform === 'darwin'
      ? ['/System/Library/Fonts/Supplemental/Arial.ttf', '/Library/Fonts/Arial.ttf']
      : ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/dejavu/DejaVuSans.ttf', '/usr/share/fonts/TTF/DejaVuSans.ttf'];
  return candidates.find((f) => exists(f)) ?? null;
}

/** Filtro drawtext do relógio: barras viram "/" e os ":" do caminho são escapados para o ffmpeg. */
export function overlayFilter(label, fontFile) {
  const font = fontFile.replace(/\\/g, '/').replace(/:/g, '\\:');
  return `drawtext=fontfile='${font}':text='${label}  %{localtime\\:%T}':fontsize=72:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=12:x=40:y=40`;
}

export class Recorder {
  constructor(cfg, cam) {
    this.cfg = cfg;
    this.cam = cam; // { quadra, name, source }
    this.dir = path.join(cfg.data_dir, 'buffer', sanitize(cam.quadra));
    this.logFile = path.join(cfg.data_dir, 'logs', `ffmpeg-${sanitize(cam.quadra)}.log`);
    this.fontFile = findOverlayFont();
    // Relógio na imagem da fonte de teste. Sem fonte conhecida fica desligado, e também se o drawtext falhar.
    this.overlay = Boolean(this.fontFile);
    this.proc = null;
    this.running = false;
    this.restarts = 0;
    this.lastError = '';
    this.stopped = false;
  }

  start() {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
    for (const s of this.segments()) this.removeSegment(s.path);
    this.cleanupTimer = setInterval(() => this.cleanup(), 5000);
    this.backoff = 1000;
    this.quickFails = 0;
    this.spawnFfmpeg();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.cleanupTimer);
    clearInterval(this.watchTimer);
    this.proc?.kill();
  }

  args() {
    const c = this.cfg;
    const gop = String(Math.max(15, Math.round((30 * c.segment_seconds) / 2)));
    const encode = ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p',
      '-g', gop, '-keyint_min', gop, '-sc_threshold', '0', '-b:v', '4M', '-an'];
    const a = ['-hide_banner', '-loglevel', 'warning', '-nostdin'];
    const src = this.cam.source;

    if (src === 'test') {
      a.push('-re', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30');
      if (this.overlay) {
        const label = this.cam.name.replace(/[:'\\%]/g, ' ');
        a.push('-vf', overlayFilter(label, this.fontFile));
      }
      a.push(...encode);
    } else if (src.startsWith('file:')) {
      a.push('-re', '-stream_loop', '-1', '-i', src.slice(5), '-map', '0:v:0', ...encode);
    } else {
      if (src.startsWith('rtsp://')) a.push('-rtsp_transport', 'tcp', '-timeout', '5000000');
      a.push('-i', src, '-map', '0:v:0', '-c:v', 'copy', '-an'); // DVR real: sem recodificar
    }
    a.push('-f', 'segment', '-segment_time', String(c.segment_seconds), '-segment_format', 'mpegts',
      '-reset_timestamps', '1', '-strftime', '1', path.join(this.dir, '%Y%m%d-%H%M%S.ts'));
    return a;
  }

  spawnFfmpeg() {
    if (this.stopped) return;
    const started = Date.now();
    const out = fs.openSync(this.logFile, 'w');
    const p = spawn(this.cfg.ffmpeg, this.args(), { stdio: ['ignore', out, out], windowsHide: true });
    this.proc = p;
    this.running = true;
    trackChild(p.pid);
    log(`[${this.cam.name}] gravando buffer de ${describeSource(this.cam.source)}`);

    clearInterval(this.watchTimer);
    this.watchTimer = setInterval(() => {
      if (Date.now() - started < this.cfg.stall_seconds * 1000) return;
      if (this.lastSegmentAgeMs() > this.cfg.stall_seconds * 1000) {
        this.lastError = `vigia: sem pedaço novo há ${Math.round(this.lastSegmentAgeMs() / 1000)}s`;
        log(`[${this.cam.name}] ${this.lastError}; reiniciando ffmpeg`);
        p.kill();
      }
    }, 1000);

    const onEnd = (why) => {
      if (this.proc !== p) return;
      untrackChild(p.pid);
      fs.closeSync(out);
      clearInterval(this.watchTimer);
      this.running = false;
      this.proc = null;
      if (this.stopped) return;
      this.restarts++;
      if (why) this.lastError = why;
      // drawtext pode falhar por falta de fonte no Windows: desliga o relógio e tenta de novo.
      if (Date.now() - started < 5000) {
        this.quickFails++;
        if (this.quickFails >= 2 && this.overlay && this.cam.source === 'test') {
          log(`[${this.cam.name}] desativando o relógio na imagem (drawtext indisponível?)`);
          this.overlay = false;
          this.quickFails = 0;
        }
      } else {
        this.quickFails = 0;
        this.backoff = 1000;
      }
      log(`[${this.cam.name}] ffmpeg parou (${why || 'sem código'}); reiniciando em ${this.backoff / 1000}s`);
      setTimeout(() => this.spawnFfmpeg(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30000);
    };
    p.on('error', (e) => onEnd(`não foi possível iniciar o ffmpeg (${this.cfg.ffmpeg}): ${e.message}`));
    p.on('exit', (code, sig) => onEnd(code != null ? `código ${code}` : `sinal ${sig}`));
  }

  /** Pedaços em ordem cronológica, com início preciso (mtime do pedaço anterior). */
  segments() {
    let names;
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const segs = [];
    for (const name of names) {
      const start = parseSegName(name);
      if (!start) continue;
      const p = path.join(this.dir, name);
      let mtime;
      try {
        mtime = fs.statSync(p).mtime;
      } catch {
        continue;
      }
      segs.push({ path: p, start, mtime });
    }
    segs.sort((a, b) => a.start - b.start);
    // O nome tem precisão de segundo; o pedaço anterior fecha exatamente quando este começa.
    for (let i = 1; i < segs.length; i++) {
      const m = segs[i - 1].mtime;
      const diff = m - segs[i].start;
      if (diff >= 0 && diff < 1500) segs[i].start = m;
    }
    return segs;
  }

  lastSegmentAgeMs() {
    const segs = this.segments();
    if (!segs.length) return Infinity;
    return Date.now() - Math.max(...segs.map((s) => s.mtime.getTime()));
  }

  cleanup() {
    const limit = Date.now() - this.cfg.buffer_seconds * 1000;
    for (const s of this.segments()) if (s.start.getTime() < limit) this.removeSegment(s.path);
  }

  /** No Windows, um pedaço aberto por outro processo não pode ser apagado: mantém e avisa uma vez. */
  removeSegment(file) {
    try {
      fs.rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== 'EPERM' && e.code !== 'EBUSY') throw e;
      if (!this.busyWarned) {
        this.busyWarned = true;
        log(`[${this.cam.name}] pedaço em uso por outro processo, mantido no buffer: ${path.basename(file)} (${e.code})`);
      }
    }
  }

  status() {
    const age = this.lastSegmentAgeMs();
    return {
      quadra: this.cam.quadra,
      name: this.cam.name,
      source: describeSource(this.cam.source),
      running: this.running,
      restarts: this.restarts,
      segments: this.segments().length,
      last_segment_age_seconds: Number.isFinite(age) ? Math.round(age / 100) / 10 : 9999,
      last_error: this.lastError || undefined,
    };
  }
}
