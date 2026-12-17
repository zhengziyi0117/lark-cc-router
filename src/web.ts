import { createServer, type Server, type ServerResponse } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { claudeDir } from './bins.ts';
import { resolve } from 'node:path';
import { botAs, botChats, botIdentity, chatActivity, fetchMessage, larkApps, listChats, mainApp, replyCard, sendCard, type Chat } from './lark.ts';
import { snapshot, subscribe, broadcast, finishJob, markSeen, type Job } from './bus.ts';
import { CardBuilder, buildCard, type CardStatus } from './card.ts';
import { readTranscript } from './agent.ts';
import type { Db, Handled } from './db.ts';
import { canResume, sameThreadProfile, sessionScope, runTest, rerunMessage, judgeFor, stopJob, log, botInfo, inOrder, restingUntil, runSchedule } from './pipeline.ts';
import { DEFAULT_JUDGE_PROMPT, DECISION_CN, decisionTarget, judgeTargets } from './judge.ts';
import { nextRuns, parseCron } from './cron.ts';
import { envProxy, maskProxy, systemProxy, type ProxyFound } from './proxy.ts';
import type { Pool } from './store.ts';
import { status as setupStatus, route as setupRoute } from './setup/index.ts';
import { workspaceList } from './setup/workspace.ts';
import {
  DEFAULT_SYSTEM_PROMPT, DECISION_API_BASE, DECISION_API_MODEL, PERMISSION_MODES, ROOT, expandProject, loadConfig, publicApi, publicDecisionApi,
  resolveChat, routingTemplates, sanitizeConfig, sanitizeDecisionApi, sanitizeProxy, sanitizeSchedules, scopeOf, saveConfig, sanitizeApis, argsFor, claudeSettingsFor, apiEnv,
  isTier, tierEnv, TIERS, type Api, type Config, type DecisionApi, type EditableConfig, type Mode, type ModeName, type Scope,
} from './config.ts';

/** 两个入口各一个库，见 Db */
export type Dbs = Record<ModeName, Db>;

const PAGE_PATH = resolve(ROOT, 'src/page.html');
const SETUP_PATH = resolve(ROOT, 'src/setup.html');

/**
 * 只监听回环：这是个全权限 CC 的操作台，不给局域网开门。要远程就自己 ssh -L。
 * 返回 server 是为了能关掉 —— listen 的 handle 会一直把事件循环撑住，不关进程退不出去。
 */
export function startWeb(cfg: Config, db: Dbs, pool: Pool): Server {
  const server = createServer((req, res) => {
    handle(req, res, cfg, db, pool).catch((e: any) => json(res, 500, { error: e.message }));
  });

  server.on('error', (e: any) => {
    log(`web 起不来（${e.message}）—— 路由照常跑，只是没有 UI`);
    if (e.code === 'EADDRINUSE') log(`   多半是上一个进程没退干净：lsof -ti:${cfg.port} | xargs kill`);
  });
  server.listen(cfg.port, '127.0.0.1', () => log(`web ui: http://127.0.0.1:${cfg.port}`));
  return server;
}

/**
 * 只认本机页面自己发来的请求。只监听回环挡不住浏览器：任何网页都能往 127.0.0.1 发
 * text/plain 的 POST（不触发预检），readBody 照样当 JSON 解析 —— 等于随便哪个页面都能
 * 跑 CC、改权限。所以：
 *   - Host 必须是回环名：挡 DNS rebinding（别人的域名解析到 127.0.0.1 来读 SSE）
 *   - 带了 Origin 就必须跟 Host 同源：挡跨站请求（同源 GET 浏览器可能不带 Origin，curl 也不带）
 *   - POST 必须是 application/json：跨站发这个会触发预检，而这里从不回 CORS 头
 */
export function allowed(method: string | undefined, h: Record<string, string | string[] | undefined>): boolean {
  const host = String(h.host ?? '');
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return false;
  if (h.origin !== undefined && h.origin !== `http://${host}`) return false;
  if (method === 'POST' && !String(h['content-type'] ?? '').startsWith('application/json')) return false;
  return true;
}

async function handle(req: any, res: ServerResponse, cfg: Config, db: Dbs, pool: Pool): Promise<void> {
  if (!allowed(req.method, req.headers)) return void json(res, 403, { error: 'forbidden' });
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const path = url.pathname;
  const post = req.method === 'POST';

  if (path === '/' || path === '/index.html') return void page(res);
  if (path === '/setup') return void page(res, SETUP_PATH);
  if (path === '/api/setup/status') return void json(res, 200, await setupStatus(cfg));
  const setup = path.startsWith('/api/setup/') ? setupRoute(req.method ?? 'GET', path) : undefined;
  if (setup) return void json(res, 200, await setup(post ? await readBody(req) : Object.fromEntries(url.searchParams), { cfg }));
  if (path === '/vendor/marked.js') return void vendor(res);
  if (path === '/api/events') return sse(res, cfg, db);
  if (path === '/api/chats') return void json(res, 200, { chats: await chats() });
  if (path === '/api/bots') return void json(res, 200, { bots: await bots() });
  if (path === '/api/activity') return void json(res, 200, { activity: await activity() });
  if (path === '/api/projects') return void json(res, 200, { workspaces: workspaceList(), canPick: !!pickFolder, home: homedir() });
  if (path === '/api/pick-folder' && post && pickFolder) return void json(res, 200, { path: await pickFolder() });
  if (path.startsWith('/api/card/')) return void card(url, res, db);
  if (path === '/api/transcript') return void json(res, 200, readTranscript(url.searchParams.get('session') ?? '') ?? { turns: [] });
  if (path === '/api/config' && post) return void save(await readBody(req), res, cfg, pool);
  if (path === '/api/chat' && post) return void setChat(await readBody(req), res, cfg, pool);
  if (path === '/api/run' && post) return void run(await readBody(req), res, cfg, pool, db);
  if (path === '/api/stop' && post) return void stop(await readBody(req), res);
  if (path === '/api/seen' && post) return void see(await readBody(req), res, db);
  if (path === '/api/rerun' && post) return void rerun(await readBody(req), res, cfg, pool, db);
  if (path === '/api/resend' && post) return void resend(await readBody(req), res, cfg, db);
  if (path === '/api/judge' && post) return void judge(await readBody(req), res, cfg);
  if (path === '/api/explain' && post) return void explain(await readBody(req), res, cfg);
  if (path === '/api/cron' && post) return void cron(await readBody(req), res);
  if (path === '/api/proxy/test' && post) return void proxyTest(res, cfg);
  if (path === '/api/schedule' && post) return void setSchedule(await readBody(req), res, cfg, pool);
  if (path === '/api/schedule/run' && post) return void runNow(await readBody(req), res, cfg, pool, db);

  json(res, 404, { error: 'not found' });
}

