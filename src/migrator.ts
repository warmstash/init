export interface DiffLine {
  kind: "ctx" | "add" | "del";
  text: string;
}

export interface MigrationResult {
  updatedYaml: string;
  changed: boolean;
  alreadyConfigured: boolean;
  diffLines: DiffLine[];
  revertLines: DiffLine[];
  detectedModes: string[];
  migratedJobs: string[];
  skippedJobs: string[];
  changes: string[];
  warnings: string[];
}

const PRESET_MARKERS: Array<{ pattern: RegExp; mode: string }> = [
  { pattern: /\bpnpm\b|pnpm-lock\.yaml/i, mode: "pnpm" },
  { pattern: /\byarn\b|yarn\.lock/i, mode: "yarn" },
  { pattern: /\bbun\b|bun\.lock/i, mode: "bun" },
  { pattern: /\bnpm\b|package-lock\.json|setup-node/i, mode: "npm" },
  {
    pattern: /\bcargo\b|rust-cache|rust-toolchain|Cargo\.lock|Swatinem\/rust-cache|setup-rust/i,
    mode: "rust",
  },
  { pattern: /\bgo\b|setup-go|go\.sum/i, mode: "go" },
  { pattern: /\buv\b|setup-uv/i, mode: "uv" },
  { pattern: /\bpoetry\b/i, mode: "poetry" },
  { pattern: /\bpip\b|setup-python|requirements\.txt/i, mode: "python" },
  { pattern: /\bgradle\b|setup-gradle/i, mode: "gradle" },
  { pattern: /\bmaven\b|pom\.xml/i, mode: "maven" },
  { pattern: /\bcmake\b|ninja|ccache/i, mode: "cmake" },
];

const BUILD_SIGNAL_RE =
  /\b(pnpm|npm|yarn|bun|cargo|go\s+(build|test|vet)|uv\s+(sync|run)|pip\s+install|poetry\s+install|pytest|cmake|ninja|gradle|mvn|mvnw|bundle\s+install|setup-node|setup-go|setup-python|setup-uv|rust-toolchain)\b/i;

