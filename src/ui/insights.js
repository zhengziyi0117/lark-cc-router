/* ---------- 作业统计、运行状态和历史 ---------- */
function report(title, wide = false) {
  const dialog = el('dialog', 'report' + (wide ? ' report-wide' : ''));
  dialog.setAttribute('aria-label', title);
  const head = el('header', 'row2'), body = el('div', 'report-body');
  const close = withIco(btn('关闭', () => dialog.close(), 'icon'), 'x', true);
  head.append(el('h2', null, title), el('span', 'spacer'), close);
  dialog.append(head, body);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
  return { dialog, head, body };
}

async function readReport(path, params) {
  const r = await fetch(path + '?' + new URLSearchParams(params));
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || '读取失败');
  return data;
}

// 会话列表和历史补查都可能晚于弹窗。只改名字，保留筛选、焦点和已翻出的各页。
function refreshChatLabels() {
  if (!$('run').hidden) for (const o of $('r-chat').options) if (o.value) o.textContent = chatName(o.value);
  for (const body of document.querySelectorAll('dialog.report[open] .report-body')) {
    const top = body.scrollTop;
    for (const node of body.querySelectorAll('[data-report-chat]')) {
      const name = chatName(node.dataset.reportChat);
      if (node.textContent !== name) node.textContent = name;
    }
    body.scrollTop = top;
  }
}

function requestReportChats(ids) {
  const chats = [...new Set(ids.filter(Boolean))];
  if (chats.length) ensureChats(chats).catch(() => {}); // 补查失败仍能查看统计和历史
}

async function historyList(box, filters, dialog, next) {
  const more = btn('加载中…', () => {}, 'ghost');
  more.disabled = true;
  box.append(more);
  try {
    const d = await readReport('/api/history', { ...filters, ...next });
    if (!dialog.open || !box.isConnected) return;
    if (!next && !d.jobs.length) box.append(el('p', 'note', '没有符合条件的记录'));
    const chats = [];
    for (const row of d.jobs) {
      const j = jobs.get(row.id) || row;
      const item = btn('', async () => {
        if (draft) await closeSettings();
        if (draft) return;
        dialog.close();
        if (!jobs.has(row.id)) jobs.set(row.id, row);
        sel = row.id; grp = ''; jMode = 'all'; onlyFail = false;
        jq = $('jsearch').value = '';
        trimHistory(); focusJob(row.id);
        $('jobs').querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
      }, 'hist-row');
      const title = el('div');
      const to = el('span', null, j.chatId ? chatName(j.chatId) : '自己');
      if (j.chatId) { to.dataset.reportChat = j.chatId; chats.push(j.chatId); }
      const who = j.cron ? '定时 · ' + j.cron : j.who;
      const s = row.summary, multi = s?.jobs > 1;
      const result = multi ? { status: s.status, sendError: s.undelivered } : j;
      const output = multi ? s.output : j.out;
      const details = el('small');
      details.append(who ? who + ' · ' : '', to, ' · ' + [j.mode === 'bot' ? botTag(j) : '本人',
        j.profile?.template || '未记录模板', multi ? s.jobs + ' 问' : j.endedAt && dur(j.endedAt - j.startedAt),
        output && tok(output) + ' 输出'].filter(Boolean).join(' · '));
      title.append(el('b', null, oneLine(j.q) || '（无正文）'), details);
      item.append(el('time', null, when(j.startedAt)), title, el('span', isFail(result) ? 'warn' : '', st(result)));
      item.title = multi ? oneLine(j.q) : j.sendError || j.error || j.reason || oneLine(j.q);
      box.append(item);
    }
    if (d.next) box.append(btn('加载更多', (e) => { e.currentTarget.remove(); historyList(box, filters, dialog, d.next); }, 'ghost'));
    requestReportChats(chats);
  } catch (e) { if (dialog.open && box.isConnected) box.append(el('p', 'warn', e.message)); }
  finally { more.remove(); }
}

function scheduleHistory(x) {
  const { body, dialog } = report('定时任务 · ' + x.name);
  const hint = el('p', 'note', '按任务名查询，包含手动执行。');
  body.append(hint);
  if (x.on) nextOf(x.cron).then((r) => { if (r.next?.length) hint.textContent += ' 下次 ' + runAt(r.next[0]); });
  historyList(body, { schedule: x.name }, dialog);
}

const reportLabel = {
  chat: (s) => s ? chatName(s) : '发给自己',
  template: (s) => s || '未记录',
};
const reportKeys = ['total', 'jobs', 'done', 'failed', 'skipped', 'running', 'undelivered', 'output', 'measured'];
function totals(rows) {
  const values = Object.fromEntries(reportKeys.map((k) => [k, 0]));
  for (const r of rows) for (const k of reportKeys) values[k] += r[k];
  return values;
}
function breakdown(rows, key) {
  const groups = new Map();
  for (const r of rows) {
    if (!groups.has(r[key])) groups.set(r[key], []);
    groups.get(r[key]).push(r);
  }
  return [...groups].map(([k, list]) => [k, totals(list)]).sort((a, b) => b[1].total - a[1].total);
}
function reportSelect(name, options, change) {
  const s = el('select');
  s.setAttribute('aria-label', name);
  for (const [key, label] of options) s.append(new Option(label, key));
  s.onchange = () => change(s.value);
  return s;
}

