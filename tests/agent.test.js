import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Agent, LOW_DISK_BYTES } from '../src/agent.js';
import { freeBytes } from '../src/util.js';
import { ApiError } from '../src/api.js';
import { logged, quiet, tmpDir, until } from './helpers.js';

const logMock = quiet();
const CODE = 'ARENA-7K3P';
const remoteConfig = (code = CODE) => ({ arena: { id_arena: 'A1', codigo_arena: code, nome: 'Arena Teste' }, quadras: [] });

/** Agente com data_dir temporário, duas quadras falsas e uma Api falsa que sempre funciona. */
function makeAgent(t, cfg = {}) {
  const agent = new Agent({
    api_url: 'http://api.test', agent_token: 'tok', codigo_arena: CODE, data_dir: tmpDir(t),
    debounce_seconds: 10, keep_local_clips: false, dvr_rtsp_template: '', ...cfg,
  });
  for (const [id, name] of [['Q1', 'Quadra 1'], ['Q2', 'Quadra 2']]) {
    agent.recorders.set(id, { cam: { name }, status: () => ({}) });
    agent.order.push(id);
  }
  agent.api = {
    config: mock.fn(async () => remoteConfig()),
    createReplay: mock.fn(async () => ({ id_replay: 'R1', data_geracao: '2026-11-28', hora_geracao: '10:00:00' })),
    uploadUrls: mock.fn(async () => ({ video: { url: 'https://r2.test/v' }, thumb: { url: 'https://r2.test/t' } })),
    put: mock.fn(async () => {}),
    complete: mock.fn(async () => ({ arquivo_url: 'replays/A1/Q1/2026/11/28/R1.mp4' })),
    discard: mock.fn(async () => {}),
  };
  return agent;
}

