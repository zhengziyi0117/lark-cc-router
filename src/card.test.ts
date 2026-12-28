import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCard, splitTables, thinkingCard, CardBuilder, CardStream, KitStream, titleFor, type CardInput, type Kit } from './card.ts';
import { Db } from './db.ts';
import { Pool } from './store.ts';
import { DatabaseSync } from 'node:sqlite';

const state = (o: Partial<CardInput> = {}): CardInput => ({
  who: '张三', q: '这个订单为什么改不了',
  status: 'running', text: '', process: '', tools: 0, ...o,
});

test('工具步骤展示读取的文件名，不回显搜索词、命令参数、SQL 和其他入参', () => {
  const b = new CardBuilder();
  b.push({ kind: 'tool', id: 'a', name: 'Bash', input: { command: 'grep -rn secret src/' } });
  b.push({ kind: 'tool', id: 'b', name: 'Shell', input: "cat 'src/order status.ts'" });
  b.push({ kind: 'tool', id: 'c', name: 'Shell', input: '复杂命令', action: { type: 'read', path: '/project/src/A.java' } });
  b.push({ kind: 'tool', id: 'd', name: 'find .', input: { command: 'find .' } });
  b.push({ kind: 'tool', id: 'e', name: 'mcp__db__sql_execute', input: { sql: 'SELECT secret' } });
  b.push({ kind: 'tool', id: 'f', name: 'db/get_data_by_table', input: { query: 'secret' } });
  b.push({ kind: 'tool', id: 'g', name: 'Bash', input: { command: 'curl -H secret' } });
  b.push({ kind: 'tool', id: 'h', name: 'custom/lookup', input: { other: 'secret' } });
  b.push({ kind: 'tool', id: 'i', name: 'Bash', input: { command: "sed 's/secret/other/'" } });
  assert.deepEqual(b.process.split('\n'), ['🔍 搜索代码', '📄 读取文件 order status.ts', '📄 读取文件 A.java',
    '📂 查找文件', '🛠️ `db/sql_execute`', '🛠️ `db/get_data_by_table`', '💻 执行命令 curl', '🛠️ `custom/lookup`', '💻 执行命令 sed']);
});

test('读取只显示文件名，兼容 Windows 盘符、共享目录、混合分隔符和缺失路径', () => {
  const b = new CardBuilder();
  b.push({ kind: 'tool', id: 'a', name: 'Read', input: { file_path: 'C:\\项目\\src\\QueryService.java' } });
  b.push({ kind: 'tool', id: 'b', name: 'read_file', input: { filePath: '\\\\host\\share\\日志 1.txt' } });
  b.push({ kind: 'tool', id: 'c', name: 'read_text_file', input: [{ path: 'D:\\project/src\\.env' }] });
  b.push({ kind: 'tool', id: 'd', name: 'Shell', input: 'cat "D:\\src\\order status.ts"' });
  b.push({ kind: 'tool', id: 'e', name: 'Read', input: { path: 'README.md' } });
  b.push({ kind: 'tool', id: 'f', name: 'Read', input: { path: null } });
  b.push({ kind: 'tool', id: 'g', name: 'Read', input: { path: 42 } });
  b.push({ kind: 'tool', id: 'h', name: 'Edit', input: { file_path: 'src/A.java' } });
  assert.deepEqual(b.process.split('\n'), ['📄 读取文件 QueryService.java', '📄 读取文件 日志 1.txt',
    '📄 读取文件 .env', '📄 读取文件 order status.ts', '📄 读取文件 README.md', '📄 读取文件 × 2', '📝 修改文件 src/A.java']);
});

