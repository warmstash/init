import { test } from "node:test";
import * as assert from "node:assert/strict";
import { formatUnifiedDiff, migrateWorkflowYaml } from "../src/migrator";

test("replaces actions/cache@v4, preserves path/key/restore-keys, maps lookup-only, strips unsupported inputs", () => {
  const input = `name: Node CI
on: [push, pull_request]

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Restore cache
        uses: actions/cache@v4
        with:
          path: |
            ~/.pnpm-store
            node_modules
          key: pnpm-\${{ hashFiles('pnpm-lock.yaml') }}
          restore-keys: |
            pnpm-
          lookup-only: true
          enableCrossOsArchive: true
          save-always: true
          upload-chunk-size: 67108864
      - run: pnpm build`;

  const res = migrateWorkflowYaml(input);
  assert.equal(res.changed, true);
  assert.equal(res.alreadyConfigured, false);
  assert.deepEqual(res.migratedJobs, ["build"]);
  assert.match(res.updatedYaml, /uses: warmstash\/cache@v1/);
  assert.match(res.updatedYaml, /readonly: true/);
  assert.match(res.updatedYaml, /path: \|/);
  assert.match(res.updatedYaml, /restore-keys: \|/);
  assert.doesNotMatch(res.updatedYaml, /lookup-only/);
  assert.doesNotMatch(res.updatedYaml, /enableCrossOsArchive/);
  assert.doesNotMatch(res.updatedYaml, /save-always/);
  assert.doesNotMatch(res.updatedYaml, /upload-chunk-size/);
  assert.match(res.updatedYaml, /id-token: write/);
  assert.ok(res.detectedModes.includes("pnpm"));
});

test("replaces actions/cache/restore and removes redundant actions/cache/save", () => {
  const input = `name: Split Cache
on: [push]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/cache/restore@v4
        with:
          path: target
          key: cargo-1
      - run: cargo test
      - uses: actions/cache/save@v4
        if: always()
        with:
          path: target
          key: cargo-1`;

  const res = migrateWorkflowYaml(input);
  assert.equal(res.changed, true);
  assert.match(res.updatedYaml, /uses: warmstash\/cache@v1/);
  assert.doesNotMatch(res.updatedYaml, /actions\/cache\/restore/);
  assert.doesNotMatch(res.updatedYaml, /actions\/cache\/save/);
  assert.match(res.updatedYaml, /run: cargo test/);
});

test("replaces Swatinem/rust-cache and drops rust-cache-only with: inputs", () => {
  const input = `name: Rust CI
on: [push]

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: dtolnay/rust-toolchain@stable
      - name: Cache Cargo
        uses: Swatinem/rust-cache@v2
        with:
          workspaces: "crates/a -> target"
          shared-key: "ci"
          cache-on-failure: true
          cache-all-crates: false
      - run: cargo test --workspace`;

  const res = migrateWorkflowYaml(input);
  assert.equal(res.changed, true);
  assert.match(res.updatedYaml, /name: Cache Cargo/);
  assert.match(res.updatedYaml, /uses: warmstash\/cache@v1/);
  assert.doesNotMatch(res.updatedYaml, /workspaces:/);
  assert.doesNotMatch(res.updatedYaml, /shared-key:/);
  assert.doesNotMatch(res.updatedYaml, /cache-on-failure:/);
  assert.doesNotMatch(res.updatedYaml, /with:/);
  assert.deepEqual(res.detectedModes, ["rust"]);
});

test("strips setup-node/setup-python cache, drops empty with:, disables setup-go and setup-uv caches", () => {
  const nodeInput = `name: Node
on: [push]
jobs:
  web:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          cache: pnpm
          cache-dependency-path: pnpm-lock.yaml
      - run: pnpm test`;

  const nodeRes = migrateWorkflowYaml(nodeInput);
  assert.match(nodeRes.updatedYaml, /uses: warmstash\/cache@v1/);
  assert.doesNotMatch(nodeRes.updatedYaml, /cache: pnpm/);
  assert.doesNotMatch(nodeRes.updatedYaml, /cache-dependency-path/);
  assert.doesNotMatch(nodeRes.updatedYaml, /\bwith:/);

  const goInput = `name: Go
on: [push]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-go@v5
        with:
          go-version: "1.23"
      - run: go test ./...`;

  const goRes = migrateWorkflowYaml(goInput);
  assert.match(goRes.updatedYaml, /cache: false/);
  assert.match(goRes.updatedYaml, /uses: warmstash\/cache@v1/);

  const uvInput = `name: Python uv
on: [push]
jobs:
  py:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: astral-sh/setup-uv@v5
        with:
          enable-cache: true
          cache-dependency-glob: "uv.lock"
      - run: uv sync --frozen && uv run pytest`;

  const uvRes = migrateWorkflowYaml(uvInput);
  assert.match(uvRes.updatedYaml, /enable-cache: false/);
  assert.doesNotMatch(uvRes.updatedYaml, /cache-dependency-glob/);
  assert.match(uvRes.updatedYaml, /uses: warmstash\/cache@v1/);
});

