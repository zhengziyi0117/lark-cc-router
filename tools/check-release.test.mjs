import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('只检查临时仓库的公开快照，拒绝私有文件、敏感内容、预置、错误作者和分支', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'lcr-release-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // 从钩子里跑测试时，不继承指向主仓库的 GIT_DIR / GIT_INDEX_FILE。
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const git = (...args) => execFileSync('git', args, { cwd, env });
  git('init', '-q', '-b', 'main');
  const script = join(import.meta.dirname, 'check-release.mjs');
  const check = (error) => {
    const r = spawnSync(process.execPath, [script], { cwd, env, encoding: 'utf8' });
    if (error) assert.match(r.stderr, error);
    assert.equal(r.status, error ? 1 : 0, r.stderr);
  };

  const preset = { larkApp: { note: 'public', appSecret: '' }, larkScopes: 'im:chat:read', plugins: [] };
  const snapshot = (files = {}, email = 'user@example.org') => {
    const tree = { 'desktop/preset.json': JSON.stringify(preset), ...files };
    const data = (value) => 'data ' + Buffer.byteLength(value) + '\n' + value + '\n';
    const input = 'commit refs/heads/main\ncommitter Test <' + email + '> 1700000000 +0000\n' + data('fixture')
      + 'deleteall\n' + Object.entries(tree).map(([k, v]) => 'M 100644 inline ' + k + '\n' + data(v)).join('') + '\n';
    execFileSync('git', ['fast-import', '--quiet', '--force'], { cwd, env, input });
  };
  snapshot();
  for (const ref of ['refs/remotes/origin/main', 'refs/remotes/github/release', 'refs/heads/release']) git('update-ref', ref, 'HEAD');
  check();
  snapshot({ 'state/log': 'private' });
  check(/专用文件/);
  snapshot({ 'file.txt': 'example' + 'corp.com' });
  check(/内部域名/);
  snapshot({ 'file.txt': 'cp' + 'app' + '_test' });
  check(/凭据/);
  snapshot({ 'desktop/preset.json': JSON.stringify({ ...preset, plugins: ['private'] }) });
  check(/团队预置/);
  snapshot({}, 'user@noreply.example.org');
  check(/noreply/);
  git('update-ref', 'refs/heads/release', 'HEAD');
  check(/父提交/);
  git('symbolic-ref', 'HEAD', 'refs/heads/feature');
  check(/main/);
});
