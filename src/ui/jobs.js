/* ---------- 左列：群 ---------- */
const isP2P = (id) => chatOf(id)?.mode === 'p2p';
const chatKind = (id) => ({ p2p: '私聊', group: '群' })[chatOf(id)?.mode] || '类型未知';
const replyPlace = (id) => ({ p2p: '原私聊', group: '原话题' })[chatOf(id)?.mode] || '原会话';

function renderGroups() {
  const ul = $('groups');
  ul.textContent = '';
  const stats = groupStats();
  if (gKind === 'all') ul.appendChild(groupRow({ chatId: '', name: '全部作业' }, stats.get('')));
  if (!allChats) { ul.appendChild(el('li', 'note', '会话列表加载中（要起几次 lark-cli，几秒）…')); return; }
  if (chatsErr) ul.appendChild(el('li', 'note', '拿不到会话列表：飞书还没登录的话，去右上角「上手向导」登录'));

  const known = new Set(allChats.map((c) => c.chatId));
  // 已勾但不在列表里的（退群了之类）也列出来，否则没地方取消
  // 有作业但掉出了飞书前 100 个活跃会话的，也补上，不然中栏有作业、左栏找不到
  const extra = jobChatIds().filter((id) => !known.has(id))
    .map((id) => chatOf(id) || { chatId: id, name: chatName(id) });
  const kw = gq.trim().toLowerCase();
  let list = [...allChats, ...extra]
    .filter((c) => gKind === 'all' || c.mode === gKind)
    .filter((c) => !kw || (c.name + ' ' + c.chatId).toLowerCase().includes(kw));
  // 只看有作业的时候按最近一条作业排，像收件箱；平时沿用飞书的活跃顺序。跟着中栏的 @我 / @机器人 走
  if (gHasJobs) list = list.filter((c) => stats.has(c.chatId)).sort((a, b) => stats.get(b.chatId).last - stats.get(a.chatId).last);
  for (const c of list) ul.appendChild(groupRow(c, stats.get(c.chatId)));
  if (!list.length) ul.appendChild(el('li', 'note', allChats.length ? '没有匹配的' : ''));
}

function groupRow(c, s = {}) {
  const isAll = !c.chatId;
  const on = isAll || onAny(c.chatId);
  const li = el('li', 'grp' + (on ? ' on' : '') + (grp === c.chatId ? ' sel' : ''));
  if (!isAll) li.title = c.name + '\n' + c.chatId;
  li.append(isAll ? el('span', 'gav', '全') : avatarNode(c));

  const txt = el('span', 'gtxt');
  txt.appendChild(el('b', null, c.name));
  // 栏窄，年份省掉；没时间就退回"处理过几条"。单聊标出来，不然跟群混在一起分不清
  const n = s.total;
  const when = c.lastAt ? String(c.lastAt).replace(/^\d{4}-/, '') : '';
  const bits = [];
  if (!isAll && c.mode === 'p2p') bits.push('私聊');
  const ns = isAll ? 0 : schedsOf(c.chatId).length;
  if (ns) bits.push('定时 ' + ns);
  if (when) bits.push(when);
  else if (n) bits.push(`处理过 ${n} 条`);
  txt.appendChild(el('small', null, isAll ? '所有会话的作业' : bits.join('　')));
  li.appendChild(txt);

  const badge = el('span', 'gbadge');
  if (s.running) badge.appendChild(el('span', 'pulse'));
  if (s.failed) { const i = el('i', 'bad', String(s.failed)); i.title = s.failed + ' 条失败还没看（点开看过就不算了）'; badge.appendChild(i); }
  li.appendChild(badge);

  li.onclick = () => { grp = c.chatId; sel = null; renderGroups(); renderMid(); renderDetail(); };
  return li;
}

// 定时任务会落库，试跑和网页追问只在内存里。
const countedJob = (j) => !j.test || !!j.cron;

