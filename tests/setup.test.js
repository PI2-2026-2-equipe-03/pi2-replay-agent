import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../src/config.js';
import { hideCredentials, localAddresses, mergeDevices, probeOnvif, scanPort, subnetHosts, testApi, testDvr } from '../src/setup.js';

test('localAddresses só considera IPv4 privado e externo', () => {
  const iface = (address, extra) => ({ address, family: 'IPv4', internal: false, ...extra });
  const interfaces = {
    lo: [iface('127.0.0.1', { internal: true })],
    eth: [iface('192.168.1.10'), iface('fe80::1', { family: 'IPv6' })],
    vpn: [iface('100.64.0.5'), iface('172.20.0.2'), iface('8.8.8.8')],
  };
  assert.deepEqual(localAddresses(interfaces), ['192.168.1.10', '172.20.0.2']);
});

test('subnetHosts lista a faixa /24 sem repetir e sem os próprios endereços', () => {
  const hosts = subnetHosts(['192.168.1.10', '192.168.1.11']);
  assert.equal(hosts.length, 252);
  assert.ok(hosts.includes('192.168.1.20'));
  assert.ok(!hosts.includes('192.168.1.10'));
});

test('scanPort devolve só quem tem a porta aberta', async (t) => {
  const server = net.createServer((s) => s.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  assert.deepEqual(await scanPort(['127.0.0.1'], server.address().port), ['127.0.0.1']);

  const closed = net.createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const { port } = closed.address();
  await new Promise((resolve) => closed.close(resolve));
  assert.deepEqual(await scanPort(['127.0.0.1'], port), []);
});

test('probeOnvif reconhece a resposta ProbeMatch', async (t) => {
  const device = dgram.createSocket('udp4');
  t.after(() => device.close());
  device.on('message', (msg, from) => {
    assert.match(String(msg), /NetworkVideoTransmitter/);
    device.send('<d:ProbeMatches><d:ProbeMatch/></d:ProbeMatches>', from.port, from.address);
  });
  await new Promise((resolve) => device.bind(0, '127.0.0.1', resolve));
  const target = { address: '127.0.0.1', port: device.address().port };
  assert.deepEqual(await probeOnvif('127.0.0.1', { target, timeoutMs: 500 }), ['127.0.0.1']);
});

test('mergeDevices junta as duas buscas em ordem de endereço', () => {
  assert.deepEqual(mergeDevices(['192.168.1.100'], ['192.168.1.20', '192.168.1.100']), [
    { ip: '192.168.1.20', onvif: false, rtsp: true },
    { ip: '192.168.1.100', onvif: true, rtsp: true },
  ]);
});

test('testApi mascara o endereço RTSP das câmeras', async (t) => {
  const quadras = [
    { nome: 'Quadra 1', camera: { identificador: '1' } },
    { nome: 'Quadra 2', camera: { identificador: 'rtsp://admin:segredo@10.0.0.2/cam' } },
    { nome: 'Quadra 3', camera: null },
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ arena: { nome: 'Arena' }, quadras })));
  const result = await testApi({ api_url: ' http://api.test/ ', agent_token: 'tok', codigo_arena: 'arena-7k3p' });
  assert.equal(fetch.mock.calls[0].arguments[0], 'http://api.test/api/agent/arenas/ARENA-7K3P/config');
  assert.deepEqual(result.courts.map((c) => c.source), ['1', 'rtsp://***@10.0.0.2/cam', null]);
});

test('testDvr monta o endereço do canal e não expõe a senha', async () => {
  const template = 'rtsp://admin:se@nha@10.0.0.2:554/cam?channel={canal}';
  let args;
  const ok = await testDvr({ template, channel: '3', ffmpeg: 'ffmpeg' }, async (_bin, a) => (args = a));
  assert.ok(args.includes('rtsp://admin:se@nha@10.0.0.2:554/cam?channel=3'));
  assert.equal(ok.address, 'rtsp://***@10.0.0.2:554/cam?channel=3');

  const failing = async () => {
    throw new Error('rtsp://admin:se@nha@10.0.0.2:554/cam?channel=3: 401 Unauthorized');
  };
  await assert.rejects(testDvr({ template, channel: '3' }, failing), (e) => !e.message.includes('nha') && e.message.includes('401'));
  await assert.rejects(testDvr({ template: '', channel: '1' }, failing), /preencha o endereço do DVR/);
});

test('hideCredentials deixa o restante do texto', () => {
  assert.equal(hideCredentials('erro em rtsp://u:p@h/x e rtsp://h/y'), 'erro em rtsp://***@h/x e rtsp://h/y');
});

test('linha de comando: entrada pelo stdin e saída em JSON', () => {
  const run = (command, input) => JSON.parse(spawnSync(process.execPath, [path.join(ROOT, 'src', 'setup.js'), command], { input, encoding: 'utf8' }).stdout);
  assert.equal(run('defaults', '{}').data.listen_port, 8080);
  assert.match(run('validate', JSON.stringify({ file: path.join(ROOT, 'nao-existe.json') })).error, /não encontrado/);
  assert.match(run('outro', '{}').error, /comando desconhecido/);
});
