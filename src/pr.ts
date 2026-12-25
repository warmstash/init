import { execFileSync } from "node:child_process";
import * as path from "node:path";
import {
  formatDelta,
  formatDurationMs,
  hasControlChars,
  shellQuote,
  stripControlChars,
} from "./ui";

export const BENCHMARK_MARKER_START = "<!-- warmstash-benchmark-table:start -->";
export const BENCHMARK_MARKER_END = "<!-- warmstash-benchmark-table:end -->";

const BRANCH_NAME_RE = /^[A-Za-z0-9._/-]+$/;
const PR_NUMBER_RE = /^[1-9]\d{0,9}$/;
const GITHUB_PR_URL_RE =
  /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d{0,9}\/?$/;
const SAFE_GITHUB_URL_RE = /^https:\/\/github\.com\/[^\s()<>]+$/;

export function validateBranchName(raw: string, label: string = "branch name"): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${label}: cannot be empty`);
  }
  if (trimmed.length > 200) {
    throw new Error(`Invalid ${label}: exceeds 200 characters`);
  }
  if (
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.startsWith(".") ||
    trimmed.endsWith(".") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("@{") ||
    trimmed.endsWith(".lock") ||
    !BRANCH_NAME_RE.test(trimmed)
  ) {
    throw new Error(`Invalid ${label}: "${trimmed}"`);
  }
  return trimmed;
}

export function validatePrRef(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    throw new Error(`Invalid PR reference: "${trimmed}"`);
  }
  if (/^\d+$/.test(trimmed)) {
    if (!PR_NUMBER_RE.test(trimmed)) {
      throw new Error(`Invalid PR reference: "${trimmed}"`);
    }
    return trimmed;
  }
  if (GITHUB_PR_URL_RE.test(trimmed)) {
    return trimmed;
  }
  return validateBranchName(trimmed, "PR reference");
}

function sanitizeMarkdownInline(s: string): string {
  return stripControlChars(s, "", true)
    .replace(/\n+/g, " ")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`/g, "'")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

function sanitizeMarkdownTableCell(s: string): string {
  return sanitizeMarkdownInline(s).replace(/\|/g, "\\|");
}

function isSafeGithubUrl(url: string | undefined): url is string {
  return Boolean(url && SAFE_GITHUB_URL_RE.test(url));
}

export interface WorkflowMigrationSummary {
  file: string;
  migratedJobs: string[];
  changes: string[];
  warnings: string[];
}

export interface WorkflowBenchmarkRow {
  file: string;
  baselineMs?: number;
  baselineSampleCount?: number;
  run1Ms?: number;
  run1Url?: string;
  run2Ms?: number;
  run2Url?: string;
}

export interface GhAvailability {
  installed: boolean;
  authenticated: boolean;
}

function runCmd(
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs: number = 15_000,
): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(bin, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
    });
    return { ok: true, stdout: stdout.trim(), stderr: "" };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: (e.stdout ?? "").toString().trim(),
      stderr: (e.stderr ?? e.message ?? "").toString().trim(),
    };
  }
}

export function checkGitRepo(cwd: string): {
  isRepo: boolean;
  repoRoot: string;
  isClean: boolean;
  currentBranch: string;
  defaultBranch: string;
} {
  const rootRes = runCmd("git", ["rev-parse", "--show-toplevel"], cwd);
  if (!rootRes.ok || !rootRes.stdout) {
    return { isRepo: false, repoRoot: cwd, isClean: false, currentBranch: "", defaultBranch: "main" };
  }
  const repoRoot = rootRes.stdout;
  const statusRes = runCmd("git", ["status", "--porcelain"], repoRoot);
  const branchRes = runCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
  const currentBranch = branchRes.ok ? branchRes.stdout : "main";
  let defaultBranch = currentBranch === "HEAD" ? "main" : currentBranch;

  const originHead = runCmd(
    "git",
    ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    repoRoot,
  );
  if (originHead.ok && originHead.stdout.startsWith("origin/")) {
    defaultBranch = originHead.stdout.slice("origin/".length);
  }
  try {
    defaultBranch = validateBranchName(defaultBranch, "default branch");
  } catch {
    defaultBranch = "main";
  }

  return {
    isRepo: true,
    repoRoot,
    isClean: statusRes.ok && statusRes.stdout.length === 0,
    currentBranch,
    defaultBranch,
  };
}

