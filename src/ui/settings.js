/* ---------- 设置 ---------- */
/*
 * 整页视图：左边「常规 / 入口 / 代码仓库 / 执行器」+ 模板，右边编辑一个。改动记在 draft 里，改了就存（见 saveNow）：
 * 开关、下拉、输入框失焦马上存，打字停一会儿存。Claude Code 页的插件 / MCP 本来就是点了就做（见 paneCC）。
 * 开着哪页记在 #settings / #settings/<模板名>，刷新还在（只 replaceState，不往历史里塞）。
 * 会话开不开、用哪个模板不在这儿 —— 在会话头上直接切，立刻生效（见 chatCtl）。
 */
// 不是模板的几页，键不会跟模板名撞；值是地址栏里的写法（#settings/~cc）
const GENERAL = '\u0000general', ENTRY = '\u0000entry', CC = '\u0000cc', REPO = '\u0000repo';
const CODEX = '\u0000codex', JUDGE = '\u0000judge', ACPP = '\u0000acp';
/** 飞书并进了「常规」，@我 / @机器人 并成一页「入口」：老的键（页面里的「去 @我 页」链接之类）都落到新页 */
const LARK = GENERAL, USER = ENTRY, BOT = ENTRY;
/** API 来源并进了 Claude Code 页（只有 Claude 用它）。页面里「去 API」的链接都落到那儿 */
const API = CC;
const SENT = { [GENERAL]: '', [ENTRY]: '~entry', [JUDGE]: '~judge', [CC]: '~cc', [CODEX]: '~codex', [ACPP]: '~acp', [REPO]: '~repo' };
/** 以前的地址：刷新 / 收藏夹里留着的还能落到对的页 */
const OLD_SENT = { '~api': CC, '~env': GENERAL, '~lark': GENERAL, '~user': ENTRY, '~bot': ENTRY };
/**
 * 嵌向导页的几页：向导那一段原样嵌进来（只要那一段、一直展开），点了立刻生效 ——
 * 都是 lark-cli / git 那边的状态，不在 config.json 里。飞书那段在「常规」里点开弹窗嵌（见 larkBlock）
 */
const FRAMES = {
  [REPO]: ['代码仓库', '/setup?embed&only=workspace'],
};
/**
 * 上手向导的检查项落在设置的哪一页：同一份状态（/api/setup/status），向导一段段走，设置里每页顶上列自己的、导航上标红点。
 * 「上手向导」不再单独占一页
 */
const CHECK_PANE = (sid, cid) => sid === 'lark' ? LARK : sid === 'workspace' ? REPO : sid === 'plugin' ? CC
  : sid === 'tools' ? ({ 'lark-cli': LARK, claude: CC, codex: CODEX, git: REPO })[cid]
  : sid === 'model' ? (cid === 'codex' ? CODEX : CC) : undefined;
const isSent = (k) => Object.hasOwn(SENT, k);
const MODE_PANE = { user: USER, bot: BOT };
/**
 * 各执行器自己的权限取值，原样列出：[值, 短名, 说明, risk]。说明跟「实际会怎么跑」（web.ts 的 PERM_CN）一致。
 * risk 只给别处用：0 动不了东西、1 能改、2 全放开 —— 入口页提醒、换执行器时按它带过去
 */
const CC_PERM = [
  ['plan', '只读规划', '看代码、出方案，不改文件', 0],
  ['manual', '都要人批', '要权限的操作都得人批，飞书里没人点 = 拒绝；只能做 settings 里预先放行的', 0],
  ['dontAsk', '不问就拒', 'settings 里没预先放行的一律拒绝', 0],
  ['acceptEdits', '自动批改文件', '改文件直接批；跑命令等别的要权限的操作拒绝（没人点）', 1],
  ['auto', '自动审核', '分类器审核每个操作，常规的直接做，危险的拦下', 1],
  ['bypassPermissions', '全放开', '不做任何确认，什么都能执行 —— 只给自己用的模板', 2],
];
const CODEX_SANDBOX = [
  ['read-only', '只读', '命令只能读文件', 0],
  ['workspace-write', '能改项目目录', '能改项目目录里的文件；联网、改目录外的要审批', 1],
  ['danger-full-access', '不进沙箱', '什么命令都能跑 —— 只给自己用的模板', 2],
];
const CODEX_APPROVAL = [
  ['never', '从不申请', '沙箱拦下的直接失败，结果告诉模型'],
  ['on-request', '需要时申请', '模型觉得需要时申请（比如越过沙箱），由 Codex 自动审核（飞书里没人点）'],
  ['untrusted', '不安全的都申请', '除了它认为安全的只读命令，都要申请，由 Codex 自动审核'],
];
/** ACP 的模式各家叫法不一样，按常见的名字归个大概的 risk；未选时以检测结果为准，未知就保留风险提示 */
const ACP_LEVEL = [['default', 'plan'], ['auto', 'smart_approval', 'accept-edits', 'acceptEdits', 'approval'], ['full_access', 'bypassPermissions']];
const ENGINES = { claude: 'Claude Code', codex: 'Codex', acp: 'ACP' };
const engineOf = (t) => ENGINES[t?.agent] && t.agent !== 'claude' ? t.agent : 'claude';
const agentName = (t) => ENGINES[engineOf(t)];
const codexApproval = (t) => t?.codexApproval || (t?.codexSandbox === 'workspace-write' ? 'on-request' : 'never');
/** 0 / 1 / 2，认不出（手改的 ACP 模式）是 undefined */
const riskOf = (t) => {
  const e = engineOf(t);
  if (e === 'acp') { const i = ACP_LEVEL.findIndex((l) => l.includes(t.acpMode || acpProbe[t.acpAgent]?.safe)); return i < 0 ? undefined : i; }
  if (e === 'codex') return Math.max((CODEX_SANDBOX.find(([v]) => v === (t.codexSandbox || 'read-only')) || [])[3] ?? 0, codexApproval(t) === 'never' ? 0 : 1);
  return (CC_PERM.find(([v]) => v === (t?.permissionMode || 'auto')) || [])[3];
};
const permLabel = (t) => ({
  acp: () => t.acpMode ? t.acpMode + ' 模式' : acpProbe[t.acpAgent]?.safe || '默认模式 · 权限未确认',
  codex: () => (t.codexSandbox || 'read-only') + ' · 审批 ' + codexApproval(t),
  claude: () => t?.permissionMode || 'auto',
})[engineOf(t)]();
const isReadOnly = (t) => riskOf(t) === 0;

let draft = null;          // 设置里正在编的副本；null = 设置没开
let scheduleDraft = null;  // 从定时任务进来改模板，退出设置时还原没存的表单
let saved = null;          // draft 的已保存快照，算"改了哪些"用
let pane = GENERAL;        // 右边在编哪个：GENERAL 或模板名
let renamed = {};          // 新名 → 原名。模板改名后还能对得上原来那份，"改了几处"才不会数成两处
let judgeStash = {};       // 关掉判定时先把提示词收着，再打开还在
let advOpen = false;       // 「高级」展开着没有（重画时保持）
let effOpen = false;       // 「实际会怎么跑」展开着没有
let saveT = null;          // 打字停一会儿再存
let saving = null;         // 正在路上的那次保存
let ownPush = 0;           // 自己存完服务端会推一份配置回来：草稿已经就地对齐了，别拿它重建（会打断正在打的字）
let saveErr = '';          // 上一次没存上的原因；改好了下次自动再存

/** 服务端配置 → 可编辑的副本 */
const modeDraft = (m) => ({ on: m.on, defaultTemplate: m.defaultTemplate, chats: { ...m.chats }, allP2p: m.allP2p, allGroups: m.allGroups, trigger: m.trigger });
const editable = () => ({
  user: modeDraft(cfg.user), bot: modeDraft(cfg.bot),
  pollMs: cfg.pollMs, maxJobs: cfg.maxJobs,
  proxy: { mode: cfg.proxy?.mode || 'env', url: cfg.proxy?.url || '', noProxy: cfg.proxy?.noProxy || '' },
  templates: JSON.parse(JSON.stringify(cfg.templates)),
  acp: Object.entries(cfg.acp || {}).map(([name, command]) => ({ name, command })),
  // from：存着的名字。令牌页面上拿不到，改了名服务端靠它找回来；token 没这个键 = 不改，'' = 清掉
  apis: cfg.apis.map((a) => ({ ...a, models: { ...a.models }, from: a.name })),
  decisionApi: {
    on: !!cfg.decisionApi?.on,
    baseUrl: cfg.decisionApi?.baseUrl || '',
    model: cfg.decisionApi?.model || '',
    hasKey: !!cfg.decisionApi?.hasKey,
    // 令牌跟 apiKey 一个规矩：token 没这个键 = 不改，'' = 清掉
    llm: { format: cfg.decisionApi?.llm?.format || '', baseUrl: cfg.decisionApi?.llm?.baseUrl || '', model: cfg.decisionApi?.llm?.model || '', hasToken: !!cfg.decisionApi?.llm?.hasToken },
  },
});

function openSettings(at) {
  const first = !draft;
  draft = editable();
  saved = JSON.parse(JSON.stringify(draft));
  renamed = {}; judgeStash = {}; llmCustom = null;
  if (at !== undefined) pane = at;
  if (!isSent(pane) && !draft.templates[pane]) pane = draft.user.defaultTemplate;
  if (pane === CC && first) { loadCC(true); loadApiHealth(); loadSync(); }   // 配置推送也会走到这里重建 draft，别每次都让服务端重扫
  if (first) loadSetup();
  if (pane === CODEX && first) loadCodex();
  if (pane === ACPP && first) for (const a of draft.acp) loadAcp(a.name);
  ensureModelList();
  $('settings').hidden = false; $('stage').hidden = true;
  $('btn-cfg').setAttribute('aria-pressed', 'true');
  if (first) { loadProjects().then(() => { if (draft && !isSent(pane)) rerenderPane(); }); $('set-body').scrollTop = 0; }
  renderSettings();
}
/** 走之前把没存的存掉；存不上（比如网关地址填了一半）再问一句。返回 false = 用户选了留下 */
async function okToLeave() {
  if (!draft) return true;
  await saveNow();
  return !changes().length || ask('有改动没存上（' + (saveErr || '还在存') + '），丢掉？', '丢掉');
}
async function closeSettings() {
  if (!(await okToLeave())) return;
  $('settings').hidden = true; $('stage').hidden = false; draft = null; $('set-stat').hidden = true;
  $('btn-cfg').setAttribute('aria-pressed', 'false');
  history.replaceState(null, '', location.pathname + location.search);
  if (scheduleDraft) {
    const { name, where, x } = scheduleDraft;
    scheduleDraft = null;
    openSched(name, where, x);
  }
}
/** 位置写进地址栏：刷新回到同一页 */
function syncHash() {
  if (draft) history.replaceState(null, '', '#settings' + (pane === GENERAL ? '' : '/' + (SENT[pane] || encodeURIComponent(pane))));
}
/** 刷新进来带着 #settings：等第一份配置到了再开 */
function hashPane() {
  const m = /^#settings(?:\/(.*))?$/.exec(location.hash);
  if (!m) return undefined;
  const sent = Object.keys(SENT).find((k) => SENT[k] && SENT[k] === m[1]);
  if (sent) return sent;
  if (OLD_SENT[m[1]]) return OLD_SENT[m[1]];
  try { return m[1] ? decodeURIComponent(m[1]) : GENERAL; } catch (e) { return GENERAL; }
}

/** 跟已保存的比，改了哪些（GENERAL / USER / BOT / 模板名）。模板改名按原名比，新建 / 删除各算一处 */
function changes() {
  if (!draft) return [];
  const out = new Set();
  if (draft.maxJobs !== saved.maxJobs || JSON.stringify(draft.proxy) !== JSON.stringify(saved.proxy)) out.add(GENERAL);
  if (JSON.stringify(draft.decisionApi) !== JSON.stringify(saved.decisionApi)) out.add(JUDGE);
  if (JSON.stringify(draft.apis) !== JSON.stringify(saved.apis)) out.add(CC);
  if (JSON.stringify(draft.acp) !== JSON.stringify(saved.acp)) out.add(ACPP);
  for (const k of ['user', 'bot']) {
    const d = draft[k], s = saved[k];
    if (['on', 'allP2p', 'allGroups', 'trigger'].some((f) => d[f] !== s[f]) || (renamed[d.defaultTemplate] || d.defaultTemplate) !== s.defaultTemplate
      || (k === 'user' && draft.pollMs !== saved.pollMs)) out.add(MODE_PANE[k]);
  }
  const origins = new Set();
  for (const [name, t] of Object.entries(draft.templates)) {
    const from = renamed[name] || name;
    origins.add(from);
    if (from !== name || JSON.stringify(t) !== JSON.stringify(saved.templates[from])) out.add(name);
  }
  for (const name of Object.keys(saved.templates)) if (!origins.has(name)) out.add('删了「' + name + '」');
  return [...out];
}

function renderSettings() { renderNav(); renderPane(); syncHash(); }
/** 任何一处改动都调它：刷左栏、排一次保存，不重画正在打字的那块 */
function touch() { renderNav(); if (draft?.templates[pane]) queueExplain(); queueSave(); }