function page(res: ServerResponse, file = PAGE_PATH): void {
  let html: string;
  try {
    html = readFileSync(file, 'utf8');
  } catch (e: any) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    return void res.end(`读不到 ${file}: ${e.message}`);
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

/**
 * 页面里要的第三方库直接发 node_modules 里的浏览器构建，不上打包器。
 * marked 零依赖，自带 lib/marked.umd.js，挂个 <script src> 就有全局 marked 了。
 */
const MARKED_JS = resolve(ROOT, 'node_modules/marked/lib/marked.umd.js');
function vendor(res: ServerResponse): void {
  let js: string;
  try {
    js = readFileSync(MARKED_JS, 'utf8');
  } catch {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    return void res.end(`读不到 ${MARKED_JS} —— 先 npm i`);
  }
  res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
  res.end(js);
}

/* ---------- 群 ---------- */

/** 群列表要起 lark-cli —— 缓存住，别让每次刷新页面都去拉一遍 */
let chatCache: { at: number; list: Chat[] } | null = null;
async function chats(): Promise<Chat[]> {
  if (chatCache && Date.now() - chatCache.at < 300_000) return chatCache.list;
  const list = await listChats();
  chatCache = { at: Date.now(), list };
  return list;
}

/** 配了的机器人，主应用的在前。页面打开时拉一次，不缓存：在终端里刚加的，刷新就有。认不出来的（没开机器人能力）不列 */
async function bots(): Promise<{ app: string; name: string }[]> {
  const list = await Promise.all((await larkApps()).map((a) => botIdentity(a.appId).catch((e: any) => void log(`认不出机器人 ${a.name}: ${e.message}`))));
  return list.filter((b) => !!b).map((b) => ({ app: b.app, name: b.name })).sort((a, b) => Number(b.app === mainApp()) - Number(a.app === mainApp()));
}

/**
 * "最近有回话"的具体时间。接口不返回，只能一个群查一次（~1s），所以：
 * 只问最近活跃的前 24 个（够覆盖你真正会勾的群），全并发，结果缓存。
 * ponytail: 想给全部群都标上时间，就得翻页 + 分批并发，先看这 24 个够不够用
 */
const ACTIVITY_N = 24;
let actCache: { at: number; map: Record<string, string> } | null = null;
async function activity(): Promise<Record<string, string>> {
  if (actCache && Date.now() - actCache.at < 300_000) return actCache.map;
  const map = await chatActivity((await chats()).slice(0, ACTIVITY_N).map((c) => c.chatId));
  actCache = { at: Date.now(), map };
  return map;
}

/**
 * 系统的「选择文件夹」框。桌面版塞 Electron 的 dialog 进来（贴着窗口）；命令行版在 mac 上借 osascript 弹 Finder 的
 * （浮在最上层，但不抢焦点：要点一下。先 activate 的话会把起服务的终端拉到前面）。都没有就只能手填路径
 */
let pickFolder: (() => Promise<string | null>) | null = process.platform === 'darwin' ? finderPick : null;
function finderPick(): Promise<string | null> {
  return new Promise((res) => execFile('osascript', ['-e', 'POSIX path of (choose folder with prompt "选一个项目目录")'],
    (e, out) => res(e ? null : out.trim().replace(/(.)\/$/, '$1') || null)));   // 点取消 = 退出码非 0
}
export function setPickFolder(f: () => Promise<string | null>): void { pickFolder = f; }

/**
 * 模型下拉的候选：三个别名 + ~/.claude/settings.json 里 env 配的那几个模型名（网关环境下别名会被
 * 映射成别的，比如 sonnet → 网关自己的模型名，光给别名会误导）。只取 *MODEL 的值，token 之类不碰。
 */
function modelChoices(): string[] {
  const out = new Set<string>(TIERS);
  for (const [k, v] of Object.entries(settingsEnv())) if (/MODEL$/.test(k) && v) out.add(v);
  return [...out];
}

/** ~/.claude/settings.json 的 env（读不到就空）。只拿来看地址和模型名，token 之类不往外给 */
function settingsEnv(): Record<string, string> {
  try { return JSON.parse(readFileSync(resolve(claudeDir(), 'settings.json'), 'utf8')).env ?? {}; } catch { return {}; }
}

/** ~/.claude/settings.json 里的网关地址（只读地址，不碰 token）。没配 = claude 登录的账号（订阅） */
function defaultBaseUrl(): string {
  return settingsEnv().ANTHROPIC_BASE_URL || '订阅（claude 登录的账号）';
}

/* ---------- SSE ---------- */

/** SSE：先订阅再发快照，中间不会漏事件（单线程，同步写完快照才让出） */
function sse(res: ServerResponse, cfg: Config, db: Dbs): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  const send = (m: unknown) => res.write(`data: ${JSON.stringify(m)}\n\n`);

  const off = subscribe(send);
  send({ type: 'snapshot', jobs: withHistory(db) });
  send({ type: 'config', config: editorConfig(cfg) });
  res.on('close', off);
}

