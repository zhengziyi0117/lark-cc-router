import type { ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { botAs, fetchMessage, replyCard, sendCard, threadIdOf } from './lark.ts';
import { snapshot, broadcast, finishJob, markSeen, resending, type Job } from './bus.ts';
import { CardBuilder, buildCard, liveCards, type CardStatus } from './card.ts';
import type { Handled, HistoryFilter } from './db.ts';
import type { Dbs } from './web.ts';
import { canResume, sameThreadProfile, sessionScope, runTest, rerunMessage, judgeFor, stopJob, log, rememberThread } from './pipeline.ts';
import { DECISION_CN } from './judge.ts';
import type { Pool } from './store.ts';
import { expandProject, resolveChat, scopeOf, type Config, type ModeName, type Scope } from './config.ts';

export function json(res: ServerResponse, code: number, data: unknown): void {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

const modes = ['user', 'bot'] as const;

/** 同一条作业以实时状态为准，历史只发索引。 */
export function withHistory(db: Dbs) {
  const jobs = snapshot();
  const live = new Set(jobs.map((j) => (j.mode || 'user') + ':' + j.id));
  const index = modes.flatMap((mode) => db[mode].jobIndex()
    .filter((r) => !live.has(mode + ':' + r.id)).map((r) => ({ ...r, mode, stub: true })));
  return { jobs, index };
}

export function jobPage(body: any, res: ServerResponse, db: Dbs): void {
  const { q, ids } = body ?? {};
  if (typeof q === 'string' && q.trim() && q.length <= 500 && ids === undefined) {
    const word = q.trim().toLowerCase();
    return json(res, 200, { hits: modes.flatMap((m) => db[m].searchJobIds(word).map((id) => m + ':' + id)) });
  }
  if (q !== undefined || !Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some((id) => typeof id !== 'string' || !/^(user|bot):.+$/.test(id))) {
    return json(res, 400, { error: '请提供搜索词或 1 到 100 个作业 ID' });
  }
  const jobs = modes.flatMap((mode) => {
    const keys = ids.filter((id) => id.startsWith(mode + ':')).map((id) => id.slice(mode.length + 1));
    return keys.length ? db[mode].jobsById(keys).map((h) => jobFromRow(h, mode)) : [];
  });
  json(res, 200, { jobs });
}

/** 库里的一行 → 作业。旧版本没有配置快照，不能按现在的模板反推 */
function jobFromRow(h: Handled, mode: ModeName): Job {
  // 定时任务跑的（见 runSchedule）：跟试跑一样没有原会话可回
  const cron = h.msgId.startsWith('cron-') ? h.who : undefined;
  return {
    id: h.msgId, chatId: h.chatId, who: h.who, q: h.q, project: h.profile?.project ?? '', profile: h.profile, trace: h.trace, mode, ...(cron && { test: true, cron }),
    status: h.status, answer: h.answer, error: h.error,
    events: [], startedAt: h.startedAt, endedAt: h.endedAt, session: h.session, reason: h.reason, judgeMeta: h.judgeMeta,
    posted: h.posted ?? (h.status === 'done' && !h.sendError), sendError: h.sendError, ctx: h.ctx, out: h.out, seen: h.seen, oncall: h.oncall, bot: h.bot,
  };
}

/* ---------- 卡片预览 ---------- */

/** 把作业的事件流重新折成卡片 —— 跟群里真实发的走同一个 buildCard，预览不会漂移 */
export function cardForJob(job: Job, status: CardStatus): unknown {
  let b = liveCards.get(job);
  if (!b) {
    b = new CardBuilder();
    for (const ev of job.events) b.push(ev);
  }
  return buildCard({
    who: job.cron ? `定时 · ${job.who}` : job.who, q: job.q, status,   // 跟定时任务第一次发的那张一个标题
    // 重启后从库里读回来的作业没有事件，session 只剩 job 上那个
    text: b.text.trim() ? b.text : job.answer ?? '', process: b.process, tools: b.tools, session: b.session || job.session, notice: b.notice,
    ms: b.ms ?? (job.endedAt && job.endedAt - job.startedAt), ctx: b.usage.ctx || job.ctx, out: b.usage.out || job.out,
    bare: !!job.cron,   // 定时任务只放正文，跟第一次发的一样
  });
}

export function card(url: URL, res: ServerResponse, db: Dbs): void {
  const id = decodeURIComponent(url.pathname.slice('/api/card/'.length));
  const mode = url.searchParams.get('mode');
  const live = snapshot().find((j) => j.id === id && (!mode || (j.mode || 'user') === mode));
  const past = live ? undefined : modes.filter((m) => !mode || m === mode)
    .map((m) => { const h = db[m].get(id); return h && jobFromRow(h, m); })
    .find(Boolean);
  const job = live ?? past;
  if (!job) return void json(res, 404, { error: '没有这个作业' });

  const status = job.status as CardStatus;
  // 没开过话题的作业，卡片只是"攒着的样子"，群里其实什么都没有
  const posted = !!job.posted;
  json(res, 200, { card: cardForJob(job, status), status, live: !!live, posted, events: job.events.length });
}

/* ---------- 试跑 ---------- */

/** 试跑可以指定模板（设置里「用这个模板试跑」）：只这一次当这个会话绑了它，不改配置 */
function trialScope(cfg: Config, body: any, chatId: string): Scope {
  const sc = scopeOf(cfg, body?.mode === 'bot' ? 'bot' : 'user');
  const t = typeof body?.template === 'string' ? body.template : '';
  return t && cfg.templates[t] ? { ...sc, chats: { ...sc.chats, [chatId]: t } } : sc;
}

export function run(body: any, res: ServerResponse, cfg: Config, pool: Pool, db: Dbs): void {
  const prompt = String(body?.prompt ?? '').trim();
  const chatId = String(body?.chatId ?? '').trim();
  // 从作业接着问时沿用它的入口，避免同一会话在两个入口绑了不同执行器。
  const mode = body?.mode === 'bot' ? 'bot' : 'user';
  const resume = String(body?.resume ?? '').trim();
  // 接着问：那次是定时任务单独指定模板跑的，就还用它（见 sessionScope）。页面上显式选了模板的以页面为准
  const sc = body?.template ? trialScope(cfg, body, chatId) : sessionScope(trialScope(cfg, body, chatId), db[mode], resume, chatId);
  const template = resolveChat(sc, chatId);
  const project = String(body?.project ?? '').trim() || template.project;
  if (resume && !canResume(db[mode], resume, template.agent, project)) {
    return void json(res, 400, { error: '接着问需要选择原会话的执行器和项目' });
  }
  if (resume && !sameThreadProfile(db[mode], resume, template)) {
    return void json(res, 400, { error: '原 Codex 线程的模型或模板指令与当前配置不匹配，请用「试跑」新开一次' });
  }
  if (!prompt) return void json(res, 400, { error: '先写一句要问的话' });
  if (!project) return void json(res, 400, { error: '这个会话的模板没配项目，去「模板」里填上' });
  if (!existsSync(expandProject(project))) return void json(res, 400, { error: `项目路径不存在：${project}` });
  // 同一个 session 起两个进程一起 resume，两边会各写各的、互相看不见
  if (resume && snapshot().some((j) => j.status === 'running' && j.session === resume)) return void json(res, 409, { error: '这个 session 还在跑，等它跑完或者先终止' });
  // 网页上接着问、卡片回到飞书原消息底下（见 runTest）
  const replyTo = String(body?.replyTo ?? '');
  if (replyTo && !/^om_[\w-]+$/.test(replyTo)) return void json(res, 400, { error: '只有飞书里来的作业能回原会话' });

  if (replyTo) {
    const origin = db[mode].get(replyTo);
    if (!origin || origin.chatId !== chatId || !resume || origin.session !== resume) {
      return void json(res, 400, { error: '原消息与会话不匹配，不能回复到飞书' });
    }
  }
  json(res, 200, { id: runTest(sc, pool, db[mode], { chatId, project, prompt, resume: resume || undefined, mode, replyTo: replyTo || undefined }) });
}

/** 真消息的「再跑一次」：回原会话、用原身份重新处理（见 rerunMessage）。试跑的没有原会话，还是走 /api/run */
export async function rerun(body: any, res: ServerResponse, cfg: Config, pool: Pool, db: Dbs): Promise<void> {
  const id = String(body?.id ?? '');
  const mode: ModeName = body?.mode === 'bot' ? 'bot' : 'user';
  if (!/^om_[\w-]+$/.test(id)) return void json(res, 400, { error: '只有飞书里来的作业能回原会话重跑' });
  try {
    await rerunMessage(cfg, pool, db[mode], id, mode);
    json(res, 200, { ok: true });
  } catch (e: any) {
    json(res, 409, { error: e.message });
  }
}

/**
 * 「重发到飞书」：CC 跑完了，只是卡片没发出去 / 收尾那帧没改上。不重跑，把结论重新发成一张新卡片 ——
 * 飞书来的回到原会话（原身份），试跑的发给自己。发出去了这条才算成功
 */
export async function resend(body: any, res: ServerResponse, cfg: Config, db: Dbs): Promise<void> {
  const id = String(body?.id ?? '');
  const mode: ModeName = body?.mode === 'bot' ? 'bot' : 'user';
  const live = snapshot().find((j) => j.id === id);
  if (live?.mode && live.mode !== mode) return void json(res, 409, { error: '作业入口不匹配' });
  const row = live ? undefined : db[mode].get(id);
  const job = live ?? (row && jobFromRow(row, mode));
  if (!job) return void json(res, 404, { error: '找不到这条作业' });
  if (job.status === 'running' || resending.has(id)) return void json(res, 409, { error: '正在处理，不能重复发送' });
  if (!job.sendError || !job.answer || job.quiet) return void json(res, 409, { error: '没有待补发的结论' });
  const original = job.test ? job.replyTo : id;
  if (job.reply && !original) return void json(res, 409, { error: '缺少原消息，无法重发' });
  const as = mode === 'bot' && (original || job.cron) ? botAs(job.bot) : 'user';
  const error = job.error?.startsWith('飞书卡片') ? undefined : job.error;
  const status = error ? 'failed' : 'done';
  const card = cardForJob(job, status);
  resending.add(id);
  try {
    let cardId: string;
    try {
      if (original) {
        if (!/^om_[\w-]+$/.test(original)) throw new Error('消息 id 不对');
        const m = await fetchMessage(original, job.oncall ? 'user' : as);
        if (!m || m.chat_id !== job.chatId) throw new Error('原消息取不到或会话不匹配');
        cardId = await replyCard(original, card, m.chat_type !== 'p2p', as);
      } else {
        const to = (job.cron && job.chatId) || cfg.me;
        if (!to) throw new Error('飞书还没登录（lark-cli），认不出你是谁');
        cardId = await sendCard(to, card, as);
      }
      if (!cardId) throw new Error('飞书没有返回消息 id');
    } catch (e: any) {
      return void json(res, 502, { error: '还是没发出去：' + e.message });
    }
    if (!job.test || job.cron) db[mode].delivered(id, cardId, error);
    const patch: Partial<Job> = { status, error, sendError: undefined, posted: true };
    if (live) finishJob(id, patch);
    else { const { events, ...meta } = { ...job, ...patch }; broadcast({ type: 'job', job: meta }); }
    log('web 重发 ' + id);
    if (original || job.cron) await rememberThread(db[mode], { cardId, session: job.session }, (mid) => threadIdOf(mid, as));
    json(res, 200, { ok: true });
  } finally {
    resending.delete(id);
  }
}

/** 失败的看过了：内存里的（开着的页面跟着减计数）和库里的（重启后还算看过）都记上。试跑不落库，只记内存 */
export function see(body: any, res: ServerResponse, db: Dbs): void {
  const id = String(body?.id ?? '');
  if (!id) return void json(res, 400, { error: '缺 id' });
  const mode = body.mode;
  if (mode !== undefined && !modes.includes(mode)) return void json(res, 400, { error: '作业入口不对' });
  markSeen(id, mode);
  for (const m of modes) if (!mode || mode === m) db[m].see(id);
  json(res, 200, { ok: true });
}

export function stop(body: any, res: ServerResponse): void {
  const id = String(body?.id ?? '');
  if (!stopJob(id)) return void json(res, 409, { error: '作业已经结束或正在停止' });
  log(`web 终止 ${id}`);
  json(res, 200, { ok: true });
}

/**
 * 只看判定：这句话丢进这个会话会被判成什么。调提示词时用，不起 CC、不发飞书。
 * 当成"新问题"判（不是追问）；@ 只算 @ 了我。
 */
export async function judge(body: any, res: ServerResponse, cfg: Config): Promise<void> {
  const prompt = String(body?.prompt ?? '').trim();
  const chatId = String(body?.chatId ?? '').trim();
  if (!prompt) return void json(res, 400, { error: '先写一句要问的话' });
  const m = {
    message_id: 'judge-preview', chat_id: chatId, message_position: '', content: prompt,
    chat_type: body?.p2p === true ? 'p2p' : 'group',
    sender: { id: 'ou_preview', name: '试跑', sender_type: 'user' }, mentions: [{ id: cfg.me }],
  };
  const v = await judgeFor(trialScope(cfg, body, chatId), m, false);
  if (!v) return void json(res, 200, { none: true });
  json(res, 200, { decision: v.decision, label: DECISION_CN[v.decision], reason: v.reason, meta: v.meta });
}

// 跟 SQLite localtime 取同一个日界。按日历加减，夏令时切换日并不总是 24 小时。
function localDay(d: Date) {
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}
function reportRange(p: URLSearchParams) {
  const unit = p.get('unit') ?? 'job';
  if (unit !== 'session' && unit !== 'job') return { error: '统计口径不对' };
  const now = new Date(), y = now.getFullYear(), m = now.getMonth(), d = now.getDate();
  const year = p.has('year') ? Number(p.get('year')) : undefined;
  if (year !== undefined && (!Number.isInteger(year) || year < 1970 || year > y)) return { error: '年份不对' };
  const start = year ? new Date(year, 0, 1) : new Date(y, m, d - 364);
  const end = year && year < y ? new Date(year + 1, 0, 1) : new Date(y, m, d + 1);
  return { y, start, end, unit };
}

export function stats(p: URLSearchParams, res: ServerResponse, db: Dbs) {
  const range = reportRange(p);
  if (range.error !== undefined) return json(res, 400, range);
  const { y, start, end, unit } = range;
  const rows = modes.flatMap((mode) => db[mode].activity(+start, +end, unit === 'session').map((r) => ({ mode, ...r })));
  const firstYear = Math.max(1970, Math.min(y, ...modes.map((m) => db[m].firstYear() ?? y)));
  json(res, 200, { firstYear, first: localDay(start), last: localDay(new Date(+end - 1)), year: y, unit, rows });
}

/** 每个入口分别翻页，合并两边最近的 25 条。按日查作业，或直接查某次定时任务的历史。 */
export function history(p: URLSearchParams, res: ServerResponse, db: Dbs) {
  const day = p.get('day'), schedule = p.get('schedule'), mode = p.get('mode'), kind = p.get('kind');
  const range = reportRange(p);
  if (range.error !== undefined) return json(res, 400, range);
  const f: HistoryFilter = { from: 0, to: Number.MAX_SAFE_INTEGER };
  if (day) {
    const start = new Date(day + 'T00:00:00');
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || localDay(start) !== day) return json(res, 400, { error: '日期不对' });
    f.from = +start;
    f.to = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1).getTime();
    if (range.unit === 'session') f.sessionRange = { from: +range.start, to: +range.end };
  } else if (!schedule) return json(res, 400, { error: '请选择日期或定时任务' });
  if (schedule) f.schedule = schedule;
  if (p.has('chat')) f.chat = p.get('chat')!;
  if (p.has('template')) f.template = p.get('template')!;
  if (kind) f.kind = kind;
  const offsets = { user: Number(p.get('user')), bot: Number(p.get('bot')) };
  if ((mode && !modes.some((m) => m === mode)) || (kind && kind !== 'cron' && kind !== 'message') ||
    Object.values(offsets).some((n) => !Number.isSafeInteger(n) || n < 0)) return json(res, 400, { error: '筛选或翻页参数不对' });
  const rows = modes.flatMap((m) => mode && mode !== m ? [] : db[m].history(f, 26, offsets[m])
    .map((h) => ({ ...jobFromRow(h, m), summary: h.summary })))
    .sort((a, b) => b.startedAt - a.startedAt);
  const jobs = rows.slice(0, 25);
  for (const j of jobs) offsets[j.mode!]++;
  json(res, 200, { jobs, next: rows.length > jobs.length ? offsets : null });
}
