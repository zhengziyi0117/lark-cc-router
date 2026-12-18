import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { botConnections, botIdentity, botInChat, chatActivity, consume, deleteMessage, kitOf, replyCard, updateCard } from './lark.ts';

test('同一条消息回两次是两张卡片 —— 幂等键按消息 id 固定的话，飞书直接返回第一次那条，「再跑一次」的新卡片发不出去', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lcr-lark-'));
  // 假 lark-cli，照飞书的规矩：同一个 idempotency key 只发一次，再来就返回第一次那条消息的 id
  const fake = join(dir, 'lark-cli');
  writeFileSync(fake, `#!/bin/sh
prev=""; key=""
for a in "$@"; do [ "$prev" = "--idempotency-key" ] && key="$a"; prev="$a"; done
f="${dir}/k-$key"
[ -f "$f" ] || echo "om_$(ls "${dir}" | wc -l | tr -d ' ')" > "$f"
printf '{"ok":true,"data":{"message_id":"%s"}}' "$(cat "$f")"
`, { mode: 0o755 });
  const prev = process.env.LCR_LARK_CLI;
  process.env.LCR_LARK_CLI = fake;
  try {
    const a = await replyCard('om_q', { card: 1 }, true, 'bot');
    const b = await replyCard('om_q', { card: 2 }, true, 'bot');
    assert.notEqual(a, b);
  } finally {
    if (prev === undefined) delete process.env.LCR_LARK_CLI; else process.env.LCR_LARK_CLI = prev;
  }
});

test('指定了机器人的每个调用都带它的 --profile，没指定的不带（跟主应用走）', { skip: process.platform === 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lcr-profile-'));
  writeFileSync(join(dir, 'lark-cli'), `#!/bin/sh
echo "$@" | tr '\\n' ' ' >> "${dir}/log"; echo >> "${dir}/log"
case "$*" in
  *+chat-list*'--profile cli_b'*) echo '{"data":{"chats":[{"chat_id":"oc_group"}]}}'; exit ;;
  *chats/oc_dm*'--profile cli_b'*) echo '{"data":{"chat_mode":"p2p"}}'; exit ;;
esac
echo '{"ok":true,"data":{"message_id":"om","card_id":"kc","open_id":"ou_b","app_name":"乙"}}'
`, { mode: 0o755 });
  const prev = process.env.LCR_LARK_CLI;
  process.env.LCR_LARK_CLI = join(dir, 'lark-cli');
  t.after(() => { if (prev === undefined) delete process.env.LCR_LARK_CLI; else process.env.LCR_LARK_CLI = prev; });
  const all = async (as: 'bot' | 'bot:cli_b') => {
    writeFileSync(join(dir, 'log'), '');
    await replyCard('om', {}, true, as); await updateCard('om', {}, as); await deleteMessage('om', as);
    const k = kitOf(as);
    await k.create({}); await k.text('kc', 'e', 'x', 1); await k.update('kc', {}, 2); await k.streaming('kc', false, 3);
    return readFileSync(join(dir, 'log'), 'utf8').trim().split('\n');
  };
  const b = await all('bot:cli_b');
  assert.equal(b.length, 7);
  for (const l of b) assert.match(l, /--as bot --profile cli_b/);
  for (const l of await all('bot')) { assert.match(l, /--as bot/); assert.doesNotMatch(l, /--profile/); }
  assert.deepEqual(await botIdentity('cli_b'), { name: '乙', app: 'cli_b', ids: ['ou_b', 'cli_b'] });
  assert.equal(await botInChat('cli_b', 'oc_group'), true);
  assert.equal(await botInChat('cli_b', 'oc_dm'), true);
  assert.equal(await botInChat('cli_other', 'oc_group'), false);
});

test('活跃时间查询跨页面最多同时起四个 CLI，一个失败不影响其余会话', { skip: process.platform === 'win32' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lcr-activity-'));
  const prev = process.env.LCR_LARK_CLI;
  process.env.LCR_LARK_CLI = join(dir, 'lark-cli');
  t.after(() => { if (prev === undefined) delete process.env.LCR_LARK_CLI; else process.env.LCR_LARK_CLI = prev; });
  writeFileSync(process.env.LCR_LARK_CLI, `#!/bin/sh
echo + >> "${dir}/log"
sleep 0.1
echo - >> "${dir}/log"
[ "$4" = "bad" ] && exit 1
echo '{"ok":true,"data":{"messages":[{"create_time":"now"}]}}'
`, { mode: 0o755 });
  const [a, b] = await Promise.all([chatActivity(['a', 'b', 'bad', 'c', 'd']), chatActivity(['e', 'f', 'g'])]);
  assert.deepEqual({ ...a, ...b }, { a: 'now', b: 'now', c: 'now', d: 'now', e: 'now', f: 'now', g: 'now' });
  let active = 0, peak = 0;
  for (const line of readFileSync(join(dir, 'log'), 'utf8').trim().split('\n')) {
    active += line === '+' ? 1 : -1;
    peak = Math.max(active, peak);
  }
  assert.ok(peak <= 4 && peak > 1);
  assert.equal(active, 0);
});

test('长连接启动失败也会重连，收到事件更新状态，停止后移除', { skip: process.platform === 'win32', timeout: 5000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lcr-connect-'));
  const prev = process.env.LCR_LARK_CLI;
  process.env.LCR_LARK_CLI = join(dir, 'lark-cli');
  t.after(() => { if (prev === undefined) delete process.env.LCR_LARK_CLI; else process.env.LCR_LARK_CLI = prev; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const retry = Promise.withResolvers<void>(), event = Promise.withResolvers<void>();
  const stop = consume('event', 'app1', () => event.resolve(), s => { if (s.includes('后重连')) retry.resolve(); });
  t.after(stop);
  assert.equal(botConnections()[0].state, 'connecting');
  await retry.promise;
  assert.equal(botConnections()[0].state, 'reconnecting');
  assert.ok(botConnections()[0].retryAt);
  assert.match(botConnections()[0].error!, /无法启动/);
  writeFileSync(process.env.LCR_LARK_CLI, `#!/bin/sh
echo ready >&2
echo '{"event":{}}'
read line
`, { mode: 0o755 });
  t.mock.timers.tick(5_000);
  await event.promise;
  assert.equal(botConnections()[0].state, 'connected');
  assert.ok(botConnections()[0].lastEventAt);
  assert.equal(botConnections()[0].error, undefined);
  stop();
  assert.deepEqual(botConnections(), []);
});
