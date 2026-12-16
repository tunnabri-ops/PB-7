#!/usr/bin/env node
'use strict';
/** PB-7 command line interface. Run `pb7 help` for usage. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pb7 = require('./pb7');

const EXAMPLES_DIR = path.join(__dirname, '..', 'examples');

const HELP = `PB-7 — agent plugin bundle toolkit

Scaffold, validate, pack, install and catalogue plugin bundles for AI
coding agents. Local only, no account, and PB-7 never executes plugin
code, hooks or MCP servers from a bundle.

Usage:
  pb7 init <dir> [--name slug] [--description text] [--author name] [--force]
  pb7 validate <dir> [--json] [--fail-under <score>]
  pb7 pack <dir> [--out file.zip]
  pb7 verify-pack <file.zip> [--json]
  pb7 install <dir|file.zip> --to <plugins-dir> [--force]
  pb7 list --to <plugins-dir> [--json]
  pb7 verify <name> --to <plugins-dir> [--json]
  pb7 uninstall <name> --to <plugins-dir>
  pb7 search <words...> [--dir <catalog-dir>] [--limit n] [--json]
  pb7 demo
  pb7 serve [--port 4177]
  pb7 mcp
  pb7 help

A plugin bundle is a folder with plugin.json plus optional skills
(folders containing SKILL.md), agents and commands (Markdown with front
matter) and an MCP config. See README.md for the manifest format.
`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (['json', 'force'].includes(key)) flags[key] = true;
      else flags[key] = argv[++i];
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function printFindings(findings) {
  for (const f of findings) {
    console.log(`  ${f.severity === 'error' ? 'ERROR  ' : 'WARNING'} [${f.code}] ${f.message}`);
  }
}

function requireTarget(flags) {
  if (!flags.to) throw new Error('Pass --to <plugins-dir> (the folder plugins are installed into).');
  return flags.to;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const { positional, flags } = parseArgs(rest);

  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return 0;

    case 'init': {
      const dir = positional[0];
      if (!dir) throw new Error('Usage: pb7 init <dir> [--name slug]');
      const result = pb7.scaffoldPlugin(dir, {
        name: flags.name,
        description: flags.description,
        author: flags.author,
        force: flags.force,
      });
      const check = pb7.validatePlugin(dir);
      console.log(`Created plugin "${result.name}" in ${dir} (${result.files.length} files).`);
      console.log(`Validation score: ${check.score}/100`);
      return 0;
    }

    case 'validate': {
      const dir = positional[0] || '.';
      const result = pb7.validatePlugin(dir);
      if (flags.json) {
        console.log(JSON.stringify({
          ok: result.ok, score: result.score, findings: result.findings,
          components: result.components, files: result.files.length, totalBytes: result.totalBytes,
        }, null, 2));
      } else {
        const name = (result.manifest && result.manifest.name) || dir;
        console.log(`${name}: score ${result.score}/100 (${result.ok ? 'no errors' : 'has errors'}, ${result.files.length} files, ${result.totalBytes} bytes)`);
        printFindings(result.findings);
        if (result.findings.length === 0) console.log('  No findings.');
      }
      const failUnder = flags['fail-under'] === undefined ? null : Number(flags['fail-under']);
      if (failUnder !== null && result.score < failUnder) return 1;
      return result.ok ? 0 : 1;
    }

    case 'pack': {
      const dir = positional[0];
      if (!dir) throw new Error('Usage: pb7 pack <dir> [--out file.zip]');
      const check = pb7.validatePlugin(dir);
      if (!check.ok) {
        console.log(`Refusing to pack: ${dir} has validation errors (score ${check.score}/100).`);
        printFindings(check.findings.filter((f) => f.severity === 'error'));
        return 1;
      }
      const result = pb7.packPlugin(dir, flags.out);
      console.log(`Packed ${result.files.length} files into ${result.path} (${result.bytes} bytes, sha256 ${result.sha256.slice(0, 16)}...).`);
      return 0;
    }

    case 'verify-pack': {
      const file = positional[0];
      if (!file) throw new Error('Usage: pb7 verify-pack <file.zip>');
      const result = pb7.verifyPack(file);
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
      } else if (result.ok) {
        console.log(`${file}: OK — ${result.entries.length} entries, CRCs valid, paths safe (${result.bytes} bytes).`);
      } else {
        console.log(`${file}: PROBLEMS`);
        for (const problem of result.problems) console.log(`  ${problem}`);
      }
      return result.ok ? 0 : 1;
    }

    case 'install': {
      const source = positional[0];
      if (!source) throw new Error('Usage: pb7 install <dir|file.zip> --to <plugins-dir>');
      const result = pb7.installPlugin(source, requireTarget(flags), { force: flags.force });
      console.log(`Installed ${result.name}@${result.version || '?'} into ${result.dest} (${result.files.length} files, checksums recorded).`);
      return 0;
    }

    case 'list': {
      const installed = pb7.listInstalled(requireTarget(flags));
      if (flags.json) {
        console.log(JSON.stringify(installed, null, 2));
      } else if (installed.length === 0) {
        console.log('No plugins installed.');
      } else {
        for (const plugin of installed) {
          console.log(`${plugin.name}@${plugin.version || '?'} — ${plugin.description} (${plugin.files} tracked files${plugin.tracked ? '' : ', untracked'})`);
        }
      }
      return 0;
    }

    case 'verify': {
      const name = positional[0];
      if (!name) throw new Error('Usage: pb7 verify <name> --to <plugins-dir>');
      const result = pb7.verifyInstalled(requireTarget(flags), name);
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
      } else if (result.ok) {
        console.log(`${name}: OK — all tracked files match their checksums.`);
      } else {
        console.log(`${name}: PROBLEMS`);
        for (const p of result.problems) console.log(`  ${p}`);
        for (const f of result.tampered) console.log(`  tampered: ${f}`);
        for (const f of result.missing) console.log(`  missing:  ${f}`);
        for (const f of result.extra) console.log(`  extra:    ${f}`);
      }
      return result.ok ? 0 : 1;
    }

    case 'uninstall': {
      const name = positional[0];
      if (!name) throw new Error('Usage: pb7 uninstall <name> --to <plugins-dir>');
      const result = pb7.uninstallPlugin(requireTarget(flags), name);
      console.log(`Uninstalled ${name}: removed ${result.removed.length} tracked files.`);
      if (result.kept.length > 0) console.log(`Left untracked files in place: ${result.kept.join(', ')}`);
      return 0;
    }

    case 'search': {
      const query = positional.join(' ');
      if (!query) throw new Error('Usage: pb7 search <words...> [--dir <catalog-dir>]');
      const dir = flags.dir || EXAMPLES_DIR;
      const results = pb7.searchCatalog(pb7.scanCatalog(dir), query, { limit: Number(flags.limit) || 10 });
      if (flags.json) {
        console.log(JSON.stringify(results, null, 2));
      } else if (results.length === 0) {
        console.log(`No plugins in ${dir} match "${query}".`);
      } else {
        for (const r of results) {
          console.log(`${r.name}@${r.version || '?'} (rank ${r.rank}, validation ${r.score}/100) — ${r.description}`);
          console.log(`  ${r.reason}`);
        }
      }
      return 0;
    }

    case 'demo':
      return runDemo();

    case 'serve': {
      const { startServer } = require('./server');
      const port = Number(flags.port) || 4177;
      await startServer(port);
      console.log(`PB-7 studio: http://127.0.0.1:${port}/  (Ctrl+C to stop)`);
      return new Promise(() => {}); // serve until interrupted
    }

    case 'mcp': {
      require('./mcp').runStdio();
      return new Promise(() => {}); // serve until stdin closes
    }

    default:
      console.error(`Unknown command: ${command}\n`);
      console.log(HELP);
      return 2;
  }
}

/** Validate, pack, install, verify and search the bundled examples. */
function runDemo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb7-demo-'));
  try {
    console.log('PB-7 demo (bundled examples, temporary folder)\n');
    for (const name of ['code-review-helper', 'git-notes', 'broken-example']) {
      const result = pb7.validatePlugin(path.join(EXAMPLES_DIR, name));
      const errors = result.findings.filter((f) => f.severity === 'error').length;
      const warnings = result.findings.length - errors;
      console.log(`validate ${name}: ${result.score}/100 (${errors} errors, ${warnings} warnings)`);
    }
    const zipPath = path.join(tmp, 'code-review-helper.zip');
    const packed = pb7.packPlugin(path.join(EXAMPLES_DIR, 'code-review-helper'), zipPath);
    console.log(`pack code-review-helper: ${packed.files.length} files, ${packed.bytes} bytes, sha256 ${packed.sha256.slice(0, 16)}...`);
    const verified = pb7.verifyPack(zipPath);
    console.log(`verify-pack: ${verified.ok ? 'OK' : `problems: ${verified.problems.join(' ')}`}`);
    const pluginsDir = path.join(tmp, 'plugins');
    const installed = pb7.installPlugin(zipPath, pluginsDir);
    console.log(`install: ${installed.name}@${installed.version} into a fresh plugins folder (${installed.files.length} files)`);
    const check = pb7.verifyInstalled(pluginsDir, installed.name);
    console.log(`verify installed: ${check.ok ? 'OK — checksums match' : 'PROBLEMS'}`);
    const results = pb7.recommendForTask(pb7.scanCatalog(EXAMPLES_DIR), 'review my code before merging');
    console.log(`search "review my code before merging": ${results.map((r) => `${r.name} (${r.matchedTerms.join(', ')})`).join('; ') || 'no matches'}`);
    console.log('\nDemo complete. Try: pb7 init my-plugin && pb7 validate my-plugin');
    return 0;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(`Error: ${error.message}`);
      process.exitCode = 1;
    },
  );
}

module.exports = { main, HELP };
