// Servidor de mock do painel, para testar o visual sem câmeras, ffmpeg nem API. Três cenários:
//   node tools/mock-panel.js --cenario operacao    # http://localhost:8091  tudo funcionando; o botão gera replays
//   node tools/mock-panel.js --cenario problemas   # http://localhost:8092  câmeras e replays com erro e alerta
//   node tools/mock-panel.js --cenario instavel    # http://localhost:8093  o agente passa por todos os estados
// Use --port para trocar a porta. Rode um cenário por terminal para ver os três lado a lado.
import crypto from 'node:crypto';
import { startServer } from '../src/server.js';
import { sleep } from '../src/util.js';
import { VERSION } from '../src/config.js';

const DEFAULT_PORTS = { operacao: 8091, problemas: 8092, instavel: 8093 };
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const scenario = opt('cenario', 'operacao');
if (!(scenario in DEFAULT_PORTS)) {
  console.error(`Cenário desconhecido: "${scenario}". Use: ${Object.keys(DEFAULT_PORTS).join(', ')}`);
  process.exit(1);
}
const port = Number(opt('port', DEFAULT_PORTS[scenario]));

// ---- Dados ----

const ago = (seconds) => new Date(Date.now() - seconds * 1000);
const clip = (secondsAgo) => ({ clip_start: ago(secondsAgo + 30), clip_end: ago(secondsAgo), duration_s: 30, size_bytes: 14_900_000 });
const bucketUrl = (id) => `https://bucket-privado.r2.cloudflarestorage.com/replays/arena-praia/${id}.mp4`;

const camera = (n, name, extra = {}) => ({
  quadra: `00000000-0000-4000-8000-00000000000${n}`, name, source: `rtsp://***@192.168.1.20:554/ch${n}`,
  running: true, restarts: 0, segments: 40, last_segment_age_seconds: 1.1, ...extra,
});
let seq = 0;
const replay = (cam, status, secondsAgo, extra = {}) => {
  const id = `20261217-1${String(seq++).padStart(2, '0')}500-${crypto.randomBytes(3).toString('hex')}`;
  const sent = status === 'enviado' || status === 'pendente';
  return {
    id, quadra: cam.quadra, status, pressed_at: ago(secondsAgo), ...(sent && clip(secondsAgo)),
    ...(status === 'enviado' && { id_replay: crypto.randomUUID(), video_url: bucketUrl(id) }), ...extra,
  };
};

const SCENARIOS = {
  // Tudo certo: três quadras gravando e replays em andamento, enviados e aguardando.
  operacao() {
    const cams = [camera(1, 'Quadra 1'), camera(2, 'Quadra 2', { segments: 36 }), camera(3, 'Quadra 3', { source: 'test', segments: 41 })];
    return {
      cams,
      items: [
        replay(cams[0], 'processando', 3),
        replay(cams[1], 'pendente', 45),
        replay(cams[0], 'enviado', 300),
        replay(cams[2], 'enviado', 780),
        replay(cams[1], 'enviado', 1500),
      ],
      press: 'pipeline',
    };
  },
  // Defeitos: câmeras paradas, erros antigos, replays com erro, alerta e status desconhecido.
  problemas() {
    const cams = [
      camera(1, 'Quadra 1', { running: false, restarts: 7, segments: 0, last_segment_age_seconds: 9999, last_error: 'vigia: sem pedaço novo há 48s' }),
      camera(2, 'Quadra 2', { restarts: 2, last_error: 'código 1' }),
      camera(3, 'Quadra 3', { running: false, restarts: 0, segments: 0, last_segment_age_seconds: 9999 }),
      camera(4, 'Quadra Central Arena Praia do Sol (cobertura leste)', {
        restarts: 12, segments: 5, last_segment_age_seconds: 14.5,
        last_error: 'não foi possível iniciar o ffmpeg (C:\\ReplayAgent\\bin\\ffmpeg.exe): spawn C:\\ReplayAgent\\bin\\ffmpeg.exe ENOENT',
      }),
    ];
    return {
      cams,
      diskMb: 1200,
      items: [
        replay(cams[0], 'erro', 20, { error: 'buffer vazio: nenhum pedaço cobre o intervalo do clique' }),
        replay(cams[1], 'pendente', 90, { error: 'tentativa 4: fetch failed' }),
        replay(cams[2], 'pendente', 200),
        replay(cams[3], 'erro', 400, { ...clip(400), id_replay: crypto.randomUUID(), error: 'API recusou o envio (413): arquivo maior que o limite permitido para a arena' }),
        replay(cams[0], 'erro', 700),
        replay(cams[1], 'processando', 900),
        replay(cams[2], 'enviado', 1300),
        replay(cams[3], 'descartado', 1800),
      ],
      press: 'fail',
    };
  },
  // Mesmos dados da operação, mas o estado do agente muda em ciclo, inclusive caindo do ar.
  instavel() {
    return SCENARIOS.operacao();
  },
};

