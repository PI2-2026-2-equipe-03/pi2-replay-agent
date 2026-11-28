import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { acquireInstanceLock, processName, releaseInstanceLock, trackChild, untrackChild } from '../src/instance.js';
import { quiet, tmpDir, until } from './helpers.js';

quiet();
const lockOf = (dir) => path.join(dir, 'agent.lock');
const readLock = (dir) => JSON.parse(fs.readFileSync(lockOf(dir), 'utf8'));
const writeLock = (dir, data) => fs.writeFileSync(lockOf(dir), JSON.stringify(data));
const DEAD_PID = 4_000_000;
const hasFfmpeg = !spawnSync('ffmpeg', ['-version'], { windowsHide: true }).error;

/** Processo auxiliar que fica vivo durante o teste e é encerrado no fim. */
function longRunning(t, cmd, args) {
  const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
  t.after(() => child.kill());
  return child;
}
// Um programa qualquer que não é node nem ffmpeg, simulando um PID reaproveitado.
const otherProgram = (t) => (process.platform === 'win32'
  ? longRunning(t, 'ping', ['-n', '30', '127.0.0.1'])
  : longRunning(t, 'sleep', ['30']));
const alive = (pid) => processName(pid) !== null;

test('processName identifica o executável e devolve null para PID inexistente', () => {
  assert.match(processName(process.pid), /^node/);
  assert.equal(processName(DEAD_PID), null);
  assert.equal(processName(0), null);
});

test('recusa a trava quando outro agente vivo já a possui', async (t) => {
  const dir = tmpDir(t);
  const other = longRunning(t, process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
  await until(() => alive(other.pid));
  writeLock(dir, { pid: other.pid, ffmpeg: [] });
  assert.throws(() => acquireInstanceLock(dir), new RegExp(`outro agente \\(PID ${other.pid}\\) já está rodando nesta pasta`));
});

test('assume trava abandonada e grava o próprio PID', (t) => {
  const dir = tmpDir(t);
  writeLock(dir, { pid: DEAD_PID, ffmpeg: [] });
  acquireInstanceLock(dir);
  t.after(releaseInstanceLock);
  assert.equal(readLock(dir).pid, process.pid);
  assert.deepEqual(readLock(dir).ffmpeg, []);
});

test('PID reaproveitado por outro programa não bloqueia nem é encerrado', async (t) => {
  const dir = tmpDir(t);
  const owner = otherProgram(t);
  const notFfmpeg = otherProgram(t);
  await until(() => alive(owner.pid) && alive(notFfmpeg.pid));
  writeLock(dir, { pid: owner.pid, ffmpeg: [notFfmpeg.pid] });
  acquireInstanceLock(dir);
  t.after(releaseInstanceLock);
  assert.equal(readLock(dir).pid, process.pid);
  assert.ok(alive(notFfmpeg.pid), 'um processo que não é ffmpeg nunca é encerrado');
});

test('encerra o ffmpeg órfão de uma trava abandonada', { skip: !hasFfmpeg && 'ffmpeg não está no PATH' }, async (t) => {
  const dir = tmpDir(t);
  const orphan = longRunning(t, 'ffmpeg', ['-hide_banner', '-loglevel', 'quiet', '-re', '-f', 'lavfi', '-i', 'nullsrc', '-f', 'null', '-']);
  await until(() => alive(orphan.pid));
  writeLock(dir, { pid: DEAD_PID, ffmpeg: [orphan.pid] });
  acquireInstanceLock(dir);
  t.after(releaseInstanceLock);
  await new Promise((resolve) => orphan.once('exit', resolve));
  assert.equal(alive(orphan.pid), false);
});

test('registra e remove os ffmpeg filhos na trava', (t) => {
  const dir = tmpDir(t);
  acquireInstanceLock(dir);
  t.after(releaseInstanceLock);
  trackChild(111);
  trackChild(222);
  assert.deepEqual(readLock(dir).ffmpeg, [111, 222]);
  untrackChild(111);
  assert.deepEqual(readLock(dir).ffmpeg, [222]);
});

test('releaseInstanceLock remove a própria trava, mas não a de outro agente', (t) => {
  const dir = tmpDir(t);
  acquireInstanceLock(dir);
  releaseInstanceLock();
  assert.equal(fs.existsSync(lockOf(dir)), false);

  acquireInstanceLock(dir);
  writeLock(dir, { pid: DEAD_PID, ffmpeg: [] }); // outro agente assumiu a trava
  releaseInstanceLock();
  assert.equal(readLock(dir).pid, DEAD_PID);
});
