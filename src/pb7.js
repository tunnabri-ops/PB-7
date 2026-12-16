'use strict';
/**
 * PB-7 core library: scaffold, validate, pack, install and catalogue
 * plugin bundles for AI coding agents.
 *
 * A plugin bundle is a folder with a `plugin.json` manifest plus optional
 * skills (folders containing SKILL.md), agents and commands (Markdown files
 * with front matter) and an MCP server config. PB-7 only reads and copies
 * these files; it never executes plugin code, hooks or MCP servers.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const VERSION = '1.0.0';
const MANIFEST_FILE = 'plugin.json';
const CHECKSUM_FILE = '.pb7-manifest.json';

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const ENV_REF_RE = /^\$\{[A-Z_][A-Z0-9_]*\}$/;
const SHELL_META_RE = /[;|&$><`\n\r]/;

const DEFAULT_LIMITS = {
  maxFileBytes: 1024 * 1024, // warn above 1 MiB, error above 5x
  maxTotalBytes: 10 * 1024 * 1024, // warn above 10 MiB, error above 5x
};

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/** Parse a leading `---` front-matter block of simple `key: value` lines. */
function parseFrontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(text);
  if (!match) return { data: {}, body: text, hasFrontMatter: false };
  const data = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) data[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return { data, body: text.slice(match[0].length), hasFrontMatter: true };
}

/** Recursively list files under dir as sorted POSIX relative paths. */
function listFiles(dir, options = {}) {
  const excludeDirs = new Set(options.excludeDirs || ['.git', 'node_modules']);
  const out = [];
  const walk = (current, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!excludeDirs.has(entry.name)) walk(path.join(current, entry.name), childRel);
      } else if (entry.isSymbolicLink()) {
        // Follow file symlinks, but never walk symlinked directories:
        // they may point outside the bundle or form cycles.
        try {
          if (fs.statSync(path.join(current, entry.name)).isFile()) out.push(childRel);
        } catch { /* dangling symlink: not a readable file */ }
      } else if (entry.isFile()) {
        out.push(childRel);
      }
    }
  };
  walk(dir, '');
  return out.sort();
}

/* ------------------------------------------------------------------ */
/* Secret scanning                                                     */
/* ------------------------------------------------------------------ */

// Patterns for credential-shaped strings. Matches are always redacted in
// findings; the full value never appears in a report.
const SECRET_PATTERNS = [
  { name: 'OpenAI-style API key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g },
  { name: 'GitHub fine-grained token', re: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g },
  { name: 'AWS access key id', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: 'private key block', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g },
  { name: 'bearer token', re: /\bBearer\s+[A-Za-z0-9._-]{24,}\b/g },
];

function redact(value) {
  return `${value.slice(0, 4)}*** (${value.length} chars)`;
}

/** Scan text for credential-shaped strings. Returns redacted findings. */
function scanSecrets(text, fileLabel) {
  const findings = [];
  for (const { name, re } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null && findings.length < 10) {
      findings.push({
        severity: 'error',
        code: 'secret-found',
        path: fileLabel,
        message: `Possible ${name} in ${fileLabel}: ${redact(match[0])}. Remove it and reference an environment variable instead.`,
      });
    }
  }
  return findings;
}

function looksLikeText(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  return !sample.includes(0);
}

/* ------------------------------------------------------------------ */
/* Manifest validation                                                 */
/* ------------------------------------------------------------------ */

const MANIFEST_KEYS = new Set([
  'name', 'version', 'description', 'author', 'license', 'keywords',
  'homepage', 'repository', 'components', 'engines',
]);
const COMPONENT_KEYS = new Set(['skills', 'agents', 'commands', 'mcp']);

function finding(severity, code, filePath, message) {
  return { severity, code, path: filePath, message };
}

function scoreFindings(findings) {
  let score = 100;
  for (const f of findings) score -= f.severity === 'error' ? 15 : 5;
  return Math.max(0, score);
}

/** True when a bundle-relative path is lexically safe (no escape). */
function isSafeRelativePath(p) {
  if (typeof p !== 'string' || p.length === 0) return false;
  if (path.isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p)) return false;
  const normalized = path.posix.normalize(p.split('\\').join('/'));
  return normalized !== '..' && !normalized.startsWith('../') && !normalized.startsWith('/');
}

/**
 * Validate a parsed manifest object (schema only, no file-system access).
 * Returns findings; component paths are checked for lexical escapes.
 */
