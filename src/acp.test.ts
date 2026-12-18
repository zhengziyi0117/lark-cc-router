import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runAgent, type AgentEvent } from './agent.ts';
import { acpStatus, allow, probeAcp } from './acp.ts';

/**
 * 假的 ACP agent：会话存在内存里只认 s1；每次 prompt 先要一次「执行命令」的权限，再把它看到的东西当答案吐回来，
 * 测试就能断言我们发了什么、批没批。prompt 里有 slow 就一直等到 session/cancel；有 silent 就一个字不说。
 */
const FAKE = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const fs = require('node:fs');
const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const upd = (u) => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: u } });
const MODES = (process.env.FAKE_MODES || 'default,auto').split(','); // 第一个是它的默认模式
const seen = []; let perm; let pid; let mode = MODES[0]; let model = 'm-default'; let effort = 'mid';
const waiting = new Map();
if (process.env.FAKE_HANG) {
  process.on('SIGTERM', () => {});
  setTimeout(() => process.exit(1), 8000).unref();
}
rl.on('line', (l) => {
  const m = JSON.parse(l);
  seen.push(m.method || 'reply');
  fs.writeFileSync(process.env.ACP_LOG + '.tmp', JSON.stringify(seen)); fs.renameSync(process.env.ACP_LOG + '.tmp', process.env.ACP_LOG); // 被 kill 时别留半个文件
  if (process.env.FAKE_HANG && process.env.FAKE_HANG === m.method) return;
  if (!m.method) { const w = waiting.get(m.id); waiting.delete(m.id); return w(m.result); }
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result });
  if (m.method === 'initialize') return ok({ protocolVersion: 1, agentInfo: { name: 'fake', title: '假的', version: '1.0' }, authMethods: [{ id: 'b', name: '浏览器登录' }],
    agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { delete: {} } } });
  if (m.method === 'session/delete') return ok({});
  const sess = { modes: { currentModeId: mode, availableModes: MODES.map((id) => ({ id })) },
    configOptions: [{ id: 'model', category: 'model', currentValue: model, options: [{ group: 'g1', name: '组一', options: [{ value: 'm-default', name: '默认的' }, { value: 'm2', name: 'm2' }] }] },
      { id: 'reasoning', category: 'thought_level', currentValue: effort, options: [{ value: 'low', name: 'Low' }, { value: 'mid', name: 'mid' }] }] };
  if (process.env.FAKE_GROUPED) {
    delete sess.modes;
    sess.configOptions.push({ id: 'policy', category: 'mode', currentValue: mode, options: [{ name: '模式', options: MODES.map(value => ({ value })) }] });
  }
  if (m.method === 'session/new') return process.env.FAKE_NOLOGIN ? out({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } }) : ok({ sessionId: 's1', ...sess });
  if (m.method === 'session/load') {
    if (m.params.sessionId !== 's1') return out({ jsonrpc: '2.0', id: m.id, error: { code: -32002, message: 'no such session' } });
    upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '历史回放' } });
    return ok(sess);
  }
  if (m.method === 'session/set_mode') { mode = m.params.modeId; return ok({}); }
  if (m.method === 'session/set_config_option') { if (m.params.configId === 'reasoning') effort = m.params.value; else if (m.params.configId === 'policy') mode = m.params.value; else model = m.params.value; return ok({}); }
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
      const answer = JSON.stringify({ perm, mode, model, effort, sys: text.startsWith('系统'), images: m.params.prompt.length - 1 });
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

test('ACP：新会话带系统提示词、拒掉它来问的执行命令、事件对上卡片', { timeout: 10_000 }, async () => {
  const { dir, run, calls } = setup();
  const r = await run('问题', { images: [join(dir, 'pic.png')] });
  assert.equal(r.ok, true);
  assert.equal(r.sessionId, 'acp:s1');
  assert.deepEqual(JSON.parse(r.text), { perm: 'no', mode: 'default', model: 'm-default', effort: 'mid', sys: true, images: 1 });
  const kinds = r.events.map((e) => e.kind);
  assert.equal(kinds[0], 'init');
  assert.equal(r.events.find((e) => e.kind === 'init')?.permission, 'default');
  assert.deepEqual(r.events.find((e) => e.kind === 'thinking'), { kind: 'thinking', text: '想一想' }, '思考攒成一段再发');
  assert.deepEqual(r.events.find((e) => e.kind === 'text' && !e.partial), { kind: 'text', text: '我先看看。', itemId: 'm0' }, '工具前那段单独收尾');
  assert.deepEqual(r.events.find((e) => e.kind === 'tool'), { kind: 'tool', id: 't1', name: 'find .', input: { command: 'find .' } });
  assert.deepEqual(r.events.find((e) => e.kind === 'result'), { kind: 'result', id: 't1', text: 'a.txt', isError: true });
  assert.ok(r.events.some((e) => e.kind === 'usage' && e.ctx === 1234), '上下文用量');
  assert.ok(r.events.some((e) => e.kind === 'usage' && e.total && e.out === 42), '输出 token');
  assert.equal(kinds.at(-1), 'done');
  assert.ok(calls().includes('reply'), '它调我们没提供的 fs 方法，回了「不支持」，没卡住');
});

