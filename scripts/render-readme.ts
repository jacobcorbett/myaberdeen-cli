import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import type { SKRSContext2D } from '@napi-rs/canvas';
import data from '../docs/media/demo.json' with { type: 'json' };

const media = resolve(import.meta.dirname, '../docs/media');
const width = 1280, height = 560, fps = 10, seconds = 5;
const navy = '#0a1930', ink = '#061225', rule = '#24435a';
const white = '#f2f8ff', mint = '#7af5cc', soft = '#afc7de';
const files = data.archive.paths.filter(name => !name.includes('/') && name.includes('.'));

function loadFonts() {
  const windows = join(process.env.WINDIR || 'C:/Windows', 'Fonts');
  const linux = '/usr/share/fonts/truetype/dejavu';
  function register(alias: string, key: string, paths: string[]) {
    const file = [process.env[key], ...paths].find(name => name && statSync(name, { throwIfNoEntry: false })?.isFile());
    if (!file || !GlobalFonts.registerFromPath(resolve(file), alias)) {
      throw new Error(`Set ${key} to a readable local font file.`);
    }
  }
  register('DemoMono', 'MYAB_MEDIA_MONO', [
    join(windows, 'consola.ttf'), '/System/Library/Fonts/Menlo.ttc', join(linux, 'DejaVuSansMono.ttf')
  ]);
  register('DemoHeading', 'MYAB_MEDIA_FONT', [
    join(windows, 'segoeuib.ttf'), '/System/Library/Fonts/Supplemental/Arial Bold.ttf', join(linux, 'DejaVuSans-Bold.ttf')
  ]);
}

function box(ctx: SKRSContext2D, x: number, y: number, w: number, h: number, radius: number, colour: string) {
  ctx.fillStyle = colour;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, radius);
  ctx.fill();
}

interface TextStyle {
  colour?: string;
  heading?: boolean;
  limit?: number;
  highlight?: boolean;
}

function text(ctx: SKRSContext2D, x: number, y: number, value: string, size: number,
  { colour = white, heading = false, limit = width - 44, highlight = false }: TextStyle = {}) {
  const family = heading ? 'DemoHeading' : 'DemoMono';
  for (;;) {
    ctx.font = `${size}px ${family}`;
    ctx.letterSpacing = '0px';
    if (!heading) {
      const cell = ctx.measureText('0').width;
      ctx.letterSpacing = `${Math.round(cell) - cell}px`;
    }
    if (ctx.measureText(value).width <= limit - x) break;
    if (--size < 24) throw new Error(`Text does not fit: ${value}`);
  }
  ctx.fillStyle = colour;
  if (!highlight) {
    ctx.fillText(value, x, y);
    return;
  }
  const start = value.indexOf('byte');
  assert.ok(start >= 0, 'Missing caption match');
  const prefix = value.slice(0, start);
  const left = x + ctx.measureText(prefix).width;
  const right = left + ctx.measureText('byte').width;
  ctx.fillText(prefix, x, y);
  box(ctx, left - 3, y - size + 4, right - left + 7, size + 6, 6, mint);
  ctx.fillStyle = ink;
  ctx.fillText('byte', left, y);
  ctx.fillStyle = colour;
  ctx.fillText(value.slice(start + 4), right, y);
}

function frame(index: number, title: string, note: string) {
  const ctx = createCanvas(width, height).getContext('2d', { alpha: false });
  ctx.fillStyle = navy;
  ctx.fillRect(0, 0, width, height);
  text(ctx, 46, 59, `0${index + 1}`, 31, { colour: mint });
  for (let i = 0; i < 3; i++) box(ctx, 104 + i * 52, 45, 41, 7, 3, i <= index ? mint : rule);
  const label = `Fictional course  /  ${note}`;
  ctx.font = '26px DemoHeading';
  ctx.letterSpacing = '0px';
  const x = width - 46 - ctx.measureText(label).width;
  text(ctx, x, 58, label, 26, { colour: soft, heading: true });
  text(ctx, 283, 58, data.course, 28, { colour: soft, heading: true, limit: x - 28 });
  text(ctx, 46, 132, title, 58, { heading: true });
  box(ctx, 32, 166, width - 63, height - 195, 22, rule);
  box(ctx, 34, 168, width - 67, height - 199, 20, ink);
  ctx.fillStyle = rule;
  return ctx;
}

function search(tick: number) {
  const ctx = frame(0, 'Find “byte” in a lecture', 'CLI excerpt');
  ctx.fillRect(74, 320, 1133, 2);
  const [command, options] = data.search.command.split(' --search ');
  assert.ok(command && options);
  text(ctx, 74, 234, '$ ' + command, 39, { colour: mint, limit: 855 });
  text(ctx, 74, 285, '  --search ' + options, 39, { colour: mint });

  const bars = [5, 8, 17, 9, 22, 31, 13, 7, 15, 8, 4, 11, 23, 32, 47, 23, 36, 16, 9,
    4, 8, 14, 26, 14, 8, 18, 30, 24, 13, 6, 10, 5, 3];
  bars.forEach((radius, i) => {
    box(ctx, 878 + i * 10, 247 - radius, 6, 2 * radius + 1, 3, i <= tick * 2 ? mint : '#39637d');
  });

  const lines = data.search.output.split(/\r?\n/);
  const title = lines.find(line => line.startsWith('CS1000_27'));
  const result = lines.find(line => line.trimStart().startsWith('['));
  assert.ok(title && result, 'Expected a lecture title and timestamped caption');
  const line = result.trim();
  const boundary = line.indexOf('  ');
  assert.ok(boundary > 0, 'Expected a caption after the timestamp and language');
  const stamp = line.slice(0, boundary), caption = line.slice(boundary + 2);
  text(ctx, 74, 379, title, 38, { limit: 1206 });
  text(ctx, 74, 435, stamp, 36, { colour: mint });
  text(ctx, 74, 492, caption, 38, { limit: 1206, highlight: true });
  return ctx.canvas.encodeSync('png', { compressionLevel: 9 });
}

