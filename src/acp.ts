import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname } from 'node:path';
import { createInterface } from 'node:readline';
import { expandProject } from './config.ts';
import { killTree } from './bins.ts';
import type { AgentEvent, RunOptions, RunResult } from './agent.ts';

/**
 * ACP（Agent Client Protocol）执行器：接 Claude Code / Codex 之外的 harness（`agy acp` 之类），一套代码。
 * 每次作业起一个进程：initialize → session/new 或 session/load → session/prompt，跑完就关；会话由 harness 自己存盘。
 *
 * 各家不一样的地方，按 initialize / session/new 报的能力降级：
 *   - 系统提示词：v1 没有这项，新会话时放在第一条消息最前面（接回的会话里本来就有）
 *   - 接回会话：没报 loadSession 或找不到会话 → 报「session not found」，pipeline 带完整话题从零重跑
 *   - 跑到一半补消息：协议里没有，跟 Claude Code 一样掐掉上一问再问
 *   - 模型：有模型类的配置项就设，没有就用它自己的默认
 * 我们不提供 fs / terminal：harness 用它自己的工具。权限就是它自己的会话模式（模板里选），它来问的没人点，按 allow 答。
 */
export interface AcpOptions {
  /** 启动命令，空格分隔，比如 `agy acp`。参数里不能带空格 */
  command: string;
  model?: string;
  /** 它的会话模式（检测报的模式 id），就是它的权限设置。不填用 SAFE 里认得的那个 */
  mode?: string;
  /** 推理强度（它报的 thought_level 选项值）。不填跟它的默认 */
  effort?: string;
  /** 接哪个会话（不带 acp: 前缀） */
  resume?: string;
  images?: string[];
}

const READ_KINDS = ['read', 'search', 'fetch', 'think'];
/**
 * 模板没选模式时用哪个。**不能跟它的默认走**：cxb 默认的 smart_approval 实测不问就建文件。
 * 认得的「改东西先问」的模式：default（agy、Claude 的 ACP 适配）、plan（cxb：方案批准前什么都不改）
 */
const SAFE = ['default', 'plan'];
export const safeMode = (modes: string[]) => SAFE.find((m) => modes.includes(m));

// configOptions 里的模式也能分组，检测和运行必须看到同一份列表。
const flat = (list: any[] = [], group?: string): AcpProbe['models'] =>
  list.flatMap((o) => o.options ? flat(o.options, o.name ?? o.group) : [{ value: o.value, name: o.name ?? o.value, ...(group && { group }) }]);
function sessionModes(s: any) {
  const option = s?.configOptions?.find((c: any) => c.category === 'mode');
  const modes: AcpProbe['modes'] = s?.modes?.availableModes?.map((m: any) => ({ id: m.id, name: m.name, description: m.description }))
    ?? flat(option?.options).map((m) => ({ id: m.value, name: m.name }));
  return { modes, mode: s?.modes?.currentModeId ?? option?.currentValue, safe: safeMode(modes.map((m) => m.id)) };
}

interface Status { command: string; state: 'running' | 'ok' | 'error'; since: number; error?: string; mode?: string }
const statuses = new Map<string, Status & { count: number }>();
export const acpStatus = (): Status[] => [...statuses.values()].map(({ count, ...s }) => s);
function started(command: string) {
  const active = statuses.get(command);
  const s = active?.count ? active : { command, count: 0, state: 'running' as const, since: Date.now() };
  s.count++;
  statuses.set(command, s);
  return (error?: string, mode?: string) => {
    s.count--;
    if (!s.count) statuses.set(command, { command, count: 0, state: error ? 'error' : 'ok', since: Date.now(), error, mode });
  };
}

const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

/** 它来问的（模式没放行的）飞书里没人点：读文件 / 搜索 / 查网页放行，其余拒绝 */
export const allow = (kind: string | undefined): boolean => READ_KINDS.includes(kind ?? '');

/** 工具结果里的文字：content 是 [{type:'content', content:{type:'text', text}} | {type:'diff', path, …}] */
const toolText = (content: any): string => (Array.isArray(content) ? content : [])
  .map((c) => c?.content?.text ?? (c?.type === 'diff' ? `改了 ${c.path}` : '')).filter(Boolean).join('\n');

const live = new Set<ChildProcess>();
process.on('exit', () => { for (const child of live) killTree(child, true); });