function checkManifest(manifest) {
  const findings = [];
  const err = (code, msg) => findings.push(finding('error', code, MANIFEST_FILE, msg));
  const warn = (code, msg) => findings.push(finding('warning', code, MANIFEST_FILE, msg));

  if (!isPlainObject(manifest)) {
    err('manifest-not-object', 'plugin.json must contain a JSON object.');
    return findings;
  }
  for (const key of Object.keys(manifest)) {
    if (!MANIFEST_KEYS.has(key)) warn('unknown-field', `Unknown manifest field "${key}".`);
  }
  if (typeof manifest.name !== 'string' || manifest.name.length === 0) {
    err('name-missing', 'Manifest "name" is required.');
  } else if (!SLUG_RE.test(manifest.name)) {
    err('name-not-slug', `Manifest "name" must be a lowercase slug (a-z, 0-9, hyphens), got "${manifest.name}".`);
  } else if (manifest.name.length > 64) {
    err('name-too-long', 'Manifest "name" must be at most 64 characters.');
  }
  if (typeof manifest.version !== 'string' || manifest.version.length === 0) {
    err('version-missing', 'Manifest "version" is required.');
  } else if (!SEMVER_RE.test(manifest.version)) {
    err('version-not-semver', `Manifest "version" must be semantic versioning (e.g. 1.2.0), got "${manifest.version}".`);
  }
  if (typeof manifest.description !== 'string' || manifest.description.trim().length === 0) {
    err('description-missing', 'Manifest "description" is required.');
  } else if (manifest.description.trim().length < 10) {
    warn('description-short', 'Manifest "description" is very short; say what the plugin does.');
  }
  if (manifest.author === undefined) {
    warn('author-missing', 'Manifest "author" is not set.');
  } else if (typeof manifest.author !== 'string' && !isPlainObject(manifest.author)) {
    err('author-invalid', 'Manifest "author" must be a string or an object with a "name".');
  } else if (isPlainObject(manifest.author) && typeof manifest.author.name !== 'string') {
    err('author-invalid', 'Manifest "author" object needs a string "name".');
  }
  if (manifest.license === undefined) {
    warn('license-missing', 'Manifest "license" is not set (for example "MIT").');
  } else if (typeof manifest.license !== 'string' || manifest.license.length === 0) {
    err('license-invalid', 'Manifest "license" must be a non-empty string such as "MIT".');
  }
  if (manifest.keywords === undefined) {
    warn('keywords-missing', 'Manifest "keywords" is not set; keywords help catalog search.');
  } else if (!Array.isArray(manifest.keywords) || manifest.keywords.some((k) => typeof k !== 'string')) {
    err('keywords-invalid', 'Manifest "keywords" must be an array of strings.');
  } else if (new Set(manifest.keywords).size !== manifest.keywords.length) {
    warn('keywords-duplicate', 'Manifest "keywords" contains duplicates.');
  }

  const components = manifest.components;
  if (components === undefined) {
    warn('components-missing', 'Manifest declares no "components"; the bundle would install nothing.');
  } else if (!isPlainObject(components)) {
    err('components-invalid', 'Manifest "components" must be an object.');
  } else {
    for (const key of Object.keys(components)) {
      if (!COMPONENT_KEYS.has(key)) warn('unknown-component', `Unknown component type "${key}" (expected skills, agents, commands, mcp).`);
    }
    let declared = 0;
    for (const kind of ['skills', 'agents', 'commands']) {
      const list = components[kind];
      if (list === undefined) continue;
      if (!Array.isArray(list) || list.some((p) => typeof p !== 'string')) {
        err('component-list-invalid', `components.${kind} must be an array of relative paths.`);
        continue;
      }
      declared += list.length;
      for (const p of list) {
        if (!isSafeRelativePath(p)) {
          err('path-escape', `components.${kind} path "${p}" must stay inside the bundle (no absolute paths or "..").`);
        }
      }
    }
    if (components.mcp !== undefined) {
      declared += 1;
      if (typeof components.mcp !== 'string' || !isSafeRelativePath(components.mcp)) {
        err('path-escape', `components.mcp path "${components.mcp}" must be a relative path inside the bundle.`);
      }
    }
    if (declared === 0) warn('components-empty', 'Manifest "components" declares no skills, agents, commands or MCP config.');
  }
  return findings;
}

