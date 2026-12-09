const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const ssh = require('./sshManager');
const { detectAllSshClients } = require('./sshImporter');
const { detectFormat, validateContent, formatContent } = require('./validator');
const { convertConfig } = require('./converter');
const { computeLineDiff } = require('./diff');

const DEFAULT_PORT = Number(process.env.PORT) || 3847;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 10 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', reject);
  });
}

function openBrowser(url) {
  if (process.argv.includes('--no-open') || process.env.NO_OPEN === '1') return;
  const cmd =
    process.platform === 'win32'
      ? `start "" "${url}"`
      : process.platform === 'darwin'
      ? `open "${url}"`
      : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

async function handleApi(req, res, parsedUrl) {
  const pathname = parsedUrl.pathname;
  const method = req.method;

  try {
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, version: '1.0.0' });
    }

    if (method === 'GET' && pathname === '/api/ssh-config') {
      return sendJson(res, 200, {
        sshConfigHosts: ssh.parseLocalSshConfig(),
        profiles: ssh.loadProfiles()
      });
    }

    if (method === 'POST' && pathname === '/api/profiles') {
      const body = await readJsonBody(req);
      const saved = ssh.upsertProfile(body);
      return sendJson(res, 200, { profile: saved, profiles: ssh.loadProfiles() });
    }

    if (method === 'POST' && pathname === '/api/ssh-detect') {
      const body = await readJsonBody(req);
      const result = detectAllSshClients({
        customPath: body.customPath || '',
        existingProfiles: ssh.loadProfiles()
      });
      return sendJson(res, 200, result);
    }

    if (method === 'POST' && pathname === '/api/profiles/batch') {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      let importedCount = 0;
      for (const item of items) {
        if (!item || !item.host) continue;
        ssh.upsertProfile({
          name: item.name || `${item.username || 'root'}@${item.host}`,
          host: String(item.host).trim(),
          port: Number(item.port) || 22,
          username: (item.username || 'root').trim(),
          authType: item.privateKeyPath ? 'key' : 'password',
          privateKeyPath: item.privateKeyPath || '',
          defaultPath: item.defaultPath || '~'
        });
        importedCount++;
      }
      return sendJson(res, 200, { importedCount, profiles: ssh.loadProfiles() });
    }

    if (method === 'DELETE' && pathname.startsWith('/api/profiles/')) {
      const id = decodeURIComponent(pathname.slice('/api/profiles/'.length));
      const profiles = ssh.deleteProfile(id);
      return sendJson(res, 200, { profiles });
    }

    if (method === 'POST' && pathname === '/api/connect') {
      const body = await readJsonBody(req);
      const session = await ssh.connectSsh(body);
      if (body.saveProfile || body.profileId) {
        ssh.upsertProfile({
          id: body.profileId || undefined,
          name: body.profileName || undefined,
          host: body.host,
          port: body.port,
          username: body.username,
          authType: body.privateKeyPath || body.privateKeyContent ? 'key' : 'password',
          privateKeyPath: body.privateKeyPath !== undefined ? body.privateKeyPath : undefined,
          defaultPath: body.defaultPath || '~',
          password: body.password || undefined,
          passphrase: body.passphrase || undefined
        });
      }
      return sendJson(res, 200, session);
    }

    if (method === 'POST' && pathname === '/api/disconnect') {
      const body = await readJsonBody(req);
      ssh.disconnectSsh(body.sessionId);
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'GET' && pathname === '/api/fs/list') {
      const sessionId = parsedUrl.searchParams.get('sessionId');
      const remotePath = parsedUrl.searchParams.get('path') || '~';
      const listing = await ssh.listDir(sessionId, remotePath);
      return sendJson(res, 200, listing);
    }

    if (method === 'GET' && pathname === '/api/fs/read') {
      const sessionId = parsedUrl.searchParams.get('sessionId');
      const remotePath = parsedUrl.searchParams.get('path');
      const file = await ssh.readFile(sessionId, remotePath);
      const validation = validateContent(file.content, file.format);
      return sendJson(res, 200, { ...file, validation });
    }

    if (method === 'POST' && pathname === '/api/fs/write') {
      const body = await readJsonBody(req);
      const resData = await ssh.writeFile(body.sessionId, body.path, body.content, {
        backup: body.backup !== false
      });
      return sendJson(res, 200, resData);
    }

    if (method === 'POST' && pathname === '/api/fs/create') {
      const body = await readJsonBody(req);
      const file = await ssh.createFile(body.sessionId, body.path, body.content || '');
      return sendJson(res, 200, file);
    }

    if (method === 'GET' && pathname === '/api/fs/backups') {
      const sessionId = parsedUrl.searchParams.get('sessionId');
      const remotePath = parsedUrl.searchParams.get('path');
      const backups = await ssh.listBackups(sessionId, remotePath);
      return sendJson(res, 200, { backups });
    }

    if (method === 'POST' && pathname === '/api/fs/restore') {
      const body = await readJsonBody(req);
      const restored = await ssh.restoreBackup(body.sessionId, body.path, body.backupPath);
      const format = detectFormat(body.path);
      return sendJson(res, 200, {
        ...restored,
        format,
        validation: validateContent(restored.content, format)
      });
    }

    if (method === 'POST' && pathname === '/api/validate') {
      const body = await readJsonBody(req);
      const fmt = body.format || detectFormat(body.filename || '');
      const result = validateContent(body.content || '', fmt);
      return sendJson(res, 200, result);
    }

    if (method === 'POST' && pathname === '/api/format') {
      const body = await readJsonBody(req);
      const fmt = body.format || detectFormat(body.filename || '');
      const formatted = formatContent(body.content || '', fmt, {
        indent: body.indent || 2,
        sortKeys: Boolean(body.sortKeys)
      });
      const validation = validateContent(formatted, fmt);
      return sendJson(res, 200, { content: formatted, validation });
    }

    if (method === 'POST' && pathname === '/api/convert') {
      const body = await readJsonBody(req);
      const result = convertConfig(body.content || '', body.fromFormat, body.toFormat, {
        indent: body.indent || 2
      });
      const validation = validateContent(result.content, result.editorFormat);
      return sendJson(res, 200, { ...result, validation });
    }

    if (method === 'POST' && pathname === '/api/diff') {
      const body = await readJsonBody(req);
      const diff = computeLineDiff(body.original || '', body.modified || '');
      return sendJson(res, 200, diff);
    }

    return sendJson(res, 404, { error: 'API 路径不存在' });
  } catch (err) {
    return sendJson(res, 400, {
      error: err.message || String(err),
      isAuthError: Boolean(err.isAuthError)
    });
  }
}