/** 起进程、按行收发 JSON-RPC。它调我们没提供的方法（fs / terminal 之类）一律回「不支持」；没给 permission 就一律取消 */
function connect(command: string, cwd: string, on: { update?: (u: any) => void; permission?: (p: any) => unknown } = {}) {
  const [cmd, ...args] = command.trim().split(/\s+/);
  const child = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  live.add(child);
  let stderr = '';
  let exited: Error | undefined;
  const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  const fail = (e: Error) => { exited ??= e; for (const p of pending.values()) p.rej(e); pending.clear(); };
  child.stderr.setEncoding('utf8').on('data', (s) => { stderr = (stderr + s).slice(-1000); });
  child.on('error', (e) => fail(new Error(`启动不了「${cmd}」：${e.message}`)));
  const force = (why: string) => { fail(new Error(why)); killTree(child, true); };
  // 从启动到配置会话共用一个期限。模型回答本身可以很长，不按这个期限中断。
  const timer = setTimeout(() => force('ACP 初始化超时'), 30_000);
  child.on('close', () => {
    clearTimeout(timer);
    live.delete(child);
    fail(new Error(stderr.trim().split('\n').pop() || `「${cmd}」退出了`));
  });
  child.stdin.on('error', () => {});

  let id = 0;
  const send = (m: unknown) => { if (!exited) child.stdin.write(JSON.stringify(m) + '\n'); };
  const call = (method: string, params: unknown): Promise<any> => exited ? Promise.reject(exited) : new Promise((res, rej) => {
    if (method === 'session/prompt') clearTimeout(timer);
    pending.set(++id, { res, rej });
    send({ jsonrpc: '2.0', id, method, params });
  });
  createInterface({ input: child.stdout }).on('line', (line) => {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (exited || !m) return;
    if (m.method === 'session/update') return on.update?.(m.params?.update);
    if (m.method && m.id != null) {
      return send(m.method === 'session/request_permission'
        ? { jsonrpc: '2.0', id: m.id, result: on.permission?.(m.params) ?? { outcome: { outcome: 'cancelled' } } }
        : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found: ' + m.method } });
    }
    const p = m.id != null && pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.rej(new Error(m.error.message + (m.error.data ? '：' + JSON.stringify(m.error.data).slice(0, 200) : '')));
    else p.res(m.result);
  });
  return { call, send, force, kill() {
    clearTimeout(timer);
    if (exited) return;
    killTree(child);
    setTimeout(() => killTree(child, true), 5_000).unref();
  } };
}

export async function runAcp(o: RunOptions, opts: AcpOptions): Promise<RunResult> {
  const emit = (e: AgentEvent) => o.onEvent?.(e);
  let finish: ReturnType<typeof started> | undefined, actualMode: string | undefined;
  const done = (r: RunResult): RunResult => {
    // 原始错误可能含命令参数，只给状态页看固定文案。
    const error = o.signal?.aborted ? 'ACP 已取消' : r.error === 'ACP 初始化超时' ? r.error : 'ACP 执行失败';
    finish?.(r.ok ? undefined : error, actualMode);
    emit({ kind: 'done', ok: r.ok, text: r.text, sessionId: r.sessionId });
    return r;
  };
  if (!opts.command.trim()) return done({ ok: false, text: '', error: '这个模板没选 ACP harness（或者选的那个已经删了），去设置 → ACP 登记' });
  if (o.signal?.aborted) return done({ ok: false, text: '' });
  const cwd = expandProject(o.project);

  // 这一轮的状态
  let sessionId = '';
  let loading = false;
  let seg = 0, msg = '', thought = '';
  let flush: ReturnType<typeof setTimeout> | undefined;
  const ended = new Set<string>();
  const rejected: string[] = [];
  let ctx = 0;
  let gotUsage: (() => void) | undefined;
  const flushThought = () => { if (thought.trim()) emit({ kind: 'thinking', text: thought.trim() }); thought = ''; };
  const nextSeg = () => { clearTimeout(flush); flush = undefined; if (msg) emit({ kind: 'text', text: msg, itemId: 'm' + seg }); seg++; msg = ''; };
  const update = (u: any) => {
    if (loading) return; // session/load 会把历史回放一遍，那些不是这一轮的
    const k = u?.sessionUpdate;
    if (k !== 'agent_thought_chunk') flushThought();
    if (k === 'agent_message_chunk') {
      msg += u.content?.type === 'text' ? u.content.text : '';
      flush ??= setTimeout(() => { flush = undefined; emit({ kind: 'text', text: msg, itemId: 'm' + seg, partial: true }); }, 80);
    } else if (k === 'agent_thought_chunk') {
      thought += u.content?.text ?? '';
    } else if (k === 'tool_call') {
      if (msg) nextSeg();
      emit({ kind: 'tool', id: u.toolCallId, name: u.title || u.kind || 'tool', input: u.rawInput,
        ...(['read', 'edit', 'search'].includes(u.kind) && { action: { type: u.kind, path: u.locations?.[0]?.path } }) });
      if (/completed|failed/.test(u.status ?? '')) update({ ...u, sessionUpdate: 'tool_call_update' });
    } else if (k === 'tool_call_update' && /completed|failed/.test(u.status ?? '') && !ended.has(u.toolCallId)) {
      ended.add(u.toolCallId);
      emit({ kind: 'result', id: u.toolCallId, text: toolText(u.content), isError: u.status === 'failed' });
    } else if (k === 'usage_update' && typeof u.used === 'number') {
      ctx = u.used;
      emit({ kind: 'usage', msgId: 'acp', ctx, out: 0 });
      gotUsage?.();
    }
  };
  const permission = (p: any) => {
    const ok = allow(p.toolCall?.kind);
    if (!ok) rejected.push(p.toolCall?.title || p.toolCall?.kind || '?');
    const pick = p.options?.find((x: any) => x.kind === (ok ? 'allow_once' : 'reject_once'))
      ?? p.options?.find((x: any) => x.kind?.startsWith(ok ? 'allow' : 'reject'));
    return { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } };
  };
  const { call, send, kill, force } = connect(opts.command, cwd, { update, permission });
  finish = started(opts.command);

  let prompting = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => {
    if (!prompting) return force('ACP 已取消');
    send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    killTimer ??= setTimeout(() => force('等待 ACP 取消超时'), 5_000);
  };
  o.signal?.addEventListener('abort', abort, { once: true });
  try {
    const init = await call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    const caps = init?.agentCapabilities ?? {};
    let s: any;
    if (opts.resume) {
      if (!caps.loadSession) throw new Error('ACP session not found：它不支持接回会话');
      loading = true;
      try { s = await call('session/load', { sessionId: opts.resume, cwd, mcpServers: [] }); }
      catch (e: any) {
        if (!/session not found|no such session|session .*not found/i.test(e.message)) throw e;
        throw new Error('ACP session not found：' + e.message);
      }
      finally { loading = false; }
      sessionId = opts.resume;
    } else {
      s = await call('session/new', { cwd, mcpServers: [] });
      sessionId = s.sessionId;
    }
    // 会话模式 = 它的权限：模板选的，没选用认得的安全模式。模式可能走 modes，也可能只是一个 mode 类的配置项
    const cfgOpt = (cat: string) => (s?.configOptions ?? []).find((c: any) => c.category === cat);
    const { modes: available, mode: current, safe } = sessionModes(s);
    const modes = available.map((m) => m.id);
    if (opts.mode && !modes.includes(opts.mode)) throw new Error(`它没有「${opts.mode}」这个模式了（现在有：${modes.join('、') || '没报'}），去模板里重新选`);
    const mode = opts.mode || safe;
    if (mode && mode !== current) {
      if (s?.modes?.availableModes) await call('session/set_mode', { sessionId, modeId: mode });
      else await call('session/set_config_option', { sessionId, configId: cfgOpt('mode').id, value: mode });
    }
    actualMode = mode || current;
    let model: string | undefined = cfgOpt('model')?.currentValue ?? s?.models?.currentModelId;
    if (opts.model) {
      const opt = cfgOpt('model');
      // 换模型后别的选项（思考强度）可能跟着变，回包里有就用新的
      if (opt) s.configOptions = (await call('session/set_config_option', { sessionId, configId: opt.id, value: opts.model }))?.configOptions ?? s.configOptions;
      else if (s?.models) await call('session/set_model', { sessionId, modelId: opts.model });
      else throw new Error('它没报可选的模型，模板里的模型设不上（留空就用它自己的默认）');
      model = opts.model;
    }
    if (opts.effort) {
      const opt = cfgOpt('thought_level');
      if (!opt) throw new Error('它没报推理强度，模板里的设不上（留空就用它自己的默认）');
      await call('session/set_config_option', { sessionId, configId: opt.id, value: opts.effort });
    }
    emit({ kind: 'init', sessionId: 'acp:' + sessionId, cwd, model, permission: actualMode });
    if (!mode) emit({ kind: 'thinking', notice: true, text: `模板没选模式，它也没有认得的安全模式，用的是它自己的默认（${current ?? '未知'}）：它不来问就直接做的操作管不到` });

    const text = !opts.resume && o.systemPrompt.trim() ? `${o.systemPrompt.trim()}\n\n---\n\n${o.prompt}` : o.prompt;
    const images = caps.promptCapabilities?.image ? (opts.images ?? []).flatMap((p) => {
      try { return [{ type: 'image', mimeType: MIME[extname(p).toLowerCase()] ?? 'image/png', data: readFileSync(p).toString('base64') }]; }
      catch { return []; }
    }) : [];
    o.signal?.throwIfAborted();
    prompting = true;
    const r = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text }, ...images] });
    prompting = false;
    // 有的回复完才报上下文用量（cxb 晚 40ms 左右），关进程前等一小会儿，到了就走
    if (r?.stopReason !== 'cancelled') await new Promise<void>((res) => { gotUsage = res; setTimeout(res, 300); });
    flushThought();
    clearTimeout(flush);
    if (msg) emit({ kind: 'text', text: msg, itemId: 'm' + seg });
    const out = r?.usage?.outputTokens;
    if (typeof out === 'number') emit({ kind: 'usage', out, total: true });
    const answer = msg.trim();
    const denied = rejected.length ? `：拒了它来问的 ${rejected.length} 次操作（${rejected.slice(0, 3).join('；')}）` : '';
    const why = o.signal?.aborted ? undefined
      : r?.stopReason === 'refusal' ? '它拒绝回答'
      : r?.stopReason === 'cancelled' ? '它自己中止了这一轮' + denied // cxb 的 plan 模式：退出 plan 的请求被拒就这样收尾
      : !answer ? '没有输出' + denied
      : undefined;
    const ok = !!answer && r?.stopReason !== 'cancelled' && r?.stopReason !== 'refusal' && !o.signal?.aborted;
    return done({ ok, text: msg, sessionId: 'acp:' + sessionId, error: ok ? undefined : why });
  } catch (e: any) {
    return done({ ok: false, text: msg, sessionId: sessionId ? 'acp:' + sessionId : undefined, error: o.signal?.aborted ? undefined : e.message });
  } finally {
    clearTimeout(flush); clearTimeout(killTimer);
    o.signal?.removeEventListener('abort', abort);
    kill();
  }
}