/* ---------- 改了就存 ---------- */
function queueSave(ms = 800) { clearTimeout(saveT); saveT = setTimeout(saveNow, ms); }
/** 现在就存（失焦、⌘S、离开设置都走这里）。上一次还在路上就等它回来再看还剩什么 */
async function saveNow() {
  clearTimeout(saveT); saveT = null;
  while (saving) await saving;
  if (!draft || !changes().length) return;
  saving = saveOnce();
  await saving;
  saving = null;
}
async function saveOnce() {
  const sent = JSON.parse(JSON.stringify(draft)), sentRenamed = { ...renamed };
  paintSave('保存中…');
  const { hasKey, ...decisionApi } = sent.decisionApi || {};
  // 模板改了名：定时任务不在草稿里（它在左栏改、立刻生效），跟着改名一起存
  const newName = (t) => Object.keys(sentRenamed).find((n) => sentRenamed[n] === t) || t;
  const schedules = Object.keys(sentRenamed).length ? { schedules: (cfg.schedules || []).map((x) => ({ ...x, template: newName(x.template) })) } : {};
  ownPush++;
  const d = await post('/api/config', { ...sent, apis: sent.apis.map(({ hasToken, ...a }) => a), decisionApi, acp: acpMap(sent.acp), ...schedules }).catch((e) => ({ error: e.message }));
  if (!d.ok) { ownPush--; saveErr = d.error || '没存上'; paintSave('⚠ 没存上：' + saveErr + '（改好了会自动再存）', true); return; }
  saveErr = '';
  paintSave(d.warnings?.length ? '⚠ 存上了，但' + d.warnings.join('；') : '✓ 已保存，下一条 @ 就用新配置', !!d.warnings?.length);
  if (!draft) return;
  rebase(sent, sentRenamed);
  renderNav();
  if (changes().length) queueSave();   // 在路上那会儿又改了的，接着存
}
/**
 * 存上了：发出去的那份就是服务端现在的样子，当成新的「已保存」。令牌只留「有没有」，来源 / 模板的旧名换成新名，
 * 下次存服务端才找得回令牌。草稿里在路上又改的照留
 */
function rebase(sent, sentRenamed) {
  sent.apis.forEach((s, i) => {
    const a = s.from !== undefined ? draft.apis.find((x) => x.from === s.from) : draft.apis[i];
    const tok = s.token;
    for (const x of a ? [s, a] : [s]) {
      if (tok !== undefined && x.token === tok) { x.hasToken = tok !== ''; delete x.token; }
      x.from = s.name;
    }
  });
  const k = sent.decisionApi?.apiKey;
  if (k !== undefined) for (const x of [sent.decisionApi, draft.decisionApi]) if (x.apiKey === k) { x.hasKey = k !== ''; delete x.apiKey; }
  const tk = sent.decisionApi?.llm?.token;
  if (tk !== undefined) for (const x of [sent.decisionApi.llm, draft.decisionApi.llm]) if (x.token === tk) { x.hasToken = tk !== ''; delete x.token; }
  for (const [n, o] of Object.entries(sentRenamed)) {
    for (const r of Object.keys(renamed)) if (renamed[r] === o) { if (r === n) delete renamed[r]; else renamed[r] = n; }
  }
  saved = sent;
}
let toastT = null;
function paintSave(text, bad) {
  const s = $('set-stat');
  s.textContent = text; s.className = 'savetoast' + (bad ? ' bad' : ''); s.hidden = false;
  clearTimeout(toastT);
  if (!bad && !text.endsWith('…')) toastT = setTimeout(() => { s.hidden = true; }, 2500);
}
// 开关、下拉、输入框失焦：不等，马上存（各控件自己的 onchange 先改好 draft，冒泡到这儿再存）
$('settings').addEventListener('change', () => { if (draft) saveNow(); });


const usersOf = (name, k = 'user') => Object.entries(draft[k].chats).filter(([, t]) => (draft.templates[t] ? t : draft[k].defaultTemplate) === name).map(([id]) => id);
/** 两个入口加起来几个会话在用（同一个会话两边都开只算一个） */
const useCount = (name) => new Set([...usersOf(name), ...usersOf(name, 'bot')]).size;

function renderNav() {
  const nav = $('set-nav');
  nav.textContent = '';
  const dirty = new Set(changes());
  const back = withIco(el('button', 'navback', scheduleDraft ? '返回定时任务' : '返回'), 'arrow-left');
  back.title = back.textContent + '（Esc）'; back.onclick = closeSettings;
  nav.append(back, el('div', 'navtitle', '设置'));
  nav.appendChild(navItem(GENERAL, '常规', '飞书 · 代理 · 同时跑', dirty.has(GENERAL)));
  nav.appendChild(navItem(ENTRY, '入口', [draft.user.on ? '本人' : '', draft.bot.on ? '机器人' : ''].filter(Boolean).join(' · ') || '都关着', dirty.has(ENTRY)));
  nav.appendChild(navItem(JUDGE, '判定', draft.decisionApi.on ? 'Google' : draft.decisionApi.llm.baseUrl ? '自己填的接口' : 'API 来源', dirty.has(JUDGE)));
  nav.appendChild(navItem(REPO, '代码仓库', '工作区 · git', false));
  // 执行器：两边同一个结构（装没装、账号 / 连接、插件 / MCP）。没有模板在用的灰掉，它的问题也不标
  nav.appendChild(el('h4', null, '执行器'));
  const uses = (e) => Object.values(draft.templates).some((t) => engineOf(t) === e);
  const ccItem = navItem(CC, 'Claude Code', uses('claude') ? 'API · 插件' : '没有模板在用', dirty.has(CC));
  if (uses('claude') && cc?.needsAuth) { const c = el('span', 'navcount', String(cc.needsAuth)); c.title = cc.needsAuth + ' 个 MCP 要重新授权'; ccItem.appendChild(c); }
  ccItem.classList.toggle('dim', !uses('claude'));
  nav.appendChild(ccItem);
  const cxItem = navItem(CODEX, 'Codex', uses('codex') ? '连接 · MCP' : '没有模板在用', false);
  cxItem.classList.toggle('dim', !uses('codex'));
  nav.appendChild(cxItem);
  const acpItem = navItem(ACPP, 'ACP', draft.acp.length ? draft.acp.map((a) => a.name || '未命名').join(' · ') : '接别的 harness', dirty.has(ACPP));
  acpItem.classList.toggle('dim', !uses('acp') && !draft.acp.length);
  nav.appendChild(acpItem);
  nav.appendChild(el('h4', null, '模板'));
  for (const name of Object.keys(draft.templates)) {
    const n = useCount(name);
    const sub = [agentName(draft.templates[name]), name === draft.user.defaultTemplate && '@我默认', name === draft.bot.defaultTemplate && '@机器人默认', n && String(n)]
      .filter(Boolean).join(' · ');
    nav.appendChild(navItem(name, name, sub, dirty.has(name)));
  }
  const add = withIco(el('button', 'navadd', '新建模板'), 'plus');
  add.onclick = () => {
    let n = '新模板', i = 2;
    while (draft.templates[n]) n = '新模板' + i++;
    draft.templates[n] = { permissionMode: 'plan' };   // 新模板先只读，确认好了再放开
    pane = n; renderSettings(); queueSave(0);
  };
  nav.appendChild(add);
}
function navItem(key, label, sub, dirty) {
  const b = el('button', 'navi');
  b.setAttribute('aria-current', String(pane === key));
  b.append(el('span', 'nm' + (dirty ? ' dirty' : ''), label));
  if (sub) b.title = sub;   // 一项一行灰字太吵：收进悬停
  const bad = paneBad(key);
  if (bad.length) { const d = el('span', 'navbad'); d.title = bad.map((c) => c.label + '：' + (c.detail || '')).join('\n'); d.setAttribute('aria-label', bad.length + ' 项没弄好'); b.appendChild(d); }
  b.onclick = () => go(key);
  return b;
}
/** 设置里跳到某页（导航、页面里的「去 @我 页」之类的链接都走这里） */
function go(key) {
  if (key === CC && pane !== CC) { loadCC(true); loadApiHealth(); loadSync(); }
  if (key === CODEX && pane !== CODEX) loadCodex();
  if (key === ACPP && pane !== ACPP) for (const a of draft.acp) if (!acpProbe[a.name]) loadAcp(a.name);
  pane = key; renderSettings(); $('set-body').scrollTop = 0;
}
/** 页面里的小链接：点了跳到设置的另一页 */
function goLink(text, key) { const a = el('button', 'link', text); a.type = 'button'; a.onclick = () => go(key); return a; }

function renderPane() {
  const head = $('set-head'), body = $('set-body');
  // 嵌的是向导页：配置推送也会走到这里重画，iframe 一挪就重载、填了一半的字会丢 —— 已经在了就别动
  if (FRAMES[pane] && body.querySelector('.envframe')?.dataset.pane === pane) return;
  head.textContent = ''; body.textContent = '';
  body.classList.toggle('is-frame', !!FRAMES[pane]);
  if (!isSent(pane) && !draft.templates[pane]) pane = GENERAL;
  if ([GENERAL, CC, CODEX, ...Object.keys(FRAMES)].includes(pane)) body.appendChild(strip(pane));
  if (pane === GENERAL) paneGeneral(head, body);
  else if (pane === ENTRY) paneEntries(head, body);
  else if (pane === JUDGE) paneJudge(head, body);
  else if (pane === CC) paneCC(head, body);
  else if (pane === CODEX) paneCodex(head, body);
  else if (pane === ACPP) paneAcp(head, body);
  else if (FRAMES[pane]) paneFrame(head, body, ...FRAMES[pane]);
  else paneTemplate(head, body, pane);
}
/** 重画右边但别跳回顶上（开关判定之类会多出 / 少掉一块） */
function rerenderPane() {
  const body = $('set-body'), y = body.scrollTop;
  // 项目、模型异步加载完成时，别打断正在编辑的模板提示词。
  const typing = body.querySelector('#template-prompt:focus');
  renderPane();
  if (typing) {
    const ta = $('template-prompt');
    ta.value = typing.value;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(typing.selectionStart, typing.selectionEnd);
  }
  body.scrollTop = y;
}

/**
 * 表单小件。说明分两种：字符串 = 讲道理的（这是什么、怎么算），收成标题 / 标签旁的 ⓘ；
 * 元素 = 状态、报错、要动手的，照常摆在控件底下
 */
function tip(text) {
  const t = el('span', 'tip', '?'); t.dataset.tip = text; t.tabIndex = 0; t.setAttribute('role', 'note'); t.setAttribute('aria-label', text);
  // 点一下 = 聚焦，气泡就留着；别让外面的 <label> / <summary> 把这一下当成点了它（跳到输入框、折叠展开）
  t.onclick = (e) => { e.preventDefault(); e.stopPropagation(); t.focus(); };
  return t;
}
function lbOf(label, hint) { const l = el('span', 'lb', label); if (typeof hint === 'string' && hint) l.appendChild(tip(hint)); return l; }
function blk(title, tipText) {
  const s = el('section', 'blk');
  const hd = el('div', 'blkh'), h = el('h3', null, title);
  if (tipText) h.appendChild(tip(tipText));
  hd.appendChild(h); s.appendChild(hd);
  return s;
}
function fi(label, control, hintText) {
  const single = !Array.isArray(control) && /^(INPUT|SELECT|TEXTAREA)$/.test(control.tagName);
  const w = el(single ? 'label' : 'div', 'fi');
  w.appendChild(lbOf(label, hintText));
  for (const c of [].concat(control)) w.appendChild(c);
  if (hintText != null && typeof hintText !== 'string') w.appendChild(hintText);
  return w;
}
/** 一行：左边标签、右边控件（字符串 = 一段值），底下可选一行小字。见 .row */
function row(label, control, hintText) {
  const cs = [].concat(control);
  const single = cs.length === 1 && /^(INPUT|SELECT|TEXTAREA)$/.test(cs[0].tagName);
  const r = el(single ? 'label' : 'div', 'row');
  r.appendChild(lbOf(label, hintText));
  const c = el('div', 'ctl');
  for (const x of cs) c.appendChild(typeof x === 'string' ? el('span', 'v', x) : x);
  if (hintText && typeof hintText !== 'string') c.appendChild(hintText);
  r.appendChild(c);
  return r;
}
/** 几个选项选一个（seg2）。opts = [[值, 字]]，点了调 onpick(值) */
function segOf(label, opts, cur, onpick) {
  const g = el('div', 'seg2'); g.setAttribute('role', 'group'); g.setAttribute('aria-label', label);
  for (const [v, text] of opts) {
    const b = el('button', null, text); b.type = 'button';
    b.setAttribute('aria-pressed', String(cur === v));
    b.onclick = () => { if (cur !== v) onpick(v); };
    g.appendChild(b);
  }
  return g;
}
/** 存着的密钥：已保存就占位写「已保存，留空不改」，旁边「清掉」。o[key] 没这个键 = 不改，'' = 清掉，has = 存没存 */
function secretIn(o, key, has, placeholder) {
  const i = el('input'); i.type = 'password'; i.autocomplete = 'off'; i.value = o[key] || '';
  const clr = btn('清掉', () => { o[key] = ''; i.value = ''; ph(); touch(); }, 'ghost');
  const ph = () => {
    i.placeholder = o[key] === '' ? '保存后清掉' : o[has] ? '已保存，留空不改' : placeholder;
    clr.hidden = !o[has] || o[key] === '';
  };
  i.oninput = () => { if (i.value) o[key] = i.value; else delete o[key]; ph(); touch(); };
  ph();
  const r = el('div', 'inrow'); r.append(i, clr);
  return r;
}
function sw(checked, text, onchange) {
  const l = el('label', 'switch');
  const i = el('input'); i.type = 'checkbox'; i.checked = !!checked;
  i.onchange = () => onchange(i.checked);
  l.append(i, el('span', 'knob'), el('span', null, text));
  return l;
}
function numIn(value, lo, hi, onset) {
  const n = el('input'); n.type = 'number'; n.min = lo; n.max = hi; n.value = value;
  n.oninput = () => { const v = Number(n.value); if (Number.isFinite(v) && n.value !== '') { onset(Math.min(hi, Math.max(lo, Math.round(v)))); touch(); } };
  return n;
}
/** 模型候选：服务端给的（别名 + ~/.claude/settings.json 里映射的模型名），手填完整模型名也行 */
function ensureModelList() {
  let dl = $('modellist');
  if (!dl) { dl = el('datalist'); dl.id = 'modellist'; document.body.appendChild(dl); }
  dl.textContent = '';
  for (const m of new Set(cfg.models || [])) { const o = el('option'); o.value = m; dl.appendChild(o); }
}
const setOr = (o, k, v) => { if (v === '' || v === undefined || v === null || (Array.isArray(v) && !v.length)) delete o[k]; else o[k] = v; };

function paneFrame(head, body, title, src) {
  head.append(el('h2', null, title));
  const f = el('iframe', 'envframe'); f.src = src; f.title = title; f.dataset.pane = pane;
  body.appendChild(f);
}

