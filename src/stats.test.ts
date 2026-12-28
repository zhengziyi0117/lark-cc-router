import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ServerResponse } from 'node:http';
import { Db } from './db.ts';
import { history, jobPage, see, stats, withHistory } from './web-jobs.ts';

function fixture(t: TestContext, legacy?: (db: DatabaseSync) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'lcr-stats-'));
  if (legacy) {
    const old = new DatabaseSync(join(dir, 'history.db'));
    try { legacy(old); } finally { old.close(); }
  }
  const db = { user: new Db(dir), bot: new Db(dir, 'bot.db') };
  t.after(() => { db.user.close(); db.bot.close(); rmSync(dir, { recursive: true }); });
  const query = (handle: typeof stats, params = '', expected = 200) => {
    let status = 0, body = '';
    const res = { writeHead(code: number) { status = code; }, end(data: string) { body = data; } } as unknown as ServerResponse;
    handle(new URLSearchParams(params), res, db);
    assert.equal(status, expected, params);
    return JSON.parse(body);
  };
  return { db, query };
}

const profile = { template: '排查', agent: 'claude', model: 'model', permission: 'plan', project: '/private-project', apis: ['gateway'] };

test('统计按本地自然日和年份取边界，最近 365 天跨闰年，非法筛选返回 400', (t) => {
  const { db, query } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: +new Date('2024-01-01T23:59:59.999') });
  const add = (msgId: string) => db.user.claim({ msgId, chatId: 'oc_chat', who: '用户', q: '问题' });
  add('om_before');
  t.mock.timers.tick(1);
  add('om_first');
  t.mock.timers.setTime(+new Date('2024-12-31T23:59:59.999'));
  add('om_last');
  const recent = query(stats);
  assert.deepEqual([recent.first, recent.last], ['2024-01-02', '2024-12-31']);
  assert.deepEqual(recent.rows.map((r: any) => r.day).sort(), ['2024-01-02', '2024-12-31']);
  t.mock.timers.tick(1);
  add('om_next');
  const year = query(stats, 'year=2024');
  assert.equal(year.firstYear, 2024);
  assert.deepEqual([year.first, year.last, year.rows.length], ['2024-01-01', '2024-12-31', 3]);
  assert.deepEqual(query(history, 'day=2024-12-31').jobs.map((j: any) => j.id), ['om_last']);
  assert.deepEqual(query(history, 'day=2024-02-29').jobs, []);
  query(stats, 'unit=chat', 400);
  query(history, 'day=2024-01-01&unit=chat', 400);
  for (const params of ['year=2026', 'year=abc', 'year=1969']) query(stats, params, 400);
  for (const params of ['', 'day=2023-02-29', 'day=2024-13-01', 'schedule=x&kind=unknown', 'schedule=x&mode=test', 'schedule=x&bot=-1', 'schedule=x&user=0.5']) {
    query(history, params, 400);
  }
});

test('会话按区间内首问的日期和模板归属，末问决定状态，按日明细仍给首问原文', t => {
  const { db, query } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: +new Date('2023-12-31T23:59:59.999') });
  const ask = (msgId: string, template: string, out: number, sendError?: string) => {
    db.user.claim({ msgId, chatId: 'oc_room', who: '同事', q: msgId, profile: { ...profile, template } });
    db.user.setUsage(msgId, 100, out);
    db.user.settle(msgId, sendError ? 'failed' : 'done', '回答', undefined, 'codex:private_thread', sendError);
  };
  ask('om_before', '去年', 100);
  t.mock.timers.tick(1);
  ask('om_first', '首问', 8);
  t.mock.timers.setTime(+new Date('2024-01-03T00:00:00'));
  ask('om_follow', '追问', 13, '投递失败');
  t.mock.timers.setTime(+new Date('2025-01-01T00:00:00'));
  ask('om_after', '今年', 21);

  const year = 'unit=session&year=2024';
  const report = query(stats, year);
  assert.doesNotMatch(JSON.stringify(report), /session_id|private_thread/);
  assert.equal(report.rows.length, 1);
  const [r] = report.rows;
  assert.deepEqual([r.day, r.template, r.total, r.jobs, r.failed, r.undelivered, r.output], ['2024-01-01', '首问', 1, 2, 1, 1, 21]);
  const { jobs } = query(history, year + '&day=2024-01-01&template=首问');
  assert.equal(jobs.length, r.total);
  const [first] = jobs;
  assert.deepEqual([first.id, first.q, first.status, first.out], ['om_first', 'om_first', 'done', 8]);
  const s = first.summary;
  assert.deepEqual([s.jobs, s.status, Number(s.undelivered), s.output], [r.jobs, 'failed', r.undelivered, r.output]);
  assert.deepEqual(query(history, year + '&day=2024-01-03').jobs, []);
  // 近 365 天从 2024-01-03 开始，同一线程在这个区间的首问和末问都变了。
  const [recent] = query(stats, 'unit=session').rows;
  assert.deepEqual([recent.day, recent.template, recent.jobs, recent.done, recent.undelivered, recent.output], ['2024-01-03', '追问', 2, 1, 0, 34]);
  assert.equal(query(history, 'unit=session&day=2024-01-03').jobs[0].id, 'om_follow');
  const byJob = query(stats, 'year=2024').rows;
  assert.deepEqual(query(stats, 'year=2024&unit=job').rows, byJob);
  assert.equal(byJob.length, 2);
  assert.equal(query(history, 'day=2024-01-03&unit=job').jobs[0].id, 'om_follow');
});