/** Validate an MCP config object: { servers: { name: {command, args, env} } }. */
function checkMcpConfig(config, fileLabel) {
  const findings = [];
  const err = (code, msg) => findings.push(finding('error', code, fileLabel, msg));
  const warn = (code, msg) => findings.push(finding('warning', code, fileLabel, msg));

  if (!isPlainObject(config)) {
    err('mcp-not-object', `${fileLabel} must contain a JSON object.`);
    return findings;
  }
  const servers = config.servers !== undefined ? config.servers : config.mcpServers;
  if (!isPlainObject(servers) || Object.keys(servers).length === 0) {
    err('mcp-servers-missing', `${fileLabel} must define a non-empty "servers" object.`);
    return findings;
  }
  for (const [serverName, server] of Object.entries(servers)) {
    const label = `${fileLabel} server "${serverName}"`;
    if (!isPlainObject(server)) {
      err('mcp-server-invalid', `${label} must be an object with a "command".`);
      continue;
    }
    if (typeof server.command !== 'string' || server.command.trim().length === 0) {
      err('mcp-command-missing', `${label} has no "command".`);
    } else if (SHELL_META_RE.test(server.command)) {
      err('mcp-command-shell', `${label} command contains shell metacharacters: "${server.command}". Use a plain executable plus an "args" array.`);
    }
    if (server.args !== undefined) {
      if (!Array.isArray(server.args) || server.args.some((a) => typeof a !== 'string')) {
        err('mcp-args-invalid', `${label} "args" must be an array of strings.`);
      }
    }
    if (server.env !== undefined) {
      if (!isPlainObject(server.env)) {
        err('mcp-env-invalid', `${label} "env" must be an object of string values.`);
      } else {
        for (const [key, value] of Object.entries(server.env)) {
          if (typeof value !== 'string') {
            err('mcp-env-invalid', `${label} env "${key}" must be a string.`);
          } else if (value !== '' && !ENV_REF_RE.test(value)) {
            err('mcp-env-literal', `${label} env "${key}" holds a literal value (${redact(value)}). Only \${VAR} references are allowed so secrets stay out of the bundle.`);
          }
        }
      }
    }
    if (server.cwd !== undefined && !isSafeRelativePath(server.cwd)) {
      warn('mcp-cwd-outside', `${label} "cwd" points outside the bundle: "${server.cwd}".`);
    }
  }
  return findings;
}

/**
 * Resolve a bundle-relative path and confirm it really stays inside the
 * bundle, following symlinks. Returns the absolute path or null on escape.
 */
function resolveInside(rootDir, relPath) {
  if (!isSafeRelativePath(relPath)) return null;
  const rootReal = fs.realpathSync(rootDir);
  const absolute = path.join(rootReal, relPath);
  let real;
  try {
    real = fs.realpathSync(absolute);
  } catch {
    // Path does not exist yet; the lexical check above already passed.
    return absolute;
  }
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) return null;
  return real;
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/**
 * Validate a plugin bundle folder end to end.
 * Returns { ok, score, findings, manifest, components, files, totalBytes }.
 */
function validatePlugin(dir, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
  const findings = [];
  const err = (code, p, msg) => findings.push(finding('error', code, p, msg));
  const warn = (code, p, msg) => findings.push(finding('warning', code, p, msg));

  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    err('bundle-missing', String(dir), `Plugin folder does not exist: ${dir}`);
    return { ok: false, score: 0, findings, manifest: null, components: emptyComponents(), files: [], totalBytes: 0 };
  }

  const manifestPath = path.join(dir, MANIFEST_FILE);
  let manifest = null;
  if (!fs.existsSync(manifestPath)) {
    err('manifest-missing', MANIFEST_FILE, 'Bundle has no plugin.json manifest.');
  } else {
    try {
      manifest = readJsonFile(manifestPath);
    } catch (e) {
      err('manifest-invalid-json', MANIFEST_FILE, `plugin.json is not valid JSON: ${e.message}`);
    }
  }
  if (manifest) findings.push(...checkManifest(manifest));

  const components = emptyComponents();
  if (manifest && isPlainObject(manifest.components)) {
    validateComponents(dir, manifest.components, components, err, warn);
  }

  if (!fs.existsSync(path.join(dir, 'README.md'))) {
    warn('readme-missing', 'README.md', 'Bundle has no README.md.');
  }
  if (!fs.existsSync(path.join(dir, 'LICENSE')) && !fs.existsSync(path.join(dir, 'LICENSE.md'))) {
    warn('license-file-missing', 'LICENSE', 'Bundle has no LICENSE file.');
  }

  // Size limits and secret scan across the whole bundle.
  const files = listFiles(dir);
  let totalBytes = 0;
  for (const rel of files) {
    const absolute = path.join(dir, rel);
    let stat;
    try {
      stat = fs.statSync(absolute);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (!resolveInside(dir, rel)) {
      err('path-escape', rel, `${rel} is a symlink escaping the bundle.`);
      continue;
    }
    totalBytes += stat.size;
    if (stat.size > limits.maxFileBytes * 5) {
      err('file-too-large', rel, `${rel} is ${stat.size} bytes, over the ${limits.maxFileBytes * 5}-byte hard limit.`);
    } else if (stat.size > limits.maxFileBytes) {
      warn('file-large', rel, `${rel} is ${stat.size} bytes, over the ${limits.maxFileBytes}-byte guideline.`);
    }
    if (stat.size <= limits.maxFileBytes * 5) {
      const buffer = fs.readFileSync(absolute);
      if (looksLikeText(buffer)) findings.push(...scanSecrets(buffer.toString('utf8'), rel));
    }
  }
  if (totalBytes > limits.maxTotalBytes * 5) {
    err('bundle-too-large', '.', `Bundle is ${totalBytes} bytes, over the ${limits.maxTotalBytes * 5}-byte hard limit.`);
  } else if (totalBytes > limits.maxTotalBytes) {
    warn('bundle-large', '.', `Bundle is ${totalBytes} bytes, over the ${limits.maxTotalBytes}-byte guideline.`);
  }

  const score = scoreFindings(findings);
  return {
    ok: !findings.some((f) => f.severity === 'error'),
    score,
    findings,
    manifest,
    components,
    files,
    totalBytes,
  };
}

