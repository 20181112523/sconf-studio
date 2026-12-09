const YAML = require('yaml');
const TOML = require('smol-toml');
const path = require('path');

/**
 * Detect config format from filename or path.
 */
function detectFormat(filePath = '') {
  const base = path.basename(filePath).toLowerCase();
  if (!base) return 'yaml';

  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) {
    return 'env';
  }
  const ext = path.extname(base);
  if (ext === '.yml' || ext === '.yaml') return 'yaml';
  if (ext === '.json') return 'json';
  if (ext === '.toml') return 'toml';
  if (ext === '.ini' || ext === '.properties' || ext === '.cfg') return 'ini';
  if (ext === '.conf' || base === 'nginx.conf' || base.endsWith('.nginx')) return 'conf';
  return 'text';
}

function indexToLineCol(content, index) {
  let line = 1;
  let col = 1;
  for (let i = 0; i < index && i < content.length; i++) {
    if (content[i] === '\n') {
      line++;
      col = 1;
    } else {
      col++;
    }
  }
  return { line, col };
}

/**
 * Unescape double-quoted .env / string value.
 */
function unescapeDoubleQuoted(str) {
  return str.replace(/\\(["\\/bfnrt])/g, (_, ch) => {
    switch (ch) {
      case '"': return '"';
      case '\\': return '\\';
      case '/': return '/';
      case 'b': return '\b';
      case 'f': return '\f';
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      default: return ch;
    }
  });
}

/**
 * Decide whether a string value is intended to be JSON (avoiding false positives on
 * template placeholders like {id}, ${VAR}, or regex/globs like [a-z]).
 */
function looksLikeJson(value, keyHint = '') {
  const v = value.trim();
  if (!v) return false;
  const keyLower = String(keyHint || '').toLowerCase();
  const explicitJsonKey =
    keyLower.endsWith('.json') ||
    keyLower.endsWith('_json') ||
    keyLower.endsWith('json') ||
    keyLower.includes('json_');

  if (explicitJsonKey && (v.startsWith('{') || v.startsWith('['))) {
    return true;
  }

  // Object-like: starts with '{' and contains ':' or '"' (rules out '{id}' or '${VAR}')
  if (v.startsWith('{') && (v.includes(':') || v.includes('"'))) {
    return true;
  }

  // Array-like: starts with '[' and looks like JSON array (contains '"', '{', '[', ',' or ends with ']' with json literals)
  if (
    v.startsWith('[') &&
    (v.includes('"') || v.includes('{') || v.includes('[') || /^\[[\d\s,.\-+truefalsenull]*\]$/i.test(v))
  ) {
    // Exclude simple regex char classes like [0-9] or [a-z]
    if (/^\[[a-z0-9\-_]+\]$/i.test(v)) return false;
    return true;
  }

  return false;
}

const URL_SCHEMES = /^(https?|postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqps?|wss?|ftp|sftp):\/\//i;

/**
 * Validate composite/nested value (JSON, URL/DSN, ${VAR} interpolation, port range).
 */
function validateCompositeValue(value, { key = '', baseLine = 1, col = 1, depth = 0 } = {}) {
  const errors = [];
  if (depth > 2 || typeof value !== 'string') return errors;

  const trimmed = value.trim();
  if (!trimmed) return errors;

  // 1. Check unclosed ${...} variable interpolation
  let idx = 0;
  while ((idx = trimmed.indexOf('${', idx)) !== -1) {
    const closeIdx = trimmed.indexOf('}', idx + 2);
    if (closeIdx === -1) {
      errors.push({
        line: baseLine,
        col,
        endLine: baseLine,
        endCol: col + 2,
        severity: 'error',
        message: `[变量引用] ${key ? `"${key}" 中` : ''}存在未闭合的 "\${...}" 占位符`
      });
      break;
    }
    idx = closeIdx + 1;
  }

  // 2. Nested JSON validation
  if (looksLikeJson(trimmed, key)) {
    try {
      JSON.parse(trimmed);
    } catch (e) {
      const msg = (e.message || String(e)).split('\n')[0];
      let errLine = baseLine;
      const posMatch = msg.match(/position\s+(\d+)/i);
      const lcMatch = msg.match(/line\s+(\d+)\s+column\s+(\d+)/i);
      if (lcMatch) {
        errLine = baseLine + Number(lcMatch[1]) - 1;
      } else if (posMatch) {
        const lc = indexToLineCol(trimmed, Number(posMatch[1]));
        errLine = baseLine + lc.line - 1;
      }
      errors.push({
        line: errLine,
        col,
        endLine: errLine,
        endCol: col + 1,
        severity: 'error',
        message: `[嵌套 JSON 错误] ${key ? `变量 "${key}" 的 JSON 值无效` : 'JSON 值无效'}: ${msg}`
      });
    }
    return errors;
  }

  // 3. URL / DSN validation (supporting ${VAR} placeholders safely)
  if (URL_SCHEMES.test(trimmed)) {
    const sanitized = trimmed.replace(/\$\{[^}]+\}/g, 'placeholder').replace(/\$[A-Za-z_][A-Za-z0-9_]*/g, 'placeholder');
    if (/\s/.test(sanitized)) {
      errors.push({
        line: baseLine,
        col,
        endLine: baseLine,
        endCol: col + 1,
        severity: 'error',
        message: `[URL/DSN 格式错误] ${key ? `"${key}" ` : ''}连接地址包含未转义的空格`
      });
    } else {
      try {
        const u = new URL(sanitized);
        if (u.port) {
          const p = Number(u.port);
          if (!Number.isInteger(p) || p < 1 || p > 65535) {
            errors.push({
              line: baseLine,
              col,
              endLine: baseLine,
              endCol: col + 1,
              severity: 'error',
              message: `[URL/DSN 端口错误] ${key ? `"${key}" ` : ''}端口号 "${u.port}" 超出有效范围 (1-65535)`
            });
          }
        }
      } catch {
        errors.push({
          line: baseLine,
          col,
          endLine: baseLine,
          endCol: col + 1,
          severity: 'error',
          message: `[URL/DSN 格式错误] ${key ? `"${key}" ` : ''}不是有效的 URL 或数据库连接串`
        });
      }
    }
    return errors;
  }

  // 4. Port field sanity check (e.g. APP_PORT, REDIS_PORT)
  if (/(^|_)port$/i.test(key) && !trimmed.includes('$')) {
    if (!/^\d+$/.test(trimmed)) {
      errors.push({
        line: baseLine,
        col,
        endLine: baseLine,
        endCol: col + 1,
        severity: 'warning',
        message: `[端口建议] "${key}" 看起来是端口配置，但值 "${trimmed}" 不是纯数字`
      });
    } else {
      const p = Number(trimmed);
      if (p < 1 || p > 65535) {
        errors.push({
          line: baseLine,
          col,
          endLine: baseLine,
          endCol: col + 1,
          severity: 'error',
          message: `[端口越界] "${key}" 的端口号 ${p} 超出有效范围 (1-65535)`
        });
      }
    }
  }

  return errors;
}

