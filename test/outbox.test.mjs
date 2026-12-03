import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createOutbox, DEDUP_MS, outboxKey, OutboxUnknown, transient } from '../lib/outbox.mjs';

// 假的发送：按顺序吐结果（'ok' / 一个 Error），记下每次拿到的参数
function fake(results = []) {
  const calls = [];
  const call = async (args) => {
    calls.push(args);
    const r = results.length ? results.shift() : 'ok';
    if (r instanceof Error) throw r;
    return { message_id: `om_${calls.length}`, chat_id: 'oc_x' };
  };
  return { calls, call };
}
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-')), 'outbox.json');
const TIMEOUT = () => new Error('lark-cli im +messages-reply 非 JSON 输出: ');
const EXTERNAL = () => new Error('lark-cli im +messages-reply 失败: {"code":230027}');
const spec = (key = 'k1') => ({ key, args: ['im', '+messages-reply', '--message-id', 'om_q', '--text', 'hi'], what: 'reply' });

test('outboxKey：同样的输入同一个键，不超过飞书 50 字符', () => {
  assert.equal(outboxKey('reply', 'om_q', 'om_card', '好的'), outboxKey('reply', 'om_q', 'om_card', '好的'));
  assert.notEqual(outboxKey('reply', 'om_q', 'om_card', '好的'), outboxKey('reply', 'om_q', 'om_card', '好的。'));
  assert.ok(outboxKey('x').length <= 50);
});

test('能重试的错：超时 / 网络 / 限流 / 5xx；外部会话、权限、参数不重试', () => {
  for (const s of ['非 JSON 输出', 'ETIMEDOUT', 'socket hang up', '{"code":99991400}', 'HTTP 502', 'rate limit']) assert.equal(transient(new Error(s)), true, s);
  for (const s of ['{"code":230027}', 'token expired 99991663', 'invalid param', '']) assert.equal(transient(new Error(s)), false, s);
});

test('发出去带固定幂等键；同一个键第二次不再发，直接给上次的回执', async () => {
  const f = fake(), ob = createOutbox({ file: tmp(), call: f.call, sleep: async () => {} });
  const r1 = await ob.send(spec());
  const r2 = await ob.send(spec());
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].slice(-2), ['--idempotency-key', 'k1']);
  assert.equal(r1.message_id, 'om_1');
  assert.equal(r2.message_id, 'om_1');
  assert.equal(r2.dup, true);
});

test('超时当场用同一个键重试，发成了只算一条；发完不留正文', async () => {
  const file = tmp(), f = fake([TIMEOUT(), TIMEOUT()]), ob = createOutbox({ file, call: f.call, sleep: async () => {} });
  const r = await ob.send(spec());
  assert.equal(r.message_id, 'om_3');
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((a) => a.at(-1) === 'k1'));
  const rec = JSON.parse(fs.readFileSync(file, 'utf8')).items.k1;
  assert.equal(rec.status, 'sent');
  assert.equal(rec.args, undefined);
});

test('外部会话（230027）不重试，原样抛出；之后再发会重新试', async () => {
  const f = fake([EXTERNAL()]), ob = createOutbox({ file: tmp(), call: f.call, sleep: async () => {} });
  await assert.rejects(ob.send(spec()), /230027/);
  assert.equal(f.calls.length, 1);
  assert.equal((await ob.send(spec())).message_id, 'om_2');
});

test('当场发：重试完还不行就抛；后台发：留着，drain 到点接着发', async () => {
  let t = 0;
  const f = fake([TIMEOUT(), TIMEOUT(), TIMEOUT()]), ob = createOutbox({ file: tmp(), call: f.call, sleep: async () => {}, now: () => t });
  await assert.rejects(ob.send(spec('a')), /非 JSON/);
  const g = fake([TIMEOUT(), TIMEOUT(), TIMEOUT()]), bg = createOutbox({ file: tmp(), call: g.call, sleep: async () => {}, now: () => t });
  assert.equal(await bg.send(spec('b'), { background: true }), null);
  await bg.drain(); // 还没到点
  assert.equal(g.calls.length, 3);
  t = 31_000;
  await bg.drain();
  assert.equal(g.calls.length, 4);
  assert.equal(bg.get('b').status, 'sent');
});

test('发了超过 1 小时还没确认：不再发，当场的抛 OutboxUnknown，之后也不发', async () => {
  let t = 0;
  const file = tmp(), f = fake([TIMEOUT(), TIMEOUT(), TIMEOUT()]);
  const ob = createOutbox({ file, call: f.call, sleep: async () => {}, now: () => t });
  await assert.rejects(ob.send(spec()));
  t = DEDUP_MS + 1;
  const again = createOutbox({ file, call: f.call, sleep: async () => {}, now: () => t }); // 重启后
  await assert.rejects(again.send(spec()), OutboxUnknown);
  await assert.rejects(again.send(spec()), OutboxUnknown);
  assert.equal(f.calls.length, 3);
});

