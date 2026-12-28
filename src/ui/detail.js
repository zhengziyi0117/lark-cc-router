/* ---------- 右列：详情 ---------- */
/** 右栏摆着的这串里没看过的失败记成看过（页面在后台不算，切回来再记）。计数跟着减 */
function seeSel(g) {
  if (document.hidden) return;
  const fresh = g.filter((x) => !x.stub && newFail(x));
  for (const x of fresh) { jobs.get(jobKey(x)).seen = x.seen = true; post('/api/seen', { id: x.id, mode: x.mode }).catch(() => {}); }
  if (fresh.length) { renderGroups(); renderMid(); }
}
document.addEventListener('visibilitychange', () => { const j = sel && jobs.get(sel); if (j) seeSel(groupOf(keyOf(j))); });
// 试跑、网页追问、定时任务都带 test，收件人和发送身份以实际发送路径为准。
function resendTarget(j) {
  const reply = !j.test || j.replyTo;
  const toChat = reply || (j.cron && j.chatId);
  const who = j.mode === 'bot' && (reply || j.cron) ? (j.bot ? '机器人「' + botName(j.bot) + '」' : '机器人') : '你本人';
  const chat = chatOf(j.chatId);
  const where = toChat ? '「' + (chat?.name || j.chatId) + '」' + (reply && chat?.mode === 'group' ? '的原话题' : '') : '你自己';
  return who + '将向' + where + '重发一张卡片';
}

const canResend = (j) => !!(j?.sendError && j.answer && !j.quiet && (!j.reply || j.replyTo) && j.status !== 'running');
function resendButton(j) {
  const b = withIco(el('button', 'primary', '重发到飞书'), 'send');
  b.title = resendTarget(j) + '，沿用已有结论';
  b.onclick = async () => {
    const q = oneLine(j.q).slice(0, 60) || fullTime(j.startedAt);
    if (!(await ask(b.title + '。确认重发「' + q + '」的答复？', '重发'))) return;
    b.disabled = true;
    const d = await post('/api/resend', { id: j.id, mode: j.mode }).catch((e) => ({ error: e.message }));
    if (d.error) { alert(d.error); b.disabled = false; }
  };
  return b;
}

const turnOf = (id) => $('dbody').querySelector('.amsg[data-job="' + CSS.escape(id) + '"]')?.closest('.turn');
let jumpTo = null;
function focusJob(id) {
  if (!jobs.has(id)) return;
  jumpTo = sel = id;
  renderAll();
}

// 事件滚动淘汰时只重画这一问，同一帧收到多条只画一次。
const pendingTurns = new Set();
function refreshTurn(id) {
  if (pendingTurns.has(id)) return;
  pendingTurns.add(id);
  requestAnimationFrame(() => {
    pendingTurns.delete(id);
    const node = turnOf(id);
    const job = jobs.get(id);
    if (!node || job?.status !== 'running') return;
    const box = $('dbody'), near = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
    node.replaceWith(turnNode({ ...node._turn, job, events: job.events }, node._index));
    if (near) box.scrollTop = box.scrollHeight;
  });
}