test('ACP：模型、推理强度走配置项；它来问的只批读文件 / 搜索 / 查网页', { timeout: 10_000 }, async () => {
  const { run } = setup();
  const set = JSON.parse((await run('问题', { model: 'm2', effort: 'low' })).text);
  assert.deepEqual([set.model, set.effort], ['m2', 'low'], '模型和推理强度都走配置项');
  assert.equal(allow('read'), true);
  assert.equal(allow('search'), true);
  assert.equal(allow('edit'), false);
  assert.equal(allow('execute'), false);
  assert.equal(allow(undefined), false);
});

test('ACP：权限 = 它的会话模式，模板选哪个切哪个；没选用认得的安全模式，不跟它的默认；没有了就报错', { timeout: 10_000 }, async (t) => {
  const { run } = setup();
  t.after(() => { delete process.env.FAKE_MODES; });
  process.env.FAKE_MODES = 'smart_approval,approval,plan,full_access'; // cxb：默认 smart_approval 自己放行改文件
  const mode = async (acp: Record<string, unknown>) => JSON.parse((await run('问题', acp)).text).mode;
  assert.equal(await mode({}), 'plan', '没选不能停在 smart_approval');
  assert.equal(await mode({ mode: 'smart_approval' }), 'smart_approval');
  assert.equal(await mode({ mode: 'full_access' }), 'full_access');
  const gone = await run('问题', { mode: 'yolo' });
  assert.equal(gone.ok, false);
  assert.match(gone.error!, /它没有「yolo」这个模式了（现在有：smart_approval、approval、plan、full_access）/);
  process.env.FAKE_MODES = 'weird';
  const r = await run('问题');
  assert.equal(JSON.parse(r.text).mode, 'weird');
  assert.ok(r.events.some((e) => e.kind === 'thinking' && /没有认得的安全模式，用的是它自己的默认（weird）/.test(e.text)));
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

test('ACP 分组模式：检测、未指定与显式指定都选 plan，状态随实际运行更新', async (t) => {
  const { dir, run } = setup();
  process.env.FAKE_GROUPED = '1';
  process.env.FAKE_MODES = 'smart_approval,plan';
  t.after(() => { delete process.env.FAKE_GROUPED; delete process.env.FAKE_MODES; });
  const command = `${process.execPath} ${join(dir, 'fake.cjs')}`;
  const status = () => acpStatus().find(s => s.command === command);
  assert.equal(status(), undefined);
  assert.equal((await probeAcp(command)).safe, 'plan');
  const result = run('新问');
  assert.equal(status()?.state, 'running');
  assert.equal(JSON.parse((await result).text).mode, 'plan');
  assert.equal(JSON.parse((await run('追问', { mode: 'plan', resume: 's1' })).text).mode, 'plan');
  assert.equal(status()?.state, 'ok');
  assert.equal(status()?.mode, 'plan');
});

test('ACP 卡在初始化或不响应取消，超时释放；正常回答不限时', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => { delete process.env.FAKE_HANG; });
  const { run, calls } = setup();
  process.env.FAKE_HANG = 'initialize';
  const init = run('启动');
  t.mock.timers.tick(30_000);
  assert.match((await init).error!, /初始化超时/);
  process.env.FAKE_HANG = 'session/cancel';
  const ac = new AbortController();
  const job = run('slow', {}, ac.signal);
  for (let i = 0; i < 150; i++) {
    await delay(10);
    try { if (calls().includes('session/prompt')) break; } catch {}
  }
  assert.ok(calls().includes('session/prompt'));
  t.mock.timers.tick(60_000);
  assert.equal(acpStatus().at(-1)?.state, 'running');
  ac.abort();
  t.mock.timers.tick(5000);
  assert.equal((await job).ok, false);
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

test('ACP 检测：报版本、模型（分组摊平）、模式、能不能接回；检测用的空会话删掉；没登录说登录方式', { timeout: 10_000 }, async (t) => {
  const { dir, calls } = setup();
  const cmd = `${process.execPath} ${join(dir, 'fake.cjs')}`;
  const p = await probeAcp(cmd);
  assert.deepEqual(p, { loadSession: true, image: true, agent: '假的', version: '1.0',
    models: [{ value: 'm-default', name: '默认的', group: '组一' }, { value: 'm2', name: 'm2', group: '组一' }], model: 'm-default',
    modes: [{ id: 'default', name: undefined, description: undefined }, { id: 'auto', name: undefined, description: undefined }], mode: 'default',
    safe: 'default', efforts: [{ value: 'low', name: 'Low' }, { value: 'mid', name: 'mid' }], effort: 'mid' });
  assert.ok(calls().includes('session/delete'));
  process.env.FAKE_NOLOGIN = '1';
  t.after(() => { delete process.env.FAKE_NOLOGIN; });
  const no = await probeAcp(cmd);
  assert.match(no.error!, /Authentication required/);
  assert.equal(acpStatus().find(s => s.command === cmd)?.state, 'error');
  assert.deepEqual(no.login, ['浏览器登录']);
  assert.match((await probeAcp('')).error!, /没填启动命令/);
});
