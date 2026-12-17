// Núcleo do agente: buffers por quadra, clique → recorte → fila → envio via API.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Recorder } from './recorder.js';
import { makeClip } from './clipper.js';
import { describeComposition, resolveComposition } from './composition.js';
import { Api, ApiError } from './api.js';
import { Queue } from './queue.js';
import { Logos, appMarkFiles } from './watermark.js';
import { VERSION } from './config.js';
import { log } from './log.js';
import { createLimiter, freeBytes, sleep, stamp } from './util.js';

// Intervalo da manutenção: busca de novo os patrocinadores e a composição das câmeras (mudanças no
// cadastro sem reiniciar o agente) e confere o espaço em disco.
const MAINTENANCE_MS = 10 * 60_000;
// Recortes simultâneos: cada um recodifica o vídeo (libx264). Sem limite, cliques em várias quadras
// ao mesmo tempo saturam a CPU e atrapalham os ffmpeg que gravam o buffer.
const MAX_PARALLEL_CLIPS = 2;
// Abaixo disso, o agente avisa no log (o buffer e os replays na fila dependem do disco).
export const LOW_DISK_BYTES = 2 * 1024 ** 3;

export class Agent {
  constructor(cfg) {
    this.cfg = cfg;
    this.api = new Api(cfg);
    this.queue = new Queue(path.join(cfg.data_dir, 'db', 'replays.json'));
    this.logos = new Logos(cfg);
    this.appMark = appMarkFiles(); // marca da aplicação; sem os arquivos, o replay sai sem ela
    if (!this.appMark) log('marca da aplicação não encontrada em assets/marca-dagua; replays sem a marca');
    this.recorders = new Map(); // id_quadra -> Recorder
    this.compositions = new Map(); // id_camera -> { raw, composition }
    this.order = [];
    this.arenaName = '';
    this.state = 'iniciando';
    this.lastPress = new Map();
    this.uploading = false;
    this.pending = [];
    this.attempts = new Map();
    this.clipSlots = createLimiter(MAX_PARALLEL_CLIPS);
    this.lowDisk = false;
  }

  /** Carrega quadras/câmeras da API (com cache local se a API estiver fora). */
  async loadConfig() {
    const cache = this.configCache();
    for (let attempt = 1; ; attempt++) {
      try {
        const rc = await this.api.config();
        this.saveConfig(rc);
        log(`configuração recebida da API: arena "${rc.arena.nome}" (${rc.arena.codigo_arena}), ${rc.quadras.length} quadra(s)`);
        return rc;
      } catch (e) {
        if (e instanceof ApiError && e.permanent) {
          throw new Error(`API recusou a configuração da arena ${this.cfg.codigo_arena}: ${e.message}`, { cause: e });
        }
        const cached = this.readCachedConfig(cache);
        if (cached) {
          log(`API indisponível (${e.message}); usando a última configuração salva`);
          return cached;
        }
        this.state = `aguardando a API (${e.message})`;
        log(`API indisponível (${e.message}); nova tentativa em 10s (tentativa ${attempt})`);
        await sleep(10000);
      }
    }
  }

  configCache() {
    return path.join(this.cfg.data_dir, 'remote-config.json');
  }

  saveConfig(rc) {
    fs.mkdirSync(this.cfg.data_dir, { recursive: true });
    fs.writeFileSync(this.configCache(), JSON.stringify(rc, null, 2));
  }

  /** Baixa as logos dos patrocinadores sem travar a inicialização; falhas só vão para o log. */
  syncLogos(quadras) {
    return this.logos.sync(quadras).catch((e) => log(`logos dos patrocinadores não atualizadas: ${e.message}`));
  }

  /** Guarda a composição de cada câmera; vale a partir do próximo recorte. Só registra o que mudou. */
  setCompositions(quadras) {
    for (const q of quadras) {
      if (!q.camera) continue;
      const raw = JSON.stringify(q.camera.composicao ?? null);
      if (this.compositions.get(q.camera.id_camera)?.raw === raw) continue;
      const { composition, warnings } = resolveComposition(q.camera.composicao);
      this.compositions.set(q.camera.id_camera, { raw, composition });
      for (const w of warnings) log(`[${q.nome}] composição: ${w}`);
      log(`[${q.nome}] composição${raw === 'null' ? ' padrão' : ''}: ${describeComposition(composition)}`);
    }
  }

