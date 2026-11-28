import fs from 'node:fs';
import path from 'node:path';

let stream = null;

export function initLog(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'agent.log');
  // Rotação simples: acima de 10 MB, guarda 1 arquivo anterior.
  try {
    if (fs.statSync(file).size > 10 * 1024 * 1024) fs.renameSync(file, file + '.1');
  } catch {}
  stream = fs.createWriteStream(file, { flags: 'a' });
}

function ts() {
  const d = new Date();
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Grava o que estiver pendente no arquivo de log (usar antes de process.exit). */
export function closeLog() {
  return new Promise((resolve) => (stream ? stream.end(resolve) : resolve()));
}

export function log(...args) {
  const line = `${ts()} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
  console.log(line);
  stream?.write(line + '\n');
}