/** 一次统计所有会话，空键是总数。发给自己的定时任务没有 chatId，只算一次。 */
function groupStats() {
  const stats = new Map();
  for (const j of jobs.values()) {
    if (!countedJob(j) || !modeOk(j)) continue;
    for (const id of j.chatId ? ['', j.chatId] : ['']) {
      if (!stats.has(id)) stats.set(id, { running: 0, failed: 0, total: 0, last: 0 });
      const s = stats.get(id);
      s.total++;
      s.last = Math.max(s.last, j.startedAt);
      if (j.status === 'running') s.running++;
      else if (newFail(j)) s.failed++;
    }
  }
  return stats;
}

/* ---------- 中列：这个会话 + 它的作业 ---------- */
let jobPage = 1, jobSize = 1, pageFilter, pageOrder;
let hasIndex = false, search, pageLoad;
const pageRows = new Map();
const fullJob = (j) => j.stub ? pageRows.get(jobKey(j)) || j : j;
const bodyHit = (j) => [j.q, j.who, j.answer, j.reason].some((v) => v?.toLowerCase().includes(jq));

function goPage(n) {
  jumpTo = null;
  if (Number.isInteger(n)) jobPage = n;
  renderMid();
}
$('jprev').onclick = () => goPage(jobPage - 1);
$('jnext').onclick = () => goPage(jobPage + 1);
$('jpage').onfocus = (e) => e.target.select();
$('jpage').onkeydown = (e) => { if (e.key === 'Enter') e.target.blur(); };
$('jpage').onchange = (e) => goPage(Number(e.target.value));
new ResizeObserver(([entry]) => {
  const size = Math.max(1, Math.floor(entry.contentRect.height / 128));
  if (size === jobSize) return;
  jobPage = Math.floor((jobPage - 1) * jobSize / size) + 1;
  jobSize = size;
  $('jobs').style.setProperty('--size', size);
  renderMid();
}).observe($('jobs'));

function paginate(list) {
  const filter = JSON.stringify([grp, jMode, onlyFail, jq]);
  if (filter !== pageFilter) { jobPage = 1; pageFilter = filter; pageOrder = null; }
  if (jumpTo && jumpTo === sel) {
    jobPage = Math.floor(list.findIndex((g) => g.some((j) => jobKey(j) === jumpTo)) / jobSize) + 1;
    pageOrder = null;
  }
  // 翻历史时锁住顺序，新消息照常计数，回到第一页再排到顶部。
  if (jobPage <= 1) pageOrder = null;
  else if (!pageOrder) pageOrder = list.map((g) => keyOf(g[0]));
  else {
    const current = new Map(list.map((g) => [keyOf(g[0]), g]));
    list = pageOrder.map((k) => current.get(k)).filter(Boolean);
  }
  const pages = Math.ceil(list.length / jobSize);
  jobPage = Math.max(1, Math.min(pages, jobPage));
  $('jcount').textContent = list.length + ' 组';
  $('jprev').disabled = jobPage <= 1;
  $('jnext').disabled = jobPage >= pages;
  if (document.activeElement !== $('jpage') || pages <= 1) $('jpage').value = pages ? jobPage : 0;
  $('jpage').disabled = pages <= 1;
  $('jpages').textContent = '/ ' + pages;
  return list.slice((jobPage - 1) * jobSize, jobPage * jobSize);
}

function waiting(request, label) {
  const li = el('li', 'jempty', request.error || label);
  if (request.error) li.append(btn('重试', () => { pageLoad = search = null; renderMid(); }));
  $('jobs').append(li);
  return true;
}

function searching() {
  if (!hasIndex || !jq || jq.startsWith('#')) { search = null; return false; }
  if (search?.q !== jq) {
    const req = search = { q: jq };
    setTimeout(async () => {
      if (search !== req) return;
      const d = await post('/api/jobs', { q: req.q }).catch((e) => ({ error: e.message }));
      if (search !== req) return;
      if (d.error) req.error = d.error;
      else req.hits = new Set(d.hits);
      renderMid();
    }, 180);
  }
  if (search.hits) return false;
  paginate([]);
  return waiting(search, '搜索中…');
}

