// Simulador do botão (ESP32), para desenvolvimento:
//   npm run button -- 1                      # um clique na quadra 1
//   npm run button                           # interativo: digite o número da quadra + Enter
//   npm run button -- 2 --every 45 --count 5
import readline from 'node:readline';
import { sleep } from '../src/util.js';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const base = opt('url', 'http://localhost:8080');
const quadra = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
const every = Number(opt('every', 0));
const count = Number(opt('count', 1));

async function press(q) {
  const at = new Date();
  let res;
  try {
    res = await fetch(`${base}/api/replay?quadra=${encodeURIComponent(q)}`, { method: 'POST' });
  } catch (e) {
    return console.log(`✖ agente inacessível em ${base}: ${e.cause?.code || e.message}`);
  }
  const j = await res.json().catch(() => ({}));
  if (res.status !== 202) return console.log(`✖ quadra ${q}: ${res.status} ${j.error?.message || ''}`);
  console.log(`● ${at.toLocaleTimeString('pt-BR')} clique na quadra ${q} -> replay ${j.id}`);
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    await sleep(500);
    const r = await fetch(`${base}/api/replays/${j.id}`).then((x) => x.json()).catch(() => null);
    if (r?.status === 'enviado') {
      return console.log(`✔ pronto em ${((Date.now() - at) / 1000).toFixed(1)}s · ${r.duration_s?.toFixed(1)}s de vídeo\n  id_replay: ${r.id_replay}\n  ${r.video_url}`);
    }
    if (r?.status === 'erro') return console.log(`✖ falhou: ${r.error}`);
  }
  console.log('… ainda processando (veja o painel)');
}

if (quadra) {
  for (let i = 0; i < (every ? count : 1); i++) {
    if (i) await sleep(every * 1000);
    await press(quadra);
  }
} else {
  console.log('Simulador de botão. Digite o número da quadra + Enter (Enter vazio repete; q sai).');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let last = '1';
  rl.setPrompt(`quadra [${last}]> `);
  rl.prompt();
  rl.on('line', (t) => {
    t = t.trim();
    if (t === 'q') return rl.close();
    if (t) last = t;
    press(last).then(() => {
      rl.setPrompt(`quadra [${last}]> `);
      rl.prompt();
    });
  });
}
