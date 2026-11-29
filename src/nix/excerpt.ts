import { plural } from "../format.ts";
import { stripStoreHashes } from "./store.ts";

/** Lines kept before and after the anchor, and at the end of the log. */
const BEFORE_ANCHOR = 3;
const AFTER_ANCHOR = 20;
const TAIL_LINES = 10;
/** Without an anchor the tail is all there is to show. */
const UNANCHORED_TAIL_LINES = 30;
/** Minified sources and long command lines would otherwise fill the excerpt on their own. */
const MAX_LINE_CHARS = 300;

/**
 * Error lines by how surely they name the cause. The excerpt starts at the first line of the best
 * tier present: the first compiler error is usually the root, later ones often follow from it.
 */
const ANCHOR_TIERS: readonly (readonly RegExp[])[] = [
  [
    /^\S+:\d+(?::\d+)?: (?:fatal )?error\b/, // gcc, clang, nasm
    /^error\[E\d+\]/, // rustc
    /error TS\d+:/, // tsc
    /undefined reference to|ld: cannot find|ld: symbol\(s\) not found/,
    /^CMake Error\b/,
    /configure: error:/,
    /^(?:\S+\.build:\d+:\d+: )?ERROR: /, // meson
    /Package '[^']+'.*not found|No package '[^']+' found/, // pkg-config
    /^Traceback \(most recent call last\):/,
    /^E {3}/, // pytest assertion detail
    /^\S+\.go:\d+:\d+: /, // go build and vet
    /^--- FAIL: /, // go test
    /^thread '.+' panicked at/, // rust tests
    /^npm (?:ERR!|error)|ERR_PNPM_/,
    /^Error: Cannot find module/,
    /: command not found$/,
    /No rule to make target/,
  ],
  [/\berror\b[:[]/i, /\bfatal\b:/i, /\bFAILED\b|^FAIL\b/, /No such file or directory/],
];

/** Each tier as one alternation per flag set: a single pass over a long log instead of one per pattern. */
const COMPILED_TIERS = ANCHOR_TIERS.map((tier) => {
  const byFlags = Map.groupBy(tier, (pattern) => pattern.flags);
  return [...byFlags].map(
    ([flags, patterns]) =>
      new RegExp(patterns.map((pattern) => `(?:${pattern.source})`).join("|"), flags),
  );
});

export interface LogExcerpt {
  /** Lines in the whole builder log. */
  total: number;
  /** Numbered `N: line` rows, with `…` rows where lines were left out. */
  rows: string[];
  /** 1-based line number of the error line the excerpt starts from. */
  anchorLine?: number;
  /** That line, normalized so the same error in another build of the derivation compares equal. */
  signature?: string;
}

interface Range {
  from: number;
  to: number;
}

/**
 * The part of a builder log most likely to name the error, within a fixed line budget. `skipped`
 * counts lines before `log` that are no longer at hand, as for a tail, so numbers match the full log.
 */
export function excerptLog(log: readonly string[], skipped = 0): LogExcerpt {
  const total = log.length;
  const anchor = findAnchor(log);
  const ranges: Range[] = [];
  if (anchor !== undefined) {
    ranges.push({
      from: Math.max(0, anchor - BEFORE_ANCHOR),
      to: Math.min(total - 1, anchor + AFTER_ANCHOR),
    });
    const tail = { from: Math.max(0, total - TAIL_LINES), to: total - 1 };
    if (tail.from <= ranges[0].to + 1) ranges[0].to = tail.to;
    else ranges.push(tail);
  } else if (total > 0) {
    ranges.push({ from: Math.max(0, total - UNANCHORED_TAIL_LINES), to: total - 1 });
  }

  const rows: string[] = [];
  let shown = -skipped;
  for (const range of ranges) {
    if (range.from > shown) rows.push(`… ${range.from - shown} lines`);
    rows.push(...numberedRows(log, range, skipped));
    shown = range.to + 1;
  }
  return {
    total: skipped + total,
    rows,
    ...(anchor !== undefined
      ? { anchorLine: skipped + anchor + 1, signature: errorSignature(log[anchor]) }
      : {}),
  };
}

/** The log size and where the excerpt starts, for its heading. */
export function excerptSummary(excerpt: LogExcerpt): string {
  const start =
    excerpt.anchorLine !== undefined
      ? `error found at line ${excerpt.anchorLine}`
      : "no error line found, showing the end";
  return `${plural(excerpt.total, "line")}, ${start}`;
}

/** Strips what differs between builds of the same source: store hashes and build directories. */
export function errorSignature(line: string): string {
  return stripStoreHashes(line)
    .replace(/\/(?:tmp|build)\/nix-build-[^/\s]+/g, "/build")
    .trim();
}

function findAnchor(log: readonly string[]): number | undefined {
  for (const tier of COMPILED_TIERS) {
    const index = log.findIndex((line) => tier.some((pattern) => pattern.test(line)));
    if (index >= 0) return index;
  }
  return undefined;
}

/** Numbers each line; a run of identical lines prints once with its count. */
function numberedRows(log: readonly string[], { from, to }: Range, skipped: number): string[] {
  const rows: string[] = [];
  for (let i = from; i <= to; i++) {
    let end = i;
    while (end < to && log[end + 1] === log[i]) end++;
    const line = clip(log[i]);
    const [first, last] = [skipped + i + 1, skipped + end + 1];
    rows.push(end > i ? `${first}-${last}: ${line} (×${end - i + 1})` : `${first}: ${line}`);
    i = end;
  }
  return rows;
}

function clip(line: string): string {
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
}
