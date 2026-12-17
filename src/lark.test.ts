import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { botIdentity, deleteMessage, kitOf, replyCard, updateCard } from './lark.ts';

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
});
