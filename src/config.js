// Configuração do agente (config.json ao lado da pasta src/ ou caminho em --config).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULTS = {
  // Modo API (obrigatório): quadras/câmeras vêm do servidor; replays vão para o banco.
  api_url: 'http://localhost:3000',
  agent_token: '',
  id_arena: '',
  dvr_rtsp_template: '', // ex.: rtsp://u:s@192.168.1.20:554/cam/realmonitor?channel={canal}&subtype=0

  listen_port: 8080,
  data_dir: './data',
  ffmpeg: 'ffmpeg',
  segment_seconds: 2,
  buffer_seconds: 120,
  clip_seconds: 30,
  latency_compensation_seconds: 0,
  debounce_seconds: 10, // igual ao intervalo mínimo entre replays da quadra no backend
  stall_seconds: 10,
  test_overlay: true,
  keep_local_clips: false,
};

export function loadConfig(file) {
  const cfgPath = path.resolve(file || path.join(ROOT, 'config.json'));
  if (!fs.existsSync(cfgPath)) {
    throw new Error(`config.json não encontrado em ${cfgPath} (copie de config.example.json)`);
  }
  const raw = fs.readFileSync(cfgPath, 'utf8').replace(/^﻿/, ''); // remove BOM do Notepad
  const cfg = { ...DEFAULTS, ...JSON.parse(raw) };

  if (!cfg.api_url || !cfg.agent_token || !cfg.id_arena) {
    throw new Error('config.json: preencha api_url, agent_token e id_arena');
  }
  cfg.api_url = cfg.api_url.replace(/\/$/, '');
  cfg.segment_seconds = Math.max(1, Number(cfg.segment_seconds));
  cfg.clip_seconds = Math.max(5, Number(cfg.clip_seconds));
  cfg.buffer_seconds = Math.max(Number(cfg.buffer_seconds), cfg.clip_seconds + 4 * cfg.segment_seconds);
  cfg.stall_seconds = Math.max(Number(cfg.stall_seconds), 3 * cfg.segment_seconds);
  cfg.data_dir = path.resolve(path.dirname(cfgPath), cfg.data_dir);
  // Instalação Windows: o instalador copia o ffmpeg.exe para bin\ (o serviço roda como SYSTEM,
  // que não enxerga o PATH do usuário).
  const bundled = path.join(ROOT, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  if (cfg.ffmpeg === 'ffmpeg' && fs.existsSync(bundled)) cfg.ffmpeg = bundled;
  cfg.configPath = cfgPath;
  return cfg;
}
