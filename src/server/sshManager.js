const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('ssh2');
const { detectFormat } = require('./validator');

const posix = path.posix;
const BACKUP_DIR_NAME = '.sconf-backups';
const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB safety limit

const CONFIG_DIR = path.join(os.homedir(), '.sconf-studio');
const PROFILES_FILE = path.join(CONFIG_DIR, 'profiles.json');

const sessions = new Map();

let cachedKey = null;
function getLocalSecretKey() {
  if (!cachedKey) {
    const seed = `${os.hostname()}::${os.userInfo().username}::sconf-studio-local-v1`;
    cachedKey = crypto.scryptSync(seed, 'sconf-studio-salt-2026', 32);
  }
  return cachedKey;
}

function encryptSecret(plain) {
  if (!plain) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getLocalSecretKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decryptSecret(payload) {
  if (!payload || typeof payload !== 'string') return '';
  try {
    const [ivHex, tagHex, encHex] = payload.split(':');
    if (!ivHex || !tagHex || !encHex) return '';
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      getLocalSecretKey(),
      Buffer.from(ivHex, 'hex')
    );
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const dec = Buffer.concat([
      decipher.update(Buffer.from(encHex, 'hex')),
      decipher.final()
    ]);
    return dec.toString('utf8');
  } catch {
    return '';
  }
}

function decodeSmartText(buf) {
  if (!buf || buf.length === 0) return '';
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.slice(3).toString('utf8');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buf);
    } catch {
      return buf.toString('utf8');
    }
  }
}

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

/**
 * Parse local ~/.ssh/config to offer 1-click host selection.
 */