function serveStatic(res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  rel = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, rel);

  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    const fallback = path.join(PUBLIC_DIR, 'index.html');
    if (fs.existsSync(fallback)) {
      const content = fs.readFileSync(fallback);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(content);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
    return;
  }

  const ext = path.extname(fullPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const content = fs.readFileSync(fullPath);
  res.writeHead(200, { 'Content-Type': contentType });
  res.end(content);
}

function startServer(port) {
  const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    if (parsedUrl.pathname.startsWith('/api/')) {
      const origin = req.headers.origin;
      if (origin && !allowedOrigins.has(origin)) {
        return sendJson(res, 403, { error: '禁止跨源访问本地 API' });
      }
      handleApi(req, res, parsedUrl);
    } else {
      serveStatic(res, parsedUrl.pathname);
    }
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && port < DEFAULT_PORT + 20) {
      startServer(port + 1);
    } else {
      console.error('启动服务失败:', err.message);
      process.exit(1);
    }
  });

  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}`;
    console.log('');
    console.log('  ╔══════════════════════════════════════════════════╗');
    console.log('  ║  SConf Studio — SSH 配置文件安全编辑器已启动     ║');
    console.log(`  ║  访问地址: ${url.padEnd(38)}║`);
    console.log('  ║  按 Ctrl+C 停止服务                              ║');
    console.log('  ╚══════════════════════════════════════════════════╝');
    console.log('');
    openBrowser(url);
  });

  process.on('SIGINT', () => {
    ssh.closeAllSessions();
    server.close(() => process.exit(0));
  });
}

startServer(DEFAULT_PORT);