  /** Busca de novo a configuração para atualizar composições e patrocinadores (as quadras só mudam ao reiniciar). */
  async refreshRemoteConfig() {
    try {
      const rc = await this.api.config();
      this.saveConfig(rc);
      this.setCompositions(rc.quadras);
      await this.syncLogos(rc.quadras);
    } catch (e) {
      log(`configuração não atualizada (${e.message}); mantendo as composições e logos atuais`);
    }
  }

  /** Cache salvo só vale para a arena do config.json (caches sem codigo_arena são de versões anteriores). */
  readCachedConfig(cache) {
    if (!fs.existsSync(cache)) return null;
    const rc = JSON.parse(fs.readFileSync(cache, 'utf8'));
    if (rc.arena?.codigo_arena === this.cfg.codigo_arena) return rc;
    log(`configuração salva ignorada: é de outra arena (${rc.arena?.codigo_arena ?? 'sem código'}), não de ${this.cfg.codigo_arena}`);
    return null;
  }

  resolveSource(id) {
    id = String(id).trim();
    if (id === 'test' || id.startsWith('file:') || id.startsWith('rtsp://')) return id;
    if (/^\d+$/.test(id)) {
      if (!this.cfg.dvr_rtsp_template) throw new Error(`identificador "${id}" é canal do DVR, mas dvr_rtsp_template não está configurado`);
      return this.cfg.dvr_rtsp_template.replaceAll('{canal}', id);
    }
    throw new Error(`identificador de câmera não reconhecido: "${id}"`);
  }

  async start() {
    const rc = await this.loadConfig();
    this.arenaName = rc.arena.nome;
    this.setCompositions(rc.quadras);
    this.syncLogos(rc.quadras);
    this.checkDisk();
    this.refreshTimer = setInterval(() => {
      this.refreshRemoteConfig();
      this.checkDisk();
    }, MAINTENANCE_MS);
    this.refreshTimer.unref();
    for (const q of rc.quadras) {
      if (!q.camera) {
        log(`quadra "${q.nome}" sem câmera ativa: ignorada`);
        continue;
      }
      let source;
      try {
        source = this.resolveSource(q.camera.identificador);
      } catch (e) {
        log(`quadra "${q.nome}": ${e.message}: ignorada`);
        continue;
      }
      const rec = new Recorder(this.cfg, { quadra: q.id_quadra, camera: q.camera.id_camera, name: q.nome, source });
      this.recorders.set(q.id_quadra, rec);
      this.order.push(q.id_quadra);
    }
    if (!this.order.length) throw new Error('nenhuma quadra com câmera ativa nesta arena');
    this.order.forEach((q, i) => log(`  quadra ${i + 1}: ${this.recorders.get(q).cam.name} (${q})`));
    for (const r of this.recorders.values()) r.start();

    // Retoma o que ficou pendente em execuções anteriores.
    for (const r of this.queue.byStatus('processando')) {
      this.queue.save({ ...r, status: 'erro', error: 'agente reiniciou durante o recorte' });
    }
    this.cleanupClips();
    for (const r of this.queue.byStatus('pendente')) this.enqueue(r.id);
    this.state = 'ok';
  }

  clipsDir() {
    return path.join(this.cfg.data_dir, 'clips');
  }

  /**
   * Apaga de data/clips o que não vai mais ser enviado: sobras de recortes interrompidos e vídeos
   * de replays com erro. Mantém os pendentes e, com keep_local_clips, todos os da fila.
   */
  cleanupClips() {
    const keep = new Set();
    for (const r of this.queue.list(Infinity)) {
      if (r.status !== 'pendente' && !this.cfg.keep_local_clips) continue;
      for (const f of [r.local_video, r.local_thumb]) if (f) keep.add(path.resolve(f));
    }
    let names;
    try {
      names = fs.readdirSync(this.clipsDir());
    } catch {
      return;
    }
    let removed = 0;
    for (const name of names) {
      const file = path.resolve(this.clipsDir(), name);
      if (keep.has(file)) continue;
      try {
        fs.rmSync(file, { force: true, recursive: true });
        removed++;
      } catch (e) {
        log(`clipe antigo não apagado: ${name} (${e.code || e.message})`);
      }
    }
    if (removed) log(`${removed} arquivo(s) antigo(s) apagado(s) de ${this.clipsDir()}`);
  }

