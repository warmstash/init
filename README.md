# `@warmstash/init`

[![WarmStash warm CI](https://warmstash.com/badges/warm-ci.svg)](https://warmstash.com/)
[![npm version](https://img.shields.io/npm/v/%40warmstash%2Finit)](https://www.npmjs.com/package/@warmstash/init)

Migrate GitHub Actions workflows to [WarmStash](https://warmstash.com/) ([`warmstash/cache@v1`](https://github.com/warmstash/cache)) locally (zero source code uploaded) and optionally open an isolated **Draft Benchmark PR** with a before/after timing receipt and 1-command revert.

Prefer no CLI? Use the zero-upload **[Browser Workflow Migrator](https://warmstash.com/migrate/)**.

## Usage

```bash
# Interactive menu
npx @warmstash/init

# Preview exact unified diff without writing files
npx @warmstash/init --dry-run

# Create a trial branch and open a draft benchmark PR
npx @warmstash/init --benchmark-pr

# Create draft PR, wait for Run 1 (seed) & Run 2 (warm), update receipt table
npx @warmstash/init --benchmark-pr --wait

# Measure an existing benchmark PR later
npx @warmstash/init --measure try/warmstash-cache

# Scaffold project-level local @warmstash/mcp configs (.mcp.json, .vscode/mcp.json, .codex/config.toml, .agents/plugins/warmstash/)
npx @warmstash/init --mcp --apply
```

## What It Updates

- Replaces `actions/cache@*` (preserving `path`, `key`, `restore-keys`, `fail-on-cache-miss`; mapping `lookup-only: true` to `readonly: true`) — see [WarmStash vs. `actions/cache`](https://warmstash.com/vs/actions-cache/) and [bypassing GitHub's 10 GB cache limit](https://warmstash.com/guides/github-actions-10gb-cache-limit/)
- Replaces `actions/cache/restore@*` and removes redundant `actions/cache/save@*`
- Replaces `Swatinem/rust-cache@*` (dropping rust-cache-only `with:` inputs) — see [WarmStash vs. `Swatinem/rust-cache`](https://warmstash.com/vs/rust-cache/) and [stopping Cargo rebuilds in GitHub Actions](https://warmstash.com/guides/cargo-rebuilds-github-actions/)
- Strips `cache:` / `cache-dependency-path:` from `actions/setup-node` and `actions/setup-python` — see [GitHub Actions monorepo caching](https://warmstash.com/guides/github-actions-monorepo-cache/) and the [`pnpm` preset](https://warmstash.com/presets/pnpm/)
- Sets `cache: false` on `actions/setup-go` ([Go preset](https://warmstash.com/presets/go/)) and `enable-cache: false` on `astral-sh/setup-uv` ([Python `uv` & `.venv` caching](https://warmstash.com/guides/python-uv-venv-github-actions-cache/))
- Adds `permissions: { contents: read, id-token: write }` only at job level on migrated jobs (preserving top-level `permissions: {}` and existing workflow scopes), and skips `pull_request_target`, `workflow_run`, and `issue_comment` workflows with a warning
- Leaves already-configured `warmstash/cache@` workflows untouched (idempotent)

## Safety

- **Zero runtime dependencies** (`node >= 20`).
- **100% local parsing** using line-preserving YAML rules.
- **Fail-open `gh` integration:** if `gh` is unavailable or unauthenticated, the local branch and commit are kept and exact push/PR commands are printed.
- **1-commit revert:** every PR description includes the exact `git revert <sha>` command.
- Read full [Security, Keyless OIDC & Fork-PR Isolation](https://warmstash.com/safety/) details and [Verified GitHub Actions Benchmarks](https://warmstash.com/benchmarks/).

## WarmStash Ecosystem & Docs

- [warmstash.com](https://warmstash.com/) — Fast copy-on-write caching for GitHub Actions (`ubuntu-latest`, macOS, Windows)
- [Action Reference & 29 Toolchain Presets](https://warmstash.com/docs/)
- [Verified Benchmarks](https://warmstash.com/benchmarks/)
- [Security & Keyless OIDC](https://warmstash.com/safety/)
- [Browser YAML Migrator](https://warmstash.com/migrate/)
- [`warmstash/cache`](https://github.com/warmstash/cache) · [`warmstash/xray`](https://github.com/warmstash/xray)

Opt-in README badge:

```markdown
[![WarmStash warm CI](https://warmstash.com/badges/warm-ci.svg)](https://warmstash.com/)
```

## License

MIT — see [LICENSE](LICENSE).