function parseLocalSshConfig() {
  const configPath = path.join(os.homedir(), '.ssh', 'config');
  if (!fs.existsSync(configPath)) return [];

  try {
    const content = decodeSmartText(fs.readFileSync(configPath));
    const lines = content.split(/\r?\n/);
    const hosts = [];
    let current = null;

    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const match = line.match(/^(\S+)[\s=]+(.+)$/);
      if (!match) continue;
      const key = match[1].toLowerCase();
      const value = match[2].trim().replace(/^["']|["']$/g, '');

      if (key === 'host') {
        const aliases = value.split(/\s+/).filter((a) => !a.includes('*') && !a.includes('?'));
        if (aliases.length > 0) {
          current = {
            alias: aliases[0],
            host: aliases[0],
            port: 22,
            username: os.userInfo().username,
            privateKeyPath: ''
          };
          hosts.push(current);
        } else {
          current = null;
        }
      } else if (current) {
        if (key === 'hostname') current.host = value;
        else if (key === 'user') current.username = value;
        else if (key === 'port') current.port = Number(value) || 22;
        else if (key === 'identityfile') current.privateKeyPath = value;
      }
    }
    return hosts;
  } catch {
    return [];
  }
}

function loadRawProfiles() {
  try {
    if (!fs.existsSync(PROFILES_FILE)) return [];
    const data = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function toSafeProfile(p) {
  const { encryptedPassword, encryptedPassphrase, ...rest } = p;
  return {
    ...rest,
    hasSavedPassword: Boolean(encryptedPassword),
    hasSavedPassphrase: Boolean(encryptedPassphrase)
  };
}

function loadProfiles() {
  return loadRawProfiles().map(toSafeProfile);
}

function getRawProfileById(id) {
  if (!id) return null;
  return loadRawProfiles().find((p) => p.id === id) || null;
}

function saveProfiles(profiles) {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(PROFILES_FILE, JSON.stringify(profiles, null, 2), {
    encoding: 'utf8',
    mode: 0o600
  });
}

function upsertProfile(profile) {
  const profiles = loadRawProfiles();
  let idx = -1;
  if (profile.id) {
    idx = profiles.findIndex((p) => p.id === profile.id);
  }
  // If no id provided, match by username@host:port to avoid duplicates
  if (idx === -1 && profile.host && profile.username) {
    const port = Number(profile.port) || 22;
    idx = profiles.findIndex(
      (p) =>
        p.host === profile.host &&
        p.username === profile.username &&
        (Number(p.port) || 22) === port
    );
  }

  const prev = idx >= 0 ? profiles[idx] : null;
  const id = (prev && prev.id) || profile.id || crypto.randomBytes(6).toString('hex');

  let encryptedPassword = prev ? prev.encryptedPassword || '' : '';
  if (typeof profile.password === 'string' && profile.password.length > 0) {
    encryptedPassword = encryptSecret(profile.password);
  } else if (profile.clearPassword) {
    encryptedPassword = '';
  }

  let encryptedPassphrase = prev ? prev.encryptedPassphrase || '' : '';
  if (typeof profile.passphrase === 'string' && profile.passphrase.length > 0) {
    encryptedPassphrase = encryptSecret(profile.passphrase);
  }

  const entry = {
    id,
    name: profile.name || (prev && prev.name) || `${profile.username}@${profile.host}`,
    host: profile.host,
    port: Number(profile.port) || 22,
    username: profile.username,
    authType: profile.authType || (prev && prev.authType) || 'password',
    privateKeyPath: profile.privateKeyPath !== undefined ? profile.privateKeyPath : (prev && prev.privateKeyPath) || '',
    defaultPath: profile.defaultPath || (prev && prev.defaultPath) || '~',
    encryptedPassword,
    encryptedPassphrase
  };

  if (idx >= 0) profiles[idx] = entry;
  else profiles.unshift(entry);
  saveProfiles(profiles);
  return toSafeProfile(entry);
}

function clearProfilePassword(id) {
  if (!id) return;
  const profiles = loadRawProfiles();
  const idx = profiles.findIndex((p) => p.id === id);
  if (idx >= 0) {
    profiles[idx].encryptedPassword = '';
    profiles[idx].encryptedPassphrase = '';
    saveProfiles(profiles);
  }
}

function deleteProfile(id) {
  const profiles = loadRawProfiles().filter((p) => p.id !== id);
  saveProfiles(profiles);
  return profiles.map(toSafeProfile);
}

function findDefaultPrivateKey() {
  const candidates = ['id_ed25519', 'id_rsa', 'id_ecdsa'];
  for (const name of candidates) {
    const full = path.join(os.homedir(), '.ssh', name);
    if (fs.existsSync(full)) {
      return full;
    }
  }
  return null;
}

function connectSsh(opts) {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    const savedProfile = opts.profileId ? getRawProfileById(opts.profileId) : null;
    const effectivePassword =
      opts.password && opts.password.length > 0
        ? opts.password
        : savedProfile && savedProfile.encryptedPassword
        ? decryptSecret(savedProfile.encryptedPassword)
        : '';
    const effectivePassphrase =
      opts.passphrase && opts.passphrase.length > 0
        ? opts.passphrase
        : savedProfile && savedProfile.encryptedPassphrase
        ? decryptSecret(savedProfile.encryptedPassphrase)
        : '';
    const effectiveKeyPath =
      opts.privateKeyPath && opts.privateKeyPath.trim()
        ? opts.privateKeyPath.trim()
        : savedProfile && savedProfile.privateKeyPath
        ? savedProfile.privateKeyPath
        : '';

    const connectCfg = {
      host: opts.host,
      port: Number(opts.port) || 22,
      username: opts.username,
      readyTimeout: 15000,
      keepaliveInterval: 20000
    };

    try {
      if (opts.privateKeyContent && opts.privateKeyContent.trim()) {
        connectCfg.privateKey = opts.privateKeyContent;
        if (effectivePassphrase) connectCfg.passphrase = effectivePassphrase;
      } else if (effectiveKeyPath) {
        const resolved = expandHome(effectiveKeyPath);
        if (!fs.existsSync(resolved)) {
          return reject(new Error(`找不到私钥文件: ${resolved}`));
        }
        connectCfg.privateKey = fs.readFileSync(resolved);
        if (effectivePassphrase) connectCfg.passphrase = effectivePassphrase;
      } else if (effectivePassword) {
        connectCfg.password = effectivePassword;
      } else {
        const defaultKey = findDefaultPrivateKey();
        if (defaultKey) {
          connectCfg.privateKey = fs.readFileSync(defaultKey);
          if (effectivePassphrase) connectCfg.passphrase = effectivePassphrase;
        } else {
          const e = new Error('请输入 SSH 密码或选择私钥文件');
          e.isAuthError = true;
          return reject(e);
        }
      }
    } catch (e) {
      return reject(new Error(`读取私钥失败: ${e.message}`));
    }

    let settled = false;
    conn.on('ready', () => {
      conn.sftp((err, sftp) => {
        if (err) {
          conn.end();
          if (!settled) {
            settled = true;
            reject(new Error(`SFTP 初始化失败: ${err.message}`));
          }
          return;
        }
        sftp.realpath('.', (rpErr, homeDir) => {
          const sessionId = crypto.randomBytes(10).toString('hex');
          const resolvedHome = rpErr ? '/' : homeDir;
          sessions.set(sessionId, {
            id: sessionId,
            conn,
            sftp,
            homeDir: resolvedHome,
            host: opts.host,
            port: connectCfg.port,
            username: opts.username
          });
          if (!settled) {
            settled = true;
            resolve({
              sessionId,
              host: opts.host,
              port: connectCfg.port,
              username: opts.username,
              homeDir: resolvedHome
            });
          }
        });
      });
    });

    conn.on('error', (err) => {
      if (!settled) {
        settled = true;
        let msg = err.message || String(err);
        let isAuthError = false;
        if (msg.includes('All configured authentication methods failed')) {
          isAuthError = true;
          if (opts.profileId) {
            clearProfilePassword(opts.profileId);
          }
          msg = '身份认证失败：密码或私钥口令错误，请重新输入';
        } else if (msg.includes('ECONNREFUSED')) {
          msg = `连接被拒绝 (${opts.host}:${connectCfg.port})，请确认 SSH 服务与端口`;
        } else if (msg.includes('Timed out')) {
          msg = `连接超时 (${opts.host}:${connectCfg.port})，请检查网络或防火墙`;
        }
        const outErr = new Error(msg);
        outErr.isAuthError = isAuthError;
        reject(outErr);
      }
    });

    conn.on('close', () => {
      for (const [id, s] of sessions.entries()) {
        if (s.conn === conn) sessions.delete(id);
      }
    });

    conn.connect(connectCfg);
  });
}

function getSession(sessionId) {
  const s = sessions.get(sessionId);
  if (!s) throw new Error('SSH 会话已断开或不存在，请重新连接');
  return s;
}

function disconnectSsh(sessionId) {
  const s = sessions.get(sessionId);
  if (s) {
    try {
      s.conn.end();
    } catch {}
    sessions.delete(sessionId);
  }
}

function resolveRemotePath(session, remotePath) {
  if (!remotePath || remotePath === '~') return session.homeDir;
  if (remotePath.startsWith('~/')) {
    return posix.join(session.homeDir, remotePath.slice(2));
  }
  return posix.normalize(remotePath);
}

function sftpReaddir(sftp, dirPath) {
  return new Promise((resolve, reject) => {
    sftp.readdir(dirPath, (err, list) => (err ? reject(err) : resolve(list)));
  });
}

function sftpStat(sftp, filePath) {
  return new Promise((resolve, reject) => {
    sftp.stat(filePath, (err, stats) => (err ? reject(err) : resolve(stats)));
  });
}

function sftpMkdir(sftp, dirPath) {
  return new Promise((resolve, reject) => {
    sftp.mkdir(dirPath, (err) => (err ? reject(err) : resolve()));
  });
}

function sftpReadFile(sftp, filePath) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const stream = sftp.createReadStream(filePath);
    stream.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_FILE_SIZE) {
        stream.destroy();
        reject(new Error('文件超过 5MB 大小限制，不适合作为配置文件在线编辑'));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(decodeSmartText(Buffer.concat(chunks))));
  });
}

