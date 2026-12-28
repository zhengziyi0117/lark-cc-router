import { win32 } from 'node:path';
import { updateCard } from './lark.ts';
import { Usage, type AgentEvent } from './agent.ts';
import type { Job } from './bus.ts';

/**
 * 卡片 JSON 组装 + CardStream（正文 / 排查过程分开累积，节流后原地更新同一条消息）。
 * 普通卡片整卡 PATCH，机器人优先用 CardKit 流式更新。
 *
 * CardBuilder 是唯一把事件流折叠成卡片内容的地方 —— 群里的卡片和 web UI 的预览
 * 走的是同一条路径，预览不会跟真实卡片漂移。
 */

/** 飞书上限 30KB，整卡 JSON 先按 24KB 控制，外层转义另验。 */
const MAX_BYTES = 24 * 1024;
/** 流式节流：CC 事件很密，全推会把更新接口打爆 */
const THROTTLE_MS = 1200;
const sizeError = (e: any) => e.code === 200860 || /\b200860\b|card content exceeds limit/i.test(e.message);

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
/** 跟 web UI（page.html 的 tok / dur）一个写法 */
const tok = (n: number) => (n >= 1000 ? (n / 1000).toFixed(n >= 100_000 ? 0 : 1) + 'k' : String(n));
function dur(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? s + 's' : Math.floor(s / 60) + 'm' + String(s % 60).padStart(2, '0') + 's';
}

/**
 * 按**字节**裁。直接 slice 会把一个汉字/emoji 切成半个，出去是乱码 ——
 * 在 UTF-8 字节上退到字符边界再解码。`tail` = 保留尾部（流式看最新）。
 */
function clipBytes(buf: Buffer, max: number, tail: boolean): string {
  let cut = tail ? buf.length - max : max;
  while ((buf[cut] & 0xc0) === 0x80) cut += tail ? 1 : -1;
  return tail ? '…' + buf.toString('utf8', cut) : buf.toString('utf8', 0, cut) + '…';
}

/**
 * 卡片 markdown 会真的解析 `* _ ~ \` > < [ ] #` —— 这些字符出现在**内容**里必须转义，
 * 不然路径里的 `a_b_c` 会变斜体、`<T>` 会消失。转义成数字实体，渲染出来还是原字符。
 * `---` 单独一行会变分割线，所以连着的三个以上减号也转；单个 `-` 留着，列表还能用。
 */
