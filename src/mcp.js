'use strict';
/**
 * PB-7 MCP stdio server (JSON-RPC 2.0, newline-delimited).
 * Tools only read and report; none of them executes plugin code, hooks
 * or MCP servers from a bundle.
 */
const fs = require('node:fs');
const path = require('node:path');
const pb7 = require('./pb7');

const EXAMPLES_DIR = path.join(__dirname, '..', 'examples');

const TOOLS = [
  {
    name: 'validate_plugin',
    description: 'Validate a plugin bundle folder on disk. Returns score (0-100), ok flag and severity findings. Never executes plugin code.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    run: (a) => {
      const result = pb7.validatePlugin(a.path);
      return JSON.stringify({ ok: result.ok, score: result.score, findings: result.findings, components: result.components }, null, 2);
    },
  },
  {
    name: 'check_manifest',
    description: 'Check a plugin.json manifest object against the PB-7 schema (slug, semver, components, path safety). Schema only; no files are read.',
    inputSchema: { type: 'object', properties: { manifest: { type: 'object' } }, required: ['manifest'] },
    run: (a) => {
      const findings = [
        ...pb7.checkManifest(a.manifest),
        ...pb7.scanSecrets(JSON.stringify(a.manifest), 'plugin.json'),
      ];
      return JSON.stringify({ ok: !findings.some((f) => f.severity === 'error'), findings }, null, 2);
    },
  },
  {
    name: 'search_catalog',
    description: 'Search a folder of plugin bundles (default: the bundled examples) by keyword or task description. Returns ranked matches with matched-term reasons.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, dir: { type: 'string' }, limit: { type: 'number' } },
      required: ['query'],
    },
    run: (a) => JSON.stringify(
      pb7.searchCatalog(pb7.scanCatalog(a.dir || EXAMPLES_DIR), a.query, { limit: a.limit || 10 }),
      null, 2,
    ),
  },
  {
    name: 'pack_info',
    description: 'Inspect a packed plugin .zip: entries, CRC status, entry safety and manifest summary. Does not extract anything.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    run: (a) => {
      if (!fs.existsSync(a.path)) throw new Error(`No such file: ${a.path}`);
      return JSON.stringify(pb7.verifyPack(a.path), null, 2);
    },
  },
  {
    name: 'scaffold_preview',
    description: 'Preview the files "pb7 init" would create for a new plugin (manifest and file list). Writes nothing.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, description: { type: 'string' }, author: { type: 'string' } },
      required: ['name'],
    },
    run: (a) => {
      const files = pb7.scaffoldFiles(a);
      return JSON.stringify({
        files: Object.keys(files).sort(),
        manifest: JSON.parse(files['plugin.json']),
      }, null, 2);
    },
  },
];

function handle(msg) {
  const { id, method, params } = msg;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: (params && params.protocolVersion) || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'pb-7', version: pb7.VERSION },
      });
    case 'notifications/initialized':
      return null;
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === (params && params.name));
      if (!tool) return fail(-32602, `unknown tool: ${params && params.name}`);
      try {
        return reply({ content: [{ type: 'text', text: String(tool.run(params.arguments || {})) }] });
      } catch (e) {
        return reply({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
      }
    }
    default:
      if (id === undefined) return null;
      return fail(-32601, `method not found: ${method}`);
  }
}

function runStdio(input = process.stdin, output = process.stdout) {
  output.on('error', () => {}); // client closed the pipe; exit quietly
  let buffer = '';
  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let response;
      try {
        response = handle(JSON.parse(line));
      } catch (e) {
        response = { jsonrpc: '2.0', id: null, error: { code: -32700, message: `parse error: ${e.message}` } };
      }
      if (response) output.write(`${JSON.stringify(response)}\n`);
    }
  });
}

if (require.main === module) runStdio();

module.exports = { TOOLS, handle, runStdio };
