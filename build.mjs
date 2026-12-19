import * as esbuild from "esbuild";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = path.dirname(fileURLToPath(import.meta.url));
const outfile = path.join(pkgDir, "dist", "cli.mjs");
const MAX_BYTES = 65_000;

async function build() {
  const result = await esbuild.build({
    absWorkingDir: pkgDir,
    entryPoints: ["src/cli.ts"],
    outfile: "dist/cli.mjs",
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    minify: true,
    treeShaking: true,
    metafile: true,
    banner: {
      js: "#!/usr/bin/env node",
    },
    logLevel: "info",
  });

  const contents = fs.readFileSync(outfile, "utf8");
  if (contents.includes("//# sourceMappingURL=")) {
    throw new Error("dist/cli.mjs unexpectedly contains an inline sourcemap");
  }
  const bytes = Buffer.byteLength(contents, "utf8");
  fs.chmodSync(outfile, 0o755);

  console.log(
    `\n=== dist/cli.mjs: ${bytes.toLocaleString("en-US")} bytes (budget: ${MAX_BYTES.toLocaleString("en-US")} bytes) ===`,
  );
  if (result.metafile) {
    console.log(await esbuild.analyzeMetafile(result.metafile));
  }
  if (bytes > MAX_BYTES) {
    throw new Error(
      `dist/cli.mjs size ${bytes.toLocaleString("en-US")} B exceeds budget ${MAX_BYTES.toLocaleString("en-US")} B`,
    );
  }
}

build().catch((err) => {
  console.error("Build failed:", err);
  process.exit(1);
});
