import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgent, readTranscript, CONTINUE, Usage, type AgentEvent } from './agent.ts';
import { codexConnection, codexSettings, codexStatus, disconnectCodex, readCodexTranscript, updateCodexSettings, type Steer } from './codex.ts';

test('复用已有 Codex App Server，断线后重新连接', { timeout: 10_000 }, async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lcr-codex-')));
  const service = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(service, 'listening');
  const endpoint = 'ws://127.0.0.1:' + service.address().port;
  const previous = process.env.LCR_CODEX_ENDPOINT;
  process.env.LCR_CODEX_ENDPOINT = endpoint;
  t.after(() => {
    disconnectCodex();
    service.close();
    if (previous === undefined) delete process.env.LCR_CODEX_ENDPOINT; else process.env.LCR_CODEX_ENDPOINT = previous;
  });
  const messages: { id?: number; method: string; params: any }[] = [];
  let configEffort: string | undefined;
  let n = 0;
  service.on('connection', socket => socket.on('message', raw => {
    const m = JSON.parse(raw.toString());
    messages.push(m);
    const { id, method, params: p = {} } = m;
    const threadId = p.threadId || ('s' + ++n), turnId = 'turn-' + threadId;
    const reply = (result: unknown) => socket.send(JSON.stringify({ id, result }));
    const notify = (method: string, data: object) => socket.send(JSON.stringify({ method, params: { threadId, turnId, ...data } }));
    switch (method) {
      case 'initialized': return;
      case 'config/read': return reply({ config: { model: 'm', model_reasoning_effort: configEffort, mcp_servers: { local: { env: { TOKEN: 'private' } } },
        plugins: { 'review@team.local': { enabled: false } } }, layers: [{ name: { type: 'user', file: '/config.toml' }, version: 'v1' }] });
      case 'model/list':
        return reply({ data: [{ model: p.cursor ? 'second' : 'm', displayName: '模型', isDefault: !p.cursor, defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }] }], nextCursor: p.cursor ? null : 'page2' });
      case 'config/batchWrite': case 'config/value/write': return reply({ status: 'ok' });
      case 'thread/turns/list':
        assert.deepEqual([threadId, p.sortDirection, p.itemsView], ['paged', 'asc', 'full']);
        return reply({ data: [{ items: [{ type: 'userMessage', content: [{ type: 'text', text: p.cursor || '第一问' }] }] }], nextCursor: p.cursor ? null : '第二问' });
      case 'thread/read':
        if (threadId === 'paged') return reply({ thread: { id: threadId, cwd: dir, turns: [], historyMode: 'paginated' } });
        return reply({ thread: { id: threadId === 'other' ? 'wrong' : threadId, cwd: dir, turns: [
          { startedAt: 100, items: [
            { type: 'userMessage', content: [{ type: 'text', text: '查一下' }, { type: 'image', url: '不传给页面' }] },
            { type: 'reasoning', summary: ['先查'], content: ['不传给页面'] },
            { type: 'commandExecution', id: 'c', command: 'pwd', aggregatedOutput: 'x'.repeat(30_000), exitCode: 1, startedAtMs: 100010, completedAtMs: 100050 },
            { type: 'agentMessage', id: 'a', text: '结论' },
          ] },
          { startedAt: 110, items: [{ type: 'userMessage', content: [{ type: 'text', text: '再问' }] }] },
        ] } });
      case 'thread/start': case 'thread/resume': return reply({ thread: { id: threadId }, model: 'router-model' });
      case 'turn/start':
        if (p.input[0].text === 'crash') return socket.terminate();
        reply({ turn: { id: turnId } });
        return notify('item/agentMessage/delta', { itemId: 'a', delta: '先查' });
      case 'turn/steer': {
        assert.equal(p.expectedTurnId, turnId);
        reply({ turnId });
        const item = { id: 'cmd', type: 'commandExecution', command: 'cat src/A.java', commandActions: [{ type: 'read', path: 'src/A.java' }] };
        notify('item/started', { item });
        notify('item/completed', { item: { ...item, exitCode: 0, aggregatedOutput: '/project' } });
        notify('item/completed', { item: { type: 'agentMessage', id: 'a', text: '结论' } });
        // total 是整个线程累计的（之前几轮输出过 900）：这一轮只算 1000 - 900 + 后面那次的 50
        notify('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 5000, outputTokens: 100 }, total: { outputTokens: 1000 } } });
        notify('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 6000, outputTokens: 50 }, total: { outputTokens: 1050 } } });
        return notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
      }
      case 'turn/interrupt':
        assert.equal(p.turnId, turnId);
        reply({});
        return notify('turn/completed', { turn: { id: turnId, status: 'interrupted' } });
      default: return reply({});
    }
  }));
  const codex = { sandbox: 'read-only' as const, approval: 'never' as const, model: 'router-model', effort: 'high', tier: 'priority', images: ['/a b.png'] };
  const o = { project: dir, systemPrompt: '模板要求\n"引用"', prompt: '查一下', claudeArgs: [], codex };
  const events: AgentEvent[] = [];
  assert.equal(codexStatus().state, 'idle');
  assert.equal(await readCodexTranscript('codex:../nope'), undefined);
  assert.equal(messages.length, 0, '查状态和无效会话不连代理');
  const partial = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<Steer>();
  const otherReady = Promise.withResolvers<Steer>();
  const ac = new AbortController();
  const a = runAgent({ ...o, onSteerReady: ready.resolve, onEvent(e) {
    events.push(e);
    if (e.kind === 'text' && e.partial) partial.resolve();
  } });
  const b = runAgent({ ...o, codex: { ...codex, sandbox: 'danger-full-access' }, signal: ac.signal, onSteerReady: otherReady.resolve });
  await Promise.all([partial.promise, otherReady.promise]);
  assert.equal(codexStatus().state, 'connected');
  assert.equal(await readCodexTranscript(events.find(e => e.kind === 'init')!.sessionId), undefined, '运行中只看实时事件');
  assert.ok(!messages.some(m => m.method === 'thread/read'));
  ac.abort();
  assert.equal((await b).ok, false);
  const steer = await ready.promise;
  assert.equal(await steer('再看一下', ['/b.png']), true);
  const result = await a;
  assert.ok(result.ok && result.sessionId?.startsWith('codex:'));
  assert.equal(result.text, '结论');
  assert.deepEqual(events.map(e => e.kind), ['init', 'text', 'tool', 'result', 'text', 'usage', 'usage', 'done']);
  const usage = new Usage();
  events.forEach(e => usage.add(e));
  assert.deepEqual([usage.ctx, usage.out], [6000, 150], '上下文取最后一次调模型的，输出只算这一轮');
  assert.deepEqual(events[2], { kind: 'tool', name: 'Shell', id: 'cmd', input: 'cat src/A.java', action: { type: 'read', path: 'src/A.java' } });
  assert.deepEqual(events[3], { kind: 'result', id: 'cmd', text: '/project', isError: false });
  const before = messages.length;
  const tx = await readCodexTranscript(result.sessionId!, dir);
  assert.deepEqual(messages.slice(before).map(({ method, params }) => ({ method, params })), [
    { method: 'thread/read', params: { threadId: result.sessionId.slice(6), includeTurns: true } },
  ], '取历史不调用 resume/start/subscribe');
  assert.deepEqual(tx?.turns.map(({ prompt, t }) => [prompt, t]), [['查一下', 100000], ['再问', 110000]]);
  assert.deepEqual(tx?.turns[0].events, [
    { kind: 'thinking', text: '先查', t: 100000 },
    { kind: 'tool', name: 'Shell', id: 'c', input: 'pwd', t: 100010 },
    { kind: 'result', id: 'c', text: 'x'.repeat(20000), isError: true, t: 100050 },
    { kind: 'text', itemId: 'a', text: '结论', t: 100000 },
  ]);
  assert.equal(await readCodexTranscript('codex:s1', '/different-project'), undefined);
  assert.equal(await readCodexTranscript('codex:other', dir), undefined);
  assert.deepEqual((await readCodexTranscript('codex:paged', dir))?.turns.map(x => x.prompt), ['第一问', '第二问']);
  assert.equal(await steer('太迟了', []), false);
  const resume = { ...codex, sandbox: 'workspace-write' as const, approval: 'on-request' as const, resume: result.sessionId.slice(6) };
  assert.equal((await runAgent({ ...o, prompt: 'crash', codex: resume })).ok, false);
  const next = Promise.withResolvers<Steer>();
  const resumed = runAgent({ ...o, codex: resume, onSteerReady: next.resolve });
  await (await next.promise)('继续', []);
  assert.equal((await resumed).sessionId, result.sessionId);
  await t.test('设置页只公开名称和开关，并按打开页面时的版本修改已知配置项', async () => {
    const s = await codexSettings();
    assert.deepEqual(s, { file: '/config.toml', version: 'v1', connection: endpoint, model: 'm', effort: '', tier: '',
      models: ['m','second'].map((model, i) => ({ model, label: '模型', isDefault: !i, defaultEffort: 'medium', efforts: ['medium','high'], tiers: [] })),
      mcp: [{ name: 'local', enabled: true }], plugins: [{ name: 'review@team.local', enabled: false }] });
    await assert.rejects(updateCodexSettings({ version: 'old', kind: 'plugins', name: 'review@team.local', value: true }), /已变化/);
    await assert.rejects(updateCodexSettings({ version: s.version, kind: 'plugins', name: 'unknown', value: true }), /无效/);
    await assert.rejects(updateCodexSettings({ version: s.version, kind: 'model', value: 'second' }), /无效/, '全局模型不归这里改：那是用户自己的 Codex 配置');
    await updateCodexSettings({ version: s.version, kind: 'plugins', name: 'review@team.local', value: true });
    assert.equal(messages.some(m => m.method === 'config/batchWrite'), false);
    const writes = messages.filter(m => m.method === 'config/value/write');
    assert.deepEqual(writes.map(m => m.params), [{ keyPath: 'plugins."review@team.local".enabled', value: true, mergeStrategy: 'replace', expectedVersion: 'v1' }]);
  });
  const params = (method: string) => messages.filter(m => m.method === method).map(m => m.params);
  assert.equal(params('initialize').length, 2, '两个并发作业共享连接，断线后才重新握手');
  assert.equal(params('initialized').length, 2);
  const options = { cwd: dir, approvalPolicy: 'never', sandbox: 'read-only', model: codex.model, developerInstructions: o.systemPrompt };
  assert.deepEqual(params('thread/start')[0], options);
  const autoReview = { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' };
  assert.deepEqual(params('thread/start')[1], { ...options, sandbox: 'danger-full-access' });
  assert.deepEqual(params('thread/resume')[0], { ...options, ...autoReview, threadId: resume.resume, sandbox: 'workspace-write', excludeTurns: true });
  assert.deepEqual(params('turn/start')[0].input, [{ type: 'text', text: o.prompt }, { type: 'localImage', path: '/a b.png' }]);
  assert.deepEqual(params('turn/steer')[0].input, [{ type: 'text', text: '再看一下' }, { type: 'localImage', path: '/b.png' }]);
  assert.ok(params('turn/start').every(p => p.effort === 'high' && p.serviceTier === 'priority'));
  assert.deepEqual(params('turn/start').map(p => [p.sandboxPolicy.type, p.approvalPolicy, p.approvalsReviewer]), [
    ['readOnly', 'never', undefined], ['dangerFullAccess', 'never', undefined],
    ['workspaceWrite', 'on-request', 'auto_review'], ['workspaceWrite', 'on-request', 'auto_review'],
  ]);
  const inherited = Promise.withResolvers<Steer>();
  const follow = runAgent({ ...o, codex: { ...resume, model: '', effort: undefined, tier: undefined }, onSteerReady: inherited.resolve });
  await (await inherited.promise)('跟随默认值', []);
  assert.ok((await follow).ok);
  const last = params('turn/start').at(-1);
  assert.deepEqual([last.model, last.effort, last.serviceTier], ['m', 'medium', 'default'], '恢复线程时速度档也重新跟随配置，不沿用上次的');
  configEffort = 'ultra';
  const changed = Promise.withResolvers<Steer>();
  const overridden = runAgent({ ...o, codex: { ...codex, sandbox: 'workspace-write', approval: 'on-request', model: 'second', effort: undefined }, onSteerReady: changed.resolve });
  await (await changed.promise)('另选模型', []);
  assert.ok((await overridden).ok);
  assert.deepEqual(params('thread/start').at(-1), { ...options, ...autoReview, sandbox: 'workspace-write', model: 'second' });
  assert.equal(params('turn/start').at(-1).effort, 'medium', '全局强度超出模板模型的档位时采用模型默认值');
});

