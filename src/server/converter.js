const YAML = require('yaml');

/**
 * Parse a .properties string into a nested JS object (Spring Boot compatible).
 * Supports:
 * - `#` and `!` comments
 * - `=` and `:` separators
 * - backslash line continuations
 * - dotted paths: `spring.datasource.url=...`
 * - bracketed literal keys containing dots: `logging.level.[com.example.app]=DEBUG`
 * - array indices: `app.servers[0].host=127.0.0.1` and `app.tags[0]=prod`
 */
function parsePropertiesToObject(content = '') {
  const rawLines = content.replace(/\r\n/g, '\n').split('\n');
  const logicalLines = [];

  // Join backslash-continued lines
  let buffer = '';
  for (const raw of rawLines) {
    const trimmedStart = buffer ? raw.trimStart() : raw;
    if (!buffer) {
      const t = raw.trim();
      if (!t || t.startsWith('#') || t.startsWith('!')) continue;
    }
    // Count trailing backslashes
    let bsCount = 0;
    for (let i = trimmedStart.length - 1; i >= 0 && trimmedStart[i] === '\\'; i--) {
      bsCount++;
    }
    if (bsCount % 2 === 1) {
      buffer += trimmedStart.slice(0, -1);
    } else {
      logicalLines.push(buffer + trimmedStart);
      buffer = '';
    }
  }
  if (buffer) logicalLines.push(buffer);

  const root = {};

  for (const line of logicalLines) {
    // Find first unescaped '=' or ':'
    let sepIdx = -1;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '\\') {
        i++;
        continue;
      }
      if (line[i] === '=' || line[i] === ':') {
        sepIdx = i;
        break;
      }
    }
    if (sepIdx === -1) continue;

    const rawKey = line.slice(0, sepIdx).trim();
    const rawVal = line.slice(sepIdx + 1).trim();
    if (!rawKey) continue;

    const segments = parsePropertyKeySegments(rawKey);
    const value = coercePropertyValue(unescapePropertyValue(rawVal));
    setNestedValue(root, segments, value);
  }

  return root;
}

function parsePropertyKeySegments(key) {
  const segments = [];
  let i = 0;
  let cur = '';

  const flushCur = () => {
    if (cur !== '') {
      segments.push({ type: 'key', value: cur });
      cur = '';
    }
  };

  while (i < key.length) {
    const ch = key[i];
    if (ch === '\\' && i + 1 < key.length) {
      cur += key[i + 1];
      i += 2;
      continue;
    }
    if (ch === '.') {
      flushCur();
      i++;
      continue;
    }
    if (ch === '[') {
      flushCur();
      const close = key.indexOf(']', i + 1);
      if (close === -1) {
        cur += key.slice(i);
        break;
      }
      const inside = key.slice(i + 1, close);
      if (/^\d+$/.test(inside)) {
        segments.push({ type: 'index', value: Number(inside) });
      } else {
        // Spring Boot bracketed literal key, e.g. [com.example.app]
        segments.push({ type: 'key', value: inside });
      }
      i = close + 1;
      continue;
    }
    cur += ch;
    i++;
  }
  flushCur();
  return segments;
}

function setNestedValue(root, segments, value) {
  if (segments.length === 0) return;
  let cur = root;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const isLast = i === segments.length - 1;
    const nextSeg = isLast ? null : segments[i + 1];

    if (isLast) {
      cur[seg.value] = value;
      return;
    }

    const wantArray = nextSeg.type === 'index';
    const existing = cur[seg.value];
    if (existing === undefined || existing === null || typeof existing !== 'object') {
      cur[seg.value] = wantArray ? [] : {};
    } else if (wantArray && !Array.isArray(existing)) {
      cur[seg.value] = [];
    }
    cur = cur[seg.value];
  }
}

function unescapePropertyValue(str) {
  return str.replace(/\\([nrt\\:=]|u[0-9a-fA-F]{4})/g, (_, seq) => {
    if (seq === 'n') return '\n';
    if (seq === 'r') return '\r';
    if (seq === 't') return '\t';
    if (seq === '\\') return '\\';
    if (seq === ':' || seq === '=') return seq;
    if (seq.startsWith('u')) return String.fromCharCode(parseInt(seq.slice(1), 16));
    return seq;
  });
}

