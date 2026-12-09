const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const YAML = require('yaml');

const home = os.homedir();

/**
 * On Windows, discover portable/custom-installed SSH client directories from
 * standard HKCU shell caches (MuiCache / AppSwitched / Compatibility Store).
 */
function discoverPortableAppDirsOnWindows() {
  const dirs = {
    mobaxterm: new Set(),
    xshell: new Set(),
    finalshell: new Set(),
    windterm: new Set(),
    tabby: new Set(),
    securecrt: new Set()
  };
  if (process.platform !== 'win32') return dirs;

  const regKeys = [
    'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\Shell\\MuiCache',
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FeatureUsage\\AppSwitched',
    'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\AppCompatFlags\\Compatibility Assistant\\Store'
  ];

  for (const regKey of regKeys) {
    try {
      const outBuf = execFileSync('reg', ['query', regKey], {
        timeout: 2500,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      const out = decodeBuffer(outBuf);
      for (const raw of out.split(/\r?\n/)) {
        const m = raw.match(/([A-Za-z]:\\[^\r\n]+?\.exe)/i);
        if (!m) continue;
        const exePath = m[1].trim();
        const exeName = path.basename(exePath).toLowerCase();
        const exeDir = path.dirname(exePath);
        if (!fs.existsSync(exeDir)) continue;

        if (exeName.includes('mobaxterm')) dirs.mobaxterm.add(exeDir);
        else if (exeName.includes('xshell')) dirs.xshell.add(exeDir);
        else if (exeName.includes('finalshell')) dirs.finalshell.add(exeDir);
        else if (exeName.includes('windterm')) dirs.windterm.add(exeDir);
        else if (exeName === 'tabby.exe') dirs.tabby.add(exeDir);
        else if (exeName.includes('securecrt')) dirs.securecrt.add(exeDir);
      }
    } catch {}
  }

  return dirs;
}

function decodeBuffer(buf) {
  if (!buf || buf.length === 0) return '';
  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.slice(3).toString('utf8');
  }
  // UTF-16LE BOM (common in Xshell .xsh files on Windows)
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.slice(2).toString('utf16le');
  }
  // UTF-16BE BOM
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.alloc(buf.length - 2);
    for (let i = 2; i < buf.length - 1; i += 2) {
      swapped[i - 2] = buf[i + 1];
      swapped[i - 1] = buf[i];
    }
    return swapped.toString('utf16le');
  }
  // Heuristic: lots of NUL bytes in odd positions -> UTF-16LE without BOM
  let nulCount = 0;
  const sampleLen = Math.min(buf.length, 200);
  for (let i = 1; i < sampleLen; i += 2) {
    if (buf[i] === 0) nulCount++;
  }
  if (sampleLen > 10 && nulCount > sampleLen * 0.3) {
    return buf.toString('utf16le');
  }
  // Strict UTF-8 first; if invalid bytes exist (e.g. Chinese Windows ANSI/GBK), fall back to GB18030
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

function safeReadText(filePath) {
  try {
    return decodeBuffer(fs.readFileSync(filePath));
  } catch {
    return '';
  }
}

function walkFiles(dir, extFilter, maxDepth = 4, depth = 0, out = []) {
  if (depth > maxDepth || !fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      walkFiles(full, extFilter, maxDepth, depth + 1, out);
    } else if (!extFilter || extFilter(e.name, full)) {
      out.push(full);
    }
  }
  return out;
}