let shownKey = null;   // 右栏现在摆的是哪一串：换了一串滚到底（最新那一问），同一串重画保住滚动位置
function renderDetail() {
  const j0 = sel && jobs.get(sel);
  const group = j0 ? groupOf(keyOf(j0)) : [];
  const g = group.some((x) => x.stub) ? [] : group;
  const j = g.at(-1);   // 头部、按钮都对着这一串里最新的那一问
  $('dhead').hidden = !j;
  const box = $('dbody');
  const same = shownKey === (j ? keyOf(j) : null), y = box.scrollTop;
  const nearBottom = box.scrollHeight - y - box.clientHeight < 160;
  shownKey = j ? keyOf(j) : null;
  box.textContent = '';
  seeSel(g);
  renderComposer(g);
  if (!j) {
    $('side').hidden = true;
    renderMap([]);
    box.appendChild(j0 ? el('p', 'note', '正在读取对话…') : emptyState());
    return;
  }

  const h = $('dhead');
  h.textContent = '';
  const isBot = j.mode === 'bot';
  const src = g.find((x) => !x.test);
  const dm = src && isP2P(src.chatId);
  const whom = src?.oncall ? '新开的话题' : isBot ? '@机器人' : '@你';
  h.appendChild(el('h2', null, !src ? (g[0].cron ? '定时任务「' + g[0].cron + '」' : j.reply || j.quiet ? '网页追问' : '手动试跑') : dm ? `${src.who} 在私聊里 ${whom}` : `${src.who} 在「${chatName(src.chatId)}」${whom}`));
  // 标题底下一行：什么时候 · 私聊还是群 · 几问 · 飞书那边发没发，右边是按钮。别的都在侧栏
  const tb = el('div', 'toolbar');
  const meta = el('div', 'dmeta');
  meta.append(el('span', null, fullTime(g[0].startedAt)), el('span', null, '·'),
    el('span', null, j.test ? (j.chatId ? chatName(j.chatId) : j.cron ? '发给自己' : '没指定会话') : chatKind(j.chatId)));
  if (g.length > 1) meta.append(el('span', null, '·'), el('span', null, `${g.length} 问 · 最新一问`));
  if (g[0].cron) meta.append(el('span', null, '·'), tag('定时 · ' + g[0].cron, 'jcron'));
  meta.append(threadChip(j));
  const acts = el('div', 'tacts');
  tb.append(meta, acts);
  const session = g.find((x) => x.session)?.session;
  const live = g.find((x) => x.status === 'running');
  const codex = session?.startsWith('codex:');
  const needHistory = session && !session.startsWith('acp:') && (!codex || (!live && g.some((x) => !x.events.length || x.events.length >= 400)));
  if (needHistory && !tx.has(session)) loadTx(session);
  const t = session && tx.get(session);
  const turns = chatTurns(g, t?.turns || []);
  if (live) {
    const stop = withIco(el('button', 'danger', '终止'), 'square');
    stop.title = '终止本次作业';
    stop.disabled = live.trace?.some((x) => x.step === 'cancelling') || false;
    stop.onclick = async () => {
      if (!(await ask('终止这次排查？', '终止'))) return;
      stop.disabled = true;
      const d = await post('/api/stop', { id: live.id }).catch((e) => ({ error: e.message }));
      if (d.error) { alert(d.error); stop.disabled = false; }
    };
    acts.appendChild(stop);
  }
  // 结论有了、只是卡片没发出去：同一个按钮变成「重发到飞书」，不重跑。
  // 飞书里来的「再跑一次」：回原会话、用原身份重跑（@我 是你本人，@机器人 是机器人）。试跑的没有原会话，照旧弹试跑框发给自己
  acts.appendChild(canResend(j) ? resendButton(j) : rerunButton(j));
  const side = withIco(el('button', 'ghost', '侧栏'), 'panel-right', true);
  side.setAttribute('aria-pressed', String(sideOpen));
  side.title = '这一串的概要、运行环境、用量、飞书卡片';
  side.onclick = () => { sideOpen = !sideOpen; try { localStorage.setItem('lcr.side', sideOpen ? '1' : '0'); } catch (e) {} renderDetail(); };
  acts.appendChild(side);
  h.appendChild(tb);

  box.appendChild(renderChat(turns, t, j));
  renderSide(g, turns, session, t, same);
  renderMap(turns);
  if (jumpTo === sel) turnOf(sel)?.scrollIntoView({ block: 'start' });
  else box.scrollTop = same && !nearBottom ? y : box.scrollHeight;
  if (jumpTo !== sel || t !== 'loading') jumpTo = null;
  markTurn();
}

function rerunButton(j) {
  const manualReply = !j.test && j.status === 'skipped';
  const again = el('button', manualReply ? 'primary' : null, manualReply ? '手动回复到飞书' : '再跑一次');
  if (j.test) {
    again.textContent = '试跑给自己';
    again.onclick = () => openRun(j, j.profile?.template);
  } else {
    const where = replyPlace(j.chatId);
    const as = j.mode === 'bot' ? '以机器人身份' : '以你的身份';
    again.title = manualReply ? `判定没发出去，手动改判：${as}在${where}里回复这条消息（跳过判定）` : `最新这一问${as}在${where}里重新回一次（不再判定）`;
    again.onclick = async () => {
      const promptText = manualReply ? `这条消息被判定未回复，手动${as}在${where}里回复？` : `${as}在${where}里重新回一次？`;
      if (!(await ask(promptText, manualReply ? '手动回复' : '再跑一次'))) return;
      again.disabled = true;
      const d = await post('/api/rerun', { id: j.id, mode: j.mode }).catch((e) => ({ error: e.message }));
      if (d.error) { alert(d.error); again.disabled = false; }
    };
  }
  return withIco(again, manualReply ? 'send' : 'rotate-ccw');
}

/** 对话右边的「每一问」小条 + 悬停弹出的列表。一问就不出（没什么好跳的） */
function renderMap(turns) {
  const m = $('tmap');
  m.textContent = '';
  m.hidden = turns.length < 2;
  m.closest('.dconv').classList.toggle('has-map', !m.hidden);
  if (m.hidden) return;
  const go = (i) => document.getElementById('turn-' + i)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const pop = el('div', 'tpop'), ol = el('ol');
  turns.forEach((tu, i) => {
    const x = tu.job, q = oneLine(x ? x.q : askOf(tu.prompt));
    const tick = el('i', x?.status === 'running' ? 'running' : x?.status === 'failed' ? 'failed' : '');
    tick.onclick = () => go(i);
    m.appendChild(tick);
    const li = el('li'), item = el('button');
    item.type = 'button';
    const top = el('span', 'st-top');
    top.append(el('span', 'pill ' + (x?.status || 'done'), x ? st(x) : '记录'), el('span', null, when(x?.startedAt || tu.t)),
      el('span', null, !x ? '网页上问的' : x.test ? (x.reply ? '网页追问' : '试跑') : x.who));
    item.append(top, el('span', 'st-q', q));
    const u = usageOf(tu.events) || jobUse(x);
    const bits = [x?.endedAt && dur(x.endedAt - x.startedAt), u && `上下文 ${tok(u.ctx)} · 输出 ${tok(u.out)}`].filter(Boolean);
    if (bits.length) item.appendChild(el('span', 'st-sub', bits.join(' · ')));
    item.title = q;
    item.onclick = () => go(i);
    li.appendChild(item);
    ol.appendChild(li);
  });
  pop.appendChild(ol);
  m.appendChild(pop);
}

