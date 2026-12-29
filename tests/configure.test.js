// Funções do windows/configure.ps1 (sem abrir a janela). Só no Windows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, loadConfig } from '../src/config.js';
import { tmpDir } from './helpers.js';

const skip = process.platform !== 'win32' && 'precisa do Windows PowerShell';
const quote = (s) => `'${s.replaceAll("'", "''")}'`;

/** Carrega o configure.ps1 e executa o trecho; o trecho termina gravando um JSON em $out. */
function powershell(t, body) {
  const dir = tmpDir(t);
  const script = path.join(dir, 'run.ps1');
  const out = path.join(dir, 'out.json');
  // BOM: sem ele o PowerShell 5.1 lê o script como ANSI.
  fs.writeFileSync(script, `\uFEFF$ErrorActionPreference = "Stop"\n. ${quote(path.join(ROOT, 'windows', 'configure.ps1'))}\n$dir = ${quote(dir)}\n$out = ${quote(out)}\n${body}\n`);
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { stdio: 'pipe', timeout: 60000 });
  return { dir, result: JSON.parse(fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '')) };
}

test('gravação preserva campos extras, tipos e acentos, e o agente aceita o arquivo', { skip }, (t) => {
  const { dir, result } = powershell(t, `
    Set-Content -LiteralPath "$dir\\in.json" -Encoding UTF8 -Value '{"api_url":"http://x","campo_extra":"mantido","stall_seconds":20}'
    $values = @{ agent_token = "tok"; codigo_arena = "ARENA-7K3P"; dvr_rtsp_template = "rtsp://u:ç&@h/x";
      listen_port = (ConvertTo-ConfigNumber "9090"); latency_compensation_seconds = (ConvertTo-ConfigNumber "1,5");
      keep_local_clips = $false; stall_seconds = (ConvertTo-ConfigNumber " ") }
    Write-ConfigFile (Merge-ConfigValues (Read-ConfigFile "$dir\\in.json") $values) $out`);
  assert.equal(result.campo_extra, 'mantido');
  assert.equal(result.listen_port, 9090);
  assert.equal(result.latency_compensation_seconds, 1.5);
  assert.equal(result.keep_local_clips, false);
  assert.equal(result.dvr_rtsp_template, 'rtsp://u:ç&@h/x');
  assert.ok(!('stall_seconds' in result));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(result));
  assert.equal(loadConfig(path.join(dir, 'config.json')).listen_port, 9090);
});

test('endereço do DVR: separa e remonta os modelos conhecidos e mantém os demais', { skip }, (t) => {
  const templates = [
    'rtsp://admin:se@nha@192.168.1.20:554/cam/realmonitor?channel={canal}&subtype=0',
    'rtsp://admin:abc@10.0.0.2:8554/Streaming/Channels/{canal}01',
    'rtsp://10.0.0.3:554/live/{canal}',
    '',
  ];
  const { result } = powershell(t, `
    $items = @(${templates.map(quote).join(', ')}) | ForEach-Object {
      $parts = Split-DvrTemplate $_
      @{ model = $parts.Model; password = $parts.Password; joined = (Join-DvrTemplate $parts) }
    }
    $rejected = $false
    try { Join-DvrTemplate @{ Model = "Hikvision"; Ip = "h"; User = "u"; Password = "a/b" } | Out-Null } catch { $rejected = $true }
    Write-ConfigFile @{ items = $items; rejected = $rejected } $out`);
  assert.deepEqual(result.items.map((i) => i.joined), templates);
  assert.deepEqual(result.items.map((i) => i.model), ['Intelbras / Dahua', 'Hikvision', 'Outro', 'Intelbras / Dahua']);
  assert.equal(result.items[0].password, 'se@nha');
  assert.equal(result.rejected, true);
});

test('Invoke-Setup envia a entrada em UTF-8 pelo stdin', { skip }, (t) => {
  const { result } = powershell(t, `
    $r = Invoke-Setup ${quote(process.execPath)} ${quote(path.join(ROOT, 'src', 'setup.js'))} "test-dvr" @{ template = "açaí" }
    Write-ConfigFile $r $out`);
  assert.equal(result.ok, false);
  assert.match(result.error, /preencha o endereço do DVR/);
});

test('modo restrito é recusado antes de criar a janela', { skip }, (t) => {
  const { result } = powershell(t, `
    $message = ""
    try { Assert-FullLanguage "ConstrainedLanguage" } catch { $message = "$($_.Exception.Message)" }
    Assert-FullLanguage "FullLanguage"
    Write-ConfigFile @{ message = $message } $out`);
  assert.match(result.message, /modo restrito/);
});

test('cada etapa aponta os campos errados antes de avançar', { skip }, (t) => {
  const { result } = powershell(t, `
    $ok = @{ api_url = "https://api.x"; agent_token = "t"; codigo_arena = "arena-7k3p" }
    Write-ConfigFile @{
      server = @((Get-StepErrors "server" @{ api_url = "api.x"; agent_token = " "; codigo_arena = "ARENA-0000" }).Keys | Sort-Object)
      valid = (Get-StepErrors "server" $ok).Count
      noDvr = (Get-StepErrors "dvr" @{ Model = "Hikvision"; Ip = "" }).Count
      dvr = @((Get-StepErrors "dvr" @{ Model = "Hikvision"; Ip = "10.0.0.2"; Port = "99999"; User = "u"; Password = "a/b" }).Keys | Sort-Object)
      port = @((Get-StepErrors "review" @{ listen_port = "0" }).Keys)
    } $out`);
  assert.deepEqual(result.server, ['agent_token', 'api_url', 'codigo_arena']);
  assert.equal(result.valid, 0);
  assert.equal(result.noDvr, 0);
  assert.deepEqual(result.dvr, ['password', 'port']);
  assert.deepEqual(result.port, ['listen_port']);
});
