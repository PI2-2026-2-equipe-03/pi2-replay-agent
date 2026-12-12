// Execução do ffmpeg para tarefas curtas (recorte, miniatura, validação de imagens). O buffer, que
// roda continuamente, tem a própria execução no recorder.js.
import { spawn } from 'node:child_process';

/** Executa o ffmpeg e devolve o stderr; rejeita se sair com erro (exceto quando `allowFail`). */
export function runFfmpeg(bin, args, { timeoutMs = 60000, allowFail = false, loglevel = 'error' } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ['-hide_banner', '-loglevel', loglevel, '-nostdin', '-y', ...args], { windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    const t = setTimeout(() => p.kill(), timeoutMs);
    p.on('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
    p.on('exit', (code) => {
      clearTimeout(t);
      if (code === 0 || allowFail) resolve(err);
      else reject(new Error(err.trim().split('\n').slice(-3).join(' ') || `ffmpeg saiu com código ${code}`));
    });
  });
}
