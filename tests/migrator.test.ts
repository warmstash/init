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
  // Top-level permissions updated AND build job-level permissions updated
  assert.equal((res.updatedYaml.match(/id-token: write/g) || []).length, 2);
  assert.ok(res.warnings.some((w) => w.includes("read-all")));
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