test('Codex 代理断线：提交前可重连，提交后只认原轮次', { timeout: 10_000 }, async t => {
  const service = new WebSocketServer({ host: '127.0.0.1', port: 0, autoPong: false });
  await once(service, 'listening');
  const previous = process.env.LCR_CODEX_ENDPOINT;
  process.env.LCR_CODEX_ENDPOINT = 'ws://127.0.0.1:' + service.address().port;
  t.after(() => {
    disconnectCodex();
    service.close();
    if (previous === undefined) delete process.env.LCR_CODEX_ENDPOINT; else process.env.LCR_CODEX_ENDPOINT = previous;
  });
  const o = { project: process.cwd(), prompt: '执行一次', systemPrompt: '', claudeArgs: [],
    codex: { sandbox: 'read-only' as const, model: '', images: [] } };
  let mode = '', connections = 0, starts = 0, resumes = 0;
  const ping = Promise.withResolvers<void>();
  const rejoined = Promise.withResolvers<void>();
  service.on('connection', socket => {
    connections++;
    socket.on('ping', () => {
      if (mode === 'stale') return socket.terminate();
      if (mode === 'silent') return ping.resolve();
      socket.pong();
    });
    socket.on('message', raw => {
      const { id, method, params } = JSON.parse(raw.toString());
      const reply = (result: unknown) => socket.send(JSON.stringify({ id, result }));
      const turn = { id: 'original', status: 'completed', items: [{ type: 'agentMessage', id: 'a', text: '已执行' }] };
      switch (method) {
        case 'initialized': return;
        case 'thread/start':
          if (mode === 'before') { mode = ''; return socket.terminate(); }
          return reply({ thread: { id: 'thread' } });
        case 'turn/start':
          starts++;
          if (mode === 'unknown') return socket.terminate();
          reply({ turn: { id: turn.id } });
          if (mode === 'answered') socket.send(JSON.stringify({ method: 'item/completed',
            params: { threadId: 'thread', turnId: turn.id, item: turn.items[0] } }));
          if (mode !== 'silent') socket.close();
          return;
        case 'thread/resume':
          resumes++;
          assert.equal(params.threadId, 'thread');
          if (mode === 'active') {
            reply({ thread: { id: 'thread', status: { type: 'active' }, turns: [{ ...turn, status: 'inProgress', items: [] }] } });
            socket.send(JSON.stringify({ method: 'item/completed', params: { threadId: 'thread', turnId: turn.id, item: turn.items[0] } }));
            return;
          }
          if (mode === 'missing') turn.id = 'other';
          if (mode === 'interrupted') turn.status = 'interrupted';
          return reply({ thread: { id: 'thread', status: { type: 'idle' }, turns: [turn] } });
        case 'turn/steer':
          assert.equal(params.expectedTurnId, turn.id);
          reply({ turnId: turn.id });
          return socket.send(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thread', turn } }));
        default: reply({});
      }
    });
  });
  await codexConnection();
  mode = 'stale';
  await codexConnection();
  assert.equal(connections, 2, '空闲期间代理失效，复用前发现并更换');
  mode = 'before';
  assert.equal((await runAgent(o)).text, '已执行');
  mode = 'active';
  const original = Promise.withResolvers<Steer>();
  const active = runAgent({ ...o, onSteerReady: original.resolve, onEvent(e) {
    if (e.kind === 'text') rejoined.resolve();
  } });
  await rejoined.promise;
  assert.ok(await (await original.promise)('追问', []), '重连后沿用原追问入口');
  assert.ok((await active).ok);
  mode = 'answered';
  const events: AgentEvent[] = [];
  assert.ok((await runAgent({ ...o, onEvent: e => events.push(e) })).ok);
  assert.equal(events.filter(e => e.kind === 'text').length, 1, '已发出的答案不重复上卡');
  for (mode of ['missing', 'interrupted', 'unknown']) {
    const result = await runAgent(o);
    assert.equal(result.ok, false);
    assert.match(result.error!, /未重复执行/);
  }
  assert.deepEqual([starts, resumes], [6, 5], '不重发 turn/start，没拿到轮次 ID 不猜测');

  mode = 'abort';
  const ac = new AbortController();
  const cancelled = await runAgent({ ...o, signal: ac.signal, onEvent(e) {
    if (e.kind === 'thinking') ac.abort();
  } });
  assert.equal(cancelled.ok, false);
  assert.equal(resumes, 5, '用户取消后不再恢复');

  disconnectCodex();
  mode = 'silent';
  // 等 ws 用真实时钟清掉关闭握手的定时器，再切换到模拟时钟。
  await Promise.all([...service.clients].map(socket => once(socket, 'close')));
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const ready = Promise.withResolvers<Steer>();
  const job = runAgent({ ...o, onSteerReady: ready.resolve });
  await ready.promise;
  t.mock.timers.tick(15_000);
  await ping.promise;
  t.mock.timers.tick(5_000);
  t.mock.timers.reset();
  assert.ok((await job).ok, '没有新请求也能发现假活并找回结果');
  assert.equal(starts, 8);
});

test('套接字不可用时只运行连接代理，不拉起服务', { skip: process.platform === 'win32' }, async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lcr-no-server-')));
  const cli = join(dir, 'codex');
  const log = join(dir, 'argv');
  const prev = { LCR_CODEX: process.env.LCR_CODEX, LCR_CODEX_ENDPOINT: process.env.LCR_CODEX_ENDPOINT };
  process.env.LCR_CODEX = cli;
  process.env.LCR_CODEX_ENDPOINT = 'unix://' + join(dir, 'absent.sock');
  t.after(() => { disconnectCodex(); for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  writeFileSync(cli, `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))+'\\n');process.exit(1);\n`, { mode: 0o755 });
  await assert.rejects(codexSettings(), /无法连接已有 Codex App Server/);
  assert.equal(codexStatus().state, 'error');
  disconnectCodex();
  assert.equal(codexStatus().state, 'idle');
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), ['app-server', 'proxy', '--sock', join(dir, 'absent.sock')]);
});

