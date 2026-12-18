import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 换应用之类的路由存完会从 config.json 重读一遍（publish）。HOME_DIR 在 config.ts 加载时就定了，
// 先指到临时目录再动态 import：不然读的是仓库根上本机那份真配置 —— CI 上没有这个文件，测试就挂了
const home = mkdtempSync(join(tmpdir(), 'lcr-auth-'));
process.env.LCR_HOME = home;
process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
writeFileSync(join(home, 'config.json'), '{}');
const { authUrl, front, mcpState, parseMcpList, routes, searchAvailable, skillsIn, syncableSettings, terminalScript, why } = await import('./auth.ts');
const { mainApp } = await import('../lark.ts');

test('向导保存来源后立即刷新内存，读取模型接口不回传令牌', async () => {
  const { loadConfig } = await import('../config.ts');
  const cfg = loadConfig();
  cfg.decisionApi = { on: true };
  const api = { name: '本地网关', kind: 'gateway', token: 'fake', baseUrl: 'https://example.com' };
  assert.deepEqual(await routes['POST /api/setup/apis']({ apis: [api] }, { cfg }), { ok: true });
  assert.ok(!cfg.decisionApi);
  assert.equal(cfg.apis[0].token, 'fake');
  const model = await routes['GET /api/setup/model']({}, { cfg });
  assert.deepEqual(model, { apis: [{ name: api.name, kind: api.kind, baseUrl: api.baseUrl, hasToken: true, models: {} }], health: {} });
});

/** 真机上 `claude mcp list` 的样子（插件的 + claude.ai 连接器 + 几种状态，Windows 是 \r\n） */
const SAMPLE = [
  'Checking MCP server health…',
  '',
  'claude.ai Slack: https://mcp.slack.com/mcp - ! Needs authentication',
  'plugin:my-skills:DOT: http://dot.example.com/mcp (HTTP) - ! Needs authentication',
  'plugin:my-skills:CK: http://ck.example.com/mcp (HTTP) - ✔ Connected',
  'plugin:my-skills:QMQ: http://qmq - x.example.com/mcp (HTTP) - ✘ Failed to connect',
  'local: npx -y some-server --flag - ⏸ Pending approval',
].join('\r\n');

test('mcp list：名字带冒号也切得对，状态取最后一个 " - " 后面、去掉图标', () => {
  const m = parseMcpList(SAMPLE);
  assert.deepEqual([...m], [
    ['claude.ai Slack', 'Needs authentication'],
    ['plugin:my-skills:DOT', 'Needs authentication'],
    ['plugin:my-skills:CK', 'Connected'],
    ['plugin:my-skills:QMQ', 'Failed to connect'],
    ['local', 'Pending approval'],
  ]);
  assert.equal(parseMcpList('No MCP servers configured. Use `claude mcp add` to add a server.').size, 0);
});

test('mcp 状态 → check：没结果 running，要授权 missing，连不上 error', () => {
  assert.equal(mcpState(undefined), 'running');
  assert.equal(mcpState('Connected'), 'ok');
  assert.equal(mcpState('Needs authentication'), 'missing');
  assert.equal(mcpState('Failed to connect'), 'error');
  assert.equal(mcpState('Pending approval'), 'error');
});

test('报错取人话：lark-cli 的 JSON、没装、claude 的最后一行', () => {
  assert.equal(why({ code: 3, out: '', err: '{"ok":false,"error":{"message":"not configured"}}' }), 'not configured');
  // config init：先存了再验，stderr 前面垫一行 OK
  const init = 'OK: Configuration saved to /x/config.json\n{\n  "ok": false,\n  "error": {\n    "message": "The specified \\"app\\" does not exist."\n  }\n}';
  assert.equal(why({ code: 3, out: '{\n  "appId": "cli_x"\n}', err: init }), 'The specified "app" does not exist.');
  assert.equal(why({ code: -1, out: '', err: 'spawn lark-cli ENOENT' }), '还没装（见第一步）');
  assert.equal(why({ code: 1, out: 'Installing…✘ Failed: not found\n\n', err: '' }), 'Installing…✘ Failed: not found');
});

