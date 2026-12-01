/**
 * 五段 cron（本机时区）：分 时 日 月 周。认 `*`、`5`、`1-5`、`*\/15`、`1-10/2`、`9/5`、`1,3,5`；周 0 和 7 都是周日。
 * 日和周都限定了按标准 cron 算「或」：`0 9 1 * 1` = 每月 1 号 + 每周一。
 * 不认 `L` `W` `?` 和英文缩写 —— 设置页「一句话生成」会翻成数字。
 */
const RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

function field(s: string, [lo, hi]: [number, number]): Set<number> {
  const out = new Set<number>();
  for (const part of s.split(',')) {
    const m = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`认不出「${part}」`);
    const a = m[1] ? lo : Number(m[2]);
    const b = m[1] ? hi : m[3] !== undefined ? Number(m[3]) : m[4] ? hi : a;
    const step = m[4] ? Number(m[4]) : 1;
    if (a < lo || b > hi || a > b || step < 1) throw new Error(`「${part}」超出 ${lo}-${hi}`);
    for (let i = a; i <= b; i += step) out.add(i);
  }
  return out;
}

/** 解析成「这一分钟该不该跑」。格式不对直接抛，消息能给人看 */
export function parseCron(expr: string): (d: Date) => boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('要 5 段：分 时 日 月 周');
  const [min, hour, dom, mon, dow] = parts.map((p, i) => field(p, RANGES[i]));
  if (dow.has(7)) dow.add(0);
  // 跟 vixie cron 一样：日 / 周有一个是 * 开头就只看另一个，都限定了才「或」
  const loose = parts[2].startsWith('*') || parts[4].startsWith('*');
  return (d) => {
    if (!min.has(d.getMinutes()) || !hour.has(d.getHours()) || !mon.has(d.getMonth() + 1)) return false;
    const a = dom.has(d.getDate()), b = dow.has(d.getDay());
    return loose ? a && b : a || b;
  };
}

/** 接下来几次什么时候跑（设置页预览用）。一年内一次都没有（比如 2 月 30 号）返回空 */
export function nextRuns(expr: string, n = 3, from = new Date()): Date[] {
  const hit = parseCron(expr);
  const out: Date[] = [];
  const d = new Date(from);
  d.setSeconds(0, 0);
  // ponytail: 逐分钟扫，最坏 52 万次（约几十 ms），只在页面预览时跑；要更快就按时 / 日跳
  for (let i = 0; i < 366 * 24 * 60 && out.length < n; i++) {
    d.setMinutes(d.getMinutes() + 1);
    if (hit(d)) out.push(new Date(d));
  }
  return out;
}