test("multi-job workflow skips non-build jobs and updates job-level permissions override", () => {
  const input = `name: CI
on: [push, pull_request]

permissions:
  contents: read

jobs:
  label:
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
    steps:
      - uses: actions/labeler@v5

  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
      - uses: dtolnay/rust-toolchain@stable
      - run: cargo build

  scalar-perm:
    runs-on: ubuntu-latest
    permissions: read-all
    steps:
      - uses: actions/checkout@v4
      - run: cargo test`;

  const res = migrateWorkflowYaml(input);
  assert.equal(res.changed, true);
  assert.deepEqual(res.migratedJobs, ["build", "scalar-perm"]);
  assert.deepEqual(res.skippedJobs, ["label"]);
  // Top-level permissions stay untouched; only build job-level permissions get id-token: write
  assert.equal((res.updatedYaml.match(/id-token: write/g) || []).length, 1);
  assert.match(res.updatedYaml, /permissions:\n  contents: read\n\njobs:/);
  assert.match(res.updatedYaml, /build:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n      id-token: write/);
  assert.ok(res.warnings.some((w) => w.includes("read-all")));
});

test("keeps top-level permissions: {} intact and scopes id-token: write strictly to migrated jobs", () => {
  const input = `name: Locked
on: [push, pull_request]

permissions: {}

jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/labeler@v5

  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: cargo build`;

  const res = migrateWorkflowYaml(input);
  assert.equal(res.changed, true);
  assert.deepEqual(res.migratedJobs, ["build"]);
  assert.deepEqual(res.skippedJobs, ["lint"]);
  assert.match(res.updatedYaml, /^permissions: \{\}$/m);
  assert.equal((res.updatedYaml.match(/id-token: write/g) || []).length, 1);
  assert.match(res.updatedYaml, /build:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n      id-token: write\n    steps:/);
});

test("preserves inherited workflow scopes at job level without broadening top-level permissions", () => {
  const input = `name: Scoped
on: [push]

permissions:
  contents: read
  checks: write

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/cache@v4

  notify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/github-script@v7`;

  const res = migrateWorkflowYaml(input);
  assert.equal(res.changed, true);
  assert.deepEqual(res.migratedJobs, ["build"]);
  assert.deepEqual(res.skippedJobs, ["notify"]);
  assert.match(res.updatedYaml, /^permissions:\n  contents: read\n  checks: write\n\njobs:/m);
  assert.equal((res.updatedYaml.match(/id-token: write/g) || []).length, 1);
  assert.match(
    res.updatedYaml,
    /build:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n      checks: write\n      id-token: write\n    steps:/,
  );
});

test("does not silently override explicit id-token: none", () => {
  const jobLevel = `name: JobNone
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: none
    steps:
      - uses: actions/checkout@v4
      - uses: actions/cache@v4`;
  const jobRes = migrateWorkflowYaml(jobLevel);
  assert.equal(jobRes.changed, true);
  assert.match(jobRes.updatedYaml, /id-token: none/);
  assert.doesNotMatch(jobRes.updatedYaml, /id-token: write/);
  assert.ok(jobRes.warnings.some((w) => w.includes("id-token: none")));

  const topLevel = `name: TopNone
on: [push]
permissions:
  contents: read
  id-token: none
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/cache@v4`;
  const topRes = migrateWorkflowYaml(topLevel);
  assert.equal(topRes.changed, true);
  assert.match(topRes.updatedYaml, /id-token: none/);
  assert.doesNotMatch(topRes.updatedYaml, /id-token: write/);
  assert.ok(topRes.warnings.some((w) => w.includes("id-token: none")));
});

