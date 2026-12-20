import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  BENCHMARK_MARKER_END,
  BENCHMARK_MARKER_START,
  computeMedian,
  renderBenchmarkPrBody,
  renderBenchmarkTable,
  replaceBenchmarkTable,
} from "../src/pr";
import { formatDelta, formatDurationMs } from "../src/ui";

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