/**
 * 内存里的实时作业 + 落盘的历史。重启后逐条事件没了，页面按 session 去 /api/transcript 找回来。
 * ponytail: 快照把每个作业的事件也带上（最多 50×400 条），历史每个库 500 条（实测 400 条约 0.5MB），本机跑无所谓；
 * 哪天觉得慢就只带最近几条，其余按需拉
 */
function withHistory(db: Dbs): Job[] {
  const live = snapshot();
  const seen = new Set(live.map((j) => j.id));
  const past = [...db.user.recent(500).map((h) => jobFromRow(h, 'user')), ...db.bot.recent(500).map((h) => jobFromRow(h, 'bot'))]
    .filter((j) => !seen.has(j.id));
  return [...past, ...live];
}

/** 库里的一行 → 作业。没有逐条事件；posted 库里没存 —— "判了不用回"就等于没往群里发过，其余都发过 */
function jobFromRow(h: Handled, mode: ModeName): Job {
  // 定时任务跑的（见 runSchedule）：跟试跑一样没有原会话可回
  const cron = h.msgId.startsWith('cron-') ? h.who : undefined;
  return {
    id: h.msgId, chatId: h.chatId, who: h.who, q: h.q, project: '', mode, ...(cron && { test: true, cron }),
    status: h.status, answer: h.answer, error: h.error,
    events: [], startedAt: h.startedAt, endedAt: h.endedAt, session: h.session, reason: h.reason, judgeMeta: h.judgeMeta,
    posted: h.status !== 'skipped', sendError: h.sendError, ctx: h.ctx, out: h.out, seen: h.seen, oncall: h.oncall, bot: h.bot,
  };
}

/* ---------- 卡片预览 ---------- */

/** 把作业的事件流重新折成卡片 —— 跟群里真实发的走同一个 buildCard，预览不会漂移 */
export function cardForJob(job: Job, status: CardStatus): unknown {
  const b = new CardBuilder();
  b.chrono = job.mode === 'bot';
  for (const ev of job.events) b.push(ev);
  if (!b.text.trim() && job.answer) b.text = job.answer;
  return buildCard({
    who: job.cron ? `定时 · ${job.who}` : job.who, q: job.q, status,   // 跟定时任务第一次发的那张一个标题
    // 重启后从库里读回来的作业没有事件，session 只剩 job 上那个
    text: b.text, process: b.process, tools: b.tools, session: b.session || job.session, chrono: b.chrono,
    ms: job.endedAt && job.endedAt - job.startedAt, ctx: b.usage.ctx || job.ctx, out: b.usage.out || job.out,
    bare: !!job.cron,   // 定时任务只放正文，跟第一次发的一样
  });
}

function card(url: URL, res: ServerResponse, db: Dbs): void {
  const id = decodeURIComponent(url.pathname.slice('/api/card/'.length));
  const live = snapshot().find((j) => j.id === id);
  const past = live ? undefined : (['user', 'bot'] as const)
    .map((m) => { const h = db[m].get(id); return h && jobFromRow(h, m); })
    .find(Boolean);
  const job = live ?? past;
  if (!job) return void json(res, 404, { error: '没有这个作业' });

  const status = job.status as CardStatus;
  // 没开过话题的作业，卡片只是"攒着的样子"，群里其实什么都没有
  const posted = !!job.posted;
  json(res, 200, { card: cardForJob(job, status), status, live: !!live, posted, events: job.events.length });
}

/* ---------- 配置 ---------- */

/**
 * 一个入口的那份，外加每个绑过的会话实际用的模板（去掉 token），前端直接拿去显示。
 * `fallback` = 没单独绑的会话用的那套 —— 机器人谁找都回，多数会话走它。
 */
function modeView(cfg: Config, mode: ModeName) {
  const sc = scopeOf(cfg, mode);
  // apis 取叠完的（模板固定了哪个就只有它），页面上显示的才是真打到哪
  const pub = (id: string) => {
    const r = resolveChat(sc, id);
    return { ...cfg.templates[r.template], template: r.template, apis: r.apis.map((a) => a.name) };
  };
  return {
    on: sc.on, defaultTemplate: sc.defaultTemplate, chats: sc.chats, allP2p: sc.allP2p, allGroups: sc.allGroups, oncall: sc.oncall ?? {}, apps: sc.apps ?? {}, trigger: sc.trigger ?? 'at',
    resolved: Object.fromEntries(Object.keys(sc.chats).map((id) => [id, pub(id)])),
    fallback: pub(''),
  };
}

