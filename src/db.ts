import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DecisionMeta } from './judge.ts';
import type { JobProfile, Trace } from './bus.ts';

export interface Handled {
  msgId: string;
  chatId: string;
  who: string;
  q: string;
  status: 'running' | 'done' | 'skipped' | 'failed';
  answer?: string;
  error?: string;
  startedAt: number;
  endedAt?: number;
  /** 这次跑的 CC session。web UI 上历史作业的「接着问」靠它 —— 逐条事件重启就没了，这个得落盘 */
  session?: string;
  /** 判定的结论 + 理由（"不用回：MR 通知"）。没配判定的模板没有 */
  reason?: string;
  /** Google Decisions API 多维判定的结构化结果（概率分布、紧急度、注入风险等） */
  judgeMeta?: DecisionMeta;
  /** 飞书卡片没发出去 / 没改上（见 bus 的 Job.sendError） */
  sendError?: string;
  /** 用量（token）：最后一次调模型时的上下文、一共输出了多少。跑着就在写，见 agent 的 Usage */
  ctx?: number;
  out?: number;
  /** 失败的在 web UI 上看过了：不再算进红色计数、不进「没看的失败」筛选 */
  seen?: boolean;
  /** oncall 群里新开的话题，没 @ 机器人、它自动接的 */
  oncall?: boolean;
  /** 哪个机器人接的（appId）。只有 bot.db 有；只有一个机器人那会儿的老记录是空的 = 主应用的 */
  bot?: string;
  profile?: JobProfile;
  trace?: Trace;
  posted?: boolean;
}

export interface HistoryFilter {
  from: number;
  to: number;
  sessionRange?: { from: number; to: number };
  chat?: string;
  template?: string;
  kind?: string;
  schedule?: string;
}

type HistoryRow = Handled & {
  summary?: { jobs: number; status: Handled['status']; undelivered: boolean; output: number };
};

const templateName = "coalesce(json_extract(profile, '$.template'), '')";
const scheduled = "msg_id GLOB 'cron-*'";

// 先在整个统计区间内合并，再按首问筛日期和模板。明细保留首问原文，末次状态单独返回。
const sessionJoin = `JOIN (
  SELECT rowid AS first_id, row_number() OVER w AS turn, count(*) OVER w AS jobs,
    last_value(status) OVER w AS last_status, last_value(send_error IS NOT NULL) OVER w AS undelivered,
    sum(coalesce(out_tokens, 0)) OVER w AS output
  FROM handled WHERE started_at >= ? AND started_at < ?
  WINDOW w AS (
    PARTITION BY chat_id, CASE WHEN ${scheduled} OR coalesce(session_id, '') = ''
      THEN 'm:' || msg_id ELSE 's:' || session_id END
    ORDER BY started_at, rowid ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
  )
) s ON s.first_id = h.rowid AND s.turn = 1`;

/**
 * 处理过的消息的落盘记录。两个用处：
 *   1. 去重 —— 搜索带重叠窗口，同一条每轮都会被捞回来，这张表是唯一的依据
 *   2. 历史 —— 重启后 web UI 还能看到以前回过什么
 * node:sqlite 是 Node 自带的，不用装依赖。
 *
 * **两个入口各一个库**（@我 是 history.db，@机器人 是 bot.db）：话题 → session 的锚点、去重、
 * 历史各管各的 —— 机器人的卡片和我的卡片是两条消息，混在一张表里只会互相认错。
 */
/** 上一轮进程没收尾就没了的作业里、卡片已经发出去的那些（见 Db.orphans） */
export interface Orphan { msgId: string; who: string; q: string; session?: string; card: string; entity?: string; bot?: string }

export class Db {
  private readonly db: DatabaseSync;
  /**
   * 上一轮进程死在半路（kill、崩溃、关终端、连按两下 Ctrl+C —— 没走 drain）、卡片还停在「处理中」的作业。
   * 开库时取一次，pipeline 的 closeOrphans 拿去把卡片补成「已中断」
   */
  readonly orphans: Orphan[];