test('同群按 session 分开，跨群跨入口不合并，缺 session 和定时任务各自计数', t => {
  const { db, query } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: +new Date('2024-04-01T12:00:00') });
  const add = (msgId: string, session?: string, store = db.user, chatId = 'oc_a') => {
    store.claim({ msgId, chatId, who: '同事', q: '问题' });
    store.settle(msgId, 'done', '回答', undefined, session);
  };
  add('om_first', 'same'); add('om_follow', 'same'); add('om_other', 'other');
  add('om_old1'); add('om_old2');
  add('cron-one', 'same'); add('cron-two', 'same');
  add('om_bot', 'same', db.bot); add('om_b', 'same', db.user, 'oc_b');
  const params = 'unit=session&year=2024';
  const { rows } = query(stats, params);
  assert.deepEqual(rows.map((r: any) => [r.mode, r.chat, Number(r.cron), r.total, r.jobs]).sort(), [
    ['bot', 'oc_a', 0, 1, 1], ['user', 'oc_a', 0, 4, 5], ['user', 'oc_a', 1, 2, 2], ['user', 'oc_b', 0, 1, 1],
  ]);
  const { jobs } = query(history, params + '&day=2024-04-01&chat=oc_a&mode=user&kind=message');
  assert.deepEqual(jobs.map((j: any) => j.id).sort(), ['om_first', 'om_old1', 'om_old2', 'om_other']);
});

