import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mainApp } from './lark.ts';
import type { Criteria } from './judge.ts';
import { Usage } from './agent.ts';
import type { Pool } from './store.ts';
import { startJob, pushEvent, finishJob, markPosted, setReason, advance } from './bus.ts';
import { CardBuilder, CardStream, buildCard, liveCards, thinkingCard } from './card.ts';
import type { Db } from './db.ts';
import { promptFor, resolveChat, scopeOf, type Config, type ModeName, type Schedule, type Scope } from './config.ts';
import { REAL, botDeps, checkHealth, decide, log, profileOf, rememberThread, runOnApis, type Deps } from './job-runtime.ts';

/** 被掐的原因：写进卡片的那句说明 + 库里的 error */
export interface Stop { note: string; error: string }

export const STOPPED_WEB: Stop = { note: '（已手动停止）', error: '后台终止' };

/**
 * 试跑不在 running 里（没有群消息、不接棒），单独记：开关 + 跑完的信号。
 * 停机要掐它、等它把卡片收成「已中断」—— 以前没管，只剩试跑在跑时一按 Ctrl+C 进程当场退出，卡片停在「处理中」
 */
export const backgroundTasks = new Map<string, { ac: AbortController; settled: Promise<void> }>();

function registerTask(id: string) {
  const ac = new AbortController();
  const done = Promise.withResolvers<void>();
  backgroundTasks.set(id, { ac, settled: done.promise });
  const stop = (): Stop => ac.signal.reason ?? STOPPED_WEB;
  const settle = () => { backgroundTasks.delete(id); done.resolve(); };
  return { ac, stop, settle };
}

/**
 * 从 web UI 手动试跑一次：不落库、不占水位。卡片以我的身份**发给我自己**（不进群），
 * 发卡片、改卡片这条 lark-cli 的路真走一遍 —— 没登录、缺权限、证书不认，试跑当场报出来，
 * 不用等别人 @ 了没反应再去翻日志。
 * 用来预览"这句话丢进这个群会跑出什么"，不用真去群里 @自己 刷屏。
 * 带 `resume` 就在那次 session 上接着问（`claude -p --resume`），不用从零重查：
 * 带 `replyTo` 就以原入口的身份回到飞书原话题，不带就一张卡片都不发（quiet），只在网页上看。
 * 立刻返回作业 id，CC 在后台跑，进度照常进 SSE。
 */
export function runTest(
  cfg: Scope,
  pool: Pool,
  db: Db,
  o: { chatId: string; project: string; prompt: string; resume?: string; mode?: ModeName; replyTo?: string },
  deps: Deps = o.mode === 'bot' && o.replyTo ? botDeps(db.get(o.replyTo)?.bot) : REAL,
): string {
  const id = `test-${randomUUID()}`;
  const template = resolveChat(cfg, o.chatId);
  const profile = profileOf({ ...template, project: o.project || template.project });
  const project = profile.project;
  const who = o.resume ? '网页追问' : '试跑';
  const quiet = !!o.resume && !o.replyTo;
  const original = o.replyTo ? db.get(o.replyTo) : undefined;
  const { ac, stop, settle } = registerTask(id);
  const job = startJob({ id, chatId: o.chatId, who, q: o.prompt, project, profile, test: true, mode: o.mode, session: o.resume,
    reply: !!o.replyTo, replyTo: o.replyTo, bot: original?.bot, oncall: original?.oncall, quiet });
  log(`test ${id}: ${o.prompt.slice(0, 60)} @ ${project}${o.resume ? ` (resume ${o.resume.slice(0, 8)})` : ''}`);
  // 网页上接着问、要回飞书：以原入口的身份回在原消息底下（群里进原话题，私聊是引用），跟「重发到飞书」一个走法。
  // 试跑发给我自己，以我的身份发、也以我的身份改（发和改换了身份，飞书不让改）
  const stream = quiet ? undefined : new CardStream(async () => {
    if (o.replyTo) {
      const m = await deps.fetchMessage(o.replyTo, original?.oncall ? 'user' : o.mode ?? 'user');
      if (!m) throw new Error('原消息取不到了：被撤回了，或者没权限');
      if (ac.signal.aborted) throw new Error(stop().error);
      return deps.replyCard(o.replyTo, thinkingCard(who, o.prompt), m.chat_type !== 'p2p');
    }
    if (!cfg.me) throw new Error('飞书还没登录（lark-cli），认不出你是谁');
    return deps.sendCard(cfg.me, thinkingCard(who, o.prompt));
  }, who, o.prompt, deps.updateCard);
  if (stream) liveCards.set(job, stream.builder);
  void (async () => {
    advance(id, 'queued');
    const acquired = await pool.acquire(ac.signal);
    let text = '';
    let error: string | undefined;
    try {
      if (!acquired || ac.signal.aborted) return finishJob(id, { status: 'failed', error: stop().error });
      advance(id, 'running');
      // 一开跑就发卡片，不等模型开口。出错留到下面 await 的时候报，这里先挂上处理，别成了未处理的 rejection
      const opened = stream?.open();
      opened?.then(() => { if (stream?.opened) markPosted(id); }, () => {});
      try {
        let ok: boolean, why: string | undefined;
        ({ text, ok, error: why } = await runOnApis(cfg, o.chatId, {
          signal: ac.signal,
          project,
          prompt: o.prompt,
          resume: o.resume,
          systemPrompt: promptFor(cfg, o.chatId),
          onEvent: (e) => { checkHealth(cfg, db, o.chatId, project, e, id, deps.sendText); pushEvent(id, e); stream?.push(e); },
        }, deps.runAgent));
        if (ac.signal.aborted) error = stop().error;
        else if (!ok) error = why ? `agent 非正常结束：${why}` : 'agent 非正常结束';
      } catch (e: any) {
        log(`test failed ${id}: ${e.message}`);
        pushEvent(id, { kind: 'done', ok: false, text: '' });
        error = e.message;
      }
      // 卡片发没发出去、改没改上，都算进这次试跑的结果 —— 试跑就是来验这条路的
      let sendError: string | undefined;
      if (stream) try {
        advance(id, 'sending');
        await opened;
        if (!stream.opened) throw new Error('飞书没有返回消息 ID');
        await stream.finish(ac.signal.aborted ? stop().note : text, !error);
        if (stream.error) throw new Error(`发出去了，但没改上：${stream.error}`);
        // 回到飞书的那张卡片也记成这个 session 的锚点：群里在话题里、私聊引用它接着问，都接得上
        if (o.replyTo) await rememberThread(db, stream, deps.threadIdOf);
      } catch (e: any) {
        log(`test card failed ${id}: ${e.message}`);
        sendError = e.message;
        error ??= `飞书卡片：${e.message}`;
      }
      finishJob(id, error ? { status: 'failed', answer: text, error, sendError } : { status: 'done', answer: text });
    } finally {
      if (acquired) pool.release();
      settle();
    }
  })();

  return id;
}