// 只缓存当前页和右侧选中的整段对话。翻页、重连后丢弃旧请求，实时状态始终优先。
function loadingPage(page) {
  const keep = new Set(page.flat().filter((j) => j.stub).map(jobKey));
  if (sel) for (const j of jobs.values()) if (j.stub && inSel(j)) keep.add(jobKey(j));
  for (const id of pageRows.keys()) if (!keep.has(id)) pageRows.delete(id);
  const ids = [...keep].filter((id) => !pageRows.has(id));
  if (!ids.length) { pageLoad = null; return false; }
  const key = JSON.stringify(ids);
  if (pageLoad?.key !== key) {
    const req = pageLoad = { key };
    loadRows(req, ids).catch((e) => {
      if (pageLoad !== req) return;
      req.error = e.message;
      renderMid();
    });
  }
  return waiting(pageLoad, '读取作业中…');
}

async function loadRows(req, ids) {
  const rows = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const d = await post('/api/jobs', { ids: ids.slice(i, i + 100) });
    if (pageLoad !== req) return;
    if (d.error) throw new Error(d.error);
    for (const j of d.jobs) rows.set(jobKey(j), j);
  }
  if (ids.some((id) => !rows.has(id))) throw new Error('作业记录已变化，请刷新页面');
  for (const [id, j] of rows) pageRows.set(id, j);
  renderMid();
  if (sel && [...rows.values()].some(inSel)) renderDetail();
}

