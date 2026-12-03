import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pruneSeen, repliedTo, SEEN_TTL_MS, shouldDraft, unseen, watchedThreadReply } from '../lib/inbox.mjs';

const ME = 'ou_me';
const m = { message_id: 'om_q', chat_type: 'group', create_time: '2026-10-22 21:20', sender: { id: 'ou_u10' }, thread_id: null };
const mine = (o) => ({ message_id: 'om_r', create_time: '2026-10-22 21:25', sender: { id: ME }, ...o });

test('群里我之后回了别人（不引用、不同话题、没 @ 他）→ 不算已回复', () => {
  assert.equal(repliedTo(m, [mine({ reply_to: 'om_other' })], ME), false);
});
test('我引用了这条 → 已回复', () => {
  assert.equal(repliedTo(m, [mine({ reply_to: 'om_q' })], ME), true);
});
test('同一话题里我说了话 → 已回复', () => {
  assert.equal(repliedTo({ ...m, thread_id: 'omt_1' }, [mine({ thread_id: 'omt_1' })], ME), true);
});
test('我 @ 了发送人 → 已回复', () => {
  assert.equal(repliedTo(m, [mine({ mentions: [{ id: 'ou_u10' }] })], ME), true);
});
test('别人的消息、或比这条早的我的消息 → 不算', () => {
  assert.equal(repliedTo(m, [{ ...mine({ reply_to: 'om_q' }), sender: { id: 'ou_x' } }], ME), false);
  assert.equal(repliedTo(m, [mine({ reply_to: 'om_q', create_time: '2026-10-22 21:19' })], ME), false);
});
test('私聊主消息流里：只有明确引用这条才算回过，后面聊别的不算', () => {
  assert.equal(repliedTo({ ...m, chat_type: 'p2p' }, [mine({})], ME), false);
  assert.equal(repliedTo({ ...m, chat_type: 'p2p' }, [mine({ reply_to: 'om_q' })], ME), true);
});
test('私聊话题里别把另一个话题的回复算成已回复；同话题或引用才算', () => {
  const q = { ...m, chat_type: 'p2p', thread_id: 'omt_a' };
  assert.equal(repliedTo(q, [mine({ thread_id: 'omt_b' })], ME), false);
  assert.equal(repliedTo(q, [mine({ thread_id: 'omt_a' })], ME), true);
  assert.equal(repliedTo(q, [mine({ reply_to: 'om_q' })], ME), true);
});
// PR #1 review：话题里我 12:27 回了他，他 12:27 又接了一句——时间只到分，以前会把我那句当成回了他这句，这句就漏了
test('同一分钟里我先说、他后说：不算回过他这句（按倒序列表里的先后判断）', () => {
  const q = { ...m, message_id: 'om_his', thread_id: 'omt_a', create_time: '2026-10-27 12:27' };
  const my = mine({ message_id: 'om_my', thread_id: 'omt_a', create_time: '2026-10-27 12:27' });
  assert.equal(repliedTo(q, [q, my], ME, [[q, my]]), false); // 倒序：他在前（新）、我在后（早）
  assert.equal(repliedTo(q, [my, q], ME, [[my, q]]), true); // 倒序：我在前 = 我后说，算回过
  assert.equal(repliedTo(q, [q, my], ME), true); // 不给列表顺序：照旧按分钟算（同一分钟算回过）
});
test('已知话题自动跟随：只认原收件人的新回复，不认其他人和自己', () => {
  const t = { thread_id: 'omt_a', root_message_id: 'om_root', watch_sender_id: 'ou_u10' };
  const reply = { message_id: 'om_new', sender: { id: 'ou_u10', sender_type: 'user' } };
  assert.equal(watchedThreadReply(reply, t, {}, ME), true);
  assert.equal(watchedThreadReply({ ...reply, sender: { id: 'ou_other', sender_type: 'user' } }, t, {}, ME), false);
  assert.equal(watchedThreadReply({ ...reply, sender: { id: ME, sender_type: 'user' } }, t, {}, ME), false);
  assert.equal(watchedThreadReply({ ...reply, message_id: 'om_root' }, t, {}, ME), false);
  assert.equal(watchedThreadReply(reply, t, { om_new: 1 }, ME), false);
});

test('shouldDraft：已有这条消息的草稿 → 不再起草', () => {
  const state = { items: { om_card: { orig: { message_id: 'om_q' } } } };
  assert.equal(shouldDraft(m, state), false);
  assert.equal(shouldDraft({ ...m, message_id: 'om_new' }, state), true);
});

// ---- 2026-10-23 优化 ----
import { myReplies, isAck, skipAck, nextBatches, burstKey } from '../lib/inbox.mjs';

test('myReplies：返回算作回复的那几条我的消息', () => {
  const r = myReplies({ ...m, chat_type: 'p2p' }, [mine({ message_id: 'om_a', reply_to: 'om_q' }), { ...mine({}), sender: { id: 'ou_x' } }], ME);
  assert.deepEqual(r.map((x) => x.message_id), ['om_a']);
});

