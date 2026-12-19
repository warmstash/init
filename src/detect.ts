import * as fs from "node:fs";
import * as path from "node:path";

export interface WorkspaceScan {
  repoRoot: string;
  detectedMarkers: string[];
  workflowFiles: string[];
}

const MARKER_MODES: Array<{ files: string[]; mode: string }> = [
  { files: ["Cargo.lock", "Cargo.toml"], mode: "rust" },
  { files: ["pnpm-lock.yaml", "pnpm-workspace.yaml"], mode: "pnpm" },
  { files: ["package-lock.json", "npm-shrinkwrap.json"], mode: "npm" },
  { files: ["yarn.lock"], mode: "yarn" },
  { files: ["bun.lock", "bun.lockb"], mode: "bun" },
  { files: ["go.sum", "go.mod"], mode: "go" },
  { files: ["uv.lock"], mode: "uv" },
  { files: ["poetry.lock"], mode: "poetry" },
  { files: ["requirements.txt", "pyproject.toml"], mode: "python" },
  { files: ["CMakeLists.txt"], mode: "cmake" },
  { files: ["pom.xml"], mode: "maven" },
  { files: ["build.gradle", "build.gradle.kts", "gradle.lockfile"], mode: "gradle" },
  { files: ["Gemfile.lock"], mode: "ruby" },
];

const IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".venv",
  "vendor",
]);

function checkDirForMarkers(dir: string, found: Set<string>): void {
  for (const entry of MARKER_MODES) {
    if (entry.files.some((f) => fs.existsSync(path.join(dir, f)))) {
      found.add(entry.mode);
    }
  }
}

export function scanWorkspace(repoRoot: string, workflowFilter?: string): WorkspaceScan {
  const found = new Set<string>();
  checkDirForMarkers(repoRoot, found);

  // Inspect 1-level subdirectories to catch monorepo toolchains
  try {
    const entries = fs.readdirSync(repoRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || IGNORE_DIRS.has(entry.name) || entry.name.startsWith(".")) {
        continue;
      }
      checkDirForMarkers(path.join(repoRoot, entry.name), found);
    }
  } catch {
    // Non-fatal: root scan already ran
  }

  if (found.has("uv") || found.has("poetry")) {
    found.delete("python");
  }

  const wfDir = path.join(repoRoot, ".github", "workflows");
  let workflowFiles: string[] = [];
  if (fs.existsSync(wfDir) && fs.statSync(wfDir).isDirectory()) {
    workflowFiles = fs
      .readdirSync(wfDir)
      .filter((name) => /\.(yml|yaml)$/i.test(name))
      .sort()
      .map((name) => path.posix.join(".github", "workflows", name));
  }

  if (workflowFilter) {
    const needle = workflowFilter.replace(/\\/g, "/").toLowerCase();
    workflowFiles = workflowFiles.filter((rel) => rel.toLowerCase().includes(needle));
  }

  return {
    repoRoot,
    detectedMarkers: Array.from(found).sort(),
    workflowFiles,
  };
}