/** Replay recortado e pendente de envio, com vídeo e miniatura locais. */
function pendingReplay(agent, extra = {}) {
  const dir = path.join(agent.cfg.data_dir, 'clips');
  fs.mkdirSync(dir, { recursive: true });
  const local_video = path.join(dir, 'r1.mp4');
  const local_thumb = path.join(dir, 'r1.jpg');
  fs.writeFileSync(local_video, 'video');
  fs.writeFileSync(local_thumb, 'thumb');
  const r = { id: 'r1', quadra: 'Q1', pressed_at: new Date(), status: 'pendente', local_video, local_thumb, ...extra };
  agent.queue.save(r);
  agent.pending.push(r.id);
  return r;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

// ---- Funções puras ----

test('resolveSource interpreta o identificador da câmera', (t) => {
  const agent = makeAgent(t, { dvr_rtsp_template: 'rtsp://u:s@dvr/cam?channel={canal}' });
  assert.equal(agent.resolveSource('test'), 'test');
  assert.equal(agent.resolveSource(' 3 '), 'rtsp://u:s@dvr/cam?channel=3');
  assert.equal(agent.resolveSource('file:C:/videos/jogo.mp4'), 'file:C:/videos/jogo.mp4');
  assert.equal(agent.resolveSource('rtsp://cam/1'), 'rtsp://cam/1');
  assert.throws(() => agent.resolveSource('camera-x'), /identificador de câmera não reconhecido/);
});

test('resolveSource exige o dvr_rtsp_template para canais do DVR', (t) => {
  assert.throws(() => makeAgent(t).resolveSource('1'), /dvr_rtsp_template não está configurado/);
});

test('resolve aceita o número da quadra (1..n) ou o id_quadra', (t) => {
  const agent = makeAgent(t);
  assert.equal(agent.resolve('1'), 'Q1');
  assert.equal(agent.resolve('2'), 'Q2');
  assert.equal(agent.resolve('Q2'), 'Q2');
  for (const q of ['0', '3', '1.5', 'x', '']) assert.equal(agent.resolve(q), null, q);
});

test('setUrls deriva a miniatura do .mp4', (t) => {
  const agent = makeAgent(t);
  const r = {};
  agent.setUrls(r, { arquivo_url: 'replays/x.mp4' });
  assert.deepEqual(r, { video_url: 'replays/x.mp4', thumb_url: 'replays/x.jpg' });
  agent.setUrls(r, { arquivo_url: 'https://cdn/x' });
  assert.equal(r.thumb_url, undefined);
});

test('readCachedConfig só usa o cache da mesma arena', (t) => {
  const agent = makeAgent(t);
  const cache = path.join(agent.cfg.data_dir, 'remote-config.json');
  assert.equal(agent.readCachedConfig(cache), null, 'sem cache');
  fs.writeFileSync(cache, JSON.stringify(remoteConfig()));
  assert.equal(agent.readCachedConfig(cache).arena.codigo_arena, CODE);
  fs.writeFileSync(cache, JSON.stringify(remoteConfig('ARENA-ABCD')));
  assert.equal(agent.readCachedConfig(cache), null, 'outra arena');
  fs.writeFileSync(cache, JSON.stringify({ arena: { id_arena: 'A1' }, quadras: [] }));
  assert.equal(agent.readCachedConfig(cache), null, 'cache de versão anterior, sem código');
});

// ---- Clique do botão ----

test('press aceita o clique, registra na fila e inicia o recorte', (t) => {
  const agent = makeAgent(t);
  const process = t.mock.method(agent, 'process', async () => {});
  const res = agent.press('1');
  assert.equal(res.code, 202);
  assert.equal(res.body.quadra, 'Q1', 'devolve o id_quadra resolvido');
  assert.equal(agent.queue.get(res.body.id).status, 'processando');
  assert.equal(process.mock.callCount(), 1);
});

test('press responde 404 para quadra desconhecida', (t) => {
  const res = makeAgent(t).press('9');
  assert.equal(res.code, 404);
  assert.equal(res.body.error.code, 'COURT_NOT_FOUND');
});

test('press ignora cliques repetidos dentro do debounce_seconds', (t) => {
  const agent = makeAgent(t);
  t.mock.method(agent, 'process', async () => {});
  assert.equal(agent.press('1').code, 202);
  const repeated = agent.press('1');
  assert.equal(repeated.code, 429);
  assert.equal(repeated.body.error.code, 'DEBOUNCED');
  assert.equal(agent.press('2').code, 202, 'o bloqueio é por quadra');
  agent.lastPress.set('Q1', new Date(Date.now() - 10_001)); // debounce vencido
  assert.equal(agent.press('1').code, 202);
});

// ---- Configuração da API ----

test('loadConfig grava o cache quando a API responde', async (t) => {
  const agent = makeAgent(t);
  const rc = await agent.loadConfig();
  assert.equal(rc.arena.nome, 'Arena Teste');
  const cached = JSON.parse(fs.readFileSync(path.join(agent.cfg.data_dir, 'remote-config.json'), 'utf8'));
  assert.equal(cached.arena.codigo_arena, CODE);
});

test('loadConfig usa o cache da mesma arena com a API fora do ar', async (t) => {
  const agent = makeAgent(t);
  fs.writeFileSync(path.join(agent.cfg.data_dir, 'remote-config.json'), JSON.stringify(remoteConfig()));
  agent.api.config = mock.fn(async () => { throw new TypeError('fetch failed'); });
  assert.equal((await agent.loadConfig()).arena.codigo_arena, CODE);
});

test('loadConfig ignora cache de outra arena e espera a API voltar', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const agent = makeAgent(t);
  fs.writeFileSync(path.join(agent.cfg.data_dir, 'remote-config.json'), JSON.stringify(remoteConfig('ARENA-ABCD')));
  let calls = 0;
  agent.api.config = mock.fn(async () => {
    if (++calls === 1) throw new TypeError('fetch failed');
    return remoteConfig();
  });
  const loading = agent.loadConfig();
  await until(() => agent.state.startsWith('aguardando a API'));
  t.mock.timers.tick(10_000);
  assert.equal((await loading).arena.codigo_arena, CODE);
  assert.equal(calls, 2);
});

test('loadConfig não tenta de novo quando a API recusa de forma definitiva', async (t) => {
  const agent = makeAgent(t);
  agent.api.config = mock.fn(async () => { throw new ApiError(403, 'Recurso pertence a outra arena'); });
  await assert.rejects(agent.loadConfig(), /API recusou a configuração da arena ARENA-7K3P/);
  assert.equal(agent.api.config.mock.callCount(), 1);
});

test('refreshRemoteConfig atualiza o cache e as logos com a configuração da API', async (t) => {
  const agent = makeAgent(t);
  const quadras = [{ id_quadra: 'Q1', nome: 'Quadra 1', camera: null, patrocinadores: [{ id_patrocinador: 'P1', nome: 'P', foto_url: null, duracao: 5 }] }];
  agent.api.config = mock.fn(async () => ({ ...remoteConfig(), quadras }));
  agent.logos.sync = mock.fn(async () => {});
  await agent.refreshRemoteConfig();
  assert.deepEqual(agent.logos.sync.mock.calls[0].arguments, [quadras]);
  const cached = JSON.parse(fs.readFileSync(path.join(agent.cfg.data_dir, 'remote-config.json'), 'utf8'));
  assert.deepEqual(cached.quadras, quadras);
});