test('MCP 按服务名和工具原名合并，和内置动作同名也不解析参数', () => {
  const b = new CardBuilder();
  for (const name of ['db/search', 'mcp__db__search', '日志/search', 'mcp__repo__read_file']) {
    b.push({ kind: 'tool', id: name, name, input: { path: 'secret', command: 'cat secret' } });
  }
  b.push({ kind: 'tool', id: 'q', name: 'getqconfig' });
  assert.equal(b.tools, 5);
  assert.equal(b.process, '🛠️ `db/search` × 2\n🛠️ `日志/search`\n🛠️ `repo/read_file`\n🛠️ `getqconfig`');
});

test('先发出去的那张卡带着问题和提问人', () => {
  const c = JSON.stringify(thinkingCard('张三', '这个订单为什么改不了'));
  assert.ok(c.includes('处理中') && c.includes('张三') && c.includes('这个订单为什么改不了'));
  assert.ok(c.includes('"schema":"2.0"'), '卡片 2.0 必须显式带 schema');
});

test('状态决定头部颜色，群里扫一眼就知道结果', () => {
  assert.deepEqual(titleFor('running'), { title: '⏳ 处理中…', template: 'blue' });
  assert.equal(titleFor('done').template, 'green');
  assert.equal(titleFor('failed').template, 'orange');
});

test('结论全文直接露出来，只有过程收进折叠面板', () => {
  const text = '## 结论\n\n商户回调超时，状态没推进。\n\n细节一\n\n```\nstack\n```';
  const els = (buildCard(state({ status: 'done', text, process: '🔍 搜索代码 × 3', tools: 3, ms: 56_000 })) as any).body.elements;
  assert.deepEqual(els.map((e: any) => e.tag), ['markdown', 'collapsible_panel', 'markdown']);
  assert.equal(els[1].expanded, false);
  assert.deepEqual(els[1].border, { color: 'grey', corner_radius: '6px' });
  assert.equal(els[1].header.icon.token, 'down-small-ccm_outlined');
  assert.equal(els[1].header.icon_position, 'right');
  assert.equal(els[1].header.icon_expanded_angle, -180);
  assert.equal(els[1].header.title.content, '执行过程 · 3 步 · 56 秒');
  assert.equal(els[1].elements[0].text_size, 'notation');
  assert.equal(els[2].content, text);

  const running = (buildCard(state({ process: 'p', tools: 1, ms: 1234 })) as any).body.elements;
  assert.equal(running[1].expanded, false);
  assert.equal(running[1].header.title.content, '执行过程');
  assert.deepEqual(running[1].border, els[1].border);
  assert.equal(running[1].elements[0].element_id, 'proc');
});

test('没有过程就不放折叠面板（避免空壳）', () => {
  assert.ok(!JSON.stringify(buildCard(state())).includes('collapsible_panel'));
});

test('正文截断方向跟着状态走：跑的时候留尾部，收尾留结论（结论在前）', () => {
  const long = '结'.repeat(20000) + '尾巴';
  assert.ok(JSON.stringify(buildCard(state({ text: long }))).includes('尾巴'), '跑的时候要看最新');
  const fin = JSON.stringify(buildCard(state({ text: long, status: 'done' })));
  assert.ok(fin.includes('结'.repeat(50)));
  assert.ok(!fin.includes('尾巴'), '收尾要留头部');
});

test('正文和完整过程一起放不下就移除面板，正文和耗时保留', () => {
  const text = '结'.repeat(7000);
  for (const status of ['running', 'done'] as const) {
    const c = buildCard(state({ text, process: '读取文件\n'.repeat(1000), tools: 1000, status, ms: 56_000 }));
    const json = JSON.stringify(c);
    assert.doesNotMatch(json, /collapsible_panel|读取文件|省略/);
    assert.ok(json.includes(text));
    if (status === 'done') assert.match(json, /56s/);
  }
});