/** 现在读到第几问：顶上三分之一处落在哪一问里。小条和列表里都标出来 */
function markTurn() {
  const box = $('dbody'), m = $('tmap');
  if (m.hidden) return;
  const line = box.getBoundingClientRect().top + box.clientHeight / 3;
  const turns = box.querySelectorAll('.turn');
  let cur = 0;
  turns.forEach((n, i) => { if (n.getBoundingClientRect().top <= line) cur = i; });
  // 滚到底了就是最后一问（最后一问很短的时候，它的顶永远到不了三分之一那条线）
  if (box.scrollTop + box.clientHeight >= box.scrollHeight - 4) cur = turns.length - 1;
  m.querySelectorAll(':scope>i').forEach((x, i) => x.classList.toggle('on', i === cur));
  m.querySelectorAll('li').forEach((x, i) => x.classList.toggle('on', i === cur));
}
let markQ = 0;
$('dbody').addEventListener('scroll', () => { cancelAnimationFrame(markQ); markQ = requestAnimationFrame(markTurn); }, { passive: true });

function emptyState() {
  const d = el('div', 'empty');
  const big = el('div', 'big');
  big.append(document.createTextNode('等一个 '), el('span', 'hl', '@我'));
  d.appendChild(big);
  const p = el('p', null, cfg ? '' : '连接中…');
  // 关着的入口给个直达链接：设置 → @我 / @机器人
  const off = (k, name) => { const a = el('button', 'link', '去打开'); a.onclick = () => openSettings(MODE_PANE[k]); p.append(`「${name}」关着，`, a, '。 '); };
  if (cfg) {
    if (cfg.user.on) p.append(`@我 盯着${scopeText(cfg.user)}，每 ${Math.round(cfg.pollMs / 1000)} 秒看一次：有人 @你，就自动跑一次，结论以你的身份回过去。 `); else off('user', '@我');
    if (cfg.bot.on) p.append(`@机器人 管着${scopeText(cfg.bot)}：有人 @它${cfg.bot.trigger === 'any' ? ' 或私聊它' : ''}，马上跑，机器人回流式卡片。`); else off('bot', '@机器人');
  }
  d.appendChild(p);
  return d;
}

// Claude 本地记录恢复完整问答。Codex 仅在选中缺少过程的历史作业时按需读取，不触碰运行中的线程。
const tx = new Map();   // session -> { cwd, turns } | 'loading'
async function loadTx(session) {
  tx.set(session, 'loading');
  let d = { turns: [] };
  try { d = await fetch('/api/transcript?session=' + encodeURIComponent(session)).then((r) => r.json()); } catch (e) {}
  if (tx.get(session) !== 'loading') return;
  tx.set(session, Array.isArray(d?.turns) ? d : { turns: [] });
  // ponytail: 只留最近看过的 20 串，一份记录可能好几 MB
  while (tx.size > 20) tx.delete(tx.keys().next().value);
  if (jobs.get(sel)?.session === session) renderDetail();
}

/** 发给模型的原话 → 人问的那句：去掉前面的话题上下文、后面的截图路径（见 pipeline 的 topicContext / withImages） */
const ASK_MARK = '这次 @你 的消息：';
function askOf(prompt) {
  const i = prompt.lastIndexOf(ASK_MARK);
  return (i >= 0 ? prompt.slice(i + ASK_MARK.length) : prompt).replace(/\n\n（消息里的截图已下载到本地：[\s\S]*$/, '').trim();
}

/**
 * 一串作业 + session 记录 → 按时间排的一问一答。记录里的每一问按原话认作业（作业的 q 就是那条飞书消息的正文）；
 * 认不出的（试跑、网页追问 —— 重启后作业没了）照样摆出来；判了不回、没跑过的作业没有记录，也摆出来
 */
function chatTurns(g, turns) {
  const left = [...g];
  const out = [];
  for (const tt of turns) {
    const i = left.findIndex((j) => j.q.trim() && tt.prompt.includes(j.q.trim().slice(0, 200)));
    const job = i >= 0 ? left.splice(i, 1)[0] : null;
    const mem = job && (job.status === 'running' || !tt.events.length);
    out.push({ ...tt, job, events: mem ? job.events : tt.events });
  }
  for (const job of left) out.push({ job, t: job.startedAt, events: job.events });
  return out.sort((a, b) => a.t - b.t);
}

function renderChat(turns, t, latest) {
  const wrap = el('div', 'chat');
  turns.forEach((turn, i) => wrap.appendChild(turnNode(turn, i, latest)));
  if (t === 'loading') wrap.appendChild(el('div', 'note', '正在读取历史记录…'));
  return wrap;
}

const JUDGE_CN = { answer: '要回', skip: '不用回', ask_me: '转给我', stop: '叫停' };

