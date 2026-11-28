// Cliente da API Node (servidor na nuvem). Usa o fetch nativo do Node 18+.
import fs from 'node:fs';

export class ApiError extends Error {
  constructor(status, msg) {
    super(`API ${status}: ${msg}`);
    this.status = status;
  }
  /** Erro definitivo: repetir não resolve (ex.: quadra apagada, token inválido). */
  get permanent() {
    return this.status >= 400 && this.status < 500 && ![408, 409, 429].includes(this.status);
  }
}

export class Api {
  constructor(cfg) {
    this.base = cfg.api_url;
    this.token = cfg.agent_token;
    this.arena = cfg.codigo_arena;
  }

  async call(method, path, body) {
    const res = await fetch(this.base + path, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    // Formato padrão do backend: { error: { code, message } }
    if (!res.ok) throw new ApiError(res.status, json?.error?.message || json?.message || text.slice(0, 300));
    return json;
  }

  config() {
    return this.call('GET', `/api/agent/arenas/${this.arena}/config`);
  }
  createReplay(idQuadra, pressedAt) {
    return this.call('POST', '/api/agent/replays', { id_quadra: idQuadra, pressed_at: pressedAt.toISOString() });
  }
  uploadUrls(idReplay) {
    return this.call('POST', `/api/agent/replays/${idReplay}/upload-urls`, {});
  }
  complete(idReplay) {
    return this.call('POST', `/api/agent/replays/${idReplay}/complete`, {});
  }
  /** Descarta o replay pendente no backend e registra a falha no log de gravação. */
  discard(idReplay, reason) {
    return this.call('DELETE', `/api/agent/replays/${idReplay}`, { reason: String(reason).slice(0, 500) });
  }

  /** Envia o arquivo para a URL pré-assinada (R2/S3 ou armazenamento local do servidor). */
  async put(presigned, file) {
    const data = fs.readFileSync(file); // ~15–20 MB: cabe em memória sem problema
    const res = await fetch(presigned.url, {
      method: presigned.method || 'PUT',
      headers: presigned.headers || {}, // Content-Length é definido automaticamente (corpo Buffer)
      body: data,
      signal: AbortSignal.timeout(10 * 60 * 1000),
    });
    if (!res.ok) throw new ApiError(res.status, 'upload: ' + (await res.text()).slice(0, 300));
  }
}