test('mac 终端脚本：路径里有空格和单引号，真用 sh 跑一遍，参数和环境变量原样到 claude', { skip: process.platform === 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'lcr auth '));
  const cwd = join(root, "it's a dir");
  const cfgDir = join(root, 'cfg $HOME `x`');
  mkdirSync(cwd);
  const claude = join(root, 'fake claude');
  writeFileSync(claude, '#!/bin/sh\nprintf "%s|%s|%s|%s" "$CLAUDE_CONFIG_DIR" "$PWD" "$1 $2" "$3"\n', { mode: 0o755 });

  const s = terminalScript(false, { claude, name: 'plugin:my-skills:BAT', configDir: cfgDir, cwd });
  assert.equal(s.ext, '.command');
  const file = join(root, `x${s.ext}`);
  writeFileSync(file, s.content, { mode: 0o700 });
  const out = execFileSync('/bin/sh', [file], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  const [dir, pwd, sub, name] = out.split('\n')[0].split('|');
  assert.equal(dir, cfgDir);
  assert.equal(execFileSync('/bin/sh', ['-c', 'cd "$0" && pwd -P', pwd], { encoding: 'utf8' }).trim(),
    execFileSync('/bin/sh', ['-c', 'cd "$0" && pwd -P', cwd], { encoding: 'utf8' }).trim());
  assert.equal(sub, 'mcp login');
  assert.equal(name, 'plugin:my-skills:BAT');
  assert.ok(!existsSync(file), '跑完自己删掉');

  // 没设 CLAUDE_CONFIG_DIR 就不 export：显式设成 ~/.claude 跟不设，claude 存凭证的地方可能不一样
  assert.ok(!terminalScript(false, { claude, name: 'x', cwd }).content.includes('CLAUDE_CONFIG_DIR'));
});

test('Windows 终端脚本：路径和名字不进脚本（代码页会弄乱中文路径），走环境变量', () => {
  const o = { claude: 'C:\\Users\\张 三\\.local\\bin\\claude.exe', name: 'plugin:my-skills:BAT', configDir: 'C:\\x', cwd: 'C:\\y' };
  const s = terminalScript(true, o);
  assert.equal(s.ext, '.cmd');
  assert.ok(/^[\x00-\x7f]*$/.test(s.content), '脚本只有 ASCII');
  assert.ok(s.content.includes('\r\n'));
  assert.ok(s.content.includes('"%LCR_TERM_CLAUDE%" mcp login "%LCR_TERM_NAME%"'));
  assert.equal(s.env.LCR_TERM_CLAUDE, o.claude);
  assert.equal(s.env.LCR_TERM_NAME, o.name);
  assert.ok(!/[&|<>^%]/.test(s.env.LCR_TERM_TIP), '提示语是 echo %VAR% 展开的，不能带 cmd 的特殊字符');
});

test('授权链接从 claude 的终端输出里抠：剥掉终端超链接和颜色码，只留一份完整链接', () => {
  const u = 'https://cas.example.com/oauth/authorize?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A56879%2Fcallback&state=abc';
  // 真实输出长这样（OSC 8 超链接里夹着一份链接，BEL 结尾；伪终端换行是 \r\n）
  const out = `\x1b[0mStarting authentication…\r\nVisit this URL to authorize:\r\n  \x1b]8;;${u}\x07${u}\x1b]8;;\x07\r\nWaiting for authorization…`;
  assert.equal(authUrl(out), u);
  assert.equal(authUrl(`\x1b]8;;${u}\x1b\\${u}\x1b]8;;\x1b\\`), u); // ST 结尾的写法
  assert.equal(authUrl('Starting authentication…'), undefined); // 链接还没打出来
});

test('SKILL.md 头：取字段、去引号；没有头就是空', () => {
  const md = '---\nname: "doc-writing"\ndescription: 写飞书文档时用: 提测、方案\n---\n# x\nname: 不算\n';
  assert.equal(front(md, 'name'), 'doc-writing');
  assert.equal(front(md, 'description'), '写飞书文档时用: 提测、方案');
  assert.equal(front('# 没有头\nname: x', 'name'), '');
});