test("skips workflows with privileged untrusted-PR triggers", () => {
  const cases = [
    `name: PRT\non: pull_request_target\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/cache@v4`,
    `name: WR\non: [push, workflow_run]\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/cache@v4`,
    `name: IC\non:\n  issue_comment:\n    types: [created]\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/cache@v4`,
    `name: InlineMap\non: { push: {}, pull_request_target: {} }\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/cache@v4`,
  ];
  for (const input of cases) {
    const res = migrateWorkflowYaml(input);
    assert.equal(res.changed, false);
    assert.deepEqual(res.migratedJobs, []);
    assert.ok(res.warnings.length > 0);
    assert.doesNotMatch(res.updatedYaml, /id-token: write/);
  }
});

test("preserves rust-cache lookup-only/save-if readonly semantics and warns on conditional saves", () => {
  const lookupOnly = `name: Rust RO
on: [push]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: Swatinem/rust-cache@v2
        with:
          lookup-only: true
          save-if: false
      - run: cargo check`;
  const roRes = migrateWorkflowYaml(lookupOnly);
  assert.match(roRes.updatedYaml, /readonly: true/);
  assert.equal((roRes.updatedYaml.match(/readonly: true/g) || []).length, 1);
  assert.doesNotMatch(roRes.updatedYaml, /lookup-only/);
  assert.doesNotMatch(roRes.updatedYaml, /save-if/);

  const condSaveIf = `name: Rust Cond
on: [push]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: Swatinem/rust-cache@v2
        with:
          save-if: \${{ github.ref == 'refs/heads/main' }}
      - run: cargo check`;
  const condRes = migrateWorkflowYaml(condSaveIf);
  assert.ok(condRes.warnings.some((w) => w.includes("save-if")));

  const condSplitSave = `name: Split Cond
on: [push]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/cache/restore@v4
        with:
          path: target
          key: k
      - uses: actions/cache/save@v4
        if: github.ref == 'refs/heads/main'
        with:
          path: target
          key: k`;
  const splitRes = migrateWorkflowYaml(condSplitSave);
  assert.ok(splitRes.warnings.some((w) => w.includes("conditional actions/cache/save")));
});

test("warns on SHA-pin downgrade and strips stale version comment", () => {
  const input = `name: Pinned
on: [push]
jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830 # v4.2.1
        with:
          path: target
          key: k`;
  const res = migrateWorkflowYaml(input);
  assert.equal(res.changed, true);
  assert.match(res.updatedYaml, /uses: warmstash\/cache@v1$/m);
  assert.doesNotMatch(res.updatedYaml, /# v4\.2\.1/);
  assert.ok(res.warnings.some((w) => w.includes("SHA-pinned")));
});

test("ignores uses: lines inside YAML block scalars and leaves empty workflows untouched", () => {
  const blockScalar = `name: Script
on: [push]
jobs:
  doc:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Print example
        run: |
          cat <<'EOF'
          uses: actions/cache@v4
          EOF`;
  const res = migrateWorkflowYaml(blockScalar);
  assert.equal(res.changed, false);
  assert.match(res.updatedYaml, /uses: actions\/cache@v4/);

  const emptyRes = migrateWorkflowYaml("");
  assert.equal(emptyRes.changed, false);
  assert.equal(emptyRes.updatedYaml, "");
});

test("idempotent when warmstash/cache@ is already present and formats unified diff with @@ hunks", () => {
  const input = `name: Already
on: [push]
permissions:
  contents: read
  id-token: write
jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: warmstash/cache@v1
      - run: cargo test`;

  const res = migrateWorkflowYaml(input);
  assert.equal(res.changed, false);
  assert.equal(res.alreadyConfigured, true);

  const forward = migrateWorkflowYaml(`name: Demo
on: [push]
jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/cache@v4`);
  const diff = formatUnifiedDiff(".github/workflows/ci.yml", forward.diffLines);
  assert.match(diff, /^--- a\/\.github\/workflows\/ci\.yml/m);
  assert.match(diff, /^\+\+\+ b\/\.github\/workflows\/ci\.yml/m);
  assert.match(diff, /^@@ -\d+,\d+ \+\d+,\d+ @@/m);
});

test("preserves comments and raw angle-bracket strings safely", () => {
  const input = `# Keep this top comment
name: "<img src=x onerror=alert(1)>"
on: [push]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # Keep step comment
      - uses: actions/cache@v4`;

  const res = migrateWorkflowYaml(input);
  assert.match(res.updatedYaml, /^# Keep this top comment/m);
  assert.match(res.updatedYaml, /# Keep step comment/);
  assert.match(res.updatedYaml, /<img src=x onerror=alert\(1\)>/);
});
