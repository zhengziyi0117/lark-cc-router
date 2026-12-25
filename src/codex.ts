import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { bin } from './bins.ts';
import { expandProject, type Agent, type CodexApproval, type CodexSandbox } from './config.ts';
import type { AgentEvent, RunOptions, RunResult, Turn } from './agent.ts';

export interface CodexOptions {
  model: string;
  effort?: string;
  /** service tier：priority = Fast，default = 标准；不填跟随 Codex 配置 */
  tier?: string;
  sandbox: CodexSandbox;
  /** 审批策略；要审批的交给 Codex 自动审核（飞书里没人点）。不填：workspace-write 用 on-request，别的 never */
  approval?: CodexApproval;
  resume?: string;
  images: string[];
}
export type Steer = (prompt: string, images: string[]) => Promise<boolean>;

const SANDBOX_POLICY: Record<CodexSandbox, string> = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
export const sessionAgent = (session: string): Agent => session.startsWith('codex:') ? 'codex' : session.startsWith('acp:') ? 'acp' : 'claude';
const input = (prompt: string, images: string[]) => [
  { type: 'text', text: prompt }, ...images.map((path) => ({ type: 'localImage', path })),
];

let server: AppServer | undefined;
let generation = 0;
const busy = new Set<string>(); // 重连期间仍由原作业持有线程
interface Status { state: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error'; since: number; error?: string }
let status: Status = { state: 'idle', since: Date.now() };
/** 只返回最近一次实际连接状态，打开统计页不启动代理。 */
export const codexStatus = (): Status => ({ ...status });
class ConnectionLost extends Error {}
export function disconnectCodex(): void {
  generation++;
  server?.close(new Error('已断开 Codex App Server 连接'));
  status = { state: 'idle', since: Date.now() };
}
process.on('exit', disconnectCodex);

/** 同一条 WebSocket 上按请求 ID、线程和轮次分发。proxy 只转发字节，服务由 Codex 管理。 */
class AppServer {
  readonly connection: string;
  private proxy?: ChildProcessWithoutNullStreams;
  private socket: WebSocket;
  private opened = Promise.withResolvers<void>();
  events = new EventEmitter().setMaxListeners(0);
  pending = new Map<number, ReturnType<typeof Promise.withResolvers<any>>>();
  ready: Promise<void>;
  private heartbeat: ReturnType<typeof setInterval>;
  private pong?: ReturnType<typeof Promise.withResolvers<void>>;
  private id = 0;
  private failure?: Error;