/**
 * Parse .env content into structured entries supporting single-line and multi-line quotes,
 * inline comments, and nested JSON values.
 */
function parseEnvEntries(content) {
  const lines = content.split(/\r?\n/);
  const entries = [];
  let i = 0;

  while (i < lines.length) {
    const startLine = i + 1;
    const raw = lines[i];
    const trimmed = raw.trim();

    if (!trimmed) {
      entries.push({ type: 'blank', startLine, endLine: startLine, raw });
      i++;
      continue;
    }

    if (trimmed.startsWith('#')) {
      entries.push({ type: 'comment', startLine, endLine: startLine, raw });
      i++;
      continue;
    }

    let prefix = '';
    let work = trimmed;
    if (work.startsWith('export ')) {
      prefix = 'export ';
      work = work.slice(7).trim();
    }

    const eqIdx = work.indexOf('=');
    if (eqIdx === -1) {
      entries.push({
        type: 'invalid',
        startLine,
        endLine: startLine,
        raw,
        reason: 'missing_eq'
      });
      i++;
      continue;
    }

    const rawKey = work.slice(0, eqIdx);
    const key = rawKey.trim();
    const rawValAfterEq = work.slice(eqIdx + 1);
    const valTrimStart = rawValAfterEq.trimStart();

    if (valTrimStart.startsWith('"') || valTrimStart.startsWith("'")) {
      const quote = valTrimStart[0];
      const collected = [];
      let curLineStr = valTrimStart.slice(1);
      let lineIdx = i;
      let closed = false;
      let trailing = '';

      while (lineIdx < lines.length) {
        let closePos = -1;
        for (let c = 0; c < curLineStr.length; c++) {
          if (quote === '"' && curLineStr[c] === '\\') {
            c++;
            continue;
          }
          if (curLineStr[c] === quote) {
            closePos = c;
            break;
          }
        }

        if (closePos !== -1) {
          collected.push(curLineStr.slice(0, closePos));
          trailing = curLineStr.slice(closePos + 1).trim();
          closed = true;
          break;
        } else {
          collected.push(curLineStr);
          lineIdx++;
          if (lineIdx < lines.length) {
            curLineStr = lines[lineIdx];
          }
        }
      }

      const rawInner = collected.join('\n');
      const decodedValue = quote === '"' ? unescapeDoubleQuoted(rawInner) : rawInner;
      const endLine = closed ? lineIdx + 1 : startLine;

      entries.push({
        type: 'pair',
        startLine,
        endLine,
        rawLines: lines.slice(i, closed ? lineIdx + 1 : i + 1),
        prefix,
        rawKey,
        key,
        rawValAfterEq,
        quote,
        rawInner,
        value: decodedValue,
        closed,
        trailing
      });

      i = closed ? lineIdx + 1 : i + 1;
      continue;
    }

    // Unquoted value: strip inline comment only if preceded by whitespace (e.g. `FOO=bar # comment`)
    // Keep `#` when it is part of the value (e.g. `COLOR=#ff0000`) or inside JSON
    let valPart = rawValAfterEq.trim();
    let inlineComment = '';
    const isUnquotedJson = valPart.startsWith('{') || valPart.startsWith('[');
    if (!isUnquotedJson) {
      const commentMatch = valPart.match(/\s+(#.*)$/);
      if (commentMatch) {
        inlineComment = commentMatch[1];
        valPart = valPart.slice(0, commentMatch.index).trimEnd();
      }
    }

    entries.push({
      type: 'pair',
      startLine,
      endLine: startLine,
      rawLines: [raw],
      prefix,
      rawKey,
      key,
      rawValAfterEq,
      quote: null,
      rawInner: valPart,
      value: valPart,
      closed: true,
      trailing: inlineComment
    });
    i++;
  }

  return entries;
}

function validateEnv(content, depth = 0) {
  const errors = [];
  const entries = parseEnvEntries(content);
  const seenKeys = new Map();

  for (const entry of entries) {
    if (entry.type === 'blank' || entry.type === 'comment') continue;

    if (entry.type === 'invalid') {
      errors.push({
        line: entry.startLine,
        col: 1,
        endLine: entry.startLine,
        endCol: entry.raw.length + 1,
        severity: 'error',
        message: '缺少 "=" 赋值符号，.env 格式应为 KEY=VALUE'
      });
      continue;
    }

    const { startLine, key, rawKey, rawValAfterEq, quote, value, closed, trailing, rawLines } = entry;
    const firstRaw = rawLines[0] || '';
    const eqCol = Math.max(1, firstRaw.indexOf('=') + 1);

    if (!key) {
      errors.push({
        line: startLine,
        col: 1,
        endLine: startLine,
        endCol: eqCol + 1,
        severity: 'error',
        message: '环境变量名（KEY）不能为空'
      });
      continue;
    }

    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) {
      errors.push({
        line: startLine,
        col: 1,
        endLine: startLine,
        endCol: key.length + 1,
        severity: 'warning',
        message: `变量名 "${key}" 不符合常见规范（建议仅使用字母、数字和下划线，且不以数字开头）`
      });
    }

    if (rawKey !== key || (rawValAfterEq.startsWith(' ') && rawValAfterEq.trim().length > 0)) {
      errors.push({
        line: startLine,
        col: eqCol,
        endLine: startLine,
        endCol: eqCol + 1,
        severity: 'warning',
        message: '"=" 两侧存在多余空格，部分解析器或 Shell 会将其视为值的一部分或报错'
      });
    }

    if (seenKeys.has(key)) {
      errors.push({
        line: startLine,
        col: 1,
        endLine: startLine,
        endCol: key.length + 1,
        severity: 'warning',
        message: `重复的变量名 "${key}"（首次定义在第 ${seenKeys.get(key)} 行）`
      });
    } else {
      seenKeys.set(key, startLine);
    }

    if (quote && !closed) {
      errors.push({
        line: startLine,
        col: eqCol + 1,
        endLine: startLine,
        endCol: firstRaw.length + 1,
        severity: 'error',
        message: `${quote === '"' ? '双引号' : '单引号'}未闭合（${key}）`
      });
      continue;
    }

    if (quote && trailing && !trailing.startsWith('#')) {
      errors.push({
        line: entry.endLine,
        col: 1,
        endLine: entry.endLine,
        endCol: (rawLines[rawLines.length - 1] || '').length + 1,
        severity: 'error',
        message: `闭合引号后存在非法内容: "${trailing}"`
      });
    }

    if (!quote && /\s/.test(value)) {
      if (looksLikeJson(value, key)) {
        errors.push({
          line: startLine,
          col: eqCol + 1,
          endLine: startLine,
          endCol: firstRaw.length + 1,
          severity: 'warning',
          message: `变量 "${key}" 的 JSON 值包含空格且未加引号，建议用单引号 '...' 包裹以防 Shell/dotenv 截断`
        });
      } else {
        errors.push({
          line: startLine,
          col: eqCol + 1,
          endLine: startLine,
          endCol: firstRaw.length + 1,
          severity: 'warning',
          message: `未加引号的值包含空格（${key}），建议用引号包裹`
        });
      }
    }

    // Validate nested/composite value (JSON, URL/DSN, ${VAR}, port, etc.)
    const nested = validateCompositeValue(value, {
      key,
      baseLine: startLine,
      col: eqCol + 1,
      depth
    });
    errors.push(...nested);
  }

  return errors;
}

/**
 * Validate YAML + embedded configs inside YAML (e.g. K8s ConfigMap data blocks,
 * docker-compose environment KEY=VALUE entries, and embedded JSON strings).
 */
function validateYaml(content, depth = 0) {
  const errors = [];
  const lines = content.split(/\r?\n/);
  const lineCounter = new YAML.LineCounter();

  // Check for leading tab indentation
  lines.forEach((line, idx) => {
    const match = line.match(/^ *\t/);
    if (match) {
      errors.push({
        line: idx + 1,
        col: match[0].length,
        endLine: idx + 1,
        endCol: match[0].length + 1,
        severity: 'error',
        message: 'YAML 缩进不能使用 Tab 制表符，请改用空格（Spaces）'
      });
    }
  });

  try {
    const doc = YAML.parseDocument(content, {
      uniqueKeys: true,
      strict: true,
      prettyErrors: true,
      lineCounter
    });

    for (const err of doc.errors || []) {
      const start = err.linePos && err.linePos[0] ? err.linePos[0] : { line: 1, col: 1 };
      const end = err.linePos && err.linePos[1] ? err.linePos[1] : { line: start.line, col: start.col + 1 };
      errors.push({
        line: start.line,
        col: start.col,
        endLine: end.line,
        endCol: end.col,
        severity: 'error',
        message: err.message.split('\n')[0]
      });
    }

    for (const warn of doc.warnings || []) {
      const start = warn.linePos && warn.linePos[0] ? warn.linePos[0] : { line: 1, col: 1 };
      const end = warn.linePos && warn.linePos[1] ? warn.linePos[1] : { line: start.line, col: start.col + 1 };
      errors.push({
        line: start.line,
        col: start.col,
        endLine: end.line,
        endCol: end.col,
        severity: 'warning',
        message: warn.message.split('\n')[0]
      });
    }

    // Recursively inspect embedded configs inside YAML string values (only if YAML itself parsed cleanly)
    if (depth < 2 && (!doc.errors || doc.errors.length === 0) && doc.contents) {
      YAML.visit(doc, {
        Pair(_, pair) {
          if (!pair.key || !pair.value) return;
          const keyName = String(pair.key.value ?? '');

          // Catch classic YAML pitfall: unquoted `- APP_CFG={"a": 1}` gets misparsed as a YAML map key `APP_CFG={"a"`
          if (keyName.includes('=') && (keyName.includes('{') || keyName.includes('['))) {
            const kPos = pair.key.range ? lineCounter.linePos(pair.key.range[0]) : { line: 1, col: 1 };
            errors.push({
              line: kPos.line,
              col: kPos.col,
              endLine: kPos.line,
              endCol: kPos.col + keyName.length,
              severity: 'error',
              message: `[YAML 嵌套引号陷阱] "${keyName}" 疑似未加引号的 JSON 环境变量（因含 ": " 被 YAML 误解析为键名），请用单引号包裹整行`
            });
            return;
          }

          if (!YAML.isScalar(pair.value) || typeof pair.value.value !== 'string') return;
          const strVal = pair.value.value;
          const range = pair.value.range;
          const pos = range ? lineCounter.linePos(range[0]) : { line: 1, col: 1 };
          // For block scalars (| or >), actual content starts on the next line
          const isBlock = pair.value.type === 'BLOCK_LITERAL' || pair.value.type === 'BLOCK_FOLDED';
          const contentStartLine = isBlock ? pos.line + 1 : pos.line;

          const embeddedFmt = detectFormat(keyName);
          if (embeddedFmt !== 'text' && isBlock) {
            // Embedded full config file inside YAML (e.g. K8s ConfigMap `data: { config.json: | ... }`)
            const innerRes = validateContent(strVal, embeddedFmt, depth + 1);
            for (const d of innerRes.diagnostics) {
              errors.push({
                line: contentStartLine + d.line - 1,
                col: d.col,
                endLine: contentStartLine + (d.endLine || d.line) - 1,
                endCol: d.endCol || d.col + 1,
                severity: d.severity,
                message: `[内嵌 ${embeddedFmt.toUpperCase()} (${keyName})] ${d.message}`
              });
            }
          } else {
            // Single/multiline scalar value that may hold JSON, URL, or port
            const nested = validateCompositeValue(strVal, {
              key: keyName,
              baseLine: contentStartLine,
              col: pos.col,
              depth: depth + 1
            });
            errors.push(...nested);
          }
        },
        Seq(_, seq) {
          // Support docker-compose style `environment: [ "KEY=VALUE", "APP_CFG={\"a\":1}" ]`
          for (const item of seq.items || []) {
            if (!YAML.isScalar(item) || typeof item.value !== 'string') continue;
            const val = item.value;
            const eqIdx = val.indexOf('=');
            if (eqIdx > 0) {
              const envKey = val.slice(0, eqIdx).trim();
              const envVal = val.slice(eqIdx + 1).trim();
              if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey) && envVal) {
                const pos = item.range ? lineCounter.linePos(item.range[0]) : { line: 1, col: 1 };
                const nested = validateCompositeValue(envVal, {
                  key: envKey,
                  baseLine: pos.line,
                  col: pos.col,
                  depth: depth + 1
                });
                errors.push(...nested);
              }
            }
          }
        }
      });
    }
  } catch (e) {
    errors.push({
      line: 1,
      col: 1,
      endLine: 1,
      endCol: 2,
      severity: 'error',
      message: e.message || String(e)
    });
  }

  return errors;
}

