'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const pb7 = require('../src/pb7');

const EXAMPLES = path.join(__dirname, '..', 'examples');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb7-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function scaffold(t, name = 'demo-plugin') {
  const dir = path.join(tmpDir(t), name);
  pb7.scaffoldPlugin(dir, { name });
  return dir;
}

function codes(findings) {
  return findings.map((f) => f.code);
}

test('scaffold creates a plugin that validates at 100/100', (t) => {
  const dir = scaffold(t);
  const result = pb7.validatePlugin(dir);
  assert.equal(result.score, 100);
  assert.equal(result.ok, true);
  assert.deepEqual(result.findings, []);
  assert.equal(result.components.skills.length, 1);
  assert.equal(result.components.agents.length, 1);
  assert.equal(result.components.commands.length, 1);
  assert.deepEqual(result.components.mcpServers, ['demo-plugin-tools']);
});

test('scaffold refuses a non-slug name and a non-empty directory', (t) => {
  const base = tmpDir(t);
  assert.throws(() => pb7.scaffoldPlugin(path.join(base, 'x'), { name: 'Not A Slug' }), /slug/);
  const dir = scaffold(t);
  assert.throws(() => pb7.scaffoldPlugin(dir, { name: 'demo-plugin' }), /not empty/);
});

test('bundled valid examples validate at 100/100', () => {
  for (const name of ['code-review-helper', 'git-notes']) {
    const result = pb7.validatePlugin(path.join(EXAMPLES, name));
    assert.equal(result.score, 100, `${name}: ${JSON.stringify(result.findings)}`);
    assert.equal(result.ok, true);
  }
});

test('broken example produces real findings across categories', () => {
  const result = pb7.validatePlugin(path.join(EXAMPLES, 'broken-example'));
  assert.equal(result.ok, false);
  assert.ok(result.score < 50);
  const found = codes(result.findings);
  for (const code of [
    'name-not-slug', 'version-not-semver', 'skill-missing', 'duplicate-component',
    'front-matter-description', 'mcp-command-shell', 'mcp-args-invalid',
    'mcp-env-literal', 'readme-missing', 'license-file-missing',
  ]) {
    assert.ok(found.includes(code), `expected finding ${code}, got ${found.join(', ')}`);
  }
});

test('checkManifest rejects bad slug, bad semver and missing description', () => {
  const findings = pb7.checkManifest({ name: 'Bad Name', version: 'v1', components: { skills: ['skills/x'] } });
  const found = codes(findings);
  assert.ok(found.includes('name-not-slug'));
  assert.ok(found.includes('version-not-semver'));
  assert.ok(found.includes('description-missing'));
});

test('checkManifest accepts a complete manifest with no findings', () => {
  const findings = pb7.checkManifest({
    name: 'ok-plugin', version: '1.0.0', description: 'A complete example plugin.',
    author: 'A', license: 'MIT', keywords: ['x'],
    components: { skills: ['skills/ok-plugin'] },
  });
  assert.deepEqual(findings, []);
});

test('manifest component paths that escape the bundle are errors', () => {
  const findings = pb7.checkManifest({
    name: 'ok-plugin', version: '1.0.0', description: 'A complete example plugin.',
    author: 'A', license: 'MIT', keywords: ['x'],
    components: { skills: ['../outside'], commands: ['/etc/passwd.md'], mcp: '../../mcp.json' },
  });
  assert.equal(findings.filter((f) => f.code === 'path-escape').length, 3);
});

test('validatePlugin rejects a symlinked skill that escapes the bundle', (t) => {
  const base = tmpDir(t);
  const outside = path.join(base, 'outside-skill');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'SKILL.md'), '---\nname: linked\ndescription: Outside skill.\n---\nBody.\n');
  const dir = scaffold(t);
  fs.symlinkSync(outside, path.join(dir, 'skills', 'linked'));
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
  manifest.components.skills.push('skills/linked');
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2));
  const result = pb7.validatePlugin(dir);
  assert.ok(codes(result.findings).includes('path-escape'));
  assert.equal(result.ok, false);
});

test('front matter parsing reads name and description', () => {
  const parsed = pb7.parseFrontMatter('---\nname: review\ndescription: "Review code."\n---\nBody text.\n');
  assert.equal(parsed.hasFrontMatter, true);
  assert.equal(parsed.data.name, 'review');
  assert.equal(parsed.data.description, 'Review code.');
  assert.equal(parsed.body, 'Body text.\n');
  assert.equal(pb7.parseFrontMatter('No front matter.').hasFrontMatter, false);
});