function emptyComponents() {
  return { skills: [], agents: [], commands: [], mcpServers: [] };
}

function validateComponents(dir, declared, components, err, warn) {
  const checkMarkdown = (kind, relPath, requireName) => {
    const absolute = resolveInside(dir, relPath);
    if (!absolute) {
      err('path-escape', relPath, `components.${kind} path "${relPath}" escapes the bundle (absolute path, ".." or escaping symlink).`);
      return null;
    }
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
      err('component-missing', relPath, `components.${kind} file does not exist: ${relPath}`);
      return null;
    }
    const { data, hasFrontMatter } = parseFrontMatter(fs.readFileSync(absolute, 'utf8'));
    if (!hasFrontMatter) {
      err('front-matter-missing', relPath, `${relPath} has no front-matter block (--- name/description ---).`);
    } else {
      if (requireName && !data.name) err('front-matter-name', relPath, `${relPath} front matter has no "name".`);
      if (!data.description) err('front-matter-description', relPath, `${relPath} front matter has no "description".`);
    }
    return data;
  };

  const seen = { skills: new Map(), agents: new Map(), commands: new Map() };
  const noteName = (kind, name, relPath) => {
    if (!name) return;
    if (seen[kind].has(name)) {
      err('duplicate-component', relPath, `Duplicate ${kind.slice(0, -1)} name "${name}" (${seen[kind].get(name)} and ${relPath}).`);
    } else {
      seen[kind].set(name, relPath);
    }
  };

  for (const relPath of Array.isArray(declared.skills) ? declared.skills : []) {
    const absolute = resolveInside(dir, relPath);
    if (!absolute) {
      err('path-escape', relPath, `components.skills path "${relPath}" escapes the bundle (absolute path, ".." or escaping symlink).`);
      continue;
    }
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isDirectory()) {
      err('skill-missing', relPath, `Skill folder does not exist: ${relPath}`);
      continue;
    }
    const skillFile = path.join(absolute, 'SKILL.md');
    if (!fs.existsSync(skillFile)) {
      err('skill-file-missing', `${relPath}/SKILL.md`, `Skill folder ${relPath} has no SKILL.md.`);
      continue;
    }
    const data = checkMarkdown('skills', `${relPath}/SKILL.md`, true);
    const name = (data && data.name) || path.posix.basename(relPath);
    if (data && data.name && data.name !== path.posix.basename(relPath)) {
      warn('skill-name-mismatch', `${relPath}/SKILL.md`, `Skill name "${data.name}" does not match its folder "${path.posix.basename(relPath)}".`);
    }
    noteName('skills', name, relPath);
    components.skills.push({ name, description: (data && data.description) || '', path: relPath });
  }

  for (const kind of ['agents', 'commands']) {
    for (const relPath of Array.isArray(declared[kind]) ? declared[kind] : []) {
      const data = checkMarkdown(kind, relPath, kind === 'agents');
      if (data === null) continue;
      const fallback = path.posix.basename(relPath).replace(/\.md$/i, '');
      const name = (data && data.name) || fallback;
      noteName(kind, name, relPath);
      components[kind].push({ name, description: (data && data.description) || '', path: relPath });
    }
  }

  if (typeof declared.mcp === 'string') {
    const absolute = resolveInside(dir, declared.mcp);
    if (!absolute) {
      err('path-escape', declared.mcp, `components.mcp path "${declared.mcp}" escapes the bundle (absolute path, ".." or escaping symlink).`);
    } else if (!fs.existsSync(absolute)) {
      err('mcp-missing', declared.mcp, `MCP config does not exist: ${declared.mcp}`);
    } else {
      try {
        const config = readJsonFile(absolute);
        const mcpFindings = [];
        // Re-run with a collector so server names can be reported too.
        mcpFindings.push(...checkMcpConfig(config, declared.mcp));
        for (const f of mcpFindings) findingsPush(err, warn, f);
        const servers = isPlainObject(config) ? (config.servers || config.mcpServers) : null;
        if (isPlainObject(servers)) components.mcpServers = Object.keys(servers);
      } catch (e) {
        err('mcp-invalid-json', declared.mcp, `${declared.mcp} is not valid JSON: ${e.message}`);
      }
    }
  }
}

function findingsPush(err, warn, f) {
  if (f.severity === 'error') err(f.code, f.path, f.message);
  else warn(f.code, f.path, f.message);
}

/* ------------------------------------------------------------------ */
/* Scaffold                                                            */
/* ------------------------------------------------------------------ */

