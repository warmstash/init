import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { scanWorkspace } from "./detect";
import {
  applyProjectMcpConfigs,
  DEFAULT_MCP_CLIENTS,
  parseMcpClients,
  planProjectMcpConfigs,
  type McpClientId,
  type PlannedMcpFile,
} from "./mcp";
import { formatUnifiedDiff, migrateWorkflowYaml, type MigrationResult } from "./migrator";
import {
  checkGitRepo,
  createBranchAndCommit,
  detectGhAvailability,
  fetchBaselineDurations,
  measureAndUpdatePr,
  pushAndCreateDraftPr,
  renderBenchmarkPrBody,
  resolveUniqueTrialBranch,
  validateBranchName,
  validatePrRef,
  type WorkflowBenchmarkRow,
  type WorkflowMigrationSummary,
} from "./pr";
import {
  colorizeUnifiedDiff,
  createPalette,
  formatDelta,
  formatDurationMs,
  formatHeader,
  formatKvLedger,
  sanitizeTerminalText,
  shellQuote,
} from "./ui";

const VERSION = "0.1.3";

interface CliOptions {
  help: boolean;
  version: boolean;
  dryRun: boolean;
  apply: boolean;
  benchmarkPr: boolean;
  wait: boolean;
  measurePr?: string;
  branch?: string;
  createBranch: boolean;
  workflow?: string;
  mcp: boolean;
  mcpClients?: McpClientId[];
  revertDiff: boolean;
  yes: boolean;
  json: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    help: false,
    version: false,
    dryRun: false,
    apply: false,
    benchmarkPr: false,
    wait: false,
    createBranch: false,
    mcp: false,
    revertDiff: false,
    yes: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "-v" || arg === "--version") opts.version = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--apply") opts.apply = true;
    else if (arg === "--benchmark-pr") opts.benchmarkPr = true;
    else if (arg === "--wait") opts.wait = true;
    else if (arg === "--revert-diff") opts.revertDiff = true;
    else if (arg === "-y" || arg === "--yes") opts.yes = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--measure") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --measure");
      opts.measurePr = validatePrRef(argv[++i]!);
    } else if (arg.startsWith("--measure=")) {
      const val = arg.slice("--measure=".length);
      if (!val) throw new Error("Missing value for --measure");
      opts.measurePr = validatePrRef(val);
    } else if (arg === "--workflow") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --workflow");
      opts.workflow = argv[++i]!;
    } else if (arg.startsWith("--workflow=")) {
      const val = arg.slice("--workflow=".length);
      if (!val) throw new Error("Missing value for --workflow");
      opts.workflow = val;
    } else if (arg === "--mcp") {
      opts.mcp = true;
    } else if (arg === "--mcp-clients") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --mcp-clients");
      opts.mcp = true;
      opts.mcpClients = parseMcpClients(argv[++i]!);
    } else if (arg.startsWith("--mcp-clients=")) {
      const val = arg.slice("--mcp-clients=".length);
      if (!val) throw new Error("Missing value for --mcp-clients");
      opts.mcp = true;
      opts.mcpClients = parseMcpClients(val);
    } else if (arg === "--branch") {
      opts.createBranch = true;
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        opts.branch = validateBranchName(argv[++i]!, "branch name");
      }
    } else if (arg.startsWith("--branch=")) {
      opts.createBranch = true;
      const val = arg.slice("--branch=".length);
      if (!val) throw new Error("Missing value for --branch");
      opts.branch = validateBranchName(val, "branch name");
    } else {
      throw new Error(`Unknown option: ${arg} (run with --help for usage)`);
    }
  }
  return opts;
}