test('skill 目录：带 SKILL.md 的子目录才算，名字缺了用目录名；目录不在就是空', () => {
  const d = mkdtempSync(join(tmpdir(), 'lcr-sk-'));
  mkdirSync(join(d, 'a')); writeFileSync(join(d, 'a', 'SKILL.md'), '---\nname: alpha\ndescription: d\n---\n');
  mkdirSync(join(d, 'b')); writeFileSync(join(d, 'b', 'SKILL.md'), '没头');
  mkdirSync(join(d, 'c'));
  assert.deepEqual(skillsIn(d).sort((x, y) => x.dir.localeCompare(y.dir)), [
    { name: 'alpha', description: 'd', dir: 'a' }, { name: 'b', description: '', dir: 'b' }]);
  assert.deepEqual(skillsIn(join(d, 'nope')), []);
});

test('能装的插件：已装的不出现，自己加的市场排前面，名字命中排在只有描述命中前面', () => {
  const a = (id: string, description = '') => ({ pluginId: id, name: id.split('@')[0], description, marketplaceName: id.split('@')[1] });
  const list = [a('x-doc@official', '写 sql'), a('sql-helper@official'), a('sql-team@team'), a('have@team', 'sql'), a('other@official', '无关')];
  const r = searchAvailable(list, new Set(['have@team']), new Set(['team']), 'SQL');
  assert.deepEqual(r.map((x) => x.id), ['sql-team@team', 'sql-helper@official', 'x-doc@official']);
  assert.equal(searchAvailable(list, new Set(), new Set(), '').length, 5);
});

test('自己加 skill：拷进配置目录的 skills，重名、没 SKILL.md、选 skills 目录本身都拒；删只删这里面的', async () => {
  const cfgDir = mkdtempSync(join(tmpdir(), 'lcr-cc-'));
  const src = mkdtempSync(join(tmpdir(), 'lcr-src-'));
  writeFileSync(join(src, 'SKILL.md'), '---\nname: my-skill\n---\n');
  const old = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cfgDir;
  try {
    const skill = routes['POST /api/setup/cc/skill'];
    const ctx = { cfg: {} as any };
    assert.deepEqual(await skill({ action: 'add', path: src }, ctx), { ok: true, name: 'my-skill' });
    assert.ok(existsSync(join(cfgDir, 'skills', 'my-skill', 'SKILL.md')));
    assert.match((await skill({ action: 'add', path: src }, ctx) as any).error, /已经有/);
    assert.match((await skill({ action: 'add', path: tmpdir() }, ctx) as any).error, /没有 SKILL.md/);
    assert.match((await skill({ action: 'add', path: 'relative/dir' }, ctx) as any).error, /完整路径/);
    assert.match((await skill({ action: 'add', path: join(cfgDir, 'skills', 'my-skill') }, ctx) as any).error, /不能选/);
    assert.match((await skill({ action: 'remove', name: '../x' }, ctx) as any).error, /没有这个/);
    assert.deepEqual(await skill({ action: 'remove', name: 'my-skill' }, ctx), { ok: true });
    assert.ok(!existsSync(join(cfgDir, 'skills', 'my-skill')));
    assert.ok(existsSync(join(src, 'SKILL.md')), '原文件夹不能动');
  } finally {
    if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = old;
  }
});

test('插件 / 市场操作：名字带奇怪字符、- 开头的地址、没装的插件都在跑 claude 之前拒掉', async () => {
  const ctx = { cfg: {} as any };
  const plugin = routes['POST /api/setup/cc/plugin'], market = routes['POST /api/setup/cc/marketplace'];
  assert.match((await plugin({ action: 'install', plugin: '--help' }, ctx) as any).error, /插件名不对/);
  assert.match((await plugin({ action: 'install', plugin: 'a b@c' }, ctx) as any).error, /插件名不对/);
  assert.match((await plugin({ action: 'rm -rf', plugin: 'a@b' }, ctx) as any).error, /不认识的操作/);
  assert.match((await plugin({ action: 'uninstall', plugin: 'not-installed@x' }, ctx) as any).error, /没装/);
  assert.match((await market({ action: 'add', source: '--config=x' }, ctx) as any).error, /地址不对/);
  assert.match((await market({ action: 'add', source: 'a b' }, ctx) as any).error, /地址不对/);
  assert.match((await market({ action: 'remove', name: 'nope' }, ctx) as any).error, /没有这个插件市场/);
  assert.match((await routes['POST /api/setup/mcp/logout']({ name: 'x' }, ctx) as any).error, /不认识的 MCP/);
});

