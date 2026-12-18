import { readFileSync } from 'node:fs';

// 保持单页脚本的声明顺序，服务和静态预览共用同一份页面，无需打包。
export function pageSource() {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  return read('./page.html').replace(/\/\* include ([a-z-]+\.(?:js|css)) \*\//g, (_, file) => read('./ui/' + file));
}