function helpText(): string {
  return `warmstash · init v${VERSION}

Migrate GitHub Actions workflows to warmstash/cache@v1 locally and optionally
open a safe draft benchmark PR on an isolated branch. Zero source code uploaded.

Usage:
  npx @warmstash/init [options]

Modes:
  --benchmark-pr        Create a trial branch, commit workflow edits, and open a draft PR
  --wait                With --benchmark-pr, watch Run 1 (seed) & Run 2 (warm) and update PR
  --measure <pr>        Measure Run 1 & Run 2 for an existing PR and update its receipt table
  --branch [name]       Create a local trial branch (default: try/warmstash-cache) and commit
  --apply               Write migrated workflow YAML directly to the working tree
  --dry-run             Print planned diffs without modifying any files

Options:
  --workflow <match>    Only scan workflow files matching <match> (e.g., ci.yml)
  --mcp                 Scaffold project-level local @warmstash/mcp configs
  --mcp-clients <csv>   Target clients (${DEFAULT_MCP_CLIENTS.join(",")},all)
  --revert-diff         Display the 1-commit revert diff instead of forward diff
  -y, --yes             Skip interactive confirmation prompts
  --json                Print machine-readable JSON summary
  -v, --version         Print version
  -h, --help            Print this help

Docs: https://warmstash.com/docs/  ·  Security: https://warmstash.com/safety/  ·  Browser migrator: https://warmstash.com/migrate/
`;
}

interface PlannedFile {
  relPath: string;
  absPath: string;
  original: string;
  result: MigrationResult;
}

function writeWorkflowFileSafely(repoRoot: string, absPath: string, content: string): void {
  const wfDir = path.join(repoRoot, ".github", "workflows");
  const realWfDir = fs.realpathSync(wfDir);
  const st = fs.lstatSync(absPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing to write non-regular workflow file: ${absPath}`);
  }
  const realTarget = fs.realpathSync(absPath);
  const rel = path.relative(realWfDir, realTarget);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing to write workflow file outside .github/workflows: ${absPath}`);
  }
  fs.writeFileSync(absPath, content, "utf8");
}