function paneGeneral(head, body) {
  head.appendChild(el('h2', null, '常规'));
  body.appendChild(larkBlock());
  body.appendChild(proxyBlock());

  const b = blk('其他');
  const n = numIn(draft.maxJobs, 1, 10, (v) => { draft.maxJobs = v; }); n.classList.add('narrow');
  b.appendChild(row('同时跑', n, '@我 和 @机器人 共用，多的排队'));
  b.appendChild(row('监听', el('span', 'v mono', '127.0.0.1:' + cfg.port), '端口在 config.json 里，改完重启'));
  body.appendChild(b);
}

/**
 * 「常规」顶上的飞书：应用、登录各一行（跟向导同一份状态），改就弹窗嵌向导的飞书那段。
 * 不直接嵌在页里：这页一重画 iframe 就重载，扫码扫到一半、app secret 填到一半都会丢
 */
function larkBlock() {
  const b = blk('飞书');
  const rows = el('div'); rows.id = 'lark-rows';
  paintLark(rows);
  const open = btn('换应用 / 重新扫码', () => {
    const d = el('dialog', 'sheetdlg'), sheet = el('div', 'sheet');
    const hd = el('header');
    hd.append(el('h2', null, '飞书'), el('span', 'spacer'), withIco(btn('关闭', () => d.close(), 'icon'), 'x', true));
    const f = el('iframe', 'envframe'); f.src = '/setup?embed&only=lark'; f.title = '飞书';
    f.style.height = 'min(560px, calc(100vh - 140px))';
    sheet.append(hd, f); d.append(sheet);
    d.addEventListener('close', () => { d.remove(); loadSetup(); });
    document.body.append(d); d.showModal();
  });
  b.querySelector('.blkh').append(el('span', 'spacer'), open);
  b.appendChild(rows);
  return b;
}
/**
 * 代理：四选一。「现在」按页面上选的这份当场算（环境变量、系统代理各是什么服务端给，见 editorConfig 的 proxyInfo）。
 * 地址和例外打字时不存，失焦才存 —— 半截地址一存，之后起的 claude 就连不上了
 */
const PROXY_MODES = [['env', '环境变量'], ['system', '系统代理'], ['manual', '手填'], ['off', '不走代理']];
const maskUrl = (u) => u.replace(/\/\/([^:@/]+):[^@/]+@/, '//$1:***@');
function proxyEff(p) {
  const I = cfg.proxyInfo || { env: {}, system: {} };
  if (p.mode === 'off') return { text: '直连' };
  const f = p.mode === 'manual' ? (p.url ? { url: p.url, noProxy: p.noProxy } : { note: '地址还空着' })
    : p.mode === 'system' ? (I.system.url ? { url: I.system.url, noProxy: [I.system.noProxy, p.noProxy].filter(Boolean).join(',') } : I.system)
    : I.env;
  if (!f.url) return { text: '直连（' + (f.note || '没有代理') + '）', bad: p.mode !== 'env' };
  const no = [...new Set([...(f.noProxy || '').split(','), '127.0.0.1', 'localhost', '::1'].map((s) => s.trim()).filter(Boolean))];
  return { url: maskUrl(f.url), no: no.join(', ') };
}
function proxyBlock() {
  const p = draft.proxy;
  const b = blk('代理', '飞书、Claude Code、git、判定都走它；Codex 用 Codex App 自己的设置。');
  b.appendChild(row('方式', segOf('代理', PROXY_MODES, p.mode, (v) => { p.mode = v; touch(); rerenderPane(); })));
  const input = (k, ph) => {
    const i = el('input'); i.value = p[k] || ''; i.placeholder = ph; i.spellcheck = false; i.autocomplete = 'off';
    i.oninput = () => { p[k] = i.value.trim(); paint(); };   // 失焦时设置页统一存（见 saveNow 的 change 监听）
    return i;
  };
  if (p.mode === 'manual') {
    b.appendChild(row('地址', input('url', 'http://host:port'), '要账号就写 http://用户:密码@host:port'));
    b.appendChild(row('不走代理', input('noProxy', 'localhost,.example.com,10.0.0.0/8'), '逗号隔开；.example.com 含子域名'));
  } else if (p.mode === 'system') {
    b.appendChild(row('另外直连', input('noProxy', '.example.com'), '叠在系统的例外上，内网域名写这儿'));
  }
  const txt = el('span'), no = el('p', 'hint');
  const paint = () => {
    const e = proxyEff(p);
    txt.textContent = ''; txt.style.color = e.bad ? 'var(--bad)' : '';
    if (e.url) txt.append(el('code', null, e.url)); else txt.textContent = e.text;
    no.textContent = e.no ? '直连：' + e.no : '';
  };
  paint();
  const res = el('div', 'hint');
  const test = btn('测一下', async () => {
    test.disabled = true; res.className = 'hint'; res.textContent = '打一圈…';
    await saveNow();
    const d = await post('/api/proxy/test', {}).catch((e) => ({ error: e.message }));
    test.disabled = false;
    if (d.error) { res.className = 'hint bad'; res.textContent = '✗ ' + d.error; return; }
    res.textContent = '';
    for (const r of d.results) {
      const line = el('div', null, (r.ok ? '✓ ' : '✗ ') + r.name + ' · ' + r.ms + 'ms' + (r.ok ? '' : ' · ' + r.detail));
      line.title = r.url + '\n' + r.detail; if (!r.ok) line.style.color = 'var(--bad)';
      res.appendChild(line);
    }
  });
  test.style.marginLeft = 'auto';
  const line = el('span', 'v'); line.style.width = '100%'; line.append(txt, test);
  b.appendChild(row('现在', [line, no, res]));
  return b;
}
function paintLark(rows = $('lark-rows')) {
  if (!rows) return;
  rows.textContent = '';
  const cs = (setupSt?.sections || []).find((s) => s.id === 'lark')?.checks || [];
  if (!cs.length) { rows.appendChild(el('p', 'hint', setupSt ? '没查到飞书的状态' : '检查中…')); return; }
  for (const c of cs) {
    const v = el('span', 'v');
    if (c.state !== 'ok') v.appendChild(el('span', 'ccst ' + c.state, STRIP_STATE[c.state] || c.state));
    // 应用那行 detail 是 appId：认得名字就摆名字，id 退成旁边的小字
    const nm = c.label === '飞书应用' && c.state === 'ok' && botName(c.detail);
    if (nm && nm !== c.detail) v.append(nm, el('span', 'pmeta mono', c.detail));
    else v.append(c.detail || '');
    rows.appendChild(row({ 飞书应用: '应用', 登录飞书: '账号' }[c.label] || c.label, v));
  }
}

/** 一个入口够得着的、不是只读的模板 → 谁能触发它。@我 的私聊默认只有对方和我，不算 */
function entryRisks(k, m) {
  const out = new Map();
  const add = (tn, who) => { if (draft.templates[tn] && !isReadOnly(draft.templates[tn])) out.set(tn, [...(out.get(tn) || []), who]); };
  if (m.allGroups) add(m.defaultTemplate, '所有群里 @' + (k === 'bot' ? '机器人' : '我') + ' 的人');
  if (m.allP2p && k === 'bot') add(m.defaultTemplate, m.trigger === 'any' ? '任何私聊机器人的人' : '任何在私聊里 @机器人 的人');
  const groups = Object.entries(m.chats).filter(([id]) => !isP2P(id));
  const byTpl = new Map();
  for (const [, tn] of groups) {
    const n = draft.templates[tn] ? tn : m.defaultTemplate;
    if (!(m.allGroups && n === m.defaultTemplate)) byTpl.set(n, (byTpl.get(n) || 0) + 1);   // 整类放开已经算过了
  }
  for (const [tn, n] of byTpl) add(tn, n + ' 个单独开了的群');
  return [...out].map(([tn, who]) => [tn, who.join('、')]);
}

/**
 * 入口：一张表，列是 @我 / @机器人，行是开关 → 私聊 → 群 → 默认模板 → 收消息，两边同一行对齐。
 * 两个入口流程不一样（谁的身份、怎么收消息），排查是同一套执行器、同一个模板库
 */
const ENTRIES = [['user', '本人'], ['bot', '机器人']];
function paneEntries(head, body) {
  head.appendChild(el('h2', null, '入口'));
  const g = el('div', 'emx');
  g.appendChild(el('div', 'eh'));
  for (const [k, title] of ENTRIES) {
    const h = el('div', 'eh'), sub = el('p', 'hint');
    sub.append(k === 'user' ? '以你的身份回 · ' : '以机器人' + (cfg.bot.name ? '「' + cfg.bot.name + '」' : '') + '回 · ', goLink(k === 'user' ? '换账号' : '换应用', LARK));
    h.append(el('h3', null, title), sub);
    g.appendChild(h);
  }
  // 一行：关着的入口那格只放一道杠。tipText = 这一行讲道理的话，收进标签旁的 ⓘ
  const line = (label, f, always, tipText) => {
    g.appendChild(lbOf(label, tipText));
    for (const [k] of ENTRIES) {
      const c = el('div');
      if (!always && !draft[k].on) c.appendChild(el('span', 'off', '—'));
      else for (const x of [].concat(f(k, draft[k])).filter(Boolean)) c.appendChild(typeof x === 'string' ? el('p', 'hint', x) : x);
      g.appendChild(c);
    }
  };
  const flip = (m, f, on, off) => sw(m[f], m[f] ? on : off, (v) => { m[f] = v; touch(); rerenderPane(); });
  // 「只回开了的」= 在主界面会话头上单独打开的，数量直接写在开关上
  const only = (k) => '只回开了的 ' + Object.keys(draft[k].chats).length + ' 个';
  line('开启', (k, m) => flip(m, 'on', '开着', '关着'), true);
  // 触发方式跟着私聊 / 群各自那一格走：群里一直要 @（oncall 新话题除外），只有机器人的私聊能改成有消息就回
  line('私聊', (k, m) => {
    if (k === 'user') return flip(m, 'allP2p', '全部私聊', only(k));
    const s = el('select'); s.setAttribute('aria-label', '机器人私聊的触发方式');
    s.append(new Option('@ 它才回', 'at'), new Option('有消息就回', 'any'));
    s.value = m.trigger || 'at';
    s.onchange = () => { m.trigger = s.value; touch(); rerenderPane(); };
    return [flip(m, 'allP2p', '全部私聊', only(k)), s, m.trigger === 'any' && '每条都回，模板最好开「先判定」'];
  }, false, '本人：@ 你才回，不 @ 的话你跟人正常聊天也会被接过去。机器人：可以改成有消息就回（「在吗」也算）。「只回开了的」= 在主界面会话头上单独打开的');
  line('群', (k, m) => [flip(m, 'allGroups', '全部群', only(k)),
    m.allGroups && k === 'user' && el('p', 'hint bad', '你在的每个群有人 @你 都会跑')],
    false, '群里都要 @ 才回。oncall 群新开的话题不用 @，在会话顶部单独开');
  line('默认模板', (k, m) => {
    const s = el('select'); s.setAttribute('aria-label', (k === 'user' ? '本人' : '机器人') + '的默认模板');
    for (const name of Object.keys(draft.templates)) s.appendChild(new Option(name, name));
    s.value = m.defaultTemplate;
    s.onchange = () => { m.defaultTemplate = s.value; touch(); rerenderPane(); };
    const tip = el('p', 'hint'); tip.append(permLabel(draft.templates[m.defaultTemplate]) + ' · ', goLink('编辑', m.defaultTemplate));
    return [s, tip];
  });
  line('收消息', (k) => {
    if (k === 'bot') return el('span', 'off', '长连接，实时');
    const n = numIn(Math.round(draft.pollMs / 1000), 3, 3600, (v) => { draft.pollMs = v * 1000; }); n.classList.add('narrow');
    n.setAttribute('aria-label', '轮询间隔（秒）');
    const r = el('div', 'inrow'); r.append('每', n, '秒搜一次');
    return r;
  }, false, '本人靠搜索收消息，搜索本身慢一两分钟，低于 60 秒意义不大。机器人走长连接，实时');
  body.appendChild(g);

  // 够得着的模板里不是只读的：别人发的消息能让它动手。默认模板管整类放开的那些会话，单独选的管各自的会话。
  // 常驻一整片红字看久了就不看了：收成一行，点开再列
  const risky = ENTRIES.flatMap(([k, title]) => draft[k].on ? entryRisks(k, draft[k]).map((r) => [title, ...r]) : []);
  if (risky.length) {
    const w = el('details', 'risk');
    w.appendChild(el('summary', null, risky.length + ' 处允许修改或权限尚未确认'));
    const ul = el('ul');
    for (const [title, tn, who] of risky) { const li = el('li'); li.append(title + ' · ', goLink('「' + tn + '」', tn), '（' + permLabel(draft.templates[tn]) + '）：' + who); ul.appendChild(li); }
    w.appendChild(ul);
    body.appendChild(w);
  }
}

/**
 * 判定：模板开了「先判定要不要回」时，每条先在这儿判一下。两种判法：
 *   大模型接口 —— 让模型直接说结论，没概率。API 来源里的网关（haiku 那档），或自己填一个（Anthropic / OpenAI 兼容）
 *   Google Decisions API —— 四选一带每个选项的概率；挂了回退到大模型接口
 */
