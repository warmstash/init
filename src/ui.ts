export interface Palette {
  bold: (s: string) => string;
  dim: (s: string) => string;
  red: (s: string) => string;
  green: (s: string) => string;
  cyan: (s: string) => string;
  amber: (s: string) => string;
  madder: (s: string) => string;
}

export function shouldUseColor(stream: NodeJS.WriteStream = process.stdout): boolean {
  if (process.env["NO_COLOR"] !== undefined) return false;
  if (process.env["FORCE_COLOR"] && process.env["FORCE_COLOR"] !== "0") return true;
  return Boolean(stream.isTTY);
}

export function createPalette(enabled: boolean = shouldUseColor()): Palette {
  const wrap = (code: string) => (s: string) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : s);
  return {
    bold: wrap("1"),
    dim: wrap("2"),
    red: wrap("31"),
    green: wrap("32"),
    cyan: wrap("36"),
    amber: wrap("33"),
    madder: enabled ? (s: string) => `\x1b[38;2;181;56;58m${s}\x1b[0m` : (s: string) => s,
  };
}

export function formatHeader(p: Palette, version: string): string {
  const rule = p.dim("────────────────────────────────────────────────────────────");
  return `${p.madder("━━●")} ${p.bold("warmstash · init")} ${p.dim(`v${version}`)}\n${rule}`;
}

export function formatKvLedger(
  rows: Array<[string, string]>,
  p: Palette,
): string {
  const width = rows.reduce((max, [k]) => Math.max(max, k.length), 0);
  return rows.map(([k, v]) => `  ${p.dim(k.padEnd(width))}  ${v}`).join("\n");
}

export function colorizeUnifiedDiff(diffText: string, p: Palette): string {
  return diffText
    .split("\n")
    .map((line) => {
      if (line.startsWith("+++") || line.startsWith("---")) return p.bold(line);
      if (line.startsWith("@@")) return p.cyan(line);
      if (line.startsWith("+")) return p.green(line);
      if (line.startsWith("-")) return p.red(line);
      return p.dim(line);
    })
    .join("\n");
}

export function formatDurationMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  const totalSecs = Math.round(ms / 1000);
  if (totalSecs < 60) return `${totalSecs}s`;
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins}m ${secs}s`;
}

export function formatDelta(
  baselineMs: number | undefined,
  warmMs: number | undefined,
): string {
  if (baselineMs === undefined || warmMs === undefined || baselineMs <= 0) {
    return "Pending";
  }
  const diffMs = baselineMs - warmMs;
  const pct = Math.round((diffMs / baselineMs) * 100);
  if (diffMs > 0) {
    return `-${formatDurationMs(diffMs)} (${pct}% faster)`;
  }
  if (diffMs < 0) {
    return `+${formatDurationMs(Math.abs(diffMs))} (${Math.abs(pct)}% slower)`;
  }
  return "No change";
}