test('refreshRemoteConfig mantém as logos atuais com a API fora do ar', async (t) => {
  const agent = makeAgent(t);
  agent.api.config = mock.fn(async () => { throw new TypeError('fetch failed'); });
  agent.logos.sync = mock.fn(async () => {});
  await agent.refreshRemoteConfig();
  assert.equal(agent.logos.sync.mock.callCount(), 0);
  assert.match(logged(logMock).at(-1), /configuração não atualizada \(fetch failed\); mantendo as composições e logos atuais/);
});

// ---- Composição por câmera ----

const court = (id, composicao) => ({ id_quadra: `Q${id}`, nome: `Quadra ${id}`, camera: { id_camera: `C${id}`, identificador: 'test', composicao } });
const summary = (agent, id) => {
  const { ratio, position, art } = agent.compositions.get(id).composition;
  return [ratio.join(':'), position, path.basename(art)];
};

test('cada câmera fica com a sua composição, e a não configurada com o padrão', (t) => {
  const agent = makeAgent(t);
  agent.setCompositions([court(1, { proporcao: '4:5', posicao_video: 'alto', arte_fundo: 'ondas' }), court(2, null), { id_quadra: 'Q3', camera: null }]);
  assert.deepEqual(summary(agent, 'C1'), ['4:5', 'alto', 'ondas.png']);
  assert.deepEqual(summary(agent, 'C2'), ['16:9', 'centro', 'padrao.png']);
  assert.equal(agent.compositions.size, 2);
});

test('com a API fora do ar, a composição vem do remote-config.json', async (t) => {
  const agent = makeAgent(t);
  agent.saveConfig({ ...remoteConfig(), quadras: [court(1, { proporcao: '1:1', arte_fundo: 'quadra' })] });
  agent.api.config = mock.fn(async () => { throw new TypeError('fetch failed'); });
  agent.setCompositions((await agent.loadConfig()).quadras);
  assert.deepEqual(summary(agent, 'C1'), ['1:1', 'centro', 'quadra.png']);
});

test('a troca e a remoção da composição na API valem sem reiniciar', async (t) => {
  const agent = makeAgent(t);
  agent.logos.sync = mock.fn(async () => {});
  agent.setCompositions([court(1, { proporcao: '4:3' })]);
  agent.api.config = mock.fn(async () => ({ ...remoteConfig(), quadras: [court(1, { proporcao: '1:1', arte_fundo: 'liso' })] }));
  await agent.refreshRemoteConfig();
  assert.deepEqual(summary(agent, 'C1'), ['1:1', 'centro', 'liso.png']);
  agent.api.config = mock.fn(async () => ({ ...remoteConfig(), quadras: [court(1, null)] }));
  await agent.refreshRemoteConfig();
  assert.deepEqual(summary(agent, 'C1'), ['16:9', 'centro', 'padrao.png']);
});

test('com a API fora do ar, a atualização mantém a composição atual', async (t) => {
  const agent = makeAgent(t);
  agent.setCompositions([court(1, { proporcao: '4:3' })]);
  agent.api.config = mock.fn(async () => { throw new TypeError('fetch failed'); });
  await agent.refreshRemoteConfig();
  assert.equal(summary(agent, 'C1')[0], '4:3');
});

test('aviso de composição inválida sai uma vez, e não a cada ciclo', (t) => {
  const agent = makeAgent(t);
  const before = logged(logMock).length;
  const quadras = [court(1, { posicao_video: 'baixo' })];
  agent.setCompositions(quadras);
  agent.setCompositions(quadras);
  const lines = logged(logMock).slice(before).filter((l) => l.includes('posicao_video inválido'));
  assert.equal(lines.length, 1);
});

// ---- Fila de envio ----

test('envio completo: cria, envia vídeo e miniatura, confirma e apaga os arquivos locais', async (t) => {
  const agent = makeAgent(t);
  const r = pendingReplay(agent);
  await agent.drain();
  const sent = agent.queue.get('r1');
  assert.equal(sent.status, 'enviado');
  assert.equal(sent.id_replay, 'R1');
  assert.equal(sent.video_url, 'replays/A1/Q1/2026/11/28/R1.mp4');
  assert.equal(sent.thumb_url, 'replays/A1/Q1/2026/11/28/R1.jpg');
  assert.deepEqual(agent.api.put.mock.calls.map((c) => c.arguments[1]), [r.local_video, r.local_thumb]);
  assert.equal(fs.existsSync(r.local_video), false);
  assert.equal(fs.existsSync(r.local_thumb), false);
});