const esc = (s: string) =>
  String(s)
    .replace(/[\\*_~`><[\]!#]/g, (c) => `&#${c.charCodeAt(0)};`)
    .replace(/-{3,}/g, (m) => m.replace(/-/g, '&#45;'));

/** 读取只显示文件名，写入、修改和查找保留路径。 */
const READ_ACTIONS = new Set(['read', 'read_file', 'read_text_file']);
const FILE_ACTIONS = new Map(Object.entries({
  write: '📝 写入文件', write_file: '📝 写入文件', edit: '📝 修改文件', multiedit: '📝 修改文件', 文件修改: '📝 修改文件',
  glob: '📂 查找文件', listfiles: '📂 查找文件', ls: '📂 查找文件',
}));
const ACTIONS = new Map(Object.entries({
  search: '🔍 搜索代码', grep: '🔍 搜索代码',
  websearch: '🌐 搜索网页', 网页搜索: '🌐 搜索网页', webfetch: '🌐 读取网页',
}));

function toolStep({ name, input, action }: Extract<AgentEvent, { kind: 'tool' }>): string {
  // Claude 的 mcp__server__tool 和 Codex 的 server/tool 统一展示，避免不同服务的同名工具合并。
  const tool = name.replace(/^mcp__(.+?)__/, '$1/');
  if (/^[\p{L}\p{N}_.-]+\/[\p{L}\p{N}_.-]+$/u.test(tool)) return '🛠️ `' + tool + '`';

  const args = (Array.isArray(input) ? input[0] : input) as Record<string, unknown> | undefined;
  const path = action?.path ?? args?.file_path ?? args?.filePath ?? args?.path;
  const file = (label: string, p: unknown) => typeof p === 'string' && p ? label + ' ' + esc(oneLine(p)) : label;
  // win32.basename 在所有平台都认正斜杠和反斜杠，执行器和路由器可能不在同一系统。
  const read = (p: unknown) => file('📄 读取文件', typeof p === 'string' ? win32.basename(p.trim()) : undefined);
  const key = (action?.type ?? tool).toLowerCase();
  if (READ_ACTIONS.has(key)) return read(path);
  const fileAction = FILE_ACTIONS.get(key);
  if (fileAction) return file(fileAction, path);
  const label = ACTIONS.get(key);
  if (label) return label;

  // ACP 的标题可能就是整条命令。没有结构化动作时，只认常见的简单命令，不回显脚本和参数。
  if (key === 'bash' || key === 'shell' || typeof args?.command === 'string') {
    const raw = typeof input === 'string' ? input : args?.command;
    const cmd = typeof raw === 'string' ? raw.trim().replace(/^(?:\S*\/)?(?:ba|z)?sh -l?c (['"])(.*)\1$/s, '$2') : '';
    if (/^(?:rg\s+--files\b|(?:find|fd|ls)\b)/.test(cmd)) return '📂 查找文件';
    if (/^(?:rg|grep|git grep)\b/.test(cmd)) return '🔍 搜索代码';
    if (/^(?:cat|head|tail|nl|sed)\s/.test(cmd)) {
      const first = cmd.split(/[|;&\n<>]/, 1)[0].trim();
      const m = first.match(/\s+(?:"([^"$\x60]+)"|'([^']+)'|([^\s'"$\x60]+))$/);
      const target = m?.[1] ?? m?.[2] ?? m?.[3];
      // sed 最后一个参数也可能是替换脚本，仅对常见的按行读取展示路径。
      if (/^sed\s/.test(cmd) && !/^sed -n ['"]?\d+(?:,\d+)?p['"]?\s/.test(first)) return '💻 执行命令 sed';
      return read(target?.startsWith('-') ? undefined : target);
    }
    const exe = cmd.match(/^(?:\S*\/)?([a-zA-Z][\w.-]*)(?:\s|$)/)?.[1];
    return exe ? '💻 执行命令 ' + esc(exe) : '💻 执行命令';
  }
  return /^[\w.-]{1,64}$/.test(tool) ? '🛠️ `' + tool + '`' : '🛠️ 调用工具';
}

export type CardStatus = 'running' | 'done' | 'failed' | 'skipped';

/**
 * 状态 → 卡片头部。群里扫一眼颜色就知道结果：蓝=在跑，绿=好了，橙=断了。
 *
 * 措辞**不跟场景绑** —— 这套东西不只用来排查问题，模板配成什么它就是什么（写代码、答问题、
 * 跑脚本都行）。"排查中/排查完成"在排查场景下贴切，换个场景就别扭了。
 */
export function titleFor(s: CardStatus): { title: string; template: string } {
  if (s === 'running') return { title: '⏳ 处理中…', template: 'blue' };
  if (s === 'done') return { title: '✅ 已完成', template: 'green' };
  if (s === 'skipped') return { title: '🚫 已跳过', template: 'grey' };
  return { title: '⚠️ 已中断', template: 'orange' };
}

export interface CardInput {
  who: string;
  q: string;
  status: CardStatus;
  text: string;
  /** 按调用顺序排列的工具步骤 */
  process: string;
  tools: number;
  /** CC 的 session id —— 贴在卡片最后，方便 --resume 接着问。`codex:` 开头的是 Codex */
  session?: string;
  /** 这一轮耗时（ms）、上下文、输出 token。只在收尾那帧露出来 —— 跑着的时候数一直变，流式卡片得整卡重写（见 KitStream） */
  ms?: number;
  ctx?: number;
  out?: number;
  /** CardKit 流式卡片（见 KitStream）：config 里开 streaming_mode，跑的时候面板标题不带工具次数 */
  streaming?: boolean;
  /** 运行提醒（例如断线），不算工具步骤。 */
  notice?: string;
  /** 只放正文 + session：不带原问题那行和过程（定时任务 —— 群里看结论就够，过程在网页上；卡片也小） */
  bare?: boolean;
}

/**
 * 正文和过程的 element_id。流式卡片靠它往这两块里"打字"（CardKit 的文本流式接口按 element_id 写）；
 * 普通卡片带着也无妨。
 */
export const BODY_ID = 'body';
export const PROC_ID = 'proc';

/** 飞书：「单个富文本组件中，最多可放置四个表格」—— 超了整张卡片拒收（230099 / 11310 card table number over limit） */
const MAX_TABLES = 4;
const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$|^\s*\|\s*:?-{3,}:?\s*\|\s*$/;
/**
 * 按表格数切段：攒满 4 张表，第 5 张从新的一段开始（代码块里的不算表）。每段一个 markdown 组件，挨着放看着还是一篇。
 * 限制只按组件算（文档原话），一张卡片里拆几段没见到上限 —— ponytail: 没真发验证过多段，要是整卡也有上限再退回代码块
 */
export function splitTables(md: string): string[] {
  const lines = md.split('\n');
  const parts: string[][] = [[]];
  let fence = false, n = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    if (!fence && l.includes('|') && TABLE_SEP.test(lines[i + 1] ?? '') && n++ === MAX_TABLES) { parts.push([]); n = 1; }
    parts.at(-1)!.push(l);
  }
  return parts.map((p) => p.join('\n'));
}
/**
 * 正文 / 过程的 markdown 组件。第一段用 id 本身（流式卡片往它里打字），后面的段 id 带序号 ——
 * 跑的时候出现第 5 张表，骨架变了，KitStream 整卡替换一次，之后接着打字
 */
const mds = (id: string, content: string, extra?: object) =>
  splitTables(content).map((c, i) => ({ tag: 'markdown', element_id: i ? `${id}${i + 1}` : id, content: c, ...extra }));
const panel = (title: string, els: unknown[]) => ({
  tag: 'collapsible_panel',
  expanded: false,
  border: { color: 'grey', corner_radius: '6px' },
  header: {
    title: { tag: 'plain_text', content: title },
    padding: '8px 12px 8px 12px',
    icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: '16px 16px' },
    icon_position: 'right',
    icon_expanded_angle: -180,
  },
  padding: '4px 12px 12px 12px',
  elements: els,
});

/**
 * 打字机的节奏。默认 70ms 一个字，一段 2000 字的结论要打两分多钟 —— 调到 ~150 字/秒。
 * fast：新内容来了，上一段没打完的直接上屏，接着打新的，不排队。
 */
const STREAMING_CONFIG = { print_frequency_ms: { default: 30 }, print_step: { default: 5 }, print_strategy: 'fast' };

/** 原问题 → 折叠的执行过程 → 结论 → 运行信息。 */
function assemble(s: CardInput, text: string, process: string): any {
  const { title, template } = titleFor(s.status);
  const elements: unknown[] = s.bare ? [] : [
    { tag: 'markdown', text_size: 'notation', content: `> <font color='grey'>${esc(clip(oneLine(s.q), 240))}</font>` },
  ];
  const end = s.status !== 'running';
  if (process) {
    // 跑的时候标题保持不变，CardKit 只更新面板里的文字。
    const summary = ['执行过程', end && `${s.tools} 步`, end && s.ms != null && `${Math.round(s.ms / 1000)} 秒`];
    elements.push(panel(summary.filter(Boolean).join(' · '), mds(PROC_ID, process, { text_size: 'notation' })));
  }
  elements.push(...mds(BODY_ID, text));
  if (!s.bare && s.notice) elements.push({ tag: 'markdown', text_size: 'notation', content: esc(clip(oneLine(s.notice), 500)) });

  const foot = [
    s.session && (s.session.startsWith('codex:') ? 'Codex' : s.session.startsWith('acp:') ? 'ACP' : 'Claude Code'),
    end && !process && s.ms && dur(s.ms),
    end && s.ctx && `上下文 ${tok(s.ctx)}`,
    end && s.out && `输出 ${tok(s.out)}`,
    s.session && 'session ' + clip(s.session.replace(/^(codex|acp):/, ''), 256),
  ].filter(Boolean).join(' · ');
  if (foot) elements.push({ tag: 'markdown', text_size: 'notation', content: `<font color='grey'>${esc(foot)}</font>` });

  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default', ...(s.streaming ? { streaming_mode: true, streaming_config: STREAMING_CONFIG } : {}) },
    header: {
      title: { tag: 'plain_text', content: title },
      subtitle: { tag: 'plain_text', content: `${clip(s.who, 240)} @你` },
      template,
    },
    body: { elements },
  };
}