test('飞书：换应用后「我」清空（停下来等重新扫码）；重新扫码换了个人，「我」立刻跟着换、不用重启', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lcr-lark-'));
  // 假 lark-cli：config init 成功；login 先给设备码、再等扫码（直接成功）；auth status 报新登的那个人
  writeFileSync(join(dir, 'lark-cli'), `#!/bin/sh
case "$*" in
  "profile list") echo '[{"name":"老名字","appId":"cli_old"}]' ;;
  "profile use"*) echo "$*" >> "${dir}/log" ;;
  "config init"*) cat >/dev/null; echo "$*" >> "${dir}/log"; echo '{"ok":true}' ;;
  *"--no-wait"*) echo '{"device_code":"d1","verification_url":"https://example.com/v","expires_in":60}' ;;
  *"--device-code"*) echo '{"ok":true}' ;;
  "auth status"*) echo '{"identities":{"user":{"openId":"ou_new","scope":""}}}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const prev = process.env.LCR_LARK_CLI;
  process.env.LCR_LARK_CLI = join(dir, 'lark-cli');
  try {
    const cfg = { me: 'ou_old' } as any;
    assert.deepEqual(await routes['POST /api/setup/lark/app']({ appId: 'cli_x', appSecret: 's' }, { cfg }), { ok: true });
    assert.equal(cfg.me, '');
    await routes['POST /api/setup/lark/app']({ appId: 'cli_old', appSecret: 's' }, { cfg });
    assert.deepEqual(readFileSync(join(dir, 'log'), 'utf8').trim().split('\n'), [
      'config init --name cli_x --app-id cli_x --app-secret-stdin', 'profile use cli_x',
      'config init --name 老名字 --app-id cli_old --app-secret-stdin', 'profile use cli_old',
    ], '不带 --name 会把别的机器人一起清掉；配过的用原来的名字');
    assert.equal(mainApp(), 'cli_old');
    const r: any = await routes['POST /api/setup/lark/login']({}, { cfg });
    assert.equal(r.url, 'https://example.com/v');
    for (let i = 0; i < 100 && cfg.me !== 'ou_new'; i++) await new Promise((res) => setTimeout(res, 20));
    assert.equal(cfg.me, 'ou_new');
  } finally {
    if (prev === undefined) delete process.env.LCR_LARK_CLI; else process.env.LCR_LARK_CLI = prev;
    delete process.env.LARKSUITE_CLI_PROFILE;
  }
});

test('从本机同步设置：模型、API、登录相关的不搬，插件那两项留给插件同步', () => {
  const mine = { model: 'opus', effortLevel: 'high', modelSettings: {}, apiKeyHelper: 'x', enabledPlugins: { a: true }, extraKnownMarketplaces: {},
    hooks: { Stop: [] }, permissions: { allow: ['Bash(ls)'] },
    env: { ANTHROPIC_BASE_URL: 'u', ANTHROPIC_AUTH_TOKEN: 't', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'h', CLAUDE_CODE_OAUTH_TOKEN: 'o', HTTPS_PROXY: 'p' } };
  assert.deepEqual(syncableSettings(mine), { hooks: { Stop: [] }, permissions: { allow: ['Bash(ls)'] }, env: { HTTPS_PROXY: 'p' } });
  assert.deepEqual(syncableSettings({ model: 'x', env: { ANTHROPIC_MODEL: 'y' } }), {}, 'env 剩空就整个不带');
});
