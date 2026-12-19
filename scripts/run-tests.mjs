import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testsDir = path.join(pkgDir, "tests");

const testFiles = fs
  .readdirSync(testsDir)
  .filter((name) => name.endsWith(".test.ts"))
  .sort()
  .map((name) => path.join("tests", name));

if (testFiles.length === 0) {
  throw new Error(`No *.test.ts files found in ${testsDir}`);
}

const require = createRequire(import.meta.url);
const tsxCli = require.resolve("tsx/cli");

execFileSync(process.execPath, [tsxCli, "--test", "--test-concurrency=1", ...testFiles], {
  cwd: pkgDir,
  stdio: "inherit",
});
