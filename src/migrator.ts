import { stripControlChars } from "./ui";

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

const CACHE_ACTION_RE = /^(\s*)(-\s+)?uses:\s*['"]?actions\/cache@[^\s#'"]+['"]?(.*)$/i;
const CACHE_RESTORE_RE = /^(\s*)(-\s+)?uses:\s*['"]?actions\/cache\/restore@[^\s#'"]+['"]?(.*)$/i;
const CACHE_SAVE_RE = /^(\s*)(-\s+)?uses:\s*['"]?actions\/cache\/save@[^\s#'"]+['"]?(.*)$/i;
const RUST_CACHE_RE = /^(\s*)(-\s+)?uses:\s*['"]?Swatinem\/rust-cache@[^\s#'"]+['"]?(.*)$/i;
const WARMSTASH_CACHE_RE = /^\s*(?:-\s+)?uses:\s*['"]?warmstash\/cache@/i;
const SHA_PIN_RE = /@[0-9a-f]{40}\b/i;
const SETUP_NODE_RE = /^\s*(?:-\s+)?uses:\s*['"]?actions\/setup-node@/i;
const SETUP_PYTHON_RE = /^\s*(?:-\s+)?uses:\s*['"]?actions\/setup-python@/i;
const SETUP_GO_RE = /^\s*(?:-\s+)?uses:\s*['"]?actions\/setup-go@/i;
const SETUP_UV_RE = /^\s*(?:-\s+)?uses:\s*['"]?astral-sh\/setup-uv@/i;
const CHECKOUT_RE = /^\s*(?:-\s+)?uses:\s*['"]?actions\/checkout@/i;
const TOOLCHAIN_SETUP_RE =
  /^\s*(?:-\s+)?uses:\s*['"]?(actions\/setup-(node|python|go|java)|dtolnay\/rust-toolchain|pnpm\/action-setup|astral-sh\/setup-uv|oven-sh\/setup-bun|gradle\/actions\/setup-gradle)@/;

const PRIVILEGED_PR_TRIGGERS = ["pull_request_target", "workflow_run", "issue_comment"] as const;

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
  "key",
]);

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function isBlankOrComment(line: string): boolean {
  const t = line.trim();
  return t === "" || t.startsWith("#");
}

function computeBlockScalarMask(lines: string[]): boolean[] {
  const mask = Array.from({ length: lines.length }, () => false);
  const blockStartRe =
    /^(\s*)(?:-\s+)?(?:[A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:\s*[|>][+-]?\d*\s*(?:#.*)?$/;
  const seqBlockStartRe = /^(\s*)-\s+[|>][+-]?\d*\s*(?:#.*)?$/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (isBlankOrComment(line)) continue;
    const m = line.match(blockStartRe) ?? line.match(seqBlockStartRe);
    if (!m) continue;
    const parentIndent = indentOf(line);
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j] ?? "";
      if (next.trim() === "") {
        mask[j] = true;
        j++;
        continue;
      }
      if (indentOf(next) > parentIndent) {
        mask[j] = true;
        j++;
        continue;
      }
      break;
    }
    i = j - 1;
  }
  return mask;
}

function isActiveLine(lines: string[], mask: boolean[], idx: number): boolean {
  if (mask[idx]) return false;
  return !isBlankOrComment(lines[idx] ?? "");
}

function sanitizeWarningSnippet(raw: string): string {
  const cleaned = stripControlChars(raw, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > 60 ? `${cleaned.slice(0, 57)}...` : cleaned;
}

function detectPrivilegedPrTriggers(lines: string[], blockMask: boolean[]): string[] {
  let onIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!isActiveLine(lines, blockMask, i)) continue;
    const line = lines[i] ?? "";
    if (indentOf(line) === 0 && /^(?:on|'on'|"on")\s*:/.test(line)) {
      onIdx = i;
      break;
    }
  }
  if (onIdx < 0) return [];

  const found = new Set<string>();
  const onLine = lines[onIdx] ?? "";
  const inline = onLine.replace(/^(?:on|'on'|"on")\s*:\s*/, "").replace(/\s+#.*$/, "").trim();
  const scanFlow = (text: string) => {
    for (const trigger of PRIVILEGED_PR_TRIGGERS) {
      const re = new RegExp(`(^|[\\s,{[\\]'"])${trigger}([\\s,}\\]:'"]|$)`);
      if (re.test(text)) found.add(trigger);
    }
  };
  if (inline !== "") {
    scanFlow(inline);
    // Handle multi-line flow arrays/maps (`on: [\n  pull_request_target\n]`).
    if ((inline.startsWith("[") && !inline.includes("]")) || (inline.startsWith("{") && !inline.includes("}"))) {
      const closeCh = inline.startsWith("[") ? "]" : "}";
      for (let i = onIdx + 1; i < lines.length; i++) {
        if (!isActiveLine(lines, blockMask, i)) continue;
        const part = (lines[i] ?? "").replace(/\s+#.*$/, "");
        scanFlow(part);
        if (part.includes(closeCh)) break;
      }
    }
    return PRIVILEGED_PR_TRIGGERS.filter((t) => found.has(t));
  }

  let childIndent = -1;
  for (let i = onIdx + 1; i < lines.length; i++) {
    if (!isActiveLine(lines, blockMask, i)) continue;
    const line = lines[i] ?? "";
    const ind = indentOf(line);
    if (ind <= 0) break;
    if (childIndent < 0) childIndent = ind;
    if (ind === childIndent) {
      const m = line
        .trim()
        .match(/^(?:-\s+)?['"]?(pull_request_target|workflow_run|issue_comment)['"]?(?:\s*:|\s*$)/);
      if (m && m[1]) found.add(m[1]);
    }
  }
  return PRIVILEGED_PR_TRIGGERS.filter((t) => found.has(t));
}

function matchStepUses(
  stepLines: string[],
  stepMask: boolean[],
  re: RegExp,
): { idx: number; line: string; match: RegExpMatchArray } | null {
  for (let i = 0; i < stepLines.length; i++) {
    if (!isActiveLine(stepLines, stepMask, i)) continue;
    const line = stepLines[i] ?? "";
    const match = line.match(re);
    if (match) return { idx: i, line, match };
  }
  return null;
}

function hasActiveLineMatching(lines: string[], mask: boolean[], re: RegExp): boolean {
  for (let i = 0; i < lines.length; i++) {
    if (!isActiveLine(lines, mask, i)) continue;
    if (re.test(lines[i] ?? "")) return true;
  }
  return false;
}

function isConditionalSaveStep(stepLines: string[], stepMask: boolean[]): boolean {
  for (let i = 0; i < stepLines.length; i++) {
    if (!isActiveLine(stepLines, stepMask, i)) continue;
    const m = (stepLines[i] ?? "").match(/^\s*(?:-\s+)?if:\s*(.+)$/);
    if (!m || !m[1]) continue;
    let expr = m[1].replace(/\s+#.*$/, "").trim();
    if (expr.startsWith("${{") && expr.endsWith("}}")) {
      expr = expr.slice(3, -2).trim();
    }
    const normalized = expr.replace(/\s+/g, "").toLowerCase();
    return normalized !== "always()" && normalized !== "success()";
  }
  return false;
}

type TopPermissionsInfo =
  | { kind: "none" }
  | { kind: "empty" }
  | { kind: "scalar"; raw: string }
  | {
      kind: "block";
      entries: Array<{ key: string; rawLine: string; value: string }>;
      idTokenValue?: string;
    };

function parseTopLevelPermissions(
  lines: string[],
  blockMask: boolean[],
): TopPermissionsInfo {
  const topBlocks = parseMapBlocks(lines, 0, lines.length, 0, blockMask);
  const permSpan = topBlocks.find((b) => b.key === "permissions");
  if (!permSpan) return { kind: "none" };

  const line = lines[permSpan.start] ?? "";
  const afterColon = line.replace(/^\s*permissions:\s*/, "").replace(/\s+#.*$/, "").trim();
  if (afterColon === "{}") return { kind: "empty" };
  if (afterColon !== "") {
    return { kind: "scalar", raw: sanitizeWarningSnippet(afterColon) };
  }

  const childIndent = findFirstChildIndent(
    lines,
    permSpan.start + 1,
    permSpan.end,
    1,
    blockMask,
  );
  if (childIndent < 0) return { kind: "empty" };

  const entries: Array<{ key: string; rawLine: string; value: string }> = [];
  let idTokenValue: string | undefined;
  for (let i = permSpan.start + 1; i < permSpan.end; i++) {
    if (!isActiveLine(lines, blockMask, i)) continue;
    const entryLine = lines[i] ?? "";
    if (indentOf(entryLine) !== childIndent) continue;
    const m = entryLine.trim().match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!m || !m[1]) continue;
    const val = (m[2] ?? "").replace(/\s+#.*$/, "").trim().replace(/^['"]|['"]$/g, "").toLowerCase();
    entries.push({ key: m[1], rawLine: entryLine, value: val });
    if (m[1] === "id-token") idTokenValue = val;
  }
  if (entries.length === 0) return { kind: "empty" };
  return { kind: "block", entries, idTokenValue };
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
  blockMask: boolean[],
): KeySpan[] {
  const spans: KeySpan[] = [];
  for (let i = startIdx; i < endIdx; i++) {
    if (!isActiveLine(lines, blockMask, i)) continue;
    const line = lines[i] ?? "";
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
  blockMask: boolean[],
): number {
  for (let i = startIdx; i < endIdx; i++) {
    if (!isActiveLine(lines, blockMask, i)) continue;
    const line = lines[i] ?? "";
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

function parseSteps(
  lines: string[],
  startIdx: number,
  endIdx: number,
  blockMask: boolean[],
): StepSpan[] {
  const dashIndent = findFirstChildIndent(lines, startIdx, endIdx, 0, blockMask);
  if (dashIndent < 0) return [];
  const steps: StepSpan[] = [];
  for (let i = startIdx; i < endIdx; i++) {
    if (!isActiveLine(lines, blockMask, i)) continue;
    const line = lines[i] ?? "";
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
  stepMask: boolean[],
): { start: number; end: number; keyIndent: number; childIndent: number } | null {
  for (let i = 0; i < stepLines.length; i++) {
    if (!isActiveLine(stepLines, stepMask, i)) continue;
    const line = stepLines[i] ?? "";
    const m = line.match(/^(\s*)(?:-\s+)?with:\s*(#.*)?$/);
    if (!m) continue;
    const keyIndent = (m[1]?.length ?? 0) + (line.trimStart().startsWith("- ") ? 2 : 0);
    let end = stepLines.length;
    let childIndent = -1;
    for (let j = i + 1; j < stepLines.length; j++) {
      if (!isActiveLine(stepLines, stepMask, j)) continue;
      const next = stepLines[j] ?? "";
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
  stepMask: boolean[],
  block: { start: number; end: number; childIndent: number },
): WithEntry[] {
  const entries: WithEntry[] = [];
  for (let i = block.start + 1; i < block.end; i++) {
    if (!isActiveLine(stepLines, stepMask, i)) continue;
    const line = stepLines[i] ?? "";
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
  blockMask: boolean[],
): { lines: string[]; delta: number; found: boolean } {
  const pad = " ".repeat(propIndent);
  const childPad = " ".repeat(propIndent + 2);
  let permLineIdx = -1;
  for (let i = startIdx; i < endIdx; i++) {
    if (!isActiveLine(lines, blockMask, i)) continue;
    const line = lines[i] ?? "";
    if (indentOf(line) === propIndent && /^(?:permissions|'permissions'|"permissions")\s*:/.test(line.trimStart())) {
      permLineIdx = i;
      break;
    }
  }

  if (permLineIdx >= 0) {
    const line = lines[permLineIdx] ?? "";
    const afterColon = line.replace(/^\s*(?:permissions|'permissions'|"permissions")\s*:\s*/, "").replace(/\s+#.*$/, "").trim();
    if (afterColon === "{}") {
      const replacement = [`${pad}permissions:`, `${childPad}contents: read`, `${childPad}id-token: write`];
      const next = [...lines.slice(0, permLineIdx), ...replacement, ...lines.slice(permLineIdx + 1)];
      changes.push(`Expanded ${label} permissions: {} to include id-token: write`);
      return { lines: next, delta: replacement.length - 1, found: true };
    }
    if (afterColon !== "") {
      warnings.push(
        `Could not auto-edit scalar ${label} "permissions: ${sanitizeWarningSnippet(afterColon)}". Add "id-token: write" manually for keyless OIDC.`,
      );
      return { lines, delta: 0, found: true };
    }
    // Block permissions: inspect existing children
    let blockEnd = endIdx;
    for (let j = permLineIdx + 1; j < endIdx; j++) {
      if (!isActiveLine(lines, blockMask, j)) continue;
      const next = lines[j] ?? "";
      if (indentOf(next) <= propIndent) {
        blockEnd = j;
        break;
      }
      if (/^\s*(?:id-token|'id-token'|"id-token")\s*:\s*['"]?write['"]?\b/.test(next)) {
        return { lines, delta: 0, found: true };
      }
      const idTokenMatch = next.match(/^\s*(?:id-token|'id-token'|"id-token")\s*:\s*(.+)$/);
      if (idTokenMatch && idTokenMatch[1]) {
        const val = idTokenMatch[1].replace(/\s+#.*$/, "").trim().replace(/^['"]|['"]$/g, "").toLowerCase();
        if (val === "none") {
          warnings.push(
            `Skipped overriding explicit "id-token: none" in ${label}; enable "id-token: write" manually if keyless OIDC is desired.`,
          );
          return { lines, delta: 0, found: true };
        }
        const updated = [...lines];
        updated[j] = `${lines[j]!.match(/^\s*/)?.[0] ?? childPad}id-token: write`;
        changes.push(`Updated ${label} permissions.id-token to write for keyless OIDC`);
        return { lines: updated, delta: 0, found: true };
      }
    }
    let adjustedInsert = blockEnd;
    while (adjustedInsert > permLineIdx + 1 && isBlankOrComment(lines[adjustedInsert - 1] ?? "")) {
      adjustedInsert--;
    }
    const childInd = findFirstChildIndent(lines, permLineIdx + 1, blockEnd, propIndent + 1, blockMask);
    const entryPad = " ".repeat(childInd > 0 ? childInd : propIndent + 2);
    const next = [
      ...lines.slice(0, adjustedInsert),
      `${entryPad}id-token: write`,
      ...lines.slice(adjustedInsert),
    ];
    changes.push(`Added id-token: write to ${label} permissions for keyless OIDC`);
    return { lines: next, delta: 1, found: true };
  }

  return { lines, delta: 0, found: false };
}

function ensureJobPermissions(
  jobLines: string[],
  stepsPropStart: number,
  jobPropIndent: number,
  jobId: string,
  topPerm: TopPermissionsInfo,
  changes: string[],
  warnings: string[],
): string[] {
  const jobMask = computeBlockScalarMask(jobLines);
  const existing = ensurePermissionsInRange(
    jobLines,
    1,
    jobLines.length,
    jobPropIndent,
    `job "${jobId}"`,
    changes,
    warnings,
    jobMask,
  );
  if (existing.found) {
    return existing.lines;
  }

  if (topPerm.kind === "block" && topPerm.idTokenValue === "write") {
    return jobLines;
  }
  if (topPerm.kind === "block" && topPerm.idTokenValue === "none") {
    warnings.push(
      `Skipped overriding explicit workflow "id-token: none" for job "${jobId}"; enable "id-token: write" manually if keyless OIDC is desired.`,
    );
    return jobLines;
  }
  if (topPerm.kind === "scalar") {
    warnings.push(
      `Could not auto-edit workflow scalar "permissions: ${topPerm.raw}" for job "${jobId}". Add "id-token: write" manually for keyless OIDC.`,
    );
    return jobLines;
  }

  const pad = " ".repeat(jobPropIndent);
  const childPad = " ".repeat(jobPropIndent + 2);
  let block: string[];
  if (topPerm.kind === "block") {
    const inherited = topPerm.entries
      .filter((e) => e.key !== "id-token")
      .map((e) => `${childPad}${e.rawLine.trim()}`);
    block = [`${pad}permissions:`, ...inherited, `${childPad}id-token: write`];
    changes.push(
      `Added job-level permissions with id-token: write to job "${jobId}" (preserving workflow scopes)`,
    );
  } else {
    block = [`${pad}permissions:`, `${childPad}contents: read`, `${childPad}id-token: write`];
    changes.push(`Added job-level permissions with id-token: write to job "${jobId}"`);
  }
  return [...jobLines.slice(0, stepsPropStart), ...block, ...jobLines.slice(stepsPropStart)];
}

function ensureTopLevelPermissions(
  lines: string[],
  changes: string[],
  warnings: string[],
): string[] {
  const blockMask = computeBlockScalarMask(lines);
  let hasTopPerm = false;
  for (let i = 0; i < lines.length; i++) {
    if (isActiveLine(lines, blockMask, i) && indentOf(lines[i] ?? "") === 0 && (lines[i] ?? "").startsWith("permissions:")) {
      hasTopPerm = true;
      break;
    }
  }
  if (hasTopPerm) {
    return ensurePermissionsInRange(lines, 0, lines.length, 0, "workflow", changes, warnings, blockMask).lines;
  }

  let insertAfter = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!blockMask[i] && indentOf(line) === 0 && /^(name|run-name|on):/.test(line)) {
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
  stepMask: boolean[],
  kind: "cache" | "restore" | "rust-cache",
  jobId: string,
  changes: string[],
  warnings: string[],
): string[] {
  const firstRe =
    kind === "rust-cache"
      ? RUST_CACHE_RE
      : kind === "restore"
        ? CACHE_RESTORE_RE
        : CACHE_ACTION_RE;

  const out = [...stepLines];
  const matched = matchStepUses(out, stepMask, firstRe);
  if (matched) {
    const shaPinned = SHA_PIN_RE.test(matched.line);
    const trailingRaw = matched.match[3] ?? "";
    const trailing = shaPinned
      ? trailingRaw.replace(/\s*#\s*v?\d[\w.-]*\s*$/i, "")
      : trailingRaw;
    out[matched.idx] = `${matched.match[1] ?? ""}${matched.match[2] ?? ""}uses: warmstash/cache@v1${trailing}`;
    if (shaPinned) {
      warnings.push(
        `Replaced SHA-pinned action with mutable tag warmstash/cache@v1 in job "${jobId}"; pin warmstash/cache to a full commit SHA if your policy requires SHA pinning.`,
      );
    }
  }

  if (kind === "rust-cache") {
    changes.push("Replaced Swatinem/rust-cache with warmstash/cache@v1");
  } else if (kind === "restore") {
    changes.push("Replaced actions/cache/restore with warmstash/cache@v1");
  } else {
    changes.push("Replaced actions/cache with warmstash/cache@v1");
  }

  const withBlock = findWithBlock(out, stepMask);
  if (!withBlock) return out;
  const entries = parseWithEntries(out, stepMask, withBlock);
  if (entries.length === 0) return out;

  const keptLines: string[] = [];
  let cursor = withBlock.start + 1;
  const droppedKeys: string[] = [];
  let mappedLookupOnly = false;
  let addedReadonly = false;

  for (const entry of entries) {
    // Preserve intervening comments/blank lines before entry
    while (cursor < entry.start) {
      keptLines.push(out[cursor]!);
      cursor++;
    }
    const lower = entry.key.toLowerCase();
    if (lower === "lookup-only") {
      const rawLine = out[entry.start] ?? "";
      const m = rawLine.match(/^(\s*)lookup-only:\s*(.+)$/);
      if (m) {
        const val = m[2]!.replace(/\s+#.*$/, "").trim().replace(/^['"]|['"]$/g, "").toLowerCase();
        if (val === "true") {
          if (!addedReadonly) {
            keptLines.push(`${m[1]}readonly: true`);
            addedReadonly = true;
          }
          mappedLookupOnly = true;
        } else if (val.includes("${{")) {
          if (!addedReadonly) {
            keptLines.push(`${m[1]}readonly: ${m[2]!.replace(/\s+#.*$/, "").trim()}`);
            addedReadonly = true;
          }
          mappedLookupOnly = true;
        } else {
          droppedKeys.push(entry.key);
        }
      }
      cursor = entry.end;
      continue;
    }
    if (kind === "rust-cache" && lower === "save-if") {
      const rawLine = out[entry.start] ?? "";
      const m = rawLine.match(/^(\s*)save-if:\s*(.+)$/);
      const val = (m?.[2] ?? "").replace(/\s+#.*$/, "").trim().replace(/^['"]|['"]$/g, "");
      if (val.toLowerCase() === "false") {
        if (!addedReadonly) {
          keptLines.push(`${m?.[1] ?? " ".repeat(withBlock.childIndent)}readonly: true`);
          addedReadonly = true;
        }
        changes.push("Mapped rust-cache save-if: false to readonly: true");
      } else if (val.toLowerCase() !== "true") {
        const exprMatch = val.match(/^\$\{\{\s*(.+?)\s*\}\}$/);
        if (exprMatch && exprMatch[1] && !addedReadonly) {
          keptLines.push(
            `${m?.[1] ?? " ".repeat(withBlock.childIndent)}readonly: \${{ !(${exprMatch[1]}) }}`,
          );
          addedReadonly = true;
          changes.push("Mapped conditional rust-cache save-if to readonly expression");
          warnings.push(
            `Mapped conditional rust-cache "save-if" to inverted "readonly" expression in job "${jobId}"; verify boolean logic and test on a non-default branch.`,
          );
        } else {
          warnings.push(
            `Removed conditional rust-cache "save-if" guard in job "${jobId}"; set "readonly: true" on untrusted runs if you only want to save conditionally.`,
          );
        }
      }
      cursor = entry.end;
      continue;
    }
    if (kind === "rust-cache" && RUST_CACHE_ONLY_KEYS.has(lower)) {
      droppedKeys.push(entry.key);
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
  stepMask: boolean[],
  kind: "node" | "python" | "go" | "uv",
  changes: string[],
): { lines: string[]; modified: boolean } {
  const withBlock = findWithBlock(stepLines, stepMask);
  if (kind === "go") {
    if (!withBlock) {
      const firstLine = stepLines[0] ?? "";
      const keyInd = firstLine.match(/^(\s*)(?:-\s+)?/)?.[1]?.length ?? 0;
      const isDashPrefix = /^\s*-\s+/.test(firstLine);
      const isBareDash = /^\s*-\s*$/.test(firstLine);
      const nextInd = isBareDash
        ? (stepLines[1] ? indentOf(stepLines[1]) : keyInd + 2)
        : keyInd + (isDashPrefix ? 2 : 0);
      const withPad = " ".repeat(nextInd);
      const childPad = " ".repeat(nextInd + 2);
      let insertAt = stepLines.length;
      while (insertAt > 1 && isBlankOrComment(stepLines[insertAt - 1] ?? "")) {
        insertAt--;
      }
      changes.push("Set cache: false on actions/setup-go so warmstash owns the Go cache");
      return {
        lines: [
          ...stepLines.slice(0, insertAt),
          `${withPad}with:`,
          `${childPad}cache: false`,
          ...stepLines.slice(insertAt),
        ],
        modified: true,
      };
    }
    const entries = parseWithEntries(stepLines, stepMask, withBlock);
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
  const entries = parseWithEntries(stepLines, stepMask, withBlock);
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
  jobMask: boolean[],
  jobPropIndent: number,
  topPerm: TopPermissionsInfo | null,
  changes: string[],
  warnings: string[],
): { lines: string[]; migrated: boolean } {
  if (hasActiveLineMatching(jobLines, jobMask, WARMSTASH_CACHE_RE)) {
    return { lines: jobLines, migrated: false };
  }

  const propSpans = parseMapBlocks(jobLines, 1, jobLines.length, jobPropIndent, jobMask);
  const stepsProp = propSpans.find((s) => s.key === "steps");
  if (!stepsProp) {
    return { lines: jobLines, migrated: false };
  }

  const steps = parseSteps(jobLines, stepsProp.start + 1, stepsProp.end, jobMask);
  if (steps.length === 0) {
    return { lines: jobLines, migrated: false };
  }

  const jobText = jobLines.join("\n");
  const hasCheckout = hasActiveLineMatching(jobLines, jobMask, CHECKOUT_RE);
  const hasCacheAction =
    hasActiveLineMatching(jobLines, jobMask, CACHE_ACTION_RE) ||
    hasActiveLineMatching(jobLines, jobMask, CACHE_RESTORE_RE) ||
    hasActiveLineMatching(jobLines, jobMask, CACHE_SAVE_RE) ||
    hasActiveLineMatching(jobLines, jobMask, RUST_CACHE_RE);
  const hasSetupCache =
    (hasActiveLineMatching(jobLines, jobMask, SETUP_NODE_RE) &&
      hasActiveLineMatching(jobLines, jobMask, /^\s*cache:\s*['"]?(npm|pnpm|yarn)/)) ||
    (hasActiveLineMatching(jobLines, jobMask, SETUP_PYTHON_RE) &&
      hasActiveLineMatching(jobLines, jobMask, /^\s*cache:\s*['"]?(pip|pipenv|poetry)/)) ||
    hasActiveLineMatching(jobLines, jobMask, SETUP_GO_RE) ||
    (hasActiveLineMatching(jobLines, jobMask, SETUP_UV_RE) &&
      hasActiveLineMatching(jobLines, jobMask, /^\s*enable-cache:\s*['"]?true/));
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
    const stepMask = jobMask.slice(span.start, span.end);

    if (matchStepUses(rawStep, stepMask, CACHE_SAVE_RE)) {
      if (isConditionalSaveStep(rawStep, stepMask)) {
        warnings.push(
          `Removed conditional actions/cache/save step in job "${jobId}"; warmstash/cache@v1 saves automatically on job success unless "readonly: true" is set.`,
        );
      }
      changes.push(`Removed redundant actions/cache/save step in job "${jobId}"`);
      jobModified = true;
      continue;
    }

    if (matchStepUses(rawStep, stepMask, CACHE_RESTORE_RE)) {
      rewrittenSteps.push(rewriteCacheStep(rawStep, stepMask, "restore", jobId, changes, warnings));
      hasWarmStashStep = true;
      jobModified = true;
      continue;
    }

    if (matchStepUses(rawStep, stepMask, RUST_CACHE_RE)) {
      rewrittenSteps.push(rewriteCacheStep(rawStep, stepMask, "rust-cache", jobId, changes, warnings));
      hasWarmStashStep = true;
      jobModified = true;
      continue;
    }

    if (matchStepUses(rawStep, stepMask, CACHE_ACTION_RE)) {
      rewrittenSteps.push(rewriteCacheStep(rawStep, stepMask, "cache", jobId, changes, warnings));
      hasWarmStashStep = true;
      jobModified = true;
      continue;
    }

    let processed = rawStep;
    if (matchStepUses(rawStep, stepMask, SETUP_NODE_RE)) {
      const res = rewriteSetupStep(processed, stepMask, "node", changes);
      processed = res.lines;
      if (res.modified) jobModified = true;
    } else if (matchStepUses(rawStep, stepMask, SETUP_PYTHON_RE)) {
      const res = rewriteSetupStep(processed, stepMask, "python", changes);
      processed = res.lines;
      if (res.modified) jobModified = true;
    } else if (matchStepUses(rawStep, stepMask, SETUP_GO_RE)) {
      const res = rewriteSetupStep(processed, stepMask, "go", changes);
      processed = res.lines;
      if (res.modified) jobModified = true;
    } else if (matchStepUses(rawStep, stepMask, SETUP_UV_RE)) {
      const res = rewriteSetupStep(processed, stepMask, "uv", changes);
      processed = res.lines;
      if (res.modified) jobModified = true;
    }

    if (matchStepUses(rawStep, stepMask, CHECKOUT_RE)) {
      lastCheckoutIdx = rewrittenSteps.length;
    } else if (matchStepUses(rawStep, stepMask, TOOLCHAIN_SETUP_RE)) {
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
  const finalJob = topPerm
    ? ensureJobPermissions(rebuiltJob, stepsProp.start, jobPropIndent, jobId, topPerm, changes, warnings)
    : ensurePermissionsInRange(
        rebuiltJob,
        1,
        rebuiltJob.length,
        jobPropIndent,
        `job "${jobId}"`,
        changes,
        warnings,
        computeBlockScalarMask(rebuiltJob),
      ).lines;
  return { lines: finalJob, migrated: true };
}

export function migrateWorkflowYaml(input: string): MigrationResult {
  const normalized = input.replace(/\r\n/g, "\n").trimEnd();
  if (!normalized) {
    return {
      updatedYaml: input,
      changed: false,
      alreadyConfigured: false,
      diffLines: [],
      revertLines: [],
      detectedModes: ["auto"],
      migratedJobs: [],
      skippedJobs: [],
      changes: [],
      warnings: [],
    };
  }

  const originalLines = normalized.split("\n");
  const blockMask = computeBlockScalarMask(originalLines);
  const detectedModes = detectModesFromText(normalized);
  if (hasActiveLineMatching(originalLines, blockMask, WARMSTASH_CACHE_RE)) {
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

  const privilegedTriggers = detectPrivilegedPrTriggers(originalLines, blockMask);
  if (privilegedTriggers.length > 0) {
    return {
      updatedYaml: `${normalized}\n`,
      changed: false,
      alreadyConfigured: false,
      diffLines: originalLines.map((line) => ({ kind: "ctx", text: `  ${line}` })),
      revertLines: originalLines.map((line) => ({ kind: "ctx", text: `  ${line}` })),
      detectedModes,
      migratedJobs: [],
      skippedJobs: [],
      changes: [],
      warnings: [
        `Skipped automatic migration because workflow triggers on ${privilegedTriggers.join(", ")}. Review untrusted-code boundaries before enabling keyless OIDC (id-token: write).`,
      ],
    };
  }

  const changes: string[] = [];
  const warnings: string[] = [];
  const migratedJobs: string[] = [];
  const skippedJobs: string[] = [];

  // Find top-level `jobs:` block
  const topBlocks = parseMapBlocks(originalLines, 0, originalLines.length, 0, blockMask);
  const jobsBlock = topBlocks.find((b) => b.key === "jobs");

  let finalLines: string[];
  if (jobsBlock) {
    const topPerm = parseTopLevelPermissions(originalLines, blockMask);
    const jobIndent = findFirstChildIndent(
      originalLines,
      jobsBlock.start + 1,
      jobsBlock.end,
      1,
      blockMask,
    );
    const jobSpans =
      jobIndent > 0
        ? parseMapBlocks(originalLines, jobsBlock.start + 1, jobsBlock.end, jobIndent, blockMask)
        : [];
    const outJobs: string[] = [originalLines[jobsBlock.start]!];
    let cursor = jobsBlock.start + 1;

    for (const span of jobSpans) {
      while (cursor < span.start) {
        outJobs.push(originalLines[cursor]!);
        cursor++;
      }
      const rawJob = originalLines.slice(span.start, span.end);
      const jobMask = blockMask.slice(span.start, span.end);
      const jobPropIndent = findFirstChildIndent(rawJob, 1, rawJob.length, jobIndent + 1, jobMask);
      if (jobPropIndent < 0) {
        outJobs.push(...rawJob);
        skippedJobs.push(span.key);
        cursor = span.end;
        continue;
      }
      const res = migrateJobBlock(span.key, rawJob, jobMask, jobPropIndent, topPerm, changes, warnings);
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
    const synthMask = computeBlockScalarMask(synth);
    const res = migrateJobBlock("default", synth, synthMask, 4, null, changes, warnings);
    finalLines = res.migrated ? res.lines.slice(2).map((l) => l.slice(4)) : [...originalLines];
    if (res.migrated) {
      migratedJobs.push("default");
      finalLines = ensureTopLevelPermissions(finalLines, changes, warnings);
    }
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
