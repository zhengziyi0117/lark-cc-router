import { execFile } from 'node:child_process';

export interface Run { code: number; out: string; err: string }

/** 跑完拿输出，不抛：没装、超时、退出码非 0 都落在 code 上。stdin 一律关掉 —— 万一它想问点什么，别挂在那儿等 */
export function run(file: string, args: string[], o: { input?: string; cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}): Promise<Run> {
  return new Promise((resolve) => {
    const c = execFile(file, args, { cwd: o.cwd, env: o.env, timeout: o.timeout ?? 60_000, maxBuffer: 16 << 20, windowsHide: true },
      (e: any, out, err) => resolve({ code: e ? (typeof e.code === 'number' ? e.code : -1) : 0, out: String(out ?? ''), err: String(err || e?.message || '') }));
    c.stdin?.on('error', () => {}).end(o.input ?? '');
  });
}

/**
 * 出错时最像人话的那句。lark-cli 吐 JSON 的 error.message，但前面可能还垫着一行字（config init 是先
 * "OK: Configuration saved" 再报 app 不存在），所以按字段抠，不 parse 整段；claude 吐的是一行字，取最后一行
 */
export function why(r: Run): string {
  if (/ENOENT/.test(r.err)) return '还没装（见第一步）';
  const m = /"message"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(r.err + r.out);
  if (m) try { return JSON.parse(m[1]); } catch { /* 转义坏了就按普通文字取 */ }
  return (r.err.trim() || r.out.trim()).split('\n').filter((l) => l.trim()).pop()?.slice(0, 300) || `退出码 ${r.code}`;
}