test('超过旧的 8KB 过程上限也能完整放下，过程自己超整卡预算就整个不展示', () => {
  const b = new CardBuilder();
  for (let i = 0; i < 300; i++) b.push({ kind: 'tool', id: String(i), name: 'Read', input: { file_path: '/project/src/orders/File' + i + '.java' } });
  const opts = state({ process: b.process, tools: b.tools, text: '结论', status: 'done' });
  assert.ok(Buffer.byteLength(opts.process) > 8192);
  assert.equal((buildCard(opts) as any).body.elements[1].elements[0].content, opts.process);
  assert.doesNotMatch(JSON.stringify(buildCard({ ...opts, process: opts.process.repeat(3) })), /collapsible_panel|读取文件|省略/);
});

test('长正文包含大量转义时，卡片和二次序列化的请求都在预算内', () => {
  for (const text of ['汉'.repeat(50000), '{"key":"x"}\n'.repeat(2400), '😀\\'.repeat(8000), '文字\n'.repeat(5000)]) {
    for (const status of ['running', 'done'] as const) {
      const card = buildCard(state({ text, process: '查询数据', tools: 1, session: 'x'.repeat(36), status }));
      const data = JSON.stringify(card);
      assert.ok(Buffer.byteLength(data) <= 24 * 1024);
      assert.ok(Buffer.byteLength(JSON.stringify({ card: { type: 'card_json', data }, sequence: 123 })) <= 30 * 1024);
      assert.doesNotMatch(data, /collapsible_panel|�/);
      assert.match(data, /…/);
    }
  }
});

test('按字节裁不会把汉字切成半个', () => {
  const card = JSON.stringify(buildCard(state({ text: '汉'.repeat(20000), status: 'done' })));
  assert.ok(!card.includes('�'), '半个 UTF-8 字符解码出来就是替换符');
});

test('工具前的过场话、思考、工具原文不上卡，后到的工具结果不抹掉结论', () => {
  const b = new CardBuilder();
  b.push({ kind: 'text', text: '我先看日志' });
  b.push({ kind: 'thinking', text: '先看看调度初始化' });
  b.push({ kind: 'tool', id: 't1', name: 'Bash', input: { command: 'grep -rn initSchedule src/' } });
  assert.equal(b.text, '');
  b.push({ kind: 'text', text: '卡在初始化调度。' });
  b.push({ kind: 'result', id: 't1', text: 'src/A.java:12: initSchedule();', isError: false });
  assert.equal(b.text.trim(), '卡在初始化调度。');
  assert.equal(b.tools, 1);
  assert.equal(b.process, '🔍 搜索代码');
});

test('流式正文的快照原地更新，收尾时每句话只留一份', () => {
  const b = new CardBuilder();
  b.push({ kind: 'text', itemId: 'a', text: '先看' });
  b.push({ kind: 'text', itemId: 'b', text: '结', partial: true });
  b.push({ kind: 'text', itemId: 'b', text: '结论', partial: true });
  assert.equal(b.text, '先看\n\n结论');
  b.push({ kind: 'text', itemId: 'b', text: '结论如下' });
  assert.equal(b.text.trim(), '先看\n\n结论如下');
});

test('Codex 过场消息不进正文，旧版未标记时也以整轮的最终回复收尾', () => {
  const b = new CardBuilder();
  b.push({ kind: 'init', sessionId: 'codex:demo' });
  b.push({ kind: 'text', text: '正在查', partial: true, commentary: true });
  b.push({ kind: 'text', text: '正在查询', commentary: true });
  assert.equal(b.text, '');
  b.push({ kind: 'text', text: '已找到' });
  b.push({ kind: 'text', text: '结论' });
  b.push({ kind: 'done', ok: true, text: '结论' });
  assert.equal(b.text, '结论');
});