export function resolveUniqueTrialBranch(
  repoRoot: string,
  requested?: string,
): string {
  const base =
    requested !== undefined
      ? validateBranchName(requested, "branch name")
      : "try/warmstash-cache";
  const exists = (name: string) =>
    runCmd("git", ["show-ref", "--verify", "--quiet", `refs/heads/${name}`], repoRoot).ok;
  if (!exists(base)) return base;
  for (let n = 2; n < 50; n++) {
    const candidate = `${base}-${n}`;
    if (!exists(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

export function detectGhAvailability(cwd: string): GhAvailability {
  const ver = runCmd("gh", ["--version"], cwd, 5000);
  if (!ver.ok) return { installed: false, authenticated: false };
  const auth = runCmd("gh", ["auth", "status"], cwd, 5000);
  return { installed: true, authenticated: auth.ok };
}

export function createBranchAndCommit(
  repoRoot: string,
  branchName: string,
  files: string[],
  commitMessage: string,
): { ok: boolean; sha?: string; error?: string } {
  const validBranch = validateBranchName(branchName, "branch name");
  const prevRefRes = runCmd("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], repoRoot);
  const prevHeadRes = runCmd("git", ["rev-parse", "HEAD"], repoRoot);
  const rollbackBranch = () => {
    runCmd("git", ["reset", "--mixed", "HEAD"], repoRoot);
    if (prevRefRes.ok && prevRefRes.stdout && !prevRefRes.stdout.startsWith("-")) {
      runCmd("git", ["checkout", "--", prevRefRes.stdout], repoRoot);
    } else if (prevHeadRes.ok && prevHeadRes.stdout && /^[0-9a-f]{7,40}$/i.test(prevHeadRes.stdout)) {
      runCmd("git", ["checkout", "--detach", prevHeadRes.stdout], repoRoot);
    }
    runCmd("git", ["branch", "-D", "--", validBranch], repoRoot);
  };

  const checkout = runCmd("git", ["checkout", "-b", validBranch], repoRoot);
  if (!checkout.ok) {
    return { ok: false, error: checkout.stderr || `Failed to create branch ${validBranch}` };
  }
  const add = runCmd("git", ["add", "--", ...files], repoRoot);
  if (!add.ok) {
    rollbackBranch();
    return { ok: false, error: add.stderr || "Failed to stage workflow files" };
  }
  const commit = runCmd("git", ["commit", "-m", commitMessage], repoRoot);
  if (!commit.ok) {
    rollbackBranch();
    return { ok: false, error: commit.stderr || "Failed to create commit" };
  }
  const shaRes = runCmd("git", ["rev-parse", "--short=7", "HEAD"], repoRoot);
  return { ok: true, sha: shaRes.ok ? shaRes.stdout : "HEAD" };
}

export function computeMedian(values: number[]): number | undefined {
  const valid = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (valid.length === 0) return undefined;
  const mid = Math.floor(valid.length / 2);
  if (valid.length % 2 === 1) return valid[mid];
  return Math.round(((valid[mid - 1]! + valid[mid]!) / 2));
}

export function fetchBaselineDurations(
  repoRoot: string,
  workflowFiles: string[],
  baseBranch: string,
): Map<string, { medianMs: number; sampleCount: number }> {
  const result = new Map<string, { medianMs: number; sampleCount: number }>();
  for (const wf of workflowFiles) {
    const wfName = path.posix.basename(wf);
    const res = runCmd(
      "gh",
      [
        "api",
        `repos/{owner}/{repo}/actions/workflows/${encodeURIComponent(wfName)}/runs?branch=${encodeURIComponent(baseBranch)}&status=success&per_page=10`,
        "--jq",
        ".workflow_runs[] | (.updated_at + \"|\" + .run_started_at)",
      ],
      repoRoot,
      5000,
    );
    if (!res.ok || !res.stdout) continue;
    const durations: number[] = [];
    for (const line of res.stdout.split("\n")) {
      const [endRaw, startRaw] = line.trim().split("|");
      if (!endRaw || !startRaw) continue;
      const ms = Date.parse(endRaw) - Date.parse(startRaw);
      if (Number.isFinite(ms) && ms > 0) durations.push(ms);
    }
    const median = computeMedian(durations);
    if (median !== undefined) {
      result.set(wf, { medianMs: median, sampleCount: durations.length });
    }
  }
  return result;
}

export function renderBenchmarkTable(rows: WorkflowBenchmarkRow[]): string {
  const lines = [
    "| Workflow | Baseline (`main` median) | Run 1 (Cold Seed) | Run 2 (Warm Hit) | Delta |",
    "| :--- | ---: | ---: | ---: | ---: |",
  ];
  for (const row of rows) {
    const baseline =
      row.baselineMs !== undefined
        ? `${formatDurationMs(row.baselineMs)}${row.baselineSampleCount ? ` (${row.baselineSampleCount} runs)` : ""}`
        : "Pending";
    const run1 =
      row.run1Ms !== undefined
        ? isSafeGithubUrl(row.run1Url)
          ? `[${formatDurationMs(row.run1Ms)}](${row.run1Url})`
          : formatDurationMs(row.run1Ms)
        : "Pending";
    const run2 =
      row.run2Ms !== undefined
        ? isSafeGithubUrl(row.run2Url)
          ? `[${formatDurationMs(row.run2Ms)}](${row.run2Url})`
          : formatDurationMs(row.run2Ms)
        : "Pending";
    const delta = formatDelta(row.baselineMs ?? row.run1Ms, row.run2Ms);
    lines.push(`| \`${sanitizeMarkdownTableCell(row.file)}\` | ${baseline} | ${run1} | ${run2} | **${delta}** |`);
  }
  return `${BENCHMARK_MARKER_START}\n${lines.join("\n")}\n${BENCHMARK_MARKER_END}`;
}

export function replaceBenchmarkTable(body: string, newTableBlock: string): string {
  const startIdx = body.indexOf(BENCHMARK_MARKER_START);
  const endIdx = body.indexOf(BENCHMARK_MARKER_END);
  if (startIdx >= 0 && endIdx > startIdx) {
    return (
      body.slice(0, startIdx) +
      newTableBlock +
      body.slice(endIdx + BENCHMARK_MARKER_END.length)
    );
  }
  return `${body.trimEnd()}\n\n${newTableBlock}\n`;
}

export function renderBenchmarkPrBody(args: {
  summaries: WorkflowMigrationSummary[];
  benchmarkRows: WorkflowBenchmarkRow[];
  commitSha: string;
  branchName: string;
}): string {
  const changeBullets = args.summaries.flatMap((s) =>
    s.changes.map(
      (c) => `- \`${sanitizeMarkdownInline(s.file)}\`: ${sanitizeMarkdownInline(c)}`,
    ),
  );
  const warningBullets = args.summaries.flatMap((s) =>
    s.warnings.map(
      (w) => `- \`${sanitizeMarkdownInline(s.file)}\`: ${sanitizeMarkdownInline(w)}`,
    ),
  );
  const revertCmd = `git revert ${shellQuote(args.commitSha)}`;
  const measureCmd = `npx @warmstash/init --measure ${shellQuote(args.branchName)}`;

  const sections = [
    "### Summary",
    "Isolated trial PR to benchmark [WarmStash](https://warmstash.com/) (`warmstash/cache@v1`) against our current GitHub Actions cache without changing runners, lockfiles, or `main`.",
    "",
    "### Changes",
    changeBullets.length > 0
      ? changeBullets.join("\n")
      : "- Switched cache step(s) to `warmstash/cache@v1` and enabled keyless OIDC (`id-token: write`).",
    "",
    "### Benchmark Receipt",
    renderBenchmarkTable(args.benchmarkRows),
    "",
    "### Safety & Rollback Guarantees",
    "- [x] **Zero API secrets:** uses short-lived GitHub OIDC (`permissions: id-token: write`) — [Security & OIDC docs](https://warmstash.com/safety/).",
    "- [x] **Runners unchanged:** stays on standard GitHub-hosted runners.",
    "- [x] **Fail-open default:** misses or network hiccups proceed cleanly without blocking CI.",
    "- [x] **Fork-PR isolated:** pull requests never overwrite default-branch caches.",
    `- [x] **1-commit revert:** run \`${revertCmd}\` to restore the original workflow.`,
    "",
    "### Measure Warm Run",
    "Run 1 seeds the cache. Re-run this PR's checks (or push an empty commit) to measure Run 2 (Warm Hit), or let the CLI update this table automatically:",
    "```bash",
    measureCmd,
    "```",
  ];

  if (warningBullets.length > 0) {
    sections.push("", "### Manual Follow-Up Notes", warningBullets.join("\n"));
  }

  sections.push(
    "",
    "<sub>Generated locally by [`@warmstash/init`](https://www.npmjs.com/package/@warmstash/init) (zero source code uploaded) · [warmstash.com](https://warmstash.com/) · [Benchmarks](https://warmstash.com/benchmarks/) · [Docs](https://warmstash.com/docs/)</sub>",
  );
  return sections.join("\n");
}

export function pushAndCreateDraftPr(args: {
  repoRoot: string;
  branchName: string;
  baseBranch: string;
  title: string;
  body: string;
}): { ok: boolean; prUrl?: string; error?: string } {
  const validBranch = validateBranchName(args.branchName, "branch name");
  const validBase = validateBranchName(args.baseBranch, "base branch");
  const push = runCmd(
    "git",
    ["push", "-u", "origin", "--", `refs/heads/${validBranch}`],
    args.repoRoot,
    60_000,
  );
  if (!push.ok) {
    return { ok: false, error: push.stderr || `Failed to push ${validBranch}` };
  }
  const create = runCmd(
    "gh",
    [
      "pr",
      "create",
      "--draft",
      "--base",
      validBase,
      "--head",
      validBranch,
      "--title",
      args.title,
      "--body",
      args.body,
    ],
    args.repoRoot,
    30_000,
  );
  if (!create.ok) {
    return { ok: false, error: create.stderr || "Failed to create draft PR via gh" };
  }
  return { ok: true, prUrl: create.stdout.split("\n").pop()?.trim() };
}

interface GhRunEntry {
  databaseId: number;
  workflowName: string;
  status: string;
  conclusion: string;
  createdAt: string;
  updatedAt: string;
  url: string;
  headSha: string;
}

export function measureAndUpdatePr(args: {
  repoRoot: string;
  prRef: string;
  onLog: (msg: string) => void;
}): { ok: boolean; rows: WorkflowBenchmarkRow[]; prUrl?: string; error?: string } {
  const validPrRef = validatePrRef(args.prRef);
  const view = runCmd(
    "gh",
    ["pr", "view", "--json", "number,url,headRefName,headRefOid,baseRefName,body", "--", validPrRef],
    args.repoRoot,
    15_000,
  );
  if (!view.ok || !view.stdout) {
    return { ok: false, rows: [], error: view.stderr || `Could not inspect PR ${validPrRef}` };
  }

  let pr: {
    number: number;
    url: string;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
    body: string;
  };
  try {
    pr = JSON.parse(view.stdout) as typeof pr;
  } catch {
    return { ok: false, rows: [], error: "Unexpected JSON returned by gh pr view" };
  }
  if (!Number.isSafeInteger(pr.number) || pr.number <= 0) {
    return { ok: false, rows: [], error: "Unexpected PR number returned by gh pr view" };
  }
  if (
    typeof pr.headRefName !== "string" ||
    pr.headRefName.length === 0 ||
    pr.headRefName.startsWith("-") ||
    hasControlChars(pr.headRefName)
  ) {
    return { ok: false, rows: [], error: "Unexpected PR head branch name returned by gh pr view" };
  }

  const listRuns = (): GhRunEntry[] => {
    const res = runCmd(
      "gh",
      [
        "run",
        "list",
        "--branch",
        pr.headRefName,
        "--limit",
        "20",
        "--json",
        "databaseId,workflowName,status,conclusion,createdAt,updatedAt,url,headSha",
      ],
      args.repoRoot,
      15_000,
    );
    if (!res.ok || !res.stdout) return [];
    try {
      const parsed = JSON.parse(res.stdout) as GhRunEntry[];
      return parsed.filter(
        (r) =>
          r.headSha === pr.headRefOid &&
          Number.isSafeInteger(r.databaseId) &&
          r.databaseId > 0,
      );
    } catch {
      return [];
    }
  };

  args.onLog(`Watching Run 1 (Cold Seed) on ${pr.headRefName}...`);
  let runs = listRuns();
  if (runs.length === 0) {
    return {
      ok: false,
      rows: [],
      prUrl: pr.url,
      error: `No workflow runs found yet for ${pr.headRefOid.slice(0, 7)}. Wait a few seconds and retry: npx @warmstash/init --measure ${pr.number}`,
    };
  }

  const run1ByWorkflow = new Map<string, GhRunEntry>();
  for (const r of runs) {
    const prev = run1ByWorkflow.get(r.workflowName);
    if (!prev || Date.parse(r.createdAt) < Date.parse(prev.createdAt)) {
      run1ByWorkflow.set(r.workflowName, r);
    }
  }

  for (const r of run1ByWorkflow.values()) {
    if (r.status !== "completed") {
      runCmd("gh", ["run", "watch", String(r.databaseId), "--compact"], args.repoRoot, 600_000);
    }
  }

  runs = listRuns();
  const rows: WorkflowBenchmarkRow[] = [];
  for (const [wfName, firstRun] of run1ByWorkflow.entries()) {
    const refreshedFirst = runs.find((r) => r.databaseId === firstRun.databaseId) ?? firstRun;
    const run1Ms = Date.parse(refreshedFirst.updatedAt) - Date.parse(refreshedFirst.createdAt);

    let run2 = runs
      .filter((r) => r.workflowName === wfName && r.databaseId !== firstRun.databaseId)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];

    if (!run2 && refreshedFirst.conclusion === "success") {
      args.onLog(`Triggering Run 2 (Warm Hit) for ${wfName}...`);
      const rerun = runCmd(
        "gh",
        ["run", "rerun", String(firstRun.databaseId)],
        args.repoRoot,
        15_000,
      );
      if (rerun.ok) {
        runCmd(
          "gh",
          ["run", "watch", String(firstRun.databaseId), "--compact"],
          args.repoRoot,
          600_000,
        );
        const afterRuns = listRuns();
        run2 = afterRuns.find((r) => r.databaseId === firstRun.databaseId);
      }
    }

    const run2Ms =
      run2 && run2.status === "completed"
        ? Date.parse(run2.updatedAt) - Date.parse(run2.createdAt)
        : undefined;

    rows.push({
      file: wfName,
      run1Ms: Number.isFinite(run1Ms) && run1Ms > 0 ? run1Ms : undefined,
      run1Url: refreshedFirst.url,
      run2Ms: run2Ms !== undefined && Number.isFinite(run2Ms) && run2Ms > 0 ? run2Ms : undefined,
      run2Url: run2?.url,
    });
  }

  const updatedBody = replaceBenchmarkTable(pr.body || "", renderBenchmarkTable(rows));
  const edit = runCmd(
    "gh",
    ["pr", "edit", String(pr.number), "--body", updatedBody],
    args.repoRoot,
    20_000,
  );
  if (!edit.ok) {
    return { ok: false, rows, prUrl: pr.url, error: edit.stderr || "Failed to update PR body" };
  }

  return { ok: true, rows, prUrl: pr.url };
}