function validateJson(content, depth = 0) {
  const errors = [];
  if (!content.trim()) {
    return [{
      line: 1, col: 1, endLine: 1, endCol: 1,
      severity: 'warning',
      message: 'JSON 文件为空'
    }];
  }
  try {
    const parsed = JSON.parse(content);
    // Check stringified JSON nested inside JSON fields (e.g. {"payload": "{\"a\":1,}"})
    if (depth < 1 && parsed && typeof parsed === 'object') {
      const checkObj = (obj) => {
        if (Array.isArray(obj)) {
          obj.forEach(checkObj);
        } else if (obj && typeof obj === 'object') {
          for (const [k, v] of Object.entries(obj)) {
            if (typeof v === 'string' && looksLikeJson(v, k)) {
              try {
                JSON.parse(v.trim());
              } catch (e) {
                // Find approximate line of key in content
                const keyIdx = content.indexOf(`"${k}"`);
                const lc = keyIdx >= 0 ? indexToLineCol(content, keyIdx) : { line: 1, col: 1 };
                errors.push({
                  line: lc.line,
                  col: lc.col,
                  endLine: lc.line,
                  endCol: lc.col + k.length + 2,
                  severity: 'error',
                  message: `[嵌套 JSON 错误] 字段 "${k}" 内的字符串不是合法 JSON: ${(e.message || String(e)).split('\n')[0]}`
                });
              }
            } else if (v && typeof v === 'object') {
              checkObj(v);
            }
          }
        }
      };
      checkObj(parsed);
    }
  } catch (e) {
    const msg = e.message || String(e);
    let line = 1;
    let col = 1;
    const posMatch = msg.match(/position\s+(\d+)/i);
    const lcMatch = msg.match(/line\s+(\d+)\s+column\s+(\d+)/i);
    if (lcMatch) {
      line = Number(lcMatch[1]);
      col = Number(lcMatch[2]);
    } else if (posMatch) {
      const lc = indexToLineCol(content, Number(posMatch[1]));
      line = lc.line;
      col = lc.col;
    }
    errors.push({
      line,
      col,
      endLine: line,
      endCol: col + 1,
      severity: 'error',
      message: `JSON 语法错误: ${msg}`
    });
  }
  return errors;
}