let llmCustom = null;   // 大模型接口选的「自己填」；null = 看地址填没填
let llmUrlStash = '';   // 切回「API 来源」时把自己填的地址收着，再切回来还在
function paneJudge(head, body) {
  head.appendChild(el('h2', null, '判定'));
  const d = draft.decisionApi, l = d.llm;
  const text = (v, ph, on) => { const i = el('input'); i.value = v || ''; i.placeholder = ph; i.spellcheck = false; i.oninput = () => { on(i.value.trim()); touch(); }; return i; };

  const b0 = blk('用什么判', '模板开了「先判定要不要回」才用得上：每条消息先在这儿判一下，要回才交给执行器。');
  b0.appendChild(row('判法', segOf('判法', [[false, '大模型接口'], [true, 'Google Decisions API']], d.on, (v) => { d.on = v; touch(); rerenderPane(); }),
    d.on ? '四选一，带每个选项的概率；挂了回退到大模型接口' : '模型直接给结论，没有概率'));
  if (d.on) {
    b0.append(
      row('API Key', secretIn(d, 'apiKey', 'hasKey', 'AIza…（不填读环境变量 GEMINI_API_KEY）'), '在 Google AI Studio 申请；免费层的输入可能被拿去训练'),
      row('地址', text(d.baseUrl, cfg.decisionApiDefaults?.baseUrl || '', (v) => { d.baseUrl = v; })),
      row('模型', text(d.model, cfg.decisionApiDefaults?.model || '', (v) => { d.model = v; })),
      judgeTester(d),
    );
  }
  body.appendChild(b0);

  const custom = llmCustom ?? !!l.baseUrl;
  const b1 = blk(d.on ? '大模型接口 · 回退用' : '大模型接口');
  b1.appendChild(row('接口', segOf('大模型接口', [[false, 'API 来源'], [true, '自己填']], custom, (v) => {
    llmCustom = v;
    if (v) l.baseUrl = l.baseUrl || llmUrlStash; else { llmUrlStash = l.baseUrl; l.baseUrl = ''; }
    touch(); rerenderPane();
  })));
  if (!custom) {
    const gws = draft.apis.filter((a) => a.kind === 'gateway');
    const h = el('p', 'hint');
    if (gws.length) h.append(goLink('在 Claude Code 页改', CC));
    else h.append('订阅登录的判不了：每条都按要回处理。在 ', goLink('Claude Code', CC), ' 页加网关，或者自己填');
    b1.appendChild(row('现在', el('span', 'v', gws.length ? gws.map((a) => '「' + a.name + '」' + (a.models?.haiku || 'claude-haiku-4-5')).join(' → ') : '跟 claude 自己的配置走'), h));
  } else {
    const openai = l.format === 'openai';
    b1.append(
      row('格式', segOf('接口格式', [['', 'Anthropic'], ['openai', 'OpenAI 兼容']], l.format || '', (v) => { l.format = v; touch(); rerenderPane(); })),
      row('地址', text(l.baseUrl, openai ? 'https://api.openai.com/v1' : 'https://api.anthropic.com', (v) => { l.baseUrl = v; }), openai ? '请求 地址/chat/completions' : '请求 地址/v1/messages'),
      row('令牌', secretIn(l, 'token', 'hasToken', openai ? 'sk-…' : 'sk-ant-…')),
      row('模型', text(l.model, openai ? 'gpt-4o-mini' : 'claude-haiku-4-5', (v) => { l.model = v; })),
    );
  }
  b1.appendChild(judgeTester({ ...d, on: false }));
  body.appendChild(b1);
}
/** 「测一下」那行：on = 测 Google，不然拿一句示例话让大模型接口真判一次（页面上没存的也算） */
function judgeTester(payload) {
  const res = el('p', 'hint');
  const test = btn('测一下', async () => {
    test.disabled = true; res.className = 'hint'; res.textContent = payload.on ? '打一次最小判定…' : '拿一句示例话判一下…';
    const r0 = await post('/api/setup/decision-api/test', payload).catch((e) => ({ error: e.message }));
    const r = r0.result;
    res.className = 'hint' + (r?.ok ? '' : ' bad');
    res.textContent = r ? (r.ok ? '✓ ' : '✗ ') + r.detail + (r.ms ? '（' + r.ms + 'ms）' : '') : '✗ ' + (r0.error || '测不了');
    test.disabled = false;
  });
  return row('', [test, res]);
}

/* ---------- 设置里的向导状态：导航红点 + 每页顶上没弄好的检查项 ---------- */
let setupPending;
let setupSt = null;   // GET /api/setup/status，跟上手向导同一份
async function loadSetup() {
  if (setupPending) return setupPending;
  try { setupSt = await (setupPending = fetch('/api/setup/status').then((r) => r.json())); }
  catch (e) { return; }
  finally { setupPending = null; }
  // 向导只在有东西要动手（缺了 / 报错）时挂在顶栏；都好了它跟设置里飞书、代码仓库那几页是同一套，留着只是占地方
  $('btn-setup').hidden = !setupSt.todo;
  if (draft) { renderNav(); paintStrip(); paintLark(); }
}
loadSetup();
const paneChecks = (key) => (setupSt?.sections || []).flatMap((s) => s.checks.filter((c) => CHECK_PANE(s.id, c.id) === key).map((c) => ({ ...c, sid: s.id })));
const paneBad = (key) => paneChecks(key).filter((c) => !c.optional && (c.state === 'missing' || c.state === 'error'));
const STRIP_STATE = { missing: '没弄好', error: '出错了', running: '检测中' };
/**
 * 这一页还没弄好的检查项。嵌向导的页（飞书、代码仓库）那一段自己会列，这里只补「工具」那段的（lark-cli / git 装没装）；
 * Claude Code 页的 MCP 授权底下有专门一块，不重复
 */
function strip(key) {
  const box = el('div', 'strip'); box.id = 'set-strip';
  const list = paneChecks(key).filter((c) => c.state !== 'ok' && ((!FRAMES[key] && key !== GENERAL) || c.sid === 'tools') && !(key === CC && c.id.startsWith('mcp:')));
  for (const c of list) {
    const row = el('div', 'strow');
    row.append(el('span', 'ccst ' + c.state, STRIP_STATE[c.state] || c.state), el('b', null, c.label), el('span', 'stdt', c.detail || ''));
    if (c.action) row.appendChild(btn(c.action.label, async (e) => {
      e.target.disabled = true;
      const d = await post(c.action.route, c.action.body || {}).catch((err) => ({ error: err.message }));
      if (d.error || d.ok === false) { row.querySelector('.stdt').textContent = '✗ ' + (d.error || '没成功'); e.target.disabled = false; }
      else if (d.started) row.querySelector('.stdt').textContent = '进行中…（好了会自己刷新）';
      else loadSetup();
    }, 'primary'));
    box.appendChild(row);
  }
  box.hidden = !list.length;
  return box;
}
function paintStrip() { const s = $('set-strip'); if (s && draft) s.replaceWith(strip(pane)); }

/* ---------- 设置 → Claude Code：API 来源（进 draft，改了就存）---------- */
/** 每个来源最近一次怎么样、在不在歇（只在服务端内存里，重启清零） */
let apiHealthMap = {};
async function loadApiHealth() {
  const d = await fetch('/api/setup/model').then((r) => r.json()).catch(() => ({}));
  apiHealthMap = d.health || {};
  if (draft && pane === CC) ccRender();
}
const hm = (t) => new Date(t).toTimeString().slice(0, 5);
function healthText(a) {
  const h = apiHealthMap[a.from || a.name];
  if (!h) return ['这次启动后还没用过', false];
  if (h.restingUntil) return [hm(h.at) + ' ' + (h.note || '出了问题') + '，歇到 ' + hm(h.restingUntil) + '，这期间排到最后', true];
  return h.ok ? ['最近一次 ' + hm(h.at) + ' 正常', false] : ['最近一次 ' + hm(h.at) + ' ' + (h.note || '出了问题'), true];
}

function apiBlock() {
  const b = blk('API 来源', '按顺序用，额度用完、限流、令牌失效就换下一个。模板只选档位，这里填每档叫什么。');
  if (!draft.apis.length) b.appendChild(el('p', 'hint', '一个都没配：跟 claude 自己的配置走（' + (cfg.ownClaude || '?') + '）。'));
  draft.apis.forEach((a, i) => b.appendChild(apiRow(a, i)));
  const uniq = (n) => { let x = n, i = 2; while (draft.apis.some((a) => a.name === x)) x = n + ' ' + i++; return x; };
  const add = (a) => () => { draft.apis.push(a()); touch(); rerenderPane(); };
  const acts = el('div', 'inrow'); acts.style.marginTop = '12px';
  acts.append(withIco(btn('网关', add(() => ({ name: uniq('网关'), kind: 'gateway', baseUrl: '', models: {} })), 'ghost'), 'plus'),
    withIco(btn('Claude 订阅', add(() => ({ name: uniq('Claude 订阅'), kind: 'subscription', models: {} })), 'ghost'), 'plus'));
  b.appendChild(acts);
  return b;
}
function apiRow(a, i) {
  const box = el('div', 'apirow');
  const sub = a.kind === 'subscription';
  // data-k：Claude Code 页会因为插件状态刷新重画，带着它的输入框重画后焦点和光标还在（见 ccRender）
  const name = el('input'); name.value = a.name; name.setAttribute('aria-label', '来源名字'); name.dataset.k = 'api-name-' + i;
  // 改名：固定用它的模板跟着改（服务端存的时候按 from 再对一遍）
  let prev = a.name;
  name.oninput = () => { a.name = name.value.trim(); touch(); };
  name.onchange = () => { for (const t of Object.values(draft.templates)) if (t.api === prev) t.api = a.name; prev = a.name; touch(); };
  const move = (d) => () => { [draft.apis[i], draft.apis[i + d]] = [draft.apis[i + d], draft.apis[i]]; touch(); rerenderPane(); };
  const up = withIco(btn('往前挪', move(-1), 'ghost'), 'arrow-up', true), down = withIco(btn('往后挪', move(1), 'ghost'), 'arrow-down', true);
  up.disabled = i === 0; down.disabled = i === draft.apis.length - 1;
  const del = withIco(btn('删掉', () => {
    draft.apis.splice(i, 1);
    for (const t of Object.values(draft.templates)) if (t.api === a.name) delete t.api;   // 固定用它的模板就不固定了
    touch(); rerenderPane();
  }, 'ghost danger'), 'trash-2', true);
  const h = el('div', 'apih');
  h.append(el('span', 'pmeta', String(i + 1)), name, el('span', 'badge', sub ? 'Claude 订阅' : '网关'), up, down, del);
  box.appendChild(h);

  if (!sub) {
    const url = el('input'); url.value = a.baseUrl || ''; url.placeholder = 'http://…'; url.spellcheck = false; url.dataset.k = 'api-url-' + i;
    url.oninput = () => { a.baseUrl = url.value.trim(); touch(); };
    box.appendChild(fi('地址', url));
  }
  const tok = el('input'); tok.type = 'password'; tok.autocomplete = 'off'; tok.value = a.token || ''; tok.dataset.k = 'api-tok-' + i;
  const clr = btn('清掉', () => { a.token = ''; tok.value = ''; ph(); touch(); }, 'ghost');
  const ph = () => {
    tok.placeholder = a.token === '' ? '保存后清掉' : a.hasToken ? '已保存，留空不改' : sub ? '不填 = 用 claude 自己登录的账号' : '网关给你的令牌';
    clr.hidden = !a.hasToken || a.token === '';
  };
  tok.oninput = () => { if (tok.value) a.token = tok.value; else delete a.token; ph(); touch(); };
  ph();
  const tr = el('div', 'inrow'); tr.append(tok, clr);
  box.appendChild(fi('令牌', tr, sub ? '桌面版要填（它的 claude 配置是单独的）：终端里跑 claude setup-token，用订阅账号登录，把令牌贴进来。' : null));

  const models = a.models || (a.models = {});
  const g = el('div', 'grid3');
  const mt = sub ? '订阅直接认 opus / sonnet / haiku，一般不用填' : '每档在这个网关上叫什么；只认一个名字的三格都填它，官方 API 不用填';
  for (const [k, cn] of [['opus', '强'], ['sonnet', '中'], ['haiku', '快 · 判定也用']]) {
    const m = el('input'); m.value = models[k] || ''; m.placeholder = '不填 = 原名'; m.spellcheck = false; m.dataset.k = 'api-' + k + '-' + i;
    m.oninput = () => { if (m.value.trim()) models[k] = m.value.trim(); else delete models[k]; touch(); };
    g.appendChild(fi(k + ' · ' + cn, m, k === 'opus' ? mt : undefined));
  }
  box.appendChild(g);

  const [ht, hbad] = healthText(a);
  const res = el('p', 'hint' + (hbad ? ' bad' : ''), ht);
  const test = btn('测一下', async () => {
    test.disabled = true; res.className = 'hint'; res.textContent = sub ? '让 claude 答一句，十来秒…' : '把要用到的模型名挨个打一遍…';
    const { hasToken, ...body } = a;
    const d = await post('/api/setup/apis/test', body).catch((e) => ({ error: e.message }));
    const r = d.result;
    res.className = 'hint' + (r?.ok ? '' : ' bad');
    res.textContent = r ? (r.ok ? '✓ ' : '✗ ') + r.detail + (r.ms ? '（' + r.ms + 'ms）' : '') : '✗ ' + (d.error || '测不了');
    test.disabled = false;
  });
  const ta = el('div', 'inrow'); ta.style.marginTop = '10px'; ta.append(test, res);
  box.appendChild(ta);
  return box;
}

/* ---------- 设置 → Claude Code：插件 / MCP 授权 / skill / 插件市场 ---------- */
/*
 * 跟别的页不一样：点了就做，不进 draft、不用保存。慢的（装插件、拉市场、授权）服务端先回 { started }，
 * 过程走 SSE（type 'setup'，section 'plugin'），结束（done）时重拉一遍状态。
 */
let cc = null;                  // GET /api/setup/cc；null = 还没拿到
let ccMsg = null;               // 最近一条进度 / 报错 { text, bad }，显示在页头
let ccSync = null, syncPick = null;   // 从本机同步：GET /api/setup/cc/sync 的结果 / 勾了哪几项（第一次按「差多少」默认勾）
async function loadSync() {
  const d = await fetch('/api/setup/cc/sync').then((r) => r.json()).catch(() => null);
  if (!d) return;
  ccSync = d;
  if (d.items && (!syncPick || !d.busy)) syncPick = Object.fromEntries(d.items.map((x) => [x.key, x.todo > 0]));
  if (draft) ccRender();
}
const ccLogin = {};             // MCP 全名 → 刚点授权的结果 { url } | { terminal } | { error } | { wait }
let ccAvail = null, ccQ = '', ccQT = 0, ccSeq = 0;   // 可装的插件：结果 / 搜索词 / 防抖 / 只认最后一次
let ccPoll = 0;
const shortId = (id) => String(id || '').split('@')[0];

