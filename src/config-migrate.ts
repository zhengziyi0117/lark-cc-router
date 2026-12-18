import type { Api, Gateway, Template } from './config.ts';

/** 老格式留在顶层的场景字段，migrate 会把它们提到模板上 */
const LEGACY_SCENARIO_KEYS = ['project', 'permissionMode', 'self', 'claudeArgs', 'systemPrompt'] as const;

/**
 * 老格式的顶层场景字段 → 提到模板上。就地改传进来的对象并返回它。
 *
 * **幂等**：迁完把老键删掉，所以重复调用结果一样，而且下次 saveConfig 回写时文件就干净了。
 * 老格式里提示词是"顶层完整 + 模板追加"两份拼起来的，这里逐模板拼回去，语义不变；
 * 两份一模一样（web UI 预填的锅，实际发出去就是同一段发两遍）就只留一份。
 */
export function migrateLegacy(raw: Record<string, any>): Record<string, any> {
  const legacy = LEGACY_SCENARIO_KEYS.some((k) => k in raw);
  if (!legacy) return raw;

  const templates: Record<string, Template> = raw.templates ?? { 通用: {} };
  const base = typeof raw.systemPrompt === 'string' ? raw.systemPrompt.trim() : '';

  for (const t of Object.values(templates)) {
    if (raw.project && !t.project) t.project = raw.project;
    if (raw.permissionMode && !t.permissionMode) t.permissionMode = raw.permissionMode;
    if (raw.self === true && t.self === undefined) t.self = true;
    if (Array.isArray(raw.claudeArgs) && raw.claudeArgs.length && !t.claudeArgs) t.claudeArgs = raw.claudeArgs;
    if (base) {
      const own = (t.prompt ?? '').trim();
      t.prompt = own === base ? base : own ? `${base}\n\n${own}` : base;
    }
  }
  raw.templates = templates;
  for (const k of LEGACY_SCENARIO_KEYS) delete raw[k];
  return raw;
}

/**
 * 老格式 → 现在的格式。就地改并返回，**幂等**（迁完老键就没了）。
 *
 *   - 顶层场景字段 → 模板（migrateLegacy）
 *   - `judges` + 模板 `judge: "名字"` → 模板 `judge: "提示词"`；`gateways` 同理内联成对象
 *   - 顶层 `gateway` + 模板各自的 `gateway` → `apis`（按顺序用的 API 来源表）；配了自己网关的模板固定用它（`api`）
 *   - 来源的 `model` + 顶层 `judgeModel` → 来源的 `models`（档位 → 名字）
 *   - 模板 `readonly: true` → `permissionMode: "plan"`
 *   - `chats`：数组 / `{ template, p2p, project… }` → `id → 模板名`。会话级覆盖不要了，丢了的打一行日志
 */
