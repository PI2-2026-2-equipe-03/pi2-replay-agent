// HTTP local: botão (POST /api/replay?quadra=…), status, lista e painel.
// Só o endpoint do botão atende a rede local; o painel e as rotas de leitura atendem só este PC.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** A requisição veio deste PC (loopback)? */
export const isLocal = (address) => LOOPBACK.has(address);

export function startServer(agent, port) {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'));

  // Sem cabeçalhos CORS: o painel é servido pela mesma origem, e um site aberto no navegador do PC
  // não deve conseguir disparar replays nem ler o estado do agente.
  const send = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body, null, 2));
  };
  // Mesmo formato de erro do backend: { error: { code, message } }
  const fail = (res, code, errorCode, message) => send(res, code, { error: { code: errorCode, message } });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/api/replay') {
        if (req.method !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use POST');
        if (agent.state !== 'ok') return fail(res, 503, 'AGENT_NOT_READY', `Agente não está pronto: ${agent.state}`);
        const r = agent.press(url.searchParams.get('quadra') || '');
        return send(res, r.code, r.body);
      }
      if (!isLocal(req.socket.remoteAddress)) return fail(res, 403, 'FORBIDDEN', 'Disponível só no PC do agente');
      if (url.pathname === '/api/status') return send(res, 200, agent.status());
      if (url.pathname === '/api/replays') return send(res, 200, agent.replays());
      if (url.pathname.startsWith('/api/replays/')) {
        const r = agent.queue.get(decodeURIComponent(url.pathname.slice('/api/replays/'.length)));
        return r ? send(res, 200, agent.dto(r)) : fail(res, 404, 'NOT_FOUND', 'Não encontrado');
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(indexHtml);
      }
      fail(res, 404, 'NOT_FOUND', 'Não encontrado');
    } catch (e) {
      fail(res, 500, 'INTERNAL_ERROR', e.message);
    }
  });
  // Resolve só quando a porta abre: porta ocupada (EADDRINUSE) vira erro para quem chamou.
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}
