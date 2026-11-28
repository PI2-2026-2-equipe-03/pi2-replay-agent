// Fila local persistente (JSON com gravação atômica). Sobrevive a reinícios e quedas de internet.
import fs from 'node:fs';
import path from 'node:path';

export class Queue {
  constructor(file) {
    this.file = file;
    this.items = new Map();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      for (const r of JSON.parse(fs.readFileSync(file, 'utf8'))) {
        for (const k of ['pressed_at', 'clip_start', 'clip_end', 'uploaded_at']) if (r[k]) r[k] = new Date(r[k]);
        this.items.set(r.id, r);
      }
    } catch {}
  }

  save(r) {
    this.items.set(r.id, { ...r });
    this.prune();
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify([...this.items.values()], null, 2));
    fs.renameSync(tmp, this.file);
  }

  get(id) {
    const r = this.items.get(id);
    return r ? { ...r } : null;
  }

  list(limit = 50) {
    return [...this.items.values()].sort((a, b) => b.pressed_at - a.pressed_at).slice(0, limit);
  }

  byStatus(st) {
    return [...this.items.values()].filter((r) => r.status === st);
  }

  /** Mantém só os 500 mais recentes já resolvidos (enviados/erro). */
  prune() {
    const done = [...this.items.values()].filter((r) => r.status === 'enviado' || r.status === 'erro');
    if (done.length <= 500) return;
    done.sort((a, b) => a.pressed_at - b.pressed_at);
    for (const r of done.slice(0, done.length - 500)) this.items.delete(r.id);
  }
}