/** Google Decisions API 多维判定详情卡：四选一概率 + 紧急度 / 需查代码 / 注入风险，没发出的直接给「手动回复到飞书」 */
function judgeCard(job) {
  const m = job.judgeMeta;
  const card = el('div', 'jcard');
  const hd = el('div', 'jcard-h');
  const label = JUDGE_CN[m.decision] || m.decision;
  hd.append(el('b', null, `判定：${label}（${Math.round((m.confidence || 0) * 100)}%）`), el('span', 'spacer'), el('span', 'note', 'Google Decisions API'));
  card.appendChild(hd);

  const probs = m.probabilities || {};
  const keys = ['answer', 'skip', 'ask_me', 'stop'].filter((k) => typeof probs[k] === 'number').sort((a, b) => probs[b] - probs[a]);
  if (keys.length) {
    const bars = el('div', 'jcard-bars');
    for (const k of keys) {
      const p = probs[k];
      const row = el('div', 'jcard-row' + (k === m.decision ? ' is-top' : ''));
      const track = el('div', 'jcard-track');
      const fill = el('div', 'jcard-fill ' + k);
      fill.style.width = Math.max(p * 100, 1) + '%';
      track.appendChild(fill);
      row.append(el('span', null, `${JUDGE_CN[k] || k} · ${k}`), track, el('span', 'jcard-val', (p * 100).toFixed(1) + '%'));
      bars.appendChild(row);
    }
    card.appendChild(bars);
  }

  const dims = el('div', 'jcard-dims');
  if (m.urgency) {
    const u = el('span', ['高', '线上故障'].includes(m.urgency.level) ? 'jcard-bad' : null, '紧急度 ');
    u.append(el('b', null, `${m.urgency.level}（${Number(m.urgency.score).toFixed(2)}/3）`));
    dims.appendChild(u);
  }
  if (typeof m.needsCodeLookup === 'number') {
    const c = el('span', null, '需查代码/日志 ');
    c.append(el('b', null, Math.round(m.needsCodeLookup * 100) + '%'));
    dims.appendChild(c);
  }
  if (typeof m.injection === 'number') {
    const inj = el('span', m.injection >= 0.5 ? 'jcard-bad' : null, m.injection >= 0.5 ? '⚠ 提示词注入风险 ' : '注入风险 ');
    inj.append(el('b', null, Math.round(m.injection * 100) + '%'));
    dims.appendChild(inj);
  }
  if (dims.childNodes.length) card.appendChild(dims);

  if (job.status === 'skipped' && !job.test) {
    const act = el('div', 'jcard-act');
    const where = replyPlace(job.chatId);
    const as = job.mode === 'bot' ? '以机器人身份' : '以你的身份';
    const go = el('button', 'primary', '误判了？手动回复到飞书');
    go.onclick = async () => {
      if (!(await ask(`跳过判定，手动${as}在${where}里回复这条消息？`, '手动回复'))) return;
      go.disabled = true;
      const d = await post('/api/rerun', { id: job.id, mode: job.mode });
      if (d.error) { alert(d.error); go.disabled = false; }
    };
    act.append(go, el('span', 'note', '尚未发送消息，点此跳过判定直接回复'));
    card.appendChild(act);
  }
  return card;
}

function showFields(box, pairs) {
  const dl = el('dl', 'kv');
  for (const [label, value] of pairs) if (value) {
    const dd = el('dd'); dd.append(value);
    dl.append(el('dt', null, label), dd);
  }
  box.appendChild(dl);
}

/** 旧作业没有快照，不用今天的配置反推当时的模板和权限。 */
function profileRows(p) {
  if (!p) return [];
  return [
    ['模板', p.template], ['项目', tilde(p.project)], ['执行器', agentName(p)],
    ['模型', p.model || '执行器默认'], ['权限', p.permission],
    ['候选 API 来源', p.agent === 'claude' && (p.apis?.join(' → ') || 'Claude Code 默认')],
  ];
}

const TRACE_LABEL = {
  received: '接收', judging: '开始判定', queued: '进入队列', running: '开始执行',
  sending: '处理卡片', posted: '卡片已发出', cancelling: '请求终止', finished: '作业结束',
};

function jobRecord(job) {
  const d = el('details', 'steps');
  fold(d, 'record-' + job.id, false);
  const trace = job.trace || [];
  const queued = trace.find((x) => x.step === 'queued'), run = trace.find((x) => x.step === 'running');
  const wait = queued && run ? ' · 排队 ' + dur(run.at - queued.at) : '';
  d.appendChild(el('summary', null, '作业轨迹' + wait));
  showFields(d, [
    ...trace.map(({ step, at }) => [TRACE_LABEL[step] || step, clock(at) + '  +' + dur(Math.max(0, at - job.startedAt))]),
    ...profileRows(job.profile), ['作业 ID', job.id],
  ]);
  return d;
}