async function loadCC(fresh) {
  let d;
  try { d = await fetch('/api/setup/cc' + (fresh ? '?fresh=1' : '')).then((r) => r.json()); } catch (e) { return; }
  if (!d || !Array.isArray(d.mcp)) return;   // 老后端没这个接口
  cc = d;
  // 授权提示什么时候收：浏览器那条 —— 服务端不在等了；终端那条（Windows）—— 连上了
  for (const name of Object.keys(ccLogin)) {
    const m = cc.mcp.find((x) => x.name === name), l = ccLogin[name];
    if (!m || (!m.loggingIn && (l.url || m.state === 'ok'))) delete ccLogin[name];
  }
  // 服务端在扫 / 在装：过几秒再拉（SSE 的 done 也会触发，这里兜底）
  clearTimeout(ccPoll);
  if (cc.scanning || cc.plugins.some((p) => p.busy) || cc.marketplaces.some((m) => m.busy)) ccPoll = setTimeout(() => loadCC(), 3000);
  paintCfgDot();
  if (draft) { renderNav(); ccRender(); }
}
/** 顶栏「设置」：有 MCP 要授权就带个点，点开直接到 Claude Code 页 */
function paintCfgDot() {
  const b = $('btn-cfg'), n = cfg?.usesClaude && cc?.needsAuth || 0;
  b.classList.toggle('has-dot', n > 0);
  b.title = n ? n + ' 个 MCP 要重新授权' : '';
  b.setAttribute('aria-label', n ? '设置（' + n + ' 个 MCP 要重新授权）' : '设置');
}
/** 重画 Claude Code 页，正在打字的输入框（带 data-k）焦点和光标留着 */
function ccRender() {
  if (!draft || pane !== CC) return;
  const a = document.activeElement, k = a?.dataset?.k, pos = a?.selectionStart;
  rerenderPane();
  const n = k && $('set-body').querySelector(`[data-k="${k}"]`);
  if (n) { n.focus(); try { n.setSelectionRange(pos, pos); } catch (e) {} }
}
function ccSay(text, bad) {
  ccMsg = { text, bad: !!bad };
  const st = $('cc-stat');
  if (st) { st.textContent = text; st.className = bad ? 'warn' : 'pmeta'; }
}
/** POST 一个动作：开始了就重拉状态（显示「安装中…」），没开始就把原因摆到页头 */
async function ccDo(url, body, startText) {
  const d = await post(url, body).catch((e) => ({ ok: false, error: e.message }));
  if (d.ok === false || d.error) ccSay('✗ ' + (d.error || '没成功'), true);
  else if (startText) ccSay(startText);
  loadCC();
  return d;
}

function btn(text, onclick, cls) { const b = el('button', cls || null, text); b.type = 'button'; b.onclick = onclick; return b; }
function ccRow(name, subs, acts, hintNode) {
  const r = el('div', 'ccrow');
  const t = el('div', 'cctxt');
  t.appendChild(el('b', null, name));
  for (const x of subs) if (x) t.appendChild(typeof x === 'string' ? el('small', null, x) : x);
  const a = el('div', 'ccacts');
  for (const x of acts) if (x) a.appendChild(x);
  r.append(t, a);
  if (hintNode) r.appendChild(hintNode);
  return r;
}
const CC_STATE = { ok: '已连接', missing: '要授权', error: '连不上', running: '检查中' };

let codexData, codexBusy = false, codexNote = '', codexError = '';
async function loadCodex(edit) {
  if (codexBusy) return;
  codexBusy = true; codexNote = ''; codexError = '';
  if (!edit) codexData = undefined;
  const paint = () => { if (draft && (pane === CODEX || draft.templates[pane]?.agent === 'codex')) rerenderPane(); };
  if (pane === CODEX) paint();
  const url = '/api/setup/codex/settings';
  try {
    if (edit) {
      const r = await post(url, { ...edit, version: codexData.version });
      if (r.error) throw new Error(r.error);
      codexNote = r.overridden ? '已写入，更高优先级的配置覆盖了这个值。' : '已保存';
    }
    const res = await fetch(url);
    if (res.status === 404) throw new Error('当前路由器还没有 Codex 配置接口，重启路由器后再刷新。');
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || '读取 Codex 配置失败');
    if (!Array.isArray(data.models)) throw new Error('当前路由器还没有模型列表接口，重启路由器后再刷新。');
    codexData = data;
  } catch (e) { codexError = e.message; }
  finally { codexBusy = false; paint(); }
}

// 速度档：配置里写 fast，模型目录里叫 priority / Fast，三种写法都认
const tierName = (id, tiers) => id === 'default' ? '标准' : tiers?.find(t => t.id === id || t.name.toLowerCase() === id)?.name || id;

function codexModelFields(model, effort, tier, template, locked, change) {
  const models = codexData?.models || [];
  const ms = el('select'), es = el('select'), ts = el('select');
  ms.add(new Option(template ? '跟随 Codex 设置' : 'Codex 默认模型', ''));
  for (const m of models) ms.add(new Option(m.label, m.model));
  if (model && !models.some(m => m.model === model)) ms.add(new Option(model + '（当前配置）', model));
  ms.value = model;
  ms.disabled = locked || !models.length;
  function efforts(preserve) {
    const effective = ms.value || (template && codexData?.model);
    const m = models.find(m => effective ? m.model === effective : m.isDefault);
    const inherited = template && m?.efforts.includes(codexData?.effort) ? codexData.effort : m?.defaultEffort;
    es.replaceChildren(new Option((template ? '跟随 Codex 设置' : '模型默认') + (inherited ? '（' + inherited + '）' : ''), ''));
    for (const v of m?.efforts || []) es.add(new Option(v, v));
    if (preserve && effort && !m?.efforts.includes(effort)) {
      const old = new Option(effort + '（当前配置）', effort); old.disabled = true; es.add(old);
    }
    es.value = preserve || m?.efforts.includes(effort) ? effort : '';
    es.disabled = locked || (!m?.efforts.length && !effort);
  }
  function tiers(preserve) {
    const effective = ms.value || (template && codexData?.model);
    const m = models.find(m => effective ? m.model === effective : m.isDefault);
    const list = [{ id: 'default', name: '标准', description: '' }, ...(m?.tiers || [])];
    ts.replaceChildren(new Option('跟随 Codex 设置（' + (codexData?.tier ? tierName(codexData.tier, m?.tiers) : '标准') + '）', ''));
    for (const t of list) ts.add(new Option(t.name + (t.description ? ' — ' + t.description : ''), t.id));
    if (preserve && tier && !list.some(t => t.id === tier)) {
      const old = new Option(tier + '（当前配置）', tier); old.disabled = true; ts.add(old);
    }
    ts.value = preserve || list.some(t => t.id === tier) ? tier : '';
    ts.disabled = locked;
  }
  efforts(true); tiers(true);
  const save = () => { effort = es.value; tier = ts.value; change(ms.value, effort, tier); };
  ms.onchange = () => { efforts(false); tiers(false); save(); };
  es.onchange = ts.onchange = save;
  if (template) { const f = document.createDocumentFragment(); f.append(row('模型', ms), row('推理强度', es), row('速度', ts, 'Fast 更快，额度用得多')); return f; }
  const g = el('div', 'grid2');
  g.append(fi('默认模型', ms), fi('推理强度（effort）', es), fi('速度（Fast 更快、额度用得多）', ts));
  return g;
}

function paneCodex(head, body) {
  head.appendChild(el('h2', null, 'Codex'));
  const status = el('span', codexError ? 'warn' : 'pmeta', codexError || (codexBusy ? '处理中…' : codexNote));
  status.setAttribute('role', 'status');
  const refresh = btn('刷新', () => loadCodex());
  refresh.disabled = codexBusy;
  head.append(status, el('span', 'spacer'), refresh);
  if (!codexData) return;

  const d = codexData;
  const locked = codexBusy || !d.version;
  // 默认模型是你本机 Codex 自己的配置：这里只看不改（改了连终端里的 codex 也变）。要换就在模板里单独选
  const basic = blk('App Server', 'Codex 用它自己的登录、模型和 MCP。默认模型改你本机 Codex 的配置；每个模板可以单独选模型和推理强度。');
  basic.appendChild(ccRow('已连接', [d.connection], []));
  if (d.file) basic.appendChild(ccRow('配置文件', [d.file], []));
  const def = d.models.find((m) => m.model === d.model) || d.models.find((m) => m.isDefault);
  basic.appendChild(ccRow('默认模型', [(def?.label || d.model || '（Codex 自己挑）') + (d.effort ? ' · 推理强度 ' + d.effort : '') + ' · 速度 ' + (d.tier ? tierName(d.tier, def?.tiers) : '标准')], []));
  body.appendChild(basic);

  for (const [key, label] of [['mcp', 'MCP 服务'], ['plugins', '插件']]) {
    const section = blk(label);
    if (!d[key].length) section.appendChild(el('p', 'hint', '当前配置未列出' + label + '。'));
    for (const { name, enabled } of d[key]) {
      const toggle = btn(enabled ? '停用' : '启用', () => loadCodex({ kind: key, name, value: !enabled }));
      toggle.disabled = locked;
      toggle.setAttribute('aria-label', (enabled ? '停用 ' : '启用 ') + name);
      section.appendChild(ccRow(name, [enabled ? '已启用' : '已停用'], [toggle]));
    }
    body.appendChild(section);
  }
}

/** 草稿里的 harness 列表 → 存进配置的那张表（名字 → 命令），没填完的不算 */
const acpMap = (list) => Object.fromEntries(list.filter((a) => a.name.trim() && a.command.trim()).map((a) => [a.name.trim(), a.command.trim()]));
/** 设置 → ACP 的检测结果，按名字记：版本、登没登录、模型和模式。模板里的下拉也用它 */
const acpProbe = {};
const repaintAcp = () => { if (draft && (pane === ACPP || draft.templates[pane]?.agent === 'acp')) rerenderPane(); };
async function loadAcp(name) {
  if (!name || acpProbe[name]?.busy) return;
  acpProbe[name] = { busy: true };
  repaintAcp();
  await saveNow();   // 检测的是存进配置的那条命令
  try { acpProbe[name] = await post('/api/setup/acp/probe', { name }); }
  catch (e) { acpProbe[name] = { error: e.message }; }
  repaintAcp();
}
/** 一行说清这个 harness 现在什么情况 */
function acpStatus(name) {
  const p = acpProbe[name];
  if (!p || p.busy) return el('p', 'hint', p ? '检测中…' : '还没检测');
  if (p.error) return el('p', 'hint bad', (p.agent ? p.agent + ' ' + (p.version || '') + ' · ' : '') + p.error + (p.login?.length ? '（登录方式：' + p.login.join('、') + '）' : ''));
  return el('p', 'hint', [p.agent + (p.version ? ' ' + p.version : ''), '已就绪',
    p.models.length ? p.models.length + ' 个模型' + (p.model ? '，默认 ' + p.model : '') : '没报模型',
    p.modes.length ? '模式 ' + p.modes.map((m) => m.id).join(' / ') + (p.safe ? '（没选时用 ' + p.safe + '）' : '（没有认得的安全模式）') : '没报模式（管不住它不来问就做的）',
    p.loadSession ? '能接回会话' : '接不回会话，追问从零带话题'].join(' · '));
}
function paneAcp(head, body) {
  head.appendChild(el('h2', null, 'ACP'));
  const b = blk('Harness', '走 ACP（Agent Client Protocol）接 Claude Code / Codex 之外的 harness，比如 cxb、agy。在这里登记一次，模板里选用哪个；它们用自己的登录、模型和 MCP。');
  draft.acp.forEach((a, i) => {
    const used = Object.keys(draft.templates).filter((n) => draft.templates[n].acpAgent === a.name && engineOf(draft.templates[n]) === 'acp');
    const name = el('input'); name.value = a.name; name.placeholder = '名字，比如 cxb'; name.spellcheck = false; name.setAttribute('aria-label', 'harness 名字');
    name.onchange = () => {
      const v = name.value.trim();
      if (draft.acp.some((x, j) => j !== i && x.name === v)) { name.value = a.name; return; }
      for (const t of Object.values(draft.templates)) if (t.acpAgent === a.name) t.acpAgent = v;   // 改名：用它的模板跟着改
      acpProbe[v] = acpProbe[a.name]; delete acpProbe[a.name];
      a.name = v; touch(); rerenderPane();
    };
    const cmd = el('input'); cmd.value = a.command; cmd.placeholder = '启动命令，比如 cxb acp'; cmd.spellcheck = false; cmd.setAttribute('aria-label', a.name + ' 的启动命令');
    cmd.onchange = () => { a.command = cmd.value.trim(); delete acpProbe[a.name]; touch(); loadAcp(a.name); };
    const test = btn('检测', () => loadAcp(a.name)); test.disabled = !a.name || !a.command || !!acpProbe[a.name]?.busy;
    const del = btn('删除', async () => {
      if (used.length && !(await ask('模板「' + used.join('」「') + '」在用它，删了它们就跑不了。还删？', '删掉'))) return;
      draft.acp.splice(i, 1); delete acpProbe[a.name]; touch(); rerenderPane();
    });
    const hint = acpStatus(a.name);
    if (used.length) hint.append(' · 模板「' + used.join('」「') + '」在用');
    const line = el('div', 'acpline'); line.append(name, cmd, test, del);
    b.appendChild(row(a.name || '新的', line, hint));
  });
  const add = btn('添加 harness', () => { draft.acp.push({ name: '', command: '' }); rerenderPane(); });
  b.append(add, tip('常见的：cxb acp（程小帮）、agy acp（Antigravity）。命令在服务的 PATH 里找，参数里不能带空格；没登录的先在终端里登录'));
  body.appendChild(b);
}