/** 同时检查卡片 JSON 和转义后的请求，给 CardKit 外层字段留出空间。 */
function fits(card: unknown): boolean {
  const json = JSON.stringify(card);
  return bytes(json) <= MAX_BYTES && bytes(JSON.stringify(json)) + 256 <= 30 * 1024;
}

/** 过程要么完整展示，要么整个不放。只有正文单独也超限时才裁正文。 */
export function buildCard(s: CardInput): unknown {
  const tail = s.status === 'running';
  const body = s.text.trim() || (tail ? '_正在处理…_' : '_没有输出_');
  const process = s.bare ? '' : s.process.trim();
  if (s.tools && process && bytes(process) <= MAX_BYTES) {
    const full = assemble(s, body, process);
    if (fits(full)) return full;
  }
  const plain = assemble(s, body, '');
  if (fits(plain)) return plain;

  // 表格拆段和 JSON 转义都会增加字节数，按组装后的大小二分找能保留的正文长度。
  const buf = Buffer.from(body);
  let lo = 0, hi = Math.min(buf.length, MAX_BYTES);
  let best = assemble(s, '…', '');
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const card = assemble(s, clipBytes(buf, mid, tail), '');
    if (fits(card)) { best = card; lo = mid; }
    else hi = mid - 1;
  }
  return best;
}