function sftpWriteFile(sftp, filePath, content, mode) {
  return new Promise((resolve, reject) => {
    const opts = { flags: 'w' };
    if (mode) opts.mode = mode;
    const stream = sftp.createWriteStream(filePath, opts);
    stream.on('error', reject);
    stream.on('close', () => resolve());
    stream.end(Buffer.from(content, 'utf8'));
  });
}

async function listDir(sessionId, remotePath) {
  const session = getSession(sessionId);
  const target = resolveRemotePath(session, remotePath);
  const rawList = await sftpReaddir(session.sftp, target);

  const items = rawList
    .filter((entry) => entry.filename !== '.' && entry.filename !== '..')
    .map((entry) => {
      const isDir = entry.attrs.isDirectory();
      const fullPath = posix.join(target, entry.filename);
      const format = isDir ? null : detectFormat(entry.filename);
      return {
        name: entry.filename,
        path: fullPath,
        isDir,
        size: entry.attrs.size,
        mtime: entry.attrs.mtime * 1000,
        format,
        isConfig: !isDir && format !== 'text'
      };
    });

  items.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (a.isConfig !== b.isConfig) return a.isConfig ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    path: target,
    parent: target === '/' ? null : posix.dirname(target),
    items
  };
}

async function readFile(sessionId, remotePath) {
  const session = getSession(sessionId);
  const target = resolveRemotePath(session, remotePath);
  const stats = await sftpStat(session.sftp, target);
  if (stats.size > MAX_FILE_SIZE) {
    throw new Error('文件超过 5MB 大小限制');
  }
  const content = await sftpReadFile(session.sftp, target);
  return {
    path: target,
    name: posix.basename(target),
    format: detectFormat(target),
    size: stats.size,
    mtime: stats.mtime * 1000,
    content
  };
}

function makeTimestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

async function ensureBackupDir(sftp, parentDir) {
  const backupDir = posix.join(parentDir, BACKUP_DIR_NAME);
  try {
    await sftpStat(sftp, backupDir);
  } catch {
    await sftpMkdir(sftp, backupDir);
  }
  return backupDir;
}

async function writeFile(sessionId, remotePath, content, { backup = true } = {}) {
  const session = getSession(sessionId);
  const target = resolveRemotePath(session, remotePath);
  let originalMode = null;
  let backupPath = null;

  try {
    const stats = await sftpStat(session.sftp, target);
    originalMode = stats.mode & 0o777;
    if (backup) {
      const oldContent = await sftpReadFile(session.sftp, target);
      if (oldContent !== content) {
        const parentDir = posix.dirname(target);
        const backupDir = await ensureBackupDir(session.sftp, parentDir);
        const base = posix.basename(target);
        backupPath = posix.join(backupDir, `${base}.${makeTimestamp()}.bak`);
        await sftpWriteFile(session.sftp, backupPath, oldContent);
      }
    }
  } catch {
    // File might be new or backup dir not writable; if backup fails because of permissions, still throw clearly
  }

  await sftpWriteFile(session.sftp, target, content, originalMode);
  const newStats = await sftpStat(session.sftp, target);
  return {
    path: target,
    size: newStats.size,
    mtime: newStats.mtime * 1000,
    backupPath
  };
}

async function createFile(sessionId, remotePath, content = '') {
  const session = getSession(sessionId);
  const target = resolveRemotePath(session, remotePath);
  await sftpWriteFile(session.sftp, target, content);
  return {
    path: target,
    name: posix.basename(target),
    format: detectFormat(target),
    content
  };
}

async function listBackups(sessionId, remotePath) {
  const session = getSession(sessionId);
  const target = resolveRemotePath(session, remotePath);
  const parentDir = posix.dirname(target);
  const base = posix.basename(target);
  const backupDir = posix.join(parentDir, BACKUP_DIR_NAME);

  try {
    const entries = await sftpReaddir(session.sftp, backupDir);
    const prefix = `${base}.`;
    const backups = entries
      .filter((e) => e.filename.startsWith(prefix) && e.filename.endsWith('.bak'))
      .map((e) => ({
        name: e.filename,
        path: posix.join(backupDir, e.filename),
        size: e.attrs.size,
        mtime: e.attrs.mtime * 1000
      }))
      .sort((a, b) => b.mtime - a.mtime);
    return backups;
  } catch {
    return [];
  }
}

async function restoreBackup(sessionId, remotePath, backupPath) {
  const session = getSession(sessionId);
  const backupContent = await sftpReadFile(session.sftp, backupPath);
  const res = await writeFile(sessionId, remotePath, backupContent, { backup: true });
  return {
    ...res,
    content: backupContent
  };
}

function closeAllSessions() {
  for (const id of Array.from(sessions.keys())) {
    disconnectSsh(id);
  }
}

module.exports = {
  parseLocalSshConfig,
  loadProfiles,
  upsertProfile,
  clearProfilePassword,
  deleteProfile,
  connectSsh,
  disconnectSsh,
  listDir,
  readFile,
  writeFile,
  createFile,
  listBackups,
  restoreBackup,
  closeAllSessions
};