const MIT_LICENSE = `MIT License

Copyright (c) ${new Date().getFullYear()} The plugin author

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

/** The file set `init` writes, as { relativePath: content }. */
function scaffoldFiles(options = {}) {
  const name = options.name || 'my-plugin';
  const description = options.description || 'A plugin bundle for AI coding agents.';
  const author = options.author || 'Plugin Author';
  const title = name.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  const manifest = {
    name,
    version: '0.1.0',
    description,
    author,
    license: 'MIT',
    keywords: ['agent', 'plugin'],
    components: {
      skills: [`skills/${name}`],
      agents: ['agents/helper.md'],
      commands: ['commands/run.md'],
      mcp: 'mcp.json',
    },
  };
  return {
    'plugin.json': `${JSON.stringify(manifest, null, 2)}\n`,
    'README.md': `# ${title}\n\n${description}\n\n## Components\n\n- Skill: \`skills/${name}/SKILL.md\`\n- Agent: \`agents/helper.md\`\n- Command: \`commands/run.md\`\n- MCP config: \`mcp.json\` (example only; edit before use)\n\n## Install\n\n\`\`\`sh\npb7 validate .\npb7 install . --to ~/.agent-plugins\n\`\`\`\n`,
    LICENSE: MIT_LICENSE,
    [`skills/${name}/SKILL.md`]: `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${title}\n\nDescribe when the agent should use this skill and the steps it should\nfollow. Keep instructions concrete and testable.\n`,
    'agents/helper.md': `---\nname: helper\ndescription: Helper agent provided by ${name}.\n---\n\nYou are a focused helper for ${title}. Answer with concrete steps and\ncite the files you inspected.\n`,
    'commands/run.md': `---\nname: run\ndescription: Run the main ${name} workflow.\n---\n\nRun the ${title} workflow on the current project and summarise the result.\n`,
    'mcp.json': `${JSON.stringify({
      servers: {
        [`${name}-tools`]: {
          command: 'node',
          args: ['server.js'],
          env: { API_KEY: '${API_KEY}' },
        },
      },
    }, null, 2)}\n`,
  };
}

/** Create a new plugin bundle that validates at 100/100. */
function scaffoldPlugin(dir, options = {}) {
  const name = options.name || path.basename(path.resolve(dir));
  if (!SLUG_RE.test(name)) {
    throw new Error(`Plugin name must be a lowercase slug (a-z, 0-9, hyphens), got "${name}". Pass --name to choose one.`);
  }
  if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0 && !options.force) {
    throw new Error(`Directory is not empty: ${dir} (pass --force to write into it anyway).`);
  }
  const files = scaffoldFiles({ ...options, name });
  for (const [rel, content] of Object.entries(files)) {
    const absolute = path.join(dir, rel);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }
  return { dir, name, files: Object.keys(files).sort() };
}

/* ------------------------------------------------------------------ */
/* Deterministic ZIP (store method, written from scratch)              */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Fixed DOS timestamp (2020-01-01 00:00:00) so packs are byte-identical
// for identical input, regardless of file modification times.
const DOS_TIME = 0;
const DOS_DATE = ((2020 - 1980) << 9) | (1 << 5) | 1;

/**
 * Build a ZIP archive (store method, no compression) from
 * [{ name, data }] entries. Entries are sorted by name.
 */
function writeZip(entries) {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of sorted) {
    const nameBuffer = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(0, 8); // method: store
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); // compressed size
    local.writeUInt32LE(data.length, 22); // uncompressed size
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28); // extra field length
    localParts.push(local, nameBuffer, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central directory signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt32LE(offset, 42); // local header offset
    centralParts.push(central, nameBuffer);

    offset += local.length + nameBuffer.length + data.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); // end of central directory signature
  end.writeUInt16LE(sorted.length, 8); // entries on this disk
  end.writeUInt16LE(sorted.length, 10); // total entries
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16); // central directory offset
  return Buffer.concat([...localParts, ...centralParts, end]);
}

/**
 * Read a ZIP archive's central directory. Returns entries with their data,
 * CRC check results and safety problems. Supports the store method (what
 * PB-7 writes); compressed entries are reported, not inflated.
 */
function readZip(buffer) {
  const problems = [];
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    return { entries: [], problems: ['File is too small to be a ZIP archive.'] };
  }
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65536); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) return { entries: [], problems: ['No ZIP end-of-central-directory record found.'] };

  const count = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      problems.push(`Central directory entry ${i} is corrupt.`);
      break;
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + extraLength + commentLength;

    const entry = { name, method, crc, size, compressedSize, data: null, crcOk: false, safe: isSafeZipEntry(name) };
    if (!entry.safe) problems.push(`Unsafe entry path (zip-slip risk): "${name}".`);
    if (method !== 0) {
      problems.push(`Entry "${name}" uses compression method ${method}; PB-7 only reads stored entries.`);
      entries.push(entry);
      continue;
    }
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      problems.push(`Entry "${name}" has a corrupt local header.`);
      entries.push(entry);
      continue;
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    entry.data = buffer.subarray(dataStart, dataStart + compressedSize);
    if (entry.data.length !== compressedSize) {
      problems.push(`Entry "${name}" is truncated.`);
    } else {
      entry.crcOk = crc32(entry.data) === crc;
      if (!entry.crcOk) problems.push(`Entry "${name}" fails its CRC-32 check (corrupt or tampered).`);
    }
    entries.push(entry);
  }
  return { entries, problems };
}

