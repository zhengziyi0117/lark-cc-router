import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sessionAgent } from './codex.ts';
import { replyCard, updateCard, deleteMessage, threadIdOf, downloadImage, sendText, sendCard, getMessage, fetchMessage, botAs, kitOf, topicMessages } from './lark.ts';
import { healthDiff, healthOf, withPending, type Health } from './health.ts';
import { callDecisionApi, callJudge, decisionTarget, judgeTargets, type Criteria, type Verdict } from './judge.ts';
import { runAgent, CONTINUE, type AgentEvent, type RunOptions, type RunResult } from './agent.ts';
import type { JobProfile } from './bus.ts';
import type { CardStream, Kit } from './card.ts';
import type { Db } from './db.ts';
import { argsFor, claudeSettingsFor, expandProject, resolveChat, type Api, type Config, type Resolved, type Scope } from './config.ts';

const ts = () => new Date().toTimeString().slice(0, 8);
export const log = (msg: string) => console.log(`${ts()} ${msg}`);

/** 历史和页面只留这几项。完整模板里有提示词、网关令牌和本机命令。 */
export function profileOf(r: Resolved): JobProfile {
  const permission = r.agent === 'codex' ? `${r.codexSandbox} / ${r.codexApproval}`
    : r.agent === 'acp' ? r.acpMode || '默认' : r.permissionMode;
  return {
    template: r.template, agent: r.agent, model: r.model, permission,
    project: r.project ? expandProject(r.project) : '',
    apis: r.agent === 'claude' ? inOrder(r.apis).map((a) => a.name) : [],
  };
}

/**
 * 这个会话跑 claude 的完整参数。模板配了网关 / CC settings 的话，合成一份写进 state 下的 0600 文件、
 * 传文件路径 —— 不直接把 JSON 塞进 argv：里面有网关 token，argv 谁都能 `ps` 看到。
 * 文件名按内容哈希，同一份配置反复用同一个文件，不用清理。
 */
