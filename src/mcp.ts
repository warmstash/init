import * as fs from "node:fs";
import * as path from "node:path";

export const MCP_SERVER_KEY = "warmstash";
export const MCP_NPM_PACKAGE = "@warmstash/mcp";
export const DEFAULT_MCP_CLIENTS = [
  "claude-code",
  "vscode",
  "codex",
  "antigravity",
] as const;

export type McpClientId = (typeof DEFAULT_MCP_CLIENTS)[number];

export interface PlannedMcpFile {
  client: McpClientId;
  relPath: string;
  absPath: string;
  status: "create" | "update" | "unchanged";
  content: string;
}

export function parseMcpClients(raw: string): McpClientId[] {
  const parts = raw
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error("Missing client ID in --mcp-clients");
  }
  const seen = new Set<McpClientId>();
  for (const part of parts) {
    if (part === "all") {
      for (const id of DEFAULT_MCP_CLIENTS) seen.add(id);
    } else if ((DEFAULT_MCP_CLIENTS as readonly string[]).includes(part)) {
      seen.add(part as McpClientId);
    } else {
      throw new Error(
        `Unknown MCP client "${part}" (expected: ${DEFAULT_MCP_CLIENTS.join(", ")}, all)`,
      );
    }
  }
  return [...seen];
}

function assertNoSymlinkInRelativePath(repoRoot: string, relPath: string): void {
  const realRoot = fs.realpathSync(repoRoot);
  const parts = relPath.split(/[\\/]+/).filter(Boolean);
  let cur = realRoot;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (!fs.existsSync(cur)) {
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) {
          throw new Error(`Refusing to follow dangling symlink: ${relPath}`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw err;
      }
      return;
    }
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink: ${relPath}`);
    }
  }
  const finalReal = fs.realpathSync(path.join(repoRoot, relPath));
  const rel = path.relative(realRoot, finalReal);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing to write outside repository root: ${relPath}`);
  }
}