async function promptInteractiveMode(ghReady: boolean): Promise<"benchmark-pr" | "branch" | "apply" | "exit"> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("");
    console.log("  How would you like to proceed?");
    console.log(
      `    1) Create trial branch & open draft benchmark PR${ghReady ? " (recommended)" : " (prints push/gh cmds)"}`,
    );
    console.log("    2) Create local trial branch (try/warmstash-cache) without pushing");
    console.log("    3) Apply edits directly to working tree");
    console.log("    4) Exit without changes");
    const answer = (await rl.question("  Select [1-4] (default 1): ")).trim();
    if (!answer || answer === "1") return "benchmark-pr";
    if (answer === "2") return "branch";
    if (answer === "3") return "apply";
    return "exit";
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const p = createPalette(!opts.json);

  if (opts.version) {
    console.log(VERSION);
    return;
  }
  if (opts.help) {
    console.log(helpText());
    return;
  }

  const cwd = process.cwd();
  const git = checkGitRepo(cwd);
  const scanRoot = git.isRepo ? git.repoRoot : cwd;

  if (opts.measurePr) {
    const gh = detectGhAvailability(scanRoot);
    if (!gh.installed || !gh.authenticated) {
      throw new Error("Measuring a PR requires the GitHub CLI (`gh`) installed and authenticated (`gh auth login`).");
    }
    if (!opts.json) {
      console.log(formatHeader(p, VERSION));
    }
    const res = measureAndUpdatePr({
      repoRoot: scanRoot,
      prRef: opts.measurePr,
      onLog: (msg) => {
        if (!opts.json) console.log(`  ${p.dim(sanitizeTerminalText(msg))}`);
      },
    });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (!res.ok) {
      throw new Error(res.error || "Failed to measure PR");
    }
    console.log("");
    console.log(p.green("  Updated benchmark receipt table."));
    for (const row of res.rows) {
      const r1 = formatDurationMs(row.run1Ms);
      const r2 = formatDurationMs(row.run2Ms);
      const delta = formatDelta(row.baselineMs ?? row.run1Ms, row.run2Ms);
      console.log(`    ${sanitizeTerminalText(row.file)}  cold=${r1}  warm=${r2}  ${p.bold(delta)}`);
    }
    if (res.prUrl) {
      console.log(`\n  PR: ${sanitizeTerminalText(res.prUrl)}`);
    }
    return;
  }

  const scan = scanWorkspace(scanRoot, opts.workflow);
  const mcpPlans: PlannedMcpFile[] = opts.mcp
    ? planProjectMcpConfigs(scanRoot, opts.mcpClients)
    : [];
  const changedMcpPlans = mcpPlans.filter((m) => m.status !== "unchanged");

  if (scan.workflowFiles.length === 0 && !opts.mcp) {
    if (opts.json) {
      console.log(
        JSON.stringify({
          repoRoot: scanRoot,
          detectedMarkers: scan.detectedMarkers,
          workflows: [],
          changed: false,
          message: "No GitHub Actions workflow files found under .github/workflows/",
        }),
      );
      return;
    }
    console.log(formatHeader(p, VERSION));
    console.log(
      "\n  No workflow files found under .github/workflows/." +
        (opts.workflow ? ` (filter: "${opts.workflow}")` : ""),
    );
    return;
  }

  const plans: PlannedFile[] = scan.workflowFiles.map((relPath) => {
    const absPath = path.join(scanRoot, relPath);
    const original = fs.readFileSync(absPath, "utf8");
    const result = migrateWorkflowYaml(original);
    return { relPath, absPath, original, result };
  });

  const changedPlans = plans.filter((pl) => pl.result.changed);
  const alreadyPlans = plans.filter((pl) => pl.result.alreadyConfigured);
  const hasAnyChanges = changedPlans.length > 0 || changedMcpPlans.length > 0;
  const gh = detectGhAvailability(scanRoot);

  const summarizeMcpPlans = () =>
    mcpPlans.map((m) => ({ client: m.client, file: m.relPath, status: m.status }));

  if (opts.json && (opts.dryRun || !hasAnyChanges || (!opts.apply && !opts.createBranch && !opts.benchmarkPr))) {
    console.log(
      JSON.stringify(
        {
          repoRoot: scanRoot,
          detectedMarkers: scan.detectedMarkers,
          changed: hasAnyChanges,
          workflows: plans.map((pl) => ({
            file: pl.relPath,
            changed: pl.result.changed,
            alreadyConfigured: pl.result.alreadyConfigured,
            migratedJobs: pl.result.migratedJobs,
            skippedJobs: pl.result.skippedJobs,
            detectedModes: pl.result.detectedModes,
            changes: pl.result.changes,
            warnings: pl.result.warnings,
            diff: formatUnifiedDiff(
              pl.relPath,
              opts.revertDiff ? pl.result.revertLines : pl.result.diffLines,
            ),
          })),
          ...(opts.mcp ? { mcp: summarizeMcpPlans() } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (!opts.json) {
    console.log(formatHeader(p, VERSION));
    console.log(
      formatKvLedger(
        [
          ["Repo", sanitizeTerminalText(path.basename(scanRoot))],
          ["Detected", scan.detectedMarkers.length > 0 ? scan.detectedMarkers.join(", ") : "auto"],
          ["Workflows", `${plans.length} scanned · ${changedPlans.length} to update${alreadyPlans.length > 0 ? ` · ${alreadyPlans.length} already configured` : ""}`],
        ],
        p,
      ),
    );
    console.log("");

    if (changedPlans.length === 0) {
      const skippedWarnings = plans.flatMap((pl) =>
        pl.result.warnings.map((w) => ({ file: pl.relPath, warning: w })),
      );
      if (alreadyPlans.length > 0) {
        console.log(p.green("  All matching workflows already use warmstash/cache@v1."));
      } else if (skippedWarnings.length === 0 && !opts.mcp) {
        console.log(p.dim("  No matching cache or build jobs needed migration."));
      }
      if (skippedWarnings.length > 0) {
        console.log(p.amber("  Skipped workflow(s) requiring manual review:"));
        for (const item of skippedWarnings) {
          console.log(
            `    ${p.amber("!")} ${sanitizeTerminalText(item.file)}: ${sanitizeTerminalText(item.warning)}`,
          );
        }
      }
      if (!opts.mcp) return;
    }

    for (const pl of changedPlans) {
      const safeRel = sanitizeTerminalText(pl.relPath);
      const label = opts.revertDiff ? `${safeRel} (1-commit revert preview)` : safeRel;
      console.log(`  ${p.bold(label)}`);
      for (const c of pl.result.changes) {
        console.log(`    ${p.dim("·")} ${sanitizeTerminalText(c)}`);
      }
      for (const w of pl.result.warnings) {
        console.log(`    ${p.amber("!")} ${sanitizeTerminalText(w)}`);
      }
      const diff = formatUnifiedDiff(
        pl.relPath,
        opts.revertDiff ? pl.result.revertLines : pl.result.diffLines,
      );
      if (diff) {
        console.log("");
        console.log(
          colorizeUnifiedDiff(diff, p)
            .split("\n")
            .map((l) => `    ${l}`)
            .join("\n"),
        );
      }
      console.log("");
    }
    const unchangedWarnings = plans
      .filter((pl) => !pl.result.changed && pl.result.warnings.length > 0)
      .flatMap((pl) => pl.result.warnings.map((w) => ({ file: pl.relPath, warning: w })));
    if (unchangedWarnings.length > 0) {
      console.log(p.amber("  Skipped workflow(s) requiring manual review:"));
      for (const item of unchangedWarnings) {
        console.log(
          `    ${p.amber("!")} ${sanitizeTerminalText(item.file)}: ${sanitizeTerminalText(item.warning)}`,
        );
      }
      console.log("");
    }
    if (opts.mcp) {
      console.log(`  ${p.bold("Project MCP configs (@warmstash/mcp)")}`);
      for (const m of mcpPlans) {
        console.log(`    ${p.dim("·")} [${m.status}] ${m.client}: ${sanitizeTerminalText(m.relPath)}`);
      }
      console.log("");
    }
  }

  if (!hasAnyChanges) {
    if (opts.json) {
      console.log(
        JSON.stringify({
          changed: false,
          message: "No changes required",
          ...(opts.mcp ? { mcp: summarizeMcpPlans() } : {}),
        }),
      );
    }
    return;
  }

  if (opts.dryRun) {
    if (!opts.json) {
      console.log(p.dim("  Dry run: zero files modified."));
    }
    return;
  }

  let mode: "benchmark-pr" | "branch" | "apply" | "exit";
  if (opts.benchmarkPr) mode = "benchmark-pr";
  else if (opts.createBranch) mode = "branch";
  else if (opts.apply) mode = "apply";
  else if (!opts.yes && process.stdin.isTTY && process.stdout.isTTY) {
    mode = await promptInteractiveMode(gh.installed && gh.authenticated);
  } else {
    if (!opts.json) {
      console.log(
        p.dim(
          "  No changes written. Re-run with --benchmark-pr, --branch, --apply, or --dry-run.",
        ),
      );
    }
    return;
  }

  if (mode === "exit") {
    if (!opts.json) console.log(p.dim("  Exited without changes."));
    return;
  }

  if (mode === "apply") {
    for (const pl of changedPlans) {
      writeWorkflowFileSafely(scanRoot, pl.absPath, pl.result.updatedYaml);
    }
    const writtenMcp = opts.mcp ? applyProjectMcpConfigs(scanRoot, changedMcpPlans) : [];
    if (opts.json) {
      console.log(
        JSON.stringify({
          mode: "apply",
          changed: true,
          files: [
            ...changedPlans.map((pl) => pl.relPath),
            ...writtenMcp.map((m) => m.relPath),
          ],
          ...(opts.mcp ? { mcp: summarizeMcpPlans() } : {}),
        }),
      );
      return;
    }
    if (changedPlans.length > 0) {
      console.log(
        p.green(`  Updated ${changedPlans.length} workflow file(s) in working tree.`),
      );
      console.log(
        p.dim("  Commit on a trial branch and run twice: Run 1 seeds cache, Run 2 measures warm hit."),
      );
    }
    if (writtenMcp.length > 0) {
      console.log(
        p.green(`  Scaffolded ${writtenMcp.length} project MCP config file(s).`),
      );
    }
    return;
  }

  // Branch / Benchmark PR modes require a clean git repo
  if (!git.isRepo) {
    throw new Error("Current directory is not a Git repository. Use --apply to edit workflow files directly.");
  }
  if (!git.isClean) {
    throw new Error(
      "Working tree has uncommitted changes. Commit or stash them first (or run with --apply).",
    );
  }

  const branchName = resolveUniqueTrialBranch(scanRoot, opts.branch);
  const mcpSnapshots = changedMcpPlans.map((pl) => ({
    absPath: pl.absPath,
    existed: fs.existsSync(pl.absPath),
    original: fs.existsSync(pl.absPath) ? fs.readFileSync(pl.absPath, "utf8") : "",
  }));
  for (const pl of changedPlans) {
    writeWorkflowFileSafely(scanRoot, pl.absPath, pl.result.updatedYaml);
  }
  const writtenMcp = opts.mcp ? applyProjectMcpConfigs(scanRoot, changedMcpPlans) : [];
  const allChangedFiles = [
    ...changedPlans.map((pl) => pl.relPath),
    ...writtenMcp.map((m) => m.relPath),
  ];

  const commitMsg =
    mode === "benchmark-pr"
      ? "ci: benchmark warmstash/cache@v1 on PR branch"
      : "ci: try warmstash/cache@v1";
  const commitRes = createBranchAndCommit(
    scanRoot,
    branchName,
    allChangedFiles,
    commitMsg,
  );
  if (!commitRes.ok) {
    // Restore original workflow and MCP files if git branch/commit failed
    for (const pl of changedPlans) {
      writeWorkflowFileSafely(scanRoot, pl.absPath, pl.original);
    }
    for (const snap of mcpSnapshots) {
      try {
        if (snap.existed) {
          fs.writeFileSync(snap.absPath, snap.original, "utf8");
        } else if (fs.existsSync(snap.absPath)) {
          fs.rmSync(snap.absPath, { force: true });
        }
      } catch {
        // best-effort rollback
      }
    }
    throw new Error(commitRes.error || "Failed to commit workflow changes");
  }
  const commitSha = commitRes.sha ?? "HEAD";
  const quotedBranch = shellQuote(branchName);
  const quotedBase = shellQuote(git.defaultBranch);
  const quotedSha = shellQuote(commitSha);

  if (mode === "branch") {
    if (opts.json) {
      console.log(
        JSON.stringify({
          mode: "branch",
          changed: true,
          branch: branchName,
          commit: commitSha,
          files: changedPlans.map((pl) => pl.relPath),
          revertCommand: `git revert ${quotedSha}`,
        }),
      );
      return;
    }
    console.log(
      p.green(
        `  Committed ${allChangedFiles.length} file(s) on branch "${sanitizeTerminalText(branchName)}" (${commitSha}).`,
      ),
    );
    console.log(`  Undo anytime: ${p.bold(`git revert ${quotedSha}`)}`);
    return;
  }

  // Draft Benchmark PR mode
  const baselines =
    gh.installed && gh.authenticated
      ? fetchBaselineDurations(
          scanRoot,
          changedPlans.map((pl) => pl.relPath),
          git.defaultBranch,
        )
      : new Map<string, { medianMs: number; sampleCount: number }>();

  const summaries: WorkflowMigrationSummary[] = changedPlans.map((pl) => ({
    file: pl.relPath,
    migratedJobs: pl.result.migratedJobs,
    changes: pl.result.changes,
    warnings: pl.result.warnings,
  }));
  const benchmarkRows: WorkflowBenchmarkRow[] = changedPlans.map((pl) => {
    const base = baselines.get(pl.relPath);
    return {
      file: pl.relPath,
      baselineMs: base?.medianMs,
      baselineSampleCount: base?.sampleCount,
    };
  });
  const prTitle = "ci: benchmark warmstash/cache@v1 (draft)";
  const prBody = renderBenchmarkPrBody({
    summaries,
    benchmarkRows,
    commitSha,
    branchName,
  });

  if (!gh.installed || !gh.authenticated) {
    if (opts.json) {
      console.log(
        JSON.stringify({
          mode: "benchmark-pr",
          changed: true,
          branch: branchName,
          commit: commitSha,
          prCreated: false,
          files: changedPlans.map((pl) => pl.relPath),
          revertCommand: `git revert ${quotedSha}`,
          nextCommands: [
            `git push -u origin -- ${shellQuote(`refs/heads/${branchName}`)}`,
            `gh pr create --draft --base ${quotedBase} --head ${quotedBranch} --title "${prTitle}"`,
          ],
        }),
      );
      return;
    }
    console.log(
      p.green(`  Created branch "${branchName}" (${commitSha}).`),
    );
    console.log(
      p.amber(
        gh.installed
          ? "  GitHub CLI (`gh`) is not authenticated; run these commands to open the draft PR:"
          : "  GitHub CLI (`gh`) not found; push and open a draft PR with:",
      ),
    );
    console.log(`    git push -u origin -- ${shellQuote(`refs/heads/${branchName}`)}`);
    console.log(
      `    gh pr create --draft --base ${quotedBase} --head ${quotedBranch} --title "${prTitle}"`,
    );
    console.log(`\n  Undo anytime: ${p.bold(`git revert ${quotedSha}`)}`);
    return;
  }

  const prRes = pushAndCreateDraftPr({
    repoRoot: scanRoot,
    branchName,
    baseBranch: git.defaultBranch,
    title: prTitle,
    body: prBody,
  });
  if (!prRes.ok) {
    throw new Error(
      `Local branch "${branchName}" (${commitSha}) was created, but opening the draft PR failed: ${prRes.error}`,
    );
  }

  if (opts.wait && prRes.prUrl) {
    const measured = measureAndUpdatePr({
      repoRoot: scanRoot,
      prRef: prRes.prUrl,
      onLog: (msg) => {
        if (!opts.json) console.log(`  ${p.dim(sanitizeTerminalText(msg))}`);
      },
    });
    if (opts.json) {
      console.log(
        JSON.stringify({
          mode: "benchmark-pr",
          changed: true,
          branch: branchName,
          commit: commitSha,
          prCreated: true,
          prUrl: prRes.prUrl,
          measured,
          revertCommand: `git revert ${quotedSha}`,
        }),
      );
      return;
    }
    console.log(p.green(`  Opened draft benchmark PR: ${prRes.prUrl}`));
    if (measured.ok) {
      for (const row of measured.rows) {
        console.log(
          `    ${sanitizeTerminalText(row.file)}  cold=${formatDurationMs(row.run1Ms)}  warm=${formatDurationMs(row.run2Ms)}  ${p.bold(formatDelta(row.baselineMs ?? row.run1Ms, row.run2Ms))}`,
        );
      }
    } else if (measured.error) {
      console.log(`  ${p.amber("!")} ${sanitizeTerminalText(measured.error)}`);
    }
    console.log(`\n  Revert anytime: ${p.bold(`git revert ${quotedSha}`)}`);
    return;
  }

  if (opts.json) {
    console.log(
      JSON.stringify({
        mode: "benchmark-pr",
        changed: true,
        branch: branchName,
        commit: commitSha,
        prCreated: true,
        prUrl: prRes.prUrl,
        revertCommand: `git revert ${quotedSha}`,
      }),
    );
    return;
  }

  console.log(p.green(`  Opened draft benchmark PR: ${prRes.prUrl}`));
  console.log(
    `  Measure Run 1 (seed) & Run 2 (warm): ${p.bold(`npx @warmstash/init --measure ${quotedBranch}`)}`,
  );
  console.log(`  Revert anytime: ${p.bold(`git revert ${quotedSha}`)}`);
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`warmstash-init: ${msg}\n`);
  process.exitCode = 1;
});