function parseOpenSshConfigFile(configPath, sourceName = 'OpenSSH') {
  const results = [];
  if (!configPath || !fs.existsSync(configPath)) return results;
  const content = safeReadText(configPath);
  const lines = content.split(/\r?\n/);
  let current = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(\S+)[\s=]+(.+)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim().replace(/^["']|["']$/g, '');

    if (key === 'host') {
      const aliases = val.split(/\s+/).filter((a) => !a.includes('*') && !a.includes('?'));
      if (aliases.length > 0) {
        current = {
          source: sourceName,
          name: aliases[0],
          host: aliases[0],
          port: 22,
          username: os.userInfo().username,
          privateKeyPath: ''
        };
        results.push(current);
      } else {
        current = null;
      }
    } else if (current) {
      if (key === 'hostname') current.host = val;
      else if (key === 'user') current.username = val;
      else if (key === 'port') current.port = Number(val) || 22;
      else if (key === 'identityfile') current.privateKeyPath = val;
    }
  }
  return results.filter((r) => r.host);
}

/**
 * 1. OpenSSH & VS Code Remote-SSH
 */
function detectOpenSshAndVSCode() {
  const found = [];
  const defaultCfg = path.join(home, '.ssh', 'config');
  found.push(...parseOpenSshConfigFile(defaultCfg, 'OpenSSH'));

  // Check VS Code settings.json for custom remote.SSH.configFile
  const vscodeSettingsPaths = [
    path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Code', 'User', 'settings.json'),
    path.join(home, 'Library', 'Application Support', 'Code', 'User', 'settings.json'),
    path.join(home, '.config', 'Code', 'User', 'settings.json')
  ];
  for (const sp of vscodeSettingsPaths) {
    if (!fs.existsSync(sp)) continue;
    try {
      const text = safeReadText(sp);
      const m = text.match(/"remote\.SSH\.configFile"\s*:\s*"([^"]+)"/);
      if (m && m[1]) {
        const customCfg = m[1].replace(/\\\\/g, '\\').replace(/^~(?=[/\\])/, home);
        if (path.resolve(customCfg) !== path.resolve(defaultCfg)) {
          found.push(...parseOpenSshConfigFile(customCfg, 'VS Code SSH'));
        }
      }
    } catch {}
  }
  return found;
}

/**
 * 2. Xshell (.xsh INI sessions)
 */
function detectXshell(customDirs = []) {
  const results = [];
  const docs = path.join(home, 'Documents');
  const candidateDirs = [...customDirs];

  // NetSarang Computer/6|7|8/Xshell/Sessions
  const nsComp = path.join(docs, 'NetSarang Computer');
  if (fs.existsSync(nsComp)) {
    try {
      for (const ver of fs.readdirSync(nsComp)) {
        candidateDirs.push(path.join(nsComp, ver, 'Xshell', 'Sessions'));
      }
    } catch {}
  }
  candidateDirs.push(path.join(docs, 'NetSarang', 'Xshell', 'Sessions'));

  for (const dir of candidateDirs) {
    const files = walkFiles(dir, (name) => name.toLowerCase().endsWith('.xsh'));
    for (const f of files) {
      const content = safeReadText(f);
      let section = '';
      let host = '';
      let port = 22;
      let username = '';
      let protocol = 'SSH';

      for (const raw of content.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith('[') && line.endsWith(']')) {
          section = line.slice(1, -1).toUpperCase();
          continue;
        }
        const eq = line.indexOf('=');
        if (eq === -1) continue;
        const k = line.slice(0, eq).trim().toLowerCase();
        const v = line.slice(eq + 1).trim();
        if (section === 'CONNECTION') {
          if (k === 'host') host = v;
          else if (k === 'port') port = Number(v) || 22;
          else if (k === 'protocol') protocol = v.toUpperCase();
        } else if (section === 'CONNECTION:AUTHENTICATION') {
          if (k === 'username') username = v;
        }
      }

      if (host && (!protocol || protocol.includes('SSH'))) {
        const rel = path.relative(dir, f).replace(/\.xsh$/i, '').replace(/\\/g, '/');
        results.push({
          source: 'Xshell',
          name: rel || host,
          host,
          port,
          username: username || 'root',
          privateKeyPath: ''
        });
      }
    }
  }
  return results;
}

/**
 * 3. FinalShell (*_connect_config.json)
 */
function detectFinalShell(customDirs = []) {
  const results = [];
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const candidateDirs = [
    ...customDirs,
    path.join(localAppData, 'finalshell', 'conn'),
    path.join(home, 'finalshell', 'conn'),
    path.join(home, 'Library', 'FinalShell', 'conn'),
    path.join(home, '.finalshell', 'conn')
  ];

  for (const dir of candidateDirs) {
    const files = walkFiles(dir, (name) => name.endsWith('_connect_config.json'));
    for (const f of files) {
      try {
        const data = JSON.parse(safeReadText(f));
        if (data && data.host) {
          results.push({
            source: 'FinalShell',
            name: data.name || data.host,
            host: String(data.host).trim(),
            port: Number(data.port) || 22,
            username: data.user_name || data.username || 'root',
            privateKeyPath: ''
          });
        }
      } catch {}
    }
  }
  return results;
}

