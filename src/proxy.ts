import http from 'node:http';
import { execFileSync } from 'node:child_process';

/**
 * 代理：设置「常规」里选，四种 ——
 *   env    跟启动时的环境变量（默认，跟以前一样；桌面版启动时已经从登录 shell 取回来了）
 *   system 跟系统代理（macOS「网络 → 代理」里手动配的那个），「不走代理的地址」叠在系统的例外上
 *   manual 手填
 *   off    不走代理
 * 生效方式：写进 process.env（之后起的 claude、lark-cli、git 都继承），再把这个进程自己的 fetch / http 也指过去
 * （判定、测网关、Decisions API 都在这儿发）。Codex 走本机 Codex App 的控制套接字，它的外网请求归 Codex App 管，这里管不到
 */
export type ProxyMode = 'env' | 'system' | 'manual' | 'off';
export interface ProxyConfig { mode: ProxyMode; url?: string; noProxy?: string }
export interface ProxyFound { url?: string; noProxy?: string; note?: string }

const KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_USE_ENV_PROXY'];
/** 本机地址永远直连：页面、Codex 代理、自己 fetch 自己都在这儿 */
const LOCAL = ['127.0.0.1', 'localhost', '::1'];

/** 启动时环境里那份。第一次用时才拍 —— import 的时候桌面版还没从登录 shell 把代理取回来 */
let boot: Record<string, string | undefined> | undefined;
const snap = () => (boot ??= Object.fromEntries(KEYS.map((k) => [k, process.env[k]])));

/** 账号密码别往页面、日志上露 */
export const maskProxy = (u: string) => u.replace(/\/\/([^:@/]+):[^@/]+@/, '//$1:***@');

export function envProxy(e: Record<string, string | undefined> = snap()): ProxyFound {
  const url = e.HTTPS_PROXY || e.https_proxy || e.HTTP_PROXY || e.http_proxy || '';
  return url ? { url, noProxy: e.NO_PROXY || e.no_proxy || '' } : { note: '启动时的环境变量里没有代理' };
}

/** `scutil --proxy` 的输出 → 代理地址 + 例外。HTTPS 那格优先；PAC（自动配置）认不了：得按每个网址跑一段 JS */
export function parseScutil(out: string): ProxyFound {
  const v = (k: string) => out.match(new RegExp(`\\b${k} : (.+)`))?.[1].trim();
  const pick = v('HTTPSEnable') === '1' ? 'HTTPS' : v('HTTPEnable') === '1' ? 'HTTP' : '';
  const host = pick && v(pick + 'Proxy');
  if (!host) return { note: v('ProxyAutoConfigEnable') === '1' ? '系统用的是 PAC 自动配置，读不了，请手填' : '系统没开代理' };
  const list = out.match(/ExceptionsList : <array> \{([\s\S]*?)\}/)?.[1] ?? '';
  const noProxy = [...list.matchAll(/:\s*(\S+)/g)].map((m) => m[1]).join(',');
  return { url: `http://${host}:${v(pick + 'Port') || 80}`, noProxy };
}

// ponytail: 只认 macOS 手动配的系统代理；Windows 读注册表（Internet Settings 的 ProxyServer / ProxyOverride）等有人要再加
export function systemProxy(): ProxyFound {
  if (process.platform !== 'darwin') return { note: '目前只认 macOS 的系统代理，这台机器请手填' };
  try {
    return parseScutil(execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 3000 }));
  } catch (e: any) {
    return { note: `读不到系统代理：${e.message}` };
  }
}

/** 按配置算出这次用哪个代理（url 空 = 不走代理）和它从哪来 */
export function resolveProxy(p: ProxyConfig | undefined, sys: () => ProxyFound = systemProxy, env: () => ProxyFound = envProxy): { url: string; noProxy: string; from: string } {
  const mode = p?.mode ?? 'env';
  if (mode === 'off') return { url: '', noProxy: '', from: '不走代理' };
  const found = mode === 'manual' ? (p?.url ? { url: p.url, noProxy: p.noProxy } : { note: '手填的地址还空着' })
    : mode === 'system' ? (({ noProxy, ...s }) => ({ ...s, noProxy: [noProxy, p?.noProxy].filter(Boolean).join(',') }))(sys())
    : env();
  const from = { manual: '手填', system: '系统代理', env: '环境变量' }[mode];
  return found.url ? { url: found.url, noProxy: found.noProxy ?? '', from } : { url: '', noProxy: '', from: found.note ?? '没有代理' };
}

/**
 * 按配置把代理装上：启动时、配置一改都调。返回实际用上的（给日志看）。
 * 已经在跑的长连接（@机器人）不会自己换，调用方看返回值变了要重连
 */
export function applyProxy(p: ProxyConfig | undefined): { url: string; noProxy: string; from: string } {
  const e = snap();
  const now = resolveProxy(p);
  for (const k of KEYS) delete process.env[k];
  if ((p?.mode ?? 'env') === 'env') {
    for (const k of KEYS) if (e[k] !== undefined) process.env[k] = e[k];
  } else if (now.url) {
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) process.env[k] = now.url;
  }
  if (now.url) {
    now.noProxy = [...new Set([...now.noProxy.split(',').map((s) => s.trim()).filter(Boolean), ...LOCAL])].join(',');
    process.env.NO_PROXY = process.env.no_proxy = now.noProxy;
    process.env.NODE_USE_ENV_PROXY = '1';   // claude 起的 node 子进程（MCP 之类）也认
  }
  const env = process.env;
  const own: Record<string, string> = {};
  const http_ = env.HTTP_PROXY || env.http_proxy, https_ = env.HTTPS_PROXY || env.https_proxy;
  if (http_) own.HTTP_PROXY = http_;
  if (https_) own.HTTPS_PROXY = https_;
  if (env.NO_PROXY) own.NO_PROXY = env.NO_PROXY;
  try { http.setGlobalProxyFromEnv(own); } catch { /* 老 Node 没这个 API：子进程照样走代理，只是判定这类请求直连 */ }
  return now;
}
