'use strict';
/**
 * PB-7 local web studio. Binds 127.0.0.1 only; it is a local tool, not a
 * hosted service. It validates pasted manifests and browses the bundled
 * example catalog. It never executes plugin code.
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const pb7 = require('./pb7');

const EXAMPLES_DIR = path.join(__dirname, '..', 'examples');
const INDEX_FILE = path.join(__dirname, '..', 'public', 'index.html');
const MAX_BODY_BYTES = 256 * 1024;

function sendJson(res, status, value) {
  const body = JSON.stringify(value, null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function catalogWithFindings() {
  return pb7.scanCatalog(EXAMPLES_DIR).map((entry) => {
    const result = pb7.validatePlugin(entry.path);
    return { ...entry, findings: result.findings };
  });
}

function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(fs.readFileSync(INDEX_FILE, 'utf8'));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, { ok: true, name: 'pb-7', version: pb7.VERSION });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/catalog') {
        sendJson(res, 200, { plugins: catalogWithFindings() });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/search') {
        const query = url.searchParams.get('q') || '';
        const results = pb7.searchCatalog(pb7.scanCatalog(EXAMPLES_DIR), query);
        sendJson(res, 200, { query, results });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/validate-manifest') {
        const body = JSON.parse((await readBody(req)) || '{}');
        let manifest = body.manifest;
        if (typeof body.manifestText === 'string') {
          try {
            manifest = JSON.parse(body.manifestText);
          } catch (e) {
            sendJson(res, 200, {
              ok: false,
              score: 0,
              findings: [{ severity: 'error', code: 'manifest-invalid-json', path: 'plugin.json', message: `Manifest is not valid JSON: ${e.message}` }],
            });
            return;
          }
        }
        if (manifest === undefined) {
          sendJson(res, 400, { error: 'Send {"manifest": {...}} or {"manifestText": "..."}.' });
          return;
        }
        const findings = [
          ...pb7.checkManifest(manifest),
          ...pb7.scanSecrets(JSON.stringify(manifest), 'plugin.json'),
        ];
        sendJson(res, 200, {
          ok: !findings.some((f) => f.severity === 'error'),
          score: Math.max(0, 100 - findings.reduce((sum, f) => sum + (f.severity === 'error' ? 15 : 5), 0)),
          findings,
          note: 'Schema check only: pasted manifests have no files to inspect. Use "pb7 validate <folder>" for the full bundle check.',
        });
        return;
      }
      sendJson(res, 404, { error: `No route for ${req.method} ${url.pathname}.` });
    } catch (e) {
      sendJson(res, 500, { error: e.message });
    }
  });
}

function startServer(port = 4177) {
  const server = createServer();
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

if (require.main === module) {
  const port = Number(process.argv[2]) || 4177;
  startServer(port).then(() => {
    console.log(`PB-7 studio: http://127.0.0.1:${port}/`);
  });
}

module.exports = { createServer, startServer, EXAMPLES_DIR };
