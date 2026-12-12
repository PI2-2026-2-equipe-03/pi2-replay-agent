// Configuração do agente (config.json ao lado da pasta src/ ou caminho em --config).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Versão do agente: a do package.json (fonte única). */
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

// Mesmo formato gerado pelo backend: alfabeto de 32 caracteres, sem os ambíguos 0, O, 1 e I.
const ARENA_CODE = /^ARENA-[2-9A-HJ-NP-Z]{4}$/;

const DEFAULTS = {
  // Modo API (obrigatório): quadras/câmeras vêm do servidor; replays vão para o banco.
  api_url: 'http://localhost:3000',
  agent_token: '',
  codigo_arena: '', // ex.: ARENA-7K3P (identifica a arena; quem autentica é o agent_token)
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

// Campos numéricos: um valor como "abc" viraria NaN e passaria pelos limites mínimos sem aviso.
const NUMBERS = ['listen_port', 'segment_seconds', 'buffer_seconds', 'clip_seconds', 'latency_compensation_seconds', 'debounce_seconds', 'stall_seconds'];

export function loadConfig(file) {
  const cfgPath = path.resolve(file || path.join(ROOT, 'config.json'));
  if (!fs.existsSync(cfgPath)) {
    throw new Error(`config.json não encontrado em ${cfgPath} (copie de config.example.json)`);
  }
  const raw = fs.readFileSync(cfgPath, 'utf8').replace(/^﻿/, ''); // remove BOM do Notepad
  const cfg = { ...DEFAULTS, ...JSON.parse(raw) };

  if ('id_arena' in cfg && !cfg.codigo_arena) {
    throw new Error('config.json: o campo id_arena foi substituído por codigo_arena (ex.: "ARENA-7K3P"), devolvido pelo backend junto com o token');
  }
  if (!cfg.api_url || !cfg.agent_token || !cfg.codigo_arena) {
    throw new Error('config.json: preencha api_url, agent_token e codigo_arena');
  }
  cfg.codigo_arena = String(cfg.codigo_arena).trim().toUpperCase();
  if (!ARENA_CODE.test(cfg.codigo_arena)) {
    throw new Error(`config.json: codigo_arena "${cfg.codigo_arena}" inválido; use o formato ARENA-XXXX (letras e números, sem 0, O, 1 e I)`);
  }
  cfg.api_url = cfg.api_url.replace(/\/$/, '');
  for (const field of NUMBERS) {
    const value = cfg[field];
    if (typeof value === 'boolean' || value === null || value === '' || !Number.isFinite(Number(value))) {
      throw new Error(`config.json: ${field} deve ser um número (recebido ${JSON.stringify(value)})`);
    }
    cfg[field] = Number(value);
  }
  if (!Number.isInteger(cfg.listen_port) || cfg.listen_port < 0 || cfg.listen_port > 65535) {
    throw new Error(`config.json: listen_port deve ser uma porta entre 0 e 65535 (recebido ${cfg.listen_port})`);
  }
  cfg.segment_seconds = Math.max(1, Number(cfg.segment_seconds));
  cfg.clip_seconds = Math.max(5, Number(cfg.clip_seconds));
  cfg.buffer_seconds = Math.max(Number(cfg.buffer_seconds), cfg.clip_seconds + 4 * cfg.segment_seconds);
  cfg.stall_seconds = Math.max(Number(cfg.stall_seconds), 3 * cfg.segment_seconds);
  cfg.data_dir = path.resolve(path.dirname(cfgPath), cfg.data_dir);
  if (cfg.ffmpeg === 'ffmpeg') cfg.ffmpeg = defaultFfmpeg();
  cfg.configPath = cfgPath;
  return cfg;
}

/**
 * ffmpeg da instalação Windows, se existir: o instalador copia o ffmpeg.exe para bin\ (o serviço
 * roda como SYSTEM, que não enxerga o PATH do usuário). Caso contrário, usa o do PATH.
 */
export function defaultFfmpeg() {
  const bundled = path.join(ROOT, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  return fs.existsSync(bundled) ? bundled : 'ffmpeg';
}
