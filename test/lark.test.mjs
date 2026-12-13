import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isAuthError, isTokenExpired, makeLark, parseLarkEnvelope } from '../lib/lark.mjs';
import { isExternalDenied } from '../lib/commands.mjs';

const TOKEN_EXPIRED_ERR = JSON.stringify({
  ok: false,
  identity: 'user',
  error: {
    type: 'authentication',
    subtype: 'token_expired',
    code: 99991677,
    message: 'Authentication token expired. Please request a new one.',
  },
}, null, 2);

test('parseLarkEnvelope：stdout 为空时解析 stderr 的错误 JSON 信封', () => {
  const j = parseLarkEnvelope({ code: 1, out: '', err: TOKEN_EXPIRED_ERR });
  assert.equal(j.ok, false);
  assert.equal(j.error.code, 99991677);
  assert.equal(isTokenExpired(j.error), true);
  assert.equal(parseLarkEnvelope({ code: 1, out: '', err: 'plain stderr' }), null);
});

test('makeLark：stderr 里的 JSON 错误不再误报「非 JSON 输出」，外部群 230027 仍可识别', async () => {
  const lark = makeLark({
    run: async () => ({
      code: 1,
      out: '',
      err: JSON.stringify({ ok: false, identity: 'user', error: { type: 'authorization', subtype: 'user_unauthorized', code: 230027, message: 'external' } }),
    }),
    retryDelayMs: 0,
  });
  await assert.rejects(
    () => lark(['im', '+messages-reply', '--as', 'user']),
    (e) => {
      assert.match(e.message, /^lark-cli im \+messages-reply 失败:/);
      assert.doesNotMatch(e.message, /非 JSON/);
      assert.equal(isExternalDenied(e), true);
      assert.equal(isAuthError(e), true);
      return true;
    },
  );
});

test('makeLark：唤醒瞬间的单次 token_expired 重试一次后成功，不抛错', async () => {
  let calls = 0;
  const waits = [];
  const logs = [];
  const lark = makeLark({
    run: async () => {
      calls++;
      if (calls === 1) return { code: 1, out: '', err: TOKEN_EXPIRED_ERR };
      return { code: 0, out: JSON.stringify({ ok: true, identity: 'user', data: { messages: [{ message_id: 'om_1' }] } }), err: '' };
    },
    sleep: async (ms) => waits.push(ms),
    log: (...a) => logs.push(a.join(' ')),
    retryDelayMs: 1200,
  });
  const data = await lark(['im', '+messages-mget', '--as', 'user']);
  assert.equal(calls, 2);
  assert.deepEqual(waits, [1200]);
  assert.equal(data.messages[0].message_id, 'om_1');
  assert.ok(logs.some((l) => l.includes('token_expired')));
});

test('makeLark：token_expired 重试后仍失败时正常抛错并识别为授权错误', async () => {
  let calls = 0;
  const lark = makeLark({
    run: async () => {
      calls++;
      return { code: 1, out: '', err: TOKEN_EXPIRED_ERR };
    },
    sleep: async () => {},
    retryDelayMs: 10,
  });
  await assert.rejects(
    () => lark(['im', '+messages-mget', '--as', 'user']),
    (e) => {
      assert.equal(calls, 2);
      assert.match(e.message, /lark-cli im \+messages-mget 失败:/);
      assert.match(e.message, /99991677/);
      assert.equal(isAuthError(e), true);
      return true;
    },
  );
});

test('makeLark：真正非 JSON 输出（如空输出/超时）保留原报错格式', async () => {
  const lark = makeLark({ run: async () => ({ code: null, out: '', err: '' }), retryDelayMs: 0 });
  await assert.rejects(() => lark(['im', '+chat-messages-list']), /非 JSON 输出/);
});

test('端到端 --once：首次调用 stderr 返回 token_expired 时自动重试一次并成功完成', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-retry-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ name: '张三', open_id: 'ou_me', draft_chat_id: 'oc_draft' }));
  const flag = path.join(dir, 'called');
  const lark = path.join(dir, 'lark');
  fs.writeFileSync(lark, `#!/bin/bash
if [ ! -f "${flag}" ]; then
  touch "${flag}"
  cat >&2 <<'EOF'
${TOKEN_EXPIRED_ERR}
EOF
  exit 1
fi
echo '{"ok":true,"data":{"messages":[]}}'
`, { mode: 0o755 });
  const r = spawnSync(process.execPath, ['assistant.mjs', '--once'], {
    env: { ...process.env, HOME: dir, FRA_HOME: dir, FRA_LARK: lark, FRA_ORCA: '/nonexistent' },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /retry lark-cli im \+messages-search token_expired/);
});