/** 定时任务跑完后，根据任务名和结果判断要不要发卡。 */
export const NOTIFY_CRITERIA: Criteria = {
  answer: '结果里有需要人看的内容：异常、报错、风险、指标不对、要人跟进的事；或者任务本来就是要一份报告 / 汇总 / 清单',
  skip: '任务是检查有没有问题，结果是一切正常、没发现需要人关注的',
};
export const NOTIFY_PROMPT = '下面是一个定时任务和它跑出来的结果，判断要不要把结果发出来给人看：有问题、或者任务本来就是要人看结果的就发；只是检查一下、结果一切正常的就不发。拿不准就发。';

/** 在跑的定时任务（按名字）。上一次还没跑完（巡检比间隔还久）就跳过这次，别越堆越多 */
const scheduled = new Set<string>();

/**
 * 跑一次定时任务：指令只在模板里配置，卡片发进它所属的会话（没有就发给我自己），
 * 以谁的身份看 mode：我本人走 REAL、记 history.db；机器人走 botDeps、记 bot.db —— 跟两个入口各自的作业一样，
 * 群里在那张卡片的话题里追问（@我 / @机器人）能接上这个 session。
 *
 * 卡片**跑完才发**，一次发最终那张：定时任务是一份报告，不是在回谁的话，没必要先开一张「处理中」再一路刷。
 * 判定打不到 / 跑挂了照发。停机、手动终止、模板指令还没配的不发。
 * db 由调用方按 mode 给（见 app.ts）。重启后后台还看得到。立刻返回作业 id；上一次还没跑完返回 undefined
 */