test('项目写成 ~/ 开头：cwd 要展开再交给 spawn —— spawn 不认 ~，目录不存在报的是「spawn claude ENOENT」', { skip: process.platform === 'win32' }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'lcr-agent-')));
  mkdirSync(join(home, 'proj'));
  // 假 claude：吃掉 prompt，把自己的工作目录当成回答吐出来
  const fake = join(home, 'claude');
  writeFileSync(fake, `#!/bin/sh\ncat >/dev/null\nprintf '{"type":"result","is_error":false,"result":"%s"}\\n' "$(pwd -P)"\n`, { mode: 0o755 });
  const env = { HOME: process.env.HOME, LCR_CLAUDE: process.env.LCR_CLAUDE };
  process.env.HOME = home;
  process.env.LCR_CLAUDE = fake;
  try {
    const r = await runAgent({ project: '~/proj', prompt: 'hi', claudeArgs: [], systemPrompt: '' });
    assert.deepEqual({ ok: r.ok, text: r.text }, { ok: true, text: join(home, 'proj') });
    // 真起不来的时候，报错要带回去给作业详情，不能只剩「中断」
    const bad = await runAgent({ project: '~/nope', prompt: 'hi', claudeArgs: [], systemPrompt: '' });
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? '', /ENOENT/);
  } finally {
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test('服务退出（哪怕是连按两下 Ctrl+C 的硬退出）：claude 和它起的命令都不能留着接着跑', { skip: process.platform === 'win32' }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lcr-orphan-')));
  // 假 claude，照真的来：Bash 命令起在**自己的进程组**里（杀 claude 那一组够不着它），而且这会儿卡住、不理 SIGTERM
  writeFileSync(join(dir, 'claude'), `#!/bin/sh
cat >/dev/null
trap '' TERM INT
set -m
sleep 300 &
echo $! > "${dir}/tool.pid"
echo $$ > "${dir}/claude.pid"
while :; do sleep 1; done
`, { mode: 0o755 });
  // 服务：起一个 claude，等它把命令跑起来，然后直接 process.exit —— 不等 drain
  writeFileSync(join(dir, 'svc.mjs'), `
import { existsSync } from 'node:fs';
import { runAgent } from ${JSON.stringify(join(import.meta.dirname, 'agent.ts'))};
runAgent({ project: ${JSON.stringify(dir)}, prompt: 'hi', claudeArgs: [], systemPrompt: '' });
while (!existsSync(${JSON.stringify(join(dir, 'claude.pid'))})) await new Promise((r) => setTimeout(r, 20));
process.exit(1);
`);
  const svc = spawn(process.execPath, [join(dir, 'svc.mjs')], { env: { ...process.env, LCR_CLAUDE: join(dir, 'claude') }, stdio: 'inherit' });
  await once(svc, 'exit');
  const alive = (f: string) => { try { process.kill(+readFileSync(join(dir, f), 'utf8'), 0); return true; } catch { return false; } };
  // 被杀的进程要等 launchd / init 收尸，给一点时间
  for (let i = 0; i < 50 && (alive('claude.pid') || alive('tool.pid')); i++) await new Promise((r) => setTimeout(r, 20));
  const left = { claude: alive('claude.pid'), tool: alive('tool.pid') };
  for (const f of ['claude.pid', 'tool.pid']) try { process.kill(+readFileSync(join(dir, f), 'utf8'), 'SIGKILL'); } catch {}
  assert.deepEqual(left, { claude: false, tool: false });
});

