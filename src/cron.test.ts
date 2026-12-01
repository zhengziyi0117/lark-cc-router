import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCron, nextRuns } from './cron.ts';

const at = (s: string) => new Date(s);   // 不带时区 = 本机时间，跟 cron 一个口径

test('cron：常见写法、日和周的「或」、周日 0/7 都认、坏的报出来', () => {
  const workday9 = parseCron('0 9 * * 1-5');
  assert.equal(workday9(at('2026-11-30T09:00')), true, '周一 9 点');
  assert.equal(workday9(at('2026-11-30T09:01')), false);
  assert.equal(workday9(at('2026-12-05T09:00')), false, '周六不跑');

  const every15 = parseCron('*/15 * * * *');
  assert.deepEqual([0, 15, 30, 45, 7].map((m) => every15(new Date(2026, 0, 1, 3, m))), [true, true, true, true, false]);
  assert.equal(parseCron('5/20 * * * *')(new Date(2026, 0, 1, 0, 45)), true, 'a/step = 从 a 到头');

  const or = parseCron('0 9 1 * 1');
  assert.equal(or(at('2026-12-01T09:00')), true, '1 号（周二）');
  assert.equal(or(at('2026-12-07T09:00')), true, '周一');
  assert.equal(or(at('2026-12-08T09:00')), false);

  assert.equal(parseCron('0 0 * * 7')(at('2026-12-06T00:00')), true, '7 也是周日');
  for (const bad of ['', '* * * *', '60 * * * *', '* * * * 8', '5-1 * * * *', 'a * * * *', '*/0 * * * *']) {
    assert.throws(() => parseCron(bad), undefined, bad);
  }
});

test('cron：接下来几次', () => {
  const from = at('2026-11-30T09:30');
  assert.deepEqual(nextRuns('0 9 * * 1-5', 2, from).map((d) => d.toString()), [at('2026-12-01T09:00'), at('2026-12-02T09:00')].map(String));
  assert.deepEqual(nextRuns('0 0 30 2 *', 3, from), [], '2 月 30 号永远不跑');
});