export function migrate(raw: Record<string, any>): Record<string, any> {
  migrateLegacy(raw);
  // 任务指令只认模板，不把旧任务的内容写进可能共用的模板。
  if (Array.isArray(raw.schedules)) for (const s of raw.schedules) delete s?.prompt;
  const judges = raw.judges && typeof raw.judges === 'object' ? raw.judges : {};
  const gateways = raw.gateways && typeof raw.gateways === 'object' ? raw.gateways : {};
  for (const t of Object.values<any>(raw.templates ?? {})) {
    if (!t || typeof t !== 'object') continue;
    // 名字引用（老）→ 内容本身。已经是提示词 / 对象的（新）原样留着
    if (typeof t.judge === 'string' && 'judges' in raw) {
      if (judges[t.judge]) t.judge = judges[t.judge];
      else delete t.judge;
    }
    if (typeof t.gateway === 'string') {
      if (gateways[t.gateway]?.baseUrl) t.gateway = gateways[t.gateway];
      else delete t.gateway;
    }
    if ('readonly' in t) {
      if (t.readonly === true) t.permissionMode = 'plan';
      delete t.readonly;
    }
  }
  delete raw.judges; delete raw.gateways; delete raw.judgeGateway;

  // 0.2.20 的 ACP 模板直接写启动命令（acpCommand）→ 登记成 harness（名字取命令的第一个词），模板按名字选用
  for (const t of Object.values<any>(raw.templates ?? {})) {
    if (!t || typeof t.acpCommand !== 'string') continue;
    const cmd = t.acpCommand.trim();
    raw.acp = raw.acp && typeof raw.acp === 'object' ? raw.acp : {};
    const found = Object.keys(raw.acp).find((k) => raw.acp[k] === cmd);
    const base = cmd.split(/\s+/)[0]?.split(/[\\/]/).pop() || 'acp';
    let name = found ?? base;
    for (let i = 2; !found && raw.acp[name]; i++) name = base + i;
    if (cmd) { raw.acp[name] = cmd; t.acpAgent ??= name; }
    delete t.acpCommand;
  }
  // 0.2.20 的三档（acpPermission）→ 改成直接选它的模式。各家模式名不知道，去掉 = 落回最安全的默认
  for (const t of Object.values<any>(raw.templates ?? {})) if (t && typeof t === 'object') delete t.acpPermission;

  // 一个默认网关 + 模板各自的网关 → 一张按顺序用的 API 来源表；配了自己网关的模板固定用它
  const apis: Api[] = Array.isArray(raw.apis) ? raw.apis : [];
  const add = (gw: Gateway, name: string): string => {
    const same = apis.find((a) => a.kind === 'gateway' && a.baseUrl === gw.baseUrl && a.token === gw.token);
    if (same) return same.name;
    let n = name;
    for (let i = 2; apis.some((a) => a.name === n); i++) n = `${name} ${i}`;
    apis.push({ name: n, kind: 'gateway', baseUrl: gw.baseUrl, ...(gw.token ? { token: gw.token } : {}) });
    return n;
  };
  if (raw.gateway?.baseUrl) add(raw.gateway, '默认网关');
  for (const [k, t] of Object.entries<any>(raw.templates ?? {})) {
    if (t?.gateway?.baseUrl) t.api = add(t.gateway, k);
    if (t && 'gateway' in t) delete t.gateway;
  }
  // 来源上的一个「模型」（以前盖过模板）→ 按档位的映射：opus / sonnet 都叫它。haiku 那档接过以前全局的判定模型：
  // saveApis 以前在网关不认 claude-haiku-4-5 时会把它改成网关的模型，所以它就是网关上真能用的快模型。
  // 填的是档位别名的（订阅上写 opus 那种）不是名字映射，丢掉 —— 档位现在在模板里选
  // 按旧版本当时的默认值和别名判断，不能随新版本的模型配置变动。
  const fast = typeof raw.judgeModel === 'string' && raw.judgeModel.trim() !== 'claude-haiku-4-5' ? raw.judgeModel.trim() : '';
  for (const a of apis as any[]) {
    if (!a) continue;
    // 判定以前对每个网关都用 judgeModel，没配 model 的网关也一样
    if (a.kind === 'gateway' && fast && !a.models?.haiku) a.models = { ...a.models, haiku: fast };
    if (!('model' in a)) continue;
    const m = typeof a.model === 'string' ? a.model.trim() : '';
    delete a.model;
    if (!m) continue;
    if (['opus', 'sonnet', 'haiku'].includes(m)) { console.warn(`[config] API 来源「${a.name}」的模型 ${m} 是档位，不再按来源固定，改在模板里选`); continue; }
    a.models = { opus: m, sonnet: m, ...a.models };
  }
  delete raw.judgeModel;
  if (apis.length) raw.apis = apis;
  delete raw.gateway;
  // me 以前手填，现在跟 lark-cli 登录的用户走。留在文件里只会让人以为改它有用
  delete raw.me;

  if (Array.isArray(raw.bot?.oncall)) raw.bot.oncall = Object.fromEntries(raw.bot.oncall.map((id: string) => [id, '']));
  if (Array.isArray(raw.chats)) raw.chats = Object.fromEntries(raw.chats.map((id: string) => [id, '']));
  for (const [id, v] of Object.entries<any>(raw.chats ?? {})) {
    if (typeof v === 'string') continue;
    const o = v ?? {};
    const lost = ['project', 'prompt', 'readonly'].filter((k) => k in o);
    if (lost.length) console.warn(`[config] 会话 ${id} 的单独设置（${lost.join(' / ')}）不再支持，已丢弃 —— 要的话单开一个模板`);
    raw.chats[id] = typeof o.template === 'string' ? o.template : '';
  }
  // 只有一个入口那会儿，会话绑定在顶层 —— 那就是 @我 的
  if ('chats' in raw || 'defaultTemplate' in raw) {
    raw.user = { on: true, ...raw.user, chats: raw.chats ?? {}, defaultTemplate: raw.defaultTemplate };
    delete raw.chats; delete raw.defaultTemplate;
  }
  return raw;
}