test('按发起顺序合并连续同类步骤，乱序返回的失败标到原位，空输出也算', () => {
  const b = new CardBuilder();
  for (const id of ['a', 'b', 'c', 'd']) b.push({ kind: 'tool', id, name: 'Grep' });
  b.push({ kind: 'tool', id: 'e', name: 'Read', input: { file_path: 'src/B.java' } });
  b.push({ kind: 'tool', id: 'f', name: 'Grep' });
  b.push({ kind: 'result', id: 'e', text: '不可展示的错误内容', isError: true });
  b.push({ kind: 'result', id: 'c', text: '', isError: true });
  assert.equal(b.tools, 6);
  assert.equal(b.process, '🔍 搜索代码 × 2\n🔍 搜索代码（失败）\n🔍 搜索代码\n📄 读取文件 B.java（失败）\n🔍 搜索代码');
});

test('文件名里的 markdown、换行和伪标签不能改变卡片布局', () => {
  const b = new CardBuilder();
  b.push({ kind: 'tool', id: 'a', name: 'Read', input: { file_path: '/src/a_b/<T>*\n---.ts' } });
  assert.equal(b.process, '📄 读取文件 &#60;T&#62;&#42; &#45;&#45;&#45;.ts');
});

test('没有工具不放面板，路由器自己的提醒仍显示', () => {
  const b = new CardBuilder();
  b.push({ kind: 'thinking', text: '不放在卡片里' });
  b.push({ kind: 'thinking', notice: true, text: '连接断开' });
  const json = JSON.stringify(buildCard(state({ process: b.process, tools: b.tools, notice: b.notice })));
  assert.doesNotMatch(json, /collapsible_panel|不放在卡片里/);
  assert.match(json, /连接断开/);
});

test('没开话题之前一个字节都不发，开的时候把攒下的一次性推出去', async () => {
  const sent: unknown[] = [];
  let opens = 0;
  const s = new CardStream(async () => { opens++; return 'om_card'; }, '张三', 'q', async (_id, card) => { sent.push(card); });

  s.push({ kind: 'init', sessionId: 's1' });
  s.push({ kind: 'thinking', text: '这条好像是寒暄' });
  s.push({ kind: 'tool', id: 't1', name: 'Bash', input: { command: 'grep -rn initSchedule src/' } });
  assert.equal(sent.length, 0, '群里这时候什么都不该有');
  assert.equal(s.opened, false);
  assert.equal(opens, 0, '连话题都不该开');

  await s.open();
  assert.equal(opens, 1);
  assert.equal(s.opened, true);
  assert.equal(sent.length, 1, '开话题时把攒下的一次性推出去');
  const card = JSON.stringify(sent[0]);
  assert.match(card, /搜索代码/);
  assert.doesNotMatch(card, /这条好像是寒暄|initSchedule/);

  await s.open();
  assert.equal(opens, 1, '重复开是空操作');

  await s.finish('卡在初始化调度', true);
  assert.equal(sent.length, 2);
  assert.ok(JSON.stringify(sent[1]).includes('已完成'));
});

test('上一帧还在飞的时候收尾，收尾那一帧不能被吞掉', async () => {
  // 线上就是这么中的：一次 36 次工具调用的长跑，卡片大、PATCH 慢。上一帧还没回来，
  // 这次就跑完了 —— flush('done') 撞上 busy 就 return schedule()，而 schedule() 看见
  // done 已经置上又直接返回，于是**收尾那一帧被丢掉**：群里那张卡片永远停在"处理中…"，
  // 而 web UI 走 SSE 不经过飞书，早就显示完成了。
  const sent: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let first = true;
  const s = new CardStream(async () => 'om_card', '张三', 'q', async (_id, card) => {
    sent.push(card);
    if (first) { first = false; await gate; }   // 第一帧卡在网络上
  });

  s.push({ kind: 'init', sessionId: 's1' });
  void s.open();                                 // 不能 await：这一帧要卡住
  await new Promise((r) => setTimeout(r, 0));    // 让 flush 进到 busy
  s.push({ kind: 'tool', id: 't1', name: 'Bash', input: { command: 'ls' } });

  const fin = s.finish('结论', true);            // 上一帧还在飞
  release();
  await fin;

  const last = JSON.stringify(sent[sent.length - 1]);
  assert.ok(last.includes('已完成'), `最后一帧必须是完成态，实际只收到 ${sent.length} 帧`);
  assert.ok(last.includes('结论'), '收尾帧要带上正文');
});