function validateToml(content) {
  const errors = [];
  try {
    TOML.parse(content);
  } catch (e) {
    const line = e.line || 1;
    const col = e.column || 1;
    errors.push({
      line,
      col,
      endLine: line,
      endCol: col + 1,
      severity: 'error',
      message: `TOML 语法错误: ${(e.message || String(e)).split('\n')[0]}`
    });
  }
  return errors;
}

function validateIni(content, depth = 0) {
  const errors = [];
  const lines = content.split(/\r?\n/);
  let currentSection = '__root__';
  const seen = new Map();

  lines.forEach((raw, idx) => {
    const lineNum = idx + 1;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) return;

    if (trimmed.startsWith('[')) {
      if (!trimmed.endsWith(']') || trimmed.length < 3) {
        errors.push({
          line: lineNum,
          col: 1,
          endLine: lineNum,
          endCol: raw.length + 1,
          severity: 'error',
          message: 'INI 分节标题未正确闭合，应为 [section]'
        });
      } else {
        currentSection = trimmed.slice(1, -1).trim();
      }
      return;
    }

    const eqIdx = trimmed.indexOf('=');
    const colonIdx = trimmed.indexOf(':');
    const sepIdx = eqIdx !== -1 ? eqIdx : colonIdx;
    if (sepIdx === -1) {
      errors.push({
        line: lineNum,
        col: 1,
        endLine: lineNum,
        endCol: raw.length + 1,
        severity: 'error',
        message: '缺少 "=" 或 ":" 键值分隔符'
      });
      return;
    }

    const key = trimmed.slice(0, sepIdx).trim();
    const val = trimmed.slice(sepIdx + 1).trim();
    if (!key) {
      errors.push({
        line: lineNum,
        col: 1,
        endLine: lineNum,
        endCol: sepIdx + 2,
        severity: 'error',
        message: '配置项键名不能为空'
      });
      return;
    }

    const fullKey = `${currentSection}::${key}`;
    if (seen.has(fullKey)) {
      errors.push({
        line: lineNum,
        col: 1,
        endLine: lineNum,
        endCol: key.length + 1,
        severity: 'warning',
        message: `同一分节内重复键 "${key}"（首次定义在第 ${seen.get(fullKey)} 行）`
      });
    } else {
      seen.set(fullKey, lineNum);
    }

    if (val) {
      const nested = validateCompositeValue(val, { key, baseLine: lineNum, col: sepIdx + 2, depth });
      errors.push(...nested);
    }
  });

  return errors;
}