test('missing SKILL.md and missing front matter are errors', (t) => {
  const dir = scaffold(t);
  fs.rmSync(path.join(dir, 'skills', 'demo-plugin', 'SKILL.md'));
  fs.writeFileSync(path.join(dir, 'agents', 'helper.md'), 'No front matter here.\n');
  const found = codes(pb7.validatePlugin(dir).findings);
  assert.ok(found.includes('skill-file-missing'));
  assert.ok(found.includes('front-matter-missing'));
});

test('duplicate component names are errors', (t) => {
  const dir = scaffold(t);
  fs.mkdirSync(path.join(dir, 'commands', 'extra'));
  fs.writeFileSync(
    path.join(dir, 'commands', 'extra', 'run.md'),
    '---\nname: run\ndescription: Another run command.\n---\nRun.\n',
  );
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
  manifest.components.commands.push('commands/extra/run.md');
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2));
  assert.ok(codes(pb7.validatePlugin(dir).findings).includes('duplicate-component'));
});

test('MCP config checks: shell metacharacters, literal env, missing command', () => {
  const findings = pb7.checkMcpConfig({
    servers: {
      a: { command: 'node x.js && echo hi', env: { KEY: 'literal-value-here' } },
      b: { args: [] },
      c: { command: 'node', args: ['server.js'], env: { KEY: '${KEY}' } },
    },
  }, 'mcp.json');
  const found = codes(findings);
  assert.ok(found.includes('mcp-command-shell'));
  assert.ok(found.includes('mcp-env-literal'));
  assert.ok(found.includes('mcp-command-missing'));
  assert.equal(findings.filter((f) => f.message.includes('"c"')).length, 0);
});

test('secret scan finds credential-shaped strings and redacts them', () => {
  const fakeKey = ['sk', 'A'.repeat(32)].join('-');
  const fakeToken = ['ghp', 'B'.repeat(36)].join('_');
  const findings = pb7.scanSecrets(`key=${fakeKey}\ntoken=${fakeToken}\n`, 'notes.md');
  assert.equal(findings.length, 2);
  for (const f of findings) {
    assert.equal(f.code, 'secret-found');
    assert.ok(!f.message.includes(fakeKey), 'finding must not contain the full secret');
    assert.ok(!f.message.includes(fakeToken), 'finding must not contain the full secret');
    assert.ok(f.message.includes('***'));
  }
});

test('secret scan inside a bundle fails validation', (t) => {
  const dir = scaffold(t);
  const fakeKey = ['AKIA', 'C'.repeat(16)].join('');
  fs.writeFileSync(path.join(dir, 'notes.md'), `aws key ${fakeKey}\n`);
  const result = pb7.validatePlugin(dir);
  assert.equal(result.ok, false);
  assert.ok(codes(result.findings).includes('secret-found'));
});

test('size limits warn and error at the configured thresholds', (t) => {
  const dir = scaffold(t);
  fs.writeFileSync(path.join(dir, 'big.txt'), 'x'.repeat(600));
  const warned = pb7.validatePlugin(dir, { limits: { maxFileBytes: 500, maxTotalBytes: 100000 } });
  assert.ok(codes(warned.findings).includes('file-large'));
  const errored = pb7.validatePlugin(dir, { limits: { maxFileBytes: 100, maxTotalBytes: 100000 } });
  assert.ok(codes(errored.findings).includes('file-too-large'));
});

test('crc32 matches the standard check value', () => {
  assert.equal(pb7.crc32(Buffer.from('123456789')), 0xcbf43926);
});

test('pack is deterministic: same folder, byte-identical zip', (t) => {
  const base = tmpDir(t);
  const dir = path.join(EXAMPLES, 'code-review-helper');
  const first = pb7.packPlugin(dir, path.join(base, 'one.zip'));
  // Touch a file to change its mtime; the pack must not change.
  const now = new Date();
  fs.utimesSync(path.join(dir, 'README.md'), now, now);
  const second = pb7.packPlugin(dir, path.join(base, 'two.zip'));
  assert.equal(first.sha256, second.sha256);
  assert.ok(fs.readFileSync(first.path).equals(fs.readFileSync(second.path)));
  assert.deepEqual(first.files, [...first.files].sort());
});