test('keep_local_clips mantém os arquivos depois do envio', async (t) => {
  const agent = makeAgent(t, { keep_local_clips: true });
  const r = pendingReplay(agent);
  await agent.drain();
  assert.equal(agent.queue.get('r1').status, 'enviado');
  assert.ok(fs.existsSync(r.local_video));
});

test('replay já registrado no backend não é criado de novo', async (t) => {
  const agent = makeAgent(t);
  pendingReplay(agent, { id_replay: 'R0' });
  await agent.drain();
  assert.equal(agent.api.createReplay.mock.callCount(), 0);
  assert.equal(agent.api.uploadUrls.mock.calls[0].arguments[0], 'R0');
});

test('erro definitivo marca o replay como erro e o descarta no backend', async (t) => {
  const agent = makeAgent(t);
  agent.api.uploadUrls = mock.fn(async () => { throw new ApiError(403, 'Recurso pertence a outra arena'); });
  pendingReplay(agent);
  await agent.drain();
  const failed = agent.queue.get('r1');
  assert.equal(failed.status, 'erro');
  assert.match(failed.error, /403/);
  assert.deepEqual(agent.api.discard.mock.calls[0].arguments, ['R1', 'API 403: Recurso pertence a outra arena']);
});

test('falha ao descartar no backend não quebra a fila', async (t) => {
  const agent = makeAgent(t);
  agent.api.uploadUrls = mock.fn(async () => { throw new ApiError(422, 'quadra indisponível'); });
  agent.api.discard = mock.fn(async () => { throw new TypeError('fetch failed'); });
  pendingReplay(agent);
  await agent.drain();
  await flush();
  assert.equal(agent.queue.get('r1').status, 'erro');
});

test('erro temporário reagenda o envio com espera crescente', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const agent = makeAgent(t);
  let puts = 0;
  agent.api.put = mock.fn(async () => {
    if (++puts <= 2) throw new TypeError('fetch failed');
  });
  pendingReplay(agent);

  await agent.drain();
  assert.equal(agent.queue.get('r1').status, 'pendente');
  assert.equal(agent.queue.get('r1').error, 'tentativa 1: fetch failed');

  t.mock.timers.tick(1_000); // 1ª espera: 1² s
  await until(() => agent.queue.get('r1').error === 'tentativa 2: fetch failed');

  t.mock.timers.tick(3_999); // 2ª espera: 2² s
  await flush();
  assert.equal(agent.queue.get('r1').status, 'pendente', 'ainda não chegou a hora');
  t.mock.timers.tick(1);
  await until(() => agent.queue.get('r1').status === 'enviado');
  assert.equal(agent.attempts.has('r1'), false, 'o contador zera depois do sucesso');
});

test('a espera entre tentativas é limitada a 120 s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const agent = makeAgent(t);
  let puts = 0;
  agent.api.put = mock.fn(async () => {
    if (++puts === 1) throw new TypeError('fetch failed');
  });
  pendingReplay(agent);
  agent.attempts.set('r1', 20); // próxima espera seria 21² = 441 s
  await agent.drain();
  t.mock.timers.tick(119_999);
  await flush();
  assert.equal(agent.queue.get('r1').status, 'pendente');
  t.mock.timers.tick(1);
  await until(() => agent.queue.get('r1').status === 'enviado');
});

test('409 em upload-urls de replay já confirmado conta como enviado', async (t) => {
  const agent = makeAgent(t);
  agent.api.uploadUrls = mock.fn(async () => { throw new ApiError(409, 'Replay já está disponível'); });
  pendingReplay(agent, { id_replay: 'R1' });
  await agent.drain();
  assert.equal(agent.queue.get('r1').status, 'enviado');
  assert.equal(agent.api.put.mock.callCount(), 0);
});

test('409 em upload-urls sem confirmação possível vira erro definitivo', async (t) => {
  const agent = makeAgent(t);
  agent.api.uploadUrls = mock.fn(async () => { throw new ApiError(409, 'Replay descartado'); });
  agent.api.complete = mock.fn(async () => { throw new ApiError(409, 'Replay descartado'); });
  pendingReplay(agent, { id_replay: 'R1' });
  await agent.drain();
  const failed = agent.queue.get('r1');
  assert.equal(failed.status, 'erro');
  assert.match(failed.error, /API 410/);
});

test('falha só no envio da miniatura não impede o replay', async (t) => {
  const agent = makeAgent(t);
  agent.api.put = mock.fn(async (presigned) => {
    if (presigned.url.endsWith('/t')) throw new TypeError('fetch failed');
  });
  pendingReplay(agent);
  await agent.drain();
  assert.equal(agent.queue.get('r1').status, 'enviado');
});

