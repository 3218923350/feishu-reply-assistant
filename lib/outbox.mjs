// 发消息的统一出口（照 wy-bot 的 outbox）：每条消息一个固定的幂等键，先落盘再发。
// 飞书同一个键 1 小时内只发一条，所以超时、报错、助手重启后再发都不会多出一条；发成功的记下回执，同一个键以后不再发。
// 键怎么定由调用方决定：同一件事（同一张卡发同一句、对同一条消息先回的那句）给同一个键。
import crypto from 'node:crypto';
import fs from 'node:fs';

export const outboxKey = (...parts) => 'fra' + crypto.createHash('sha256').update(parts.map(String).join('\n')).digest('hex').slice(0, 40); // 飞书限 50 字符

export const DEDUP_MS = 55 * 60_000; // 飞书按键去重 1 小时，留 5 分钟余量：超过这个时间还没确认发出去的，不能再盲发
const KEEP_MS = 30 * 86400_000; // 发完的回执留 30 天
const RETRY_MS = [2_000, 8_000]; // 当场重试的间隔
const BACKOFF_MS = [30_000, 2 * 60_000, 10 * 60_000]; // 后台重试的间隔

// 能重试的错：子进程超时 / 崩了（拿不到 JSON）、网络、限流、飞书服务端错。权限、参数、外部会话（230027）这类重试也一样
export function transient(err) {
  const s = String(err?.message || err);
  if (/230027|99991663|99991668|99991672|unauthorized|permission|invalid|not found|not exist/i.test(s)) return false;
  return /非 JSON 输出|timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|network|rate limit|too many|frequency|99991400|internal error|server error|\b5\d\d\b/i.test(s);
}

export class OutboxUnknown extends Error {}

// call(args, rec)：真正去发（args 已经带上 --idempotency-key），成功返回 lark-cli 的 data，失败抛错
export function createOutbox({ file, call, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} }) {
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).items || {}; } catch { return {}; } };
  const items = read();
  const rank = (r) => ({ sent: 3, unknown: 2, failed: 1 }[r?.status] || 0);
  // 落盘前和盘上的合一下：--test / --click 这些单独起的进程也在写这个文件，别把对方刚发的回执盖掉
  function save() {
    const disk = read(), t = now();
    for (const [k, r] of Object.entries(disk)) if (!items[k] || rank(r) > rank(items[k])) items[k] = r;
    for (const [k, r] of Object.entries(items)) if (r.status !== 'pending' && t - (r.lastAt || r.firstAt || 0) > KEEP_MS) delete items[k];
    fs.writeFileSync(file + '.tmp', JSON.stringify({ items }));
    fs.renameSync(file + '.tmp', file);
  }

  async function attempt(rec) {
    rec.attempts = (rec.attempts || 0) + 1;
    rec.lastAt = now();
    save(); // 先记下「在发」：发到一半崩了，重启后知道这条发没发、从什么时候开始的
    try {
      const data = await call([...rec.args, '--idempotency-key', rec.key], rec);
      rec.status = 'sent';
      rec.receipt = { message_id: data?.message_id || null, chat_id: data?.chat_id || null };
      for (const k of ['args', 'error', 'nextAt']) delete rec[k]; // 卡片正文很大，发完不留
      save();
      return { ok: true };
    } catch (e) {
      rec.error = String(e?.message || e).slice(0, 300);
      if (!transient(e)) { rec.status = 'failed'; save(); return { ok: false, err: e, final: true }; }
      return { ok: false, err: e };
    }
  }

  // spec：{ key, args, asBot, cwd, what }。background=true：当场没发成就留着后台接着发（返回 null，不抛）；否则当场重试完还不行就抛
  async function send(spec, { background = false } = {}) {
    const old = items[spec.key];
    if (old?.status === 'sent') { log('outbox', `已发过，不再发 ${spec.what || ''} ${spec.key}`); return { ...old.receipt, dup: true }; }
    if (old?.status === 'unknown') throw new OutboxUnknown(`这条之前没确认发没发出去（${old.error || '超过 1 小时'}），不再发，去会话里看一眼`);
    // 上次没发成、可能发出去了（pending）：接着算 1 小时；上次明确被拒（failed）：这次重新算
    const resume = old?.status === 'pending';
    const rec = items[spec.key] = { key: spec.key, what: spec.what || '', args: spec.args, asBot: !!spec.asBot, cwd: spec.cwd || null,
      background, status: 'pending', firstAt: resume ? old.firstAt : now(), attempts: resume ? old.attempts || 0 : 0 };
    let r;
    for (let i = 0; ; i++) {
      if (rec.attempts && now() - rec.firstAt > DEDUP_MS) return expire(rec);
      r = await attempt(rec);
      if (r.ok) return { ...rec.receipt };
      if (r.final || i >= RETRY_MS.length) break;
      log('outbox', `没发成，${RETRY_MS[i] / 1000} 秒后重试 ${rec.what} ${rec.key}：${rec.error}`);
      await sleep(RETRY_MS[i]);
    }
    if (r.final || !background) { if (!r.final) save(); throw r.err; }
    rec.nextAt = now() + BACKOFF_MS[0];
    save();
    log('outbox', `没发成，转后台重试 ${rec.what} ${rec.key}：${rec.error}`);
    return null;
  }

  function expire(rec) {
    rec.status = 'unknown';
    save();
    log('outbox', `超过 1 小时没确认发出去，不再发 ${rec.what} ${rec.key}：${rec.error || ''}`);
    if (rec.background) return null;
    throw new OutboxUnknown(`这条发了 1 小时都没确认发出去（${rec.error || '没有回执'}），不再发，去会话里看一眼`);
  }

  // 后台：到点的接着发；只发标了 background 的（当场发的由调用方自己决定要不要再来）
  async function drain() {
    for (const rec of Object.values(items).filter((r) => r.status === 'pending' && r.background && (r.nextAt || 0) <= now())) {
      if (now() - rec.firstAt > DEDUP_MS) { expire(rec); continue; }
      const r = await attempt(rec);
      if (r.ok) { log('outbox', `后台补发成功 ${rec.what} ${rec.key}`); continue; }
      if (r.final) { log('outbox', `后台补发失败，不再试 ${rec.what} ${rec.key}：${rec.error}`); continue; }
      rec.nextAt = now() + BACKOFF_MS[Math.min(rec.attempts - 1, BACKOFF_MS.length - 1)];
      save();
    }
  }

  // 发到一半崩了的（pending 且不是后台那种）：重启后由调用方按这条的状态决定接着发还是报「结果未知」
  const get = (key) => items[key] || null;
  return { send, drain, get };
}
