// Instância única por data_dir: trava em data/agent.lock com o PID do agente e dos ffmpeg filhos.
// Se o agente anterior foi encerrado à força (ex.: schtasks /End), os ffmpeg dele podem continuar
// vivos; o próximo agente encontra a trava abandonada e encerra esses órfãos antes de começar.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { log } from './log.js';

let lockFile = null;
let state = null;

/** Nome do executável do processo (minúsculo), ou null se ele não existe. */
export function processName(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
      const m = /^"([^"]+)","(\d+)"/m.exec(out);
      return m && Number(m[2]) === pid ? m[1].toLowerCase() : null;
    } catch {
      return null;
    }
  }
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code === 'ESRCH') return null;
  }
  try {
    return path.basename(fs.readlinkSync(`/proc/${pid}/exe`)).toLowerCase();
  } catch {
    return 'desconhecido';
  }
}

// O PID pode ter sido reaproveitado por outro programa: confere o executável antes de decidir.
const isAgent = (pid) => {
  const name = processName(pid);
  return name !== null && (name.startsWith('node') || name === 'desconhecido');
};
const isFfmpeg = (pid) => processName(pid)?.startsWith('ffmpeg') ?? false;

function readLock(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeLock() {
  if (state) fs.writeFileSync(lockFile, JSON.stringify(state, null, 2));
}

/** Assume a trava do data_dir; lança erro se outro agente vivo já a possui. */
export function acquireInstanceLock(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  lockFile = path.join(dataDir, 'agent.lock');
  const previous = readLock(lockFile);
  if (previous && previous.pid !== process.pid) {
    if (isAgent(previous.pid)) {
      throw new Error(`outro agente (PID ${previous.pid}) já está rodando nesta pasta (${dataDir}); encerre-o antes de iniciar outro`);
    }
    for (const pid of previous.ffmpeg ?? []) {
      if (!isFfmpeg(pid)) continue;
      try {
        process.kill(pid);
        log(`ffmpeg órfão do agente anterior (PID ${previous.pid}) encerrado: PID ${pid}`);
      } catch (e) {
        log(`não foi possível encerrar o ffmpeg órfão PID ${pid}: ${e.message}`);
      }
    }
  }
  state = { pid: process.pid, started_at: new Date().toISOString(), ffmpeg: [] };
  writeLock();
  process.on('exit', releaseInstanceLock);
}

/** Registra um ffmpeg filho, para ser encerrado pelo próximo agente se este morrer à força. */
export function trackChild(pid) {
  if (!state || !pid) return;
  state.ffmpeg.push(pid);
  writeLock();
}

export function untrackChild(pid) {
  if (!state || !pid) return;
  state.ffmpeg = state.ffmpeg.filter((p) => p !== pid);
  writeLock();
}

export function releaseInstanceLock() {
  if (!state) return;
  if (readLock(lockFile)?.pid === process.pid) fs.rmSync(lockFile, { force: true });
  state = null;
}