/** 配置面板读的东西。模板一律用 loadConfig 迁移 / 归一化后的值 */
export function editorConfig(cfg: Config) {
  return {
    templates: cfg.templates,
    /** ACP harness：名字 → 启动命令。在设置的「ACP」页改 */
    acp: cfg.acp ?? {},
    usesClaude: routingTemplates(cfg).some((t) => !t.agent || t.agent === 'claude'),
    /** API 来源（令牌只说有没有）。在设置的「API」页改 */
    apis: cfg.apis.map(publicApi),
    /** 可选：Google Gemini Decisions API（密钥只说有没有） */
    decisionApi: publicDecisionApi(cfg.decisionApi),
    decisionApiDefaults: { baseUrl: DECISION_API_BASE, model: DECISION_API_MODEL },
    schedules: cfg.schedules,
    /** 代理：选的哪种 + 环境变量 / 系统里各是什么（页面按选的那种算「现在走哪个」；账号密码打码） */
    proxy: cfg.proxy ?? { mode: 'env' },
    proxyInfo: { env: maskFound(envProxy()), system: maskFound(systemProxy()) },
    user: modeView(cfg, 'user'),
    /** name：连着的机器人叫什么，几个就顿号隔开（没开 / 还没认出来 = 空） */
    bot: { ...modeView(cfg, 'bot'), name: botInfo().map((b) => b.name).join('、') },
    pollMs: cfg.pollMs,
    maxJobs: cfg.maxJobs,
    /** 一个 API 来源都没配时 claude 打到哪 */
    ownClaude: `${defaultBaseUrl()}（~/.claude/settings.json）`,
    me: cfg.me,
    port: cfg.port,
    defaultPrompt: DEFAULT_SYSTEM_PROMPT,
    defaultJudge: DEFAULT_JUDGE_PROMPT,
    modes: PERMISSION_MODES,
    models: modelChoices(),
  };
}

const maskFound = (f: ProxyFound): ProxyFound => (f.url ? { ...f, url: maskProxy(f.url) } : f);

/**
 * 代理「测一下」：从这个进程按现在存上的代理打飞书开放平台和配了的网关（它们跟 claude、lark-cli 走同一个代理）。
 * 只看通不通、多快，不看返回什么 —— 401 / 404 也说明网络到了
 */
async function proxyTest(res: ServerResponse, cfg: Config): Promise<void> {
  const targets = [['飞书开放平台', 'https://open.feishu.cn'], ...cfg.apis.filter((a) => a.baseUrl).slice(0, 3).map((a) => [a.name, a.baseUrl!])];
  const results = await Promise.all(targets.map(async ([name, url]) => {
    const t0 = Date.now();
    try {
      const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(6000), redirect: 'manual' });
      return { name, url, ok: true, detail: `HTTP ${r.status}`, ms: Date.now() - t0 };
    } catch (e: any) {
      return { name, url, ok: false, detail: e.name === 'TimeoutError' ? '6 秒没连上' : (e.cause?.code || e.cause?.message || e.message), ms: Date.now() - t0 };
    }
  }));
  json(res, 200, { results });
}

/**
 * 真会跑起来的那些「会话 → 模板」：每个开着的入口的白名单；开了「所有私聊 / 所有群」的话，
 * 没勾的会话走默认模板，默认模板也算在用。@我 关着也照算它的白名单 —— 关只是暂停，配置得是好的
 */
function inUse(c: Pick<Config, 'templates' | 'user' | 'bot'>) {
  return (['user', 'bot'] as const).filter((k) => k === 'user' || c.bot.on).flatMap((k) => {
    const m = c[k];
    const ids = [...Object.keys(m.chats), ...(m.allP2p || m.allGroups ? [''] : [])];
    return ids.map((id) => resolveChat({ templates: c.templates, ...m }, id));
  });
}

/** 落盘 + 热更新 + 推给所有页面。返回用到的项目里不存在的路径 */
function commit(patch: Partial<EditableConfig & Pick<Config, 'apis' | 'decisionApi' | 'schedules' | 'proxy'>>, cfg: Config, pool: Pool): string[] {
  saveConfig(patch);
  // 热更新：轮询循环每轮读 cfg.pollMs（当前这一觉睡完就换），并发上限直接改 Pool
  Object.assign(cfg, loadConfig(), { me: cfg.me }); // me 不在文件里，是启动时从 lark-cli 认的
  pool.resize(cfg.maxJobs);
  broadcast({ type: 'config', config: editorConfig(cfg) });
  return [...new Set(inUse(cfg).map((r) => r.project))]
    .filter((p) => p && !existsSync(expandProject(p)))
    .map((p) => `路径不存在：${p}`);
}

/** 真会跑的会话里有没有落到"没配项目"的模板上 —— 挡在这儿，别让空 cwd 起 claude */
function noProjectError(next: Pick<Config, 'templates' | 'user' | 'bot'>): string | undefined {
  const names = [...new Set(inUse(next).filter((r) => !r.project).map((r) => r.template))];
  if (!names.length) return;
  return `模板「${names.join('」「')}」没配项目，先去设置里填上`;
}

/**
 * 页面上传来的 API 来源表（设置 → Claude Code 里改的，跟着保存条走）。没传 = 不动。
 * 改了名的按 from 认：令牌找回来，固定用它的模板跟着改名；删掉的，固定用它的模板就不固定了（sanitizeConfig 里按新表验）
 */
export function apisFrom(body: any, cfg: Pick<Config, 'apis'>): { apis: Api[]; errors: string[]; renamed: Map<string, string> } | undefined {
  if (!Array.isArray(body?.apis)) return undefined;
  const { apis, errors } = sanitizeApis(body.apis, cfg.apis);
  const renamed = new Map<string, string>();
  for (const o of body.apis) if (typeof o?.from === 'string' && o.from !== String(o.name ?? '').trim()) renamed.set(o.from, String(o.name).trim());
  return { apis, errors, renamed };
}

