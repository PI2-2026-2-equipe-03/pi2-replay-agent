// Utilitários compartilhados pelos testes (não é um arquivo de teste: não casa com *.test.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';

// Referência original: testes que simulam falhas em fs.rmSync não afetam a limpeza.
const rmSync = fs.rmSync;

/** Pasta temporária removida ao fim do teste. */
export function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-agent-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Silencia o log do agente (console.log) e devolve o mock para inspecionar as mensagens. */
export function quiet() {
  return mock.method(console, 'log', () => {});
}

/** Mensagens registradas pelo log do agente desde o início do arquivo de teste. */
export const logged = (logMock) => logMock.mock.calls.map((c) => String(c.arguments[0]));

/** Espera a condição ficar verdadeira, cedendo o loop de eventos (não depende de setTimeout). */
export async function until(condition, attempts = 200) {
  for (let i = 0; i < attempts; i++) {
    if (condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('condição não atendida a tempo');
}
