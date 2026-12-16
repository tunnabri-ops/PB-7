# PB-7

Agent plugin bundle toolkit: scaffold, validate, pack, install and
catalogue plugin bundles for AI coding agents — locally, with no account,
and without ever executing plugin code.

A plugin bundle is a folder with a `plugin.json` manifest plus optional
components: skills (folders containing `SKILL.md`), agents and commands
(Markdown files with front matter), and an MCP server config. PB-7 gives
those bundles the boring-but-essential tooling around them: a validator
with a 0–100 score, deterministic packaging, checksum-verified installs,
and searchable catalogs.

Inspired by https://github.com/openai/plugins

## Requirements

Node.js 18 or newer. Zero dependencies — there is nothing to install.

## Quick start

```sh
git clone <this-repo> pb-7
cd pb-7

node src/cli.js demo                 # validate, pack, install, search the examples
node src/cli.js init my-plugin       # scaffold a new bundle (validates 100/100)
node src/cli.js validate my-plugin   # score + findings
node src/cli.js pack my-plugin --out my-plugin.zip
node src/cli.js verify-pack my-plugin.zip
node src/cli.js install my-plugin.zip --to ~/.agent-plugins
node src/cli.js list --to ~/.agent-plugins
node src/cli.js verify my-plugin --to ~/.agent-plugins
node src/cli.js search code review    # search the bundled example catalog
node src/cli.js serve                 # local web studio on 127.0.0.1:4177
```

Or link the CLI as `pb7` with `npm link`, then use `pb7 <command>`.

## The manifest format

`plugin.json` at the bundle root:

```json
{
  "name": "code-review-helper",
  "version": "1.2.0",
  "description": "Structured code review checklists for AI coding agents.",
  "author": "Your Name",
  "license": "MIT",
  "keywords": ["code-review", "quality"],
  "components": {
    "skills": ["skills/code-review"],
    "agents": ["agents/reviewer.md"],
    "commands": ["commands/review.md"],
    "mcp": "mcp.json"
  }
}
```

- `name` — required, lowercase slug (`a-z`, `0-9`, hyphens).
- `version` — required, semantic versioning (`1.2.0`).
- `description` — required; say what the plugin does.
- `author`, `license`, `keywords` — recommended; missing values are
  warnings. `author` may be a string or `{ "name": "..." }`.
- `components.skills` — folders, each containing a `SKILL.md` whose front
  matter has `name` (matching the folder) and `description`.
- `components.agents` / `components.commands` — Markdown files whose front
  matter has `description` (and `name` for agents; commands fall back to
  the file name).
- `components.mcp` — path to an MCP config:
  `{ "servers": { "name": { "command": "node", "args": ["server.js"], "env": { "API_KEY": "${API_KEY}" } } } }`.
  Env values must be `${VAR}` references, never literal secrets.

All component paths must stay inside the bundle.

## What the validator checks

`pb7 validate <dir>` prints a score (100 minus 15 per error, 5 per
warning) and severity findings; `--json` for machine output,
`--fail-under <score>` as a CI gate. Checks include:

- Manifest schema: slug name, semver version, required/recommended fields.
- Referenced paths exist and stay inside the bundle — `../` escapes,
  absolute paths and escaping symlinks are errors.
- `SKILL.md` / agent / command front matter (`name`, `description`) and
  duplicate component names.
- MCP config: command present, shell metacharacters in the command
  flagged, `args` shape, env values that look like literal secrets are
  errors (only `${VAR}` references allowed).
- Secret scan across text files for common API-key, token and private-key
  shapes. Findings redact the matched value.
- Per-file and total size limits, missing `README.md` / `LICENSE`
  warnings.

## Packing and installing

- `pb7 pack` writes a deterministic ZIP (store method, sorted entries,
  fixed timestamp, CRC-32 per entry), excluding `.git`, `node_modules`
  and `*.zip`. The same folder always produces a byte-identical archive.
- `pb7 verify-pack` reads the central directory and checks CRCs, entry
  path safety (zip-slip) and the manifest. Extraction refuses unsafe
  entries.
- `pb7 install <dir|file.zip> --to <plugins-dir>` installs into
  `<plugins-dir>/<name>` and records a SHA-256 checksum manifest
  (`.pb7-manifest.json`). It refuses to overwrite without `--force`.
- `pb7 verify <name> --to <plugins-dir>` reports tampered, missing and
  extra files. `pb7 uninstall` removes only the files the checksum
  manifest lists and leaves anything else in place.

## Catalog search

`pb7 search <words...> [--dir <catalog-dir>]` scans a folder of bundles
(the bundled `examples/` by default) and ranks them with BM25-style
scoring over names, keywords, descriptions and component names. Each
result explains itself with the matched terms, so it works as a
"recommend a plugin for this task" query too.

## Web studio

`pb7 serve` starts a local studio on `http://127.0.0.1:4177/`: paste a
manifest and validate it, or browse and search the example catalog with
validation scores. It binds `127.0.0.1` only.

## MCP server

`pb7 mcp` speaks MCP over stdio (JSON-RPC 2.0) with five read-only tools:
`validate_plugin`, `check_manifest`, `search_catalog`, `pack_info` and
`scaffold_preview`. Point your agent client at `node src/cli.js mcp`.

## Examples

- `examples/code-review-helper` — skill, agent, command and MCP config;
  validates 100/100.
- `examples/git-notes` — skill and command; validates 100/100.
- `examples/broken-example` — deliberately invalid (bad slug and version,
  missing skill, duplicate commands, unsafe MCP config, missing
  README/LICENSE) so you can see real validator findings. Its MCP env
  value is a fake literal that demonstrates the literal-secret rule.

## Limits, honestly

- PB-7 is not affiliated with OpenAI or any agent vendor. The bundle
  format is documented above and is PB-7's own; other tools may use
  different layouts.
- PB-7 never executes plugin code, hooks or MCP servers from a bundle.
  Validation is static: it can catch malformed manifests, escaping paths
  and credential-shaped strings, but it cannot prove a plugin is safe or
  that its instructions are good. Read bundles before trusting them.
- ZIP packing uses the store method only (no compression), so archives
  are roughly the size of the folder. `verify-pack` and install likewise
  read stored entries; archives compressed by other tools are reported,
  not inflated.
- The studio is a local tool bound to `127.0.0.1`, not a hosted service;
  manifest validation there is schema-only because a pasted manifest has
  no files to inspect.
- The secret scan matches common credential shapes; it is a safety net,
  not a guarantee that a bundle contains no secrets.

## Development

```sh
npm test        # node --test, zero dependencies
npm run demo
npm start       # studio
```

## License

MIT — see [LICENSE](LICENSE).