test('从没开过话题的流，finish 是空操作（闲聊不撤回，因为压根没发过）', async () => {
  const sent: unknown[] = [];
  const s = new CardStream(async () => 'om_card', '张三', 'q', async (_id, card) => { sent.push(card); });
  s.push({ kind: 'text', text: 'SKIP' });
  await s.finish('SKIP', true);
  assert.equal(sent.length, 0);
  assert.equal(s.opened, false);
});

test('去重：同一条消息只认领一次', () => {
  const db = new Db(mkdtempSync(join(tmpdir(), 'lcr-db-')));
  const m = { msgId: 'om_1', chatId: 'oc_1', who: '张三', q: '为什么改不了' };
  assert.equal(db.claim(m), true, '第一次见到');
  assert.equal(db.claim(m), false, '再来一次要被挡住');
  assert.equal(db.claim({ ...m, msgId: 'om_2' }), true, '别的消息不受影响');

  db.settle('om_1', 'done', '卡在初始化调度');
  const [row] = db.recent(10);
  assert.equal(row.msgId, 'om_2', 'recent 按时间倒序，最新那条在前');

  db.settle('om_2', 'failed', undefined, '炸了');
  const rows = db.recent(10);
  assert.deepEqual(rows.map((r) => r.msgId).sort(), ['om_1', 'om_2']);
  assert.equal(rows.find((r) => r.msgId === 'om_1')?.answer, '卡在初始化调度');
  assert.equal(rows.find((r) => r.msgId === 'om_2')?.error, '炸了');
  db.close();
});

test('去重记录跨进程存活（重开同一个库还认得）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lcr-db2-'));
  const m = { msgId: 'om_x', chatId: 'oc_1', who: 'a', q: 'q' };
  const a = new Db(dir);
  a.claim(m);
  a.close();

  const b = new Db(dir);
  assert.equal(b.claim(m), false, '重启后不能重复回');
  b.close();
});

test('启动时把上次死在半路的 running 收尾成 failed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lcr-db3-'));
  const a = new Db(dir);
  a.claim({ msgId: 'om_half', chatId: 'oc_1', who: 'a', q: 'q' });   // 认领了但没 settle
  a.close();

  const b = new Db(dir);
  const [row] = b.recent(10);
  assert.equal(row.status, 'failed');
  assert.equal(row.error, '进程中断');
  b.close();
});

test('话题 → session 的映射要落盘（同一话题里追问要接着上次那个 session）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lcr-thr-'));
  const a = new Db(dir);
  assert.equal(a.sessionFor('omt_1'), undefined, '没记过就是没有');
  a.setSession('omt_1', 'sess-a');
  assert.equal(a.sessionFor('omt_1'), 'sess-a');
  a.setSession('omt_1', 'sess-b');
  assert.equal(a.sessionFor('omt_1'), 'sess-b', '同一个话题里再跑一次要覆盖，不能攒一堆');
  a.close();

  const b = new Db(dir);
  assert.equal(b.sessionFor('omt_1'), 'sess-b', '重启后追问还得认得出上次那个 session');
  b.dropSession('omt_1');
  assert.equal(b.sessionFor('omt_1'), undefined, 'session 没了要能忘掉，否则每次追问都撞同一堵墙');
  b.close();
});

test('一个事件都没有的流 = resume 到了不存在的 session（claude 连 init 都不发）', async () => {
  const s = new CardStream(async () => 'om_card', '张三', 'q', async () => {});
  assert.equal(s.silent, true);
  s.push({ kind: 'init', sessionId: 's1' });
  assert.equal(s.silent, false, '发了 init 就说明 session 是活的');
  assert.equal(s.session, 's1');

  const t = new CardStream(async () => 'om_card', '张三', 'q', async () => {});
  t.push({ kind: 'thinking', text: '嗯' });
  assert.equal(t.silent, false, '只思考也算跑起来了');
});