test('发到一半崩了：重启后 1 小时内用同一个键接着发（飞书那边去重）', async () => {
  let t = 0;
  const file = tmp();
  const crash = createOutbox({ file, call: () => new Promise(() => {}), sleep: async () => {}, now: () => t });
  crash.send(spec()); // 永远不返回 = 发出去之后进程没了
  await new Promise((r) => setImmediate(r));
  t = 10 * 60_000;
  const f = fake(), ob = createOutbox({ file, call: f.call, sleep: async () => {}, now: () => t });
  assert.equal(ob.get('k1').status, 'pending');
  assert.equal((await ob.send(spec())).message_id, 'om_1');
  assert.equal(f.calls[0].at(-1), 'k1');
});

test('两个进程各写各的：落盘时合并，不会把对方的回执盖掉', async () => {
  const file = tmp();
  const a = createOutbox({ file, call: fake().call, sleep: async () => {} });
  const b = createOutbox({ file, call: fake().call, sleep: async () => {} });
  await a.send(spec('from-a'));
  await b.send(spec('from-b'));
  const items = JSON.parse(fs.readFileSync(file, 'utf8')).items;
  assert.deepEqual(Object.keys(items).sort(), ['from-a', 'from-b']);
});

// ---------- 接进助手以后 ----------
// 常驻模式起来，等 file（assistant.log / calls.log）里出现 until 就杀掉；假 lark-cli 记下每次调用，拉消息的一律返回空
function daemon(state, { outbox = null, until, file = 'assistant.log' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-run-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ name: '张三', open_id: 'ou_me', draft_chat_id: 'oc_draft' }));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ lastPollAt: Date.now(), lastConfirmAt: Date.now(), seen: {}, queue: [], ...state }));
  if (outbox) fs.writeFileSync(path.join(dir, 'outbox.json'), JSON.stringify({ items: outbox }));
  const lark = path.join(dir, 'lark');
  fs.writeFileSync(lark, `#!/bin/bash
echo "lark $@" >> ${dir}/calls.log
case "$*" in
  *"-messages-list"*|*"+messages-search"*|*"+messages-mget"*) echo '{"ok":true,"data":{"messages":[]}}' ;;
  *) echo '{"ok":true,"data":{"message_id":"om_new"}}' ;;
esac
`, { mode: 0o755 });
  spawnSync('/bin/bash', ['-c', `FRA_HOME=${dir} HOME=${dir} FRA_LARK=${lark} FRA_CLAUDE=/usr/bin/true FRA_ORCA=/nonexistent '${process.execPath}' assistant.mjs & p=$!; for i in $(seq 1 80); do grep -q '${until}' ${dir}/${file} 2>/dev/null && break; sleep 0.25; done; sleep 0.5; kill $p`], { encoding: 'utf8', timeout: 30_000 });
  const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : '');
  return { calls: read('calls.log'), log: read('assistant.log'), state: JSON.parse(read('state.json')) };
}
const orig = { message_id: 'om_orig', chat_id: 'oc_p2p', chat_type: 'p2p', sender_id: 'ou_u1', sender_name: '李四', create_time: '2026-10-27 10:00', content: '帮我开一下', link: 'https://applink/x' };
const sendingItem = (sending) => ({ items: { om_card: { orig, kind: 'answer', draft: '开好了', session: 's1', status: 'sending', createdAt: Date.now(), ui: 'card', ...(sending ? { sending } : {}) } } });

test('重启前正在发、其实已经发出去了（outbox 有回执）：不再发，直接收尾成「已发送」', () => {
  const key = outboxKey('reply', 'om_orig', 'om_card', '开好了');
  const r = daemon(sendingItem({ key, text: '开好了', auto: false, edited: false }),
    { outbox: { [key]: { key, status: 'sent', receipt: { message_id: 'om_was_sent' }, firstAt: Date.now(), lastAt: Date.now() } }, until: 'sent → 李四' });
  assert.ok(!/\+messages-reply --as user/.test(r.calls), r.calls);
  assert.equal(r.state.items.om_card.status, 'sent', r.log);
});

test('重启前正在发、没有回执：用同一个幂等键接着发一次', () => {
  const key = outboxKey('reply', 'om_orig', 'om_card', '开好了');
  const r = daemon(sendingItem({ key, text: '开好了', auto: false, edited: false }), { until: 'sent → 李四' });
  const sends = r.calls.split('\n').filter((l) => l.includes('+messages-reply --as user'));
  assert.equal(sends.length, 1, r.calls);
  assert.ok(sends[0].endsWith(`--idempotency-key ${key}`), sends[0]);
  assert.equal(r.state.items.om_card.status, 'sent');
});

test('升级前留下的「正在发」（没有幂等键）：不盲发，标结果未知，卡下让我去看', () => {
  const r = daemon(sendingItem(null), { until: '助手重启前正在发这条', file: 'calls.log' });
  assert.ok(!/\+messages-reply --as user/.test(r.calls), r.calls);
  assert.equal(r.state.items.om_card.status, 'unknown');
  assert.match(r.calls, /\+messages-reply --as bot --message-id om_card --markdown ⚠️ 助手重启前正在发这条/);
});