function validateConf(content) {
  const errors = [];
  const lines = content.split(/\r?\n/);
  const braceStack = [];

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const raw = lines[i];
    let inSingle = false;
    let inDouble = false;
    let codePart = '';

    for (let c = 0; c < raw.length; c++) {
      const ch = raw[c];
      const prev = c > 0 ? raw[c - 1] : '';
      if (!inSingle && !inDouble && ch === '#') break;
      if (ch === "'" && !inDouble && prev !== '\\') {
        inSingle = !inSingle;
      } else if (ch === '"' && !inSingle && prev !== '\\') {
        inDouble = !inDouble;
      } else if (!inSingle && !inDouble) {
        if (ch === '{') {
          braceStack.push({ line: lineNum, col: c + 1 });
        } else if (ch === '}') {
          if (braceStack.length === 0) {
            errors.push({
              line: lineNum,
              col: c + 1,
              endLine: lineNum,
              endCol: c + 2,
              severity: 'error',
              message: '多余的闭合花括号 "}"'
            });
          } else {
            braceStack.pop();
          }
        }
      }
      codePart += ch;
    }

    if (inSingle || inDouble) {
      errors.push({
        line: lineNum,
        col: 1,
        endLine: lineNum,
        endCol: raw.length + 1,
        severity: 'error',
        message: '当前行存在未闭合的引号'
      });
    }

    const trimmed = codePart.trim();
    if (
      trimmed &&
      !trimmed.endsWith('{') &&
      !trimmed.endsWith('}') &&
      !trimmed.endsWith(';') &&
      !trimmed.endsWith('\\')
    ) {
      const nextLine = (lines[i + 1] || '').trim();
      if (!nextLine.startsWith('{')) {
        errors.push({
          line: lineNum,
          col: raw.length,
          endLine: lineNum,
          endCol: raw.length + 1,
          severity: 'warning',
          message: '配置指令可能缺少末尾分号 ";"'
        });
      }
    }
  }

  for (const open of braceStack) {
    errors.push({
      line: open.line,
      col: open.col,
      endLine: open.line,
      endCol: open.col + 1,
      severity: 'error',
      message: '花括号 "{" 未闭合'
    });
  }

  return errors;
}

