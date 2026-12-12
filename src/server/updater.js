const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

function copyDirRecursive(srcDir, destDir) {
  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function extractZipToDir(zipFile, destDir) {
  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }
  if (process.platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      `[System.IO.Compression.ZipFile]::ExtractToDirectory('${zipFile.replace(/'/g, "''")}', '${destDir.replace(/'/g, "''")}');`
    ].join(' ');
    execFileSync('powershell', ['-NoProfile', '-Command', ps], {
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } else {
    try {
      execFileSync('unzip', ['-oq', zipFile, '-d', destDir], {
        timeout: 30000,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch {
      execFileSync('python3', ['-m', 'zipfile', '-e', zipFile, destDir], {
        timeout: 30000,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    }
  }
}

/**
 * Download release zip, verify integrity, and overwrite current packaged installation.
 */
async function downloadAndInstallUpdate({ downloadUrl, targetDir, appVersion = '1.0.0' }) {
  if (!downloadUrl || !/^https:\/\/github\.com\/|^https:\/\/objects\.githubusercontent\.com\/|^https:\/\/release-assets\.githubusercontent\.com\//i.test(downloadUrl)) {
    throw new Error('无效的更新包下载地址（仅允许来自 GitHub Release）');
  }

  const serverEntry = path.join(targetDir, 'server.cjs');
  const publicDir = path.join(targetDir, 'public');
  if (!fs.existsSync(serverEntry) || !fs.existsSync(publicDir)) {
    throw new Error('当前处于源码开发模式，不支持覆盖更新（请使用 git pull && npm run build）');
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sconf-update-'));
  const zipPath = path.join(tmpRoot, 'update.zip');
  const extractDir = path.join(tmpRoot, 'extracted');

  try {
    const resp = await fetch(downloadUrl, {
      headers: {
        'User-Agent': `SConf-Studio/${appVersion}`
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(60000)
    });
    if (!resp.ok) {
      throw new Error(`下载更新包失败 (HTTP ${resp.status})`);
    }
    const arrayBuf = await resp.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    // Validate ZIP magic header (PK\x03\x04)
    if (buf.length < 100 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
      throw new Error('下载的文件不是有效的 ZIP 安装包');
    }
    fs.writeFileSync(zipPath, buf);

    extractZipToDir(zipPath, extractDir);

    // Handle zip with or without a single top-level folder
    let payloadRoot = extractDir;
    if (!fs.existsSync(path.join(payloadRoot, 'server.cjs'))) {
      const subEntries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((e) => e.isDirectory());
      if (subEntries.length === 1 && fs.existsSync(path.join(extractDir, subEntries[0].name, 'server.cjs'))) {
        payloadRoot = path.join(extractDir, subEntries[0].name);
      }
    }

    const newServer = path.join(payloadRoot, 'server.cjs');
    const newPublic = path.join(payloadRoot, 'public');
    if (!fs.existsSync(newServer) || !fs.existsSync(path.join(newPublic, 'app.js'))) {
      throw new Error('更新包内容不完整（缺少 server.cjs 或 public/app.js），已取消安装');
    }

    // Overwrite installed files safely
    fs.copyFileSync(newServer, serverEntry);
    copyDirRecursive(newPublic, publicDir);

    for (const extra of ['start.bat', 'start.sh', 'README.txt']) {
      const srcExtra = path.join(payloadRoot, extra);
      if (fs.existsSync(srcExtra)) {
        fs.copyFileSync(srcExtra, path.join(targetDir, extra));
        if (extra === 'start.sh' && process.platform !== 'win32') {
          try {
            fs.chmodSync(path.join(targetDir, extra), 0o755);
          } catch {}
        }
      }
    }

    return { ok: true, installedAt: targetDir };
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Spawn the updated server.cjs detached on the same port (without reopening browser)
 * and exit the current process.
 */
function scheduleSelfRestart({ targetDir, port, onBeforeExit }) {
  const serverEntry = path.join(targetDir, 'server.cjs');
  setTimeout(() => {
    const doSpawnAndExit = () => {
      try {
        const child = spawn(process.execPath, [serverEntry, '--no-open', ...(process.argv.includes('--app') || process.argv.includes('--watch') ? ['--watch'] : [])], {
          cwd: targetDir,
          env: { ...process.env, PORT: String(port), NO_OPEN: '1' },
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        });
        child.unref();
      } catch (err) {
        console.error('自动重启失败:', err.message);
      }
      process.exit(0);
    };

    if (typeof onBeforeExit === 'function') {
      onBeforeExit(doSpawnAndExit);
    } else {
      doSpawnAndExit();
    }
  }, 350);
}

module.exports = {
  downloadAndInstallUpdate,
  scheduleSelfRestart
};
