// Log do agente: console e data/logs/agent.log. A escrita é síncrona (o volume é baixo), para nada
// se perder num encerramento abrupto, e o arquivo é rotacionado por tamanho durante a execução.
import fs from 'node:fs';
import path from 'node:path';
import { stamp } from './util.js';

const MAX_BYTES = 10 * 1024 * 1024;

let file = null;
let size = 0;
let maxBytes = MAX_BYTES;

/** Passa a gravar em `dir`/agent.log; acima de `maxBytes`, o atual vira agent.log.1 (um anterior). */
export function initLog(dir, options = {}) {
  fs.mkdirSync(dir, { recursive: true });
  file = path.join(dir, 'agent.log');
  maxBytes = options.maxBytes ?? MAX_BYTES;
  try {
    size = fs.statSync(file).size;
  } catch {
    size = 0;
  }
}

function rotate() {
  try {
    fs.renameSync(file, file + '.1');
    size = 0;
  } catch {
    // Arquivo aberto por outro programa sem permitir renomear: tenta de novo na próxima linha.
  }
}

export function log(...args) {
  const line = `${stamp(new Date(), '-', ' ', ':')} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
  console.log(line);
  if (!file) return;
  if (size >= maxBytes) rotate();
  try {
    fs.appendFileSync(file, line + '\n');
    size += Buffer.byteLength(line) + 1;
  } catch {
    // Falha no disco não pode derrubar o agente; a linha ainda saiu no console.
  }
}
