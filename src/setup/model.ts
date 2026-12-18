import { bin } from '../bins.ts';
import { codexConnection } from '../codex.ts';
import { apiEnv, JUDGE_MODEL, publicApi, resolveChat, sanitizeApis, sanitizeDecisionApi, type Api, type Config, type Template } from '../config.ts';
import { callJudge, decisionTarget, DECISION_CN, DEFAULT_JUDGE_PROMPT, judgeInput, judgeTargets, pingDecisionApi, pingGateway } from '../judge.ts';
import { apiHealth } from '../pipeline.ts';
import { run, why } from './command.ts';
import { progress, type Check, type Handler, type Section } from './types.ts';

const keyOf = (a: Api) => JSON.stringify([a.kind, a.baseUrl, a.token, a.models]);

/**
 * 网关上要测的模型名 → 哪几档用它。opus / sonnet 只测填了映射的（没填的用 Claude Code 自己的名字，
 * 具体叫什么随版本变，测不了）；haiku 那档判定和 claude 的后台小任务都要用，没填也测原名
 */
export function probeNames(a: Api): [string, string[]][] {
  const m = new Map<string, string[]>();
  const add = (name: string, tier: string) => m.set(name, [...(m.get(name) ?? []), tier]);
  if (a.models?.opus) add(a.models.opus, 'opus');
  if (a.models?.sonnet) add(a.models.sonnet, 'sonnet');
  add(a.models?.haiku || JUDGE_MODEL, 'haiku');
  return [...m];
}

/** 把网关上要用到的名字都打一遍。一个不认就算没通：说清是哪档、在「快」「强」哪格改 */
async function probeGateway(a: Api): Promise<{ ok: boolean; detail: string; ms: number }> {
  const names = probeNames(a);
  const rs = await Promise.all(names.map(([n]) => pingGateway(n, { baseUrl: a.baseUrl!, token: a.token })));
  const ok = rs.every((r) => r.ok);
  const detail = names.map(([n, tiers], i) => `${tiers.join(' / ')} → ${n} ${rs[i].ok ? '✓' : `✗ ${rs[i].detail}`}`).join('；')
    + (ok ? '' : '。不认的那档在这个来源上填它认的模型名');
  return { ok, detail, ms: Math.max(...rs.map((r) => r.ms)) };
}

/** 上次测的结果。向导每次刷新都调 sections()，不能每次真打一遍 —— 配置变了（key 对不上）才重测 */
let tested: { key: string; ok: boolean; detail: string } | undefined;
let testing = '';

/** 向导只看第一个来源（平时用的就是它），后面的是备用 */
function gatewaySection(cfg: Config): Section {
  const check = (state: Check['state'], detail: string): Section =>
    ({ id: 'model', title: '模型', checks: [{ id: 'gateway', label: 'API 来源', state, detail }] });
  const a = cfg.apis[0];
  if (!a) return check('missing', '还没配：网关或 Claude 订阅，至少一个');
  const more = cfg.apis.length > 1 ? `；另有 ${cfg.apis.length - 1} 个备用，出问题自动换` : '';
  if (a.kind === 'subscription') return check('ok', `「${a.name}」Claude 订阅${more}`);
  if (!a.token) return check('missing', `「${a.name}」还没填令牌`);
  const key = keyOf(a);
  if (tested?.key === key) return check(tested.ok ? 'ok' : 'error', `「${a.name}」${tested.detail}${more}`);
  if (testing !== key) {
    testing = key;
    void probeGateway(a).then((r) => {
      tested = { key, ok: r.ok, detail: r.detail };
      if (testing === key) testing = '';
      progress('model', r.detail, { ok: r.ok });
    });
  }
  return check('running', '正在测网关…');
}

/** 测一个来源通不通。网关把要用到的模型名都打一下；订阅不能直接调 API（令牌只认 Claude Code），让 claude 自己答一句 */
async function testApi(a: Api): Promise<{ ok: boolean; detail: string; ms?: number }> {
  if (a.kind === 'gateway') return probeGateway(a);
  const t0 = Date.now();
  const env = { ...process.env, ...apiEnv(a) };
  const r = await run(bin('claude'), ['-p', '只回一个字：好'], { env, timeout: 90_000 });
  return r.code === 0 ? { ok: true, detail: `通了：${r.out.trim().slice(0, 40)}`, ms: Date.now() - t0 } : { ok: false, detail: why(r) };
}