test('session 跟着作业落盘，老库自动补列 —— 重启后历史作业还能「接着问」', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lcr-db-sess-'));
  const raw = new DatabaseSync(join(dir, 'history.db'));
  raw.exec(`CREATE TABLE handled (msg_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, who TEXT NOT NULL, q TEXT NOT NULL,
    status TEXT NOT NULL, answer TEXT, error TEXT, started_at INTEGER NOT NULL, ended_at INTEGER)`);
  raw.close();

  const db = new Db(dir);
  db.claim({ msgId: 'om_s', chatId: 'oc', who: 'a', q: 'q' });
  db.settle('om_s', 'done', '答', undefined, 'sess-1');
  assert.equal(db.recent(1)[0].session, 'sess-1');
  db.close();
});

test('游标：查到哪了要落盘，重启接着查', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lcr-cur-'));
  const a = new Db(dir);
  assert.equal(a.cursor(), undefined, '第一次跑没有游标 = 从"现在"开始，不回放历史');
  a.setCursor(1791791334924);
  assert.equal(a.cursor(), 1791791334924);
  a.setCursor(1791791400000);
  assert.equal(a.cursor(), 1791791400000, '要覆盖，不是攒一堆');
  a.close();

  const b = new Db(dir);
  assert.equal(b.cursor(), 1791791400000, '重启后不能从头再捞一遍');
  b.close();
});

test('并发上限热更新：调大马上放排队的进来，调小不掐在跑的', async () => {
  const p = new Pool(1);
  const order: string[] = [];
  await p.acquire();
  const b = p.acquire().then(() => order.push('b'));
  const c = p.acquire().then(() => order.push('c'));
  await Promise.resolve();
  assert.deepEqual(order, [], '上限 1，b、c 排队');

  p.resize(2);
  await b;
  assert.deepEqual(order, ['b'], '调到 2，放进来一个');

  p.resize(1);
  p.release(); // 2 个在跑、上限 1：先降下来，不交给 c
  await Promise.resolve();
  assert.deepEqual(order, ['b']);
  p.release(); // 1 个在跑、上限 1：交给 c
  await c;
  assert.deepEqual(order, ['b', 'c']);
});

/* ---------- 流式卡片（机器人） ---------- */

/** 记下 CardKit 上的每一步；closeOnce() 让下一次打字报「流式模式已关」（开 10 分钟会自己关） */
function fakeKit() {
  const ops: any[] = [];
  let closed = 0;
  const kit: Kit = {
    create: async (card) => { ops.push(['create', card]); return 'c1'; },
    text: async (_id, el, content, seq) => {
      if (closed) { closed--; throw Object.assign(new Error('streaming mode is closed'), { code: 300309 }); }
      ops.push(['text', el, content, seq]);
    },
    update: async (_id, card, seq) => { ops.push(['update', card, seq]); },
    streaming: async (_id, on, seq) => { ops.push(['streaming', on, seq]); },
  };
  return { kit, ops, closeOnce: () => { closed = 1; } };
}
const settle = () => new Promise((r) => setTimeout(r, 450)); // 流式卡片节流 400ms