test('isAck：好的 / OK / 谢谢 / 表情 是纯确认；带了新内容的不算', () => {
  for (const t of ['好的', 'OK', 'okk', '谢了', '好 谢谢', '[比心][比心][比心]', '@张三 收到', '嗯嗯 好', '辛苦了！', '👍']) assert.equal(isAck(t), true, t);
  for (const t of ['好 谢谢 我下午看看', '好的，那 kimi 呢', '可以吗', '', '好，他们给导呢，稍等一会哈']) assert.equal(isAck(t), false, t);
});

test('skipAck：纯确认且我上一句不是在问 → 跳过；我刚问了问题，对方回「好的」→ 不跳', () => {
  const ack = { message_id: 'om_k', create_time: '2026-10-23 11:56', sender: { id: 'ou_u5' }, content: 'OK' };
  const before = (content) => [{ message_id: 'om_p', create_time: '2026-10-23 11:55', sender: { id: ME }, content }, ack];
  assert.equal(skipAck([ack], before('账单对比图在这，kimi 官方的还缺'), ME), true);
  assert.equal(skipAck([ack], before('那我今晚先切过去，你看行吗？'), ME), false);
  assert.equal(skipAck([ack, { ...ack, message_id: 'om_k2', content: '另外 kimi 的呢' }], before('x'), ME), false);
});

test('nextBatches：同一会话同一人的连发合成一批；在处理的会话、等重试的批次先不动', () => {
  const q = (id, chat, sender, t, extra = {}) => ({ message_id: id, chat_id: chat, sender: { id: sender }, create_time: t, thread_id: null, ...extra });
  const queue = [q('a1', 'oc_a', 'ou_1', '2026-10-23 12:09'), q('b1', 'oc_b', 'ou_2', '2026-10-23 12:09'), q('a2', 'oc_a', 'ou_1', '2026-10-23 12:09'),
    q('a3', 'oc_a', 'ou_9', '2026-10-23 12:10'), q('c1', 'oc_c', 'ou_3', '2026-10-23 12:10', { retryAt: 2e12 })];
  const batches = nextBatches(queue, new Set([burstKey(queue[1])]), 1e12);
  assert.deepEqual(batches.map((b) => b.map((x) => x.message_id)), [['a1', 'a2'], ['a3']]);
});

test('shouldDraft：连发合并起草过的消息（burst 里的）也不再起草', () => {
  const state = { items: { om_card: { orig: { message_id: 'om_last', burst: ['om_q', 'om_last'] } } } };
  assert.equal(shouldDraft(m, state), false);
});

import { handledBy, ownReplies } from '../lib/inbox.mjs';
test('handledBy：卡片发出后我在原会话亲自回的才算；助手替我发的、卡片之前的不算', () => {
  const orig = { message_id: 'om_q', chat_type: 'p2p', create_time: '2026-10-23 11:34', sender_id: 'ou_u1' };
  const msgs = [mine({ message_id: 'om_old', create_time: '2026-10-23 11:35' }), mine({ message_id: 'om_fr', create_time: '2026-10-23 11:56', reply_to: 'om_q' }),
    mine({ message_id: 'om_me', create_time: '2026-10-23 11:58', reply_to: 'om_q', content: '收到' })];
  assert.deepEqual(handledBy(orig, msgs, ME, new Set(['om_fr']), '2026-10-23 11:37').map((x) => x.message_id), ['om_me']);
  // lark-cli 按时间倒序给；返回按时间正序（先回的在前），记「我实际怎么回的」取前几条
  const desc = [mine({ message_id: 'om_2', create_time: '2026-10-23 12:00', reply_to: 'om_q' }), mine({ message_id: 'om_1', create_time: '2026-10-23 11:58', reply_to: 'om_q' })];
  assert.deepEqual(handledBy(orig, desc, ME, new Set(), '2026-10-23 11:37').map((x) => x.message_id), ['om_1', 'om_2']);
  // 群里：orig 只有 sender_id，也能按「@ 了发送人」认
  const g = { ...orig, chat_type: 'group' };
  assert.deepEqual(handledBy(g, [mine({ message_id: 'om_at', create_time: '2026-10-23 11:58', mentions: [{ id: 'ou_u1' }] })], ME, new Set(), '2026-10-23 11:37').map((x) => x.message_id), ['om_at']);
});

test('handledBy：私聊主消息流里聊别的事不算回过这条；明确引用这条才算', () => {
  const orig = { message_id: 'om_q', chat_type: 'p2p', create_time: '2026-10-22 21:20', sender_id: 'ou_u10' };
  const later = { message_id: 'om_r', chat_type: 'p2p', create_time: '2026-10-22 21:25', content: '另外一件事', sender: { id: ME } };
  assert.deepEqual(handledBy(orig, [later], ME, new Set(), '2026-10-22 21:20'), []);
  assert.deepEqual(handledBy(orig, [{ ...later, reply_to: 'om_q' }], ME, new Set(), '2026-10-22 21:20').map((x) => x.message_id), ['om_r']);
});