/** 桌面版：把自己终端里那份 ~/.claude 的配置搬过来。勾哪几项自己选，模型和 API 不搬 */
function syncBlock() {
  const b = blk('从本机同步', '把你自己终端里 Claude Code（~/.claude）的配置搬过来：同名的以本机为准，这边多出来的不删。模型和 API 不搬，在上面「API 来源」里配。');
  if (ccSync.error) b.appendChild(el('p', 'hint bad', ccSync.error));
  const busy = !!ccSync.busy;
  for (const it of ccSync.items) {
    const l = el('label', 'ccsync');
    const c = el('input'); c.type = 'checkbox'; c.checked = !!syncPick?.[it.key]; c.disabled = busy;
    c.onchange = () => { syncPick[it.key] = c.checked; go.disabled = busy || !Object.values(syncPick).some(Boolean); };
    const t = el('div'); t.append(el('b', null, it.label + (it.todo ? '' : ' · 已经一样')), el('small', null, it.detail));
    l.append(c, t);
    b.appendChild(l);
  }
  const go = btn(busy ? ccSync.busy : '同步选中的', async () => {
    go.disabled = true; go.textContent = '同步中…';
    const d = await ccDo('/api/setup/cc/sync', { items: Object.keys(syncPick).filter((k) => syncPick[k]) }, '开始同步…');
    if (!d.error && d.ok !== false) ccSync.busy = '同步中…';
  }, 'primary');
  go.disabled = busy || !Object.values(syncPick || {}).some(Boolean);
  go.style.marginTop = '10px';
  b.appendChild(go);
  return b;
}

function paneCC(head, body) {
  head.appendChild(el('h2', null, 'Claude Code'));
  const st = el('span', ccMsg?.bad ? 'warn' : 'pmeta', ccMsg?.text || ''); st.id = 'cc-stat';
  head.append(st, el('span', 'spacer'));
  const rb = btn(cc?.scanning ? '检查中…' : '重新检测', async () => {
    rb.disabled = true; rb.textContent = '检查中…';
    await ccDo('/api/setup/mcp/refresh', {});
  });
  rb.disabled = !!cc?.scanning;
  rb.title = '重新查一遍插件和 MCP 的状态（MCP 要挨个连一下，几秒）';
  head.appendChild(rb);

  body.appendChild(apiBlock());
  // 插件、MCP、skill 点了就做（不进草稿），新的 @ 就用上
  if (cc?.configDir) {
    const intro = el('p', 'hint', '配置在 ' + cc.configDir + (ccSync?.available ? '（跟你自己终端里的 Claude Code 分开）' : ''));
    intro.style.marginTop = '24px';
    body.appendChild(intro);
  }
  if (ccSync?.available) body.appendChild(syncBlock());
  if (!cc) { body.appendChild(el('p', 'note', '加载中…')); return; }
  if (cc.error) body.appendChild(el('p', 'hint bad', cc.error));
  if (cc.needsAuth) body.appendChild(el('div', 'ccbanner', cc.needsAuth + ' 个 MCP 要授权（多半是过期了）：点「授权」，浏览器里同意就好。'));

  /* MCP 授权 */
  const bm = blk('MCP 授权', '插件带的取证工具（查库、日志、配置…）。没授权只是少这一类工具，查代码照样能答。');
  const ml = el('div', 'cclist');
  for (const m of cc.mcp) {
    const l = ccLogin[m.name];
    const state = m.loggingIn ? 'running' : m.state;
    const chip = el('span', 'ccst ' + state, m.loggingIn ? '授权中' : CC_STATE[m.state] || m.state);
    const login = () => mcpLogin(m.name);
    const acts = m.loggingIn ? [btn('重新打开', login)]
      : m.state === 'missing' ? [btn('授权', login, 'primary')]
      : m.state === 'ok' ? [btn('重新授权', login, 'ghost'), btn('退出登录', () => mcpLogout(m), 'ghost')]
      : [];
    const h = el('p', 'hint');
    if (l?.error) { h.className = 'hint bad'; h.textContent = l.error; }
    else if (l?.wait) h.textContent = '正在起授权…';
    else if (l?.terminal) h.textContent = '在弹出的终端窗口里完成授权，好了会自动打勾。';
    else if (m.loggingIn) {
      h.textContent = '等你在浏览器里授权…';
      if (l?.url) { const a = el('a', null, '浏览器没弹出来？点这里打开'); a.href = l.url; a.target = '_blank'; a.rel = 'noopener'; h.append(' ', a); }
    } else if (m.state !== 'ok' && m.status) h.textContent = m.status;
    ml.appendChild(ccRow(m.label, [m.plugin && shortId(m.plugin), chip], acts, h));
  }
  if (!cc.mcp.length) ml.appendChild(el('p', 'hint', cc.scanning ? '检查中…' : '还没有 MCP。装了带 MCP 的插件会出现在这里。'));
  bm.appendChild(ml);
  body.appendChild(bm);

  /* 插件 */
  const bp = blk('插件', '插件里打包了 skill、MCP 等。装完、更新完，下一条 @ 就用上。');
  const pl = el('div', 'cclist');
  for (const p of cc.plugins) {
    const tag = p.preset && el('span', 'badge', '团队推荐');
    const sub = [p.marketplace, p.version && 'v' + String(p.version).slice(0, 12), p.skills.length && p.skills.length + ' 个 skill', p.mcp.length && p.mcp.length + ' 个 MCP'].filter(Boolean).join(' · ');
    let acts;
    if (p.busy) acts = [el('span', 'ccbusy', p.busy)];
    else {
      const s = sw(p.enabled, p.enabled ? '启用' : '停用', (v) => ccDo('/api/setup/cc/plugin', { action: v ? 'enable' : 'disable', plugin: p.id }, (v ? '启用 ' : '停用 ') + p.name + '…'));
      acts = [s,
        btn('更新', () => ccDo('/api/setup/cc/plugin', { action: 'update', plugin: p.id }, '更新 ' + p.name + '…'), 'ghost'),
        btn('卸载', async () => { if (await ask('卸载插件「' + p.name + '」？它带的 skill 和 MCP 一起没了。')) ccDo('/api/setup/cc/plugin', { action: 'uninstall', plugin: p.id }, '卸载 ' + p.name + '…'); }, 'ghost danger')];
    }
    pl.appendChild(ccRow(p.name, [tag, sub], acts));
  }
  if (!cc.plugins.length) pl.appendChild(el('p', 'hint', cc.scanning ? '检查中…' : '一个插件都没装。'));
  bp.appendChild(pl);

  const add = el('div', 'ccadd');
  const q = el('input'); q.value = ccQ; q.placeholder = '搜插件名或用途，比如 frontend'; q.dataset.k = 'ccq';
  q.setAttribute('aria-label', '搜可安装的插件');
  q.oninput = () => { ccQ = q.value; clearTimeout(ccQT); ccQT = setTimeout(searchAvail, 250); };
  const res = el('div', 'cclist ccavail'); res.id = 'cc-avail';
  add.append(fi('添加插件', q, '从下面「插件市场」里搜；要的不在里面，先把它的市场加进来。'), res);
  bp.appendChild(add);
  body.appendChild(bp);
  paintAvail(res);
  if (ccAvail === null) searchAvail();

  /* Skill */
  const bs = blk('Skill', '告诉 Claude 遇到某类问题怎么查的说明书。插件带的跟着插件走；也可以自己加。');
  const groups = new Map();
  for (const k of cc.skills) {
    const g = k.personal ? '\u0000' : k.plugin || '';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(k);
  }
  for (const [g, list] of [...groups].sort(([a], [b]) => (a === '\u0000') - (b === '\u0000'))) {
    bs.appendChild(el('div', 'ccgrp', g === '\u0000' ? '自己加的' : g ? '插件 ' + shortId(g) + ' 带的' : '其它'));
    const sl = el('div', 'cclist');
    for (const k of list) {
      const d = el('small', 'ccdesc', k.description || ''); d.title = k.description || '';
      const acts = k.personal ? [btn('删除', async () => {
        if (!(await ask('删掉 skill「' + k.name + '」？', '删掉'))) return;
        const r = await ccDo('/api/setup/cc/skill', { action: 'remove', name: k.name });
        if (r.ok) ccSay('删掉了 ' + k.name);
      }, 'ghost danger')] : [];
      sl.appendChild(ccRow(k.name, [k.description && d], acts));
    }
    bs.appendChild(sl);
  }
  if (!cc.skills.length) bs.appendChild(el('p', 'hint', cc.scanning ? '检查中…' : '还没有 skill。'));
  const addSkill = async (path) => {
    if (!path) return;
    const r = await ccDo('/api/setup/cc/skill', { action: 'add', path });
    if (r.ok) { ccSay('加好了 ' + (r.name || '')); sp.value = ''; }
  };
  const sp = el('input'); sp.placeholder = '/路径/到/某个 skill 文件夹'; sp.dataset.k = 'ccskill'; sp.spellcheck = false;
  sp.setAttribute('aria-label', 'skill 文件夹路径');
  sp.onkeydown = (e) => { if (e.key === 'Enter') addSkill(sp.value.trim()); };
  const row = el('div', 'inrow');
  if (projData.canPick) row.appendChild(btn('选择文件夹…', async () => {
    const d = await post('/api/pick-folder', {}).catch(() => ({}));
    if (d.path) addSkill(d.path);
  }));
  row.append(sp, btn('添加', () => addSkill(sp.value.trim())));
  const sa = el('div', 'ccadd'); sa.appendChild(fi('添加 skill', row, '选一个含 SKILL.md 的文件夹，会拷一份进来。'));
  bs.appendChild(sa);
  body.appendChild(bs);

  /* 插件市场 */
  const bk = blk('插件市场', '插件从这里来。加一个市场，它里面的插件就能在上面搜到、安装。');
  const kl = el('div', 'cclist');
  for (const m of cc.marketplaces) {
    const acts = m.busy ? [el('span', 'ccbusy', m.busy)] : [
      btn('更新', () => ccDo('/api/setup/cc/marketplace', { action: 'update', name: m.name }, '更新市场 ' + m.name + '…'), 'ghost'),
      !m.preset && !m.builtin && btn('移除', async () => { if (await ask('移除插件市场「' + m.name + '」？')) ccDo('/api/setup/cc/marketplace', { action: 'remove', name: m.name }, '移除 ' + m.name + '…'); }, 'ghost danger'),
    ];
    kl.appendChild(ccRow(m.name, [m.preset && el('span', 'badge', '团队推荐'), m.builtin && el('span', 'badge', '自带'), m.url], acts));
  }
  if (!cc.marketplaces.length) kl.appendChild(el('p', 'hint', '还没有插件市场。'));
  bk.appendChild(kl);
  const src = el('input'); src.placeholder = 'git 地址、GitHub owner/repo 或 https 链接'; src.dataset.k = 'ccsrc'; src.spellcheck = false;
  src.setAttribute('aria-label', '插件市场地址');
  const addMk = async () => {
    const v = src.value.trim();
    if (!v) return;
    const r = await ccDo('/api/setup/cc/marketplace', { action: 'add', source: v }, '拉插件市场 ' + v + '…');
    if (r.started) src.value = '';
  };
  src.onkeydown = (e) => { if (e.key === 'Enter') addMk(); };
  const mr = el('div', 'inrow'); mr.append(src, btn('添加', addMk));
  const ma = el('div', 'ccadd'); ma.appendChild(fi('添加插件市场', mr));
  bk.appendChild(ma);
  body.appendChild(bk);
}

async function searchAvail() {
  const seq = ++ccSeq;
  let d;
  try { d = await fetch('/api/setup/cc/available?q=' + encodeURIComponent(ccQ.trim())).then((r) => r.json()); } catch (e) { d = { error: e.message }; }
  if (seq !== ccSeq) return;
  ccAvail = d.plugins || [];
  if (d.error) ccSay('✗ 搜插件失败：' + d.error, true);
  const box = $('cc-avail');
  if (box) paintAvail(box);
}
function paintAvail(box) {
  box.textContent = '';
  if (ccAvail === null) { box.appendChild(el('p', 'hint', '加载中…')); return; }
  if (!ccAvail.length) { box.appendChild(el('p', 'hint', ccQ.trim() ? '没搜到。' : '没有能装的了。')); return; }
  for (const p of ccAvail) {
    const d = el('small', 'ccdesc', p.description || ''); d.title = p.description || '';
    box.appendChild(ccRow(p.name, [p.marketplace, p.description && d],
      [btn('安装', (e) => { e.target.disabled = true; ccDo('/api/setup/cc/plugin', { action: 'install', plugin: p.id }, '安装 ' + p.name + '…'); })]));
  }
}

async function mcpLogin(name) {
  ccLogin[name] = { wait: true }; ccRender();
  const d = await post('/api/setup/mcp/login', { name }).catch((e) => ({ ok: false, error: e.message }));
  ccLogin[name] = d.url ? { url: d.url } : d.terminal ? { terminal: true } : d.opened ? {} : { error: d.error || '授权没起来' };
  loadCC();
}
async function mcpLogout(m) {
  if (!(await ask('退出 ' + m.label + ' 的登录？之后要用得重新授权。', '退出'))) return;
  const d = await post('/api/setup/mcp/logout', { name: m.name }).catch((e) => ({ ok: false, error: e.message }));
  if (!d.ok) ccLogin[m.name] = { error: d.error || '没退出成功' };
  else ccSay('已退出 ' + m.label);
  loadCC();
}

/**
 * 模板顶上「实际会怎么跑」：把页面上这份（没保存的也算）交给服务端，按真跑时同一套规则算出来 ——
 * 档位在每个来源上叫什么、哪个字段被谁盖了、判定打不打得到。页面不自己猜，免得跟真跑的对不上
 */