function validateContent(content, format, depth = 0) {
  const fmt = format || 'text';
  let diagnostics = [];
  switch (fmt) {
    case 'yaml':
      diagnostics = validateYaml(content, depth);
      break;
    case 'env':
      diagnostics = validateEnv(content, depth);
      break;
    case 'json':
      diagnostics = validateJson(content, depth);
      break;
    case 'toml':
      diagnostics = validateToml(content);
      break;
    case 'ini':
      diagnostics = validateIni(content, depth);
      break;
    case 'conf':
      diagnostics = validateConf(content);
      break;
    default:
      diagnostics = [];
  }

  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;

  return {
    valid: errorCount === 0,
    format: fmt,
    errorCount,
    warningCount,
    diagnostics
  };
}

function sortObjectKeys(val) {
  if (Array.isArray(val)) return val.map(sortObjectKeys);
  if (val && typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      out[k] = sortObjectKeys(val[k]);
    }
    return out;
  }
  return val;
}

function sortYamlNode(node) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node.items)) {
    if (node.items.length > 0 && node.items[0] && 'key' in node.items[0]) {
      node.items.sort((a, b) => {
        const ka = String(a.key && a.key.value !== undefined ? a.key.value : a.key || '');
        const kb = String(b.key && b.key.value !== undefined ? b.key.value : b.key || '');
        return ka.localeCompare(kb);
      });
      for (const pair of node.items) {
        sortYamlNode(pair.value);
      }
    } else {
      for (const item of node.items) {
        sortYamlNode(item);
      }
    }
  }
}

