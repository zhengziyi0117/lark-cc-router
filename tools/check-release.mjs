import { execFileSync, spawnSync } from 'node:child_process';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
function stop(reason) {
  console.error('发布自检未通过，' + reason);
  process.exit(1);
}

if (git('branch', '--show-current') !== 'main') stop('只能从 main 发布');
if (git('rev-parse', 'refs/heads/release') !== git('rev-parse', 'refs/remotes/github/release')) {
  stop('本地 release 与 github/release 不一致，请先核对公开快照的父提交');
}

// 同时查索引和快照，已暂存删除的文件仍可能留在 HEAD。
const privateFiles = ['AGENTS.md', 'config.json', 'src/coding-plan.ts', 'state', 'git-credentials.json', 'workspaces.json'];
if (git('ls-files', '--', ...privateFiles) || git('ls-tree', '--name-only', 'HEAD', '--', ...privateFiles)) {
  stop('有本地专用文件进入了版本控制');
}

// 只返回文件名，避免把密钥写入日志。
const pattern = '[[:alnum:]-]+corp[.]com|c[p]app[_]|sk-(ant-|proj-)?[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9_]{30,}|-----BEGIN ([A-Z]+ )?PRIVATE KEY-----';
const scan = spawnSync('git', ['grep', '-ilIE', '-e', pattern, 'HEAD', '--', '.'], { encoding: 'utf8' });
if (scan.status === 0) stop('疑似内部域名或凭据，检查 ' + scan.stdout.trim());
if (scan.status !== 1) stop('Git 内容扫描失败');

function empty(value) {
  if (Array.isArray(value)) return value.length === 0;
  if (value && typeof value === 'object') return Object.values(value).every(empty);
  return value === '';
}
const preset = JSON.parse(git('show', 'HEAD:desktop/preset.json'));
if (!preset || typeof preset !== 'object' || Array.isArray(preset)) stop('desktop/preset.json 格式不对');
if (typeof preset.larkScopes === 'string') delete preset.larkScopes;
if (typeof preset.note === 'string') delete preset.note;
if (typeof preset.larkApp?.note === 'string') delete preset.larkApp.note;
if (!empty(preset)) stop('desktop/preset.json 仍有团队预置');
if (/noreply/i.test(git('log', '--format=%ae', 'origin/main..main'))) stop('待推送提交中有 noreply 作者邮箱');

console.log('发布自检通过');
