// 会话静音：某段时间某个会话交给别的 AI 盯了，助手不起草、不出卡。存在 $FRA_HOME/mutes.json（{ chat_id: { until, name } }），
// 常驻程序每轮读一次；卡下说「静音 2h」或 bin/fra mute 写进去，到点自动失效
import fs from 'node:fs';
import path from 'node:path';

const file = (home) => path.join(home, 'mutes.json');

export function readMutes(home, now = Date.now()) {
  let all = {};
  try { all = JSON.parse(fs.readFileSync(file(home), 'utf8')) || {}; } catch {}
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v?.until > now));
}

function write(home, mutes) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(file(home) + '.tmp', JSON.stringify(mutes, null, 1));
  fs.renameSync(file(home) + '.tmp', file(home));
}

export function mute(home, chatId, until, name = '', now = Date.now()) {
  write(home, { ...readMutes(home, now), [chatId]: { until, name } });
}

export function unmute(home, chatId, now = Date.now()) {
  const m = readMutes(home, now);
  const had = !!m[chatId];
  delete m[chatId];
  write(home, m);
  return had;
}

const DURATION = /^(\d+(?:\.\d+)?)(m|min|分钟?|h|小时|个小时|d|天)$/i;

// 「2h」「30分钟」「1天」→ 到几点；没写时长 = 到今天 24:00（北京时间）；写了但看不懂 = null
export function muteUntil(spec, now = Date.now()) {
  const s = String(spec || '').replace(/\s/g, '');
  if (!s) { const d = new Date(now + 8 * 3600_000); d.setUTCHours(24, 0, 0, 0); return d.getTime() - 8 * 3600_000; }
  const m = s.match(DURATION);
  if (!m) return null;
  const unit = /^(m|min|分)/i.test(m[2]) ? 60_000 : /^(h|小时|个小时)$/i.test(m[2]) ? 3600_000 : 86400_000;
  return now + Number(m[1]) * unit;
}

// 卡下说的话：「静音 2h」「这个会话先别管了 1天」→ { do: 'mute', spec }；「取消静音」→ { do: 'unmute' }；其他 null
// 只说「不用管了」可能只是这一条不用回，不当静音（那是「不」）
export function muteCommand(text) {
  const t = String(text || '').replace(/@\S+/g, '').replace(/[\s，,。.!！]/g, '');
  if (/^(取消静音|恢复|解除静音)(这个?(会话|群))?$/.test(t)) return { do: 'unmute' };
  const m = t.match(/^(?:静音(?:这个?(?:会话|群))?|这个?(?:会话|群)(?:先)?(?:别管了?|不用管了?)|(?:先)?别管这个?(?:会话|群)了?)(.*)$/);
  return m && (!m[1] || DURATION.test(m[1])) ? { do: 'mute', spec: m[1] } : null; // 「静音的问题帮我查一下」是正常吩咐
}

const pad = (n) => String(n).padStart(2, '0');
export const fmtUntil = (ms) => { const d = new Date(ms + 8 * 3600_000); return `${d.getUTCMonth() + 1}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