test('老库超过 500 条也能统计，两个入口同毫秒的数据翻页不重不漏', (t) => {
  const day = '2024-03-31';
  const midnight = +new Date(day + 'T00:00:00');
  const { db, query } = fixture(t, (old) => {
    old.exec('CREATE TABLE handled (msg_id TEXT PRIMARY KEY, chat_id TEXT, who TEXT, q TEXT, status TEXT, started_at INTEGER, ended_at INTEGER, answer TEXT, error TEXT)');
    old.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<507)
      INSERT INTO handled (msg_id, chat_id, who, q, status, started_at)
      SELECT 'om_old_'||i, 'oc_chat', '用户', '历史正文', 'done', ? + i FROM n`).run(midnight);
  });
  t.mock.timers.enable({ apis: ['Date'], now: midnight + 480 });
  for (let n = 1; n <= 27; n++) {
    t.mock.timers.tick(1);
    const msgId = 'om_bot_' + n;
    db.bot.claim({ msgId, chatId: 'oc_chat', who: '用户', q: '私密问题', profile });
    db.bot.settle(msgId, 'skipped');
  }
  // 在欧洲夏令时切换当天，直接加 24 小时会误收次日零点这条。
  t.mock.timers.setTime(+new Date('2024-04-01T00:00:00'));
  db.bot.claim({ msgId: 'om_tomorrow', chatId: 'oc_chat', who: '用户', q: '次日', profile });
  const { rows } = query(stats, 'year=2024');
  assert.deepEqual(rows.filter((r: any) => r.day === day).map((r: any) => [r.mode, r.day, r.template, r.total, r.done, r.skipped]), [
    ['user', day, '', 507, 507, 0], ['bot', day, '排查', 27, 0, 27],
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /历史正文|私密问题|private-project|gateway/);
  const { index } = withHistory(db);
  assert.equal(index.length, 535);
  assert.doesNotMatch(JSON.stringify(index), /历史正文|私密问题|private-project|gateway/);
  assert.equal(db.user.searchJobIds('历史正文').length, 507);
  const jobs = [];
  let next = '';
  do {
    const page = query(history, 'day=' + day + '&' + next);
    if (page.next) assert.equal(page.jobs.length, 25);
    jobs.push(...page.jobs);
    assert.ok(jobs.length <= 534);
    next = page.next && new URLSearchParams(page.next).toString();
  } while (next);
  assert.equal(jobs.length, 534);
  assert.equal(new Set(jobs.map((j) => j.id)).size, 534);
  assert.ok(jobs.every((j, i) => !i || jobs[i - 1].startedAt >= j.startedAt));
  assert.equal(jobs.at(-1).id, 'om_old_1');
  assert.equal(jobs.at(-1).profile, undefined);
  assert.deepEqual(query(history, 'day=' + day + '&template=').next, { user: 25, bot: 0 });
});

test('首页跨入口搜索正文、提问人、结论和判定理由，只返回指定的作业详情', (t) => {
  const { db } = fixture(t);
  const ask = (body: unknown, expected = 200) => {
    let data: any;
    jobPage(body, { writeHead(code: number) { assert.equal(code, expected); },
      end(raw: string) { data = JSON.parse(raw); } } as unknown as ServerResponse, db);
    return data;
  };
  db.user.claim({ msgId: 'om_old', chatId: 'oc_a', who: '同事', q: '检查进度' });
  db.user.settle('om_old', 'done', 'Done 100%', undefined, 'session');
  db.bot.claim({ msgId: 'cron-old', chatId: 'oc_b', who: '日报', q: '生成报告' });
  db.bot.setReason('cron-old', '无需发送：Done');
  db.bot.settle('cron-old', 'skipped');
  db.bot.claim({ msgId: 'om_old', chatId: 'oc_a', who: '同事', q: '检查进度' });
  db.bot.settle('om_old', 'failed');
  assert.deepEqual(ask({ q: 'DoNe' }), { hits: ['user:om_old', 'bot:cron-old'] });
  assert.deepEqual(ask({ q: '%' }), { hits: ['user:om_old'] });
  assert.deepEqual(ask({ q: '同事' }), { hits: ['user:om_old', 'bot:om_old'] });
  assert.deepEqual(ask({ q: '报告' }), { hits: ['bot:cron-old'] });
  assert.deepEqual(ask({ q: '_' }), { hits: [] });
  assert.deepEqual(ask({ ids: ['user:om_old'] }).jobs.map((j: any) => [j.mode, j.q, j.answer, j.session]),
    [['user', '检查进度', 'Done 100%', 'session']]);
  const cron = withHistory(db).index.find((r) => r.id === 'cron-old')!;
  assert.deepEqual([cron.cron, cron.reason], ['日报', '无需发送']);
  see({ id: 'om_old', mode: 'bot' }, { writeHead() {}, end() {} } as unknown as ServerResponse, db);
  assert.equal(db.bot.get('om_old')?.seen, true);
  assert.equal(db.user.get('om_old')?.seen, false);
  for (const body of [null, { q: '' }, { ids: [] }, { ids: [1] }, { ids: ['om_old'] }, { ids: Array(101).fill('bot:x') }]) ask(body, 400);
});

test('按入口、会话、模板和定时任务名查历史，重跑只统计最近一次认领', (t) => {
  const { db, query } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: +new Date('2024-02-29T23:59:59.999') });
  const item = { chatId: 'oc_chat', who: '日报', q: '原问题', profile };
  db.user.claim({ ...item, msgId: 'om_user' });
  db.user.settle('om_user', 'done');
  db.bot.claim({ ...item, msgId: 'cron-first' });
  db.bot.settle('cron-first', 'failed', '回答', undefined, 's', '投递失败');
  db.bot.setUsage('cron-first', 100, 12);
  const first = { ...item, msgId: 'om_bot' };
  db.bot.claim(first);
  db.bot.settle(first.msgId, 'failed', '部分回答', '模型中断');
  db.bot.setUsage(first.msgId, 10, 5);
  const ids = (params: string) => query(history, params).jobs.map((j: any) => j.id);
  assert.deepEqual(ids('schedule=日报'), ['cron-first']);
  assert.deepEqual(ids('day=2024-02-29&mode=bot&kind=message&template=排查&chat=oc_chat'), ['om_bot']);
  assert.deepEqual(ids('day=2024-02-29&kind=cron&chat=oc_other'), []);
  assert.deepEqual(ids('day=2024-02-29&template=另一模板'), []);
  t.mock.timers.tick(1);
  const retry = { ...first, profile: { ...profile, template: '新模板' } };
  assert.equal(db.bot.claim(retry), false);
  assert.equal(db.bot.claim(retry, true), true);
  assert.equal(db.bot.claim(retry, true), false);
  db.bot.settle(first.msgId, 'done', '新答案');
  assert.deepEqual(ids('day=2024-02-29&mode=bot&kind=message'), []);
  assert.deepEqual(ids('day=2024-03-01&template=新模板'), ['om_bot']);
  const { rows } = query(stats, 'year=2024');
  assert.equal(rows.reduce((n: number, r: any) => n + r.total, 0), 3);
  const cron = rows.find((r: any) => r.cron);
  assert.deepEqual([cron.failed, cron.undelivered, cron.output, cron.measured], [1, 1, 12, 1]);
  const rerun = rows.find((r: any) => r.template === '新模板');
  assert.deepEqual([rerun.done, rerun.failed, rerun.output, rerun.measured], [1, 0, 0, 0]);
});
