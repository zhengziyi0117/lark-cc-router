import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { createInterface } from 'node:readline';
import { expandProject } from './config.ts';
import type { AgentEvent, RunOptions, RunResult } from './agent.ts';

/**
 * ACP（Agent Client Protocol）执行器：接 Claude Code / Codex 之外的 harness（`agy acp` 之类），一套代码。
 * 每次作业起一个进程：initialize → session/new 或 session/load → session/prompt，跑完就关；会话由 harness 自己存盘。
 *
 * 各家不一样的地方，按 initialize / session/new 报的能力降级：
 *   - 系统提示词：v1 没有这项，新会话时放在第一条消息最前面（接回的会话里本来就有）
 *   - 接回会话：没报 loadSession、或者 load 失败 → 报「session not found」，pipeline 带完整话题从零重跑
 *   - 跑到一半补消息：协议里没有，跟 Claude Code 一样掐掉上一问再问
 *   - 模型：有模型类的配置项就设，没有就用它自己的默认
 * 我们不提供 fs / terminal：harness 用它自己的工具。权限请求没人点，按模板档位自动答（见 allow）。
 */
export interface AcpOptions {
  /** 启动命令，空格分隔，比如 `agy acp`。参数里不能带空格 */
  command: string;
  model?: string;
  /** 不填 = 只读：只批读文件 / 搜索 / 查网页；auto = 再批编辑，并切到它的 auto 模式（有的话）；all = 全批 */
  permission?: 'auto' | 'all';
  /** 接哪个会话（不带 acp: 前缀） */
  resume?: string;
  images?: string[];
}

const READ_KINDS = ['read', 'search', 'fetch', 'think'];
const EDIT_KINDS = ['edit', 'move'];
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

export const allow = (level: AcpOptions['permission'], kind: string | undefined): boolean =>
  level === 'all' || READ_KINDS.includes(kind ?? '') || (level === 'auto' && EDIT_KINDS.includes(kind ?? ''));

/** 工具结果里的文字：content 是 [{type:'content', content:{type:'text', text}} | {type:'diff', path, …}] */
const toolText = (content: any): string => (Array.isArray(content) ? content : [])
  .map((c) => c?.content?.text ?? (c?.type === 'diff' ? `改了 ${c.path}` : '')).filter(Boolean).join('\n');

