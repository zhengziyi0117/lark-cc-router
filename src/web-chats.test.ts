import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from './config.ts';
import { Db } from './db.ts';
import type { Chat } from './lark.ts';
import { Pool } from './store.ts';
import { startWeb } from './web.ts';

// 机器人私聊只有当时接待的应用读得到。chat_type=private 在群里指非公开群。
const cli = `#!/usr/bin/env node
const args = process.argv.slice(2);
const arg = key => args.includes(key) ? args[args.indexOf(key) + 1] : '';
const members = args[0] === 'im' && args[1] === '+chat-members-list';
const id = members ? arg('--chat-id') : args[2]?.split('/').pop(), as = arg('--as'), app = arg('--profile');
require('node:fs').appendFileSync(__dirname + '/calls', [id, as, app, ...(members ? ['members'] : [])].join(':') + '\\n');
let data;
if (members && as === 'user') {
  const me = { member_id: 'ou_me', name: '本人' };
  if (id === 'oc_p001') data = { users: [me, {member_id:'ou_a', name:'小王'}], bots: [] };
  if (id === 'oc_p002') data = { users: [{member_id:'ou_b', name:'小李'}, me], bots: [] };
  if (id === 'oc_p003') data = { users: [me], bots: [{member_id:'ou_bot', name:'测试助手'}] };
  // oc_p004 无权查成员
} else if (args[0] === 'api' && args[1] === 'GET' && args[2] === '/open-apis/im/v1/chats/' + id) {
  if (id === 'oc_group' && as === 'user') data = { name: '排查群', chat_mode: 'group', chat_type: 'private' };
  if (id === 'oc_config' && as === 'user') data = { name: '值班群', chat_mode: 'group' };
  if (id === 'oc_dm' && as === 'bot' && app === 'cli_original') data = { name: '', chat_mode: 'p2p' };
  if (id.startsWith('oc_p') && as === 'user') data = { chat_mode: 'p2p' };
} else process.exit(1);
setTimeout(() => console.log(JSON.stringify(data ? {ok:true, data} : {ok:false, error:{message:'无权查看'}})), 80);
`;

test('补查会话只查已知 ID，跨请求去重，本人发起的私聊按对方命名，机器人私聊沿用原应用', { skip: process.platform === 'win32', timeout: 10000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lcr-web-chats-'));
  const prev = process.env.LCR_LARK_CLI;
  process.env.LCR_LARK_CLI = join(dir, 'fake.cjs');
  writeFileSync(process.env.LCR_LARK_CLI, cli, { mode: 0o755 });
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({
    user: { on: false, chats: { oc_config: '' } },
    bot: { on: false, allP2p: false, allGroups: false, apps: { oc_dm: 'cli_changed' } },
  }));
  const db = { user: new Db(dir), bot: new Db(dir, 'bot.db') };
  const server = startWeb({ ...loadConfig(config), port: 0, stateDir: dir, me: 'ou_me' }, db, new Pool(1));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.user.close(); db.bot.close();
    rmSync(dir, { recursive: true });
    if (prev === undefined) delete process.env.LCR_LARK_CLI; else process.env.LCR_LARK_CLI = prev;
  });
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const resolve = async (ids: string[], status = 200) => {
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/chats/resolve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }),
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data.chats;
  };
  const save = (store: Db, chatId: string, msgId: string, who: string) => {
    store.claim({ chatId, msgId, who, q: '问题', bot: store === db.bot ? 'cli_original' : undefined });
    store.settle(msgId, 'done', '答复');
  };
  save(db.user, 'oc_group', 'om_group', '张三');
  save(db.user, 'oc_gone', 'om_gone', '李四');
  const privateIds = ['oc_p001', 'oc_p002', 'oc_p003', 'oc_p004'];
  for (const id of privateIds) save(db.user, id, 'om_' + id, '本人');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  save(db.bot, 'oc_dm', 'om_dm', '王五');
  t.mock.timers.tick(1);
  save(db.bot, 'oc_dm', 'cron-newer', '定时日报');
  t.mock.timers.reset();

  for (const ids of [[], [''], ['oc_group', 'oc_bad/..'], Array.from({ length: 21 }, (_, i) => 'oc_' + i)]) await resolve(ids, 400);
  assert.deepEqual(await resolve(Array.from({ length: 20 }, (_, i) => 'oc_unknown' + i)), []);
  const shared = ['oc_group', 'oc_dm', ...privateIds];
  const [first, second] = await Promise.all([resolve([...shared, ...shared, 'oc_config', 'oc_gone']), resolve(shared)]);
  const indexed = (rows: Chat[]) => rows.map(r => [r.chatId, r.name, r.mode]).sort();
  const expected = [
    ['oc_dm', '王五', 'p2p'], ['oc_group', '排查群', 'group'],
    ['oc_p001', '小王', 'p2p'], ['oc_p002', '小李', 'p2p'],
    ['oc_p003', '测试助手', 'p2p'], ['oc_p004', '私聊 …p004', 'p2p'],
  ];
  assert.deepEqual(indexed(first), [['oc_config', '值班群', 'group'], ...expected]);
  assert.deepEqual(indexed(second), expected);
  assert.deepEqual(indexed(await resolve([...shared, 'oc_gone'])), expected);
  const calls = readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
  assert.deepEqual(calls.filter(c => c.startsWith('oc_dm:')), ['oc_dm:user:', 'oc_dm:bot:cli_original']);
  assert.deepEqual(calls.sort(), [
    'oc_config:user:', 'oc_dm:bot:cli_original', 'oc_dm:user:', 'oc_gone:user:', 'oc_group:user:',
    ...privateIds.flatMap(id => [id + ':user:', id + ':user::members']),
  ]);
});