  /** Avisa no log quando o espaço livre fica abaixo de LOW_DISK_BYTES (e quando volta ao normal). */
  checkDisk() {
    const free = freeBytes(this.cfg.data_dir);
    if (free === null) return;
    const low = free < LOW_DISK_BYTES;
    if (low && !this.lowDisk) log(`ATENÇÃO: pouco espaço em disco (${Math.round(free / 1024 ** 2)} MB livres em ${this.cfg.data_dir})`);
    if (!low && this.lowDisk) log(`espaço em disco normalizado (${Math.round(free / 1024 ** 2)} MB livres)`);
    this.lowDisk = low;
  }

  /** Apaga o vídeo e a miniatura locais do replay, salvo com keep_local_clips. */
  removeLocalFiles(r) {
    if (this.cfg.keep_local_clips) return;
    for (const f of [r.local_video, r.local_thumb]) if (f) fs.rmSync(f, { force: true });
  }

  stop() {
    clearInterval(this.refreshTimer);
    for (const r of this.recorders.values()) r.stop();
  }

  name(q) {
    return this.recorders.get(q)?.cam.name ?? q;
  }

  /** "1" = primeira quadra; também aceita o id_quadra. */
  resolve(q) {
    if (this.recorders.has(q)) return q;
    const n = Number(q);
    if (Number.isInteger(n) && n >= 1 && n <= this.order.length) return this.order[n - 1];
    return null;
  }

  press(q) {
    const pressedAt = new Date();
    const quadra = this.resolve(q);
    if (!quadra) return { code: 404, body: { error: { code: 'COURT_NOT_FOUND', message: 'Quadra desconhecida' }, quadra: q } };
    const last = this.lastPress.get(quadra);
    if (last && pressedAt - last < this.cfg.debounce_seconds * 1000) {
      return { code: 429, body: { error: { code: 'DEBOUNCED', message: 'Clique ignorado (bloqueio contra cliques repetidos)' }, quadra: q } };
    }
    this.lastPress.set(quadra, pressedAt);

    const id = `${stamp(pressedAt)}-${crypto.randomBytes(3).toString('hex')}`;
    const r = { id, quadra, pressed_at: pressedAt, status: 'processando' };
    this.queue.save(r);
    log(`[${this.name(quadra)}] BOTÃO às ${pressedAt.toLocaleTimeString('pt-BR')}.${String(pressedAt.getMilliseconds()).padStart(3, '0')} -> replay ${id}`);
    this.process(r).catch((e) => log(`[${this.name(quadra)}] erro inesperado: ${e.stack || e}`));
    return { code: 202, body: { id, quadra, status: r.status, pressed_at: pressedAt.toISOString() } };
  }

  async process(r) {
    try {
      const res = await this.clipSlots(() => makeClip({
        cfg: this.cfg, recorder: this.recorders.get(r.quadra), pressedAt: r.pressed_at, id: r.id,
        logos: this.logos.forCourt(r.quadra), appMark: this.appMark,
        composition: this.compositions.get(this.recorders.get(r.quadra).cam.camera)?.composition,
      }));
      Object.assign(r, {
        clip_start: res.start,
        clip_end: res.end,
        duration_s: (res.end - res.start) / 1000,
        local_video: res.video,
        local_thumb: res.thumb,
        size_bytes: fs.statSync(res.video).size,
        status: 'pendente',
      });
      this.queue.save(r);
      log(`[${this.name(r.quadra)}] recorte pronto ${r.id} (${r.duration_s.toFixed(1)}s, ${res.segments} pedaços, ${res.logos} logo(s), ${res.appMark ? 'com' : 'sem'} marca, ${Date.now() - r.pressed_at}ms após o clique)`);
      this.enqueue(r.id);
    } catch (e) {
      this.queue.save({ ...r, status: 'erro', error: e.message });
      log(`[${this.name(r.quadra)}] erro no recorte ${r.id}: ${e.message}`);
    }
  }

  // ---- Fila de envio (um envio por vez; falhas reagendadas sem travar a fila) ----

  enqueue(id) {
    this.pending.push(id);
    this.drain();
  }