test('pack excludes .git, node_modules and zip files', (t) => {
  const dir = scaffold(t);
  fs.mkdirSync(path.join(dir, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, '.git', 'config'), '[core]\n');
  fs.writeFileSync(path.join(dir, 'old.zip'), 'not a zip');
  const files = pb7.packFileList(dir);
  assert.ok(!files.some((f) => f.startsWith('node_modules/')));
  assert.ok(!files.some((f) => f.startsWith('.git/')));
  assert.ok(!files.includes('old.zip'));
  assert.ok(files.includes('plugin.json'));
});

test('verify-pack validates CRCs and detects a tampered archive', (t) => {
  const base = tmpDir(t);
  const packed = pb7.packPlugin(path.join(EXAMPLES, 'git-notes'), path.join(base, 'git-notes.zip'));
  const good = pb7.verifyPack(packed.path);
  assert.equal(good.ok, true);
  assert.equal(good.manifest.name, 'git-notes');
  assert.ok(good.entries.every((e) => e.crcOk && e.safe));

  const buffer = fs.readFileSync(packed.path);
  const at = buffer.indexOf('release notes');
  assert.ok(at > 0);
  buffer[at] = buffer[at] ^ 0xff;
  const tamperedPath = path.join(base, 'tampered.zip');
  fs.writeFileSync(tamperedPath, buffer);
  const bad = pb7.verifyPack(tamperedPath);
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some((p) => p.includes('CRC')));
});

test('extractZip refuses zip-slip entries and writes nothing outside', (t) => {
  const base = tmpDir(t);
  const evil = pb7.writeZip([
    { name: '../evil.txt', data: Buffer.from('evil') },
    { name: 'plugin.json', data: Buffer.from('{}') },
  ]);
  const dest = path.join(base, 'dest');
  assert.throws(() => pb7.extractZip(evil, dest), /unsafe/);
  assert.equal(fs.existsSync(path.join(base, 'evil.txt')), false);
  const read = pb7.readZip(evil);
  assert.ok(read.problems.some((p) => p.includes('zip-slip')));
});

test('install from folder, list, verify, uninstall round-trip', (t) => {
  const base = tmpDir(t);
  const pluginsDir = path.join(base, 'plugins');
  const installed = pb7.installPlugin(path.join(EXAMPLES, 'git-notes'), pluginsDir);
  assert.equal(installed.name, 'git-notes');
  assert.ok(fs.existsSync(path.join(pluginsDir, 'git-notes', pb7.CHECKSUM_FILE)));

  const listed = pb7.listInstalled(pluginsDir);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'git-notes');
  assert.equal(listed[0].tracked, true);

  assert.equal(pb7.verifyInstalled(pluginsDir, 'git-notes').ok, true);

  const removed = pb7.uninstallPlugin(pluginsDir, 'git-notes');
  assert.ok(removed.removed.includes('plugin.json'));
  assert.deepEqual(removed.kept, []);
  assert.equal(fs.existsSync(path.join(pluginsDir, 'git-notes')), false);
});

test('install refuses overwrite without force; force replaces', (t) => {
  const base = tmpDir(t);
  const pluginsDir = path.join(base, 'plugins');
  pb7.installPlugin(path.join(EXAMPLES, 'git-notes'), pluginsDir);
  assert.throws(() => pb7.installPlugin(path.join(EXAMPLES, 'git-notes'), pluginsDir), /already installed/);
  const again = pb7.installPlugin(path.join(EXAMPLES, 'git-notes'), pluginsDir, { force: true });
  assert.equal(again.name, 'git-notes');
  assert.equal(pb7.verifyInstalled(pluginsDir, 'git-notes').ok, true);
});

test('install from a packed zip works and verifies', (t) => {
  const base = tmpDir(t);
  const packed = pb7.packPlugin(path.join(EXAMPLES, 'code-review-helper'), path.join(base, 'crh.zip'));
  const pluginsDir = path.join(base, 'plugins');
  const installed = pb7.installPlugin(packed.path, pluginsDir);
  assert.equal(installed.name, 'code-review-helper');
  assert.equal(pb7.verifyInstalled(pluginsDir, 'code-review-helper').ok, true);
});

