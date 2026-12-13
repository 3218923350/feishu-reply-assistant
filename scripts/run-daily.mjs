#!/usr/bin/env node
// macOS launchd 直接执行 /bin/bash 访问 ~/Documents 下的脚本会被 TCC 拦（Operation not permitted）；
// 经由与常驻服务相同的 node 启动，子进程可继承 node 的目录授权。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const daily = path.join(path.dirname(fileURLToPath(import.meta.url)), 'daily.sh');
const r = spawnSync('/bin/bash', [daily, ...process.argv.slice(2)], { stdio: 'inherit' });
if (r.error) { console.error(r.error.message); process.exit(1); }
process.exit(r.status ?? 1);