function isSafeZipEntry(name) {
  if (!name || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return false;
  const parts = name.split('/');
  return parts.every((part) => part !== '..' && part !== '');
}

/** Extract a stored-entry ZIP into destDir, refusing unsafe entry paths. */
function extractZip(buffer, destDir) {
  const { entries, problems } = readZip(buffer);
  const fatal = problems.filter((p) => !p.startsWith('Unsafe entry'));
  const unsafe = entries.filter((e) => !e.safe);
  if (unsafe.length > 0) {
    throw new Error(`Refusing to extract unsafe entries: ${unsafe.map((e) => e.name).join(', ')}`);
  }
  if (fatal.length > 0) throw new Error(`Cannot extract archive: ${fatal.join(' ')}`);
  const written = [];
  for (const entry of entries) {
    if (entry.name.endsWith('/')) continue;
    const absolute = path.join(destDir, entry.name);
    const destReal = path.resolve(destDir);
    if (!path.resolve(absolute).startsWith(destReal + path.sep)) {
      throw new Error(`Refusing to extract outside destination: ${entry.name}`);
    }
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, entry.data);
    written.push(entry.name);
  }
  return written.sort();
}

/* ------------------------------------------------------------------ */
/* Pack / verify-pack                                                  */
/* ------------------------------------------------------------------ */

const PACK_EXCLUDED = (rel) =>
  rel === CHECKSUM_FILE || rel.endsWith('.zip') || rel.split('/').includes('.git') || rel.split('/').includes('node_modules');

/** Files that go into a pack of this bundle folder, sorted. */
function packFileList(dir) {
  return listFiles(dir).filter(
    (rel) => !PACK_EXCLUDED(rel) && resolveInside(dir, rel) !== null,
  );
}

/** Pack a bundle folder into a deterministic ZIP. Returns pack info. */
function packPlugin(dir, outPath) {
  if (!fs.existsSync(path.join(dir, MANIFEST_FILE))) {
    throw new Error(`No plugin.json in ${dir}; validate the bundle before packing.`);
  }
  const files = packFileList(dir);
  const entries = files.map((rel) => ({ name: rel, data: fs.readFileSync(path.join(dir, rel)) }));
  const zip = writeZip(entries);
  const target = outPath || `${path.basename(path.resolve(dir))}.zip`;
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  fs.writeFileSync(target, zip);
  return { path: target, files, bytes: zip.length, sha256: sha256(zip) };
}

/** Verify a packed ZIP: structure, CRCs, entry safety, manifest presence. */
function verifyPack(zipPath) {
  const buffer = fs.readFileSync(zipPath);
  const { entries, problems } = readZip(buffer);
  const names = entries.map((e) => e.name);
  if (!names.includes(MANIFEST_FILE)) problems.push('Archive has no plugin.json at its root.');
  let manifest = null;
  const manifestEntry = entries.find((e) => e.name === MANIFEST_FILE);
  if (manifestEntry && manifestEntry.data) {
    try {
      manifest = JSON.parse(manifestEntry.data.toString('utf8'));
      for (const f of checkManifest(manifest)) {
        if (f.severity === 'error') problems.push(`Manifest: ${f.message}`);
      }
    } catch (e) {
      problems.push(`plugin.json inside the archive is not valid JSON: ${e.message}`);
    }
  }
  return {
    ok: problems.length === 0,
    path: zipPath,
    bytes: buffer.length,
    sha256: sha256(buffer),
    entries: entries.map(({ name, size, crcOk, safe }) => ({ name, size, crcOk, safe })),
    manifest,
    problems,
  };
}

/* ------------------------------------------------------------------ */
/* Install / list / uninstall / verify                                 */
/* ------------------------------------------------------------------ */

function readBundleManifest(source) {
  if (source.endsWith('.zip')) {
    const { entries, problems } = readZip(fs.readFileSync(source));
    const entry = entries.find((e) => e.name === MANIFEST_FILE);
    if (!entry || !entry.data) throw new Error(`${source} has no plugin.json at its root. ${problems.join(' ')}`.trim());
    return JSON.parse(entry.data.toString('utf8'));
  }
  const manifestPath = path.join(source, MANIFEST_FILE);
  if (!fs.existsSync(manifestPath)) throw new Error(`No plugin.json in ${source}.`);
  return readJsonFile(manifestPath);
}