function readExistingFile(repoRoot: string, relPath: string): string | null {
  assertNoSymlinkInRelativePath(repoRoot, relPath);
  const absPath = path.join(repoRoot, relPath);
  if (!fs.existsSync(absPath)) return null;
  const st = fs.lstatSync(absPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing to overwrite non-regular file: ${relPath}`);
  }
  return fs.readFileSync(absPath, "utf8");
}

function planJsonServer(
  repoRoot: string,
  client: McpClientId,
  relPath: string,
  rootKey: "mcpServers" | "servers",
  entry: Record<string, unknown>,
): PlannedMcpFile {
  const absPath = path.join(repoRoot, relPath);
  const existingText = readExistingFile(repoRoot, relPath);
  let baseObj: Record<string, unknown> = {};
  if (existingText !== null && existingText.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingText);
    } catch (err) {
      throw new Error(
        `Malformed JSON in ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Expected JSON object in ${relPath}`);
    }
    baseObj = parsed as Record<string, unknown>;
  }
  const rawSection = baseObj[rootKey];
  if (
    rawSection !== undefined &&
    (!rawSection || typeof rawSection !== "object" || Array.isArray(rawSection))
  ) {
    throw new Error(`Expected "${rootKey}" to be a JSON object in ${relPath}`);
  }
  const section = rawSection ? { ...(rawSection as Record<string, unknown>) } : {};
  const hadKey = Object.prototype.hasOwnProperty.call(section, MCP_SERVER_KEY);
  const status: PlannedMcpFile["status"] =
    hadKey && JSON.stringify(section[MCP_SERVER_KEY]) === JSON.stringify(entry)
      ? "unchanged"
      : existingText === null
        ? "create"
        : "update";
  section[MCP_SERVER_KEY] = entry;
  const content = `${JSON.stringify({ ...baseObj, [rootKey]: section }, null, 2)}\n`;
  return { client, relPath, absPath, status, content };
}

function planCodexToml(repoRoot: string): PlannedMcpFile {
  const relPath = ".codex/config.toml";
  const absPath = path.join(repoRoot, relPath);
  const existingText = readExistingFile(repoRoot, relPath);
  const block = [
    `[mcp_servers.${MCP_SERVER_KEY}]`,
    'command = "npx"',
    `args = ["-y", "${MCP_NPM_PACKAGE}"]`,
  ].join("\n");

  if (existingText === null || !existingText.trim()) {
    return {
      client: "codex",
      relPath,
      absPath,
      status: existingText === null ? "create" : "update",
      content: `${block}\n`,
    };
  }

  const eol = existingText.includes("\r\n") ? "\r\n" : "\n";
  const lines = existingText.split(/\r?\n/);
  const out: string[] = [];
  const oldLines: string[] = [];
  let inTarget = false;
  let found = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const hdr = /^\[\s*([^\]]+?)\s*\]$/.exec(trimmed);
    if (hdr?.[1]) {
      const normalized = hdr[1].replace(/["']/g, "").trim();
      if (normalized === `mcp_servers.${MCP_SERVER_KEY}`) {
        inTarget = true;
        if (!found) {
          found = true;
          oldLines.push(line);
          out.push(...block.split("\n"));
        }
        continue;
      }
      inTarget = false;
    }
    if (inTarget) {
      oldLines.push(line);
      continue;
    }
    out.push(line);
  }

  if (found) {
    while (oldLines.length > 0 && oldLines[oldLines.length - 1] === "") {
      oldLines.pop();
    }
    const unchanged = oldLines.join("\n").trim() === block;
    const content = unchanged
      ? existingText
      : `${out.join(eol).replace(/(\r?\n)+$/, "")}${eol}`;
    return {
      client: "codex",
      relPath,
      absPath,
      status: unchanged ? "unchanged" : "update",
      content,
    };
  }

  const content = `${existingText.replace(/\s+$/, "")}${eol}${eol}${block.replace(/\n/g, eol)}${eol}`;
  return { client: "codex", relPath, absPath, status: "update", content };
}

function planStaticJson(
  repoRoot: string,
  client: McpClientId,
  relPath: string,
  obj: Record<string, unknown>,
): PlannedMcpFile {
  const absPath = path.join(repoRoot, relPath);
  const existingText = readExistingFile(repoRoot, relPath);
  const content = `${JSON.stringify(obj, null, 2)}\n`;
  const status: PlannedMcpFile["status"] =
    existingText === content ? "unchanged" : existingText === null ? "create" : "update";
  return { client, relPath, absPath, status, content };
}

export function planProjectMcpConfigs(
  repoRoot: string,
  clients: readonly McpClientId[] = DEFAULT_MCP_CLIENTS,
): PlannedMcpFile[] {
  const stdEntry = { command: "npx", args: ["-y", MCP_NPM_PACKAGE] };
  const vscodeEntry = { type: "stdio", command: "npx", args: ["-y", MCP_NPM_PACKAGE] };
  const plans: PlannedMcpFile[] = [];

  for (const client of clients) {
    if (client === "claude-code") {
      plans.push(planJsonServer(repoRoot, client, ".mcp.json", "mcpServers", stdEntry));
    } else if (client === "vscode") {
      plans.push(planJsonServer(repoRoot, client, ".vscode/mcp.json", "servers", vscodeEntry));
    } else if (client === "codex") {
      plans.push(planCodexToml(repoRoot));
    } else if (client === "antigravity") {
      plans.push(
        planStaticJson(repoRoot, client, `.agents/plugins/${MCP_SERVER_KEY}/plugin.json`, {
          name: MCP_SERVER_KEY,
          author: { name: "WarmStash", url: "https://warmstash.com/" },
          homepage: "https://warmstash.com/mcp/",
          repository: { type: "git", url: "https://github.com/warmstash/mcp" },
        }),
      );
      plans.push(
        planJsonServer(
          repoRoot,
          client,
          `.agents/plugins/${MCP_SERVER_KEY}/mcp_config.json`,
          "mcpServers",
          stdEntry,
        ),
      );
    }
  }
  return plans;
}

export function applyProjectMcpConfigs(
  repoRoot: string,
  plans: readonly PlannedMcpFile[],
): PlannedMcpFile[] {
  const written: PlannedMcpFile[] = [];
  for (const plan of plans) {
    if (plan.status === "unchanged") continue;
    assertNoSymlinkInRelativePath(repoRoot, plan.relPath);
    fs.mkdirSync(path.dirname(plan.absPath), { recursive: true });
    fs.writeFileSync(plan.absPath, plan.content, "utf8");
    written.push(plan);
  }
  return written;
}