function turnNode(turn, i, latest) {
  const { job, prompt, t, events } = turn;
  const n = el('div', 'turn');
  n.id = 'turn-' + i;
  n._turn = turn; n._index = i;
  const u = el('div', 'umsg');
  const head = el('div', 'uhead');
  head.append(el('b', null, !job ? '网页上问的' : job.test ? trialName(job) : job.who), el('span', null, fullTime(job?.startedAt || t)));
  if (job?.mode === 'bot' && !job.test) head.append(el('span', 'pill', botTag(job)));
  if (job && (!job.posted || job.sendError || job.reply)) head.append(threadChip(job));
  const q = job ? job.q : askOf(prompt);
  const bubble = el('div', 'ububble');
  bubble.appendChild(mdNode(q));
  u.append(head, bubble);
  // 带了话题上下文的（第一问是话题里之前的全部，后面的是上次回复之后的新消息）：气泡底下折着，点开就地看
  const ctx = ctxParts(prompt);
  if (ctx) {
    const d = el('details', 'uctx');
    fold(d, 'ctx-' + (job?.id || t), false);
    d.appendChild(el('summary', null, `带了 ${ctx.filter((x) => x.who).length} 条话题消息`));
    for (const p of ctx) {
      if (!p.who) { d.appendChild(el('div', 'note', p.text)); continue; }
      const m = el('div', 'smsg');
      m.append(el('div', 'smsg-h', p.who + '　' + p.at), el('div', 'smsg-b', p.text));
      d.appendChild(m);
    }
    u.appendChild(d);
  }
  n.appendChild(u);

  const a = el('div', 'amsg');
  a._t0 = job?.startedAt || t; a._open = new Map(); a._live = job?.status === 'running';
  a._job = job; a._evs = events; a._foot = el('div', 'afoot');
  if (job) a.dataset.job = jobKey(job);
  if (job?.judgeMeta && job.status !== 'skipped') {
    const jd = el('details', 'steps');
    fold(jd, 'judge-' + job.id, false);
    jd.append(el('summary', null, job.reason ? `判定详情 · ${job.reason}` : '判定详情'), judgeCard(job));
    a.appendChild(jd);
  }
  for (const ev of events) appendEv(a, ev);
  if (!a.querySelector('.atext')) {
    if (job?.answer) a.appendChild(answerNode(job.answer));
    else if (job?.status === 'skipped' && job?.judgeMeta) a.appendChild(judgeCard(job));
    else if (job?.status === 'skipped') a.appendChild(el('div', 'note', job.reason ? `判定 ${job.reason}，没有发送消息。` : '判断这条不用回 —— 什么都没发出去。'));
    else if (job?.reason && !job?.judgeMeta) a.appendChild(el('div', 'note', job.reason));
    else if (job && job.status !== 'running' && !events.length && !job.error && tx.get(job.session) !== 'loading') a.appendChild(el('div', 'note', '没有可用的执行记录。'));
  }
  n.appendChild(a);
  if (job?.error && !(job.sendError && job.error.startsWith('飞书卡片'))) n.appendChild(el('div', 'aerr', '执行异常 · ' + job.error));
  if (job?.sendError) n.appendChild(el('div', 'aerr', (job.posted ? '卡片更新失败 · ' : '卡片发送失败 · ') + job.sendError));
  // 多问时工具栏只操作最新一问，历史失败要能从原问题就地补发。
  if (job !== latest && canResend(job)) n.appendChild(resendButton(job));
  n.appendChild(a._foot);
  if (job?.trace?.length || job?.profile) n.appendChild(jobRecord(job));
  paintFoot(a);
  return n;
}

/** 一问底下那行：状态、耗时、工具几次、上下文多大、输出多少。跑着的时候每来一条用量 / 工具就刷一次 */
function paintFoot(a) {
  const f = a._foot, job = a._job;
  const u = usageOf(a._evs) || jobUse(job);
  const tools = a._evs.filter((e) => e.kind === 'tool').length;
  f.textContent = '';
  const pair = (k, v, unit = '') => { const p = el('span', null, k + ' '); p.append(el('b', null, v), unit); f.append(p); };
  if (job) f.append(el('span', 'pill ' + job.status, st(job)));
  if (job?.endedAt) pair('耗时', dur(job.endedAt - job.startedAt));
  if (tools) pair('工具', String(tools));
  if (u?.ctx) pair('上下文', tok(u.ctx), ' tokens');
  if (u?.out) pair('输出', tok(u.out), ' tokens');
  f.hidden = !f.childNodes.length;
}

const answerNode = (text) => { const d = el('div', 'atext'); d.appendChild(mdNode(text)); return d; };

/**
 * 往一问的回答里追加一个事件（整段重画和实时推送共用）。正文单独成段；挨着的思考 / 工具并成一个折叠的「过程」，
 * 摘要写用了哪些工具、几次、多久。跑着的时候过程是展开的
 */