/**
 * Format .env while preserving comments, blank lines, inline comments,
 * multiline quoted values, and cleanly normalizing embedded JSON values.
 */
function formatEnv(content, { indent = 2, sortKeys = false } = {}) {
  const entries = parseEnvEntries(content);
  const result = [];
  let block = [];

  const flushBlock = () => {
    if (block.length === 0) return;
    if (sortKeys) {
      block.sort((a, b) => a.key.localeCompare(b.key));
    }
    for (const item of block) {
      result.push(item.formatted);
    }
    block = [];
  };

  for (const entry of entries) {
    if (entry.type === 'blank') {
      flushBlock();
      result.push('');
      continue;
    }
    if (entry.type === 'comment' || entry.type === 'invalid') {
      flushBlock();
      result.push(entry.raw.trim());
      continue;
    }

    const { prefix, key, quote, rawInner, value, closed, trailing, rawLines } = entry;
    const isMultiline = rawLines.length > 1;

    if (!closed) {
      flushBlock();
      result.push(...rawLines);
      continue;
    }

    if (isMultiline) {
      // If multiline quoted value is valid JSON, pretty-format it cleanly; otherwise preserve intact (e.g. PEM keys)
      let outInner = rawInner;
      if (looksLikeJson(value, key)) {
        try {
          const parsedJson = JSON.parse(value.trim());
          const pretty = JSON.stringify(
            sortKeys ? sortObjectKeys(parsedJson) : parsedJson,
            null,
            indent
          );
          outInner =
            quote === '"'
              ? pretty.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
              : pretty;
        } catch {
          outInner = rawInner;
        }
      }
      let formatted = `${prefix}${key}=${quote}${outInner}${quote}`;
      if (trailing) formatted += ` ${trailing}`;
      block.push({ key, formatted });
      continue;
    }

    // Single-line entry: if it's valid embedded JSON, compact it cleanly!
    let formattedVal = '';
    if (looksLikeJson(value, key)) {
      try {
        const parsedJson = JSON.parse(value.trim());
        const compactJson = JSON.stringify(sortKeys ? sortObjectKeys(parsedJson) : parsedJson);
        if (quote === '"') {
          formattedVal = `"${compactJson.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
        } else {
          // Prefer single quotes around embedded JSON so spaces/quotes don't break dotenv/Shell
          formattedVal = `'${compactJson}'`;
        }
      } catch {
        formattedVal = quote ? `${quote}${rawInner}${quote}` : rawInner;
      }
    } else {
      formattedVal = quote ? `${quote}${rawInner}${quote}` : rawInner;
    }

    let formatted = `${prefix}${key}=${formattedVal}`;
    if (trailing) formatted += ` ${trailing}`;
    block.push({ key, formatted });
  }
  flushBlock();

  return result.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

function formatIni(content, { sortKeys = false } = {}) {
  const lines = content.split(/\r?\n/);
  const result = [];
  let block = [];

  const flushBlock = () => {
    if (block.length === 0) return;
    if (sortKeys) {
      block.sort((a, b) => a.key.localeCompare(b.key));
    }
    for (const item of block) {
      result.push(item.formatted);
    }
    block = [];
  };

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed.startsWith('[')) {
      flushBlock();
      result.push(trimmed);
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx !== -1) {
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (looksLikeJson(val, key)) {
        try {
          const parsedJson = JSON.parse(val);
          val = JSON.stringify(sortKeys ? sortObjectKeys(parsedJson) : parsedJson);
        } catch {}
      }
      block.push({ key, formatted: `${key} = ${val}` });
    } else {
      flushBlock();
      result.push(trimmed);
    }
  }
  flushBlock();
  return result.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

function formatConf(content, { indent = 2 } = {}) {
  const lines = content.split(/\r?\n/);
  let depth = 0;
  const pad = ' '.repeat(indent);
  const out = [];

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      out.push('');
      continue;
    }
    if (trimmed.startsWith('}')) {
      depth = Math.max(0, depth - 1);
    }
    out.push(pad.repeat(depth) + trimmed);
    if (!trimmed.startsWith('#')) {
      const code = trimmed.split('#')[0];
      const opens = (code.match(/\{/g) || []).length;
      const closes = (code.match(/\}/g) || []).length;
      if (trimmed.startsWith('}')) {
        depth = Math.max(0, depth + opens - Math.max(0, closes - 1));
      } else {
        depth = Math.max(0, depth + opens - closes);
      }
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

function formatNestedStringsInObject(val, { indent = 2, sortKeys = false, allowMultilinePretty = false } = {}, keyHint = '') {
  if (typeof val === 'string') {
    if (looksLikeJson(val, keyHint)) {
      try {
        const parsed = JSON.parse(val.trim());
        const data = sortKeys ? sortObjectKeys(parsed) : parsed;
        if (allowMultilinePretty && val.includes('\n')) {
          return JSON.stringify(data, null, indent);
        }
        return JSON.stringify(data);
      } catch {
        return val;
      }
    }
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) =>
      formatNestedStringsInObject(item, { indent, sortKeys, allowMultilinePretty }, keyHint)
    );
  }
  if (val && typeof val === 'object') {
    const keys = sortKeys ? Object.keys(val).sort() : Object.keys(val);
    const out = {};
    for (const k of keys) {
      out[k] = formatNestedStringsInObject(val[k], { indent, sortKeys, allowMultilinePretty }, k);
    }
    return out;
  }
  return val;
}

function formatEmbeddedYamlValues(doc, { indent = 2, sortKeys = false, depth = 0 } = {}) {
  if (depth >= 2 || !doc || !doc.contents) return;

  YAML.visit(doc, {
    Pair(_, pair) {
      if (!pair.key || !pair.value || !YAML.isScalar(pair.value)) return;
      if (typeof pair.value.value !== 'string') return;

      const keyName = String(pair.key.value ?? '');
      const strVal = pair.value.value;
      const isBlock = pair.value.type === 'BLOCK_LITERAL' || pair.value.type === 'BLOCK_FOLDED';
      const embeddedFmt = detectFormat(keyName);

      if (embeddedFmt !== 'text' && isBlock) {
        try {
          pair.value.value = formatContent(strVal, embeddedFmt, {
            indent,
            sortKeys,
            depth: depth + 1
          });
        } catch {
          // Keep original block if embedded content has syntax error
        }
        return;
      }

      if (looksLikeJson(strVal, keyName)) {
        try {
          const parsed = JSON.parse(strVal.trim());
          const data = sortKeys ? sortObjectKeys(parsed) : parsed;
          pair.value.value = isBlock
            ? JSON.stringify(data, null, indent) + '\n'
            : JSON.stringify(data);
        } catch {}
      }
    },
    Seq(_, seq) {
      for (const item of seq.items || []) {
        if (!YAML.isScalar(item) || typeof item.value !== 'string') continue;
        const val = item.value;
        const eqIdx = val.indexOf('=');
        if (eqIdx > 0) {
          const envKey = val.slice(0, eqIdx).trim();
          const envVal = val.slice(eqIdx + 1).trim();
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey) && looksLikeJson(envVal, envKey)) {
            try {
              const parsed = JSON.parse(envVal);
              const data = sortKeys ? sortObjectKeys(parsed) : parsed;
              item.value = `${envKey}=${JSON.stringify(data)}`;
            } catch {}
          }
        }
      }
    }
  });
}

function formatContent(content, format, options = {}) {
  const indent = Number(options.indent) || 2;
  const sortKeys = Boolean(options.sortKeys);
  const depth = Number(options.depth) || 0;

  if (format === 'yaml') {
    const doc = YAML.parseDocument(content, { uniqueKeys: true, strict: true });
    if (doc.errors && doc.errors.length > 0) {
      throw new Error(`YAML 存在语法错误，请先修复后再格式化：${doc.errors[0].message.split('\n')[0]}`);
    }
    if (sortKeys && doc.contents) {
      sortYamlNode(doc.contents);
    }
    formatEmbeddedYamlValues(doc, { indent, sortKeys, depth });
    return doc.toString({ indent, lineWidth: 0 });
  }

  if (format === 'json') {
    const parsed = JSON.parse(content);
    const data = formatNestedStringsInObject(parsed, {
      indent,
      sortKeys,
      allowMultilinePretty: false
    });
    return JSON.stringify(data, null, indent) + '\n';
  }

  if (format === 'env') {
    return formatEnv(content, { indent, sortKeys });
  }

  if (format === 'toml') {
    const parsed = TOML.parse(content);
    const data = formatNestedStringsInObject(parsed, {
      indent,
      sortKeys,
      allowMultilinePretty: true
    });
    return TOML.stringify(data) + '\n';
  }

  if (format === 'ini') {
    return formatIni(content, { sortKeys });
  }

  if (format === 'conf') {
    return formatConf(content, { indent });
  }

  return content;
}

module.exports = {
  detectFormat,
  validateContent,
  formatContent
};