export async function runAcp(o: RunOptions, opts: AcpOptions): Promise<RunResult> {
  const emit = (e: AgentEvent) => o.onEvent?.(e);
  const done = (r: RunResult): RunResult => { emit({ kind: 'done', ok: r.ok, text: r.text, sessionId: r.sessionId }); return r; };
  const [cmd, ...args] = opts.command.trim().split(/\s+/);
  if (!cmd) return done({ ok: false, text: '', error: 'ACP 模板没填启动命令' });
  if (o.signal?.aborted) return done({ ok: false, text: '' });

  const cwd = expandProject(o.project);
  const child = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  let exited: Error | undefined;
  const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  const fail = (e: Error) => { exited ??= e; for (const p of pending.values()) p.rej(e); pending.clear(); };
  child.stderr.setEncoding('utf8').on('data', (s) => { stderr = (stderr + s).slice(-1000); });
  child.on('error', (e) => fail(new Error(`启动不了「${cmd}」：${e.message}`)));
  child.on('close', () => fail(new Error(stderr.trim().split('\n').pop() || `「${cmd}」退出了`)));
  child.stdin.on('error', () => {});

  let id = 0;
  const send = (m: unknown) => { if (!exited) child.stdin.write(JSON.stringify(m) + '\n'); };
  const call = (method: string, params: unknown): Promise<any> => exited ? Promise.reject(exited) : new Promise((res, rej) => {
    pending.set(++id, { res, rej });
    send({ jsonrpc: '2.0', id, method, params });
  });

  // 这一轮的状态
  let sessionId = '';
  let loading = false;
  let seg = 0, msg = '', thought = '';
  let flush: ReturnType<typeof setTimeout> | undefined;
  const ended = new Set<string>();
  const rejected: string[] = [];
  let ctx = 0;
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
      emit({ kind: 'tool', id: u.toolCallId, name: u.title || u.kind || 'tool', input: u.rawInput });
      if (/completed|failed/.test(u.status ?? '')) update({ ...u, sessionUpdate: 'tool_call_update' });
    } else if (k === 'tool_call_update' && /completed|failed/.test(u.status ?? '') && !ended.has(u.toolCallId)) {
      ended.add(u.toolCallId);
      emit({ kind: 'result', id: u.toolCallId, text: toolText(u.content), isError: u.status === 'failed' });
    } else if (k === 'usage_update' && typeof u.used === 'number') {
      ctx = u.used;
      emit({ kind: 'usage', msgId: 'acp', ctx, out: 0 });
    }
  };
  const permission = (p: any) => {
    const ok = allow(opts.permission, p.toolCall?.kind);
    if (!ok) rejected.push(p.toolCall?.title || p.toolCall?.kind || '?');
    const pick = p.options?.find((x: any) => x.kind === (ok ? 'allow_once' : 'reject_once'))
      ?? p.options?.find((x: any) => x.kind?.startsWith(ok ? 'allow' : 'reject'));
    return { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } };
  };
  createInterface({ input: child.stdout }).on('line', (line) => {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (m.method === 'session/update') return update(m.params?.update);
    if (m.method && m.id != null) {
      return send(m.method === 'session/request_permission' ? { jsonrpc: '2.0', id: m.id, result: permission(m.params) }
        : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found: ' + m.method } });
    }
    const p = m.id != null && pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.rej(new Error(m.error.message + (m.error.data ? '：' + JSON.stringify(m.error.data).slice(0, 200) : '')));
    else p.res(m.result);
  });

  let prompting = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => {
    if (!prompting) return void child.kill();
    send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    killTimer ??= setTimeout(() => child.kill(), 5_000);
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
      catch (e: any) { throw new Error('ACP session not found：' + e.message); }
      finally { loading = false; }
      sessionId = opts.resume;
    } else {
      s = await call('session/new', { cwd, mcpServers: [] });
      sessionId = s.sessionId;
    }
    // 只读就钉在 default（它自己配成了 auto 也不跟），可改切 auto；没有这些模式就算了，权限请求照样按档位答
    const mode = opts.permission === 'auto' ? 'auto' : opts.permission ? '' : 'default';
    if (mode && s?.modes?.currentModeId !== mode && s?.modes?.availableModes?.some((m: any) => m.id === mode)) {
      await call('session/set_mode', { sessionId, modeId: mode });
    }
    let model: string | undefined = (s?.configOptions ?? []).find((c: any) => c.category === 'model')?.currentValue;
    if (opts.model) {
      const opt = (s?.configOptions ?? []).find((c: any) => c.category === 'model');
      if (opt) await call('session/set_config_option', { sessionId, configId: opt.id, value: opts.model });
      else if (s?.models) await call('session/set_model', { sessionId, modelId: opts.model });
      else throw new Error('它没报可选的模型，模板里的模型设不上（留空就用它自己的默认）');
      model = opts.model;
    }
    emit({ kind: 'init', sessionId: 'acp:' + sessionId, cwd, model });

    const text = !opts.resume && o.systemPrompt.trim() ? `${o.systemPrompt.trim()}\n\n---\n\n${o.prompt}` : o.prompt;
    const images = caps.promptCapabilities?.image ? (opts.images ?? []).flatMap((p) => {
      try { return [{ type: 'image', mimeType: MIME[extname(p).toLowerCase()] ?? 'image/png', data: readFileSync(p).toString('base64') }]; }
      catch { return []; }
    }) : [];
    prompting = true;
    if (o.signal?.aborted) abort();
    const r = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text }, ...images] });
    prompting = false;
    flushThought();
    clearTimeout(flush);
    if (msg) emit({ kind: 'text', text: msg, itemId: 'm' + seg });
    const out = r?.usage?.outputTokens;
    if (typeof out === 'number') emit({ kind: 'usage', out, total: true });
    const answer = msg.trim();
    const why = r?.stopReason === 'cancelled' || o.signal?.aborted ? undefined
      : r?.stopReason === 'refusal' ? '它拒绝回答'
      : !answer ? '没有输出' + (rejected.length ? `：按权限档位拒了 ${rejected.length} 次操作（${rejected.slice(0, 3).join('；')}）` : '')
      : undefined;
    const ok = !!answer && r?.stopReason !== 'cancelled' && r?.stopReason !== 'refusal' && !o.signal?.aborted;
    return done({ ok, text: msg, sessionId: 'acp:' + sessionId, error: ok ? undefined : why });
  } catch (e: any) {
    return done({ ok: false, text: msg, sessionId: sessionId ? 'acp:' + sessionId : undefined, error: o.signal?.aborted ? undefined : e.message });
  } finally {
    clearTimeout(flush); clearTimeout(killTimer);
    o.signal?.removeEventListener('abort', abort);
    child.kill();
  }
}