/** 先发出去的那张"我收到了"，让群里不用干等 */
export function thinkingCard(who: string, q: string): unknown {
  return buildCard({ who, q, status: 'running', text: '', process: '', tools: 0 });
}

/** 网页只保留最近 400 个事件。预览和重发复用实际作业的卡片，随作业一起释放。 */
export const liveCards = new WeakMap<Job, CardBuilder>();

/** 事件流 → 卡片内容。web UI 的预览和历史作业重建也用它 */
export class CardBuilder {
  private committedText = '';
  private partialText = '';
  get text(): string { return this.committedText + this.partialText; }
  set text(value: string) { this.committedText = value; this.partialText = ''; }
  private readonly steps: string[] = [];
  private readonly pending = new Map<string, number>();
  private thought = false;
  omitProcess = false;
  ms?: number;
  notice = '';
  session?: string;
  readonly usage = new Usage();

  get tools(): number { return this.steps.length; }

  /** 按调用顺序合并连续相同的动作，标题仍按实际调用次数计数。 */
  get process(): string {
    if (this.omitProcess) return '';
    const lines: string[] = [];
    for (let i = 0; i < this.steps.length;) {
      const step = this.steps[i];
      let j = i + 1;
      while (this.steps[j] === step) j++;
      lines.push(j - i > 1 ? step + ' × ' + (j - i) : step);
      i = j;
    }
    return lines.join('\n');
  }

  /** 只思考也说明 session 活着，不能触发缺失 session 的重跑。 */
  get silent(): boolean {
    return !this.text && !this.thought && !this.tools && !this.session;
  }

