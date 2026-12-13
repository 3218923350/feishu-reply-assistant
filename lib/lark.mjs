// 调 lark-cli：成功信封在 stdout，错误信封（ok: false）在 stderr；唤醒瞬间偶发的 token_expired（99991677）等刷新后重试一次

function parseJson(s) {
  const t = String(s || '').trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch { return null; }
}

export function parseLarkEnvelope(r) {
  const out = parseJson(r?.out);
  if (out && typeof out === 'object') return out;
  const err = parseJson(r?.err);
  if (err && typeof err === 'object') return err;
  return null;
}

export const isTokenExpired = (err) => err?.subtype === 'token_expired' || err?.code === 99991677;

export const isAuthError = (e) =>
  ['authentication', 'authorization'].includes(e?.larkError?.type) || /authorization|token|auth/i.test(String(e?.message || e));

export function makeLark({ run, bin = 'lark-cli', dir, botEnv = process.env, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log, retryDelayMs = 1500 }) {
  return async function lark(args, asBot = false, cwd = dir) {
    const cmd = args.slice(0, 2).join(' ');
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await run(bin, args, { env: asBot ? botEnv : process.env, cwd });
      const j = parseLarkEnvelope(r);
      if (!j) throw new Error(`lark-cli ${cmd} 非 JSON 输出: ${(r.err || r.out).slice(0, 300)}`);
      if (j.ok) return j.data;
      if (attempt === 0 && isTokenExpired(j.error)) {
        log?.('retry', `lark-cli ${cmd} token_expired，等 ${retryDelayMs}ms 后重试一次`);
        if (retryDelayMs > 0) await sleep(retryDelayMs);
        continue;
      }
      const err = new Error(`lark-cli ${cmd} 失败: ${JSON.stringify(j.error).slice(0, 400)}`);
      err.larkError = j.error;
      throw err;
    }
  };
}