function renderMid() {
  if (document.activeElement?.id === 'oc-prefix') return;   // 正在填前缀：来个事件就重画会把打了一半的字冲掉，失焦再画
  const head = $('ghead');
  head.textContent = '';
  const isAll = !grp;
  const c = isAll ? null : (chatOf(grp) || { chatId: grp, name: chatName(grp) });
  const r = isAll ? null : (resolvedFor('user', grp) || resolvedFor('bot', grp));

  const row = el('div', 'row2');
  row.appendChild(isAll ? el('span', 'gav big', '全') : avatarNode(c, true));
  const box = el('div'); box.style.minWidth = '0'; box.style.flex = '1';
  const h2 = el('h2', null, isAll ? '全部作业' : c.name);
  if (!isAll) h2.title = c.name + '\n' + c.chatId;   // 会话 ID 改 config.json 时要用，平时用不着露出来
  box.appendChild(h2);
  // 名字底下只留一行：私聊还是群、在哪个项目里查
  const sub = el('div', 'sub');
  if (isAll) sub.appendChild(el('span', null, MODES.filter(([k]) => cfg?.[k].on).map(([k, n]) => `${n}：${scopeText(cfg[k])}`).join('　') || '两个入口都关着'));
  else sub.appendChild(el('span', null, [chatKind(grp), r?.project && `在 ${projName(r.project)} 里查`].filter(Boolean).join(' · ')));
  box.appendChild(sub);
  row.appendChild(box);
  // 试跑放这儿：当成这个会话跑（全部作业页就是不指定会话）
  const tr = withIco(btn('试跑', () => openRun(null, undefined, grp), 'ghost'), 'play');
  tr.title = isAll ? '用所选执行器试跑，卡片只发给你自己' : '当成「' + c.name + '」里的消息真跑一次，卡片只发给你自己';
  row.appendChild(tr);
  head.appendChild(row);
  // 开关、模板、定时任务平时收成一行摘要：这一栏是拿来翻作业的，配置别占掉半屏。
  // 模型、权限这些是模板的事，点模板旁边的「编辑」看，这里不再摆一份
  // 全部作业页只有老的「发给自己」（不填会话）的定时任务，有才摆；新建去你自己那个私聊里建，一样是发给自己
  if (!isAll || schedsOf('').length) {
    const more = el('div', 'gmore');
    more.append(...(isAll ? [schedSection('')] : [chatCtl(grp), schedSection(grp)]));
    const tg = el('button', 'gctl');
    tg.append(el('span', null, ctlSummary(grp)), ico('chevron-down'));
    tg.title = ctlSummary(grp) + '（点开改）';
    const paint = () => { tg.setAttribute('aria-expanded', String(gOpen)); more.hidden = !gOpen; };
    tg.onclick = () => { gOpen = !gOpen; paint(); };
    paint();
    head.append(tg, more);
  }

  // 按入口筛。这里只有一个入口的作业时这排只是噪音（「@机器人 0」）—— 不显示的时候总数才单独标出来。
  // 筛选是全局的：别处选了 @机器人、这里又藏起来就没处改回去了，所以选着的时候照样显示
  const here = [...jobs.values()].filter((j) => !grp || j.chatId === grp);
  const counted = here.filter(countedJob);
  const showSeg = (counted.some((j) => j.mode === 'user') && counted.some((j) => j.mode === 'bot')) || jMode !== 'all';
  const frow = el('div', 'jrow');
  // 定时 / 试跑：点了等于搜「#定时」「#试跑」，再点取消。0 条的时候只是在占地方
  const t = here.length - counted.length, nc = here.filter((j) => j.cron).length;
  if (!showSeg) frow.append(tag(`共 ${counted.length} 条作业`));
  for (const [n, k] of [[nc, '定时'], [t, '试跑']]) {
    if (!n) continue;
    const on = jq === '#' + k;
    const b = el('button', 'chipbtn', `${k} ${n}`);
    b.setAttribute('aria-pressed', String(on));
    b.title = on ? '再点取消' : `只看${k}的（等于搜「#${k}」）`;
    b.onclick = () => setJq(on ? '' : k);
    frow.appendChild(b);
  }
  const nFail = here.filter((j) => modeOk(j) && newFail(j)).length;
  if (nFail || onlyFail) {
    const fb = el('button', 'chipbtn' + (nFail ? ' fail' : ''), `失败没看 ${nFail}`);
    fb.setAttribute('aria-pressed', String(onlyFail));
    fb.title = '只列没看过的失败。点开一条就算看过，换到下一条它就不在这里了；全部失败（含看过的）搜「#失败」';
    fb.onclick = () => { onlyFail = !onlyFail; renderMid(); };
    frow.appendChild(fb);
  }
  if (showSeg) {
    const seg = el('div', 'seg jfilter');
    seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', '按入口筛作业');
    for (const [k, label] of [['all', '全部'], ['user', '@我'], ['bot', '@机器人']]) {
      const n = k === 'all' ? counted.length : counted.filter((j) => j.mode === k).length;
      const b = el('button', null, `${label} ${n}`);
      b.title = '按作业累计，包含定时任务，不含试跑和网页追问';
      b.setAttribute('aria-pressed', String(jMode === k));
      b.onclick = () => { jMode = k; if (sel && !modeOk(jobs.get(sel) || {})) sel = null; renderGroups(); renderMid(); renderDetail(); };
      seg.appendChild(b);
    }
    frow.prepend(seg);
  }
  if (frow.childNodes.length) head.appendChild(frow);

  const ul = $('jobs');
  ul.textContent = '';
  if (searching()) return;
  const byKey = new Map();
  for (const j of here.filter(modeOk)) { const k = keyOf(j); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(j); }
  // 搜索对整串：哪一问、哪条结论、判定理由对上了都算
  const hit = (j) => (chatName(j.chatId) + ' ' + (j.chatId || '')).toLowerCase().includes(jq)
    || (j.stub ? search.hits.has(jobKey(j)) : bodyHit(j));
  const list = [...byKey.values()]
    .map((g) => g.sort((a, b) => a.startedAt - b.startedAt))
    // 「#定时」只搜标签（点列表上的标签就是这么填的）；不带 # 问题、结论、标签一起搜
    .filter((g) => !jq || (jq.startsWith('#') ? tagWords(g).toLowerCase().includes(jq.slice(1).trim()) : g.some(hit) || tagWords(g).toLowerCase().includes(jq)))
    // 正看着的那串失败留着：刚点开就算看过，不能在手底下消失
    .filter((g) => !onlyFail || g.some(newFail) || (g.some(isFail) && g.some((x) => jobKey(x) === sel)))
    .sort((a, b) => b.at(-1).startedAt - a.at(-1).startedAt);
  const page = paginate(list);
  if (loadingPage(page)) return;
  if (!page.length) {
    const li = el('li', 'jempty');
    li.append(
      el('div', 'je-t', jq ? '没有对得上的' : onlyFail ? '失败的都看过了' : here.length ? '这个入口下没有作业' : (grp ? '这个会话还没人 @你' : '还没人 @你')),
      el('div', 'je-s', jq ? '问题、提问的人、会话名、结论、标签都会搜；「#定时」「#失败」「#任务名」只搜标签' : onlyFail ? '要翻看过的，搜「#失败」' : here.length ? '换个筛选看看' : '有人 @你 或 @机器人，就会出现在这里'),
    );
    ul.appendChild(li);
    return;
  }
  for (const group of page) {
    const g = group.map(fullJob);
    const first = g[0], j = g.at(-1);
    const li = el('li', g.some((x) => jobKey(x) === sel) ? 'sel' : '');
    const line = el('div', 'jline');
    line.append(el('span', 'pill ' + j.status, st(j)));
    if (first.cron) line.append(tag('定时', 'jcron'));
    if (g.length > 1) line.append(tag(`${g.length} 问`));
    if (j.judgeMeta?.injection >= 0.5) line.append(tag('疑似注入', 'jwarn'));
    else if (j.judgeMeta?.urgency && ['高', '线上故障'].includes(j.judgeMeta.urgency.level)) line.append(tag('紧急·' + j.judgeMeta.urgency.level, 'jurg'));
    line.append(el('span', 'jtime', when(j.startedAt)));
    li.append(line, el('div', 'jq', first.q));
    if (g.length > 1) li.append(el('div', 'jlast', '↳ ' + oneLine(j.q)));
    // 结论开头一两行（没发出的展示判定理由）：翻历史的时候不用点进去就知道为什么回 / 为什么没回
    const ans = [...g].reverse().find((x) => x.answer)?.answer;
    if (ans) li.append(el('div', 'jans', oneLine(ans.replace(/[#*`>|]/g, '')).slice(0, 160)));
    else if (j.status === 'skipped' && j.reason) li.append(el('div', 'jans', j.reason));
    const meta = el('div', 'jmeta');
    if (j.test && !g.some((x) => !x.test)) meta.append(el('span', 'jtrial', trialName(j)));
    else {
      const src = g.find((x) => !x.test) || j;
      if (src.mode === 'bot') meta.append(el('span', 'pill', botTag(src)));
      if (src.oncall) meta.append(el('span', 'pill', 'oncall'));
      const whos = [...new Set(g.filter((x) => !x.test).map((x) => x.who))];
      meta.append(el('span', null, whos.slice(0, 2).join('、') + (whos.length > 2 ? ` 等 ${whos.length} 人` : '')));
      // 单聊里发问的人就是会话本身，照写会得到"张三 ▸ 张三"；没项目也别挂个"▸ —"
      const where = grp ? src.project && projName(src.project) : chatName(src.chatId);
      if (where && !whos.includes(where)) meta.append(el('span', 'jwhere', '▸ ' + where));
    }
    // 上下文看最近一问的（这个 session 现在多大），输出是整串加起来
    const uses = g.map(jobUse).filter(Boolean);
    const nums = el('div', 'jmeta');
    const txt = [j.endedAt && dur(j.endedAt - j.startedAt),
      uses.length && `上下文 ${tok(uses.at(-1).ctx)}`, uses.length && `输出 ${tok(uses.reduce((n, u) => n + u.out, 0))}`].filter(Boolean).join(' · ');
    if (txt) nums.append(el('span', null, txt));
    // 只有"没发出去"才值得标出来 —— 每条都挂个"已发出"只是噪音
    if (!j.posted || j.sendError) nums.append(threadChip(j));
    li.append(meta);
    if (nums.childNodes.length) li.append(nums);
    li.tabIndex = 0;
    li.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); li.click(); } };
    li.onclick = () => { sel = jobKey(j); renderMid(); renderDetail(); };
    ul.appendChild(li);
  }
}

const tag = (text, cls) => el('span', 'tag' + (cls ? ' ' + cls : ''), text);

/** 列表上这一串挂的标签拼成一句，给搜索用：搜「定时」「失败」「@机器人」「没发出」、定时任务名都能筛 */
function tagWords(g) {
  const j = g.at(-1), src = g.find((x) => !x.test);
  return [st(j), isFail(j) && '失败', g[0].cron && '定时', j.test && trialName(j), src && (src.mode === 'bot' ? '@机器人 ' + botTag(src) : '@我'), src?.oncall && 'oncall',
    g.length > 1 && `${g.length} 问`, j.judgeMeta?.injection >= 0.5 && '疑似注入', j.judgeMeta?.urgency?.level && '紧急·' + j.judgeMeta.urgency.level,
    threadState(j)[0]].filter(Boolean).join(' ');
}
/** 按某个标签筛：「#标签」填进搜索框（框里自带清空）。空 = 清掉 */
function setJq(tagText) { $('jsearch').value = tagText ? '#' + tagText : ''; jq = $('jsearch').value.toLowerCase(); renderMid(); }
// 列表里的标签点了就按它筛，不选中那一条。捕获阶段拦：li 自己的 onclick 在冒泡阶段
$('jobs').addEventListener('click', (e) => {
  const t = e.target.closest('.jline .pill, .jline .tag, .jmeta .pill, .jtrial');
  if (!t) return;
  e.stopPropagation();
  setJq(t.textContent);
}, true);

/** 中栏头部那行摘要展开没有。放外面：SSE 推一次重画一次也不会自己合上 */
let gOpen = false;
/** 收起时那一行：这个会话上开着的入口各用哪个模板，再加定时任务几个（栏窄，关着的不写）。全部作业页只有「发给自己」的定时任务 */
function ctlSummary(chatId) {
  const n = schedsOf(chatId).length;
  if (!chatId) return '定时任务 · 发给自己' + (n ? ` ${n} 个` : '：没有');
  const bits = MODES.filter(([k]) => cfg?.[k].on && (chatId in cfg[k].chats || covered(cfg[k], chatId)))
    .map(([k, name]) => `${cfg[k].apps?.[chatId] ? '@' + botName(cfg[k].apps[chatId]) : name}${chatId in (cfg[k].oncall || {}) ? ' + 新话题' : ''} ${cfg[k].resolved?.[chatId]?.template || cfg[k].defaultTemplate}`);
  if (n) bits.push(`定时 ${n}`);
  return bits.join(' · ') || '没开自动回';
}

/** 飞书那边到底有没有那张卡片 —— 闲聊是一条都不发的，得让人看出来 */
function threadState(j) {
  if (j.sendError && j.status !== 'running') return [j.posted ? '卡片没改上' : '卡片没发出', 'failed'];
  if (j.quiet) return ['没发飞书'];
  if (j.cron && j.status === 'skipped') return ['没发出 · 判断不用发'];
  if (j.cron && j.status === 'running') return ['跑完再发'];
  if (j.test) return j.posted ? [j.reply || (j.cron && j.chatId) ? '已发到原会话' : '已发给自己', 'done']
    : j.status === 'running' ? ['卡片发送中'] : ['卡片没发出', 'failed'];
  if (j.posted) return ['已发出', 'done'];
  // 补充到同一轮 Codex 排查的消息共用原卡片。
  if (j.status === 'done') return ['未单独发卡'];
  if (j.status === 'running') return ['还没发出 · 在看要不要回', 'running'];
  if (j.status === 'skipped') return ['没发出 · ' + (j.reason ? j.reason.split('：')[0] : '判断不用回')];
  return ['没发出', 'failed'];
}

function threadChip(j) {
  const [text, cls] = threadState(j);
  const chip = el('span', cls ? 'pill ' + cls : 'pill', text);
  if (j.sendError && j.status !== 'running') chip.title = j.sendError;
  return chip;
}