function appendEv(a, ev) {
  if (ev.kind === 'usage' || ev.kind === 'tool') { if (a.isConnected || a.parentNode) paintFoot(a); }
  if (ev.kind === 'done' || ev.kind === 'usage') return;
  if (ev.kind === 'text') {
    const n = answerNode(ev.text);
    // Codex 的正文按 itemId 一段段刷新：同一段替换，不追加
    const old = ev.itemId && a.querySelector('[data-item-id="' + CSS.escape(ev.itemId) + '"]');
    if (ev.itemId) n.dataset.itemId = ev.itemId;
    if (old) old.replaceWith(n); else a.appendChild(n);
    return;
  }
  let g = a.lastElementChild;
  if (!g?._counts) {
    g = el('details', 'steps');
    g.open = !!a._live;
    g._counts = new Map(); g._think = 0;
    g.append(el('summary'), el('div', 'trace'));
    a.appendChild(g);
  }
  const n = evNode(ev, a._t0, a._open);
  if (n) g.lastElementChild.appendChild(n);
  if (ev.t) { g._from ??= ev.t; g._to = ev.t; }
  if (ev.kind === 'thinking') g._think++;
  if (ev.kind === 'tool') {
    const k = ev.name.replace(/^mcp__.*__/, '');
    g._counts.set(k, (g._counts.get(k) || 0) + 1);
  }
  const count = g._counts, think = g._think;
  const tools = [...count].sort((x, y) => y[1] - x[1]).map(([k, v]) => v > 1 ? `${k} ×${v}` : k);
  g.firstElementChild.textContent = ([...tools, think && `思考 ${think} 次`].filter(Boolean).join(' · ') || '开始')
    + (g._to > g._from ? ` · ${dur(g._to - g._from)}` : '');
}

function evNode(ev, t0, open) {
  // 工具的返回并进发起它的那次调用里，不另起一行 —— 返回 null 让调用方别 append
  if (ev.kind === 'result') {
    const src = open?.get(ev.id);
    if (src) {
      const d = src.node.querySelector('.dur');
      if (d && ev.t) d.textContent = dur(ev.t - src.t);
      open.delete(ev.id);
      src.node.appendChild(resultBody(ev, false));
      return null;
    }
  }
  const n = el('div', 'ev ' + ev.kind);
  n.dataset.kind = ev.kind;
  if (ev.t) n.appendChild(el('span', 'at', dur(ev.t - t0)));

  if (ev.kind === 'init') {
    n.appendChild(el('div', 'evhead', 'session ' + String(ev.sessionId || '').replace(/^(codex|acp):/, '').slice(0, 8) + (ev.model ? ' · ' + ev.model : '')));
    if (ev.cwd) n.appendChild(el('div', 'evsub', ev.cwd));
    // 授权过期 / 没连上的 MCP：claude 不报错照常跑，只是少了那批工具 —— 在这儿说出来
    // pending = init 那一刻还在连，不算坏
    const bad = (ev.mcp || []).filter((s) => s.status !== 'connected' && s.status !== 'pending');
    const pend = (ev.mcp || []).filter((s) => s.status === 'pending').length;
    if (bad.length) { const w = el('div', 'evsub', '⚠️ MCP 没连上：' + bad.map((s) => s.name + '（' + s.status + '）').join('、')); w.style.color = 'var(--bad)'; n.appendChild(w); }
    if (ev.mcp) n.appendChild(el('div', 'evsub', `MCP ${ev.mcp.length - bad.length - pend}/${ev.mcp.length} 已连${pend ? ` · ${pend} 个连接中` : ''} · plugin ${(ev.plugins || []).length} 个`));
  } else if (ev.kind === 'text') {
    if (ev.itemId) n.dataset.itemId = ev.itemId;
    n.appendChild(mdNode(ev.text));
  } else if (ev.kind === 'thinking') {
    const d = el('div', 'think');
    d.appendChild(mdNode(ev.text));
    n.appendChild(d);
  } else if (ev.kind === 'done') {
    n.appendChild(el('div', 'evhead', ev.ok ? '✓ 结束' : '✗ 结束'));
  } else if (ev.kind === 'tool') {
    const head = el('div', 'evhead');
    const chip = el('span', 'chip', '⚙ ' + ev.name);
    chip.title = ev.name;
    head.append(chip);
    const a = argSummary(ev.input);
    if (a) head.append(el('span', 'arg', a));
    head.append(el('span', 'dur', ''));
    n.appendChild(head);
    const d = el('details');
    d.appendChild(el('summary', null, '入参'));
    const pre = el('pre'); pre.textContent = JSON.stringify(ev.input, null, 2) || '';
    d.appendChild(pre);
    n.appendChild(d);
    if (open) open.set(ev.id, { node: n, t: ev.t, name: ev.name });
  } else if (ev.kind === 'result') {
    n.appendChild(resultBody(ev, true));   // 没配到发起方（事件被截断），单独摆一行
  }
  return n;
}

/** 一次工具返回。orphan = 没配到发起它的那次调用（事件被截断），得自己带个标题 */
function resultBody(ev, orphan) {
  const box = el('div', orphan ? null : 'evres');
  const head = el('div', 'evhead');
  head.append(el('span', 'chip' + (ev.isError ? ' err' : ''), orphan ? (ev.isError ? '❌ 返回' : '↳ 返回') : '↳'));
  const first = (ev.text || '').split('\n').find((l) => l.trim());
  if (first) head.append(el('span', 'arg', oneLine(first).slice(0, 160)));
  const d = el('details');
  d.appendChild(el('summary', null, '返回原文'));
  const pre = el('pre'); pre.textContent = (ev.text || '').slice(0, 20000);
  d.appendChild(pre);
  box.append(head, d);
  return box;
}

function copy(text, node) {
  navigator.clipboard?.writeText(text).then(() => {
    const old = node.textContent;
    node.textContent = '已复制';
    setTimeout(() => { node.textContent = old; }, 900);
  }).catch(() => {});
}