  /** 返回卡片可见内容是否变化。 */
  push(ev: AgentEvent): boolean {
    if (this.usage.add(ev)) return false;
    switch (ev.kind) {
      case 'init':
        this.session = ev.sessionId;
        return false;
      case 'text': {
        if (ev.commentary) {
          const hadPartial = !!this.partialText;
          this.partialText = '';
          return hadPartial;
        }
        if (ev.partial) { this.partialText = ev.text; return true; }
        this.partialText = '';
        const t = ev.text.trim();
        if (t) this.text += t + '\n\n';
        return true;
      }
      case 'thinking':
        this.thought = true;
        if (!ev.notice) return false;
        this.notice = ev.text;
        return true;
      case 'tool':
        // 又动了工具，前面那段是过场话。原文留在网页作业详情。
        this.text = '';
        this.pending.set(ev.id, this.steps.length);
        this.steps.push(toolStep(ev));
        return true;
      case 'result': {
        const i = this.pending.get(ev.id);
        this.pending.delete(ev.id);
        if (i === undefined || !ev.isError) return false;
        this.steps[i] += '（失败）';
        return true;
      }
      case 'done':
        // 旧版 Codex 可能没标过场消息的 phase，最终答复以该轮返回的原文为准。
        if (ev.ok && ev.text.trim() && this.session?.startsWith('codex:')) this.text = ev.text;
        return false;
      default:
        return false;
    }
  }
}

/**
 * 一次排查的卡片。
 *
 * **开话题是懒的**：构造时不给 messageId，只给一个"怎么开"的函数。事件从第一秒就攒着，
 * 但在 `open()` 之前一个字节都不往群里发。这样调用方可以先看模型到底要干嘛，再决定开不开。
 */
export class CardStream {
  readonly builder = new CardBuilder();
  private readonly who: string;
  private readonly q: string;
  private readonly openCard: () => Promise<string>;
  /** 耗时从这儿算：@ 进来到收尾（排队等名额也算，提问的人等的就是这么久） */
  private readonly t0 = Date.now();
  protected readonly update: typeof updateCard;
  protected messageId?: string;
  /** 流式卡片（KitStream）把它打开：卡片 config 带 streaming_mode */
  protected streaming = false;
  /** 两帧之间至少隔多久。PATCH 消息有频控；流式卡片不受 QPS 限制，可以更密 */
  protected throttle = THROTTLE_MS;
  private opening: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** 所有刷新串成的一条链，见 flush() */
  private chain: Promise<void> = Promise.resolve();
  /** 排在链上、还没写出去的那一帧。只留最新的一个 */
  private queued: CardStatus | null = null;
  /** 最胖的一帧（字节 + 正文/过程的占比），收尾时打日志用 */
  private peak = { bytes: 0, body: 0, process: 0 };
  private done = false;
  /** 最近一次 PATCH 的错（成功一次就清掉）。刷不上不弄死运行，但试跑要把它报出来 */
  error?: string;

  constructor(openCard: () => Promise<string>, who: string, q: string, update: typeof updateCard = updateCard) {
    this.openCard = openCard;
    this.who = who;
    this.q = q;
    this.update = update;
  }

  /** 话题开出来了没有（攒着不算） */
  get opened(): boolean {
    return !!this.messageId;
  }

  /** 群里那条卡片消息的 id，用来撤回 */
  get cardId(): string | undefined {
    return this.messageId;
  }

  /** 这次跑的 CC session —— 记到话题上，下次在同一个话题里追问就接着它 */
  get session(): string | undefined {
    return this.builder.session;
  }

  /** 一个事件都没产出（见 CardBuilder.silent） */
  get silent(): boolean {
    return this.builder.silent;
  }

  /** 开话题。攒着的事件在这一刻一次性推出去。开失败会抛，之后 await 还是同一个错 */
  open(): Promise<void> {
    this.opening ??= this.doOpen();
    return this.opening;
  }

  protected async doOpen(): Promise<void> {
    this.messageId = await this.openCard();
    await this.flush('running');
  }

  push(ev: AgentEvent): void {
    if (this.builder.push(ev) && this.opened) this.schedule();
  }