/**
 * Install a bundle (folder or .zip) into targetDir/<plugin-name>, writing a
 * SHA-256 checksum manifest used later by verify/uninstall. Refuses to
 * overwrite an existing install unless options.force is set.
 */
function installPlugin(source, targetDir, options = {}) {
  const manifest = readBundleManifest(source);
  if (!manifest || !SLUG_RE.test(manifest.name || '')) {
    throw new Error('Bundle manifest has no valid slug "name"; run validate first.');
  }
  const dest = path.join(targetDir, manifest.name);
  if (fs.existsSync(dest) && fs.readdirSync(dest).length > 0 && !options.force) {
    throw new Error(`${manifest.name} is already installed at ${dest}. Pass --force to replace it.`);
  }
  if (options.force && fs.existsSync(dest)) {
    // Remove only files the previous checksum manifest lists, plus the
    // manifest itself, so unrelated files in the folder survive.
    try { uninstallPlugin(targetDir, manifest.name); } catch { /* nothing tracked */ }
  }
  fs.mkdirSync(dest, { recursive: true });

  let files;
  if (source.endsWith('.zip')) {
    files = extractZip(fs.readFileSync(source), dest).filter((rel) => rel !== CHECKSUM_FILE);
  } else {
    files = packFileList(source);
    for (const rel of files) {
      const absolute = path.join(dest, rel);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.copyFileSync(path.join(source, rel), absolute);
    }
  }

  const checksums = {};
  for (const rel of files) checksums[rel] = sha256(fs.readFileSync(path.join(dest, rel)));
  const record = {
    name: manifest.name,
    version: manifest.version || null,
    source: path.basename(source),
    installedAt: new Date().toISOString(),
    files: checksums,
  };
  fs.writeFileSync(path.join(dest, CHECKSUM_FILE), `${JSON.stringify(record, null, 2)}\n`);
  return { name: manifest.name, version: record.version, dest, files };
}

function readInstallRecord(targetDir, name) {
  const recordPath = path.join(targetDir, name, CHECKSUM_FILE);
  if (!fs.existsSync(recordPath)) return null;
  try {
    return readJsonFile(recordPath);
  } catch {
    return null;
  }
}

/** List plugins installed in targetDir. */
function listInstalled(targetDir) {
  if (!fs.existsSync(targetDir)) return [];
  const installed = [];
  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const record = readInstallRecord(targetDir, entry.name);
    let description = '';
    try {
      description = readJsonFile(path.join(targetDir, entry.name, MANIFEST_FILE)).description || '';
    } catch { /* manifest unreadable; still list the folder */ }
    installed.push({
      name: entry.name,
      version: record ? record.version : null,
      description,
      tracked: Boolean(record),
      files: record ? Object.keys(record.files).length : 0,
      installedAt: record ? record.installedAt : null,
    });
  }
  return installed.sort((a, b) => (a.name < b.name ? -1 : 1));
}

/**
 * Check an installed plugin against its checksum manifest.
 * Reports tampered (hash differs), missing and extra files.
 */
function verifyInstalled(targetDir, name) {
  const dest = path.join(targetDir, name);
  const record = readInstallRecord(targetDir, name);
  if (!record) {
    return { name, ok: false, tracked: false, tampered: [], missing: [], extra: [], problems: [`No ${CHECKSUM_FILE} for "${name}"; it was not installed by PB-7 or the record was deleted.`] };
  }
  const tampered = [];
  const missing = [];
  for (const [rel, expected] of Object.entries(record.files)) {
    const absolute = path.join(dest, rel);
    if (!fs.existsSync(absolute)) missing.push(rel);
    else if (sha256(fs.readFileSync(absolute)) !== expected) tampered.push(rel);
  }
  const extra = listFiles(dest).filter((rel) => rel !== CHECKSUM_FILE && !(rel in record.files));
  const ok = tampered.length === 0 && missing.length === 0 && extra.length === 0;
  return { name, ok, tracked: true, version: record.version, tampered, missing, extra, problems: [] };
}

/**
 * Remove an installed plugin. Only files listed in the checksum manifest
 * (plus the manifest itself) are deleted; anything else is left in place
 * and reported.
 */
function uninstallPlugin(targetDir, name) {
  const dest = path.join(targetDir, name);
  const record = readInstallRecord(targetDir, name);
  if (!record) throw new Error(`"${name}" has no ${CHECKSUM_FILE} in ${targetDir}; refusing to delete untracked files.`);
  const removed = [];
  for (const rel of Object.keys(record.files)) {
    const absolute = path.join(dest, rel);
    if (fs.existsSync(absolute)) {
      fs.rmSync(absolute);
      removed.push(rel);
    }
  }
  fs.rmSync(path.join(dest, CHECKSUM_FILE), { force: true });
  // Prune directories that are now empty, deepest first.
  const dirs = [];
  const collect = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        collect(path.join(current, entry.name));
        dirs.push(path.join(current, entry.name));
      }
    }
  };
  if (fs.existsSync(dest)) collect(dest);
  for (const dir of dirs) {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  }
  let kept = [];
  if (fs.existsSync(dest)) {
    kept = listFiles(dest);
    if (kept.length === 0 && fs.readdirSync(dest).length === 0) fs.rmdirSync(dest);
  }
  return { name, removed: removed.sort(), kept };
}