/**
 * 4. MobaXterm (MobaXterm.ini)
 */
function detectMobaXterm(customFiles = []) {
  const results = [];
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const candidateFiles = Array.from(
    new Set([
      ...customFiles,
      path.join(home, 'Documents', 'MobaXterm', 'MobaXterm.ini'),
      path.join(appData, 'MobaXterm', 'MobaXterm.ini')
    ])
  );

  for (const file of candidateFiles) {
    if (!fs.existsSync(file)) continue;
    const content = safeReadText(file);
    let inBookmarks = false;
    let subRep = '';
    for (const raw of content.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith('[') && line.endsWith(']')) {
        inBookmarks = line.toLowerCase().startsWith('[bookmarks');
        subRep = '';
        continue;
      }
      if (!inBookmarks) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim();
      if (key === 'SubRep') {
        subRep = val.replace(/\\+/g, '/').replace(/^\/|\/$/g, '');
        continue;
      }
      if (key === 'ImgNum') continue;
      // MobaXterm SSH session format: #<iconId>#0%host%port%username%... (protocol 0 = SSH)
      const sshMatch = val.match(/^#\d+#0%([^%]+)%(\d*)%([^%]*)%/);
      if (sshMatch && sshMatch[1]) {
        const displayName = subRep ? `${subRep}/${key}` : key;
        results.push({
          source: 'MobaXterm',
          name: displayName || sshMatch[1],
          host: sshMatch[1].trim(),
          port: Number(sshMatch[2]) || 22,
          username: (sshMatch[3] || '').trim() || 'root',
          privateKeyPath: ''
        });
      }
    }
  }
  return results;
}

/**
 * 5. Tabby (config.yaml)
 */
function detectTabby(customFiles = []) {
  const results = [];
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const candidateFiles = [
    ...customFiles,
    path.join(appData, 'tabby', 'config.yaml'),
    path.join(home, 'Library', 'Application Support', 'tabby', 'config.yaml'),
    path.join(home, '.config', 'tabby', 'config.yaml')
  ];

  for (const file of candidateFiles) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = YAML.parse(safeReadText(file));
      const profiles = Array.isArray(parsed && parsed.profiles) ? parsed.profiles : [];
      for (const p of profiles) {
        if (p && p.type === 'ssh' && p.options && p.options.host) {
          const pk = Array.isArray(p.options.privateKeys) && p.options.privateKeys[0] ? String(p.options.privateKeys[0]) : '';
          results.push({
            source: 'Tabby',
            name: p.name || p.options.host,
            host: String(p.options.host).trim(),
            port: Number(p.options.port) || 22,
            username: p.options.user || 'root',
            privateKeyPath: pk
          });
        }
      }
    } catch {}
  }
  return results;
}

/**
 * 6. SecureCRT (Sessions/*.ini)
 */
function detectSecureCRT(customDirs = []) {
  const results = [];
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const candidateDirs = [
    ...customDirs,
    path.join(appData, 'VanDyke', 'Config', 'Sessions'),
    path.join(home, 'Library', 'Application Support', 'VanDyke', 'SecureCRT', 'Config', 'Sessions'),
    path.join(home, '.vandyke', 'SecureCRT', 'Config', 'Sessions')
  ];

  for (const dir of candidateDirs) {
    const files = walkFiles(dir, (name) => name.toLowerCase().endsWith('.ini') && name.toLowerCase() !== '__folderdata__.ini');
    for (const f of files) {
      const content = safeReadText(f);
      let host = '';
      let port = 22;
      let username = '';
      for (const raw of content.split(/\r?\n/)) {
        const hostM = raw.match(/^S:"Hostname"=(.+)$/i);
        if (hostM) host = hostM[1].trim();
        const userM = raw.match(/^S:"Username"=(.+)$/i);
        if (userM) username = userM[1].trim();
        const portM = raw.match(/^D:"\[SSH2\] Port"=([0-9a-fA-F]+)$/i);
        if (portM) port = parseInt(portM[1], 16) || 22;
      }
      if (host) {
        const rel = path.relative(dir, f).replace(/\.ini$/i, '').replace(/\\/g, '/');
        results.push({
          source: 'SecureCRT',
          name: rel || host,
          host,
          port,
          username: username || 'root',
          privateKeyPath: ''
        });
      }
    }
  }
  return results;
}

