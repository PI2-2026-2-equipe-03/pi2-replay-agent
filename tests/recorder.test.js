import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Recorder, describeSource, findOverlayFont, overlayFilter, parseSegName } from '../src/recorder.js';
import { logged, quiet, tmpDir } from './helpers.js';

const logMock = quiet();
const pad = (n) => String(n).padStart(2, '0');
const segName = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.ts`;

function recorder(t, cfg = {}) {
  const rec = new Recorder({ data_dir: tmpDir(t), buffer_seconds: 120, ...cfg }, { quadra: 'Q1', name: 'Quadra 1', source: 'test' });
  fs.mkdirSync(rec.dir, { recursive: true });
  return rec;
}

test('parseSegName lê o início do pedaço em hora local', () => {
  assert.deepEqual(parseSegName('20261128-182356.ts'), new Date(2026, 10, 28, 18, 23, 56));
});

test('parseSegName ignora arquivos que não são pedaços', () => {
  for (const name of ['20261128-1823.ts', '20261128-182356.mp4', 'lista.txt', 'x20261128-182356.ts']) {
    assert.equal(parseSegName(name), null, name);
  }
});

test('describeSource esconde usuário e senha do RTSP', () => {
  assert.equal(describeSource('rtsp://admin:senha@192.168.1.20:554/cam?channel=1'), 'rtsp://***@192.168.1.20:554/cam?channel=1');
  assert.equal(describeSource('rtsp://192.168.1.20/cam'), 'rtsp://192.168.1.20/cam');
  assert.equal(describeSource('test'), 'test');
});

test('segments() ordena os pedaços e usa o fechamento do anterior como início preciso', (t) => {
  const rec = recorder(t);
  const first = new Date(2026, 10, 28, 10, 0, 0);
  const second = new Date(2026, 10, 28, 10, 0, 2);
  fs.writeFileSync(path.join(rec.dir, segName(second)), '');
  fs.writeFileSync(path.join(rec.dir, segName(first)), '');
  fs.writeFileSync(path.join(rec.dir, 'lista.txt'), '');
  const closedAt = new Date(second.getTime() + 300); // o nome tem precisão de segundo
  fs.utimesSync(path.join(rec.dir, segName(first)), closedAt, closedAt);

  const segs = rec.segments();
  assert.deepEqual(segs.map((s) => path.basename(s.path)), [segName(first), segName(second)]);
  assert.equal(segs[1].start.getTime(), closedAt.getTime());
});

test('cleanup() apaga só os pedaços mais antigos que o buffer', (t) => {
  const rec = recorder(t, { buffer_seconds: 120 });
  const old = segName(new Date(Date.now() - 200_000));
  const recent = segName(new Date(Date.now() - 5_000));
  for (const name of [old, recent]) fs.writeFileSync(path.join(rec.dir, name), '');
  rec.cleanup();
  assert.deepEqual(fs.readdirSync(rec.dir), [recent]);
});

test('removeSegment mantém pedaço em uso (EPERM/EBUSY) e avisa uma única vez', (t) => {
  const rec = recorder(t);
  t.mock.method(fs, 'rmSync', () => {
    throw Object.assign(new Error('em uso'), { code: 'EPERM' });
  });
  const before = logged(logMock).length;
  rec.removeSegment('a.ts');
  rec.removeSegment('b.ts');
  const warnings = logged(logMock).slice(before).filter((m) => m.includes('pedaço em uso por outro processo'));
  assert.equal(warnings.length, 1);
});

test('removeSegment repassa erros que não são de arquivo em uso', (t) => {
  const rec = recorder(t);
  t.mock.method(fs, 'rmSync', () => {
    throw Object.assign(new Error('disco'), { code: 'EIO' });
  });
  assert.throws(() => rec.removeSegment('a.ts'), /disco/);
});

test('findOverlayFont escolhe a primeira fonte existente por plataforma e devolve null sem nenhuma', () => {
  const only = (p) => (f) => f === p;
  assert.equal(findOverlayFont(only('C:/Windows/Fonts/arial.ttf'), { WINDIR: 'C:/Windows' }, 'win32'), 'C:/Windows/Fonts/arial.ttf');
  assert.equal(findOverlayFont(only('D:/Win/Fonts/segoeui.ttf'), { WINDIR: 'D:/Win' }, 'win32'), 'D:/Win/Fonts/segoeui.ttf');
  assert.equal(findOverlayFont(only('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'), {}, 'linux'), '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf');
  assert.equal(findOverlayFont(() => false, {}, 'win32'), null);
});

test('overlayFilter sempre usa fontfile, com barras e dois-pontos do caminho escapados', () => {
  const f = overlayFilter('Quadra 1', 'C:\\Windows\\Fonts\\arial.ttf');
  assert.ok(f.startsWith("drawtext=fontfile='C\\:/Windows/Fonts/arial.ttf':"), f);
  assert.match(f, /text='Quadra 1 {2}%\{localtime\\:%T\}'/);
});

test('a fonte de teste usa o fontfile no filtro e, sem fonte, não usa drawtext (evita o travamento do fontconfig)', (t) => {
  const rec = recorder(t);
  rec.fontFile = 'C:/Windows/Fonts/arial.ttf';
  rec.overlay = true;
  const vf = rec.args()[rec.args().indexOf('-vf') + 1];
  assert.match(vf, /^drawtext=fontfile='C\\:\/Windows\/Fonts\/arial\.ttf':/);

  rec.fontFile = null;
  rec.overlay = false;
  assert.ok(!rec.args().includes('-vf'), 'sem fonte não deve haver filtro de texto');
});

test('o nome da quadra não injeta expansão do drawtext (% é removido)', (t) => {
  const rec = recorder(t);
  rec.cam.name = 'Quadra %{pts} 1';
  rec.fontFile = 'C:/Windows/Fonts/arial.ttf';
  rec.overlay = true;
  const vf = rec.args()[rec.args().indexOf('-vf') + 1];
  assert.ok(!vf.includes('%{pts}'), vf);
});

test('ffmpeg real: o filtro com fontfile roda sem travar (pula se não houver ffmpeg ou fonte)', (t) => {
  const font = findOverlayFont();
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const has = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status === 0;
  if (!font || !has) return t.skip('sem ffmpeg ou sem fonte conhecida');
  const r = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10',
    '-t', '1', '-vf', overlayFilter('Quadra 1', font), '-f', 'null', '-'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
});