  constructor() {
    const endpoint = process.env.LCR_CODEX_ENDPOINT || 'unix://';
    let stderr = '';
    if (endpoint.startsWith('unix://')) {
      const path = endpoint.slice('unix://'.length);
      this.connection = path || '本机 Codex 控制套接字';
      const proxy = this.proxy = spawn(bin('codex'), ['app-server', 'proxy', ...(path ? ['--sock', path] : [])],
        { cwd: homedir(), stdio: 'pipe', windowsHide: true });
      proxy.stderr.setEncoding('utf8').on('data', (s) => { stderr = (stderr + s).slice(-1000); });
      proxy.on('error', e => this.close(new ConnectionLost(e.message)));
      proxy.on('close', () => this.close(new ConnectionLost(stderr.trim() || 'Codex 连接代理已退出')));
      const stream = Duplex.from({ readable: proxy.stdout, writable: proxy.stdin });
      stream.on('error', e => this.close(new ConnectionLost(e.message)));
      this.socket = new WebSocket('ws://localhost/', { createConnection: () => stream, handshakeTimeout: 5000 });
    } else {
      if (!/^wss?:\/\//.test(endpoint)) throw new Error('LCR_CODEX_ENDPOINT 需要 unix://、ws:// 或 wss:// 地址');
      this.connection = new URL(endpoint).origin;
      this.socket = new WebSocket(endpoint, { handshakeTimeout: 5000 });
    }
    this.socket.once('open', () => this.opened.resolve());
    this.socket.on('error', e => this.close(new ConnectionLost(e.message)));
    this.socket.on('close', () => this.close(new ConnectionLost('Codex App Server 连接已关闭')));
    this.socket.on('pong', () => this.pong?.resolve());
    this.heartbeat = setInterval(() => {
      if (busy.size || this.pending.size) void this.probe().catch(() => {}); // 超时由 close 通知所有作业
    }, 15_000);
    this.socket.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m?.method && m.id != null) {
        if (m.params?.threadId && !busy.has(m.params.threadId)) return;
        // 自动审核由 App Server 处理。飞书后台无人审批，仍发给客户端的请求不能代批。
        const approval = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(m.method);
        this.send(approval ? { id: m.id, result: { decision: 'decline' } }
          : { id: m.id, error: { code: -32601, message: 'Unsupported client request: ' + m.method } });
      } else if (m?.method && m.params?.threadId) {
        this.events.emit('thread:' + m.params.threadId, m.method, m.params);
      } else if (m?.id != null) {
        const wait = this.pending.get(m.id);
        if (m.error) wait?.reject(new Error(m.error.message));
        else wait?.resolve(m.result);
      }
    });
    this.ready = this.opened.promise.catch(e => { throw new ConnectionLost('无法连接已有 Codex App Server：' + (stderr.trim() || e.message)); })
      .then(() => this.call('initialize', { clientInfo: { name: 'lark_cc_router', title: 'lark-cc-router', version: '1' } }))
      .then(() => {
        this.send({ method: 'initialized' });
        if (server === this) status = { state: 'connected', since: Date.now() };
      }).catch((e) => { this.close(e); throw e; });
  }

  // daemon 重启后 proxy 可能一直等 stdin，直到写入才报断线。并发作业共享一次探活。
  async probe(): Promise<void> {
    if (this.failure) throw this.failure;
    if (this.pong) return this.pong.promise;
    this.pong = Promise.withResolvers<void>();
    const timer = setTimeout(() => this.close(new ConnectionLost('Codex App Server 心跳超时')), 5_000);
    try {
      this.socket.ping();
      await this.pong.promise;
    } finally {
      clearTimeout(timer);
      this.pong = undefined;
    }
  }

  private send(message: unknown): void {
    if (!this.failure) this.socket.send(JSON.stringify(message));
  }

  async call(method: string, params: unknown): Promise<any> {
    if (this.failure) throw this.failure;
    const id = ++this.id;
    const wait = Promise.withResolvers<any>();
    this.pending.set(id, wait);
    const timer = setTimeout(() => wait.reject(new Error('Codex 请求超时：' + method)), 60_000);
    try {
      this.send({ id, method, params });
      return await wait.promise;
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  close(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    clearInterval(this.heartbeat);
    this.pong?.reject(error);
    this.opened.reject(error);
    if (server === this) {
      server = undefined;
      status = { state: 'error', since: Date.now(), error: 'Codex App Server 连接中断' };
    }
    for (const wait of this.pending.values()) wait.reject(error);
    this.events.emit('closed', error);
    this.socket.terminate();
    this.proxy?.kill();
  }
}

async function appServer(): Promise<AppServer> {
  const cached = server;
  if (cached) {
    const epoch = generation;
    await cached.ready;
    try {
      await cached.probe();
      return cached;
    } catch (e) {
      if (!(e instanceof ConnectionLost) || epoch !== generation) throw e;
    }
  }
  if (!server) {
    if (status.state !== 'reconnecting') status = { state: 'connecting', since: Date.now() };
    try { server = new AppServer(); }
    catch (e) {
      status = { state: 'error', since: Date.now(), error: '无法连接 Codex App Server' };
      throw e;
    }
  }
  const client = server;
  await client.ready;
  return client;
}

export async function codexConnection(): Promise<string> {
  return (await appServer()).connection;
}

interface CodexModel { model: string; label: string; efforts: string[]; defaultEffort: string; isDefault: boolean; tiers: { id: string; name: string; description: string }[] }
async function listModels(client: AppServer): Promise<CodexModel[]> {
  const models: CodexModel[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.call('model/list', { cursor, limit: 100, includeHidden: false });
    for (const m of page.data) models.push({ model: m.model, label: m.displayName || m.model, isDefault: m.isDefault,
      efforts: m.supportedReasoningEfforts.map((e: { reasoningEffort: string }) => e.reasoningEffort), defaultEffort: m.defaultReasoningEffort,
      tiers: (m.serviceTiers ?? []).map(({ id, name, description }: CodexModel['tiers'][number]) => ({ id, name, description })) });
    cursor = page.nextCursor;
  } while (cursor);
  return models;
}

// 只把名称和开关交给设置页。MCP 配置可能带环境变量、请求头和令牌。
export async function codexSettings() {
  const client = await appServer();
  const [{ config, layers }, models] = await Promise.all([client.call('config/read', { includeLayers: true }), listModels(client)]);
  const user = layers?.find((layer: any) => layer.name.type === 'user' && !layer.name.profile);
  const entries = (values: Record<string, { enabled?: boolean }> = {}) =>
    Object.entries(values).map(([name, v]) => ({ name, enabled: v.enabled !== false })).sort((a, b) => a.name.localeCompare(b.name));
  return { file: user?.name.file, version: user?.version, connection: client.connection, models, model: config.model ?? '', effort: config.model_reasoning_effort ?? '', tier: config.service_tier ?? '',
    mcp: entries(config.mcp_servers), plugins: entries(config.plugins) };
}

/**
 * 设置页只开关 MCP / 插件。全局的模型和推理强度不在这里改：那是你自己 Codex 的配置，改了连终端里的 codex 也跟着变；
 * 每个模板本来就能单独选模型和强度
 */
export async function updateCodexSettings(body: any) {
  const settings = await codexSettings();
  if (!settings.version || body?.version !== settings.version) throw new Error('Codex 配置已变化，请刷新后再保存');
  const client = await appServer();
  if ((body.kind === 'mcp' || body.kind === 'plugins') && typeof body.value === 'boolean'
    && settings[body.kind as 'mcp' | 'plugins'].some(e => e.name === body.name)) {
    const keyPath = (body.kind === 'mcp' ? 'mcp_servers.' : 'plugins.') + JSON.stringify(body.name) + '.enabled';
    const result = await client.call('config/value/write', { keyPath, value: body.value, mergeStrategy: 'replace', expectedVersion: settings.version });
    return { overridden: result.status === 'okOverridden' };
  }
  throw new Error('无效的 Codex 配置项');
}

function toolItem(i: any): { call: Extract<AgentEvent, { kind: 'tool' }>; output: string } | undefined {
  const call = { kind: 'tool' as const, id: i.id };
  switch (i.type) {
    case 'commandExecution': {
      const a = i.commandActions?.find((x: any) => x.type !== 'unknown');
      return { call: { ...call, name: 'Shell', input: i.command, ...(a && { action: { type: a.type, path: a.path } }) }, output: i.aggregatedOutput ?? '' };
    }
    case 'mcpToolCall': return { call: { ...call, name: i.server + '/' + i.tool, input: i.arguments },
      output: i.error?.message || (i.result?.content ?? []).map((b: any) => b?.text ?? '').join('\n') };
    case 'fileChange': return { call: { ...call, name: '文件修改', input: i.changes }, output: i.status };
    case 'webSearch': return { call: { ...call, name: '网页搜索', input: i.query }, output: '' };
  }
}

const toolFailed = (i: any) => ['failed', 'declined'].includes(i.status) || !!i.error || !!i.exitCode;
const agentMessage = (i: any): AgentEvent => ({
  kind: 'text', itemId: i.id, text: i.text, ...(i.phase === 'commentary' && { commentary: true }),
});

/** 只读指定线程。运行中的作业用内存事件，不恢复、订阅或打断线程。 */
export async function readCodexTranscript(session: string, expectedCwd?: string): Promise<{ cwd?: string; turns: Turn[] } | undefined> {
  const id = /^codex:([\w-]+)$/.exec(session)?.[1];
  if (!id || busy.has(id)) return;
  try {
    const client = await appServer();
    if (busy.has(id)) return;
    const { thread } = await client.call('thread/read', { threadId: id, includeTurns: true });
    if (thread?.id !== id || busy.has(id) || thread.status?.type === 'active') return;
    if (expectedCwd && thread.cwd !== expandProject(expectedCwd)) return;
    // 分页线程的 thread/read 可以只给摘要，按原线程翻页取完整事件。
    if (thread.historyMode === 'paginated' && (!thread.turns.length || thread.turns.some((t: any) => t.itemsView !== 'full'))) {
      thread.turns = [];
      let cursor: string | undefined;
      do {
        const page = await client.call('thread/turns/list', { threadId: id, sortDirection: 'asc', itemsView: 'full', cursor });
        if (busy.has(id) || (cursor && cursor === page.nextCursor)) return;
        thread.turns.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor);
    }
    const turns: Turn[] = [];
    for (const turn of thread.turns) {
      if (turn.status === 'inProgress') continue;
      const prompt = turn.items.filter((i: any) => i.type === 'userMessage')
        .flatMap((i: any) => i.content.filter((b: any) => b.type === 'text').map((b: any) => b.text)).join('\n');
      if (!prompt) continue;
      const t = (turn.startedAt ?? thread.createdAt ?? 0) * 1000;
      const events: Turn['events'] = [];
      for (const i of turn.items) {
        const started = i.startedAtMs ?? t;
        const at = i.completedAtMs ?? started;
        if (i.type === 'agentMessage') events.push({ ...agentMessage(i), t: at });
        else if (i.type === 'reasoning' && i.summary?.length) events.push({ kind: 'thinking', text: i.summary.join('\n'), t: at });
        else {
          const tool = toolItem(i);
          if (!tool) continue;
          events.push({ ...tool.call, t: started });
          if (i.status !== 'inProgress') events.push({ kind: 'result', id: i.id, text: tool.output.slice(0, 20_000), isError: toolFailed(i), t: at });
        }
      }
      turns.push({ prompt, t, events });
    }
    return { cwd: thread.cwd, turns };
  } catch { return; } // 旧代理不支持读取或记录已清理时，页面继续用作业库里的答复。
}

export async function runCodex(o: RunOptions, opts: CodexOptions): Promise<RunResult> {
  const emit = (e: AgentEvent) => o.onEvent?.(e);
  const cwd = expandProject(o.project);
  let thread = opts.resume;
  let turn: string | undefined;
  let sessionId: string | undefined;
  let client: AppServer | undefined;
  let owned = false, subscribed = false, submitted = false, ended = false;
  let text = '', error: string | undefined, ok = false;
  let partial = '', itemId = '', lastMessage = '';
  let commentaryId: string | undefined;
  /** 线程累计输出在这一轮开始前是多少：total 是整个线程的，减掉它才是这一轮的 */
  let outBase: number | undefined;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let interruptTimer: ReturnType<typeof setTimeout> | undefined;
  const tools = new Set<string>();
  let completion = Promise.withResolvers<Error | void>();
  const finish = (success: boolean, why?: string) => {
    if (ended) return;
    ended = true;
    ok = success;
    error = why;
    completion.resolve();
  };
  const closed = (e: Error) => completion.resolve(e);
  const interrupt = () => {
    if (!turn || ended || interruptTimer) return;
    // 正常等 turn/completed；异常时 finally 解除这个线程的订阅，其他线程继续跑。
    interruptTimer = setTimeout(() => finish(false, '等待 Codex 停止超时'), 5_000);
    void client!.call('turn/interrupt', { threadId: thread, turnId: turn }).catch(e => finish(false, e.message));
  };
  const receive = (method: string, p: any) => {
    if (ended || (p.turnId ?? p.turn?.id) !== turn) return;
    if (method === 'item/agentMessage/delta') {
      if (itemId !== p.itemId) { itemId = p.itemId; partial = ''; }
      partial += p.delta;
      flushTimer ??= setTimeout(() => {
        flushTimer = undefined;
        emit({ kind: 'text', text: partial, itemId, partial: true, ...(itemId === commentaryId && { commentary: true }) });
      }, 80);
    } else if (method === 'item/started' || method === 'item/completed') {
      const i = p.item;
      const end = method === 'item/completed';
      if (!end && i.type === 'agentMessage' && i.phase === 'commentary') {
        commentaryId = i.id;
      } else if (end && i.type === 'agentMessage') {
        clearTimeout(flushTimer); flushTimer = undefined;
        text = i.text; partial = ''; lastMessage = i.id;
        emit(agentMessage(i));
      } else if (end && i.type === 'reasoning' && i.summary?.length) {
        emit({ kind: 'thinking', text: i.summary.join('\n') });
      } else {
        const tool = toolItem(i);
        if (!tool) return;
        if (!tools.has(i.id)) {
          tools.add(i.id);
          emit(tool.call);
        }
        if (end) emit({ kind: 'result', id: i.id, text: tool.output, isError: toolFailed(i) });
      }
    } else if (method === 'thread/tokenUsage/updated') {
      // last = 最近一次调模型（inputTokens 含缓存，就是上下文）；同一个 msgId，Usage 取最大的那个
      const { last, total } = p.tokenUsage;
      outBase ??= total.outputTokens - last.outputTokens;
      emit({ kind: 'usage', msgId: turn, ctx: last.inputTokens, out: total.outputTokens - outBase });
    } else if (method === 'turn/completed') {
      finish(p.turn.status === 'completed', p.turn.error?.message ?? error);
    } else if (method === 'error' && !p.willRetry) {
      error = p.error?.message;
    }
  };
  // 同一批数据里可能既有 RPC 响应又有通知，先缓存到 turn/start 返回确切 id。
  const early: [string, any][] = [];
  const notify = (method: string, p: any) => turn ? receive(method, p) : early.push([method, p]);
  // 追问始终使用当前订阅的连接，不能捕获第一次启动时的 client。
  const steer: Steer = async (prompt, images) => {
    if (ended || o.signal?.aborted) return false;
    if (!client || !subscribed) throw new Error('Codex 正在重连，请稍后再追加');
    try {
      await client.call('turn/steer', { threadId: thread, expectedTurnId: turn, input: input(prompt, images) });
      return true;
    } catch (e: any) {
      if (/no active turn|not (?:an? )?active|turn.*(?:mismatch|already (?:completed|finished))/i.test(e.message)) return false;
      throw e;
    }
  };
  const startTurn = async (client: AppServer) => {
    let { model, effort, tier } = opts;
    // 恢复线程时覆盖上一轮的选项（速度档也是，线程会记住上次的）。模板只换模型时，继承的强度也要适用于新模型。
    if (((thread || model) && (!model || !effort)) || (thread && !tier)) {
      const { config } = await client.call('config/read', { cwd, includeLayers: false });
      model ||= config.model;
      effort ||= config.model_reasoning_effort;
      tier ||= config.service_tier || 'default';
      if (!model || !effort || (!opts.effort && opts.model && opts.model !== config.model)) {
        const choice = (await listModels(client)).find(m => model ? m.model === model : m.isDefault);
        if (choice) {
          model ||= choice.model;
          if (!opts.effort && !choice.efforts.includes(effort ?? '')) effort = choice.defaultEffort;
        }
      }
      o.signal?.throwIfAborted();
    }
    const policy = opts.approval ?? (opts.sandbox === 'workspace-write' ? 'on-request' : 'never');
    const approval = policy === 'never' ? { approvalPolicy: 'never' } : { approvalPolicy: policy, approvalsReviewer: 'auto_review' };
    const options = { cwd, ...approval, sandbox: opts.sandbox,
      ...(model && { model }), ...(o.systemPrompt.trim() && { developerInstructions: o.systemPrompt }) };
    const res = thread ? await client.call('thread/resume', { ...options, threadId: thread, excludeTurns: true })
      : await client.call('thread/start', options);
    thread = res.thread.id;
    busy.add(thread!); owned = true; subscribed = true;
    sessionId = 'codex:' + thread;
    o.signal?.throwIfAborted();
    client.events.on('thread:' + thread, notify).on('closed', closed);
    submitted = true;
    const start = await client.call('turn/start', { threadId: thread, input: input(o.prompt, opts.images), ...(model && { model }), ...(effort && { effort }),
      ...(tier && { serviceTier: tier }), ...approval, sandboxPolicy: { type: SANDBOX_POLICY[opts.sandbox] } });
    turn = start.turn.id;
    o.onSteerReady?.(steer);
    emit({ kind: 'init', sessionId, cwd, model: res.model });
    for (const [method, params] of early) receive(method, params);
    early.length = 0;
    o.signal?.addEventListener('abort', interrupt, { once: true });
    if (o.signal?.aborted) interrupt();
  };
  const recover = async (client: AppServer) => {
    // 先监听再恢复订阅，避免漏掉恰好在恢复期间完成的通知。绝不重发 turn/start。
    client.events.on('thread:' + thread, notify).on('closed', closed);
    const { thread: restored } = await client.call('thread/resume', { threadId: thread, excludeTurns: false });
    subscribed = true;
    if (ended) return;
    const current = restored.turns?.find((t: any) => t.id === turn);
    if (restored.id !== thread || !current) throw new Error('Codex 重连后找不到原轮次，未重复执行');
    const active = current.status === 'inProgress' && restored.status?.type === 'active';
    if (!active && current.status !== 'completed') throw new Error(current.error?.message || 'Codex 原轮次已中断，未重复执行');
    const answer = current.items?.findLast((i: any) => i.type === 'agentMessage' && (!i.phase || i.phase === 'final_answer'));
    if (answer && answer.id !== lastMessage) receive('item/completed', { turnId: turn, item: answer });
    if (active) return;
    if (!answer) throw new Error('Codex 原轮次已完成，但未取回最终答复，未重复执行');
    finish(true);
  };
  const epoch = generation;
  try {
    if (thread) {
      if (busy.has(thread)) throw new Error('这个 Codex 线程正在运行');
      busy.add(thread); owned = true;
    }
    for (let attempt = 0; !ended; attempt++) {
      o.signal?.throwIfAborted();
      if (generation !== epoch) throw new Error('已断开 Codex App Server 连接');
      try {
        client = await appServer();
        o.signal?.throwIfAborted();
        if (turn) await recover(client);
        else await startTurn(client);
        const failure = await completion.promise;
        if (failure) throw failure;
      } catch (e) {
        if (!(e instanceof ConnectionLost) || ended || o.signal?.aborted || epoch !== generation) throw e;
        if (submitted && !turn) throw new ConnectionLost('Codex 提交后连接断开，执行状态未知，未重复执行');
        if (attempt >= 2) throw e;
        subscribed = false;
        completion = Promise.withResolvers<Error | void>();
        if (turn) emit({ kind: 'thinking', notice: true, text: 'Codex 连接中断，已发起重连。' });
        if (!server) status = { state: 'reconnecting', since: Date.now() };
        await delay(attempt ? 1_000 : 250, undefined, { signal: o.signal });
      } finally {
        client?.events.off('thread:' + thread, notify).off('closed', closed);
      }
    }
  } catch (e: any) {
    if (!ended && !o.signal?.aborted && submitted && (turn || e instanceof ConnectionLost)) {
      emit({ kind: 'thinking', notice: true, text: 'Codex 连接中断后未能确认执行结果，未自动重跑。请先核对已执行的操作。' });
    }
    finish(false, e?.message || 'Codex 已中断');
  } finally {
    ended = true;
    clearTimeout(interruptTimer); clearTimeout(flushTimer);
    o.signal?.removeEventListener('abort', interrupt);
    if (subscribed) await client!.call('thread/unsubscribe', { threadId: thread }).catch(() => {});
    if (owned) busy.delete(thread!);
    if (!server && !busy.size && status.state === 'reconnecting') status = { state: 'error', since: Date.now(), error: 'Codex 连接已断开' };
  }
  ok = ok && !o.signal?.aborted;
  text = partial || text;
  emit({ kind: 'done', ok, text, sessionId });
  return { ok, text, sessionId, error: ok ? undefined : error };
}
