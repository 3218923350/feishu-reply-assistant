import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mute, muteCommand, muteUntil, readMutes, unmute } from '../lib/mute.mjs';

const NOW = Date.parse('2026-11-18T12:15:00+08:00');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fra-mute-'));

test('时长：2h / 30分钟 / 1天；不写到今天 24 点（北京时间）；看不懂 null', () => {
  assert.equal(muteUntil('2h', NOW), NOW + 2 * 3600_000);
  assert.equal(muteUntil('30分钟', NOW), NOW + 30 * 60_000);
  assert.equal(muteUntil('30m', NOW), NOW + 30 * 60_000);
  assert.equal(muteUntil('1天', NOW), NOW + 86400_000);
  assert.equal(muteUntil('3个小时', NOW), NOW + 3 * 3600_000);
  assert.equal(muteUntil('', NOW), Date.parse('2026-11-19T00:00:00+08:00'));
  assert.equal(muteUntil('明天', NOW), null);
});

test('卡下的话：静音 / 这个会话别管了 带时长；取消静音；别的话和只说「不用管了」不算', () => {
  assert.deepEqual(muteCommand('静音 2h'), { do: 'mute', spec: '2h' });
  assert.deepEqual(muteCommand('静音'), { do: 'mute', spec: '' });
  assert.deepEqual(muteCommand('这个会话先别管了，1天'), { do: 'mute', spec: '1天' });
  assert.deepEqual(muteCommand('@助手 静音这个群 3小时'), { do: 'mute', spec: '3小时' });
  assert.deepEqual(muteCommand('取消静音'), { do: 'unmute' });
  assert.equal(muteCommand('不用管了'), null);
  assert.equal(muteCommand('静音的问题帮我查一下'), null);
  assert.equal(muteCommand('帮他看下静音'), null);
});

test('写进去读得到，到点自动失效；取消静音只删这一个', () => {
  const home = tmp();
  mute(home, 'oc_a', NOW + 3600_000, '群「A」', NOW);
  mute(home, 'oc_b', NOW + 60_000, '', NOW);
  assert.deepEqual(Object.keys(readMutes(home, NOW)).sort(), ['oc_a', 'oc_b']);
  assert.deepEqual(Object.keys(readMutes(home, NOW + 120_000)), ['oc_a']);
  assert.equal(unmute(home, 'oc_a', NOW), true);
  assert.equal(unmute(home, 'oc_a', NOW), false);
  assert.deepEqual(Object.keys(readMutes(home, NOW)), ['oc_b']);
});

test('没有 mutes.json / 坏文件：当没静音', () => {
  const home = tmp();
  assert.deepEqual(readMutes(home), {});
  fs.writeFileSync(path.join(home, 'mutes.json'), '{坏');
  assert.deepEqual(readMutes(home), {});
});

test('bin/fra mute / unmute 读写 $FRA_HOME/mutes.json', () => {
  const home = tmp(), fra = new URL('../bin/fra', import.meta.url).pathname;
  const run = (...a) => spawnSync(process.execPath, ['--no-warnings', fra, ...a], { env: { ...process.env, FRA_HOME: home }, encoding: 'utf8' });
  assert.match(run('mute', 'oc_x1', '2h', '和某人的私聊').stdout, /静音到/);
  assert.ok(readMutes(home).oc_x1);
  assert.match(run('mute').stdout, /oc_x1.*和某人的私聊/);
  assert.equal(run('mute', 'ou_x', '2h').status, 1);
  assert.equal(run('mute', 'oc_x1', '明天').status, 1);
  assert.match(run('unmute', 'oc_x1').stdout, /取消静音/);
  assert.deepEqual(readMutes(home), {});
});
