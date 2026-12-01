import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { applyProxy, maskProxy, parseScutil, resolveProxy } from './proxy.ts';

const SCUTIL = `<dictionary> {
  ExceptionsList : <array> {
    0 : localhost
    1 : 127.0.0.0/8
    2 : *.corp.example
  }
  HTTPEnable : 1
  HTTPPort : 3128
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 3129
  HTTPSProxy : 10.0.0.9
  ProxyAutoConfigEnable : 0
}`;

test('系统代理：HTTPS 那格优先，例外拼成 NO_PROXY；没开 / PAC 说清楚为什么没有', () => {
  assert.deepEqual(parseScutil(SCUTIL), { url: 'http://10.0.0.9:3129', noProxy: 'localhost,127.0.0.0/8,*.corp.example' });
  assert.equal(parseScutil(SCUTIL.replace('HTTPSEnable : 1', 'HTTPSEnable : 0')).url, 'http://127.0.0.1:3128');
  assert.match(parseScutil('<dictionary> {\n  HTTPEnable : 0\n  ProxyAutoConfigEnable : 1\n}').note!, /PAC/);
  assert.match(parseScutil('<dictionary> {\n  HTTPEnable : 0\n}').note!, /没开/);
});

test('四种模式各取各的；手填没地址 = 不走代理；账号密码不露', () => {
  const sys = () => ({ url: 'http://sys:1', noProxy: 'a' }), env = () => ({ url: 'http://env:2', noProxy: '' });
  assert.equal(resolveProxy(undefined, sys, env).url, 'http://env:2');
  assert.deepEqual(resolveProxy({ mode: 'system', noProxy: '.corp' }, sys, env), { url: 'http://sys:1', noProxy: 'a,.corp', from: '系统代理' });
  assert.deepEqual(resolveProxy({ mode: 'manual', url: 'http://m:3', noProxy: '.corp' }, sys, env), { url: 'http://m:3', noProxy: '.corp', from: '手填' });
  assert.equal(resolveProxy({ mode: 'manual' }, sys, env).url, '');
  assert.equal(resolveProxy({ mode: 'off' }, sys, env).url, '');
  assert.equal(maskProxy('http://bob:s3cret@proxy:8080'), 'http://bob:***@proxy:8080');
});

test('装上手填的代理：子进程的环境变量大小写都写、本机地址直连；这个进程自己的请求也走它；切回环境变量就还原', async () => {
  const saved = { ...process.env };
  const seen: string[] = [];
  const proxy = http.createServer((req, res) => { seen.push(req.url!); res.end('ok'); });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(proxy.address() as any).port}`;
  try {
    applyProxy({ mode: 'manual', url, noProxy: '.corp' });
    assert.equal(process.env.https_proxy, url);
    assert.equal(process.env.HTTP_PROXY, url);
    assert.equal(process.env.NO_PROXY, '.corp,127.0.0.1,localhost,::1');
    const body = await new Promise<string>((r, j) => http.get('http://example.invalid/x', (res) => { let b = ''; res.on('data', (d) => b += d); res.on('end', () => r(b)); }).on('error', j));
    assert.equal(body, 'ok');
    assert.deepEqual(seen, ['http://example.invalid/x']);
    applyProxy({ mode: 'off' });
    assert.equal(process.env.HTTPS_PROXY, undefined);
    applyProxy(undefined);   // 跟环境变量：还原成第一次 apply 之前的样子
    assert.equal(process.env.https_proxy, saved.https_proxy);
  } finally {
    proxy.close();
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_USE_ENV_PROXY']) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
    http.setGlobalProxyFromEnv({});
  }
});
