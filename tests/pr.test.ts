import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  BENCHMARK_MARKER_END,
  BENCHMARK_MARKER_START,
  computeMedian,
  renderBenchmarkPrBody,
  renderBenchmarkTable,
  replaceBenchmarkTable,
  validateBranchName,
  validatePrRef,
} from "../src/pr";
import { formatDelta, formatDurationMs, sanitizeTerminalText, shellQuote } from "../src/ui";

test("computeMedian handles odd, even, and empty arrays", () => {
  assert.equal(computeMedian([]), undefined);
  assert.equal(computeMedian([120_000]), 120_000);
  assert.equal(computeMedian([300_000, 100_000, 200_000]), 200_000);
  assert.equal(computeMedian([100_000, 200_000]), 150_000);
});

test("formatDurationMs and formatDelta produce readable comparisons", () => {
  assert.equal(formatDurationMs(undefined), "—");
  assert.equal(formatDurationMs(42_000), "42s");
  assert.equal(formatDurationMs(96_000), "1m 36s");
  assert.equal(formatDelta(237_000, 96_000), "-2m 21s (59% faster)");
  assert.equal(formatDelta(100_000, 120_000), "+20s (20% slower)");
  assert.equal(formatDelta(100_000, 100_000), "No change");
  assert.equal(formatDelta(100_000, undefined), "Pending");
});

test("renderBenchmarkPrBody and replaceBenchmarkTable update receipt in place", () => {
  const initialBody = renderBenchmarkPrBody({
    commitSha: "abc1234",
    branchName: "try/warmstash-cache",
    summaries: [
      {
        file: ".github/workflows/ci.yml",
        migratedJobs: ["build"],
        changes: ["Replaced Swatinem/rust-cache with warmstash/cache@v1"],
        warnings: [],
      },
    ],
    benchmarkRows: [
      {
        file: ".github/workflows/ci.yml",
        baselineMs: 240_000,
        baselineSampleCount: 5,
      },
    ],
  });

  assert.match(initialBody, /git revert abc1234/);
  assert.match(initialBody, /4m 0s \(5 runs\)/);
  assert.match(initialBody, /https:\/\/warmstash\.com\//);
  assert.match(initialBody, /https:\/\/warmstash\.com\/safety\//);
  assert.match(initialBody, /https:\/\/warmstash\.com\/benchmarks\//);
  assert.match(initialBody, /https:\/\/warmstash\.com\/docs\//);
  assert.match(initialBody, /https:\/\/www\.npmjs\.com\/package\/@warmstash\/init/);
  assert.ok(initialBody.includes(BENCHMARK_MARKER_START));
  assert.ok(initialBody.includes(BENCHMARK_MARKER_END));

  const nextTable = renderBenchmarkTable([
    {
      file: ".github/workflows/ci.yml",
      baselineMs: 240_000,
      baselineSampleCount: 5,
      run1Ms: 210_000,
      run1Url: "https://github.com/org/repo/actions/runs/1",
      run2Ms: 96_000,
      run2Url: "https://github.com/org/repo/actions/runs/2",
    },
  ]);
  const updated = replaceBenchmarkTable(initialBody, nextTable);
  assert.match(updated, /\[3m 30s\]\(https:\/\/github\.com\/org\/repo\/actions\/runs\/1\)/);
  assert.match(updated, /\[1m 36s\]\(https:\/\/github\.com\/org\/repo\/actions\/runs\/2\)/);
  assert.match(updated, /-2m 24s \(60% faster\)/);
  assert.match(updated, /git revert abc1234/, "surrounding PR body preserved");
});

test("validateBranchName and validatePrRef reject flags and shell/ref metacharacters", () => {
  assert.equal(validateBranchName("try/warmstash-cache"), "try/warmstash-cache");
  assert.equal(validateBranchName("feat/test-1.2"), "feat/test-1.2");
  for (const bad of [
    "",
    "--upload-pack=evil",
    "-foo",
    "a..b",
    "a//b",
    "a$(id)",
    "a`id`",
    "a;id",
    "has space",
    "foo.lock",
    "/leading",
    "trailing/",
  ]) {
    assert.throws(() => validateBranchName(bad), /Invalid branch name/);
  }

  assert.equal(validatePrRef("42"), "42");
  assert.equal(validatePrRef("try/warmstash-cache"), "try/warmstash-cache");
  assert.equal(
    validatePrRef("https://github.com/warmstash/init/pull/12"),
    "https://github.com/warmstash/init/pull/12",
  );
  for (const bad of ["--repo=attacker/repo", "-R", "0", "https://evil.example/org/repo/pull/1"]) {
    assert.throws(() => validatePrRef(bad), /Invalid PR reference/);
  }
});

test("shellQuote, sanitizeTerminalText, and markdown/URL escaping neutralize untrusted values", () => {
  assert.equal(shellQuote("try/warmstash-cache"), "try/warmstash-cache");
  assert.equal(shellQuote("foo$(bar)'baz"), "'foo$(bar)'\\''baz'");

  const dirtyTerm = "hello \x1b[31mred\x1b[0m \x1b]52;c;ZXZpbA==\x07world\x00!";
  assert.equal(sanitizeTerminalText(dirtyTerm), "hello red world!");

  const table = renderBenchmarkTable([
    {
      file: ".github/workflows/ci|evil<script>.yml",
      run1Ms: 5000,
      run1Url: "javascript:alert(1)",
      run2Ms: 2000,
      run2Url: "https://github.com/org/repo/actions/runs/9",
    },
  ]);
  assert.match(table, /ci\\\|evil&lt;script&gt;\.yml/);
  assert.doesNotMatch(table, /javascript:alert/);
  assert.match(table, /\[2s\]\(https:\/\/github\.com\/org\/repo\/actions\/runs\/9\)/);

  const body = renderBenchmarkPrBody({
    commitSha: "abc1234",
    branchName: "a$(id)",
    summaries: [
      {
        file: "ci.yml",
        migratedJobs: ["build"],
        changes: ["note <img src=x> `tick` [link](https://evil.example)"],
        warnings: ["warn\nnewline"],
      },
    ],
    benchmarkRows: [{ file: "ci.yml" }],
  });
  assert.match(body, /npx @warmstash\/init --measure 'a\$\(id\)'/);
  assert.match(body, /&lt;img src=x&gt; 'tick' \\\[link\\\]/);
  assert.match(body, /warn newline/);
});
