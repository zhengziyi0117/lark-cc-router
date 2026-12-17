import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgent, type AgentEvent } from './agent.ts';
import { allow } from './acp.ts';

/**
 * 假的 ACP agent：会话存在内存里只认 s1；每次 prompt 先要一次「执行命令」的权限，再把它看到的东西当答案吐回来，
 * 测试就能断言我们发了什么、批没批。prompt 里有 slow 就一直等到 session/cancel；有 silent 就一个字不说。
 */
const FAKE = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const fs = require('node:fs');
const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const upd = (u) => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: u } });
const seen = []; let perm; let pid; let mode = 'default'; let model = 'm-default';
const waiting = new Map();
rl.on('line', (l) => {
  const m = JSON.parse(l);
  seen.push(m.method || 'reply');
  fs.writeFileSync(process.env.ACP_LOG + '.tmp', JSON.stringify(seen)); fs.renameSync(process.env.ACP_LOG + '.tmp', process.env.ACP_LOG); // 被 kill 时别留半个文件
  if (!m.method) { const w = waiting.get(m.id); waiting.delete(m.id); return w(m.result); }
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result });
  if (m.method === 'initialize') return ok({ protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } });
  const sess = { modes: { currentModeId: mode, availableModes: [{ id: 'default' }, { id: 'auto' }] },
    configOptions: [{ id: 'model', category: 'model', currentValue: model }] };
  if (m.method === 'session/new') return ok({ sessionId: 's1', ...sess });
  if (m.method === 'session/load') {
    if (m.params.sessionId !== 's1') return out({ jsonrpc: '2.0', id: m.id, error: { code: -32002, message: 'no such session' } });
    upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '历史回放' } });
    return ok(sess);
  }
  if (m.method === 'session/set_mode') { mode = m.params.modeId; return ok({}); }
  if (m.method === 'session/set_config_option') { model = m.params.value; return ok({}); }
  if (m.method === 'session/cancel') { return pid && out({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } }); }
  if (m.method === 'session/prompt') {
    const text = m.params.prompt[0].text;
    if (text.includes('slow')) { pid = m.id; upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '开头' } }); return; }
    if (text.includes('silent')) return ok({ stopReason: 'end_turn' });
    upd({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想' } });
    upd({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '一想' } });
    upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '我先看看。' } });
    upd({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'find .', kind: 'execute', status: 'pending', rawInput: { command: 'find .' } });
    out({ jsonrpc: '2.0', id: 900, method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 't1', title: 'find .', kind: 'execute' },
      options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] } });
    out({ jsonrpc: '2.0', id: 901, method: 'fs/read_text_file', params: { path: '/etc/hosts' } });
    waiting.set(900, (r) => {
      perm = r.outcome.optionId;
      upd({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: perm === 'yes' ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }] });
      upd({ sessionUpdate: 'usage_update', used: 1234, size: 100000 });
      const answer = JSON.stringify({ perm, mode, model, sys: text.startsWith('系统'), images: m.params.prompt.length - 1 });
      upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer.slice(0, 10) } });
      upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer.slice(10) } });
      ok({ stopReason: 'end_turn', usage: { outputTokens: 42 } });
    });
    waiting.set(901, () => {});
  }
});
`;

function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lcr-acp-')));
  const script = join(dir, 'fake.cjs');
  writeFileSync(script, FAKE);
  writeFileSync(join(dir, 'pic.png'), 'png');
  process.env.ACP_LOG = join(dir, 'log.json');
  const calls = () => JSON.parse(readFileSync(process.env.ACP_LOG!, 'utf8')) as string[];
  const run = (prompt: string, acp: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const events: AgentEvent[] = [];
    const r = runAgent({ project: dir, prompt, systemPrompt: '系统提示词', claudeArgs: [], signal, onEvent: (e) => events.push(e),
      acp: { command: `${process.execPath} ${script}`, ...acp } });
    return r.then((res) => ({ ...res, events }));
  };
  return { dir, run, calls };
}

test('ACP：新会话带系统提示词、按只读档拒掉执行命令、事件对上卡片', { timeout: 10_000 }, async () => {
  const { dir, run, calls } = setup();
  const r = await run('问题', { images: [join(dir, 'pic.png')] });
  assert.equal(r.ok, true);
  assert.equal(r.sessionId, 'acp:s1');
  assert.deepEqual(JSON.parse(r.text), { perm: 'no', mode: 'default', model: 'm-default', sys: true, images: 1 });
  const kinds = r.events.map((e) => e.kind);
  assert.equal(kinds[0], 'init');
  assert.deepEqual(r.events.find((e) => e.kind === 'thinking'), { kind: 'thinking', text: '想一想' }, '思考攒成一段再发');
  assert.deepEqual(r.events.find((e) => e.kind === 'text' && !e.partial), { kind: 'text', text: '我先看看。', itemId: 'm0' }, '工具前那段单独收尾');
  assert.deepEqual(r.events.find((e) => e.kind === 'tool'), { kind: 'tool', id: 't1', name: 'find .', input: { command: 'find .' } });
  assert.deepEqual(r.events.find((e) => e.kind === 'result'), { kind: 'result', id: 't1', text: 'a.txt', isError: true });
  assert.ok(r.events.some((e) => e.kind === 'usage' && e.ctx === 1234), '上下文用量');
  assert.ok(r.events.some((e) => e.kind === 'usage' && e.total && e.out === 42), '输出 token');
  assert.equal(kinds.at(-1), 'done');
  assert.ok(calls().includes('reply'), '它调我们没提供的 fs 方法，回了「不支持」，没卡住');
});

test('ACP：可改档切 auto 模式，全放开档批执行命令；模型走配置项', { timeout: 10_000 }, async () => {
  const { run } = setup();
  assert.deepEqual(JSON.parse((await run('问题', { permission: 'auto', model: 'm2' })).text),
    { perm: 'no', mode: 'auto', model: 'm2', sys: true, images: 0 });
  assert.equal(JSON.parse((await run('问题', { permission: 'all' })).text).perm, 'yes');
  assert.equal(allow(undefined, 'read'), true);
  assert.equal(allow(undefined, 'edit'), false);
  assert.equal(allow('auto', 'edit'), true);
  assert.equal(allow('auto', 'delete'), false);
  assert.equal(allow('all', 'delete'), true);
});

test('ACP：接回会话不重复带系统提示词、不转发历史回放；会话没了报 session not found', { timeout: 10_000 }, async () => {
  const { run, calls } = setup();
  const r = await run('追问', { resume: 's1' });
  assert.equal(r.ok, true);
  assert.equal(JSON.parse(r.text).sys, false);
  assert.ok(calls().includes('session/load'));
  assert.ok(!r.events.some((e) => e.kind === 'text' && e.text.includes('历史回放')));
  const gone = await run('追问', { resume: 'nope' });
  assert.equal(gone.ok, false);
  assert.match(gone.error!, /session not found/, 'pipeline 认这句，带完整话题从零重跑');
  assert.ok(!gone.events.some((e) => e.kind === 'init'), '没发过事件，卡片还是空的，才会重跑');
});

test('ACP：取消发 session/cancel；一个字没说算失败并说明；命令起不来报错', { timeout: 10_000 }, async () => {
  const { run, calls } = setup();
  const ac = new AbortController();
  const p = run('slow', {}, ac.signal);
  setTimeout(() => ac.abort(), 300);
  const r = await p;
  assert.equal(r.ok, false);
  assert.ok(calls().includes('session/cancel'));
  const silent = await run('silent');
  assert.equal(silent.ok, false);
  assert.match(silent.error!, /没有输出/);
  const bad = await runAgent({ project: '/tmp', prompt: 'x', systemPrompt: '', claudeArgs: [], acp: { command: 'lcr-no-such-acp-cmd acp' } });
  assert.equal(bad.ok, false);
  assert.match(bad.error!, /lcr-no-such-acp-cmd/);
});