export function claudeArgsFor(cfg: Scope, chatId: string, api?: Api): string[] {
  const s = claudeSettingsFor(cfg, chatId, api);
  if (!s) return argsFor(cfg, chatId);
  const json = JSON.stringify(s);
  const dir = join(cfg.stateDir, 'claude-settings');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${createHash('sha256').update(json).digest('hex').slice(0, 16)}.json`);
  writeFileSync(path, json, { mode: 0o600 });
  return argsFor(cfg, chatId, path);
}

/** 出过事（额度用完 / 限流 / 鉴权失败）的 API 来源：名字 → 歇到什么时候。歇着的排到最后，全歇着也照样按顺序试 */
const resting = new Map<string, number>();
// ponytail: 固定歇 15 分钟。订阅的限额报错里带了重置时间，要更准再解析它
const REST_MS = 15 * 60_000;
/** 每个来源最近一次跑得怎么样（设置页「API 来源」显示）。只在内存里，重启清零 */
const lastRun = new Map<string, { at: number; ok: boolean; note?: string }>();
export const apiHealth = (name: string) => { const h = lastRun.get(name); return h && { ...h, restingUntil: restingUntil(name) }; };
/** 这个来源歇到什么时候（没出过事 / 已经歇完 = undefined）。设置页「实际生效」要显示 */
export const restingUntil = (name: string): number | undefined => ((resting.get(name) ?? 0) > Date.now() ? resting.get(name) : undefined);
export const inOrder = (apis: Api[]): Api[] => {
  const now = Date.now();
  const tired = (a: Api) => (resting.get(a.name) ?? 0) > now;
  return [...apis.filter((a) => !tired(a)), ...apis.filter(tired)];
};
const WHAT: Record<number, string> = { 401: '鉴权失败', 403: '没权限或额度用完', 429: '限流了', 529: '过载了' };
const what = (status?: number) => (status ? WHAT[status] ?? `报 ${status}` : '连不上');
/**
 * 按 API 来源的顺序跑一次 CC：这个来源额度用完 / 限流 / 鉴权失败，就换下一个接着跑。
 *
 * 什么时候换：claude 打 API 失败会**自己重试 10 次**（401 也试，退避下来好几分钟），有得换就不等它 ——
 * 401 / 403 头一次重试就换，别的（429、5xx、连不上）第二次还不行再换；直接报错结束的（403 额度用完常这样）当场换。
 * 最后一个来源不换，交给 claude 自己重试，报错照常收尾。
 *
 * 换了之后：前一个已经动过手（说过话 / 调过工具）就 `--resume` 它的 session 接着做，没动过就原样重来。
 * 前一个那次的 done 不往外发 —— 这一轮还没完。
 *
 * 飞书图片按执行器传入。Codex 直接用本机的配置和账号，Claude 才按来源轮换。
 */
export async function runOnApis(cfg: Scope, chatId: string, o: Omit<RunOptions, 'claudeArgs' | 'codex'> & { resume?: string; images?: string[] }, run: typeof runAgent = runAgent): Promise<RunResult> {
  const template = resolveChat(cfg, chatId);
  const images = o.images ?? [];
  if (o.resume && sessionAgent(o.resume) !== template.agent) throw new Error('接着问需要选择原会话的执行器');
  if (template.agent === 'acp') {
    return run({ ...o, claudeArgs: [], acp: {
      command: template.acpCommand ?? '', model: template.model, mode: template.acpMode, effort: template.acpEffort, resume: o.resume?.slice('acp:'.length), images,
    } });
  }
  if (template.agent === 'codex') {
    return run({ ...o, claudeArgs: [], codex: {
      model: template.model, ...(template.codexEffort && { effort: template.codexEffort }), ...(template.codexTier && { tier: template.codexTier }),
      sandbox: template.codexSandbox, approval: template.codexApproval, resume: o.resume?.slice('codex:'.length), images,
    } });
  }
  const dirs = [...new Set(images.map((p) => dirname(p)))];
  const args = (api: Api | undefined, resume?: string) =>
    [...claudeArgsFor(cfg, chatId, api), ...dirs.flatMap((d) => ['--add-dir', d]), ...(resume ? ['--resume', resume] : [])];
  const order = inOrder(template.apis);
  if (!order.length) {
    const r = await run({ ...o, claudeArgs: args(undefined, o.resume) });
    if (!o.signal?.aborted) lastRun.set('', { at: Date.now(), ok: r.ok, note: r.apiStatus ? what(r.apiStatus) : undefined });
    return r;
  }

  let { resume, prompt } = o;
  for (let i = 0; ; i++) {
    const api = order[i];
    const next = order[i + 1];
    const ac = new AbortController();
    const relay = () => ac.abort(o.signal?.reason);
    if (o.signal?.aborted) relay(); else o.signal?.addEventListener('abort', relay, { once: true });
    let bad: number | undefined | null = null; // null = 没出事
    let moved = false;
    let session: string | undefined;
    let done: AgentEvent | undefined;
    const r = await run({
      ...o, prompt, signal: ac.signal, claudeArgs: args(api, resume),
      onEvent: (e) => {
        if (e.kind === 'init') session = e.sessionId;
        if (e.kind === 'text' || e.kind === 'tool') moved = true;
        if (e.kind === 'retry' && next && bad === null && (e.status === 401 || e.status === 403 || e.attempt >= 2)) {
          bad = e.status;
          ac.abort();
        }
        if (e.kind === 'done') { done = e; return; }
        o.onEvent?.(e);
      },
    });
    o.signal?.removeEventListener('abort', relay);
    if (bad === null && next && !r.ok && r.apiStatus) bad = r.apiStatus;
    if (bad === null || o.signal?.aborted) {
      // 没 apiStatus 的失败是活儿没干成（超时、被掐），不算来源的毛病
      if (!o.signal?.aborted) lastRun.set(api.name, { at: Date.now(), ok: r.ok || !r.apiStatus, ...(!r.ok && r.apiStatus ? { note: what(r.apiStatus) } : {}) });
      if (done) o.onEvent?.(done);
      return r;
    }
    lastRun.set(api.name, { at: Date.now(), ok: false, note: what(bad) });
    resting.set(api.name, Date.now() + REST_MS);
    const note = `API「${api.name}」${what(bad)}，换「${next.name}」接着跑`;
    log(note);
    o.onEvent?.({ kind: 'thinking', notice: true, text: note });
    if (moved && session) { resume = session; prompt = CONTINUE; }
  }
}

/** 线程指纹：换了模型 / 提示词（ACP 还有启动命令）就新开 —— 提示词只在新会话里带一次 */
export const codexProfile = (t: Resolved) => createHash('sha256')
  .update(JSON.stringify(t.agent === 'acp' ? [t.model, t.prompt.trim(), t.acpCommand] : [t.model, t.prompt.trim()])).digest('hex');

/** 对外的副作用全在这里，测试换成假的 */
export interface Deps {
  runAgent: typeof runAgent;
  replyCard: typeof replyCard;
  updateCard: typeof updateCard;
  deleteMessage: typeof deleteMessage;
  threadIdOf: typeof threadIdOf;
  downloadImage: typeof downloadImage;
  sendText: typeof sendText;
  /** 新发一张卡片（私聊某人 / 发到会话）。定时任务用 */
  sendCard: (to: string, card: unknown) => Promise<string>;
  getMessage: typeof getMessage;
  /** 「再跑一次」取回原消息（身份显式传，两条路共用） */
  fetchMessage: typeof fetchMessage;
  judge: typeof callJudge;
  decisionJudge?: typeof callDecisionApi;
  /** 流式卡片（只有机器人用）。@我 那条路不碰它 */
  kit: Kit;
  /** 话题上下文：两个入口都以**我**的身份读（见 topicMessages），图也是 */
  topic: { list: typeof topicMessages; image: typeof downloadImage };
}
export const REAL: Deps = {
  runAgent, replyCard, updateCard, deleteMessage, threadIdOf, downloadImage, sendText, sendCard, getMessage, fetchMessage, judge: callJudge, kit: kitOf('bot'),
  topic: { list: topicMessages, image: downloadImage },
};

/**
 * @机器人 那条路：发 / 改 / 撤 / 查都以机器人身份（同一条消息必须同一个身份改）。
 * app = 哪个机器人（不填 = 主应用的）。
 * sendText 例外 —— "转给我"、CC 环境变了，都是**我给我自己**发私聊，跟哪条路进来的无关。
 */
export const botDeps = (app?: string): Deps => {
  const as = botAs(app);
  return {
    ...REAL,
    replyCard: (id, card, thread) => replyCard(id, card, thread, as),
    updateCard: (id, card) => updateCard(id, card, as),
    deleteMessage: (id) => deleteMessage(id, as),
    threadIdOf: (id) => threadIdOf(id, as),
    downloadImage: (id, key, out) => downloadImage(id, key, out, as),
    getMessage: (id) => getMessage(id, as),
    fetchMessage: (id, who) => fetchMessage(id, who === 'bot' ? as : who),
    sendCard: (to, card) => sendCard(to, card, as),
    kit: kitOf(as),
  };
};
/** 没 @机器人 的消息（oncall）：读（原消息、截图）用我的身份，机器人没权限读没 @它的；发 / 改卡片还是机器人 */
export const oncallDeps = (app?: string): Deps => ({ ...botDeps(app), downloadImage, getMessage: (id) => getMessage(id) });

/**
 * 判定服务：一道单选题（选项是 Decision 的子集），判消息「要不要回」（judgeFor）、定时任务「结果要不要发」（runSchedule）都走它。
 * 开了 Google Decisions API 优先走它；挂了打大模型接口（自己填的，或 API 来源里的网关按顺序，见 judgeTargets）。
 * 一个都打不了 / 全挂了**按 answer 处理**：多跑 / 多发一次的代价，比悄悄吞掉小。fail 是这时理由里怎么说
 */
export async function decide(
  cfg: Pick<Config, 'decisionApi'>, apis: Api[], prompt: string, input: string,
  j: Pick<Deps, 'judge' | 'decisionJudge'> & { signal?: AbortSignal }, criteria?: Criteria, fail = '按要回处理',
): Promise<Verdict> {
  let err: any;
  j.signal?.throwIfAborted();
  const decision = decisionTarget(cfg.decisionApi);
  if (decision) {
    try {
      return await (j.decisionJudge ?? callDecisionApi)(prompt, input, decision, criteria, j.signal);
    } catch (e: any) {
      j.signal?.throwIfAborted();
      err = e;
      log(`判定打「Google Decisions API」失败: ${e.message}`);
    }
  }
  // 判定直接调 API：自己填的接口，或 API 来源里的网关一个不行换下一个（见 judgeTargets）。一个都打不了就别白打
  const targets = judgeTargets(inOrder(apis), cfg.decisionApi?.llm);
  if (!targets.length) {
    if (err) {
      log(`判定失败，${fail}: ${err.message}`);
      return { decision: 'answer', reason: `判定失败，${fail}（${err.message.slice(0, 80)}）` };
    }
    return {
      decision: 'answer',
      reason: cfg.decisionApi?.on
        ? `Google Decisions API 还没填 API Key，也没有可用的网关，${fail}`
        : `没有能判定的网关（订阅不能直接调 API），${fail}`,
    };
  }
  for (const { name, gw, model } of targets) {
    try {
      return await j.judge(model, prompt, input, gw, criteria, j.signal);
    } catch (e: any) {
      j.signal?.throwIfAborted(); // 用户终止不触发网关回退
      err = e;
      if (name) log(`判定打${name}失败: ${e.message}`);
    }
  }
  log(`判定失败，${fail}: ${err.message}`);
  return { decision: 'answer', reason: `判定失败，${fail}（${err.message.slice(0, 80)}）` };
}

/**
 * 这次跑的 CC 环境跟上次比变了没有（MCP 掉线 / 授权过期 / plugin 被关），变了就打日志 + 私聊我一份。
 * 基线按「模板 + 项目」分开存：MCP 配置跟项目目录（.mcp.json）和模板的额外参数走，混在一起比会误报。
 * 第一次跑没有基线，只报现在坏着的。同步执行（在 onEvent 里），所以并发的两次跑不会抢着写基线。
 */
export function checkHealth(cfg: Scope, db: Db, chatId: string, project: string, e: AgentEvent, jobId: string, send: Deps['sendText']): void {
  if (e.kind !== 'init') return;
  if (sessionAgent(e.sessionId) !== 'claude') {
    db.setMeta('cwd:' + e.sessionId, expandProject(project));
    db.setMeta('profile:' + e.sessionId, codexProfile(resolveChat(cfg, chatId)));
    return;
  }
  const cur = healthOf(e);
  if (!cur) return;
  const template = resolveChat(cfg, chatId).template;
  const key = `health:${template}:${project}`;
  const prev = db.meta<Health>(key);
  const lines = healthDiff(prev, cur);
  db.setMeta(key, withPending(prev, cur));
  if (!lines.length) return;
  for (const l of lines) log(`health ${l}`);
  const text = [`lark-cc-router：CC 环境有变化`, `模板「${template}」 · ${project}`, ...lines, `（发现于 ${jobId}）`].join('\n');
  // 还没登录飞书（桌面版向导没走完就先试跑）：不知道发给谁，上面的日志就够了
  if (cfg.me) send(cfg.me, text).catch((err: any) => log(`健康通知没发出去: ${err.message}`));
}

/**
 * 把"这次跑的是哪个 session"记下来，下次有人接着问就 `--resume` 它，不用从零重查。
 * **卡片一开出来就记**（不等跑完）：跑的时候话题里来了追问，也要对得上这个 session 去接棒。
 *
 * **记两个锚点**（查的时候见 anchorOf）：
 *   - **卡片自己的 message_id** —— 引用回复的 `reply_to` 指向它。私聊没有话题，
 *     这是唯一的锚点（群里引用这张卡片也走这条）。不依赖飞书，直接记。
 *   - **话题 id** —— 群里在那个话题下接着 @我。得反过来问飞书：发/回消息的接口只回
 *     message_id，**只有 mget 才带 thread_id**。
 *
 * 话题那步失败不该毁掉这次回复 —— 卡片锚点已经记上了，最多是群里的追问从零重查，
 * 所以只记一行日志。
 */
export async function rememberThread(db: Db, stream: Pick<CardStream, 'cardId' | 'session'>, threadIdOf: Deps['threadIdOf']): Promise<void> {
  const cardId = stream.cardId;
  const session = stream.session;
  if (!cardId || !session) return;
  db.setSession(cardId, session);
  try {
    const threadId = await threadIdOf(cardId);
    if (threadId) db.setSession(threadId, session);
    log(`${threadId ? `话题 ${threadId}` : `卡片 ${cardId}`} → session ${session.slice(0, 8)}`);
  } catch (e: any) {
    log(`记话题失败（不影响这次回复，卡片锚点已记）: ${e.message}`);
  }
}