function refresh(tick: number) {
  const ctx = frame(1, 'Get new course files', 'Simulated refresh');
  ctx.fillRect(74, 282, 1133, 2);
  ctx.fillRect(641, 315, 2, 178);
  const command = '$ ' + data.refresh.command;
  const chars = 7 + tick * 5;
  text(ctx, 74, 245, command.slice(0, chars) + (chars < command.length ? '_' : ''), 42, { colour: mint });
  text(ctx, 74, 348, 'CLI excerpt', 28, { colour: soft, heading: true });
  text(ctx, 694, 348, 'New files on disk', 28, { colour: soft, heading: true });
  const fields = data.refresh.output.split('\n').map(line => line.trim())
    .filter(line => /^"(downloaded|status)":/.test(line));
  assert.equal(fields.length, 2);
  fields.forEach((line, i) => {
    if (tick >= 7 + i * 2) text(ctx, 74, 411 + i * 62, line, 40, { limit: 614 });
  });
  files.forEach((name, i) => {
    if (tick < 9 + i * 2) return;
    const y = 411 + i * 62;
    ctx.strokeStyle = mint;
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.moveTo(697, y - 15);
    ctx.lineTo(708, y - 4);
    ctx.lineTo(732, y - 31);
    ctx.stroke();
    text(ctx, 756, y, name, 40, { limit: 1206 });
  });
  return ctx.canvas.encodeSync('png');
}

function archive(tick: number) {
  const ctx = frame(2, 'Read your archive offline', 'Selected files');
  ctx.fillRect(74, 275, 1133, 2);
  ctx.fillRect(650, 306, 2, 188);
  text(ctx, 74, 241, data.archive.directory, 44, { colour: mint });
  const course = data.archive.paths.find(name => name.endsWith('/course.json'));
  const note = data.archive.paths.find(name => name.endsWith('/README.md'));
  assert.ok(course && note);
  const rows = [...files, course, note.replace(/\/[0-9a-f-]{36}\//, '/…/')];
  rows.forEach((name, i) => {
    if (tick < i * 2) return;
    const y = 330 + i * 54;
    ctx.fillStyle = rule;
    ctx.fillRect(88, i ? y - 66 : y - 31, 3, i ? 55 : 20);
    ctx.fillRect(89, y - 13, 28, 3);
    text(ctx, 136, y, name, 36, { colour: i === 3 ? mint : white, limit: 632 });
  });
  if (tick >= 8) {
    const match = /^\[([^\]]+)\]\([^)]+\) (.+?,) (.+)$/.exec(data.archive.caption);
    assert.ok(match, 'Expected a timestamped Markdown caption');
    const [, stamp, first, second] = match;
    assert.ok(stamp && first && second);
    text(ctx, 697, 329, 'Transcript in README.md', 28, { colour: soft, heading: true });
    text(ctx, 697, 382, stamp, 36, { colour: mint });
    text(ctx, 697, 435, first, 37, { heading: true, limit: 1206, highlight: true });
    text(ctx, 697, 483, second, 37, { heading: true, limit: 1206 });
  }
  return ctx.canvas.encodeSync('png');
}

type Scene = [draw: (tick: number) => Buffer, lastTick: number];

function render() {
  assert.equal(data.synthetic, true);
  assert.equal(files.length, 2);
  loadFonts();
  const frames: Buffer[] = [];
  const scenes: Scene[] = [[search, 7], [refresh, 11], [archive, 8]];
  for (const [scene, last] of scenes) {
    for (let tick = 0; tick <= last; tick++) {
      const image = scene(tick);
      const repeat = tick === last ? fps * seconds - last : 1;
      for (let i = 0; i < repeat; i++) frames.push(image);
    }
  }

  const temp = mkdtempSync(join(media, '.render-'));
  try {
    const poster = frames[fps * seconds - 1];
    assert.ok(poster);
    writeFileSync(join(temp, 'terminal-demo.png'), poster);
    const result = spawnSync(process.env.MYAB_FFMPEG || 'ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-',
      '-filter_complex', '[0:v]split[frames][colours];[colours]trim=end_frame=1,palettegen=max_colors=128[p];[frames][p]paletteuse=dither=none[gif]',
      '-map', '0:v', '-c:v', 'libx264', '-crf', '16', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', join(temp, 'terminal-demo.mp4'),
      '-map', '[gif]', '-loop', '0', join(temp, 'terminal-demo.gif')
    ], { input: Buffer.concat(frames) });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.toString() || 'FFmpeg failed');
    for (const name of ['terminal-demo.png', 'terminal-demo.mp4', 'terminal-demo.gif']) {
      renameSync(join(temp, name), join(media, name));
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  console.log('Rendered the terminal poster, 15-second GIF and MP4.');
}

if (import.meta.main) render();