const CACHE_ACTION_RE = /^(\s*)(-\s+)?uses:\s*['"]?actions\/cache@[^\s#'"]+['"]?(.*)$/m;
const CACHE_RESTORE_RE = /^(\s*)(-\s+)?uses:\s*['"]?actions\/cache\/restore@[^\s#'"]+['"]?(.*)$/m;
const CACHE_SAVE_RE = /^(\s*)(-\s+)?uses:\s*['"]?actions\/cache\/save@[^\s#'"]+['"]?(.*)$/m;
const RUST_CACHE_RE = /^(\s*)(-\s+)?uses:\s*['"]?Swatinem\/rust-cache@[^\s#'"]+['"]?(.*)$/m;
const SETUP_NODE_RE = /\buses:\s*['"]?actions\/setup-node@/;
const SETUP_PYTHON_RE = /\buses:\s*['"]?actions\/setup-python@/;
const SETUP_GO_RE = /\buses:\s*['"]?actions\/setup-go@/;
const SETUP_UV_RE = /\buses:\s*['"]?astral-sh\/setup-uv@/;
const CHECKOUT_RE = /\buses:\s*['"]?actions\/checkout@/;
const TOOLCHAIN_SETUP_RE =
  /\buses:\s*['"]?(actions\/setup-(node|python|go|java)|dtolnay\/rust-toolchain|pnpm\/action-setup|astral-sh\/setup-uv|oven-sh\/setup-bun|gradle\/actions\/setup-gradle)@/;

const WARMSTASH_SUPPORTED_CACHE_KEYS = new Set([
  "path",
  "key",
  "restore-keys",
  "fail-on-cache-miss",
  "readonly",
  "slot",
  "save-on-exact-hit",
  "cache",
  "detect",
  "export-envs",
  "write-summary",
]);

const STRIPPED_CACHE_KEYS = new Set([
  "enablecrossosarchive",
  "save-always",
  "upload-chunk-size",
]);

const RUST_CACHE_ONLY_KEYS = new Set([
  "workspaces",
  "shared-key",
  "cache-on-failure",
  "cache-all-crates",
  "cache-directories",
  "cache-targets",
  "cache-workspace-crates",
  "cache-provider",
  "prefix-key",
  "save-if",
  "env-vars",
  "lookup-only",
  "key",
]);

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function isBlankOrComment(line: string): boolean {
  const t = line.trim();
  return t === "" || t.startsWith("#");
}

function detectModesFromText(yaml: string): string[] {
  const found = new Set<string>();
  for (const entry of PRESET_MARKERS) {
    if (entry.pattern.test(yaml)) {
      found.add(entry.mode);
    }
  }
  if (found.has("uv") || found.has("poetry")) {
    found.delete("python");
  }
  if (found.size === 0) {
    found.add("auto");
  }
  return Array.from(found);
}

interface KeySpan {
  key: string;
  start: number;
  end: number; // exclusive
}

function parseMapBlocks(
  lines: string[],
  startIdx: number,
  endIdx: number,
  childIndent: number,
): KeySpan[] {
  const spans: KeySpan[] = [];
  for (let i = startIdx; i < endIdx; i++) {
    const line = lines[i] ?? "";
    if (isBlankOrComment(line)) continue;
    const ind = indentOf(line);
    if (ind < childIndent) break;
    if (ind === childIndent) {
      const m = line.trim().match(/^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:/);
      if (m && m[1]) {
        const key = m[1].replace(/^['"]|['"]$/g, "");
        if (spans.length > 0) {
          spans[spans.length - 1]!.end = i;
        }
        spans.push({ key, start: i, end: endIdx });
      }
    }
  }
  return spans;
}

function findFirstChildIndent(
  lines: string[],
  startIdx: number,
  endIdx: number,
  minIndent: number,
): number {
  for (let i = startIdx; i < endIdx; i++) {
    const line = lines[i] ?? "";
    if (isBlankOrComment(line)) continue;
    const ind = indentOf(line);
    if (ind >= minIndent) return ind;
    break;
  }
  return -1;
}

interface StepSpan {
  start: number;
  end: number; // exclusive
  dashIndent: number;
  propIndent: number;
}

function parseSteps(lines: string[], startIdx: number, endIdx: number): StepSpan[] {
  const dashIndent = findFirstChildIndent(lines, startIdx, endIdx, 0);
  if (dashIndent < 0) return [];
  const steps: StepSpan[] = [];
  for (let i = startIdx; i < endIdx; i++) {
    const line = lines[i] ?? "";
    if (isBlankOrComment(line)) continue;
    const ind = indentOf(line);
    if (ind < dashIndent) break;
    if (ind === dashIndent && line.trimStart().startsWith("- ")) {
      if (steps.length > 0) {
        steps[steps.length - 1]!.end = i;
      }
      steps.push({
        start: i,
        end: endIdx,
        dashIndent,
        propIndent: dashIndent + 2,
      });
    } else if (ind === dashIndent && line.trim() === "-") {
      if (steps.length > 0) {
        steps[steps.length - 1]!.end = i;
      }
      steps.push({
        start: i,
        end: endIdx,
        dashIndent,
        propIndent: dashIndent + 2,
      });
    }
  }
  return steps;
}

function findWithBlock(
  stepLines: string[],
): { start: number; end: number; keyIndent: number; childIndent: number } | null {
  for (let i = 0; i < stepLines.length; i++) {
    const line = stepLines[i] ?? "";
    if (isBlankOrComment(line)) continue;
    const m = line.match(/^(\s*)(?:-\s+)?with:\s*(#.*)?$/);
    if (!m) continue;
    const keyIndent = (m[1]?.length ?? 0) + (line.trimStart().startsWith("- ") ? 2 : 0);
    let end = stepLines.length;
    let childIndent = -1;
    for (let j = i + 1; j < stepLines.length; j++) {
      const next = stepLines[j] ?? "";
      if (isBlankOrComment(next)) continue;
      const nextInd = indentOf(next);
      if (nextInd <= keyIndent) {
        end = j;
        break;
      }
      if (childIndent < 0) childIndent = nextInd;
    }
    return { start: i, end, keyIndent, childIndent: childIndent > 0 ? childIndent : keyIndent + 2 };
  }
  return null;
}

interface WithEntry {
  key: string;
  start: number; // relative to stepLines
  end: number; // exclusive
}

function parseWithEntries(
  stepLines: string[],
  block: { start: number; end: number; childIndent: number },
): WithEntry[] {
  const entries: WithEntry[] = [];
  for (let i = block.start + 1; i < block.end; i++) {
    const line = stepLines[i] ?? "";
    if (isBlankOrComment(line)) continue;
    const ind = indentOf(line);
    if (ind === block.childIndent) {
      const m = line.trim().match(/^([A-Za-z0-9_.-]+)\s*:/);
      if (m && m[1]) {
        if (entries.length > 0) entries[entries.length - 1]!.end = i;
        entries.push({ key: m[1], start: i, end: block.end });
      }
    }
  }
  return entries;
}

function stripEmptyWith(stepLines: string[], withStart: number, withEnd: number): string[] {
  let hasContent = false;
  for (let i = withStart + 1; i < withEnd; i++) {
    if (!isBlankOrComment(stepLines[i] ?? "")) {
      hasContent = true;
      break;
    }
  }
  if (hasContent) return stepLines;
  return [...stepLines.slice(0, withStart), ...stepLines.slice(withEnd)];
}

function ensurePermissionsInRange(
  lines: string[],
  startIdx: number,
  endIdx: number,
  propIndent: number,
  label: string,
  changes: string[],
  warnings: string[],
): { lines: string[]; delta: number } {
  const pad = " ".repeat(propIndent);
  const childPad = " ".repeat(propIndent + 2);
  let permLineIdx = -1;
  for (let i = startIdx; i < endIdx; i++) {
    const line = lines[i] ?? "";
    if (isBlankOrComment(line)) continue;
    if (indentOf(line) === propIndent && line.trimStart().startsWith("permissions:")) {
      permLineIdx = i;
      break;
    }
  }

  if (permLineIdx >= 0) {
    const line = lines[permLineIdx] ?? "";
    const afterColon = line.replace(/^\s*permissions:\s*/, "").replace(/#.*$/, "").trim();
    if (afterColon === "{}") {
      const replacement = [`${pad}permissions:`, `${childPad}contents: read`, `${childPad}id-token: write`];
      const next = [...lines.slice(0, permLineIdx), ...replacement, ...lines.slice(permLineIdx + 1)];
      changes.push(`Expanded ${label} permissions: {} to include id-token: write`);
      return { lines: next, delta: replacement.length - 1 };
    }
    if (afterColon !== "") {
      warnings.push(
        `Could not auto-edit scalar ${label} "permissions: ${afterColon}". Add "id-token: write" manually for keyless OIDC.`,
      );
      return { lines, delta: 0 };
    }
    // Block permissions: inspect existing children
    let blockEnd = endIdx;
    for (let j = permLineIdx + 1; j < endIdx; j++) {
      const next = lines[j] ?? "";
      if (isBlankOrComment(next)) continue;
      if (indentOf(next) <= propIndent) {
        blockEnd = j;
        break;
      }
      if (/^\s*id-token:\s*write\b/.test(next)) {
        return { lines, delta: 0 };
      }
      if (/^\s*id-token:\s*/.test(next)) {
        const updated = [...lines];
        updated[j] = `${lines[j]!.match(/^\s*/)?.[0] ?? childPad}id-token: write`;
        changes.push(`Updated ${label} permissions.id-token to write for keyless OIDC`);
        return { lines: updated, delta: 0 };
      }
    }
    const insertAt = blockEnd;
    let adjustedInsert = insertAt;
    while (adjustedInsert > permLineIdx + 1 && isBlankOrComment(lines[adjustedInsert - 1] ?? "")) {
      adjustedInsert--;
    }
    const childInd = findFirstChildIndent(lines, permLineIdx + 1, blockEnd, propIndent + 1);
    const entryPad = " ".repeat(childInd > 0 ? childInd : propIndent + 2);
    const next = [
      ...lines.slice(0, adjustedInsert),
      `${entryPad}id-token: write`,
      ...lines.slice(adjustedInsert),
    ];
    changes.push(`Added id-token: write to ${label} permissions for keyless OIDC`);
    return { lines: next, delta: 1 };
  }

  return { lines, delta: 0 };
}

function ensureTopLevelPermissions(
  lines: string[],
  changes: string[],
  warnings: string[],
): string[] {
  let hasTopPerm = false;
  for (const line of lines) {
    if (!isBlankOrComment(line) && indentOf(line) === 0 && line.startsWith("permissions:")) {
      hasTopPerm = true;
      break;
    }
  }
  if (hasTopPerm) {
    return ensurePermissionsInRange(lines, 0, lines.length, 0, "workflow", changes, warnings).lines;
  }

  let insertAfter = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (indentOf(line) === 0 && /^(name|run-name|on):/.test(line)) {
      insertAfter = i;
      if (line.startsWith("on:")) {
        let j = i + 1;
        while (j < lines.length) {
          const next = lines[j] ?? "";
          if (next.trim() === "" || indentOf(next) > 0) {
            if (next.trim() !== "") insertAfter = j;
            j++;
            continue;
          }
          break;
        }
        break;
      }
    }
  }

  const block = ["permissions:", "  contents: read", "  id-token: write"];
  changes.push("Added top-level permissions with id-token: write for keyless GitHub OIDC");
  if (insertAfter < 0) {
    return [...block, "", ...lines];
  }
  const out = [...lines];
  out.splice(insertAfter + 1, 0, "", ...block);
  return out;
}

function rewriteCacheStep(
  stepLines: string[],
  kind: "cache" | "restore" | "rust-cache",
  changes: string[],
): string[] {
  const firstRe =
    kind === "rust-cache"
      ? RUST_CACHE_RE
      : kind === "restore"
        ? CACHE_RESTORE_RE
        : CACHE_ACTION_RE;

  const out = [...stepLines];
  for (let i = 0; i < out.length; i++) {
    const line = out[i] ?? "";
    const m = line.match(firstRe);
    if (m) {
      out[i] = `${m[1] ?? ""}${m[2] ?? ""}uses: warmstash/cache@v1${m[3] ?? ""}`;
      break;
    }
  }

  if (kind === "rust-cache") {
    changes.push("Replaced Swatinem/rust-cache with warmstash/cache@v1");
  } else if (kind === "restore") {
    changes.push("Replaced actions/cache/restore with warmstash/cache@v1");
  } else {
    changes.push("Replaced actions/cache with warmstash/cache@v1");
  }

  const withBlock = findWithBlock(out);
  if (!withBlock) return out;
  const entries = parseWithEntries(out, withBlock);
  if (entries.length === 0) return out;

  const keptLines: string[] = [];
  let cursor = withBlock.start + 1;
  const droppedKeys: string[] = [];
  let mappedLookupOnly = false;

  for (const entry of entries) {
    // Preserve intervening comments/blank lines before entry
    while (cursor < entry.start) {
      keptLines.push(out[cursor]!);
      cursor++;
    }
    const lower = entry.key.toLowerCase();
    if (kind === "rust-cache" && RUST_CACHE_ONLY_KEYS.has(lower)) {
      droppedKeys.push(entry.key);
      cursor = entry.end;
      continue;
    }
    if (lower === "lookup-only") {
      const rawLine = out[entry.start] ?? "";
      const m = rawLine.match(/^(\s*)lookup-only:\s*(.+)$/);
      if (m) {
        const val = m[2]!.replace(/#.*$/, "").trim().toLowerCase();
        if (val === "true") {
          keptLines.push(`${m[1]}readonly: true`);
          mappedLookupOnly = true;
        } else {
          droppedKeys.push(entry.key);
        }
      }
      cursor = entry.end;
      continue;
    }
    if (STRIPPED_CACHE_KEYS.has(lower)) {
      droppedKeys.push(entry.key);
      cursor = entry.end;
      continue;
    }
    if (kind !== "rust-cache" && !WARMSTASH_SUPPORTED_CACHE_KEYS.has(lower)) {
      // Keep unknown inputs untouched unless explicitly stripped
      for (let i = entry.start; i < entry.end; i++) keptLines.push(out[i]!);
    } else {
      for (let i = entry.start; i < entry.end; i++) keptLines.push(out[i]!);
    }
    cursor = entry.end;
  }
  while (cursor < withBlock.end) {
    keptLines.push(out[cursor]!);
    cursor++;
  }

  if (mappedLookupOnly) {
    changes.push("Mapped lookup-only: true to readonly: true");
  }
  if (droppedKeys.length > 0) {
    changes.push(
      `Removed unsupported ${kind === "rust-cache" ? "rust-cache" : "actions/cache"} input(s): ${droppedKeys.join(", ")}`,
    );
  }

  const rebuilt = [
    ...out.slice(0, withBlock.start + 1),
    ...keptLines,
    ...out.slice(withBlock.end),
  ];
  return stripEmptyWith(rebuilt, withBlock.start, withBlock.start + 1 + keptLines.length);
}

function rewriteSetupStep(
  stepLines: string[],
  kind: "node" | "python" | "go" | "uv",
  changes: string[],
): { lines: string[]; modified: boolean } {
  const withBlock = findWithBlock(stepLines);
  if (kind === "go") {
    if (!withBlock) {
      const firstLine = stepLines[0] ?? "";
      const keyInd = firstLine.match(/^(\s*)(?:-\s+)?/)?.[1]?.length ?? 0;
      const withPad = " ".repeat(keyInd + (firstLine.trimStart().startsWith("- ") ? 2 : 0));
      const childPad = " ".repeat(withPad.length + 2);
      changes.push("Set cache: false on actions/setup-go so warmstash owns the Go cache");
      return {
        lines: [...stepLines, `${withPad}with:`, `${childPad}cache: false`],
        modified: true,
      };
    }
    const entries = parseWithEntries(stepLines, withBlock);
    const cacheEntry = entries.find((e) => e.key === "cache");
    const childPad = " ".repeat(withBlock.childIndent);
    if (cacheEntry) {
      const raw = stepLines[cacheEntry.start] ?? "";
      if (/cache:\s*['"]?false['"]?\s*(#.*)?$/.test(raw)) {
        return { lines: stepLines, modified: false };
      }
      const next = [...stepLines];
      next[cacheEntry.start] = `${childPad}cache: false`;
      changes.push("Set cache: false on actions/setup-go so warmstash owns the Go cache");
      return { lines: next, modified: true };
    }
    const next = [
      ...stepLines.slice(0, withBlock.end),
      `${childPad}cache: false`,
      ...stepLines.slice(withBlock.end),
    ];
    changes.push("Added cache: false on actions/setup-go so warmstash owns the Go cache");
    return { lines: next, modified: true };
  }

  if (!withBlock) return { lines: stepLines, modified: false };
  const entries = parseWithEntries(stepLines, withBlock);
  const keptLines: string[] = [];
  let cursor = withBlock.start + 1;
  let modified = false;
  const childPad = " ".repeat(withBlock.childIndent);

  for (const entry of entries) {
    while (cursor < entry.start) {
      keptLines.push(stepLines[cursor]!);
      cursor++;
    }
    if (kind === "node" || kind === "python") {
      if (entry.key === "cache" || entry.key === "cache-dependency-path") {
        modified = true;
        if (entry.key === "cache") {
          changes.push(
            `Removed built-in setup-${kind} cache setting so warmstash owns the cache path`,
          );
        }
        cursor = entry.end;
        continue;
      }
    } else if (kind === "uv") {
      if (entry.key === "enable-cache") {
        const raw = stepLines[entry.start] ?? "";
        if (/enable-cache:\s*['"]?true['"]?\s*(#.*)?$/.test(raw)) {
          keptLines.push(`${childPad}enable-cache: false`);
          changes.push("Set enable-cache: false on astral-sh/setup-uv so warmstash owns uv cache");
          modified = true;
        } else {
          for (let i = entry.start; i < entry.end; i++) keptLines.push(stepLines[i]!);
        }
        cursor = entry.end;
        continue;
      }
      if (entry.key === "cache-dependency-glob" || entry.key === "cache-suffix") {
        modified = true;
        cursor = entry.end;
        continue;
      }
    }
    for (let i = entry.start; i < entry.end; i++) keptLines.push(stepLines[i]!);
    cursor = entry.end;
  }
  while (cursor < withBlock.end) {
    keptLines.push(stepLines[cursor]!);
    cursor++;
  }

  if (!modified) return { lines: stepLines, modified: false };
  const rebuilt = [
    ...stepLines.slice(0, withBlock.start + 1),
    ...keptLines,
    ...stepLines.slice(withBlock.end),
  ];
  return {
    lines: stripEmptyWith(rebuilt, withBlock.start, withBlock.start + 1 + keptLines.length),
    modified: true,
  };
}

function computeSimpleDiff(beforeLines: string[], afterLines: string[]): DiffLine[] {
  const diff: DiffLine[] = [];
  let i = 0;
  let j = 0;

  while (i < beforeLines.length || j < afterLines.length) {
    if (i < beforeLines.length && j < afterLines.length && beforeLines[i] === afterLines[j]) {
      diff.push({ kind: "ctx", text: `  ${beforeLines[i]}` });
      i++;
      j++;
      continue;
    }

    let lookAheadAfter = -1;
    for (let k = j + 1; k < Math.min(afterLines.length, j + 16); k++) {
      if (i < beforeLines.length && afterLines[k] === beforeLines[i]) {
        lookAheadAfter = k;
        break;
      }
    }
    let lookAheadBefore = -1;
    for (let k = i + 1; k < Math.min(beforeLines.length, i + 16); k++) {
      if (j < afterLines.length && beforeLines[k] === afterLines[j]) {
        lookAheadBefore = k;
        break;
      }
    }

    if (
      lookAheadAfter !== -1 &&
      (lookAheadBefore === -1 || lookAheadAfter - j <= lookAheadBefore - i)
    ) {
      while (j < lookAheadAfter) {
        diff.push({ kind: "add", text: `+ ${afterLines[j]}` });
        j++;
      }
    } else if (lookAheadBefore !== -1) {
      while (i < lookAheadBefore) {
        diff.push({ kind: "del", text: `- ${beforeLines[i]}` });
        i++;
      }
    } else {
      if (i < beforeLines.length) {
        diff.push({ kind: "del", text: `- ${beforeLines[i]}` });
        i++;
      }
      if (j < afterLines.length) {
        diff.push({ kind: "add", text: `+ ${afterLines[j]}` });
        j++;
      }
    }
  }
  return diff;
}

export function formatUnifiedDiff(
  filePath: string,
  diffLines: DiffLine[],
  contextLines: number = 3,
): string {
  const changedIndices: number[] = [];
  diffLines.forEach((line, idx) => {
    if (line.kind !== "ctx") changedIndices.push(idx);
  });
  if (changedIndices.length === 0) return "";

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(diffLines.length, idx + contextLines + 1);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const out = [`--- a/${filePath}`, `+++ b/${filePath}`];
  for (const hunk of hunks) {
    let oldStart = 1;
    let newStart = 1;
    for (let i = 0; i < hunk.start; i++) {
      const k = diffLines[i]?.kind;
      if (k !== "add") oldStart++;
      if (k !== "del") newStart++;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let i = hunk.start; i < hunk.end; i++) {
      const line = diffLines[i]!;
      if (line.kind === "ctx") {
        oldCount++;
        newCount++;
        body.push(` ${line.text.slice(2)}`);
      } else if (line.kind === "del") {
        oldCount++;
        body.push(`-${line.text.slice(2)}`);
      } else {
        newCount++;
        body.push(`+${line.text.slice(2)}`);
      }
    }
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...body);
  }
  return out.join("\n");
}

function invertDiffLines(diffLines: DiffLine[]): DiffLine[] {
  return diffLines.map((entry) => {
    if (entry.kind === "add") return { kind: "del", text: `- ${entry.text.slice(2)}` };
    if (entry.kind === "del") return { kind: "add", text: `+ ${entry.text.slice(2)}` };
    return entry;
  });
}

function migrateJobBlock(
  jobId: string,
  jobLines: string[],
  jobPropIndent: number,
  changes: string[],
  warnings: string[],
): { lines: string[]; migrated: boolean } {
  const jobText = jobLines.join("\n");
  if (/uses:\s*['"]?warmstash\/cache@/.test(jobText)) {
    return { lines: jobLines, migrated: false };
  }

  const propSpans = parseMapBlocks(jobLines, 1, jobLines.length, jobPropIndent);
  const stepsProp = propSpans.find((s) => s.key === "steps");
  if (!stepsProp) {
    return { lines: jobLines, migrated: false };
  }

  const steps = parseSteps(jobLines, stepsProp.start + 1, stepsProp.end);
  if (steps.length === 0) {
    return { lines: jobLines, migrated: false };
  }

  const hasCheckout = CHECKOUT_RE.test(jobText);
  const hasCacheAction =
    CACHE_ACTION_RE.test(jobText) ||
    CACHE_RESTORE_RE.test(jobText) ||
    CACHE_SAVE_RE.test(jobText) ||
    RUST_CACHE_RE.test(jobText);
  const hasSetupCache =
    (SETUP_NODE_RE.test(jobText) && /^\s*cache:\s*['"]?(npm|pnpm|yarn)/m.test(jobText)) ||
    (SETUP_PYTHON_RE.test(jobText) && /^\s*cache:\s*['"]?(pip|pipenv|poetry)/m.test(jobText)) ||
    SETUP_GO_RE.test(jobText) ||
    (SETUP_UV_RE.test(jobText) && /^\s*enable-cache:\s*['"]?true/m.test(jobText));
  const hasBuildSignal = BUILD_SIGNAL_RE.test(jobText);

  if (!hasCacheAction && !hasSetupCache && !(hasCheckout && hasBuildSignal)) {
    return { lines: jobLines, migrated: false };
  }

  const rewrittenSteps: string[][] = [];
  let hasWarmStashStep = false;
  let lastCheckoutIdx = -1;
  let lastSetupIdx = -1;
  let jobModified = false;

  for (let idx = 0; idx < steps.length; idx++) {
    const span = steps[idx]!;
    const rawStep = jobLines.slice(span.start, span.end);
    const stepText = rawStep.join("\n");

    if (CACHE_SAVE_RE.test(stepText)) {
      changes.push(`Removed redundant actions/cache/save step in job "${jobId}"`);
      jobModified = true;
      continue;
    }

    if (CACHE_RESTORE_RE.test(stepText)) {
      rewrittenSteps.push(rewriteCacheStep(rawStep, "restore", changes));
      hasWarmStashStep = true;
      jobModified = true;
      continue;
    }

    if (RUST_CACHE_RE.test(stepText)) {
      rewrittenSteps.push(rewriteCacheStep(rawStep, "rust-cache", changes));
      hasWarmStashStep = true;
      jobModified = true;
      continue;
    }

    if (CACHE_ACTION_RE.test(stepText)) {
      rewrittenSteps.push(rewriteCacheStep(rawStep, "cache", changes));
      hasWarmStashStep = true;
      jobModified = true;
      continue;
    }

    let processed = rawStep;
    if (SETUP_NODE_RE.test(stepText)) {
      const res = rewriteSetupStep(processed, "node", changes);
      processed = res.lines;
      if (res.modified) jobModified = true;
    } else if (SETUP_PYTHON_RE.test(stepText)) {
      const res = rewriteSetupStep(processed, "python", changes);
      processed = res.lines;
      if (res.modified) jobModified = true;
    } else if (SETUP_GO_RE.test(stepText)) {
      const res = rewriteSetupStep(processed, "go", changes);
      processed = res.lines;
      if (res.modified) jobModified = true;
    } else if (SETUP_UV_RE.test(stepText)) {
      const res = rewriteSetupStep(processed, "uv", changes);
      processed = res.lines;
      if (res.modified) jobModified = true;
    }

    if (CHECKOUT_RE.test(stepText)) {
      lastCheckoutIdx = rewrittenSteps.length;
    } else if (TOOLCHAIN_SETUP_RE.test(stepText)) {
      lastSetupIdx = rewrittenSteps.length;
    }
    rewrittenSteps.push(processed);
  }

  if (!hasWarmStashStep) {
    const dashPad = " ".repeat(steps[0]!.dashIndent);
    const insertIdx = Math.max(lastSetupIdx, lastCheckoutIdx);
    const stepLine = `${dashPad}- uses: warmstash/cache@v1`;
    if (insertIdx >= 0) {
      rewrittenSteps.splice(insertIdx + 1, 0, [stepLine]);
      changes.push(
        `Inserted warmstash/cache@v1 after ${lastSetupIdx >= lastCheckoutIdx ? "toolchain setup" : "actions/checkout"} in job "${jobId}"`,
      );
    } else {
      rewrittenSteps.unshift([stepLine]);
      changes.push(`Inserted warmstash/cache@v1 at start of job "${jobId}"`);
    }
    jobModified = true;
  }

  if (!jobModified) {
    return { lines: jobLines, migrated: false };
  }

  const flatSteps = rewrittenSteps.flat();
  const rebuiltJob = [
    ...jobLines.slice(0, stepsProp.start + 1),
    ...flatSteps,
    ...jobLines.slice(stepsProp.end),
  ];
  const permFixed = ensurePermissionsInRange(
    rebuiltJob,
    1,
    rebuiltJob.length,
    jobPropIndent,
    `job "${jobId}"`,
    changes,
    warnings,
  );
  return { lines: permFixed.lines, migrated: true };
}

export function migrateWorkflowYaml(input: string): MigrationResult {
  const normalized = input.replace(/\r\n/g, "\n").trimEnd();
  if (!normalized) {
    const fallback = [
      "permissions:",
      "  contents: read",
      "  id-token: write",
      "",
      "steps:",
      "  - uses: actions/checkout@v4",
      "  - uses: warmstash/cache@v1",
    ];
    const diffLines: DiffLine[] = fallback.map((text) => ({ kind: "add", text: `+ ${text}` }));
    return {
      updatedYaml: `${fallback.join("\n")}\n`,
      changed: true,
      alreadyConfigured: false,
      diffLines,
      revertLines: invertDiffLines(diffLines),
      detectedModes: ["auto"],
      migratedJobs: ["default"],
      skippedJobs: [],
      changes: ["Added warmstash/cache@v1 with auto-detection and OIDC id-token: write"],
      warnings: [],
    };
  }

  const originalLines = normalized.split("\n");
  const detectedModes = detectModesFromText(normalized);
  if (/uses:\s*['"]?warmstash\/cache@/.test(normalized)) {
    return {
      updatedYaml: `${normalized}\n`,
      changed: false,
      alreadyConfigured: true,
      diffLines: originalLines.map((line) => ({ kind: "ctx", text: `  ${line}` })),
      revertLines: originalLines.map((line) => ({ kind: "ctx", text: `  ${line}` })),
      detectedModes,
      migratedJobs: [],
      skippedJobs: [],
      changes: [],
      warnings: [],
    };
  }

  const changes: string[] = [];
  const warnings: string[] = [];
  const migratedJobs: string[] = [];
  const skippedJobs: string[] = [];

  // Find top-level `jobs:` block
  const topBlocks = parseMapBlocks(originalLines, 0, originalLines.length, 0);
  const jobsBlock = topBlocks.find((b) => b.key === "jobs");

  let finalLines: string[];
  if (jobsBlock) {
    const jobIndent = findFirstChildIndent(originalLines, jobsBlock.start + 1, jobsBlock.end, 1);
    const jobSpans =
      jobIndent > 0
        ? parseMapBlocks(originalLines, jobsBlock.start + 1, jobsBlock.end, jobIndent)
        : [];
    const outJobs: string[] = [originalLines[jobsBlock.start]!];
    let cursor = jobsBlock.start + 1;

    for (const span of jobSpans) {
      while (cursor < span.start) {
        outJobs.push(originalLines[cursor]!);
        cursor++;
      }
      const rawJob = originalLines.slice(span.start, span.end);
      const jobPropIndent = findFirstChildIndent(rawJob, 1, rawJob.length, jobIndent + 1);
      if (jobPropIndent < 0) {
        outJobs.push(...rawJob);
        skippedJobs.push(span.key);
        cursor = span.end;
        continue;
      }
      const res = migrateJobBlock(span.key, rawJob, jobPropIndent, changes, warnings);
      outJobs.push(...res.lines);
      if (res.migrated) {
        migratedJobs.push(span.key);
      } else {
        skippedJobs.push(span.key);
      }
      cursor = span.end;
    }
    while (cursor < jobsBlock.end) {
      outJobs.push(originalLines[cursor]!);
      cursor++;
    }

    finalLines = [
      ...originalLines.slice(0, jobsBlock.start),
      ...outJobs,
      ...originalLines.slice(jobsBlock.end),
    ];
  } else {
    // Fallback for bare step snippets pasted without `jobs:`
    const synth = ["  job:", "    steps:", ...originalLines.map((l) => `    ${l}`)];
    const res = migrateJobBlock("default", synth, 4, changes, warnings);
    finalLines = res.migrated ? res.lines.slice(2).map((l) => l.slice(4)) : [...originalLines];
    if (res.migrated) migratedJobs.push("default");
  }

  if (migratedJobs.length > 0) {
    finalLines = ensureTopLevelPermissions(finalLines, changes, warnings);
  }

  const diffLines = computeSimpleDiff(originalLines, finalLines);
  const changed = diffLines.some((d) => d.kind !== "ctx");

  return {
    updatedYaml: `${finalLines.join("\n")}\n`,
    changed,
    alreadyConfigured: false,
    diffLines,
    revertLines: invertDiffLines(diffLines),
    detectedModes,
    migratedJobs,
    skippedJobs,
    changes: Array.from(new Set(changes)),
    warnings: Array.from(new Set(warnings)),
  };
}
