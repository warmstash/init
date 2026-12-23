import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(pkgDir, "dist", "cli.mjs");

function runCli(args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [cliPath, ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: (e.stdout ?? "").toString(),
      stderr: (e.stderr ?? "").toString(),
    };
  }
}

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "warmstash-init-test-"));
  const wfDir = path.join(dir, ".github", "workflows");
  fs.mkdirSync(wfDir, { recursive: true });
  fs.writeFileSync(path.join(dir, "Cargo.lock"), "version = 3\n", "utf8");
  fs.writeFileSync(
    path.join(wfDir, "ci.yml"),
    `name: CI
on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: Swatinem/rust-cache@v2
      - run: cargo test
`,
    "utf8",
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@warmstash.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "WarmStash Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  return dir;
}

test("CLI --dry-run, --json, and --revert-diff leave files untouched", () => {
  const dir = initTempGitRepo();
  try {
    const dry = runCli(["--dry-run"], dir);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /warmstash · init/);
    assert.match(dry.stdout, /rust/);
    assert.match(dry.stdout, /\+.*uses: warmstash\/cache@v1/);

    const rev = runCli(["--dry-run", "--revert-diff"], dir);
    assert.equal(rev.status, 0, rev.stderr);
    assert.match(rev.stdout, /1-commit revert preview/);
    assert.match(rev.stdout, /\+.*Swatinem\/rust-cache@v2/);

    const json = runCli(["--dry-run", "--json"], dir);
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout) as { workflows: Array<{ changed: boolean }> };
    assert.equal(parsed.workflows[0]?.changed, true);

    const wfContent = fs.readFileSync(path.join(dir, ".github", "workflows", "ci.yml"), "utf8");
    assert.match(wfContent, /Swatinem\/rust-cache@v2/, "dry-run must not edit files");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --branch rejects dirty tree, commits cleanly on trial branch, and is idempotent on rerun", () => {
  const dir = initTempGitRepo();
  try {
    // Dirty working tree rejected
    fs.writeFileSync(path.join(dir, "dirty.txt"), "wip", "utf8");
    const dirtyRes = runCli(["--branch"], dir);
    assert.equal(dirtyRes.status, 1);
    assert.match(dirtyRes.stderr, /uncommitted changes/);
    fs.rmSync(path.join(dir, "dirty.txt"));

    // Clean branch commit succeeds
    const branchRes = runCli(["--branch", "--json"], dir);
    assert.equal(branchRes.status, 0, branchRes.stderr);
    const out = JSON.parse(branchRes.stdout) as { branch: string; commit: string; revertCommand: string };
    assert.equal(out.branch, "try/warmstash-cache");
    assert.match(out.revertCommand, /^git revert [0-9a-f]+$/);

    const currentBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
    assert.equal(currentBranch, "try/warmstash-cache");

    // Second run is idempotent
    const second = runCli(["--dry-run"], dir);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /already use warmstash\/cache@v1/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --apply edits workflow in place", () => {
  const dir = initTempGitRepo();
  try {
    const res = runCli(["--apply"], dir);
    assert.equal(res.status, 0, res.stderr);
    const wf = fs.readFileSync(path.join(dir, ".github", "workflows", "ci.yml"), "utf8");
    assert.match(wf, /uses: warmstash\/cache@v1/);
    assert.match(wf, /id-token: write/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI ignores symlinked workflow files and refuses unsafe branch/measure flags", () => {
  const dir = initTempGitRepo();
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "warmstash-outside-"));
  const outsideFile = path.join(outsideDir, "secret.yml");
  const originalOutside = `name: External\non: [push]\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/cache@v4\n`;
  fs.writeFileSync(outsideFile, originalOutside, "utf8");
  fs.symlinkSync(outsideFile, path.join(dir, ".github", "workflows", "evil.yml"));
  try {
    const dry = runCli(["--dry-run", "--json"], dir);
    assert.equal(dry.status, 0, dry.stderr);
    const parsed = JSON.parse(dry.stdout) as { workflows: Array<{ file: string }> };
    assert.deepEqual(
      parsed.workflows.map((w) => w.file),
      [".github/workflows/ci.yml"],
    );

    const apply = runCli(["--apply"], dir);
    assert.equal(apply.status, 0, apply.stderr);
    assert.equal(fs.readFileSync(outsideFile, "utf8"), originalOutside);

    const badBranch = runCli(["--branch=--upload-pack=evil"], dir);
    assert.equal(badBranch.status, 1);
    assert.match(badBranch.stderr, /Invalid branch name/);

    const badMeasure = runCli(["--measure=--repo=attacker/repo"], dir);
    assert.equal(badMeasure.status, 1);
    assert.match(badMeasure.stderr, /Invalid PR reference/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("CLI --mcp scaffolds project MCP configs, preserves existing entries, stays idempotent, and blocks symlinks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "warmstash-init-mcp-"));
  const outsideFile = path.join(os.tmpdir(), `warmstash-mcp-out-${Date.now()}.json`);
  try {
    // Seed existing configs for Claude Code, VS Code, and Codex.
    fs.writeFileSync(
      path.join(dir, ".mcp.json"),
      JSON.stringify({ mcpServers: { keep: { command: "keep", args: [] } } }),
      "utf8",
    );
    fs.mkdirSync(path.join(dir, ".vscode"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".vscode", "mcp.json"),
      JSON.stringify({ servers: { existing: { type: "stdio", command: "x", args: [] } } }),
      "utf8",
    );
    fs.mkdirSync(path.join(dir, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".codex", "config.toml"),
      '# User comment\n[mcp_servers.other]\ncommand = "other"\n',
      "utf8",
    );

    // Dry-run does not modify files.
    const dry = runCli(["--mcp", "--dry-run", "--json"], dir);
    assert.equal(dry.status, 0, dry.stderr);
    const dryOut = JSON.parse(dry.stdout) as { mcp: Array<{ status: string }> };
    assert.ok(dryOut.mcp.length >= 4);
    assert.equal(fs.existsSync(path.join(dir, ".agents", "plugins", "warmstash", "plugin.json")), false);

    // Apply scaffolds/merges all 4 clients even with zero workflow files.
    const applied = runCli(["--mcp", "--apply", "--json"], dir);
    assert.equal(applied.status, 0, applied.stderr);
    const mcpJson = JSON.parse(fs.readFileSync(path.join(dir, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    assert.ok(mcpJson.mcpServers["keep"]);
    assert.ok(mcpJson.mcpServers["warmstash"]);

    const vsJson = JSON.parse(fs.readFileSync(path.join(dir, ".vscode", "mcp.json"), "utf8")) as {
      servers: Record<string, { type: string }>;
    };
    assert.ok(vsJson.servers["existing"]);
    assert.equal(vsJson.servers["warmstash"]?.type, "stdio");

    const codexToml = fs.readFileSync(path.join(dir, ".codex", "config.toml"), "utf8");
    assert.match(codexToml, /# User comment/);
    assert.match(codexToml, /\[mcp_servers\.other\]/);
    assert.match(codexToml, /\[mcp_servers\.warmstash\]/);
    assert.ok(fs.existsSync(path.join(dir, ".agents", "plugins", "warmstash", "mcp_config.json")));

    // Second run is idempotent.
    const rerun = runCli(["--mcp", "--apply", "--json"], dir);
    assert.equal(rerun.status, 0, rerun.stderr);
    const rerunOut = JSON.parse(rerun.stdout) as { changed: boolean; mcp: Array<{ status: string }> };
    assert.equal(rerunOut.changed, false);
    assert.ok(rerunOut.mcp.every((m) => m.status === "unchanged"));

    // Symlink target is refused.
    fs.writeFileSync(outsideFile, "{}", "utf8");
    fs.rmSync(path.join(dir, ".mcp.json"));
    fs.symlinkSync(outsideFile, path.join(dir, ".mcp.json"));
    const sym = runCli(["--mcp", "--mcp-clients", "claude-code", "--apply"], dir);
    assert.equal(sym.status, 1);
    assert.match(sym.stderr, /symlink/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    if (fs.existsSync(outsideFile)) fs.rmSync(outsideFile, { force: true });
  }
});