test('流式卡片：建实体按 card_id 发；骨架不变只打字（正文接着上次的往后打）；收尾先关流式再整卡写', async () => {
  const k = fakeKit();
  const sent: unknown[] = [];
  const plain: unknown[] = [];
  const s = new KitStream(k.kit, async (c) => { sent.push(c); return 'om_card'; }, '张三', '问', async (_id, c) => { plain.push(c); });
  s.push({ kind: 'init', sessionId: 's1' });
  await s.open();
  assert.deepEqual(sent, [{ type: 'card', data: { card_id: 'c1' } }]);
  assert.equal(s.cardId, 'om_card', '锚点记的是消息 id，引用回复指的是它');
  assert.match(JSON.stringify(k.ops[0][1]), /"streaming_mode":true/);

  s.push({ kind: 'text', text: '第一段' });
  await settle();
  s.push({ kind: 'text', text: '第二段' });
  await settle();
  const texts = k.ops.filter((o) => o[0] === 'text');
  assert.deepEqual(texts.map((o) => [o[1], o[2]]), [['body', '第一段'], ['body', '第一段\n\n第二段']], '骨架不变：正文接着往后打，不整卡替换');

  k.closeOnce();
  s.push({ kind: 'text', text: '第三段' });
  await settle();
  const reopen = k.ops.findIndex((o) => o[0] === 'streaming' && o[1] === true);
  assert.ok(reopen > 0 && k.ops[reopen + 1][0] === 'text', '流式模式自己关了：重新打开接着打');

  s.push({ kind: 'tool', id: 't', name: 'Bash', input: { command: 'ls' } });
  await settle();
  assert.equal(k.ops.at(-1)[0], 'update', '多出过程面板 = 骨架变了，整卡替换');
  assert.equal(k.ops.at(-1)[1].body.elements[1].header.title.content, '执行过程');
  s.push({ kind: 'tool', id: 't2', name: 'Read', input: { file_path: 'src/order.ts' } });
  await settle();
  assert.deepEqual(k.ops.at(-1).slice(0, 3), ['text', 'proc', '📂 查找文件\n📄 读取文件 order.ts']);
  await s.finish('结论', true);
  const [off, last] = k.ops.slice(-2);
  assert.deepEqual(off.slice(0, 2), ['streaming', false]);
  assert.equal(last[0], 'update');
  assert.match(JSON.stringify(last[1]), /已完成/);
  assert.match(JSON.stringify(last[1]), /执行过程 · 2 步 · \d+ 秒/);
  assert.doesNotMatch(JSON.stringify(last[1]), /streaming_mode/, '收尾帧不流式');
  const seqs = k.ops.filter((o) => o[0] !== 'create').map((o) => o.at(-1));
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'sequence 严格递增');
  assert.equal(new Set(seqs).size, seqs.length);
  assert.deepEqual(plain, [], '没走普通卡片那条路');
});

test('流式卡片：CardKit 建不出来就退回普通卡片，别让机器人不吭声', async () => {
  const k = fakeKit();
  k.kit.create = async () => { throw new Error('no permission'); };
  const sent: unknown[] = [];
  const plain: unknown[] = [];
  const s = new KitStream(k.kit, async (c) => { sent.push(c); return 'om_card'; }, '张三', '问', async (_id, c) => { plain.push(c); });
  await s.open();
  s.push({ kind: 'text', text: '结论' });
  await s.finish('', true);
  assert.match(JSON.stringify(sent[0]), /"schema":"2.0"/, '发的是普通卡片 JSON');
  assert.doesNotMatch(JSON.stringify(sent[0]), /streaming_mode/);
  assert.match(JSON.stringify(plain.at(-1)), /已完成/, '收尾走原地 PATCH');
});

test('飞书仍报大小超限时，两种入口都在原卡去掉过程重试，保留正文', async () => {
  for (const bot of [false, true]) {
    const k = fakeKit();
    const finals: string[] = [];
    const update = async (_id: string, card: unknown) => {
      const json = JSON.stringify(card);
      if (!json.includes('已完成')) return;
      finals.push(json);
      if (json.includes('collapsible_panel')) throw Object.assign(new Error('too big'), { code: 200860 });
    };
    k.kit.update = update;
    const s = bot ? new KitStream(k.kit, async () => 'msg', '张三', '问', update)
      : new CardStream(async () => 'msg', '张三', '问', update);
    await s.open();
    s.push({ kind: 'tool', name: 'Read', id: '1' });
    await s.finish('实际结论', true);
    assert.equal(s.error, undefined);
    assert.equal(finals.length, 2);
    assert.match(finals[0], /执行过程/);
    assert.doesNotMatch(finals[1], /collapsible_panel/);
    assert.match(finals[1], /实际结论/);
  }
});