test('a fila envia um replay por vez e ignora os que não estão pendentes', async (t) => {
  const agent = makeAgent(t);
  pendingReplay(agent);
  agent.queue.save({ id: 'r2', quadra: 'Q1', pressed_at: new Date(), status: 'enviado' });
  agent.pending.push('r2', 'inexistente');
  await Promise.all([agent.drain(), agent.drain()]);
  assert.equal(agent.api.createReplay.mock.callCount(), 1);
  assert.equal(agent.uploading, false);
});

test('erro definitivo também apaga os arquivos locais do replay', async (t) => {
  const agent = makeAgent(t);
  agent.api.uploadUrls = mock.fn(async () => { throw new ApiError(403, 'Recurso pertence a outra arena'); });
  const r = pendingReplay(agent);
  await agent.drain();
  assert.equal(fs.existsSync(r.local_video), false);
  assert.equal(fs.existsSync(r.local_thumb), false);
});

// ---- Manutenção: clipes antigos e disco ----

/** Cria arquivos em data/clips e devolve o caminho de cada um. */
function clipFiles(agent, names) {
  const dir = agent.clipsDir();
  fs.mkdirSync(dir, { recursive: true });
  return names.map((n) => {
    const file = path.join(dir, n);
    fs.writeFileSync(file, n);
    return file;
  });
}

test('cleanupClips apaga sobras e vídeos que não serão enviados, e mantém os pendentes', (t) => {
  const agent = makeAgent(t);
  const r = pendingReplay(agent);
  const [orphan, joined, failed] = clipFiles(agent, ['x.mp4', 'x.joined.ts', 'e.mp4']);
  agent.queue.save({ id: 'e', quadra: 'Q1', pressed_at: new Date(), status: 'erro', local_video: failed });
  agent.cleanupClips();
  assert.ok(fs.existsSync(r.local_video) && fs.existsSync(r.local_thumb), 'pendente fica');
  for (const f of [orphan, joined, failed]) assert.equal(fs.existsSync(f), false, path.basename(f));
  assert.match(logged(logMock).at(-1), /3 arquivo\(s\) antigo\(s\) apagado\(s\)/);
});

test('cleanupClips com keep_local_clips mantém os arquivos da fila', (t) => {
  const agent = makeAgent(t, { keep_local_clips: true });
  const [sent, orphan] = clipFiles(agent, ['s.mp4', 'x.mp4']);
  agent.queue.save({ id: 's', quadra: 'Q1', pressed_at: new Date(), status: 'enviado', local_video: sent });
  agent.cleanupClips();
  assert.ok(fs.existsSync(sent));
  assert.equal(fs.existsSync(orphan), false);
});

test('cleanupClips sem a pasta de clipes não faz nada', (t) => {
  assert.doesNotThrow(() => makeAgent(t).cleanupClips());
});

test('checkDisk registra só a mudança de estado do espaço em disco', (t) => {
  const agent = makeAgent(t);
  const low = freeBytes(agent.cfg.data_dir) < LOW_DISK_BYTES;
  agent.lowDisk = !low; // parte do estado oposto ao real, para forçar uma transição
  const before = logged(logMock).length;
  agent.checkDisk();
  agent.checkDisk();
  const msgs = logged(logMock).slice(before);
  assert.equal(msgs.length, 1, 'só registra na mudança de estado');
  assert.match(msgs[0], low ? /pouco espaço em disco/ : /espaço em disco normalizado/);
});

test('status informa o espaço livre em disco', (t) => {
  assert.ok(makeAgent(t).status().disco_livre_mb > 0);
});

test('status informa a versão, os recortes em andamento e o tempo desde o último clique', async (t) => {
  const agent = makeAgent(t);
  const { VERSION } = await import('../src/config.js');
  let st = agent.status();
  assert.equal(st.versao, VERSION);
  assert.equal(st.recortes_em_andamento, 0);
  assert.equal(st.segundos_desde_ultimo_clique, null, 'sem clique ainda');

  agent.lastPress.set('Q1', new Date(Date.now() - 90_000));
  agent.lastPress.set('Q2', new Date(Date.now() - 30_000));
  let release;
  const busy = agent.clipSlots(() => new Promise((resolve) => (release = resolve)));
  await until(() => release);
  st = agent.status();
  assert.equal(st.segundos_desde_ultimo_clique, 30, 'o clique mais recente entre as quadras');
  assert.equal(st.recortes_em_andamento, 1);
  release();
  await busy;
  await until(() => agent.status().recortes_em_andamento === 0); // a vaga é liberada logo depois
});