test('handledBy：出卡后原消息才被开话题 → 话题里的回复也算回过；主消息流里别的话不算', () => {
  const orig = { message_id: 'om_q', chat_type: 'p2p', create_time: '2026-10-22 21:20', sender_id: 'ou_u10' };
  const inThread = { message_id: 'om_t', chat_type: 'p2p', create_time: '2026-10-22 21:25', thread_id: 'omt_x', content: '话题里回他', sender: { id: ME } };
  assert.deepEqual(handledBy(orig, [inThread], ME, new Set(), '2026-10-22 21:20', 'omt_x').map((x) => x.message_id), ['om_t']);
  assert.deepEqual(handledBy(orig, [inThread], ME, new Set(), '2026-10-22 21:20').map((x) => x.message_id), []); // 没取到 threadId 时不误认
});

// 10-23 私聊：同一个同事连着问了 4 件事（4 张卡），我之后回的一句被记到了 4 张卡上，「草稿 vs 我实际怎么回的」配错了
test('ownReplies：我回的话只算给它前面最近的那张卡；别的会话、别的人的卡不影响', () => {
  const card = (id, t, o = {}) => ({ orig: { message_id: id, chat_id: 'oc_p', chat_type: 'p2p', sender_id: 'ou_u1', create_time: t, ...o } });
  const items = { a: card('om_a', '2026-10-23 14:00'), b: card('om_b', '2026-10-23 14:05'), c: card('om_c', '2026-10-23 14:30'),
    other: card('om_x', '2026-10-23 14:01', { sender_id: 'ou_u2' }), thread: card('om_t', '2026-10-23 14:02', { thread_id: 'omt_1' }) };
  const r1 = mine({ message_id: 'om_r1', create_time: '2026-10-23 14:03' }), r2 = mine({ message_id: 'om_r2', create_time: '2026-10-23 14:40' });
  assert.deepEqual(ownReplies(items.a, items, [r1, r2]).map((x) => x.message_id), ['om_r1']); // 别人的卡、话题里的卡不算「下一张」
  assert.deepEqual(ownReplies(items.b, items, [r2]).map((x) => x.message_id), []); // 14:40 那句是回 c 的
  assert.deepEqual(ownReplies(items.c, items, [r2]).map((x) => x.message_id), ['om_r2']);
});

// 2026-10-23 18:41 秦十在部署卡话题里先「@孙七 帮忙点一下谢谢」再单独「@张三」：只 @ 我是在叫我，不是「好的」
test('isAck：只有 @ 没有别的字是在叫我，不算纯确认', () => {
  assert.equal(isAck('@张三'), false);
  assert.equal(isAck('@张三 @孙七'), false);
  assert.equal(isAck('@张三 好的'), true);
});

// 对方报错，我先回了句「我看看」：助手查完不能因为「已回复」就把草稿扔了
test('myReplies：「我看看 / 稍等 / 我查一下」这种占位不算回过；带了实际内容的算', () => {
  const p2p = { ...m, chat_type: 'p2p' };
  for (const t of ['我看看', '我看一下哈', '稍等', '好 我查下', '收到 我看看', '马上']) assert.deepEqual(myReplies(p2p, [mine({ reply_to: 'om_q', content: t })], ME), [], t);
  assert.equal(myReplies(p2p, [mine({ reply_to: 'om_q', content: '我看看 怀疑是模型自己的内容审核' })], ME).length, 1);
  assert.equal(myReplies(p2p, [mine({ reply_to: 'om_q', content: '我看看' }), mine({ message_id: 'om_r2', reply_to: 'om_q', content: '查清楚了，是 WebSearch 发的 thinking=disabled' })], ME).length, 1);
});

test('见过的消息记 30 天；删掉的记下 floor，比 floor 早发的消息照样当见过（不会过期后又办一遍）', () => {
  const now = Date.parse('2026-12-01T12:00:00+08:00');
  const seen = { om_old: now - SEEN_TTL_MS - 1, om_new: now - 1000 };
  const floor = pruneSeen(seen, 0, now);
  assert.deepEqual(Object.keys(seen), ['om_new']);
  assert.equal(floor, now - SEEN_TTL_MS - 1);
  const msg = (id, t) => ({ message_id: id, create_time: t });
  assert.equal(unseen(seen, msg('om_new', '2026-12-01 11:59'), floor), false); // 还记得
  assert.equal(unseen(seen, msg('om_old', '2026-10-31 09:00'), floor), false); // 忘了，但比 floor 早
  assert.equal(unseen(seen, msg('om_fresh', '2026-12-01 11:59'), floor), true);
  assert.equal(pruneSeen(seen, floor + 5, now), floor + 5); // floor 只往后走
});