/* ------------------------------------------------------------------ */
/* Catalog: scan, BM25-style search, recommend                         */
/* ------------------------------------------------------------------ */

const STOPWORDS = new Set(['a', 'an', 'the', 'for', 'to', 'of', 'and', 'or', 'in', 'on', 'with', 'my', 'me', 'i', 'need', 'want', 'help', 'please', 'that', 'this', 'it', 'is']);

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1 && !STOPWORDS.has(token));
}

/** Scan a folder whose subfolders are plugin bundles. */
function scanCatalog(dir) {
  if (!fs.existsSync(dir)) return [];
  const entries = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const bundleDir = path.join(dir, entry.name);
    if (!fs.existsSync(path.join(bundleDir, MANIFEST_FILE))) continue;
    const result = validatePlugin(bundleDir);
    const manifest = result.manifest || {};
    entries.push({
      name: manifest.name || entry.name,
      version: manifest.version || null,
      description: manifest.description || '',
      author: typeof manifest.author === 'string' ? manifest.author : (manifest.author && manifest.author.name) || '',
      keywords: Array.isArray(manifest.keywords) ? manifest.keywords : [],
      components: {
        skills: result.components.skills.map((s) => s.name),
        agents: result.components.agents.map((a) => a.name),
        commands: result.components.commands.map((c) => c.name),
        mcpServers: result.components.mcpServers,
      },
      score: result.score,
      ok: result.ok,
      path: bundleDir,
    });
  }
  return entries.sort((a, b) => (a.name < b.name ? -1 : 1));
}

function catalogDocument(entry) {
  // Name and keywords are repeated so they weigh more than prose.
  const parts = [
    entry.name, entry.name, entry.name.replace(/-/g, ' '),
    entry.description,
    ...(entry.keywords || []), ...(entry.keywords || []),
    ...entry.components.skills, ...entry.components.agents,
    ...entry.components.commands, ...entry.components.mcpServers,
  ];
  return tokenize(parts.join(' '));
}

/**
 * Rank catalog entries for a query with BM25 scoring.
 * Each result carries the matched terms as its reason.
 */
function searchCatalog(entries, query, options = {}) {
  const limit = options.limit || 10;
  const queryTerms = [...new Set(tokenize(query))];
  if (queryTerms.length === 0 || entries.length === 0) return [];
  const docs = entries.map(catalogDocument);
  const avgLength = docs.reduce((sum, d) => sum + d.length, 0) / docs.length || 1;
  const docFreq = new Map();
  for (const doc of docs) {
    for (const term of new Set(doc)) docFreq.set(term, (docFreq.get(term) || 0) + 1);
  }
  const k1 = 1.4;
  const b = 0.75;
  const results = entries.map((entry, i) => {
    const doc = docs[i];
    const freq = new Map();
    for (const term of doc) freq.set(term, (freq.get(term) || 0) + 1);
    let score = 0;
    const matched = [];
    for (const term of queryTerms) {
      const tf = freq.get(term) || 0;
      if (tf === 0) continue;
      matched.push(term);
      const df = docFreq.get(term) || 0;
      const idf = Math.log(1 + (entries.length - df + 0.5) / (df + 0.5));
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.length) / avgLength)));
    }
    return { ...entry, rank: Number(score.toFixed(4)), matchedTerms: matched };
  });
  return results
    .filter((r) => r.matchedTerms.length > 0)
    .sort((a, b2) => b2.rank - a.rank || (a.name < b2.name ? -1 : 1))
    .slice(0, limit)
    .map((r) => ({
      ...r,
      reason: `Matched ${r.matchedTerms.map((t) => `"${t}"`).join(', ')} in name, keywords or description.`,
    }));
}

/** Recommend plugins for a free-text task description. */
function recommendForTask(entries, task, options = {}) {
  return searchCatalog(entries, task, options);
}

module.exports = {
  VERSION,
  MANIFEST_FILE,
  CHECKSUM_FILE,
  DEFAULT_LIMITS,
  parseFrontMatter,
  listFiles,
  scanSecrets,
  redact,
  checkManifest,
  checkMcpConfig,
  isSafeRelativePath,
  validatePlugin,
  scaffoldFiles,
  scaffoldPlugin,
  crc32,
  writeZip,
  readZip,
  isSafeZipEntry,
  extractZip,
  packFileList,
  packPlugin,
  verifyPack,
  installPlugin,
  listInstalled,
  verifyInstalled,
  uninstallPlugin,
  scanCatalog,
  searchCatalog,
  recommendForTask,
  tokenize,
  sha256,
};