/** 页面上传来的 Google Decisions API 配置。没传 = 不动；apiKey 没传 = 沿用已存的，传空串才是清掉 */
export function decisionApiFrom(body: any, cfg: Pick<Config, 'decisionApi'>): { decisionApi?: DecisionApi; error?: string } | undefined {
  if (!body || !Object.hasOwn(body, 'decisionApi')) return undefined;
  return sanitizeDecisionApi(body.decisionApi, cfg.decisionApi);
}

/** 设置面板保存：模板 + 通用 + 白名单 + API 来源整份。前端传来的东西一律不信 */
async function save(body: any, res: ServerResponse, cfg: Config, pool: Pool): Promise<void> {
  const a = apisFrom(body, cfg);
  if (a?.errors.length) return void json(res, 400, { error: a.errors.join('；') });
  const d = decisionApiFrom(body, cfg);
  if (d?.error) return void json(res, 400, { error: d.error });
  // 没传 = 不动（别的地方的保存不该把定时任务清掉）
  const sch = Array.isArray(body?.schedules) ? sanitizeSchedules(body.schedules) : undefined;
  if (sch?.errors.length) return void json(res, 400, { error: sch.errors.join('；') });
  const px = body?.proxy ? sanitizeProxy(body.proxy) : undefined;   // 没传 = 不动
  if (px?.error) return void json(res, 400, { error: px.error });
  if (a) for (const t of Object.values<any>(body?.templates ?? {})) if (t && a.renamed.has(t.api)) t.api = a.renamed.get(t.api);
  const next = sanitizeConfig(body, a ? { ...cfg, apis: a.apis } : cfg);
  const err = noProjectError(next);
  if (err) return void json(res, 400, { error: err });
  const warnings = commit({ ...next, ...(a ? { apis: a.apis } : {}), ...(d ? { decisionApi: d.decisionApi } : {}), ...(sch ? { schedules: sch.schedules } : {}), ...(px ? { proxy: px.proxy } : {}) }, cfg, pool);
  log(`config saved: @我 ${next.user.on ? `${Object.keys(next.user.chats).length} 个会话` : '关'}, @机器人 ${next.bot.on ? '开' : '关'}, ${Object.keys(next.templates).length} 个模板`);
  json(res, 200, { ok: true, warnings });
}

/**
 * 会话头上那个开关 / 模板下拉：只改这一个会话的这一个入口，立刻生效。on=false = 移出白名单（机器人的 oncall 也跟着关）。
 * 带 oncall 的只动「新话题也回」（只有 @机器人 有）：字符串 = 开，值是前缀（空 = 全回）；false = 关。
 * 带 app 的只动「这个群用哪个机器人」：appId，空串 = 不指定。它得已经在群里，不然这个群就没人回了。
 * 不走整份保存 —— 设置面板里可能还有没保存的改动，这里不该把它们带出去。
 */
async function setChat(body: any, res: ServerResponse, cfg: Config, pool: Pool): Promise<void> {
  const id = String(body?.chatId ?? '').trim();
  if (!id) return void json(res, 400, { error: '缺 chatId' });
  const mode: ModeName = body?.mode === 'bot' ? 'bot' : 'user';
  const chats = { ...cfg[mode].chats };
  const off = body?.on === false;
  const flip = body?.oncall === false || typeof body?.oncall === 'string';
  if (flip && mode !== 'bot') return void json(res, 400, { error: '只有 @机器人 能接新话题' });
  const pick = typeof body?.app === 'string';
  const apps = { ...cfg[mode].apps };
  if (pick) {
    if (mode !== 'bot' || !id.startsWith('oc_')) return void json(res, 400, { error: '只有 @机器人 的群能指定机器人' });
    if (!body.app) delete apps[id];
    else {
      try {
        if (!(await botChats(body.app)).includes(id)) return void json(res, 400, { error: '它还不在这个群里，先在飞书把它拉进群，再来选' });
      } catch (e: any) {
        return void json(res, 400, { error: `查不到它进了哪些群：${e.message}` });
      }
      apps[id] = body.app;
    }
  }
  const oncall = { ...cfg[mode].oncall };
  if (off || body?.oncall === false) delete oncall[id];
  else if (flip) oncall[id] = body.oncall;
  if (off) delete chats[id];
  else if (!flip && !pick) chats[id] = typeof body?.template === 'string' ? body.template : (chats[id] ?? '');
  const next = sanitizeConfig({ ...cfg, [mode]: { ...cfg[mode], chats, oncall, apps } }, cfg);
  const m: Mode = next[mode];
  if (!off && !resolveChat({ templates: next.templates, ...m }, id).project) {
    return void json(res, 400, { error: `模板「${resolveChat({ templates: next.templates, ...m }, id).template}」没配项目，先去设置里填上` });
  }
  const warnings = commit({ [mode]: m }, cfg, pool);
  log(`chat ${id} ${mode === 'bot' ? '@机器人' : '@我'}: ${off ? '关' : `开（${resolveChat(scopeOf(cfg, mode), id).template}${cfg[mode].oncall?.[id] === undefined ? '' : `，新话题也回：${cfg[mode].oncall[id] || '全部'}`}${cfg[mode].apps?.[id] ? `，机器人 ${cfg[mode].apps[id]}` : ''}）`}`);
  json(res, 200, { ok: true, warnings });
}

/* ---------- 试跑 ---------- */