  async drain() {
    if (this.uploading) return;
    this.uploading = true;
    try {
      while (this.pending.length) {
        const id = this.pending.shift();
        const r = this.queue.get(id);
        if (!r || r.status !== 'pendente') continue;
        try {
          await this.upload(r);
          Object.assign(r, { status: 'enviado', error: undefined, uploaded_at: new Date() });
          this.queue.save(r);
          this.attempts.delete(id);
          log(`[${this.name(r.quadra)}] ✔ replay disponível ${r.id} (${Date.now() - r.pressed_at}ms após o clique) ${r.video_url}`);
          this.removeLocalFiles(r);
        } catch (e) {
          if (e instanceof ApiError && e.permanent) {
            this.queue.save({ ...r, status: 'erro', error: e.message });
            this.removeLocalFiles(r);
            log(`[${this.name(r.quadra)}] ✖ envio de ${r.id} recusado de forma definitiva: ${e.message}`);
            // Replay já criado no backend: descarta para não ficar 'pendente' até a retenção (best effort).
            if (r.id_replay) {
              this.api
                .discard(r.id_replay, e.message)
                .then(() => log(`[${this.name(r.quadra)}] replay ${r.id_replay} descartado no backend`))
                .catch((err) => log(`[${this.name(r.quadra)}] não foi possível descartar ${r.id_replay}: ${err.message}`));
            }
            continue;
          }
          const n = (this.attempts.get(id) || 0) + 1;
          this.attempts.set(id, n);
          const wait = Math.min(n * n, 120);
          this.queue.save({ ...r, error: `tentativa ${n}: ${e.message}` });
          log(`[${this.name(r.quadra)}] falha no envio ${r.id} (${e.message}); nova tentativa em ${wait}s`);
          setTimeout(() => this.enqueue(id), wait * 1000);
        }
      }
    } finally {
      this.uploading = false;
    }
  }

  /** Cria o replay no banco, pede URLs pré-assinadas, envia direto ao armazenamento e confirma. */
  async upload(r) {
    if (!r.id_replay) {
      const rem = await this.api.createReplay(r.quadra, r.pressed_at);
      r.id_replay = rem.id_replay;
      this.queue.save(r);
      log(`[${this.name(r.quadra)}] registrado no banco: id_replay=${rem.id_replay} (${rem.data_geracao} ${rem.hora_geracao}, pendente)`);
    }
    let urls;
    try {
      urls = await this.api.uploadUrls(r.id_replay);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        // Já confirmado numa execução anterior?
        const rem = await this.api.complete(r.id_replay).catch(() => null);
        if (rem) return this.setUrls(r, rem);
        throw new ApiError(410, e.message);
      }
      throw e;
    }
    await this.api.put(urls.video, r.local_video);
    if (r.local_thumb && fs.existsSync(r.local_thumb)) {
      await this.api.put(urls.thumb, r.local_thumb).catch((e) => log(`miniatura de ${r.id} não enviada: ${e.message}`));
    }
    const rem = await this.api.complete(r.id_replay);
    this.setUrls(r, rem);
  }

  setUrls(r, rem) {
    r.video_url = rem.arquivo_url;
    r.thumb_url = rem.arquivo_url?.endsWith('.mp4') ? rem.arquivo_url.replace(/\.mp4$/, '.jpg') : undefined;
  }

  /** Segundos desde o último clique aceito em qualquer quadra, ou null se não houve clique. */
  secondsSinceLastPress() {
    if (!this.lastPress.size) return null;
    const last = Math.max(...[...this.lastPress.values()].map((d) => d.getTime()));
    return Math.round((Date.now() - last) / 1000);
  }

  status() {
    const free = freeBytes(this.cfg.data_dir);
    const clips = this.clipSlots.stats();
    return {
      agora: new Date().toISOString(),
      versao: VERSION,
      estado: this.state,
      arena: this.arenaName,
      destino: this.cfg.api_url,
      clip_seconds: this.cfg.clip_seconds,
      disco_livre_mb: free === null ? null : Math.round(free / 1024 ** 2),
      // Usados pela atualização automática para só reiniciar o agente quando ele estiver ocioso.
      recortes_em_andamento: clips.active + clips.waiting,
      segundos_desde_ultimo_clique: this.secondsSinceLastPress(),
      cameras: this.order.map((q) => this.recorders.get(q).status()),
    };
  }

  replays(limit = 50) {
    return this.queue.list(limit).map((r) => this.dto(r));
  }

  dto(r) {
    return {
      id: r.id,
      id_replay: r.id_replay,
      quadra: r.quadra,
      quadra_nome: this.name(r.quadra),
      pressed_at: r.pressed_at,
      clip_start: r.clip_start,
      clip_end: r.clip_end,
      duration_s: r.duration_s,
      size_bytes: r.size_bytes,
      status: r.status,
      error: r.error,
      video_url: r.status === 'enviado' ? r.video_url : undefined,
      thumb_url: r.status === 'enviado' ? r.thumb_url : undefined,
    };
  }
}
