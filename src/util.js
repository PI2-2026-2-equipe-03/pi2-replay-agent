// Utilitários gerais do agente.
import fs from 'node:fs';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const pad = (n) => String(n).padStart(2, '0');

/**
 * Data e hora locais com os separadores dados: stamp(d) = "20261212-153000";
 * stamp(d, '-', ' ', ':') = "2026-12-12 15:30:00".
 */
export function stamp(d, dateSep = '', middle = '-', timeSep = '') {
  const date = [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join(dateSep);
  const time = [pad(d.getHours()), pad(d.getMinutes()), pad(d.getSeconds())].join(timeSep);
  return date + middle + time;
}

/**
 * Limita quantas tarefas rodam ao mesmo tempo: `run(fn)` espera uma vaga, executa `fn` e devolve o
 * resultado dela. As tarefas que chegam sem vaga esperam na ordem de chegada.
 */
export function createLimiter(max) {
  let active = 0;
  const waiting = [];
  const next = () => {
    if (active >= max || !waiting.length) return;
    active++;
    const { fn, resolve, reject } = waiting.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active--;
        next();
      });
  };
  const run = (fn) =>
    new Promise((resolve, reject) => {
      waiting.push({ fn, resolve, reject });
      next();
    });
  run.stats = () => ({ active, waiting: waiting.length });
  return run;
}

/** Espaço livre (bytes) no disco de `dir`, ou null se não for possível medir. */
export function freeBytes(dir) {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}