/* ---------- 侧栏 ---------- */
let sideOpen = true;
try { sideOpen = localStorage.getItem('lcr.side') !== '0'; } catch (e) {}
/** 侧栏里折叠块的开合：SSE 推一次就整个重画，不记的话点开的会自己合上 */
const sideFold = new Map();
const fold = (d, key, dflt) => { d.open = sideFold.has(key) ? sideFold.get(key) : dflt; d.ontoggle = () => sideFold.set(key, d.open); };
/**
 * 发给模型的原话里，人问的那句之前的话题上下文（见 pipeline 的 topicContext），切成一条条消息。没带就是 null。
 * 每条是「[时间] 谁：内容」；开头一行是说明，中间可能有「……（中间省略 N 条）」、最后可能有截图路径
 */
function ctxParts(prompt) {
  const i = (prompt || '').lastIndexOf(ASK_MARK);
  if (i < 0) return null;
  const c = prompt.slice(0, i).replace(/\n*---\s*$/, '').trim();
  return c.split(/\n\n(?=\[[^\]\n]*\] |……（中间省略|（里面的截图)/).map((part) => {
    const m = /^\[([^\]]*)\] ([^：\n]+)：([\s\S]*)$/.exec(part);
    return m ? { at: m[1], who: m[2], text: m[3].trim() } : { text: part.trim() };
  });
}


function renderSide(g, turns, session, t, same) {
  const s = $('side');
  const y = s.scrollTop;
  s.hidden = !sideOpen;
  s.textContent = '';
  if (!sideOpen) return;
  const j = g.at(-1), src = g.find((x) => !x.test);
  const sec = (title) => { const d = el('section', 'sblk'); d.appendChild(el('h3', null, title)); s.appendChild(d); return d; };
  const asker = (x) => x.test ? trialName(x) : x.who;

  const ended = g.filter((x) => x.endedAt);
  // 会话、开始时间在标题和标题下那行里已经有了，这里不重复
  showFields(sec('概要'), [
    ['入口', src ? (src.oncall ? '新话题（机器人回）' : src.mode === 'bot' ? botTag(src) + '（机器人回）' : '@我（以你的身份回）') : j.cron ? '定时任务（' + (j.mode === 'bot' ? '机器人发' : '以你的身份发') + '）' : '网页'],
    ['提问', [...new Set(g.map(asker))].join('、')],
    ['最近', g.length > 1 && fullTime(j.startedAt)],
    ['总耗时', ended.length && dur(ended.reduce((n, x) => n + x.endedAt - x.startedAt, 0))],
  ]);

  const init = j.events.findLast((e) => e.kind === 'init');
  const uses = turns.map((tu) => usageOf(tu.events) || jobUse(tu.job)).filter(Boolean);
  const model = jobUse(j)?.model || init?.model;
  let sid = null;
  if (session) {
    const id = session.replace(/^(codex|acp):/, '');
    sid = el('code', null, id);
    sid.title = '点一下复制，终端可用 ' + (session.startsWith('codex:') ? 'codex resume' : session.startsWith('acp:') ? '它自己的恢复会话命令' : 'claude --resume') + ' 接着问';
    sid.onclick = () => copy(id, sid);
  }
  const bad = (init?.mcp || []).filter((m) => m.status !== 'connected' && m.status !== 'pending');
  const env = sec(j.profile ? '运行环境 · 本次快照' : '运行环境 · 无配置快照');
  const recorded = j.profile ? profileRows(j.profile) : [
    ['项目', tilde(t?.cwd || j.project || '')],
    ['执行器', session?.startsWith('codex:') ? 'Codex' : session?.startsWith('acp:') ? 'ACP' : session && 'Claude Code'],
  ];
  showFields(env, [
    ...recorded, ['实际模型', model !== j.profile?.model && model],
    ['session', sid],
    ['MCP', init?.mcp && (`${init.mcp.length - bad.length}/${init.mcp.length} 已连` + (bad.length ? '，没连上：' + bad.map((m) => m.name).join('、') : ''))],
  ]);

  // 上下文 = 最后一次调模型时喂进去的（输入 + 缓存），快满了就该新开一串了。Codex 暂时没有
  if (uses.length) showFields(sec('用量'), [
    ['上下文', `${tok(uses.at(-1).ctx)} tokens（最近一次调模型）`],
    ['输出', `${tok(uses.reduce((n, u) => n + u.out, 0))} tokens（${uses.length} 问合计）`],
    ['工具', String(turns.reduce((n, x) => n + (x.events || []).filter((e) => e.kind === 'tool').length, 0)) + ' 次'],
  ]);

  // 每一问都有自己的卡片，这里看最新那张
  const cs = sec('飞书卡片');
  cs.firstChild.append(threadChip(j));
  if (!j.quiet && (j.posted || j.status === 'running')) {
    const d = el('details', 'scard');
    d.appendChild(el('summary', null, '预览最新这张'));
    const load = () => { if (d.open && !d._done) { d._done = true; cardPreview(d, j); } };
    fold(d, 'card:' + jobKey(j), false);
    d.addEventListener('toggle', load);
    load();
    cs.appendChild(d);
  }
  if (same) s.scrollTop = y;
}

