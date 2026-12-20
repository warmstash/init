import * as fs from "node:fs";
import * as path from "node:path";

export const MAX_WORKFLOW_BYTES = 1024 * 1024;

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

function isRealDirectory(p: string): boolean {
  try {
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isPathInside(parentReal: string, childReal: string): boolean {
  const rel = path.relative(parentReal, childReal);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function scanWorkspace(repoRoot: string, workflowFilter?: string): WorkspaceScan {
  const found = new Set<string>();
  checkDirForMarkers(repoRoot, found);

  // Inspect 1-level subdirectories to catch monorepo toolchains
  try {
    const entries = fs.readdirSync(repoRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (
        entry.isSymbolicLink() ||
        !entry.isDirectory() ||
        IGNORE_DIRS.has(entry.name) ||
        entry.name.startsWith(".")
      ) {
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

  const githubDir = path.join(repoRoot, ".github");
  const wfDir = path.join(githubDir, "workflows");
  let workflowFiles: string[] = [];
  if (isRealDirectory(githubDir) && isRealDirectory(wfDir)) {
    try {
      const realRoot = fs.realpathSync(repoRoot);
      const realWfDir = fs.realpathSync(wfDir);
      if (isPathInside(realRoot, realWfDir)) {
        workflowFiles = fs
          .readdirSync(wfDir, { withFileTypes: true })
          .filter((entry) => {
            if (entry.isSymbolicLink() || !entry.isFile() || !/\.(yml|yaml)$/i.test(entry.name)) {
              return false;
            }
            const fullPath = path.join(wfDir, entry.name);
            try {
              const st = fs.lstatSync(fullPath);
              if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_WORKFLOW_BYTES) {
                return false;
              }
              return isPathInside(realWfDir, fs.realpathSync(fullPath));
            } catch {
              return false;
            }
          })
          .map((entry) => path.posix.join(".github", "workflows", entry.name))
          .sort();
      }
    } catch {
      workflowFiles = [];
    }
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
