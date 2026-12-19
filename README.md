# `@warmstash/init`

Migrate GitHub Actions workflows to [`warmstash/cache@v1`](https://github.com/warmstash/cache) locally (zero source code uploaded) and optionally open an isolated **Draft Benchmark PR** with a before/after receipt table and 1-command revert.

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
```

## What It Updates

- Replaces `actions/cache@*` (preserving `path`, `key`, `restore-keys`, `fail-on-cache-miss`; mapping `lookup-only: true` to `readonly: true`)
- Replaces `actions/cache/restore@*` and removes redundant `actions/cache/save@*`
- Replaces `Swatinem/rust-cache@*` (dropping rust-cache-only `with:` inputs)
- Strips `cache:` / `cache-dependency-path:` from `actions/setup-node` and `actions/setup-python`
- Sets `cache: false` on `actions/setup-go` and `enable-cache: false` on `astral-sh/setup-uv`
- Adds `permissions: { contents: read, id-token: write }` at top level and inside any migrated job overriding `permissions:`
- Leaves already-configured `warmstash/cache@` workflows untouched (idempotent)

## Safety

- **Zero runtime dependencies** (`node >= 20`).
- **100% local parsing** using line-preserving YAML rules.
- **Fail-open `gh` integration:** if `gh` is unavailable or unauthenticated, the local branch and commit are kept and exact push/PR commands are printed.
- **1-commit revert:** every PR description includes the exact `git revert <sha>` command.

## License

MIT — see [LICENSE](LICENSE).