/** 测表里的一条（可能刚改、还没存）。令牌没传就用存着的那个（改过名的按 from 找） */
const testOne: Handler = async (body, { cfg }) => {
  const { apis, errors } = sanitizeApis([body], cfg.apis);
  if (!apis[0]) return { ok: false, error: errors[0] ?? '填得不对' };
  // 包一层：测不通不算接口出错（ok:false 页面会当成异常抛）
  return { result: await testApi(apis[0]) };
};

/**
 * 测判定（可能刚改、还没存）。选的 Google：apiKey 没传沿用已存的或环境变量 GEMINI_API_KEY。
 * 选的大模型接口：真判一句示例话，看它能不能给出认得的结论（只打第一个接口）
 */
const testDecisionApi: Handler = async (body, { cfg }) => {
  const { decisionApi, error } = sanitizeDecisionApi(body, cfg.decisionApi);
  if (error) return { ok: false, error };
  if (!decisionApi?.on) {
    const [t] = judgeTargets(cfg.apis, decisionApi?.llm);
    if (!t) return { ok: false, error: 'API 来源里没有网关（订阅不能直接调 API），自己填一个接口' };
    const input = judgeInput({ meName: '我', sender: '同事', p2p: false, others: [], followUp: false, content: '帮我看下下单接口为什么一直报 500' });
    const t0 = Date.now();
    try {
      const v = await callJudge(t.model, DEFAULT_JUDGE_PROMPT, input, t.gw);
      return { result: { ok: true, detail: `${t.name ?? 'claude 自己配的网关'} · ${t.model} 判成「${DECISION_CN[v.decision]}」：${v.reason}`, ms: Date.now() - t0 } };
    } catch (e: any) {
      return { result: { ok: false, detail: e.message, ms: Date.now() - t0 } };
    }
  }
  const apiKey = (decisionApi?.apiKey || process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return { ok: false, error: '先填一个 Google AI Studio API Key' };
  return { result: await pingDecisionApi({ apiKey, baseUrl: decisionApi?.baseUrl, model: decisionApi?.model }) };
};

/** 开了「先判定」却没处可打的模板（没开 Google Decisions API，也只有订阅、settings.json 里没令牌）：每条都会按要回处理，等于白开 */
export function judgeless(cfg: Pick<Config, 'templates' | 'apis' | 'decisionApi'>, templates: Template[]): string[] {
  if (decisionTarget(cfg.decisionApi)) return [];
  const names = Object.entries(cfg.templates).filter(([, t]) => templates.includes(t) && t.judge).map(([n]) => n);
  return names.filter((n) => !judgeTargets(resolveChat({ chats: {}, templates: cfg.templates, defaultTemplate: n, apis: cfg.apis }, '').apis, cfg.decisionApi?.llm).length);
}

export async function modelSection(cfg: Config, templates: Template[], claude: boolean): Promise<Section> {
  const model: Section = claude || (templates.some((t) => t.judge) && !decisionTarget(cfg.decisionApi)) ? gatewaySection(cfg) : {
    id: 'model', title: '模型', checks: [],
  };
  const lost = judgeless(cfg, templates);
  if (lost.length) model.checks.push({ id: 'judge', label: '判定', state: 'missing',
    detail: `模板「${lost.join('」「')}」开了先判定，但没有可用的判定接口（订阅不能直接调 API）：每条都会按要回处理。可以在设置 → 常规里开 Google Decisions API、加一个网关，或者在模板里关掉判定`,
    optional: true });
  if (templates.some(t => t.agent === 'codex')) {
    const check: Check = { id: 'codex', label: 'Codex App Server', state: 'ok' };
    try { check.detail = await codexConnection(); }
    catch (e: any) { check.state = 'error'; check.detail = e.message; }
    model.checks.push(check);
  }
  return model;
}

export const modelRoutes: Record<string, Handler> = {
  'GET /api/setup/model': async (_b, { cfg }) => ({
    apis: cfg.apis.map(publicApi),
    health: Object.fromEntries(cfg.apis.flatMap((a) => { const h = apiHealth(a.name); return h ? [[a.name, h]] : []; })),
  }),
  'POST /api/setup/apis/test': testOne,
  'POST /api/setup/decision-api/test': testDecisionApi,
};