// 日期字符串来自服务端本地日历。用 UTC 做日历运算，避免客户端时区或夏令时让日期错位。
function calendar(data, counts, active, select) {
  const wrap = el('div', 'heat-wrap'), grid = el('div', 'heat-grid'), legend = el('div', 'heat-key');
  const info = el('span', null, '选择一天查看明细');
  const days = [], start = Date.parse(data.first), end = Date.parse(data.last);
  const offset = (new Date(start).getUTCDay() + 6) % 7, ms = 86400000;
  const weeks = Math.ceil(((end - start) / ms + 1 + offset) / 7);
  grid.style.gridTemplateColumns = '22px repeat(' + weeks + ', 1fr)';
  const place = (n, row, col) => { n.style.gridArea = row + '/' + col; grid.append(n); };
  ['一', '三', '五', '日'].forEach((lab, i) => place(el('span', null, lab), i * 2 + 2, 1));
  const levels = [1, 5, 15, 30];
  for (let t = start, i = offset; t <= end; t += ms, i++) {
    const date = new Date(t), day = date.toISOString().slice(0, 10), col = 2 + Math.floor(i / 7);
    if (date.getUTCDate() === 1 && col < weeks + 1) place(el('span', null, date.getUTCMonth() + 1 + '月'), 1, col);
    const n = counts.get(day)?.total || 0;
    const b = btn('', () => select(day === active ? '' : day), 'heat-cell');
    b.dataset.level = levels.filter((x) => n >= x).length;
    b.dataset.day = day; b.title = day + ' · ' + n.toLocaleString() + (data.unit === 'session' ? ' 个会话' : ' 条作业');
    b.setAttribute('aria-label', b.title); b.setAttribute('aria-pressed', day === active);
    b.onmouseenter = b.onfocus = () => { info.textContent = b.title; };
    b.tabIndex = day === (active || data.last) ? 0 : -1;
    b.onkeydown = (e) => {
      const delta = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 }[e.key];
      if (delta) { e.preventDefault(); days[(t - start) / ms + delta]?.focus(); }
    };
    days.push(b);
    place(b, 2 + i % 7, col);
  }
  legend.append(info, el('span', 'spacer'), '少');
  [0, ...levels].forEach((v, i) => {
    const chip = el('i', 'heat-cell'); chip.dataset.level = i;
    legend.append(chip, String(v) + (i ? '+' : ''));
  });
  legend.append('多');
  wrap.append(grid, legend);
  return wrap;
}

