import { spawn } from 'child_process';
import assert from 'assert';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(__dirname, '..', 'dist', 'server.cjs');
const port = 13847;

const proc = spawn(process.execPath, [serverPath, '--no-open'], {
  env: { ...process.env, PORT: String(port) },
  stdio: ['ignore', 'pipe', 'pipe']
});

let stderr = '';
proc.stderr.on('data', (d) => {
  stderr += d.toString();
});

async function post(p, body) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: r.status, data: await r.json() };
}

try {
  let ready = false;
  for (let i = 0; i < 30; i++) {
    try {
      const h = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (h.ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(ready, `Server failed to start. stderr: ${stderr}`);

  const html = await fetch(`http://127.0.0.1:${port}/`);
  const appJs = await fetch(`http://127.0.0.1:${port}/app.js`);
  assert.strictEqual(html.status, 200);
  assert.strictEqual(appJs.status, 200);

  const sshCfg = await (await fetch(`http://127.0.0.1:${port}/api/ssh-config`)).json();
  assert.ok(Array.isArray(sshCfg.sshConfigHosts));
  assert.ok(Array.isArray(sshCfg.profiles));

  // YAML validation (tab + duplicate key) & formatting (preserving comments + sorting)
  const yamlBad = await post('/api/validate', {
    format: 'yaml',
    content: 'a: 1\n\tb: 2\na: 3\n'
  });
  assert.strictEqual(yamlBad.data.valid, false);
  assert.ok(yamlBad.data.errorCount >= 2);

  const yamlFmt = await post('/api/format', {
    format: 'yaml',
    content: '# keep comment\nb: 1\na:   2\n',
    indent: 2,
    sortKeys: true
  });
  assert.strictEqual(yamlFmt.data.validation.valid, true);
  assert.ok(yamlFmt.data.content.includes('# keep comment'));
  assert.ok(yamlFmt.data.content.indexOf('a: 2') < yamlFmt.data.content.indexOf('b: 1'));

  // .env validation & formatting
  const envBad = await post('/api/validate', {
    format: 'env',
    content: 'FOO = bar\nFOO=baz\nBAD_LINE\nQUOTED="unclosed\n'
  });
  assert.strictEqual(envBad.data.valid, false);
  assert.ok(envBad.data.errorCount >= 2);
  assert.ok(envBad.data.warningCount >= 2);

  const envFmt = await post('/api/format', {
    format: 'env',
    content: '# db\nDB_PORT = 5432\nDB_HOST = 127.0.0.1\n',
    sortKeys: true
  });
  assert.strictEqual(envFmt.data.content, '# db\nDB_HOST=127.0.0.1\nDB_PORT=5432\n');

  // JSON validation
  const jsonBad = await post('/api/validate', { format: 'json', content: '{"a": 1,}' });
  assert.strictEqual(jsonBad.data.valid, false);

  // TOML validation
  const tomlOk = await post('/api/validate', { format: 'toml', content: '[server]\nport = 8080\n' });
  assert.strictEqual(tomlOk.data.valid, true);

  // Nginx conf validation (unclosed brace + missing semicolon)
  const confBad = await post('/api/validate', { format: 'conf', content: 'server {\n  listen 80\n' });
  assert.strictEqual(confBad.data.valid, false);
  assert.ok(confBad.data.errorCount >= 1);
  assert.ok(confBad.data.warningCount >= 1);

  // Diff
  const diffRes = await post('/api/diff', { original: 'a=1\nb=2', modified: 'a=1\nb=3\nc=4' });
  assert.strictEqual(diffRes.data.changed, true);
  assert.deepStrictEqual(diffRes.data.stats, { added: 2, removed: 1 });

  // --- Nested / Composite Config Tests ---
  // 1. Valid .env with single-quoted JSON, escaped double-quoted JSON, multiline JSON, URL with ${VAR}, #color
  const envNestedOk = await post('/api/validate', {
    format: 'env',
    content: [
      `APP_CONFIG='{"host":"0.0.0.0","port":8080,"tags":["a","b"]}'`,
      `FIREBASE_CRED="{\\"type\\":\\"service_account\\",\\"id\\":123}"`,
      `MULTI_JSON='{`,
      `  "enabled": true,`,
      `  "retries": 3`,
      `}'`,
      `DATABASE_URL=postgres://user:pass@\${DB_HOST}:5432/mydb`,
      `BRAND_COLOR=#ff00aa`,
      `ROUTE_TEMPLATE=/users/{id}`
    ].join('\n')
  });
  assert.strictEqual(envNestedOk.data.valid, true, JSON.stringify(envNestedOk.data));
  assert.strictEqual(envNestedOk.data.warningCount, 0, JSON.stringify(envNestedOk.data));

  // 2. Invalid nested values inside .env (bad JSON, bad escaped JSON, unclosed ${VAR, port out of range)
  const envNestedBad = await post('/api/validate', {
    format: 'env',
    content: [
      `APP_CONFIG='{"a": 1,}'`,
      `FIREBASE_CRED="{\\"a\\":}"`,
      `BAD_VAR=http://\${HOST/api`,
      `APP_PORT=70000`
    ].join('\n')
  });
  assert.strictEqual(envNestedBad.data.valid, false);
  assert.strictEqual(envNestedBad.data.errorCount, 4, JSON.stringify(envNestedBad.data));

  // 3. Formatting .env with embedded JSON & multiline values
  const envNestedFmt = await post('/api/format', {
    format: 'env',
    content: `APP_CONFIG = {"b": 1, "a": 2}\nMULTI='{\n  "k": 1\n}'\n`,
    sortKeys: true
  });
  assert.ok(envNestedFmt.data.content.includes(`APP_CONFIG='{"a":2,"b":1}'`), envNestedFmt.data.content);
  assert.ok(envNestedFmt.data.content.includes(`MULTI='{\n  "k": 1\n}'`), envNestedFmt.data.content);

  // 4. YAML K8s ConfigMap with embedded config.json, .env, nginx.conf
  const yamlConfigMapBad = await post('/api/validate', {
    format: 'yaml',
    content: [
      'apiVersion: v1',
      'kind: ConfigMap',
      'data:',
      '  config.json: |',
      '    {"port": 8080,}',
      '  .env: |',
      '    BAD_ENV_LINE',
      '  nginx.conf: |',
      '    server {',
      '      listen 80;'
    ].join('\n')
  });
  assert.strictEqual(yamlConfigMapBad.data.valid, false);
  assert.strictEqual(yamlConfigMapBad.data.errorCount, 3, JSON.stringify(yamlConfigMapBad.data));

  // 5. YAML docker-compose environment list item with invalid JSON (both quoted & unquoted trap)
  const yamlComposeBad = await post('/api/validate', {
    format: 'yaml',
    content: [
      'services:',
      '  api:',
      '    environment:',
      `      - 'APP_CFG={"ok": true,}'`,
      '      - UNQUOTED_CFG={"ok": true}'
    ].join('\n')
  });
  assert.strictEqual(yamlComposeBad.data.valid, false);
  assert.strictEqual(yamlComposeBad.data.errorCount, 2, JSON.stringify(yamlComposeBad.data));

  // 6. JSON with nested stringified invalid JSON
  const jsonNestedBad = await post('/api/validate', {
    format: 'json',
    content: '{"payload": "{\\"a\\": 1,}"}'
  });
  assert.strictEqual(jsonNestedBad.data.valid, false);
  assert.strictEqual(jsonNestedBad.data.errorCount, 1, JSON.stringify(jsonNestedBad.data));

  // 7. Nested formatting: .env multiline JSON + YAML ConfigMap (json + env + conf) + docker-compose env JSON + JSON nested string + INI JSON
  const envMultiFmt = await post('/api/format', {
    format: 'env',
    content: `MULTI='{\n"b":1,\n    "a":2\n}'\n`,
    indent: 2,
    sortKeys: true
  });
  assert.ok(envMultiFmt.data.content.includes(`MULTI='{\n  "a": 2,\n  "b": 1\n}'`), envMultiFmt.data.content);

  const yamlConfigMapFmt = await post('/api/format', {
    format: 'yaml',
    content: [
      'data:',
      '  config.json: |',
      '    {"b":1,"a":2}',
      '  .env: |',
      '    Z_KEY = 1',
      '    A_KEY = 2',
      '  nginx.conf: |',
      '    server {',
      '    listen 80;',
      '    }',
      '  environment:',
      `    - 'APP_CFG={"z": 1, "a": 2}'`
    ].join('\n'),
    indent: 2,
    sortKeys: true
  });
  assert.ok(yamlConfigMapFmt.data.content.includes('"a": 2,'), yamlConfigMapFmt.data.content);
  assert.ok(yamlConfigMapFmt.data.content.includes('A_KEY=2\n    Z_KEY=1'), yamlConfigMapFmt.data.content);
  assert.ok(yamlConfigMapFmt.data.content.includes('  listen 80;'), yamlConfigMapFmt.data.content);
  assert.ok(yamlConfigMapFmt.data.content.includes('APP_CFG={"a":2,"z":1}'), yamlConfigMapFmt.data.content);

  const jsonNestedFmt = await post('/api/format', {
    format: 'json',
    content: '{"payload":"{ \\"b\\": 1, \\"a\\": 2 }"}',
    indent: 2,
    sortKeys: true
  });
  assert.ok(jsonNestedFmt.data.content.includes('"payload": "{\\"a\\":2,\\"b\\":1}"'), jsonNestedFmt.data.content);

  const iniNestedFmt = await post('/api/format', {
    format: 'ini',
    content: '[app]\ncfg = { "b": 1, "a": 2 }\n',
    sortKeys: true
  });
  assert.ok(iniNestedFmt.data.content.includes('cfg = {"a":2,"b":1}'), iniNestedFmt.data.content);

  // 8. SSH client detector API sanity check
  const detectRes = await post('/api/ssh-detect', {});
  assert.strictEqual(detectRes.status, 200);
  assert.ok(Array.isArray(detectRes.data.sources) && detectRes.data.sources.length >= 7);
  assert.ok(Array.isArray(detectRes.data.candidates));

  // 9. Format conversion: YAML <-> Properties & YAML <-> JSON
  const sampleYaml = [
    'spring:',
    '  datasource:',
    '    url: jdbc:mysql://127.0.0.1:3306/app',
    '    port: 3306',
    '    enabled: true',
    'logging:',
    '  level:',
    '    com.example.app: DEBUG',
    'servers:',
    '  - host: 10.0.0.1',
    '    port: 8080',
    '  - host: 10.0.0.2',
    '    port: 8081'
  ].join('\n');

  const y2p = await post('/api/convert', { content: sampleYaml, fromFormat: 'yaml', toFormat: 'properties' });
  assert.strictEqual(y2p.status, 200);
  assert.ok(y2p.data.content.includes('spring.datasource.port=3306'), y2p.data.content);
  assert.ok(y2p.data.content.includes('logging.level.[com.example.app]=DEBUG'), y2p.data.content);
  assert.ok(y2p.data.content.includes('servers[0].host=10.0.0.1'), y2p.data.content);

  const p2y = await post('/api/convert', { content: y2p.data.content, fromFormat: 'properties', toFormat: 'yaml' });
  assert.strictEqual(p2y.status, 200);
  assert.ok(p2y.data.content.includes('port: 3306'), p2y.data.content);
  assert.ok(p2y.data.content.includes('enabled: true'), p2y.data.content);
  assert.ok(p2y.data.content.includes('com.example.app: DEBUG'), p2y.data.content);

  const y2j = await post('/api/convert', { content: sampleYaml, fromFormat: 'yaml', toFormat: 'json' });
  assert.strictEqual(y2j.status, 200);
  const parsedJson = JSON.parse(y2j.data.content);
  assert.strictEqual(parsedJson.spring.datasource.port, 3306);
  assert.strictEqual(parsedJson.servers[1].host, '10.0.0.2');

  const j2y = await post('/api/convert', { content: y2j.data.content, fromFormat: 'json', toFormat: 'yaml' });
  assert.strictEqual(j2y.status, 200);
  assert.ok(j2y.data.content.includes('host: 10.0.0.2'), j2y.data.content);

  // 10. Version meta & update check endpoint
  const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
  assert.ok(health.version);
  const updateRes = await (await fetch(`http://127.0.0.1:${port}/api/check-update`)).json();
  assert.strictEqual(updateRes.currentVersion, health.version);

  console.log('ALL TESTS PASSED! stderr:', stderr || '(none)');
} finally {
  proc.kill();
}