test('流式卡片：收尾那帧写失败会重试（丢了卡片就永远停在处理中）', async () => {
  const k = fakeKit();
  let fails = 1;
  const update = k.kit.update;
  k.kit.update = async (id, card, seq) => {
    if (/已完成|已中断/.test(JSON.stringify(card)) && fails-- > 0) throw Object.assign(new Error('interacting'), { code: 200810 });
    return update(id, card, seq);
  };
  const s = new KitStream(k.kit, async () => 'om_card', '张三', '问', async () => {});
  await s.open();
  await s.finish('被叫停', false);
  assert.match(JSON.stringify(k.ops.at(-1)[1]), /已中断/);
});

test('一个 markdown 组件最多 4 张表（飞书超了整卡拒收）：第 5 张起改成代码块，内容不丢；代码块里的不算', () => {
  const t = (k: number) => `| 列${k} | 值 |\n|---|---|\n| a${k} | 1 |`;
  const md = ['```', '| 代码里 | 不算 |', '|---|---|', '```', ...[1, 2, 3, 4, 5, 6].map(t)].join('\n\n');
  const out = splitTables(md);
  assert.equal(out.length, 2, '代码块里那张不算：6 张表切成 4 + 2');
  assert.equal(out.join('\n'), md, '只切不改，一个字不丢');
  assert.match(out[0], /列4/);
  assert.doesNotMatch(out[0], /列5/);
  assert.match(out[1], /^\| 列5/);
  assert.deepEqual(splitTables('没有表 | 只是竖线'), ['没有表 | 只是竖线']);
  // 拼出来的整张卡片：正文拆成两个组件，第一个还是 body（流式打字靠它），过程面板里一样
  const nine = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(t).join('\n\n');
  const card: any = buildCard({ who: 'w', q: 'q', status: 'done', text: [1, 2, 3, 4, 5].map(t).join('\n\n'), process: nine, tools: 1 });
  const ids = JSON.stringify(card).match(/"element_id":"\w+"/g);
  assert.deepEqual(ids, ['"element_id":"proc"', '"element_id":"proc2"', '"element_id":"proc3"', '"element_id":"body"', '"element_id":"body2"']);
  // 只放正文（定时任务）：原问题、过程不要，session 留着（终端里能 --resume）
  const bare: any = buildCard({ who: 'w', q: '原问题', status: 'done', text: '结论', process: '过程', tools: 2, session: 's1', bare: true });
  assert.deepEqual(bare.body.elements.map((e: any) => e.content), ['结论', "<font color='grey'>Claude Code · session s1</font>"]);
  // 收尾那帧底下带引擎、耗时、用量；跑着的时候不带（数一变流式卡片就得整卡重写）
  const foot = (c: any) => c.body.elements.at(-1).content;
  const stats = { who: 'w', q: 'q', text: '结论', process: '', tools: 0, session: 'codex:t1', ms: 83_000, ctx: 45_200, out: 3_100 };
  assert.equal(foot(buildCard({ ...stats, status: 'done' })), "<font color='grey'>Codex · 1m23s · 上下文 45.2k · 输出 3.1k · session t1</font>");
  assert.equal(foot(buildCard({ ...stats, status: 'running' })), "<font color='grey'>Codex · session t1</font>");
  for (const m of JSON.stringify(card).match(/"content":"(?:[^"\\]|\\.)*"/g)!) {
    assert.ok((m.match(/\|---\|---\|/g) ?? []).length <= 4, '每个组件最多 4 张表');
  }
});
