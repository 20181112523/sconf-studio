import esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(__dirname, 'dist');
const PUBLIC_DIR = path.join(DIST_DIR, 'public');

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));

function extractGithubRepo(repoField) {
  const raw = typeof repoField === 'string' ? repoField : repoField && repoField.url ? repoField.url : '';
  const m = raw.match(/github\.com[:/]([^/]+\/[^/.]+)/i);
  return m ? m[1] : '';
}

function gitTagVersion() {
  try {
    return execSync('git describe --tags --abbrev=0 --match "v*.*.*"', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch { return ''; }
}
// 优先级：CI 注入 > 最近的 git tag > package.json
const APP_VERSION = (process.env.RELEASE_VERSION || gitTagVersion() || pkg.version || '1.0.0').replace(/^v/, '');
const GITHUB_REPO = (process.env.GITHUB_REPOSITORY || extractGithubRepo(pkg.repository) || '').trim();

fs.rmSync(DIST_DIR, { recursive: true, force: true });
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

console.log(`1/4 打包纯 JS 后端 (dist/server.cjs, v${APP_VERSION}${GITHUB_REPO ? `, repo: ${GITHUB_REPO}` : ''})...`);
await esbuild.build({
  entryPoints: [path.join(__dirname, 'src/server/index.js')],
  outfile: path.join(DIST_DIR, 'server.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  minify: true,
  define: {
    __APP_VERSION__: JSON.stringify(APP_VERSION),
    __GITHUB_REPO__: JSON.stringify(GITHUB_REPO)
  },
  // Ignore ssh2 optional native C++ addons so the bundle is 100% pure JS & cross-platform
  external: ['cpu-features', '*.node']
});

console.log('2/4 打包离线前端编辑器 (dist/public/app.js)...');
await esbuild.build({
  entryPoints: [path.join(__dirname, 'src/client/main.js')],
  outfile: path.join(PUBLIC_DIR, 'app.js'),
  bundle: true,
  platform: 'browser',
  target: ['chrome100', 'firefox100', 'safari15'],
  format: 'iife',
  minify: true
});

fs.copyFileSync(path.join(__dirname, 'src/client/index.html'), path.join(PUBLIC_DIR, 'index.html'));
fs.copyFileSync(path.join(__dirname, 'src/client/styles.css'), path.join(PUBLIC_DIR, 'styles.css'));
fs.copyFileSync(path.join(__dirname, 'launcher/icon.ico'), path.join(PUBLIC_DIR, 'favicon.ico'));

console.log('3/4 生成跨平台一键启动脚本...');
if (process.platform === 'win32') {
  const csc = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  if (fs.existsSync(csc)) {
    try {
      execSync(`"${csc}" /nologo /target:winexe /win32icon:"${path.join(__dirname, 'launcher', 'icon.ico')}" /out:"${path.join(DIST_DIR, 'SConfStudio.exe')}" /r:System.Windows.Forms.dll "${path.join(__dirname, 'launcher', 'SConfStudio.cs')}"`, { stdio: 'inherit' });
      console.log('  已生成 SConfStudio.exe');
    } catch (e) { console.warn('  exe 编译失败，跳过：' + e.message); }
  }
}

fs.writeFileSync(
  path.join(DIST_DIR, 'start.sh'),
  [
    '#!/usr/bin/env sh',
    'DIR="$(cd "$(dirname "$0")" && pwd)"',
    'if ! command -v node >/dev/null 2>&1; then',
    '  echo "Error: Node.js 18+ is required. https://nodejs.org/"',
    '  exit 1',
    'fi',
    'nohup node "$DIR/server.cjs" --app "$@" >/dev/null 2>&1 &'
  ].join('\n') + '\n',
  { encoding: 'utf8', mode: 0o755 }
);

fs.writeFileSync(
  path.join(DIST_DIR, 'README.txt'),
  [
    'SConf Studio — 跨平台轻量 SSH 配置文件安全编辑器',
    '================================================',
    '',
    '特点：',
    '- 纯 Node.js（免 npm install，免服务器安装任何插件）',
    '- 跨平台（Windows / macOS / Linux 通用同一份 ZIP）',
    '- 支持 YAML / .env / JSON / TOML / INI / Nginx Conf 实时语法校验与一键格式化',
    '- 保存前 Diff 对比 + 自动在远端 .sconf-backups/ 创建时间戳备份 + 一键回滚',
    '',
    '启动方式：',
    '- Windows: 双击 SConfStudio.exe（无命令行窗口，独立应用窗口，关闭窗口即退出；调试可在终端执行 node server.cjs）',
    '- macOS / Linux: 终端执行 sh start.sh 或 node server.cjs',
    '- 指定端口: PORT=4000 node server.cjs',
    '- 不自动打开浏览器: node server.cjs --no-open',
    ''
  ].join('\n'),
  'utf8'
);

if (process.argv.includes('--zip')) {
  console.log('4/4 生成免安装分发包 sconf-studio.zip...');
  const zipPath = path.join(__dirname, 'sconf-studio.zip');
  if (fs.existsSync(zipPath)) fs.rmSync(zipPath);

  if (process.platform === 'win32') {
    const psScript = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      `$src = (Resolve-Path '${DIST_DIR}').Path;`,
      `$zip = [System.IO.Compression.ZipFile]::Open('${zipPath}', 'Create');`,
      'Get-ChildItem -Path $src -Recurse -File | ForEach-Object {',
      "  $rel = $_.FullName.Substring($src.Length + 1).Replace('\\', '/');",
      '  [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null;',
      '};',
      '$zip.Dispose();'
    ].join(' ');
    execSync(`powershell -NoProfile -Command "${psScript}"`, { stdio: 'inherit' });
  } else {
    execSync(`cd "${DIST_DIR}" && zip -rq "${zipPath}" .`, { stdio: 'inherit' });
  }
  const sizeKB = (fs.statSync(zipPath).size / 1024).toFixed(1);
  console.log(`\n打包成功！分发包: ${zipPath} (${sizeKB} KB)`);
} else {
  console.log('\n构建完成！运行 node dist/server.cjs 即可启动。');
}