function coercePropertyValue(str) {
  if (str === 'true') return true;
  if (str === 'false') return false;
  if (str === 'null') return null;
  // Convert pure numbers (avoid leading-zero strings like "0123" or very large IDs)
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(str) && str.length <= 15) {
    const num = Number(str);
    if (Number.isFinite(num)) return num;
  }
  return str;
}

function escapePropertyValue(val) {
  if (val === null || val === undefined) return '';
  const str = String(val);
  return str
    .replace(/\\/g, '\\\\')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
}

function formatPropertyKeySegment(key) {
  if (key.includes('.') || key.includes('[') || key.includes(']')) {
    return `[${key}]`;
  }
  return key;
}

/**
 * Flatten a JS object/array into .properties lines.
 */
function objectToProperties(obj) {
  const lines = [];

  const visit = (node, prefix) => {
    if (node === null || node === undefined) {
      if (prefix) lines.push(`${prefix}=`);
      return;
    }

    if (Array.isArray(node)) {
      if (node.length === 0) {
        if (prefix) lines.push(`${prefix}=`);
        return;
      }
      node.forEach((item, idx) => {
        const nextPrefix = `${prefix}[${idx}]`;
        visit(item, nextPrefix);
      });
      return;
    }

    if (typeof node === 'object') {
      const keys = Object.keys(node);
      if (keys.length === 0) {
        if (prefix) lines.push(`${prefix}=`);
        return;
      }
      for (const k of keys) {
        const seg = formatPropertyKeySegment(k);
        const nextPrefix = prefix ? `${prefix}.${seg}` : seg;
        visit(node[k], nextPrefix);
      }
      return;
    }

    if (prefix) {
      lines.push(`${prefix}=${escapePropertyValue(node)}`);
    }
  };

  visit(obj, '');
  return lines.join('\n') + (lines.length > 0 ? '\n' : '');
}

function normalizeConvFormat(fmt) {
  const f = String(fmt || '').toLowerCase();
  if (f === 'yml' || f === 'yaml') return 'yaml';
  if (f === 'json') return 'json';
  if (f === 'properties' || f === 'prop' || f === 'ini') return 'properties';
  throw new Error(`不支持的转换格式: ${fmt}`);
}

/**
 * Convert between yaml, json, and properties.
 */
function convertConfig(content = '', fromFormat, toFormat, { indent = 2 } = {}) {
  const from = normalizeConvFormat(fromFormat);
  const to = normalizeConvFormat(toFormat);

  if (from === to) {
    throw new Error('源格式与目标格式相同，无需转换');
  }

  let data;
  if (from === 'yaml') {
    const doc = YAML.parseDocument(content, { uniqueKeys: true, strict: true });
    if (doc.errors && doc.errors.length > 0) {
      throw new Error(`YAML 解析失败，请先修复语法错误：${doc.errors[0].message.split('\n')[0]}`);
    }
    data = doc.toJS();
    if (data === null || data === undefined) data = {};
  } else if (from === 'json') {
    try {
      data = JSON.parse(content);
    } catch (e) {
      throw new Error(`JSON 解析失败，请先修复语法错误：${e.message}`);
    }
  } else if (from === 'properties') {
    data = parsePropertiesToObject(content);
  }

  let output = '';
  let editorFormat = 'text';
  let suggestedExt = '.txt';

  if (to === 'yaml') {
    output = YAML.stringify(data, { indent: Number(indent) || 2, lineWidth: 0 });
    editorFormat = 'yaml';
    suggestedExt = '.yml';
  } else if (to === 'json') {
    output = JSON.stringify(data, null, Number(indent) || 2) + '\n';
    editorFormat = 'json';
    suggestedExt = '.json';
  } else if (to === 'properties') {
    if (typeof data !== 'object' || data === null) {
      throw new Error('顶层必须是对象或数组结构才能转换为 Properties');
    }
    output = objectToProperties(data);
    editorFormat = 'ini';
    suggestedExt = '.properties';
  }

  return {
    content: output,
    from,
    to,
    editorFormat,
    suggestedExt
  };
}

module.exports = {
  convertConfig,
  parsePropertiesToObject,
  objectToProperties
};