export function runSchedule(cfg: Config, pool: Pool, db: Db, s: Schedule, fixed?: Deps): string | undefined {
  if (scheduled.has(s.name)) { log(`定时「${s.name}」上一次还没跑完，这次跳过`); return undefined; }
  const id = `cron-${randomUUID()}`;
  const mode: ModeName = s.mode ?? 'user';
  const chatId = s.chatId ?? '';
  // 发给自己的 open_id 属于主应用，其他应用不能用。
  const sender = chatId ? s.app ?? cfg.bot.apps?.[chatId] : undefined;
  const app = mode === 'bot' ? sender ?? mainApp() : undefined;
  const deps = fixed ?? (mode === 'bot' ? botDeps(app) : REAL);
  // 这个入口的配置，只这一次当这个会话绑了任务选的模板（跟试跑指定模板一个做法）
  const base = scopeOf(cfg, mode);
  const sc: Scope = { ...base, chats: { ...base.chats, [chatId]: s.template } };
  const template = sc.templates[s.template] && resolveChat(sc, chatId);
  const profile = template && profileOf(template);
  const project = profile?.project ?? '';
  const systemPrompt = template?.prompt.trim() ?? '';
  const missingPrompt = template && !systemPrompt;
  // 模板指令只作为系统提示词传一次，不复制到历史、飞书卡片或判定接口。
  const prompt = `执行定时任务「${s.name}」`;
  const title = `定时 · ${s.name}`;
  if (!db.claim({ msgId: id, chatId, who: s.name, q: prompt, bot: app, profile })) {
    log(`定时「${s.name}」作业 ID 已存在，跳过 ${id}`);
    return undefined;
  }
  scheduled.add(s.name);
  const { ac, stop, settle } = registerTask(id);
  startJob({ id, chatId, who: s.name, q: prompt, project, profile, test: true, mode, cron: s.name, bot: app });
  log(`定时「${s.name}」${id} @ ${project || '（没配项目）'}`);
  // 事件攒在这儿，跑完拼成卡片一次发出去（跟 web 上「重发到飞书」拼的是同一个 buildCard）
  const b = new CardBuilder();

  void (async () => {
    let text = '', error: string | undefined, sendError: string | undefined, session: string | undefined, cardId: string | undefined;
    let skipped = false;
    try {
      // 模板被删了：resolveChat 会悄悄落到默认模板，巡检拿错的执行器 / 权限跑 —— 不如直接报出来
      if (!profile) throw new Error(`模板「${s.template}」没了，去这个定时任务的「编辑」里重新选`);
      if (missingPrompt) throw new Error(`模板「${s.template}」没填提示词，请先在模板里写好任务指令`);
      if (!project) throw new Error(`模板「${s.template}」没配项目`);
      if (!existsSync(project)) throw new Error(`项目路径不存在：${project}`);
      advance(id, 'queued');
      if (!await pool.acquire(ac.signal)) throw new Error(stop().error);
      try {
        if (ac.signal.aborted) throw new Error(stop().error);
        advance(id, 'running');
        const usage = new Usage();
        let ok: boolean, why: string | undefined;
        ({ text, ok, error: why } = await runOnApis(sc, chatId, {
          signal: ac.signal, project, prompt, systemPrompt,
          onEvent: (e) => {
            checkHealth(sc, db, chatId, project, e, id, deps.sendText);
            if (e.kind === 'init') {
              session = e.sessionId;
              db.setJobSession(id, e.sessionId);
              db.setMeta('tpl:' + e.sessionId, s.template);   // 追问时用回这个模板（见 sessionScope）
            }
            if (usage.add(e)) db.setUsage(id, usage.ctx, usage.out);
            pushEvent(id, e);
            b.push(e);
          },
        }, deps.runAgent));
        if (ac.signal.aborted) error = stop().error;
        else if (!ok) error = why ? `agent 非正常结束：${why}` : 'agent 非正常结束';
      } finally {
        pool.release();
      }
      if (!error) {
        advance(id, 'judging');
        const input = `任务：${s.name}\n\n跑出来的结果：\n${text.slice(0, 4000)}`;
        const cancelled = new Promise<void>((resolve) => ac.signal.addEventListener('abort', () => resolve(), { once: true }));
        const v = await Promise.race([
          decide(sc, template.apis, NOTIFY_PROMPT, input, { ...deps, signal: ac.signal }, NOTIFY_CRITERIA, '按要发处理'),
          cancelled,
        ]);
        if (!v || ac.signal.aborted) throw new Error(stop().error);
        const reason = `${v.decision === 'skip' ? '不用发' : '要发'}：${v.reason}`;
        db.setReason(id, reason, v.meta);
        setReason(id, reason, v.meta);
        skipped = v.decision === 'skip';
      }
    } catch (e: any) {
      error = ac.signal.aborted ? stop().error : e.message;
      log(`定时「${s.name}」失败 ${id}: ${error}`);
      pushEvent(id, { kind: 'done', ok: false, text: '' });
    }
    if (ac.signal.aborted) error = stop().error;
    else if (!skipped && !missingPrompt) {
      try {
        advance(id, 'sending');
        if (!chatId && !sc.me) throw new Error('飞书还没登录（lark-cli），认不出你是谁');
        if (!b.text.trim()) b.text = text || (error ? `_${error}_` : '');
        cardId = await deps.sendCard(chatId || sc.me, buildCard({
          who: title, q: prompt, status: error ? 'failed' : 'done',
          text: b.text, process: '', tools: 0, session: b.session, bare: true,
        }));
        if (!cardId) throw new Error('飞书没有返回消息 ID');
        db.setCard(id, cardId);
        markPosted(id);
      } catch (e: any) {
        log(`定时「${s.name}」卡片失败 ${id}: ${e.message}`);
        sendError = e.message;
      }
    }
    const status = error || sendError ? 'failed' : skipped ? 'skipped' : 'done';
    db.settle(id, status, text, error, session, sendError);
    finishJob(id, { status, answer: text, error: error ?? (sendError && `飞书卡片：${sendError}`), sendError });
    // 定时任务发出的已经是最终卡。先收尾，避免查话题时重启被当作遗留的处理中卡片。
    if (cardId) await rememberThread(db, { cardId, session: b.session }, deps.threadIdOf);
  })().finally(() => {
    scheduled.delete(s.name);
    settle();
  });

  return id;
}