let explainT, explainSeq = 0;
function queueExplain() { clearTimeout(explainT); explainT = setTimeout(paintExplain, 250); }
async function paintExplain() {
  const name = pane, t = draft?.templates[name];
  if (!t || !$('explain')) return;
  const seq = ++explainSeq;
  const { hasKey, ...decisionApi } = draft.decisionApi || {};
  const d = await post('/api/explain', { template: t, apis: draft.apis.map(({ hasToken, ...a }) => a), decisionApi, acp: acpMap(draft.acp) }).catch((e) => ({ error: e.message }));
  const box = $('explain');
  if (seq !== explainSeq || !box || pane !== name) return;
  box.textContent = '';
  const sum = $('explain-sum');
  if (d.error) { box.appendChild(el('dd', 'bad', '算不出来：' + d.error)); if (sum) { sum.className = 'bad'; sum.textContent = '算不出来'; } return; }
  for (const l of d.lines) {
    box.append(el('dt', l.bad ? 'bad' : null, l.k), el('dd', [l.code && 'code', l.bad && 'bad'].filter(Boolean).join(' ') || null, l.v));
  }
  // 收起来那一行：有问题的列哪几项，没问题就写模型最后叫什么（下面表单里看不出来的就这一样）
  const bad = d.lines.filter((l) => l.bad);
  if (sum) {
    sum.className = bad.length ? 'bad' : '';
    sum.textContent = bad.length ? [...new Set(bad.map((l) => l.k))].join('、') + ' 要看一下' : d.lines.find((l) => l.k === '模型')?.v || '';
  }
  // 判定那行也摆到「先判定」开关底下：开了却打不到的，在开的地方就看得见
  const jt = $('judge-target'), j = d.lines.find((l) => l.k === '判定');
  if (jt && j) { jt.textContent = t.judge ? j.v : ''; jt.className = 'hint' + (j.bad ? ' bad' : ''); jt.hidden = !t.judge; }
  const tr = $('explain-try');
  if (tr) tr.title = '按这个模板真跑一次，卡片发给你自己';
}

function paneTemplate(head, body, name) {
  const t = draft.templates[name];
  // 哪个入口拿它当默认（默认在 @我 / @机器人 页里选）
  const defs = [['user', USER, '@我'], ['bot', BOT, '@机器人']].filter(([k]) => draft[k].defaultTemplate === name);

  const title = el('input', 'ptitle'); title.value = name; title.setAttribute('aria-label', '模板名');
  // 宽度跟着字走（field-sizing 不是哪儿都有）：中文按 1em、其它按 0.6em 估
  const fit = () => { title.style.width = [...title.value].reduce((w, c) => w + (c.charCodeAt(0) > 255 ? 1 : 0.6), 0.9) + 'em'; };
  title.oninput = fit; fit();
  title.onchange = () => renameTemplate(name, title.value.trim(), title);
  title.title = '点这里改模板名，改完回车或点别处';
  // 标题本身就是输入框，光看不出能改：旁边放支笔，点了就进去改
  const ren = withIco(btn('改名', () => { title.focus(); title.select(); }, 'ghost'), 'pencil', true);
  ren.classList.add('renbtn');
  head.append(title, ren);
  for (const [, , label] of defs) head.appendChild(el('span', 'badge', label + '默认'));
  const users = usersOf(name);
  const n = useCount(name);
  if (n) head.appendChild(el('span', 'pmeta', n + ' 个会话在用'));
  // 试跑用的是存上的那份：先把手上的存掉
  const tryBtn = withIco(btn('试跑', async () => { await saveNow(); if (!changes().length) openRun(undefined, name); }), 'play');
  tryBtn.id = 'explain-try';
  head.append(el('span', 'spacer'), tryBtn);

  // 实际会怎么跑：放最上面，下面改一处这里跟着变。大半跟下面的表单重复，平时收成一行（模型最后叫什么），
  // 有打架 / 跑不了的在这一行标红
  const be = el('details', 'adv eff'); be.open = effOpen;
  be.ontoggle = () => { effOpen = be.open; };
  const es = el('small'); es.id = 'explain-sum';
  const esm = el('summary'); esm.append(el('span', null, '实际会怎么跑'), es);
  const kv = el('dl', 'kv eff'); kv.id = 'explain'; kv.appendChild(el('dd', 'note', '计算中…'));
  const eb = el('div', 'advbody'); eb.appendChild(kv);
  be.append(esm, eb);
  body.appendChild(be);
  queueExplain();

  // 基本
  const b1 = blk('基本');
  const codex = t.agent === 'codex', acp = t.agent === 'acp';
  const engine = el('div', 'seg2');
  engine.setAttribute('role', 'group'); engine.setAttribute('aria-label', '模板执行器');
  for (const [value, label] of Object.entries(ENGINES)) {
    const button = el('button', null, label);
    button.setAttribute('aria-pressed', String((t.agent || 'claude') === value));
    button.onclick = () => {
      if ((t.agent || 'claude') === value) return;
      const original = saved.templates[renamed[name] || name];
      const risk = riskOf(t) ?? 0;   // 认不出的按只读带过去，宁紧勿松
      setOr(t, 'agent', value === 'claude' ? undefined : value);
      setOr(t, 'model', (original?.agent || 'claude') === value ? original?.model : undefined);
      // 权限按大概的风险带过去；别的执行器的字段删掉，免得 config.json 里留个不生效的 bypassPermissions
      for (const k of ['permissionMode', 'codexSandbox', 'codexApproval', 'codexEffort', 'codexTier', 'acpMode', 'acpEffort']) delete t[k];
      if (value !== 'acp') delete t.acpAgent;
      else if (draft.acp.length === 1) t.acpAgent = draft.acp[0].name;   // 只登记了一个就直接用它
      if (value === 'claude') t.permissionMode = ['plan', 'auto', 'bypassPermissions'][risk];
      else if (value === 'codex') setOr(t, 'codexSandbox', [undefined, 'workspace-write', 'danger-full-access'][risk]);
      // ACP：模式各家不一样，先不选 = 它认得的安全模式，在下面权限里再挑
      touch(); rerenderPane();
    };
    engine.appendChild(button);
  }
  b1.appendChild(row('执行器', engine, codex ? '走本机 Codex App，模型留空用 Codex 自己的配置'
    : acp ? '走 ACP 协议接别的 harness（cxb、agy……）：用它自己的登录、模型和 MCP' : undefined));
  const projHint = el('p', 'hint');
  const syncProj = () => {
    projHint.className = 'hint' + (t.project ? '' : ' bad');
    projHint.textContent = t.project ? '' : '还没选项目，用这个模板的会话不会跑';
  };
  const proj = projPicker(t.project || '', (v) => { setOr(t, 'project', v); syncProj(); touch(); });
  syncProj();
  if (acp) {
    const hs = el('select'); hs.setAttribute('aria-label', 'ACP harness');
    hs.append(new Option(draft.acp.length ? '选一个…' : '还没登记，先去 ACP 页', ''), ...draft.acp.filter((a) => a.name).map((a) => new Option(a.name + ' · ' + a.command, a.name)));
    if (t.acpAgent && !draft.acp.some((a) => a.name === t.acpAgent)) hs.append(new Option(t.acpAgent + '（已删，重新选一个）', t.acpAgent));
    hs.value = t.acpAgent || '';
    hs.onchange = () => { setOr(t, 'acpAgent', hs.value); delete t.model; delete t.acpMode; delete t.acpEffort; touch(); rerenderPane(); };
    const hh = t.acpAgent ? acpStatus(t.acpAgent) : el('p', 'hint bad', '没选，用这个模板的会话跑不了');
    hh.append(' · ', goLink('管理 ACP', ACPP));
    const pr = acpProbe[t.acpAgent] || {};
    if (t.acpAgent && !acpProbe[t.acpAgent] && draft.acp.some((a) => a.name === t.acpAgent)) queueMicrotask(() => loadAcp(t.acpAgent));
    // 模型：它报的列表（可能分组），选了它没报的值（手改的 / 它下线了）也留着
    const ms = el('select'); ms.setAttribute('aria-label', 'ACP 模型');
    ms.append(new Option('跟随它的默认' + (pr.model ? '（' + pr.model + '）' : ''), ''));
    const groups = new Map();
    for (const m of pr.models || []) { if (!groups.has(m.group || '')) groups.set(m.group || '', []); groups.get(m.group || '').push(m); }
    for (const [g, list] of groups) {
      const box = g ? Object.assign(document.createElement('optgroup'), { label: g }) : ms;
      for (const m of list) box.appendChild(new Option(m.name === m.value ? m.value : m.name + ' · ' + m.value, m.value));
      if (g) ms.appendChild(box);
    }
    if (t.model && !(pr.models || []).some((m) => m.value === t.model)) ms.append(new Option(t.model + (pr.models ? '（它没报这个）' : ''), t.model));
    ms.value = t.model || '';
    ms.onchange = () => { setOr(t, 'model', ms.value); touch(); };
    // 推理强度：它报的 thought_level（cxb 叫 Reasoning，agy 叫 Thinking Level）；没报就不显示
    const es = el('select'); es.setAttribute('aria-label', 'ACP 推理强度');
    es.append(new Option('跟随它的默认' + (pr.effort ? '（' + pr.effort + '）' : ''), ''), ...(pr.efforts || []).map((e) => new Option(e.name === e.value ? e.value : e.value + ' · ' + e.name, e.value)));
    if (t.acpEffort && !(pr.efforts || []).some((e) => e.value === t.acpEffort)) es.append(new Option(t.acpEffort + (pr.efforts ? '（它没报这个）' : ''), t.acpEffort));
    es.value = t.acpEffort || '';
    es.onchange = () => { setOr(t, 'acpEffort', es.value); touch(); };
    b1.append(row('项目', proj, projHint), row('Harness', hs, hh), row('模型', ms));
    if (pr.efforts?.length || t.acpEffort) b1.append(row('推理强度', es));
  } else if (codex) {
    b1.append(row('项目', proj, projHint), codexModelFields(t.model || '', t.codexEffort || '', t.codexTier || '', true, codexBusy || !codexData, (model, effort, tier) => {
      setOr(t, 'model', model); setOr(t, 'codexEffort', effort); setOr(t, 'codexTier', tier); touch();
    }));
    if (!codexData && !codexBusy && !codexError) queueMicrotask(() => loadCodex());
    if (codexError) b1.append(el('p', 'warn', codexError), btn('重新连接', () => loadCodex()));
  } else {
    // 选档位：每个来源在「API」页说这一档在它那儿叫什么，换来源不用回来改。真要钉死某个模型才写全名
    const CUSTOM = '\u0000custom';
    const tierOf = (v) => ['', 'opus', 'sonnet', 'haiku'].includes(v || '') ? (v || '') : CUSTOM;
    const ms = el('select'); ms.setAttribute('aria-label', '模型档位');
    ms.append(new Option('默认（Claude Code 自己挑）', ''), new Option('opus · 强', 'opus'), new Option('sonnet · 中', 'sonnet'),
      new Option('haiku · 快', 'haiku'), new Option('写完整模型名…', CUSTOM));
    ms.value = tierOf(t.model);
    const custom = el('input'); custom.placeholder = '比如 claude-opus-4-1'; custom.setAttribute('list', 'modellist'); custom.spellcheck = false;
    custom.setAttribute('aria-label', '完整模型名');
    custom.value = ms.value === CUSTOM ? t.model : ''; custom.hidden = ms.value !== CUSTOM;
    ms.onchange = () => {
      custom.hidden = ms.value !== CUSTOM;
      setOr(t, 'model', ms.value === CUSTOM ? custom.value.trim() : ms.value);
      if (ms.value === CUSTOM) custom.focus();
      touch();
    };
    custom.oninput = () => { setOr(t, 'model', custom.value.trim()); touch(); };
    // 打哪个 API：默认按「API 来源」的顺序，出问题自动换；也可以固定用其中一个（固定了就不换）
    const api = el('select');
    api.append(new Option('按顺序用，出问题换下一个', ''), ...draft.apis.map((a) => new Option('固定用「' + a.name + '」', a.name)));
    api.value = draft.apis.some((a) => a.name === t.api) ? t.api : '';
    api.onchange = () => { if (api.value) t.api = api.value; else delete t.api; touch(); };
    const ah = el('p', 'hint', draft.apis.length ? draft.apis.map((a) => a.name).join(' → ') + ' · ' : '没配来源，跟 claude 自己的配置走 · ');
    ah.appendChild(goLink(draft.apis.length ? '改来源' : '去配', API));
    b1.append(row('项目', proj, projHint), row('模型', [ms, custom], '档位在每个来源上叫什么，在 Claude Code 页的「API 来源」里填'), row('API', api, ah));
  }

  const eng = engineOf(t);
  if (eng === 'acp') {
    // ACP 的权限 = 它自己的会话模式，直接列它报的（带它自己的说明）
    const pr = acpProbe[t.acpAgent] || {};
    const ps = el('select'); ps.setAttribute('aria-label', '权限');
    ps.append(new Option(pr.modes ? (pr.safe ? '默认：' + pr.safe + '（改东西先问）' : '默认：跟它自己的（没有认得的安全模式）') : '默认模式 · 权限未确认', ''),
      ...(pr.modes || []).map((m) => new Option(m.name && m.name !== m.id ? m.id + ' · ' + m.name : m.id, m.id)));
    if (t.acpMode && !(pr.modes || []).some((m) => m.id === t.acpMode)) ps.append(new Option(t.acpMode + (pr.modes ? '（它没有这个模式了）' : ''), t.acpMode));
    ps.value = t.acpMode || '';
    const ph = el('p', 'hint');
    const syncAcpPerm = () => {
      const id = ps.value || pr.safe, m = (pr.modes || []).find((x) => x.id === id);
      const bad = !id || !ACP_LEVEL.slice(0, 2).some((l) => l.includes(id));
      const text = (m?.description ? m.description + '。' : '') + (ACP_LEVEL[2].includes(id) ? '只给自己用的模板。' : '')
        + (pr.modes && !id ? '它不来问就直接做的操作管不到。' : '') + '它来问的：读文件、搜索、查网页放行，其余拒绝（飞书里没人点）';
      ph.className = 'hint bad'; ph.textContent = bad ? text : ''; ps.title = text;
    };
    ps.onchange = () => { setOr(t, 'acpMode', ps.value); syncAcpPerm(); touch(); };
    syncAcpPerm();
    b1.appendChild(row('权限', ps, ph));
  } else {
    // Claude Code 的 --permission-mode / Codex 的沙箱 + 审批，原样列；说明放下面
    const pick = (label, list, cur, set) => {
      const sel = el('select'); sel.setAttribute('aria-label', label);
      sel.append(...list.map(([v, name]) => new Option(v + '（' + name + '）', v)));
      sel.value = cur;
      const h = el('p', 'hint');
      const sync = () => { const o = list.find(([v]) => v === sel.value) || []; sel.title = o[2] || ''; h.textContent = o[3] === 2 ? o[2] : ''; h.className = 'hint bad'; };
      sel.onchange = () => { set(sel.value); sync(); touch(); };
      sync();
      return row(label, sel, h);
    };
    if (eng === 'claude') b1.appendChild(pick('权限', CC_PERM, t.permissionMode || 'auto', (v) => { t.permissionMode = v; }));
    else {
      const ap = () => pick('审批', CODEX_APPROVAL, codexApproval(t), (v) => { t.codexApproval = v; });
      let apRow = ap();
      // 审批没单独选过时跟着沙箱走（workspace-write → on-request），换沙箱要重画
      b1.append(pick('沙箱', CODEX_SANDBOX, t.codexSandbox || 'read-only', (v) => {
        setOr(t, 'codexSandbox', v === 'read-only' ? undefined : v);
        const n = ap(); apRow.replaceWith(n); apRow = n;
      }), apRow);
    }
  }
  body.appendChild(b1);

  // 怎么回
  const b2 = blk('模板提示词', '自动回复时规定怎么回，定时任务在这里写要执行的指令。');
  // 两段长提示词平时只露开头几行（页面太长），点进去展开改
  const ta = el('textarea', 'prose fold'); ta.rows = 12; ta.value = t.prompt || ''; ta.placeholder = '留空 = 不加系统提示词';
  ta.id = 'template-prompt'; ta.setAttribute('aria-label', '系统提示词');
  ta.oninput = () => { setOr(t, 'prompt', ta.value.trim()); touch(); };
  const fill = el('button', 'link', '填入内置默认那段');
  // 改了就存，覆盖掉就回不来了：里面有字先问一句
  fill.onclick = async () => { if (ta.value.trim() && !(await ask('用内置默认那段盖掉现在的提示词？', '盖掉'))) return; ta.value = cfg.defaultPrompt; setOr(t, 'prompt', ta.value.trim()); touch(); };
  const ph = el('p', 'hint');
  const count = (cfg.schedules || []).filter((s) => s.template === (renamed[name] || name)).length;
  if (count || scheduleDraft?.x.template === name) {
    ph.append('定时任务按这段指令执行。' + (count ? count + ' 个任务在用。' : '') + (n || defs.length ? '这个模板也用于自动回复，建议给定时任务单独建模板。' : ''));
    ph.append(' ');
  }
  ph.appendChild(fill);
  b2.append(ta, ph);
  body.appendChild(b2);

  // 先判定
  const b3 = blk('先判定要不要回', '开着：每条先判一下，要回才交给执行器；转给我 = 私聊你一条；叫停 = 掐掉在跑的。关着：每条都直接交给执行器');
  b3.querySelector('.blkh').appendChild(sw(!!t.judge, '', (on) => {
    if (on) t.judge = judgeStash[name] || t.judge || cfg.defaultJudge;
    else { judgeStash[name] = t.judge; delete t.judge; }
    touch(); rerenderPane();
  }));
  const jtg = el('p', 'hint'); jtg.id = 'judge-target'; jtg.hidden = true;
  b3.appendChild(jtg);
  if (t.judge) {
    const jtip = el('p', 'hint'); jtip.append(goLink('换判定接口', JUDGE));
    b3.appendChild(jtip);
    const jt = el('textarea', 'prose fold'); jt.rows = 14; jt.value = t.judge; jt.setAttribute('aria-label', '判定提示词');
    jt.oninput = () => { setOr(t, 'judge', jt.value.trim()); touch(); };
    const jf = el('button', 'link', '换成内置默认判定');
    jf.onclick = async () => { if (jt.value.trim() && jt.value.trim() !== cfg.defaultJudge.trim() && !(await ask('用内置默认判定盖掉现在这段？', '盖掉'))) return; jt.value = cfg.defaultJudge; t.judge = cfg.defaultJudge; touch(); };
    const jh = el('p', 'hint'); jh.appendChild(jf);
    b3.append(jt, jh);
  }
  body.appendChild(b3);

  // 高级
  const adv = el('details', 'adv'); adv.open = advOpen;
  adv.ontoggle = () => { advOpen = adv.open; };
  const set = [eng === 'claude' && t.claudeSettings && 'CC settings', eng === 'claude' && t.claudeArgs && '额外参数', t.self && '处理自己的消息'].filter(Boolean);
  const sm = el('summary'); sm.append(el('span', null, '高级'), el('small', null, set.length ? '已设：' + set.join('、') : eng !== 'claude' ? '自测' : 'Claude Code settings、额外参数、自测'));
  adv.appendChild(sm);
  const ab = el('div', 'advbody');

  if (eng === 'claude') {

    const cs = el('textarea'); cs.rows = 5; cs.spellcheck = false;
    cs.value = t.claudeSettings ? JSON.stringify(t.claudeSettings, null, 2) : '';
    cs.placeholder = '{ "env": { "ANTHROPIC_MODEL": "xxx" } }';
    const csHint = el('p', 'hint');
    cs.oninput = () => {
      const v = cs.value.trim();
      try {
        if (!v) delete t.claudeSettings;
        else {
          const o = JSON.parse(v);
          if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('要是一个 JSON 对象');
          t.claudeSettings = o;
        }
        csHint.className = 'hint'; csHint.textContent = ''; touch();
      } catch (e) { csHint.className = 'hint bad'; csHint.textContent = 'JSON 不对，这次没记上：' + e.message; }
    };
    const csRow = row('settings', cs, csHint);
    csRow.querySelector('.lb').appendChild(tip('叠在 ~/.claude/settings.json 上，格式一样'));
    ab.appendChild(csRow);

    const args = el('input'); args.value = (t.claudeArgs || []).join(' '); args.placeholder = '--max-turns 30';
    args.oninput = () => { setOr(t, 'claudeArgs', args.value.split(/\s+/).filter(Boolean)); touch(); };
    ab.appendChild(row('额外参数', args));
  }
  ab.appendChild(row('自测', sw(t.self, '也处理我自己发的消息', (on) => { setOr(t, 'self', on || undefined); touch(); })));
  adv.appendChild(ab);
  body.appendChild(adv);

  // 删除：页底一行，不单独占一张框
  const bd = el('div', 'delrow');
  if (defs.length) {
    const h = el('p', 'hint'); h.style.margin = '0';
    h.append(defs.map(([, , l]) => l).join('、') + ' 的默认模板删不了，先去 ', goLink('入口', ENTRY), ' 换一个默认');
    bd.appendChild(h);
  } else {
    const del = withIco(btn('删除模板', () => deleteTemplate(name), 'ghost danger'), 'trash-2');
    bd.append(del, el('span', 'pmeta', users.length ? users.length + ' 个会话在用，删了改用「' + draft.user.defaultTemplate + '」' : ''));
  }
  body.appendChild(bd);
}