  constructor(dir: string, file = 'history.db') {
    mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(join(dir, file));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS handled (
        msg_id     TEXT PRIMARY KEY,
        chat_id    TEXT NOT NULL,
        who        TEXT NOT NULL,
        q          TEXT NOT NULL,
        status     TEXT NOT NULL,
        answer     TEXT,
        error      TEXT,
        started_at INTEGER NOT NULL,
        ended_at   INTEGER
      );
      CREATE INDEX IF NOT EXISTS handled_started ON handled(started_at DESC);
      CREATE TABLE IF NOT EXISTS threads (
        -- 这一列存的是"锚点"：群话题 id（omt_…），或者我发的那张卡片自己的 message_id（om_…）
        -- —— 后者给私聊用（私聊没话题，只能靠引用回复的 reply_to 指回来）。见 pipeline 的 anchorOf
        thread_id  TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
    `);
    // 老库没有这几列。sqlite 没有 ADD COLUMN IF NOT EXISTS，只能先看一眼
    const cols = new Set((this.db.prepare(`PRAGMA table_info(handled)`).all() as any[]).map((c) => c.name));
    // card_msg / card_entity：发出去的卡片（消息 id；机器人的流式卡片还有卡片实体 id），死在半路时启动后靠它补收尾
    for (const c of ['session_id', 'reason', 'card_msg', 'card_entity', 'send_error', 'judge_meta', 'bot', 'profile', 'trace']) if (!cols.has(c)) this.db.exec(`ALTER TABLE handled ADD COLUMN ${c} TEXT`);
    for (const c of ['ctx_tokens', 'out_tokens', 'seen_at', 'oncall']) if (!cols.has(c)) this.db.exec(`ALTER TABLE handled ADD COLUMN ${c} INTEGER`);
    // 老版本 session 只在跑完时落库，进程死在半路的作业没有 —— 卡片发出去过的，从锚点表找回来（web UI 接着问要靠它）
    this.db.exec(`UPDATE handled SET session_id = (SELECT session_id FROM threads WHERE thread_id = handled.card_msg)
                  WHERE session_id IS NULL AND card_msg IS NOT NULL`);
    this.orphans = (this.db.prepare(`SELECT msg_id, who, q, session_id, card_msg, card_entity, bot FROM handled WHERE status = 'running' AND card_msg IS NOT NULL`).all() as any[])
      .map((r) => ({ msgId: r.msg_id, who: r.who, q: r.q, session: r.session_id ?? undefined, card: r.card_msg, entity: r.card_entity ?? undefined, bot: r.bot ?? undefined }));
    // 上一轮进程死在半路的作业会永远挂在 running，启动时收个尾
    this.db.prepare(`UPDATE handled SET status = 'failed', error = '进程中断', ended_at = ? WHERE status = 'running'`)
      .run(Date.now());
  }

  /** 认领这条消息。第一次见到返回 true，处理过返回 false —— false 就别再回一遍了 */
  claim(m: Pick<Handled, 'msgId' | 'chatId' | 'who' | 'q' | 'oncall' | 'bot' | 'profile'>, rerun = false): boolean {
    // 重跑只替换已收尾的记录。检查和替换放在一条语句里，避免并发认领或中途退出丢掉旧记录。
    const r = this.db
      .prepare(`INSERT OR REPLACE INTO handled (msg_id, chat_id, who, q, status, started_at, oncall, bot, profile)
                SELECT ?,?,?,?,'running',?,?,?,?
                WHERE NOT EXISTS (SELECT 1 FROM handled WHERE msg_id = ? AND (? = 0 OR status = 'running'))`)
      .run(m.msgId, m.chatId, m.who, m.q, Date.now(), m.oncall ? 1 : null, m.bot || null, m.profile ? JSON.stringify(m.profile) : null, m.msgId, +rerun);
    return r.changes === 1;
  }

  /** 卡片发出去了就记下：进程死在半路的话，下次启动靠它把卡片补成「已中断」（见 orphans） */
  setCard(msgId: string, card: string, entity?: string): void {
    this.db.prepare(`UPDATE handled SET card_msg = ?, card_entity = ? WHERE msg_id = ?`).run(card, entity ?? null, msgId);
  }

  /** session 一有就落库，不等跑完：进程死在半路的作业，web UI 上也还能接着问 */
  setJobSession(msgId: string, session: string): void {
    this.db.prepare(`UPDATE handled SET session_id = ? WHERE msg_id = ?`).run(session, msgId);
  }

  /** 用量跟着事件流一路写：跑到一半进程没了，也知道当时用了多少 */
  setUsage(msgId: string, ctx: number, out: number): void {
    this.db.prepare(`UPDATE handled SET ctx_tokens = ?, out_tokens = ? WHERE msg_id = ?`).run(ctx, out, msgId);
  }

  /** 还没记过用量的作业所在的 session 里的全部作业（按时间）。need = 这条要补。见 pipeline 的 backfillUsage */
  needUsage(): { msgId: string; q: string; session: string; need: boolean }[] {
    return (this.db.prepare(`SELECT msg_id, q, session_id, ctx_tokens IS NULL AS need FROM handled WHERE session_id IN
      (SELECT session_id FROM handled WHERE ctx_tokens IS NULL AND session_id IS NOT NULL) ORDER BY started_at, rowid`).all() as any[])
      .map((r) => ({ msgId: r.msg_id, q: r.q, session: r.session_id, need: !!r.need }));
  }

  setTrace(msgId: string, trace: Trace, profile?: JobProfile): void {
    this.db.prepare('UPDATE handled SET trace = ?, profile = coalesce(?, profile) WHERE msg_id = ?').run(JSON.stringify(trace), profile ? JSON.stringify(profile) : null, msgId);
  }

  settle(msgId: string, status: Handled['status'], answer?: string, error?: string, session?: string, sendError?: string): void {
    this.db
      .prepare(`UPDATE handled SET status = ?, answer = ?, error = ?, ended_at = ?, session_id = ?, send_error = ? WHERE msg_id = ?`)
      .run(status, answer ?? null, error ?? null, Date.now(), session ?? null, sendError ?? null, msgId);
  }

  /** 补发只消除投递错误。模型中断的作业仍然是失败。 */
  delivered(msgId: string, card: string, error?: string): void {
    this.db.prepare(`UPDATE handled SET status = ?, error = ?, send_error = NULL, card_msg = ?, card_entity = NULL WHERE msg_id = ?`)
      .run(error ? 'failed' : 'done', error ?? null, card, msgId);
  }

  get(msgId: string): Handled | undefined {
    return this.rows(`SELECT * FROM handled WHERE msg_id = ?`, msgId)[0];
  }

  /** 补查会话优先用最近一条真实消息的身份。定时任务的 who 是任务名，不能拿来当联系人。 */
  chatSources(ids: string[]) {
    const rows = this.db.prepare(`SELECT chat_id, bot, who FROM (
      SELECT chat_id, bot, CASE WHEN ${scheduled} THEN NULL ELSE who END AS who,
        row_number() OVER (PARTITION BY chat_id ORDER BY ${scheduled}, started_at DESC, rowid DESC) AS n
      FROM handled WHERE chat_id IN (${ids.map(() => '?').join(',')})
    ) WHERE n = 1`)
      .all(...ids) as { chat_id: string; bot: string | null; who: string | null }[];
    return new Map(rows.map((r) => [r.chat_id, r]));
  }

  /** 判定的结论 + 理由（及 Decisions API 结构化多维结果）。判完就写，不等跑完 */
  setReason(msgId: string, reason: string, judgeMeta?: DecisionMeta): void {
    this.db.prepare(`UPDATE handled SET reason = ?, judge_meta = ? WHERE msg_id = ?`).run(reason, judgeMeta ? JSON.stringify(judgeMeta) : null, msgId);
  }

  /**
   * 这个锚点用的是哪个 CC session。**接着上次问要复用 session**，
   * 不然每次 @我 都从零重查一遍（全权限 CC，白烧）。
   * 锚点是话题 id 或卡片 message_id，怎么来的见 pipeline 的 anchorOf / rememberThread。
   */
  setSession(anchor: string, sessionId: string): void {
    this.db
      .prepare(`INSERT INTO threads (thread_id, session_id, updated_at) VALUES (?,?,?)
                ON CONFLICT(thread_id) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at`)
      .run(anchor, sessionId, Date.now());
  }

  sessionFor(anchor: string): string | undefined {
    const r = this.db.prepare(`SELECT session_id FROM threads WHERE thread_id = ?`).get(anchor) as any;
    return r?.session_id ?? undefined;
  }

  /** session 没了（被清理 / 换机器）时把它忘掉，下次从零开始，别一直撞同一堵墙 */
  dropSession(anchor: string): void {
    this.db.prepare(`DELETE FROM threads WHERE thread_id = ?`).run(anchor);
  }

  /**
   * 上次搜到哪了（epoch ms）。搜"@我"是按时间窗查的，这就是那个游标。
   * 第一次跑没有值 = 从"现在"开始，不回放历史。
   */
  cursor(): number | undefined {
    const r = this.db.prepare(`SELECT v FROM meta WHERE k = 'cursor'`).get() as any;
    return r ? Number(r.v) : undefined;
  }

  setCursor(t: number): void {
    this.db
      .prepare(`INSERT INTO meta (k, v) VALUES ('cursor', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`)
      .run(String(t));
  }

  /** 杂项键值（健康基线这类）。值是 JSON */
  meta<T>(k: string): T | undefined {
    const r = this.db.prepare(`SELECT v FROM meta WHERE k = ?`).get(k) as any;
    return r ? JSON.parse(r.v) : undefined;
  }

  setMeta(k: string, v: unknown): void {
    this.db
      .prepare(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`)
      .run(k, JSON.stringify(v));
  }

  /** web UI 上点开看过了（只对失败的有意义）。不在这个库里的 id 什么也不做 */
  see(msgId: string): void {
    this.db.prepare(`UPDATE handled SET seen_at = ? WHERE msg_id = ? AND seen_at IS NULL`).run(Date.now(), msgId);
  }

  recent(limit = 50): Handled[] {
    // rowid 兜底：同一毫秒认领的两条，光按 started_at 排不出先后
    return this.rows(`SELECT * FROM handled ORDER BY started_at DESC, rowid DESC LIMIT ?`, limit);
  }

  /** 首页先取分组、计数和标签所需的字段，问题和回答按页读。 */
  jobIndex() {
    const rows = this.db.prepare(`SELECT msg_id AS id, chat_id AS chatId, started_at AS startedAt,
      session_id AS session, status, bot, oncall, seen_at IS NOT NULL AS seen,
      CASE WHEN ${scheduled} THEN who END AS cron, send_error IS NOT NULL AS sendError,
      CASE WHEN card_msg IS NOT NULL THEN status != 'skipped'
        ELSE profile IS NULL AND status = 'done' AND send_error IS NULL END AS posted,
      CASE WHEN status = 'skipped' THEN substr(reason, 1, instr(reason || '：', '：') - 1) END AS reason,
      judge_meta FROM handled ORDER BY started_at, rowid`).all();
    return rows.map((r) => {
      const meta = parseMeta<DecisionMeta>(r.judge_meta);
      return {
        id: r.id, chatId: r.chatId, startedAt: r.startedAt, status: r.status,
        session: r.session || undefined, bot: r.bot || undefined, oncall: r.oncall || undefined,
        seen: r.seen || undefined, posted: r.posted || undefined, sendError: r.sendError || undefined,
        reason: r.reason || undefined, ...(r.cron && { test: true, cron: r.cron }),
        judgeMeta: meta && { injection: meta.injection, urgency: meta.urgency && { level: meta.urgency.level } },
      };
    });
  }

  searchJobIds(q: string) {
    return this.db.prepare(`SELECT msg_id FROM handled
      WHERE instr(lower(q), ?) OR instr(lower(who), ?) OR instr(lower(answer), ?) OR instr(lower(reason), ?)`)
      .all(q, q, q, q).map((r) => r.msg_id);
  }

  jobsById(ids: string[]): Handled[] {
    return this.rows(`SELECT * FROM handled WHERE msg_id IN (${ids.map(() => '?').join(',')})`, ...ids);
  }

  firstYear(): number | undefined {
    const row = this.db.prepare('SELECT min(started_at) AS at FROM handled').get();
    if (typeof row?.at === 'number') return new Date(row.at).getFullYear();
  }

  /** 两个入口分别在本机时区聚合，统计响应不含问题、回答、路径或凭证。 */
  activity(from: number, to: number, bySession = false) {
    const source = bySession
      ? `SELECT started_at, chat_id, msg_id, profile, jobs, last_status AS status, undelivered, output FROM handled h ${sessionJoin}`
      : `SELECT started_at, chat_id, msg_id, profile, 1 AS jobs, status, send_error IS NOT NULL AS undelivered,
          coalesce(out_tokens, 0) AS output FROM handled WHERE started_at >= ? AND started_at < ?`;
    return this.db.prepare(`SELECT date(started_at / 1000, 'unixepoch', 'localtime') AS day,
      chat_id AS chat, ${templateName} AS template, ${scheduled} AS cron, count(*) AS total, sum(jobs) AS jobs,
      sum(status = 'done') AS done, sum(status = 'skipped') AS skipped, sum(status = 'failed') AS failed,
      sum(status = 'running') AS running, sum(undelivered) AS undelivered, sum(output) AS output, sum(output > 0) AS measured
      FROM (${source})
      GROUP BY day, chat, template, cron`).all(from, to);
  }

  history(f: HistoryFilter, limit: number, offset = 0): HistoryRow[] {
    const parts = ['started_at >= ?', 'started_at < ?'];
    const args: (string | number)[] = [f.from, f.to];
    if (f.sessionRange) args.unshift(f.sessionRange.from, f.sessionRange.to);
    if (f.chat !== undefined) { parts.push('chat_id = ?'); args.push(f.chat); }
    if (f.template !== undefined) { parts.push(templateName + ' = ?'); args.push(f.template); }
    if (f.kind === 'cron' || f.schedule !== undefined) parts.push(scheduled);
    if (f.kind === 'message') parts.push('NOT (' + scheduled + ')');
    if (f.schedule !== undefined) { parts.push('who = ?'); args.push(f.schedule); }
    return this.rows(`SELECT * FROM handled h ${f.sessionRange ? sessionJoin : ''}
      WHERE ${parts.join(' AND ')} ORDER BY started_at DESC, h.rowid DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
  }

  private rows(sql: string, ...args: (string | number)[]): HistoryRow[] {
    return (this.db.prepare(sql).all(...args) as any[]).map((r) => ({
      ...(r.jobs && { summary: { jobs: r.jobs, status: r.last_status, undelivered: !!r.undelivered, output: r.output } }),
      msgId: r.msg_id,
      chatId: r.chat_id,
      who: r.who,
      q: r.q,
      status: r.status,
      answer: r.answer ?? undefined,
      error: r.error ?? undefined,
      startedAt: r.started_at,
      endedAt: r.ended_at ?? undefined,
      session: r.session_id ?? undefined,
      reason: r.reason ?? undefined,
      judgeMeta: parseMeta<DecisionMeta>(r.judge_meta),
      profile: parseMeta<JobProfile>(r.profile),
      trace: parseMeta<Trace>(r.trace),
      posted: r.card_msg ? r.status !== 'skipped' : r.profile ? false : undefined,
      sendError: r.send_error ?? undefined,
      ctx: r.ctx_tokens ?? undefined,
      out: r.out_tokens ?? undefined,
      seen: r.seen_at != null,
      oncall: r.oncall === 1 || undefined,
      bot: r.bot ?? undefined,
    }));
  }

  close(): void {
    this.db.close();
  }
}

function parseMeta<T>(raw: unknown): T | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  try { return JSON.parse(raw) as T; } catch { return undefined; }
}