$('btn-stats').onclick = async () => {
  const { dialog, head, body } = report('作业统计', true);
  const state = { mode: '', kind: '', chat: null, template: null };
  let data, day = '', version = 0;
  const unit = reportSelect('统计口径', [['session', '按会话'], ['job', '按作业']], load);
  const year = reportSelect('统计区间', [['', '近 365 天']], load);
  head.lastChild.before(unit, year, btn('刷新', load, 'ghost'));
  const params = () => ({ unit: unit.value, ...(year.value && { year: year.value }) });
  async function load() {
    const current = ++version;
    body.replaceChildren(el('p', 'note', '正在汇总本机记录…'));
    try {
      const result = await readReport('/api/stats', params());
      if (current !== version || !dialog.open) return;
      if (unit.value === 'session' && result.unit !== 'session') throw new Error('重启本机服务后可按会话统计，当前可切换到按作业。');
      data = result;
      if (year.length === 1) for (let i = data.year; i >= data.firstYear; i--) year.append(new Option(i + ' 年', i));
      if (day < data.first || day > data.last) day = '';
      for (const key of ['chat', 'template']) if (!data.rows.some((r) => r[key] === state[key])) state[key] = null;
      paint();
      requestReportChats(data.rows.map((r) => r.chat));
    } catch (e) { if (current === version && dialog.open) body.replaceChildren(el('p', 'warn', e.message)); }
  }
  function paint() {
    const bySession = data.unit === 'session', countLabel = bySession ? '会话' : '作业';
    const filters = el('div', 'report-filters');
    const choose = (key, label, choices) => {
      // 空串本身也是一类（旧模板、发给自己），用下标区分「全部」。
      const select = reportSelect(label, choices.map((c, i) => [i, c[1]]), (i) => {
        state[key] = choices[i][0]; paint();
        body.querySelector('select[aria-label="' + label + '"]')?.focus({ preventScroll: true });
      });
      if (key === 'chat') choices.forEach(([id], i) => { if (id) select.options[i].dataset.reportChat = id; });
      select.selectedIndex = choices.findIndex(([k]) => k === state[key]);
      filters.append(select);
    };
    choose('mode', '入口', [['', '全部入口'], ...MODES]);
    choose('kind', '来源', [['', '全部来源'], ['message', '飞书消息'], ['cron', '定时任务']]);
    for (const [key, label] of [['chat', '会话'], ['template', '模板']]) {
      choose(key, label, [[null, '全部' + label], ...breakdown(data.rows, key).map(([k]) => [k, reportLabel[key](k)])]);
    }
    filters.append(btn('重置', () => { Object.assign(state, { mode: '', kind: '', chat: null, template: null }); day = ''; paint(); }, 'ghost'));
    const all = data.rows.filter((r) => (!state.mode || state.mode === r.mode) && (!state.kind || (state.kind === 'cron') === !!r.cron)
      && (state.chat === null || state.chat === r.chat) && (state.template === null || state.template === r.template));
    const counts = new Map(breakdown(all, 'day'));
    const rows = day ? all.filter((r) => r.day === day) : all, sum = totals(rows);
    const range = el('div', 'row2');
    range.append(el('b', null, day || data.first + ' 至 ' + data.last));
    if (day) range.append(btn('返回区间汇总', () => { day = ''; paint(); }, 'ghost'));
    else range.append(el('span', 'note', bySession ? counts.size + ' 天有首问' : '活跃 ' + counts.size + ' 天'));
    const tiles = el('div', 'report-tiles');
    const metrics = bySession ? [['total', '会话'], ['jobs', '作业（含追问）']] : [['total', '作业']];
    metrics.push(['done', '完成'], ['failed', '失败'], ['skipped', '跳过'], ['running', '处理中'], ['output', '输出 token']);
    for (const [k, label] of metrics) {
      const tile = el('div');
      tile.append(el('span', null, label), el('b', k === 'failed' && sum.failed ? 'report-error' : '', sum[k].toLocaleString()));
      tiles.append(tile);
    }
    const heat = calendar(data, counts, day, (d) => {
      const selected = d || day;
      day = d; paint();
      body.querySelector('[data-day="' + selected + '"]')?.focus({ preventScroll: true });
    });
    const note = (bySession
      ? '区间内同一会话只计一次，按首问日期和模板归类，状态看最后一问，输出累加各轮。无会话 ID 的消息和定时任务逐条计数。'
      : '按本机开始日期统计，每次飞书追问单独计数。重跑只计最后一次，网页试跑和网页追问不计入。')
      + '失败中有 ' + sum.undelivered.toLocaleString() + ' 条卡片投递异常。' + sum.measured.toLocaleString() + ' 条记录有输出用量。';
    body.replaceChildren(filters, range, tiles, heat, el('p', 'report-note', note));
    if (day) {
      const box = el('div');
      body.append(box);
      historyList(box, Object.fromEntries(Object.entries({ ...state, ...params(), day }).filter(([, v]) => v !== null)), dialog);
    } else {
      const tables = el('div', 'report-tables');
      for (const [key, heading] of [['chat', '群聊 / 私聊'], ['template', '模板']]) {
        const table = el('table'), tr = table.insertRow();
        for (const name of [heading, countLabel, '失败', '跳过', '输出']) tr.append(el('th', null, name));
        for (const [k, values] of breakdown(rows, key)) {
          const row = table.insertRow();
          const b = btn(reportLabel[key](k), () => { state[key] = k; paint(); }, 'ghost');
          if (key === 'chat' && k) b.dataset.reportChat = k;
          b.title = k || b.textContent;
          row.insertCell().append(b);
          for (const v of [values.total, values.failed, values.skipped, values.output ? tok(values.output) : '—']) row.insertCell().textContent = v;
        }
        tables.append(table);
      }
      body.append(sum.total ? tables : el('p', 'note', '这段时间没有符合条件的' + countLabel));
    }
  }
  await load();
};

const healthLabels = { off: '已关闭', enabled: '已开启', waiting: '等待连接', idle: '尚无记录', connecting: '连接中', connected: '已连接', running: '执行中',
  reconnecting: '等待重连', ok: '上次正常', error: '异常' };
async function refreshHealth(box) {
  try {
    const rows = await readReport('/api/health');
    $('btn-health').classList.toggle('has-dot', rows.some((r) => ['error', 'waiting', 'reconnecting'].includes(r.state)));
    if (!box) return;
    box.replaceChildren(el('p', 'report-note', '显示最近成功轮询时间和本次启动后的连接与执行记录。查看状态不会启动模型或发消息。'));
    for (const s of rows) {
      const row = el('div', 'health-row');
      row.append(el('b', null, s.name), el('span', ['error', 'waiting', 'reconnecting'].includes(s.state) ? 'report-error' : '', healthLabels[s.state] || s.state));
      row.append(el('small', null, [s.mode, s.since && when(s.since), s.error, s.retryAt && '重试 ' + when(s.retryAt),
        s.lastPoll && '最近成功轮询 ' + when(s.lastPoll), s.lastEventAt && '最近事件 ' + when(s.lastEventAt)].filter(Boolean).join(' · ')));
      box.append(row);
    }
  } catch (e) { if (box) box.replaceChildren(el('p', 'warn', e.message)); }
}
$('btn-health').onclick = () => {
  const { head, body } = report('运行状态');
  head.insertBefore(btn('刷新', () => refreshHealth(body), 'ghost'), head.lastChild);
  refreshHealth(body);
};
refreshHealth();
setInterval(() => { if (!document.hidden) refreshHealth(); }, 60000);