/**
 * 项目选择器：一张卡片（文件夹名 + 路径），点开是菜单：在 Finder 里选… → 用过的目录（自己选的能 × 掉）→ 粘贴路径。
 * 一个都没用过、又弹得出系统框：点卡片直接弹 Finder，不绕菜单。
 * 选过的目录登记成工作区，下次在哪儿选都在「用过的」里。↑↓ 在菜单里挪，Esc 收起（不冒泡，免得把整个设置页也关了）。
 * empty = 没选时卡片上写什么（试跑那里是「跟模板走」）
 */
const FOLDER_SVG = '<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M2.5 5.5a1.5 1.5 0 0 1 1.5-1.5h3.6l1.8 2H16a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';
const IS_MAC = /Mac/.test(navigator.platform);
const folderIcon = () => { const s = el('span', 'pick-ic'); s.innerHTML = FOLDER_SVG; return s; };
const tilde = (p) => projData.home && (p === projData.home || p.startsWith(projData.home + '/')) ? '~' + p.slice(projData.home.length) : p;
function projPicker(value, onset, empty = '还没选项目') {
  const w = el('div', 'pick');
  const card = el('button', 'pick-card'); card.type = 'button'; card.setAttribute('aria-haspopup', 'menu'); card.setAttribute('aria-expanded', 'false');
  w.appendChild(card);
  let menu = null;

  const paint = () => {
    const ws = projData.workspaces.find((x) => x.path === value);
    const txt = el('span', 'pick-txt');
    if (value) txt.append(el('b', null, ws ? ws.name : projName(value)), el('small', null, tilde(value)));
    else txt.append(el('span', 'pick-empty', empty));
    card.replaceChildren(folderIcon(), txt, el('span', 'pick-chg', value ? '更换' : '选择'));
    card.title = value;
    card.classList.toggle('is-empty', !value);
  };
  // 选定的目录顺手登记成工作区。登记过的、不存在的、重名的后端会拒，不影响这里用它
  // ponytail: 跟已有工作区重名（比如两个都叫 order）就不登记了，要的话后端自动加后缀
  const register = async (p) => {
    if (!p || projData.workspaces.some((x) => x.path === p)) return;
    await post('/api/setup/workspace/add-existing', { path: p }).catch(() => {});
    await loadProjects();
    paint();
  };
  const set = (v) => { value = v; paint(); onset(v); close(); register(v); };
  const finder = async () => {
    close();
    const d = await post('/api/pick-folder', {}).catch(() => ({}));
    if (d && d.path) set(d.path);
    card.focus();
  };
  const close = () => {
    if (!menu) return;
    menu.remove(); menu = null;
    card.setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', outside, true);
  };
  const outside = (e) => { if (!w.contains(e.target)) close(); };
  const item = (cls, parts, pick) => {
    const b = el('button', 'pick-it' + (cls ? ' ' + cls : '')); b.type = 'button'; b.setAttribute('role', 'menuitem');
    b.append(...parts); b.onclick = pick;
    return b;
  };
  const draw = () => {
    menu.textContent = '';
    if (projData.canPick) menu.appendChild(item('pick-finder', [folderIcon(), IS_MAC ? '在 Finder 里选文件夹…' : '选择文件夹…'], finder));
    if (projData.workspaces.length) {
      menu.appendChild(el('div', 'pick-h', '用过的'));
      for (const x of projData.workspaces) {
        const row = el('div', 'pick-row');
        row.appendChild(item(x.path === value ? 'is-cur' : '', [el('b', null, x.name), el('small', null, tilde(x.path))], () => set(x.path)));
        if (!x.managed) {
          const del = el('button', 'pick-x', '×'); del.type = 'button';
          del.title = '从列表里去掉（不删文件）'; del.setAttribute('aria-label', '从列表里去掉 ' + x.name);
          del.onclick = async () => {
            const d = await post('/api/setup/workspace/forget', { workspace: x.name }).catch((e) => ({ error: e.message }));
            if (d && d.error) return alert(d.error);
            await loadProjects();
            if (menu) { draw(); menu.querySelector('button')?.focus(); }
          };
          row.appendChild(del);
        }
        menu.appendChild(row);
      }
    }
    // 手填：弹不出系统框（Linux / Windows 上的命令行版），或者路径刚好在剪贴板里
    const path = el('input', 'pick-path'); path.placeholder = projData.canPick ? '或者粘贴一个目录路径，回车' : '粘贴一个目录路径，回车';
    path.spellcheck = false; path.setAttribute('aria-label', '目录路径');
    path.onkeydown = (e) => { if (e.key === 'Enter' && path.value.trim()) { e.preventDefault(); set(path.value.trim()); card.focus(); } };
    menu.appendChild(path);
  };
  const open = () => {
    menu = el('div', 'pick-menu'); menu.setAttribute('role', 'menu');
    w.appendChild(menu); draw();
    card.setAttribute('aria-expanded', 'true');
    document.addEventListener('mousedown', outside, true);
    (menu.querySelector('.is-cur') || menu.querySelector('button, input')).focus();
  };
  card.onclick = () => {
    if (menu) close();
    else if (projData.canPick && !projData.workspaces.length) finder();
    else open();
  };
  w.onkeydown = (e) => {
    if (!menu) return;
    if (e.key === 'Escape') { e.stopPropagation(); close(); card.focus(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const all = [...menu.querySelectorAll('button.pick-it, input')];
      const i = all.indexOf(document.activeElement);
      e.preventDefault();
      all[(i + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus();
    }
  };
  paint();
  return w;
}

/** 离开这一页（去向导之类）：设置里有没保存的改动先问 */
async function leave(url) { if (await okToLeave()) location.href = url; }

async function deleteTemplate(name) {
  if (Object.keys(draft.templates).length <= 1) return alert('至少要留一个模板');
  const users = usersOf(name);
  // 改了就存，删了回不来：没人用的也问一句
  if (!(await ask(users.length ? users.length + ' 个会话在用它，删了会改用默认模板。确定？' : '删除模板「' + name + '」？', '删掉'))) return;
  delete draft.templates[name];
  delete renamed[name];
  for (const id of users) draft.user.chats[id] = '';
  if (draft.user.defaultTemplate === name) draft.user.defaultTemplate = Object.keys(draft.templates)[0];
  for (const [id, t] of Object.entries(draft.bot.chats)) if (t === name) delete draft.bot.chats[id];
  if (draft.bot.defaultTemplate === name) draft.bot.defaultTemplate = Object.keys(draft.templates)[0];
  pane = draft.user.defaultTemplate;
  renderSettings();
  queueSave(0);
}
function renameTemplate(from, to, input) {
  if (!to || to === from) { input.value = from; return; }
  if (draft.templates[to]) { input.value = from; return alert('已经有叫「' + to + '」的模板了'); }
  // 保持在列表里的位置
  draft.templates = Object.fromEntries(Object.entries(draft.templates).map(([k, v]) => [k === from ? to : k, v]));
  const origin = renamed[from] || from;
  if (scheduleDraft?.x.template === from) scheduleDraft.x.template = to;
  delete renamed[from];
  if (origin !== to) renamed[to] = origin;
  for (const m of [draft.user, draft.bot]) {
    for (const [id, t] of Object.entries(m.chats)) if (t === from) m.chats[id] = to;
    if (m.defaultTemplate === from) m.defaultTemplate = to;
  }
  if (from in judgeStash) { judgeStash[to] = judgeStash[from]; delete judgeStash[from]; }
  pane = to;
  renderSettings();
  queueSave(0);
}