test('session 记录按「一问」切开：子任务回报、换来源续跑、子代理都不算新的一问', () => {
  const root = mkdtempSync(join(tmpdir(), 'lcr-tx-'));
  mkdirSync(join(root, '-proj'));
  const id = '11111111-2222-3333-4444-555555555555';
  const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
  const rows = [
    { type: 'queue-operation', content: 'x' },
    { type: 'user', cwd: '/proj', timestamp: at(0), message: { content: '第一问' } },
    { type: 'assistant', timestamp: at(1), message: { content: [{ type: 'thinking', thinking: '想想' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', timestamp: at(2), message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt' }] } },
    { type: 'user', timestamp: at(3), promptSource: 'system', message: { content: '<task-notification>…' } },
    { type: 'user', timestamp: at(3), message: { content: CONTINUE } },
    { type: 'assistant', timestamp: at(4), isSidechain: true, message: { content: [{ type: 'text', text: '子代理的话' }] } },
    { type: 'assistant', timestamp: at(5), message: { id: 'm1', model: 'opus', usage: { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 7 }, content: [{ type: 'thinking', thinking: '再想想' }] } },
    { type: 'assistant', timestamp: at(5), message: { id: 'm1', model: 'opus', usage: { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 7 }, content: [{ type: 'text', text: '结论一' }] } },
    { type: 'assistant', timestamp: at(5), message: { id: 'x', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 }, content: [] } },
    { type: 'user', timestamp: at(6), isMeta: true, message: { content: '元信息' } },
    { type: 'user', timestamp: at(7), message: { content: [{ type: 'text', text: '第二问' }, { type: 'image' }] } },
    { type: 'assistant', timestamp: at(8), message: { content: [{ type: 'text', text: '结论二' }] } },
  ];
  writeFileSync(join(root, '-proj', id + '.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n{坏行');
  const r = readTranscript(id, root)!;
  assert.equal(r.cwd, '/proj');
  assert.deepEqual(r.turns.map((t) => t.prompt), ['第一问', '第二问']);
  // 同一条回复拆成两行，用量只发一次；API 报错补的那条假消息不算
  assert.deepEqual(r.turns[0].events.map((e) => e.kind), ['thinking', 'tool', 'result', 'thinking', 'usage', 'text']);
  assert.equal(r.turns[0].events[5].t, Date.parse(at(5)));
  assert.deepEqual(r.turns[0].events[4], { kind: 'usage', msgId: 'm1', model: 'opus', ctx: 110, out: 7, t: Date.parse(at(5)) });
  assert.ok(!r.turns[1].events.some((e) => e.kind === 'usage'));
  assert.equal(readTranscript('../etc', root), undefined);
  assert.equal(readTranscript('codex:abc', root), undefined);
  assert.equal(readTranscript('nope', root), undefined);
});

test('用量：上下文取最后一次，输出按回复去重求和；流里的半截数被 result 的总数盖过', () => {
  const u = new Usage();
  for (const e of [
    { kind: 'usage', msgId: 'a', ctx: 100, out: 6 }, { kind: 'usage', msgId: 'a', ctx: 100, out: 98 },
    { kind: 'text', text: 'x' }, { kind: 'usage', msgId: 'b', ctx: 300, out: 3 },
  ] as AgentEvent[]) u.add(e);
  assert.deepEqual([u.ctx, u.out], [300, 101]);
  u.add({ kind: 'usage', out: 150, total: true });
  assert.deepEqual([u.ctx, u.out], [300, 150]);
});