/** 设置 → ACP 里「检测」看到的：它是谁、登没登录、有哪些模型和模式（模板里的下拉就用这些） */
export interface AcpProbe {
  agent?: string;
  version?: string;
  loadSession: boolean;
  image: boolean;
  models: { value: string; name: string; group?: string }[];
  model?: string;
  modes: { id: string; name?: string; description?: string }[];
  mode?: string;
  efforts: { value: string; name: string }[];
  effort?: string;
  /** 模板不选模式时用哪个（认得的安全模式）；没有 = 只能用它自己的默认 */
  safe?: string;
  /** 新建会话失败的原因（多半是没登录），和它支持的登录方式 */
  error?: string;
  login?: string[];
}

/** 起一次、开一个空会话看它报了什么，然后关掉。支持删会话的顺手删掉，不在它的历史里留空会话 */
export async function probeAcp(command: string): Promise<AcpProbe> {
  const out: AcpProbe = { loadSession: false, image: false, models: [], modes: [], efforts: [] };
  if (!command.trim()) return { ...out, error: '没填启动命令' };
  const cwd = tmpdir();
  const rpc = connect(command, cwd);
  const finish = started(command);
  try {
    const init = await rpc.call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    const caps = init?.agentCapabilities ?? {};
    Object.assign(out, { agent: init?.agentInfo?.title || init?.agentInfo?.name, version: init?.agentInfo?.version,
      loadSession: !!caps.loadSession, image: !!caps.promptCapabilities?.image });
    let s: any;
    try { s = await rpc.call('session/new', { cwd, mcpServers: [] }); }
    catch (e: any) {
      out.error = e.message;
      out.login = (init?.authMethods ?? []).map((m: any) => m.name);
      return out;
    }
    const opt = (cat: string) => (s?.configOptions ?? []).find((c: any) => c.category === cat);
    if (opt('model')) { out.models = flat(opt('model').options); out.model = opt('model').currentValue; }
    else if (s?.models) { out.models = s.models.availableModels.map((m: any) => ({ value: m.modelId, name: m.name ?? m.modelId })); out.model = s.models.currentModelId; }
    Object.assign(out, sessionModes(s));
    out.efforts = flat(opt('thought_level')?.options);
    out.effort = opt('thought_level')?.currentValue;
    if (caps.sessionCapabilities?.delete) await rpc.call('session/delete', { sessionId: s.sessionId }).catch(() => {});
    return out;
  } catch (e: any) {
    out.error = e.message;
    return out;
  } finally {
    finish(out.error && 'ACP 检测失败', out.mode);
    rpc.kill();
  }
}
