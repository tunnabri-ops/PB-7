---
name: pb-7
description: Scaffold, validate, pack, install and catalogue AI-agent plugin bundles (plugin.json manifests with skills, agents, commands and MCP configs) using the PB-7 CLI or MCP server. Use when creating a plugin bundle, checking one before sharing, packaging it as a deterministic ZIP, installing it with checksum verification, or searching a folder of bundles for a task.
---

# PB-7 — agent plugin bundle toolkit

PB-7 works on plugin bundle folders: a `plugin.json` manifest plus
optional skills (folders with `SKILL.md`), agents and commands (Markdown
with front matter) and an MCP config. It never executes plugin code,
hooks or MCP servers.

## CLI

```sh
node src/cli.js init my-plugin                 # scaffold (validates 100/100)
node src/cli.js validate my-plugin --json      # score + findings
node src/cli.js validate my-plugin --fail-under 90   # CI gate
node src/cli.js pack my-plugin --out my-plugin.zip   # deterministic ZIP
node src/cli.js verify-pack my-plugin.zip      # CRCs, zip-slip, manifest
node src/cli.js install my-plugin.zip --to ~/.agent-plugins
node src/cli.js list --to ~/.agent-plugins
node src/cli.js verify my-plugin --to ~/.agent-plugins   # tamper check
node src/cli.js uninstall my-plugin --to ~/.agent-plugins
node src/cli.js search code review             # catalog search with reasons
node src/cli.js demo                           # end-to-end example run
node src/cli.js serve                          # studio on 127.0.0.1:4177
```

## MCP

Run `node src/cli.js mcp` for an MCP stdio server with read-only tools:
`validate_plugin`, `check_manifest`, `search_catalog`, `pack_info`,
`scaffold_preview`.

## Rules worth remembering

- Manifest `name` is a lowercase slug; `version` is semver.
- Component paths must stay inside the bundle; escaping symlinks fail.
- MCP env values must be `${VAR}` references, never literal secrets.
- Installs are checksum-tracked; uninstall removes only tracked files.
- Validation is static. A 100/100 score means well-formed, not trustworthy
  — still read a bundle before using it.