  private schedule(): void {
    if (this.timer || this.done) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush('running');
    }, this.throttle);
  }

  /**
   * 刷一帧。**所有刷新串成一条链**，两个好处：
   *
   *   - 不会并发 PATCH 同一条消息（慢的时候乱序回来，卡片会闪回旧内容）
   *   - `finish()` await 到的是"这一帧真写完了"，不是"我把它排上队了"
   *
   * `queued` 只留最新的一帧：中间态漏几帧无所谓（下一帧就追上），但**收尾那一帧绝不能丢**
   * —— 丢了群里那张卡片就永远停在"处理中…"，而 web UI 走 SSE 不经过飞书、照样显示完成，
   * 两边对不上，还只有群里的人看得见。
   */
  protected flush(status: CardStatus): Promise<void> {
    if (!this.messageId) return Promise.resolve();
    this.queued = status;
    this.chain = this.chain.then(() => {
      const s = this.queued;
      this.queued = null;
      return s ? this.write(s) : undefined;
    });
    return this.chain;
  }

  /** 这一刻的卡片。顺手记下最胖的一帧 */
  protected frame(status: CardStatus): unknown {
    const process = this.builder.process;
    const card = buildCard({
      who: this.who, q: this.q, status,
      text: this.builder.text, process,
      tools: this.builder.tools, session: this.builder.session, notice: this.builder.notice,
      ms: this.builder.ms, ctx: this.builder.usage.ctx, out: this.builder.usage.out,
      streaming: this.streaming && status === 'running',
    });
    const n = bytes(JSON.stringify(card));
    if (n > this.peak.bytes) this.peak = { bytes: n, body: bytes(this.builder.text), process: bytes(process) };
    return card;
  }

  /** 飞书可能按渲染后的大小拒收。只在明确超限时去掉过程，原地重试一次。 */
  private async write(status: CardStatus): Promise<void> {
    const card = this.frame(status);
    try {
      await this.sendFrame(status, card);
      this.error = undefined;
    } catch (e: any) {
      if (sizeError(e) && parts(card).proc) {
        this.builder.omitProcess = true;
        return this.write(status);
      }
      this.error = e.message;
      console.log(`card update failed: ${e.message}`);
    }
  }

  protected sendFrame(_status: CardStatus, card: unknown): Promise<void> {
    return this.update(this.messageId!, card);
  }

  /**
   * 这一跑里卡片最胖的那一帧。贴近 30KB 就在收尾时打一条 —— 一次运行最多一条，不刷屏。
   * 日志里长期一条都没有，说明预算够用，不用去做"正文拆多条消息"那套。
   */
  private logPeak(): void {
    if (this.peak.bytes <= MAX_BYTES * 0.8) return;
    const { bytes: n, body, process } = this.peak;
    console.log(`card near limit: peak ${n}B body=${body}B process=${process}B`);
  }

  /** 收尾：CC 一句正文都没吐（纯工具调用）时，用 result 兜底。没开过话题就什么都不做 */
  async finish(text: string, ok: boolean): Promise<void> {
    if (!this.messageId) return;
    this.done = true;
    this.builder.ms = Date.now() - this.t0;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.builder.text.trim()) this.builder.text = text || (ok ? '' : '_中断了，没有输出（看服务端日志）_');
    await this.flush(ok ? 'done' : 'failed');
    this.logPeak();
  }
}

/* ---------- 流式卡片（CardKit）：只有机器人用得上 ---------- */

/**
 * CardKit 的几个接口（卡片实体 + 流式更新）。**只认机器人身份**（tenant token + cardkit:card:write），
 * 所以 @我 那条路用不了 —— 那边的卡片得"显示成我本人发的"。
 * 同一张卡片上的每次操作都要带**严格递增**的 sequence。
 */
export interface Kit {
  /** 建卡片实体，返回 card_id。建出来还没发 */
  create(card: unknown): Promise<string>;
  /** 往某个 element 里写全量文本：旧文本是新文本的前缀，新增那段就以打字机效果出来；不是前缀就直接整段上屏 */
  text(cardId: string, elementId: string, content: string, sequence: number): Promise<void>;
  /** 整卡替换（流式模式下也能用，不受 QPS 限制） */
  update(cardId: string, card: unknown, sequence: number): Promise<void>;
  /** 开 / 关流式模式。开着 10 分钟会自己关 */
  streaming(cardId: string, on: boolean, sequence: number): Promise<void>;
}