test('verify detects tampered, missing and extra files', (t) => {
  const base = tmpDir(t);
  const pluginsDir = path.join(base, 'plugins');
  pb7.installPlugin(path.join(EXAMPLES, 'git-notes'), pluginsDir);
  const dest = path.join(pluginsDir, 'git-notes');
  fs.appendFileSync(path.join(dest, 'README.md'), 'tampered\n');
  fs.rmSync(path.join(dest, 'LICENSE'));
  fs.writeFileSync(path.join(dest, 'extra.txt'), 'extra\n');
  const result = pb7.verifyInstalled(pluginsDir, 'git-notes');
  assert.equal(result.ok, false);
  assert.deepEqual(result.tampered, ['README.md']);
  assert.deepEqual(result.missing, ['LICENSE']);
  assert.deepEqual(result.extra, ['extra.txt']);
});

test('uninstall only removes tracked files and keeps the rest', (t) => {
  const base = tmpDir(t);
  const pluginsDir = path.join(base, 'plugins');
  pb7.installPlugin(path.join(EXAMPLES, 'git-notes'), pluginsDir);
  fs.writeFileSync(path.join(pluginsDir, 'git-notes', 'my-notes.txt'), 'mine\n');
  const result = pb7.uninstallPlugin(pluginsDir, 'git-notes');
  assert.deepEqual(result.kept, ['my-notes.txt']);
  assert.equal(fs.existsSync(path.join(pluginsDir, 'git-notes', 'my-notes.txt')), true);
  assert.equal(fs.existsSync(path.join(pluginsDir, 'git-notes', 'plugin.json')), false);
});

test('catalog scan finds the examples with scores', () => {
  const entries = pb7.scanCatalog(EXAMPLES);
  assert.deepEqual(entries.map((e) => e.name).sort(), ['Broken Plugin!', 'code-review-helper', 'git-notes']);
  const review = entries.find((e) => e.name === 'code-review-helper');
  assert.equal(review.score, 100);
  assert.deepEqual(review.components.mcpServers, ['review-tools']);
});

test('catalog search ranks by relevance and explains matches', () => {
  const entries = pb7.scanCatalog(EXAMPLES);
  const results = pb7.searchCatalog(entries, 'code review checklist');
  assert.ok(results.length >= 1);
  assert.equal(results[0].name, 'code-review-helper');
  assert.ok(results[0].matchedTerms.includes('review'));
  assert.ok(results[0].reason.includes('"review"'));
  const notes = pb7.recommendForTask(entries, 'draft release notes from git history');
  assert.equal(notes[0].name, 'git-notes');
  assert.deepEqual(pb7.searchCatalog(entries, 'zzzzqqqq'), []);
});

test('MCP server answers initialize, tools/list and tools/call', () => {
  const mcp = require('../src/mcp');
  const init = mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.serverInfo.name, 'pb-7');
  const list = mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(
    list.result.tools.map((tool) => tool.name),
    ['validate_plugin', 'check_manifest', 'search_catalog', 'pack_info', 'scaffold_preview'],
  );
  const call = mcp.handle({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'validate_plugin', arguments: { path: path.join(EXAMPLES, 'git-notes') } },
  });
  const payload = JSON.parse(call.result.content[0].text);
  assert.equal(payload.score, 100);
  const unknown = mcp.handle({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'nope', arguments: {} },
  });
  assert.equal(unknown.error.code, -32602);
});

test('studio API validates manifests and serves the catalog', async (t) => {
  const { startServer } = require('../src/server');
  const server = await startServer(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const health = await (await fetch(`${base}/api/health`)).json();
  assert.equal(health.ok, true);

  const catalog = await (await fetch(`${base}/api/catalog`)).json();
  assert.equal(catalog.plugins.length, 3);

  const search = await (await fetch(`${base}/api/search?q=release%20notes`)).json();
  assert.equal(search.results[0].name, 'git-notes');

  const validated = await (await fetch(`${base}/api/validate-manifest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ manifest: { name: 'Bad Name', version: '1' } }),
  })).json();
  assert.equal(validated.ok, false);
  assert.ok(validated.findings.some((f) => f.code === 'name-not-slug'));

  const home = await (await fetch(`${base}/`)).text();
  assert.ok(home.includes('PB-7 Studio'));
});