/** 飞书卡片预览：跟群里真实发的走同一个 buildCard（服务端 /api/card），预览不会漂移 */
async function cardPreview(box, j) {
  let data;
  try {
    const r = await fetch('/api/card/' + encodeURIComponent(j.id) + '?mode=' + (j.mode || 'user'));
    data = await r.json();
    if (!r.ok) throw new Error(data.error || '拉不到卡片');
  } catch (e) {
    box.appendChild(el('div', 'warn', '拉不到卡片：' + e.message));
    return;
  }
  if (!data.posted) box.appendChild(el('div', 'note', '还没发出去：判明这条确实要回才会发。下面是它现在攒着的样子。'));
  const stage = el('div', 'chatbg');
  stage.appendChild(feishuCard(data.card));
  box.appendChild(stage);
  const raw = el('details', 'fraw');
  const rs = el('summary', null, '卡片 JSON'); rs.appendChild(tip('上面是近似预览，真机字体和间距会有出入'));
  raw.appendChild(rs);
  const pre = el('pre'); pre.textContent = JSON.stringify(data.card, null, 2);
  raw.appendChild(pre);
  box.appendChild(raw);
}

function feishuCard(card) {
  const c = el('div', 'fcard');
  const h = el('div', 'fh');
  h.style.background = TPL_COLOR[card?.header?.template] || TPL_COLOR.grey;
  h.append(el('div', 'fh-t', card?.header?.title?.content || ''), el('div', 'fh-s', card?.header?.subtitle?.content || ''));
  const b = el('div', 'fb');
  for (const e of card?.body?.elements || []) {
    if (e.tag === 'markdown') b.appendChild(mdNode(e.content, e.text_size));
    else if (e.tag === 'collapsible_panel') {
      const d = el('details', 'fpanel');
      if (e.expanded) d.open = true;
      d.appendChild(el('summary', null, e.header?.title?.content || ''));
      const inner = el('div', 'fbody');
      for (const x of e.elements || []) if (x.tag === 'markdown') inner.appendChild(mdNode(x.content, x.text_size));
      d.appendChild(inner);
      b.appendChild(d);
    }
  }
  c.append(h, b);
  return c;
}

/** 卡片里我们自己发的这几个标签，预览得照原样渲染 —— 同时也是唯一放行的裸 HTML */
const TAG_MAP = { grey: '#8F959E', red: '#F54A45', blue: '#3370FF', green: '#34C724', orange: '#FF8800' };
function cardTag(t) {
  let m = /^<font color='([\w-]+)'>$/.exec(t);
  if (m) return `<span style="color:${TAG_MAP[m[1]] || TAG_MAP.grey}">`;
  if (t === '</font>') return '</span>';
  m = /^<text_tag color='([\w-]+)'>$/.exec(t);
  if (m) {
    const c = m[1] === 'red' ? '#F54A45' : '#646A73';
    const bg = m[1] === 'red' ? '#FBE7E5' : '#F0F1F2';
    return `<span style="background:${bg};color:${c};border-radius:3px;padding:0 5px;font-size:12px">`;
  }
  if (t === '</text_tag>') return '</span>';
  return '';
}
/*
 * marked 的浏览器构建由 /vendor/marked.js 发出来（web.ts 里直接读 node_modules），没有打包步骤。
 *
 * 裸 HTML 一律不放行 —— 正文是模型输出，而模型是被群消息牵着走的。这个页面背后是
 * POST /api/config 和 /api/run（全权限跑 CC），一句 <img onerror> 就能把"群里随便谁 @ 一下"
 * 升级成"改你的配置"。所以 html 渲染器直接返回空串。
 *
 * 唯一例外是我们自己拼进卡片里的 font / text_tag：那两个在 parse 之前就摘成占位符了 ——
 * marked 的标签名不认下划线，text_tag 会被它当普通文字转义掉，放行不了。
 */
/*
 * 链接 / 图片只放行 http(s) / mailto。marked 不管协议：`[看日志](javascript:…)` 原样出成可点的链接，
 * 一点就以本页的身份调 /api/config —— 跟裸 HTML 是同一个口子。返回 false = 交回 marked 默认渲染。
 */
const safeHref = (u) => /^(https?:|mailto:)/i.test(String(u ?? '').trim());
if (typeof marked !== 'undefined') marked.use({
  gfm: true, breaks: true,
  renderer: {
    html: () => '',
    link(t) { return safeHref(t.href) ? false : this.parser.parseInline(t.tokens); },
    image(t) { return safeHref(t.href) ? false : ''; },
  },
});

function mdNode(src, size) {
  const s = String(src ?? '');
  const n = el('div', 'md');
  if (size === 'notation') n.style.fontSize = '12px';
  // marked 没挂上（多半是忘了 npm i）就退成纯文本 —— 别让整个控制台白屏
  if (typeof marked === 'undefined') { n.style.whiteSpace = 'pre-wrap'; n.textContent = s; return n; }
  const held = [];
  n.innerHTML = marked
    .parse(s.replace(/<\/?(?:font|text_tag)[^>]*>/g, (m) => `\u0000${held.push(cardTag(m)) - 1}\u0000`))
    .replace(/\u0000(\d+)\u0000/g, (_, i) => held[+i]);
  return n;
}