/** 卡片里正文 / 过程那两块的内容，和"其它所有东西"（骨架）。骨架没变就只往两块里打字 */
function parts(card: any): { skel: string; body: string; proc: string } {
  const c = structuredClone(card);
  const all = c.body.elements.flatMap((e: any) => [e, ...(e.elements ?? [])]);
  const take = (id: string) => {
    const e = all.find((x: any) => x.element_id === id);
    const v = e?.content ?? '';
    if (e) e.content = '';
    return v;
  };
  const body = take(BODY_ID);
  const proc = take(PROC_ID);
  return { skel: JSON.stringify(c), body, proc };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 机器人的流式卡片。生命周期跟 CardStream 一样（懒开、节流、写串成一条链、收尾帧不丢），差在怎么开、怎么写：
 *
 *   - 开：先建卡片实体（streaming_mode 开着），再按 card_id 回复出去
 *   - 跑的时候：骨架（面板有没有、session 那行……）没变，就只往正文 / 过程两块里**打字**；
 *     变了才整卡替换（会打断正在打的字，所以面板标题跑的时候不写工具次数，见 assemble）
 *   - 收尾：先关流式，再整卡写最终帧。写失败隔一会儿重试 —— 收尾帧丢了卡片就永远停在"处理中"
 *   - 流式模式开 10 分钟会自己关（CC 跑久了很常见），之后打字报 300309：重新打开接着写
 *
 * CardKit 建不出来（没开 cardkit:card:write 之类）就退回普通卡片（CardStream 那套），别让机器人不吭声。
 */
export class KitStream extends CardStream {
  private readonly kit: Kit;
  private readonly send: (content: unknown) => Promise<string>;
  /** CardKit 卡片实体 id。退回普通卡片时没有 */
  entity?: string;
  private seq = 0;
  private sent = { skel: '', body: '', proc: '' };
  /** CardKit 用不了，退回普通卡片 */
  private plain = false;

  constructor(
    kit: Kit, send: (content: unknown) => Promise<string>, who: string, q: string,
    update: typeof updateCard,
  ) {
    super(() => send(thinkingCard(who, q)), who, q, update);
    this.kit = kit;
    this.send = send;
    this.streaming = true;
    this.throttle = 400;
  }

  protected override async doOpen(): Promise<void> {
    const card = this.frame('running');
    try {
      this.entity = await this.kit.create(card);
    } catch (e: any) {
      console.log(`CardKit 建卡失败，退回普通卡片: ${e.message}`);
      this.plain = true;
      this.streaming = false;
      return super.doOpen();
    }
    this.messageId = await this.send({ type: 'card', data: { card_id: this.entity } });
    this.sent = parts(card);
    await this.flush('running');
  }

  protected override async sendFrame(status: CardStatus, card: unknown): Promise<void> {
    if (this.plain) return super.sendFrame(status, card);
    if (status !== 'running') return this.last(card);
    const now = parts(card);
    if (now.skel !== this.sent.skel) {
      await this.kit.update(this.entity!, card, ++this.seq);
    } else {
      if (now.body !== this.sent.body) await this.type(BODY_ID, now.body);
      if (now.proc !== this.sent.proc) await this.type(PROC_ID, now.proc);
    }
    this.sent = now;
  }

  private async type(id: string, content: string): Promise<void> {
    try {
      await this.kit.text(this.entity!, id, content, ++this.seq);
    } catch (e: any) {
      if (e.code !== 300309) throw e;
      await this.kit.streaming(this.entity!, true, ++this.seq);
      await this.kit.text(this.entity!, id, content, ++this.seq);
    }
  }

  private async last(card: unknown): Promise<void> {
    for (let i = 0; ; i++) {
      try {
        await this.kit.streaming(this.entity!, false, ++this.seq);
        await this.kit.update(this.entity!, card, ++this.seq);
        return;
      } catch (e: any) {
        if (i >= 2 || sizeError(e)) throw e;
        await sleep(1500);
      }
    }
  }
}
