// Apoio à janela de configuração do instalador (windows/configure.ps1): validar o config.json,
// testar a API, buscar o DVR na rede e testar o canal.
//
//   node src/setup.js <defaults|validate|test-api|discover|test-dvr>
//
// A entrada é um JSON pelo stdin (nunca por argumento: a linha de comando dos processos é visível e
// há token e senha) e a saída é um JSON: { ok, data } ou { ok: false, error }.
import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, defaultFfmpeg, loadConfig } from './config.js';
import { Api } from './api.js';
import { runFfmpeg } from './ffmpeg.js';
import { describeSource } from './recorder.js';

const ONVIF_GROUP = { address: '239.255.255.250', port: 3702 };

export async function testApi({ api_url, agent_token, codigo_arena }) {
  const api = new Api({
    api_url: String(api_url ?? '').trim().replace(/\/$/, ''),
    agent_token: String(agent_token ?? '').trim(),
    codigo_arena: String(codigo_arena ?? '').trim().toUpperCase(),
  });
  const rc = await api.config();
  return {
    arena: rc.arena.nome,
    // O identificador pode ser um endereço RTSP com senha: só sai mascarado.
    courts: rc.quadras.map((q) => ({ name: q.nome, source: q.camera ? describeSource(String(q.camera.identificador)) : null })),
  };
}

/** Redes IPv4 privadas deste PC (endereços públicos nunca são varridos). */
export function localAddresses(interfaces = os.networkInterfaces()) {
  return Object.values(interfaces)
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal && isPrivate(i.address))
    .map((i) => i.address);
}

export const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);

/** Os demais endereços da faixa /24 de cada endereço local. */
export function subnetHosts(addresses) {
  const own = new Set(addresses);
  const prefixes = new Set(addresses.map((a) => a.slice(0, a.lastIndexOf('.') + 1)));
  return [...prefixes].flatMap((p) => Array.from({ length: 254 }, (_, i) => p + (i + 1))).filter((ip) => !own.has(ip));
}

function isOpen(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** Endereços com a porta TCP aberta, testando poucos por vez. */
export async function scanPort(hosts, port, { timeoutMs = 600, parallel = 64 } = {}) {
  const found = [];
  let next = 0;
  const worker = async () => {
    while (next < hosts.length) {
      const host = hosts[next++];
      if (await isOpen(host, port, timeoutMs)) found.push(host);
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  return found;
}

const probeMessage = () => `<?xml version="1.0" encoding="UTF-8"?>
<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
<e:Header><w:MessageID>uuid:${crypto.randomUUID()}</w:MessageID><w:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To><w:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action></e:Header>
<e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body>
</e:Envelope>`;

/** Aparelhos ONVIF que respondem à busca (WS-Discovery) a partir de um endereço local. */
export function probeOnvif(localAddress, { target = ONVIF_GROUP, timeoutMs = 3000 } = {}) {
  return new Promise((resolve) => {
    const found = new Set();
    const socket = dgram.createSocket('udp4');
    let timer = null;
    const done = () => {
      clearTimeout(timer);
      socket.close();
      resolve([...found]);
    };
    socket.on('error', done);
    socket.on('message', (msg, from) => {
      if (msg.includes('ProbeMatch')) found.add(from.address);
    });
    socket.bind(0, localAddress, () => {
      try {
        if (target === ONVIF_GROUP) socket.setMulticastInterface(localAddress);
      } catch {}
      socket.send(probeMessage(), target.port, target.address);
      timer = setTimeout(done, timeoutMs);
    });
  });
}

/** Candidatos a DVR: quem responde ao ONVIF ou tem a porta RTSP aberta. */
export async function discover({ rtsp_port } = {}) {
  const addresses = localAddresses();
  const port = Number(rtsp_port) || 554;
  const [onvif, rtsp] = await Promise.all([
    Promise.all(addresses.map((a) => probeOnvif(a))).then((lists) => lists.flat()),
    scanPort(subnetHosts(addresses), port),
  ]);
  return mergeDevices(onvif, rtsp);
}

export function mergeDevices(onvif, rtsp) {
  const byNumber = (ip) => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0);
  return [...new Set([...onvif, ...rtsp])]
    .sort((a, b) => byNumber(a) - byNumber(b))
    .map((ip) => ({ ip, onvif: onvif.includes(ip), rtsp: rtsp.includes(ip) }));
}

/** Remove usuário e senha de endereços RTSP citados numa mensagem de erro. */
export const hideCredentials = (text) => String(text).replace(/rtsp:\/\/[^/\s]*@/g, 'rtsp://***@');

/** Lê um quadro do canal, do mesmo jeito que o buffer abre o DVR. */
export async function testDvr({ template, channel, ffmpeg }, run = runFfmpeg) {
  const url = String(template ?? '').replaceAll('{canal}', String(channel ?? '').trim());
  if (!url.startsWith('rtsp://')) throw new Error('preencha o endereço do DVR (rtsp://...)');
  try {
    await run(ffmpeg || defaultFfmpeg(), ['-rtsp_transport', 'tcp', '-timeout', '5000000', '-i', url, '-map', '0:v:0', '-frames:v', '1', '-f', 'null', '-'], { timeoutMs: 20000 });
  } catch (e) {
    // -138 é o tempo esgotado do ffmpeg no Windows.
    const message = /código null|error number -138|timed out/i.test(e.message)
      ? 'o DVR não respondeu a tempo (confira IP e porta)'
      : e.message.replace(/\[[^\]]*@ [^\]]*\]\s*/g, '').replace(/\s+/g, ' ');
    throw new Error(hideCredentials(message), { cause: e });
  }
  return { address: describeSource(url) };
}

const COMMANDS = {
  defaults: () => DEFAULTS,
  // Mesma validação que o agente faz ao iniciar.
  validate: ({ file }) => {
    loadConfig(file);
    return true;
  },
  'test-api': testApi,
  discover,
  'test-dvr': testDvr,
};

async function main(command) {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  try {
    if (!COMMANDS[command]) throw new Error(`comando desconhecido: ${command}`);
    const data = await COMMANDS[command](JSON.parse(input.replace(/^\uFEFF/, '') || '{}'));
    console.log(JSON.stringify({ ok: true, data }));
  } catch (e) {
    // O fetch esconde o motivo da falha de rede em cause.
    const cause = e.cause?.code ? ` (${e.cause.code})` : '';
    console.log(JSON.stringify({ ok: false, error: hideCredentials(e.message + cause) }));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv[2]);