// Ciclo do cenário "instavel": os estados reais do agente (src/agent.js e src/index.js) e o offline.
const PHASES = [
  { state: 'ok', seconds: 14 },
  { state: 'iniciando', seconds: 6, empty: true },
  { state: 'aguardando a API (fetch failed)', seconds: 10, empty: true },
  { state: 'erro: nenhuma quadra com câmera ativa nesta arena', seconds: 10, empty: true },
  { state: 'manutenção programada', seconds: 6 },
  { state: 'ok', seconds: 8 },
  { offline: true, seconds: 8 },
];

// ---- Agente falso: o servidor só depende destes métodos ----

const data = SCENARIOS[scenario]();
const agent = {
  state: 'ok',
  arena: 'Arena Praia do Sol',
  cams: data.cams,
  items: data.items,
  lastPress: new Map(),

  press(q) {
    if (data.press === 'fail') {
      return { code: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'Falha ao ler o buffer da câmera: nenhum pedaço disponível' } } };
    }
    const cam = agent.cams.find((c) => c.quadra === q) ?? agent.cams[Number(q) - 1];
    if (!cam) return { code: 404, body: { error: { code: 'COURT_NOT_FOUND', message: 'Quadra desconhecida' } } };
    const pressedAt = new Date();
    if (pressedAt - (agent.lastPress.get(cam.quadra) ?? 0) < 8000) {
      return { code: 429, body: { error: { code: 'DEBOUNCED', message: 'Clique ignorado (bloqueio contra cliques repetidos)' } } };
    }
    agent.lastPress.set(cam.quadra, pressedAt);
    const r = { id: `mock-${pressedAt.getTime()}`, quadra: cam.quadra, status: 'processando', pressed_at: pressedAt };
    agent.items.unshift(r);
    (async () => {
      await sleep(3000);
      Object.assign(r, { status: 'pendente', clip_start: new Date(pressedAt - 30_000), clip_end: pressedAt, duration_s: 30, size_bytes: 14_900_000 });
      await sleep(4000);
      Object.assign(r, { status: 'enviado', id_replay: crypto.randomUUID(), video_url: bucketUrl(r.id) });
    })();
    return { code: 202, body: { id: r.id, quadra: cam.quadra, status: r.status, pressed_at: pressedAt.toISOString() } };
  },
  status: () => ({
    agora: new Date().toISOString(), versao: VERSION, estado: agent.state, arena: agent.arena,
    destino: 'https://api.repeteco.example', clip_seconds: 30, disco_livre_mb: data.diskMb ?? 187_432, cameras: agent.cams,
  }),
  replays: () => agent.items.map((r) => agent.dto(r)),
  queue: { get: (id) => agent.items.find((r) => r.id === id) },
  dto: (r) => ({
    ...r,
    quadra_nome: data.cams.find((c) => c.quadra === r.quadra)?.name ?? r.quadra,
    video_url: r.status === 'enviado' ? r.video_url : undefined,
  }),
};

let server = await startServer(agent, port);
console.log(`Mock "${scenario}" em http://localhost:${port}  (Ctrl+C para parar)`);

if (scenario === 'instavel') {
  const full = { cams: data.cams, items: data.items, arena: agent.arena };
  for (;;) {
    for (const phase of PHASES) {
      if (phase.offline) {
        console.log('agente offline');
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await sleep(phase.seconds * 1000);
        server = await startServer(agent, port);
        continue;
      }
      console.log(`estado: ${phase.state}`);
      agent.state = phase.state;
      // Agente ainda sem configuração: sem arena, quadras nem replays (mostra os estados vazios).
      Object.assign(agent, phase.empty ? { cams: [], items: [], arena: '' } : full);
      await sleep(phase.seconds * 1000);
    }
  }
}