/** 试跑可以指定模板（设置里「用这个模板试跑」）：只这一次当这个会话绑了它，不改配置 */
function trialScope(cfg: Config, body: any, chatId: string): Scope {
  const sc = scopeOf(cfg, body?.mode === 'bot' ? 'bot' : 'user');
  const t = typeof body?.template === 'string' ? body.template : '';
  return t && cfg.templates[t] ? { ...sc, chats: { ...sc.chats, [chatId]: t } } : sc;
}

function run(body: any, res: ServerResponse, cfg: Config, pool: Pool, db: Dbs): void {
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

  json(res, 200, { id: runTest(sc, pool, db[mode], { chatId, project, prompt, resume: resume || undefined, mode, replyTo: replyTo || undefined }) });
}

/** 真消息的「再跑一次」：回原会话、用原身份重新处理（见 rerunMessage）。试跑的没有原会话，还是走 /api/run */
async function rerun(body: any, res: ServerResponse, cfg: Config, pool: Pool, db: Dbs): Promise<void> {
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
async function resend(body: any, res: ServerResponse, cfg: Config, db: Dbs): Promise<void> {
  const id = String(body?.id ?? '');
  const mode: ModeName = body?.mode === 'bot' ? 'bot' : 'user';
  const live = snapshot().find((j) => j.id === id);
  const row = live ? undefined : db[mode].get(id);
  const job = live ?? (row && jobFromRow(row, mode));
  if (!job) return void json(res, 404, { error: '找不到这条作业' });
  if (job.status === 'running') return void json(res, 409, { error: '还在跑，等它跑完' });
  if (!job.answer) return void json(res, 409, { error: '没有结论可发，用「再跑一次」' });
  const as = mode === 'bot' ? botAs(job.bot) : 'user';   // 当时哪个机器人接的就还是它
  // 只是卡片的问题（CC 本身跑成了）就是「已完成」；CC 也没跑完就照实发「已中断」
  const card = cardForJob(job, !job.error || job.error.startsWith('飞书卡片') ? 'done' : 'failed');
  try {
    if (job.test) {
      // 定时任务回它的会话、用它的身份；别的发给我自己
      const to = job.cron && job.chatId ? job.chatId : cfg.me;
      if (!to) throw new Error('飞书还没登录（lark-cli），认不出你是谁');
      const msg = await sendCard(to, card, job.cron ? as : 'user');
      if (job.cron) db[mode].delivered(id, msg);
    } else {
      if (!/^om_[\w-]+$/.test(id)) throw new Error('消息 id 不对');
      const m = await fetchMessage(id, job.oncall ? 'user' : as);   // oncall 的没 @机器人，它没权限读
      if (!m) throw new Error('原消息取不到了：被撤回了，或者没权限');
      db[mode].delivered(id, await replyCard(id, card, m.chat_type !== 'p2p', as));
    }
  } catch (e: any) {
    return void json(res, 502, { error: `还是没发出去：${e.message}` });
  }
  log(`web 重发 ${id}`);
  const patch = { status: 'done' as const, error: undefined, sendError: undefined, posted: true };
  if (live) finishJob(id, patch);
  else { const { events, ...meta } = { ...job, ...patch }; broadcast({ type: 'job', job: meta }); } // 历史作业不在内存里，直接推给页面
  json(res, 200, { ok: true });
}

/** 后台终止一个在跑的作业（群里 @ 的或试跑的） */
/** 失败的看过了：内存里的（开着的页面跟着减计数）和库里的（重启后还算看过）都记上。试跑不落库，只记内存 */
export function see(body: any, res: ServerResponse, db: Dbs): void {
  const id = String(body?.id ?? '');
  if (!id) return void json(res, 400, { error: '缺 id' });
  markSeen(id);
  db.user.see(id);
  db.bot.see(id);
  json(res, 200, { ok: true });
}

function stop(body: any, res: ServerResponse): void {
  const id = String(body?.id ?? '');
  if (!stopJob(id)) return void json(res, 409, { error: '没在跑（跑完了，或者还在判定那一两秒，稍后再点）' });
  log(`web 终止 ${id}`);
  json(res, 200, { ok: true });
}

/**
 * 只看判定：这句话丢进这个会话会被判成什么。调提示词时用，不起 CC、不发飞书。
 * 当成"新问题"判（不是追问）；@ 只算 @ 了我。
 */
async function judge(body: any, res: ServerResponse, cfg: Config): Promise<void> {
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

/* ---------- 定时任务 ---------- */

/** 编辑框里的 cron：校验 + 算接下来几次 */
function cron(body: any, res: ServerResponse): void {
  const expr = String(body?.cron ?? '').trim();
  try {
    parseCron(expr);
  } catch (e: any) {
    return void json(res, 400, { cron: expr, error: e.message });
  }
  json(res, 200, { cron: expr, next: nextRuns(expr).map((d) => d.getTime()) });
}

/**
 * 改一个定时任务，立刻生效（左栏点进定时任务后，中栏那排开关 / 编辑框 / 删掉）。跟会话头上的开关一样不走整份保存 ——
 * 设置里可能还有没保存的改动。from = 原来的名字（新建不传）；delete = 删掉它。放回原位置，左栏顺序不跳
 */
function setSchedule(body: any, res: ServerResponse, cfg: Config, pool: Pool): void {
  const from = String(body?.from ?? '');
  const i = from ? cfg.schedules.findIndex((x) => x.name === from) : -1;
  if (from && i < 0) return void json(res, 404, { error: `没有定时任务「${from}」（可能刚被删了）` });
  const next: unknown[] = [...cfg.schedules];
  if (body?.delete) next.splice(i, 1);
  else if (i >= 0) next[i] = body?.schedule;
  else next.push(body?.schedule);
  const { schedules, errors } = sanitizeSchedules(next);
  if (errors.length) return void json(res, 400, { error: errors.join('；') });
  commit({ schedules }, cfg, pool);
  log(`定时任务 ${body?.delete ? `删了「${from}」` : `${from ? '改了' : '加了'}「${schedules[i >= 0 ? i : schedules.length - 1].name}」`}`);
  json(res, 200, { ok: true });
}

/** 「立即跑一次」：跑存着的那份，不等 cron */
function runNow(body: any, res: ServerResponse, cfg: Config, pool: Pool, db: Dbs): void {
  const s = cfg.schedules.find((x) => x.name === String(body?.name ?? ''));
  if (!s) return void json(res, 404, { error: '没有这个定时任务' });
  const id = runSchedule(cfg, pool, db[s.mode ?? 'user'], s);
  if (!id) return void json(res, 409, { error: '上一次还没跑完' });
  json(res, 200, { id });
}

/* ---------- 实际生效 ---------- */

/** 页面上那份模板 + 那份 API 来源表（都可能还没保存）→ 实际会怎么跑 */
function explain(body: any, res: ServerResponse, cfg: Config): void {
  const a = apisFrom(body, cfg);
  const d = decisionApiFrom(body, cfg);
  const merged: Config = {
    ...cfg,
    ...(a ? { apis: a.apis } : {}),
    ...(d && !d.error ? { decisionApi: d.decisionApi } : {}),
    // 页面上还没存的 harness 表也算（刚登记 / 改名的）
    ...(body?.acp && typeof body.acp === 'object' ? { acp: sanitizeConfig({ acp: body.acp }, cfg).acp } : {}),
  };
  json(res, 200, { lines: explainTemplate(merged, body?.template) });
}

export interface Line { k: string; v: string; bad?: boolean; code?: boolean }
/** 各执行器原生权限取值的说明（页面上的下拉也是这几句） */
const PERM_CN: Record<string, string> = {
  plan: '只读规划：看代码、出方案，不改文件', manual: '要权限的操作都得人批，飞书里没人点 = 拒绝；只能做 settings 里预先放行的',
  dontAsk: '不问：settings 里没预先放行的一律拒绝', acceptEdits: '改文件直接批；跑命令等别的要权限的操作拒绝（没人点）',
  auto: '分类器审核每个操作，常规的直接做，危险的拦下', bypassPermissions: '不做任何确认，什么都能执行 —— 只给自己用的模板',
  'read-only': '命令只能读文件', 'workspace-write': '能改项目目录里的文件；联网、改目录外的要审批', 'danger-full-access': '不进沙箱，什么命令都能跑 —— 只给自己用的模板',
  untrusted: '除了它认为安全的只读命令，都要申请，由 Codex 自动审核', 'on-request': '模型觉得需要时申请（比如越过沙箱），由 Codex 自动审核（飞书里没人点）',
  never: '从不申请：沙箱拦下的直接失败，结果告诉模型',
};
const TIER_CN: Record<string, string> = { default: '标准', priority: 'Fast' };
const hhmm = (t: number) => new Date(t).toTimeString().slice(0, 5);

/**
 * 模板实际会怎么跑 —— 设置页模板顶上「实际会怎么跑」那块。传的是页面上**还没保存**的那份，
 * 用跑的时候同一套函数算（resolveChat / argsFor / apiEnv / judgeTargets）：哪个字段被谁盖了、判定打不打得到，以这里为准，页面不自己猜
 */
export function explainTemplate(cfg: Config, draft: unknown): Line[] {
  const t = sanitizeConfig({ templates: { x: draft } }, cfg).templates.x;
  const sc = { chats: {}, templates: { x: t }, defaultTemplate: 'x', apis: cfg.apis, acp: cfg.acp };
  const r = resolveChat(sc, '');
  const order = inOrder(r.apis);
  const out: Line[] = [];
  const add = (k: string, v: string, bad = false, code = false) => out.push({ k, v, ...(bad && { bad }), ...(code && { code }) });

  const path = r.project && expandProject(r.project);
  add('项目', !path ? '没选：用这个模板的会话不会跑' : existsSync(path) ? path : `${path}（不存在）`, !path || !existsSync(path));
  if (r.agent === 'acp') {
    add('执行器', r.acpCommand ? `ACP：${r.acpAgent}（${r.acpCommand}），用它自己的登录和 MCP，不走「API 来源」`
      : r.acpAgent ? `ACP：「${r.acpAgent}」已经不在 ACP 列表里，跑不了` : 'ACP：没选 harness，跑不了', !r.acpCommand);
    add('权限', (r.acpMode ? `它的 ${r.acpMode} 模式` : '没选：用它认得的安全模式（default / plan）') + '。它来问的：读文件、搜索、查网页放行，其余拒绝（飞书里没人点）');
    add('模型', (r.model || '跟随它自己的默认') + (r.acpEffort ? ` · 推理强度 ${r.acpEffort}` : ''));
  } else if (r.agent === 'codex') {
    add('执行器', 'Codex：用本机 Codex 自己的登录、模型和 MCP，不走「API 来源」');
    add('沙箱', `${r.codexSandbox}：${PERM_CN[r.codexSandbox]}`, r.codexSandbox === 'danger-full-access');
    add('审批', `${r.codexApproval}：${PERM_CN[r.codexApproval]}`);
    add('模型', (r.model || '跟随 Codex 设置') + (r.codexEffort ? ` · 推理强度 ${r.codexEffort}` : '')
      + ` · 速度 ${r.codexTier ? TIER_CN[r.codexTier] ?? r.codexTier : '跟随 Codex 设置'}`);
  } else {
    add('执行器', 'Claude Code');
    add('权限', `${r.permissionMode}：${PERM_CN[r.permissionMode] ?? ''}`, r.permissionMode === 'bypassPermissions');
    const tired = order.filter((a) => restingUntil(a.name)).map((a) => `「${a.name}」刚出过问题，歇到 ${hhmm(restingUntil(a.name)!)}，排到最后`);
    add('API', !order.length ? `没配来源，跟 claude 自己的配置走：${defaultBaseUrl()}`
      : (t.api ? `固定用「${t.api}」，出问题也不换` : `${order.map((a) => `「${a.name}」`).join(' → ')}，出问题自动换下一个`)
        + (tired.length ? `。${tired.join('；')}` : ''));
    const [model, warn] = modelLine(r.model, t.claudeSettings, order);
    add('模型', model, warn);
    const s = claudeSettingsFor(sc, '', order[0]);
    add('命令行', ['claude', ...argsFor(sc, '', s ? '<合成的 settings 文件>' : undefined)].join(' '), false, true);
    for (const c of conflicts(r.claudeArgs, t.claudeSettings, order, !!r.model)) add('冲突', c, true);
  }
  if (!r.judge) add('判定', '关：每条都直接交给执行器');
  else {
    const dt = decisionTarget(cfg.decisionApi);
    const ts = judgeTargets(order, cfg.decisionApi?.llm);
    const gwText = ts.map(({ name, model }) => `${name ?? 'claude 自己配的网关'}上的 ${model}`).join('，不行换 ');
    if (dt) add('判定', `Google Decisions API（${dt.model}）${gwText ? `，不行回退到 ${gwText}` : ''}`);
    else if (cfg.decisionApi?.on) {
      add('判定', gwText
        ? `Google Decisions API 已开启但还没填 API Key，当前回退到 ${gwText}`
        : 'Google Decisions API 已开启但还没填 API Key，且没有网关可回退：每条都会按「要回」处理', true);
    } else if (!ts.length) {
      add('判定', '没有网关可打（订阅不能直接调 API）：每条都会按「要回」处理。去「判定」页填一个接口，或者关掉判定', true);
    } else add('判定', gwText);
  }
  return out;
}

/** 模型那一行：档位在每个来源上叫什么、写死的全名、跟 settings 走的默认。第二个值 = 要不要标出来 */
export function modelLine(model: string, cs: Record<string, unknown> | undefined, order: Api[]): [string, boolean] {
  const base = { ...settingsEnv(), ...(cs?.env as Record<string, string> | undefined) };
  const envOf = (a?: Api): Record<string, string> => ({ ...base, ...(a ? apiEnv(a) : {}) });
  const where = (a?: Api) => (a ? `「${a.name}」上` : '');
  const tierOn = (tier: (typeof TIERS)[number], a?: Api) => envOf(a)[tierEnv(tier)];
  if (isTier(model)) {
    const on = order.length ? order : [undefined];
    return [`${model} 档：` + on.map((a) => `${where(a)}${tierOn(model, a) ? `叫 ${tierOn(model, a)}` : '用 Claude Code 自己的名字'}`).join('，'), false];
  }
  // 写死名字只在有得换的时候要当心：换到下一个来源，它未必认这个名字
  const more = order.length > 1 ? '；换到下一个来源未必认，改成选档位更稳' : '';
  if (model) return [`${model}（写死的全名，每个来源都原样发，不走档位映射${more}）`, !!more];
  if (base.ANTHROPIC_MODEL) return [`ANTHROPIC_MODEL=${base.ANTHROPIC_MODEL}（settings 里写的，每个来源都原样发${more}）`, !!more];
  const on = order.length ? order : [undefined];
  return ['Claude Code 默认档：' + on.map((a) => {
    const [o, s] = [tierOn('opus', a), tierOn('sonnet', a)];
    return `${where(a)}${!o && !s ? '用自己的名字' : o === s ? `叫 ${o}` : `opus→${o || '原名'} / sonnet→${s || '原名'}`}`;
  }).join('，'), false];
}

/** 「高级」里写的东西跟正式字段打架的地方：额外参数抢 --model / 权限，settings 的 env 被来源盖掉 */
export function conflicts(args: string[], cs: Record<string, unknown> | undefined, order: Api[], hasModel: boolean): string[] {
  const has = (f: string) => args.some((x) => x === f || x.startsWith(`${f}=`));
  const out: string[] = [];
  if (hasModel && has('--model')) out.push('额外参数里的 --model 不起作用：「模型」排在后面，以它为准');
  if (has('--permission-mode')) out.push('额外参数里的 --permission-mode 不起作用：以「权限」为准');
  if (has('--dangerously-skip-permissions')) out.push('额外参数里有 --dangerously-skip-permissions：不管「权限」选了什么都全放开');
  if (has('--settings')) out.push('额外参数里的 --settings 跟合成的那份会打架：要叠的设置写进「Claude Code settings」');
  const over = new Set(order.flatMap((a) => Object.keys(apiEnv(a))));
  const lost = Object.keys((cs?.env as object | undefined) ?? {}).filter((k) => over.has(k));
  if (lost.length) out.push(`Claude Code settings 的 env 里 ${lost.join('、')} 会被 API 来源盖掉`);
  return out;
}

/* ---------- 杂 ---------- */

async function readBody(req: any): Promise<any> {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  try { return JSON.parse(raw || '{}'); } catch { return {}; }
}

function json(res: ServerResponse, code: number, data: unknown): void {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