/**
 * 7. WindTerm (user.sessions)
 */
function detectWindTerm(customFiles = []) {
  const results = [];
  const candidateFiles = [...customFiles];
  const windRoot = path.join(home, '.wind', 'profiles');
  if (fs.existsSync(windRoot)) {
    try {
      for (const p of fs.readdirSync(windRoot)) {
        candidateFiles.push(path.join(windRoot, p, 'terminal', 'sessions', 'user.sessions'));
      }
    } catch {}
  }

  for (const file of candidateFiles) {
    if (!fs.existsSync(file)) continue;
    try {
      const arr = JSON.parse(safeReadText(file));
      if (!Array.isArray(arr)) continue;
      for (const item of arr) {
        if (!item || !item['session.target']) continue;
        const proto = String(item['session.protocol'] || 'SSH').toUpperCase();
        if (!proto.includes('SSH')) continue;
        let host = String(item['session.target']).trim();
        let username = 'root';
        if (host.includes('@')) {
          const parts = host.split('@');
          username = parts[0] || 'root';
          host = parts.slice(1).join('@');
        }
        results.push({
          source: 'WindTerm',
          name: item['session.label'] || host,
          host,
          port: Number(item['session.port']) || 22,
          username,
          privateKeyPath: ''
        });
      }
    } catch {}
  }
  return results;
}

/**
 * 8. PuTTY (Windows Registry or ~/.putty/sessions)
 */
