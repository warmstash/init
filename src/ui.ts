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

export function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

export function stripControlChars(
  s: string,
  replacement: string = "",
  keepTabNewline: boolean = false,
): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    const isCtl = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    if (isCtl && !(keepTabNewline && (code === 0x09 || code === 0x0a))) {
      out += replacement;
    } else {
      out += s[i]!;
    }
  }
  return out;
}

export function sanitizeTerminalText(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 0x1b) {
      const next = s.charCodeAt(i + 1);
      if (next === 0x5d) {
        // OSC sequence: ESC ] ... (BEL | ESC \)
        i += 2;
        while (i < s.length) {
          const c = s.charCodeAt(i);
          if (c === 0x07) break;
          if (c === 0x1b && s.charCodeAt(i + 1) === 0x5c) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      if (next === 0x5b) {
        // CSI sequence: ESC [ [0-?]* [ -/]* [@-~]
        i += 2;
        while (i < s.length && s.charCodeAt(i) >= 0x30 && s.charCodeAt(i) <= 0x3f) i++;
        while (i < s.length && s.charCodeAt(i) >= 0x20 && s.charCodeAt(i) <= 0x2f) i++;
        if (i < s.length && s.charCodeAt(i) >= 0x40 && s.charCodeAt(i) <= 0x7e) {
          continue;
        }
        i--;
        continue;
      }
      continue;
    }
    const isCtl = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    if (isCtl && code !== 0x09 && code !== 0x0a) continue;
    out += s[i]!;
  }
  return out;
}

export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9._/@:-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function colorizeUnifiedDiff(diffText: string, p: Palette): string {
  return sanitizeTerminalText(diffText)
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
