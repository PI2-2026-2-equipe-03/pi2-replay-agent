// Agente de replay: node src/index.js [--config caminho/config.json]
import path from 'node:path';
import { execFile } from 'node:child_process';
import { loadConfig } from './config.js';
import { initLog, log } from './log.js';
import { Agent } from './agent.js';
import { startServer } from './server.js';
import { acquireInstanceLock } from './instance.js';

const VERSION = '0.4.1';
const argIdx = process.argv.indexOf('--config');
const cfg = loadConfig(argIdx > 0 ? process.argv[argIdx + 1] : undefined);
initLog(path.join(cfg.data_dir, 'logs'));
log(`repeteco-replay-agent ${VERSION} (node ${process.version}, ${process.platform}) · API ${cfg.api_url} · arena ${cfg.codigo_arena}`);

execFile(cfg.ffmpeg, ['-version'], { windowsHide: true }, (err, out) => {
  if (err) log(`ATENÇÃO: ffmpeg não encontrado (${cfg.ffmpeg}): ${err.message}`);
  else log(out.split('\n')[0]);
});

// Erros de inicialização que repetir não resolve: registra e encerra sem subir as câmeras.
function fatal(message) {
  log(`não foi possível iniciar: ${message}`);
  process.exit(1);
}

// Ordem: trava do data_dir → porta → câmeras. Assim um agente duplicado não chega a abrir o ffmpeg.
try {
  acquireInstanceLock(cfg.data_dir);
} catch (e) {
  fatal(e.message);
}

const agent = new Agent(cfg);
// O painel sobe antes das câmeras, para mostrar o estado mesmo se a API estiver fora.
try {
  await startServer(agent, cfg.listen_port);
} catch (e) {
  fatal(e.code === 'EADDRINUSE'
    ? `porta ${cfg.listen_port} em uso; outro agente já está rodando? Encerre-o ou mude listen_port no config.json`
    : `não foi possível abrir a porta ${cfg.listen_port}: ${e.message}`);
}
log(`painel e API local em http://localhost:${cfg.listen_port}  (botão: POST /api/replay?quadra=<n ou id_quadra>)`);

async function boot() {
  for (;;) {
    try {
      await agent.start();
      return;
    } catch (e) {
      agent.state = `erro: ${e.message}`;
      log(`não foi possível iniciar: ${e.message}. Nova tentativa em 60s.`);
      await new Promise((r) => setTimeout(r, 60000));
    }
  }
}
boot();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log('encerrando…');
    agent.stop();
    setTimeout(() => process.exit(0), 500);
  });
}
// Erro não tratado deixa o agente num estado desconhecido: registra, encerra os ffmpeg e sai com
// erro. A tarefa agendada inicia o agente de novo (vigia a cada minuto).
function crash(kind, e) {
  log(`${kind}: ${e?.stack || e}. Encerrando para a tarefa agendada reiniciar o agente.`);
  agent.stop();
  process.exit(1);
}
process.on('uncaughtException', (e) => crash('erro não tratado', e));
process.on('unhandledRejection', (e) => crash('promessa rejeitada', e));