function detectPuTTY() {
  const results = [];
  if (process.platform === 'win32') {
    try {
      const outBuf = execFileSync(
        'reg',
        ['query', 'HKCU\\Software\\SimonTatham\\PuTTY\\Sessions', '/s'],
        { timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }
      );
      const out = decodeBuffer(outBuf);
      let currentName = '';
      let host = '';
      let port = 22;
      let username = '';
      const flush = () => {
        if (host && currentName && currentName !== 'Default Settings') {
          let h = host;
          let u = username;
          if (h.includes('@')) {
            const idx = h.indexOf('@');
            u = u || h.slice(0, idx);
            h = h.slice(idx + 1);
          }
          results.push({
            source: 'PuTTY',
            name: decodeURIComponent(currentName),
            host: h,
            port: port || 22,
            username: u || 'root',
            privateKeyPath: ''
          });
        }
      };

      for (const raw of out.split(/\r?\n/)) {
        const line = raw.trim();
        if (line.startsWith('HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\')) {
          flush();
          currentName = line.slice('HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\'.length);
          host = '';
          port = 22;
          username = '';
        } else if (currentName) {
          const hm = line.match(/^HostName\s+REG_SZ\s+(.+)$/i);
          if (hm) host = hm[1].trim();
          const um = line.match(/^UserName\s+REG_SZ\s+(.+)$/i);
          if (um) username = um[1].trim();
          const pm = line.match(/^PortNumber\s+REG_DWORD\s+0x([0-9a-fA-F]+)$/i);
          if (pm) port = parseInt(pm[1], 16) || 22;
        }
      }
      flush();
    } catch {}
  } else {
    const puttyDir = path.join(home, '.putty', 'sessions');
    if (fs.existsSync(puttyDir)) {
      for (const name of fs.readdirSync(puttyDir)) {
        if (name === 'Default%20Settings') continue;
        const text = safeReadText(path.join(puttyDir, name));
        let host = '';
        let port = 22;
        let username = '';
        for (const raw of text.split(/\r?\n/)) {
          const eq = raw.indexOf('=');
          if (eq === -1) continue;
          const k = raw.slice(0, eq).trim();
          const v = raw.slice(eq + 1).trim();
          if (k === 'HostName') host = v;
          else if (k === 'UserName') username = v;
          else if (k === 'PortNumber') port = Number(v) || 22;
        }
        if (host) {
          results.push({
            source: 'PuTTY',
            name: decodeURIComponent(name),
            host,
            port,
            username: username || 'root',
            privateKeyPath: ''
          });
        }
      }
    }
  }
  return results;
}

/**
 * Scan a user-supplied custom path (file or directory) for portable SSH clients.
 */
function detectCustomPath(customPath) {
  const results = [];
  if (!customPath || !customPath.trim()) return results;
  const resolved = customPath.trim().replace(/^~(?=[/\\]|$)/, home);
  if (!fs.existsSync(resolved)) {
    throw new Error(`找不到指定路径: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    const lower = path.basename(resolved).toLowerCase();
    if (lower.endsWith('.ini')) {
      results.push(...detectMobaXterm([resolved]));
    } else if (lower.endsWith('.yaml') || lower.endsWith('.yml')) {
      results.push(...detectTabby([resolved]));
    } else if (lower.endsWith('.sessions')) {
      results.push(...detectWindTerm([resolved]));
    } else {
      results.push(...parseOpenSshConfigFile(resolved, '自定义配置'));
    }
  } else if (stat.isDirectory()) {
    results.push(...detectXshell([resolved]));
    results.push(...detectFinalShell([resolved]));
    results.push(...detectSecureCRT([resolved]));
    const mobaIni = path.join(resolved, 'MobaXterm.ini');
    if (fs.existsSync(mobaIni)) results.push(...detectMobaXterm([mobaIni]));
    const tabbyYaml = path.join(resolved, 'config.yaml');
    if (fs.existsSync(tabbyYaml)) results.push(...detectTabby([tabbyYaml]));
  }
  return results;
}

function detectAllSshClients({ customPath = '', existingProfiles = [] } = {}) {
  const all = [];
  const sourceStats = [];

  const runDetector = (label, fn) => {
    try {
      const list = fn();
      sourceStats.push({ tool: label, count: list.length });
      all.push(...list);
    } catch {
      sourceStats.push({ tool: label, count: 0 });
    }
  };

  if (customPath && customPath.trim()) {
    const customList = detectCustomPath(customPath);
    sourceStats.push({ tool: '自定义路径', count: customList.length });
    all.push(...customList);
  } else {
    const portable = discoverPortableAppDirsOnWindows();
    const mobaPortableInis = Array.from(portable.mobaxterm).map((d) => path.join(d, 'MobaXterm.ini'));
    const xshellPortableDirs = Array.from(portable.xshell).map((d) => path.join(d, 'Sessions'));
    const finalShellPortableDirs = Array.from(portable.finalshell).map((d) => path.join(d, 'conn'));
    const tabbyPortableFiles = Array.from(portable.tabby).map((d) => path.join(d, 'data', 'config.yaml'));
    const crtPortableDirs = Array.from(portable.securecrt).map((d) => path.join(d, 'Config', 'Sessions'));
    const windPortableFiles = [];
    for (const d of portable.windterm) {
      const profDir = path.join(d, 'profiles');
      if (fs.existsSync(profDir)) {
        try {
          for (const p of fs.readdirSync(profDir)) {
            windPortableFiles.push(path.join(profDir, p, 'terminal', 'sessions', 'user.sessions'));
          }
        } catch {}
      }
    }

    runDetector('OpenSSH / VS Code', detectOpenSshAndVSCode);
    runDetector('Xshell', () => detectXshell(xshellPortableDirs));
    runDetector('FinalShell', () => detectFinalShell(finalShellPortableDirs));
    runDetector('MobaXterm', () => detectMobaXterm(mobaPortableInis));
    runDetector('Tabby', () => detectTabby(tabbyPortableFiles));
    runDetector('SecureCRT', () => detectSecureCRT(crtPortableDirs));
    runDetector('WindTerm', () => detectWindTerm(windPortableFiles));
    runDetector('PuTTY', detectPuTTY);
  }

  // Build lookup of already saved profiles (by username@host:port)
  const existingSet = new Set(
    existingProfiles.map((p) => `${(p.username || '').toLowerCase()}@${(p.host || '').toLowerCase()}:${Number(p.port) || 22}`)
  );

  // Deduplicate candidates by source + username@host:port + name
  const seen = new Set();
  const candidates = [];
  for (const item of all) {
    if (!item.host) continue;
    const key = `${item.username.toLowerCase()}@${item.host.toLowerCase()}:${Number(item.port) || 22}`;
    const dedupKey = `${key}::${item.name}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    candidates.push({
      ...item,
      port: Number(item.port) || 22,
      alreadySaved: existingSet.has(key)
    });
  }

  return {
    sources: sourceStats,
    candidates
  };
}

module.exports = {
  detectAllSshClients
};
