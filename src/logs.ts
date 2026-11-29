import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { formatPeer, plural, splitLines } from "./format.ts";
import { boundOutput, buildMatcher, listBuilds, matchBuilds } from "./jobs/query.ts";
import { excerptLog, excerptSummary } from "./nix/excerpt.ts";
import { type Build, logLine } from "./nix/state.ts";
import { readBuildLog } from "./runner.ts";
import type { SessionRun } from "./runs.ts";

const NIX_LOG_TIMEOUT_MS = 60_000;
const NIX_LOG_MAX_BYTES = 256 * 1024 * 1024;
/** Store paths and installables that `nix log` can look up outside this session's runs. */
const STORE_LOOKUP = /^\/|[#:]|^\./;
/**
 * A stored log keeps lines a run's log does not show as builder output: structured `@nix` records
 * such as phase changes, and, from a remote builder, the substituter queries before the build.
 * Dropping them keeps line numbers the same as for the run's log.
 */
const NIX_RECORD = /^@nix /;
/** A substituter is a store URL of any scheme: `https://`, `s3://`, `file://` and so on. */
const NARINFO_QUERY = /^[a-z][a-z0-9+.-]*:\/\/\S+\.narinfo(?:\?\S*)?$/i;

export const DEFAULT_LOG_LIMIT = 100;
export const MAX_LOG_LIMIT = 2_000;
export const MAX_CONTEXT_LINES = 20;

export interface LogQuery {
  drv?: string;
  pattern?: string;
  regex?: boolean;
  ignoreCase?: boolean;
  context?: number;
  offset?: number;
  limit?: number;
}

export interface QueryResult {
  summary: string;
  body: string;
}

/** Filters or slices builder log lines with 1-based line numbers and byte-bounded output. */
export function queryLines(lines: readonly string[], query: Omit<LogQuery, "drv">): QueryResult {
  const limit = query.limit ?? DEFAULT_LOG_LIMIT;
  const offset = query.offset ?? undefined;
  const pattern = query.pattern ?? undefined;
  const total = lines.length;
  if (total === 0) return { summary: "0 lines", body: "" };
  if (offset !== undefined && offset > total) {
    return { summary: `offset ${offset} is past end of log (${plural(total, "line")})`, body: "" };
  }

  if (pattern !== undefined) {
    return searchLines(lines, pattern, {
      regex: query.regex,
      ignoreCase: query.ignoreCase,
      context: query.context ?? 0,
      offset,
      limit,
    });
  }

  const start = offset !== undefined ? offset - 1 : Math.max(0, total - limit);
  const end = offset !== undefined ? Math.min(total, start + limit) : total;
  const formatted = lines.slice(start, end).map((line, i) => `${start + i + 1}: ${line}`);
  const cut = boundOutput(formatted, offset !== undefined ? "head" : "tail");
  const shownStart = offset !== undefined ? start + 1 : Math.max(1, end - cut.outputLines + 1);
  const shownEnd = offset !== undefined ? start + cut.outputLines : end;
  const more =
    offset !== undefined && shownEnd < total
      ? ` (${total - shownEnd} more; offset: ${shownEnd + 1})`
      : "";
  return { summary: `lines ${shownStart}-${shownEnd} of ${total}${more}`, body: cut.content };
}

/**
 * Reads a builder log from this session's runs, newest first, or else from the store with
 * `nix log`. Without offset, limit or pattern it returns the error excerpt.
 */
export async function sessionLog(
  runs: readonly SessionRun[],
  query: LogQuery,
  cwd: string,
): Promise<string> {
  const found = findBuild(runs, query.drv);
  if (found) {
    const { run, build } = found;
    const lines = await readBuildLog(run.logFile, build.drv);
    const meta = [build.status, build.phase, build.host && formatPeer(build.host)].filter(Boolean);
    const lead = `${build.name} (${meta.join(", ")}) from ${run.command}`;
    if (lines.length > 0) return formatLog(lead, lines, query);
    if (build.error) return `${lead} — no builder log lines; Nix error:\n\n${build.error}`;
    return `${lead} — no builder log lines${build.status === "running" ? " yet" : ""}.`;
  }
  if (query.drv && STORE_LOOKUP.test(query.drv)) {
    return formatLog(`${query.drv} (nix log)`, await nixLog(query.drv, cwd), query);
  }
  const failed = runs.flatMap((run) =>
    [...run.state.builds.values()].filter((build) => build.status === "failed"),
  );
  const known = failed.length > 0 ? `\nFailed in this session:\n${listBuilds(failed)}` : "";
  throw new Error(
    query.drv
      ? `No derivation matching ${JSON.stringify(query.drv)} in this session; pass a store path or installable to look it up with nix log.${known}`
      : `No failed derivation in this session; pass drv.${known}`,
  );
}

/**
 * Without `drv`: the failed derivation of the newest run that has one. With it: the first run,
 * newest first, where it names one derivation.
 */
function findBuild(
  runs: readonly SessionRun[],
  drv: string | undefined,
): { run: SessionRun; build: Build } | undefined {
  for (const run of runs) {
    const matches = drv
      ? matchBuilds(run.state, drv)
      : [...run.state.builds.values()].filter((build) => build.status === "failed");
    if (matches.length === 1) return { run, build: matches[0] };
    if (matches.length > 1) {
      const what = drv ? `match ${JSON.stringify(drv)}` : "failed";
      throw new Error(
        `Several derivations ${what} in ${run.command}; pass drv:\n${listBuilds(matches)}`,
      );
    }
  }
  return undefined;
}

async function nixLog(target: string, cwd: string): Promise<string[]> {
  try {
    const { stdout } = await promisify(execFile)("nix", ["log", target], {
      cwd,
      timeout: NIX_LOG_TIMEOUT_MS,
      maxBuffer: NIX_LOG_MAX_BYTES,
    });
    const lines = splitLines(stdout.trimEnd()).filter((line) => !NIX_RECORD.test(line));
    const start = lines.findIndex((line) => !NARINFO_QUERY.test(line));
    return lines.slice(start < 0 ? lines.length : start).map(logLine);
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new Error(stderr || (error as Error).message);
  }
}

function formatLog(lead: string, lines: readonly string[], query: LogQuery): string {
  if (query.pattern === undefined && query.offset === undefined && query.limit === undefined) {
    const excerpt = excerptLog(lines);
    return `${lead} — excerpt of ${excerptSummary(excerpt)}; pass offset, limit or pattern for more\n\n${excerpt.rows.join("\n")}`;
  }
  const { summary, body } = queryLines(lines, query);
  return body ? `${lead} — ${summary}\n\n${body}` : `${lead} — ${summary}`;
}

function searchLines(
  lines: readonly string[],
  pattern: string,
  options: {
    regex?: boolean;
    ignoreCase?: boolean;
    context: number;
    offset?: number;
    limit: number;
  },
): QueryResult {
  if (!pattern) throw new Error("pattern must not be empty.");
  const { test, label } = buildMatcher(pattern, options.regex, options.ignoreCase);
  const total = lines.length;
  const scanStart = (options.offset ?? 1) - 1;

  const matched: number[] = [];
  let totalMatches = 0;
  for (let i = scanStart; i < total; i++) {
    if (!test(lines[i])) continue;
    totalMatches++;
    if (matched.length < options.limit) matched.push(i);
  }
  if (matched.length === 0)
    return { summary: `0 matches in ${plural(total, "line")} for ${label}`, body: "" };

  const matchedSet = new Set(matched);
  const ranges: { from: number; to: number }[] = [];
  for (const index of matched) {
    const from = Math.max(0, index - options.context);
    const to = Math.min(total - 1, index + options.context);
    const prev = ranges[ranges.length - 1];
    if (prev && from <= prev.to + 1) prev.to = Math.max(prev.to, to);
    else ranges.push({ from, to });
  }

  const formatted: string[] = [];
  const rowOfMatch = new Map<number, number>();
  for (let r = 0; r < ranges.length; r++) {
    if (r > 0 && options.context > 0) formatted.push("--");
    for (let i = ranges[r].from; i <= ranges[r].to; i++) {
      if (matchedSet.has(i)) rowOfMatch.set(i, formatted.length);
      formatted.push(`${i + 1}${matchedSet.has(i) ? ":" : "-"} ${lines[i]}`);
    }
  }

  // The byte bound can drop trailing matches, so count and resume from the matches actually shown.
  const cut = boundOutput(formatted, "head");
  const shown = matched.filter((i) => (rowOfMatch.get(i) ?? 0) < cut.outputLines).length;
  const resumeAt = matched[Math.max(0, shown - 1)] + 2;
  const next = totalMatches > shown ? ` (offset: ${resumeAt} for more)` : "";
  const count =
    totalMatches > shown
      ? `${shown} of ${totalMatches} matches`
      : `${totalMatches} ${totalMatches === 1 ? "match" : "matches"}`;
  const cutNote = cut.truncated ? ", output truncated at byte limit" : "";
  return {
    summary: `${count} in ${plural(total, "line")} for ${label}${cutNote}${next}`,
    body: cut.content,
  };
}
