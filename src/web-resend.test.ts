import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db } from './db.ts';
import { Pool } from './store.ts';
import { startJob, finishJob } from './bus.ts';
import { loadConfig } from './config.ts';
import { startWeb } from './web.ts';

// 只记录发卡目标。读原消息和读新卡片的话题 ID 也都由假 CLI 应答。
const cli = `#!/usr/bin/env node
const args = process.argv.slice(2);
const arg = key => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;
const ok = data => console.log(JSON.stringify({ok:true, data}));
if (args[1] === '+messages-mget') {
  const id = arg('--message-ids');
  ok({ messages: [{ message_id:id, chat_id:'oc_group', thread_id:'omt_' + id }] });
} else if (args[1] === 'GET') {
  ok({chat_mode:'group',items:[{}]});
} else if (['+messages-send', '+messages-reply'].includes(args[1])) {
  const to = arg('--message-id') || arg('--chat-id') || arg('--user-id');
  const send = {op:args[1], to, as:arg('--as'), app:arg('--profile'), thread:args.includes('--reply-in-thread')};
  require('node:fs').appendFileSync(__dirname + '/sent', JSON.stringify(send) + '\\n');
  setTimeout(() => ok({message_id:'card_' + to}), 80);
} else process.exit(1);
`;

test('重发只投递一次，沿用原来的目标、身份和锚点，保留模型错误', { skip: process.platform === 'win32', timeout: 10000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lcr-resend-'));
  const prev = process.env.LCR_LARK_CLI;
  process.env.LCR_LARK_CLI = join(dir, 'fake.cjs');
  writeFileSync(process.env.LCR_LARK_CLI, cli, { mode: 0o755 });
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ user: { on: false }, bot: { on: false, allP2p: false, allGroups: false } }));
  const db = { user: new Db(dir), bot: new Db(dir, 'bot.db') };
  const server = startWeb({ ...loadConfig(config), me: 'ou_me', port: 0, stateDir: dir }, db, new Pool(1));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.user.close(); db.bot.close();
    rmSync(dir, { recursive: true, force: true });
    if (prev === undefined) delete process.env.LCR_LARK_CLI; else process.env.LCR_LARK_CLI = prev;
  });
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const api = 'http://127.0.0.1:' + addr.port + '/api/';
  const health = await fetch(api + 'health').then((r) => r.json());
  assert.equal(health.find((x: any) => x.name === 'Codex').state, 'idle');
  assert.deepEqual(await fetch(api + 'transcript?session=codex:unknown').then((r) => r.json()), { turns: [] });
  assert.equal((await fetch(api + 'schedule', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delete: true }),
  })).status, 400);
  const resend = async (id: string, mode = 'bot') => {
    const res = await fetch(api + 'resend', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, mode }),
    });
    await res.json();
    return res.status;
  };
  const sent = () => readFileSync(join(dir, 'sent'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
  const origin = { who: '巡检', q: '问题', chatId: 'oc_group', bot: 'cli_original' };
  db.bot.claim({ ...origin, msgId: 'cron-first' });
  db.bot.settle('cron-first', 'failed', '报告', undefined, 'codex:report', '飞书超时');
  const pair = await Promise.all([resend('cron-first'), resend('cron-first')]);
  assert.deepEqual(pair.sort(), [200, 409]);
  assert.equal(await resend('cron-first'), 409, '成功后不能重复发');
  assert.equal(db.bot.get('cron-first')?.status, 'done');
  assert.equal(db.bot.sessionFor('card_oc_group'), 'codex:report');
  assert.equal(db.bot.sessionFor('omt_card_oc_group'), 'codex:report');
  assert.equal(db.user.sessionFor('card_oc_group'), undefined);

  db.bot.claim({ ...origin, msgId: 'om_target' });
  db.bot.settle('om_target', 'done', '旧答', undefined, 'codex:follow');
  const web = startJob({ ...origin, id: 'test-follow', project: dir, mode: 'bot', test: true, reply: true, replyTo: 'om_target', session: 'codex:follow' });
  finishJob(web.id, { status: 'failed', answer: '追问答案', error: '飞书卡片：没发出去', sendError: '没发出去' });
  assert.equal(await resend(web.id), 200);
  assert.equal(web.status, 'done');
  assert.equal(db.bot.sessionFor('omt_card_om_target'), 'codex:follow');
  assert.equal(db.bot.get('om_target')?.answer, '旧答');

  const error = 'agent 非正常结束：模型超时';
  db.user.claim({ ...origin, msgId: 'om_partial', bot: undefined });
  db.user.settle('om_partial', 'failed', '部分结果', error, 's-original', '卡片失败');
  assert.equal(await resend('om_partial', 'user'), 200);
  const partial = db.user.get('om_partial')!;
  assert.deepEqual([partial.status, partial.error, partial.sendError], ['failed', error, undefined]);
  assert.equal(await resend('om_partial', 'user'), 409, '模型仍失败也不能再发同一份结果');
  assert.equal(db.user.sessionFor('card_om_partial'), 's-original');
  assert.deepEqual(sent(), [
    { op: '+messages-send', to: 'oc_group', as: 'bot', app: 'cli_original', thread: false },
    { op: '+messages-reply', to: 'om_target', as: 'bot', app: 'cli_original', thread: true },
    { op: '+messages-reply', to: 'om_partial', as: 'user', thread: true },
  ]);
});
