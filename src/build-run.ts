import { DEFAULT_MAX_BYTES, truncateHead, truncateTail } from "@earendil-works/pi-coding-agent";
import { type BuildCommand, commandLabel, commandTargetKey, displayCommand } from "./command.ts";
import {
  type BuildDetails,
  type BuildView,
  dryRunEstimate,
  type FailedLog,
  isMismatchedBuild,
  type RunStatus,
  snapshot,
  sumEstimates,
  total,
} from "./details.ts";
import { formatDuration, formatPeer, plural } from "./format.ts";
import { DurationHistory, type Sample } from "./history.ts";
import type { LiveRun } from "./live.ts";
import { formatHintLine } from "./nix/diagnostics.ts";
import { type DrvContext, formatDrvContextText, readDrvContexts } from "./nix/drv.ts";
import type { SessionDrvTracker } from "./nix/drv-session.ts";
import { errorSignature, excerptLog, excerptSummary } from "./nix/excerpt.ts";
import {
  computeRebuildFrontier,
  hasNotableFrontier,
  type RebuildFrontier,
} from "./nix/frontier.ts";
import { buildDrvSubgraph, DependencyGraph, topLevelDrvs } from "./nix/graph.ts";
import { findHashSites, type HashSites } from "./nix/hash-sites.ts";
import { type Build, type BuildState, extraErrors } from "./nix/state.ts";
import { formatProfileText } from "./profile.ts";
import { formatFrontierText } from "./render.ts";
import { buildLogPath, readBuildLogs, runNix, writePlainLog } from "./runner.ts";
import type { SessionRuns } from "./runs.ts";
import { dependencyForest, pruneForest, type TreeNode } from "./tree.ts";

/** Failed derivations whose logs a summary shows; the rest are only named. */
const MAX_SHOWN_FAILURES = 3;

/** Snapshots are throttled; timers on screen need one per second. */
const UPDATE_INTERVAL_MS = 200;
const TIMER_INTERVAL_MS = 1_000;
const MAX_DRY_RUN_TREE_LINES = 60;

let history: Promise<DurationHistory> | undefined;

export interface BuildRun {
  command: BuildCommand;
  live: LiveRun;
  /** Nix's process id, the leader of its own group when started detached. */
  pid: number | undefined;
  /** When Nix last reported anything, a log line included. */
  lastActivityAt(): number;
  finished: Promise<FinishedBuild>;
}

export interface FinishedBuild {
  details: BuildDetails;
  /** Summary for the model: outputs, or failed builds with their logs. */
  text: string;
  isError: boolean;
  /** What Nix printed on stdout, such as the value of an evaluation. */
  stdout: string;
}

export interface RunOptions {
  cwd: string;
  signal?: AbortSignal;
  detached?: boolean;
  /** Session-scoped `.drv` baseline tracker used for causal dry-run diffs. */
  sessionDrvs?: SessionDrvTracker;
  /** Session runs, so nix_log can read this run's logs and repeated failures are recognized. */
  runs?: SessionRuns;
  /** Called with every builder log line as it arrives. */
  onLog?: (build: Build, line: string) => void;
  /** Called with each new snapshot while the build runs. */
  onTick: (details: BuildDetails) => void;
}

/** Starts Nix and keeps a snapshot of its progress until it exits. */
export async function startCommand(command: BuildCommand, options: RunOptions): Promise<BuildRun> {
  history ??= DurationHistory.load();
  const durations = await history;
  const startedAt = Date.now();
  let dirty = true;
  let lastActivity = startedAt;
  const graph = new DependencyGraph(() => {
    dirty = true;
  }, options.sessionDrvs?.drvInputCache);
  const run = await runNix({
    program: command.program,
    args: command.args,
    env: command.env,
    cwd: options.cwd,
    signal: options.signal,
    detached: options.detached,
    onLog: options.onLog,
    onChange: (now) => {
      dirty = true;
      lastActivity = now;
    },
  });
  let runningTreeCache: { key: string; tree: TreeNode[]; inTree: Set<string> } | undefined;
  const runningTree = () => {
    const key = `${run.state.structureVersion}:${graph.version}`;
    if (runningTreeCache?.key === key) return runningTreeCache;
    const tree = dependencyForest(
      [...run.state.builds.keys()],
      (drv) => graph.inputsOf(drv),
      (drv) => {
        const s = run.state.builds.get(drv)?.status;
        return s === "running" || s === "failed";
      },
    );
    const inTree = new Set<string>();
    const collect = (nodes: TreeNode[]) => {
      for (const node of nodes) {
        inTree.add(node.drv);
        collect(node.children);
      }
    };
    collect(tree);
    runningTreeCache = { key, tree, inTree };
    return runningTreeCache;
  };

  const current = (
    status: RunStatus,
    extra: Partial<BuildDetails> = {},
    failedLogs?: ReadonlyMap<string, FailedLog>,
    failedDrvContexts?: ReadonlyMap<string, DrvContext>,
    frontier?: RebuildFrontier,
    plainStderr?: readonly string[],
  ) =>
    snapshot(
      run.state,
      {
        command: displayCommand(command),
        status,
        dryRun: command.dryRun,
        startedAt,
        logFile: run.logFile,
        ...extra,
      },
      {
        inputsOf: (drv) => graph.inputsOf(drv),
        estimate: (name, host) => durations.estimate(name, host, Boolean(command.dryRun)),
        cachedTree: status === "running" ? runningTree() : undefined,
        failedLogs,
        failedDrvContexts,
        frontier,
        plainStderr,
      },
    );

  options.runs?.add({ command: displayCommand(command), logFile: run.logFile, state: run.state });
  let latest = current("running");
  const live: LiveRun = {
    command: displayCommand(command),
    label: commandLabel(command),
    state: run.state,
    details: () => latest,
    inputsOf: (drv) => graph.inputsOf(drv),
    graphVersion: () => graph.version,
    estimate: (name, host) => durations.estimate(name, host, Boolean(command.dryRun)),
  };

  let lastUpdate = 0;
  let requestedBuilds = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    if (!dirty && now - lastUpdate < TIMER_INTERVAL_MS) return;
    dirty = false;
    lastUpdate = now;
    if (run.state.builds.size !== requestedBuilds) {
      requestedBuilds = run.state.builds.size;
      graph.request(run.state.builds.keys());
    }
    latest = current("running");
    options.onTick(latest);
  }, UPDATE_INTERVAL_MS);

  const finished = (async (): Promise<FinishedBuild> => {
    try {
      const exit = await run.done;
      const finishedAt = Date.now();
      // Estimates are a display aid; failing to save them must not fail the build.
      await durations.record(finishedBuilds(run.state)).catch(() => {});
      const status: RunStatus = exit.cancelled
        ? "cancelled"
        : exit.code === 0
          ? "succeeded"
          : "failed";
      const targetKey = commandTargetKey(options.cwd, command);
      const parsedDrvs = command.parseDrvPaths?.(exit.stdout) ?? [];
      const allDrvs = [...run.state.builds.keys()];
      let frontier: RebuildFrontier | undefined;
      let targetDrvs: string[] | undefined;
      if (command.dryRun) {
        if (status === "succeeded" && allDrvs.length > 0) {
          await graph.load(allDrvs);
          const plannedDrvs = [...run.state.builds.values()]
            .filter((build) => build.status === "planned")
            .map((build) => build.drv);
          const inputsOf = (drv: string) => graph.inputsOf(drv);
          const plannedGraph = buildDrvSubgraph(plannedDrvs, inputsOf);
          const computed = computeRebuildFrontier(plannedDrvs, inputsOf, {
            subgraph: plannedGraph,
            estimateOf: (drv) => {
              const build = run.state.builds.get(drv);
              return build ? durations.estimate(build.name, build.host, true) : undefined;
            },
          });
          const rootPlannedDrvs = topLevelDrvs(plannedDrvs, inputsOf, plannedGraph);
          targetDrvs = parsedDrvs.length > 0 ? parsedDrvs : rootPlannedDrvs;
          const enriched =
            computed && options.sessionDrvs
              ? await options.sessionDrvs
                  .enrichFrontierDiffs(computed, {
                    targetKey,
                    targetDrvs,
                    plannedDrvs,
                    rootPlannedDrvs,
                  })
                  .catch(() => computed)
              : computed;
          if (hasNotableFrontier(enriched)) frontier = enriched;
        } else if (status === "succeeded" && parsedDrvs.length > 0) {
          targetDrvs = parsedDrvs;
        }
      } else {
        const executed = [...run.state.builds.values()]
          .filter((build) => build.startedAt !== undefined)
          .map((build) => build.drv);
        if (executed.length > 0) await graph.load(executed);
        targetDrvs =
          parsedDrvs.length > 0 ? parsedDrvs : topLevelDrvs(allDrvs, (drv) => graph.inputsOf(drv));
      }
      if (targetDrvs) {
        options.sessionDrvs?.record({ targetKey, targetDrvs, allDrvs });
      }
      const [failedLogs, failedDrvContexts, hashSites] =
        status === "failed"
          ? await Promise.all([
              readFailedLogs(run.state, run.logFile, options.runs, finishedAt).catch(
                () => undefined,
              ),
              loadFailedDrvContexts(run.state).catch(() => undefined),
              run.state.hashMismatches.length > 0
                ? findHashSites(run.state.hashMismatches, options.cwd).catch(() => undefined)
                : undefined,
            ])
          : [undefined, undefined, undefined];
      latest = current(
        status,
        {
          finishedAt,
          outputs: command.parseOutputs(exit.stdout),
          ...(hashSites ? { hashSites: Object.fromEntries(hashSites) } : {}),
        },
        failedLogs,
        failedDrvContexts,
        frontier,
        exit.plainStderr,
      );
      return {
        details: latest,
        text: summarize(latest, exit.plainStderr),
        isError: status !== "succeeded",
        stdout: exit.stdout,
      };
    } finally {
      clearInterval(timer);
    }
  })();

  return { command, live, pid: run.pid, lastActivityAt: () => lastActivity, finished };
}

function finishedBuilds(state: BuildState): Sample[] {
  const samples: Sample[] = [];
  for (const build of state.builds.values()) {
    if (build.status !== "done" || !build.startedAt || !build.finishedAt) continue;
    samples.push({ name: build.name, host: build.host, ms: build.finishedAt - build.startedAt });
  }
  return samples;
}

/** One line of progress for the model: tool updates, job status, and watch events. */
export function progressLine(details: BuildDetails): string {
  const { builds, downloads } = details.counts;
  const buildTotal = total(builds);
  if (buildTotal === 0 && downloads.running === 0 && downloads.done === 0) {
    return `Evaluating (${details.evaluation.files} files).`;
  }
  const parts = [`${builds.done}/${buildTotal} built`, `${builds.running} running`];
  if (builds.failed > 0) parts.push(`${builds.failed} failed`);
  parts.push(`${downloads.done} fetched`);
  return `Progress: ${parts.join(", ")}.`;
}

/**
 * Reads each failed derivation's full builder log from the raw `@nix` log: saves it as a plain-text
 * file beside it for the user, cuts the excerpt the model gets, and records the failure in the
 * session to tell whether it repeats an earlier one.
 */
async function readFailedLogs(
  state: BuildState,
  logFile: string,
  runs: SessionRuns | undefined,
  at: number,
): Promise<Map<string, FailedLog>> {
  const failed = [...state.builds.values()].filter((build) => build.status === "failed");
  const logs = await readBuildLogs(
    logFile,
    failed.map((build) => build.drv),
  );
  const result = new Map<string, FailedLog>();
  for (const build of failed) {
    const lines = logs.get(build.drv) ?? [];
    const entry: FailedLog = {};
    if (lines.length > 0) {
      entry.file = buildLogPath(logFile, build.drv);
      await writePlainLog(entry.file, lines);
      entry.excerpt = excerptLog(lines);
    }
    const signature =
      entry.excerpt?.signature ?? (build.error ? errorSignature(build.error) : undefined);
    entry.repeat = runs?.recordFailure(build.name, build.drv, signature, at);
    result.set(build.drv, entry);
  }
  return result;
}

/**
 * Reads failed derivations via `nix derivation show` to extract generic derivation context
 * (system, non-default builder, inputs, patches, and active script). Skips pure hash mismatches.
 */
export async function loadFailedDrvContexts(state: BuildState): Promise<Map<string, DrvContext>> {
  const failed = [...state.builds.values()].filter(
    (build) => build.status === "failed" && !state.hasMismatch(build),
  );
  return readDrvContexts(failed.map((build) => ({ drv: build.drv, phase: build.phase })));
}

export function summarize(details: BuildDetails, plainStderr: string[]): string {
  if (details.dryRun && details.status === "succeeded") {
    return summarizeDryRun(details);
  }
  const { command } = details;
  const took = formatDuration((details.finishedAt ?? details.startedAt) - details.startedAt);
  const { builds, downloads } = details.counts;
  const work = `${builds.done} built, ${downloads.done} fetched`;
  if (details.status === "succeeded") {
    const summary = `${command} succeeded in ${took} (${work}).`;
    const lines =
      details.outputs.length === 0 ? [summary] : [`${summary} Outputs:`, ...details.outputs];
    if (details.profile) lines.push("", ...formatProfileText(details.profile));
    return lines.join("\n");
  }
  // Counts of nothing, as after an evaluation error, would only hide the error behind zeros.
  const idle = total(builds) + total(downloads) === 0;
  if (details.status === "cancelled") {
    const lines = [`${command} was cancelled after ${took}${idle ? "" : ` (${work})`}.`];
    if (details.profile) lines.push("", ...formatProfileText(details.profile));
    return lines.join("\n");
  }

  const outcome = [work, `${builds.failed} failed`];
  if (builds.blocked > 0) outcome.push(`${builds.blocked} blocked by failed dependencies`);
  if (builds.planned > 0) outcome.push(`${builds.planned} not built`);
  const lines = [`${command} failed after ${took}${idle ? "" : ` (${outcome.join(", ")})`}.`];
  for (const mismatch of details.hashMismatches) {
    lines.push(
      "",
      `Hash mismatch in fixed-output derivation ${mismatch.drv}:`,
      `  specified: ${mismatch.specified}`,
      `  got:       ${mismatch.got}`,
    );
    const found = details.hashSites?.[mismatch.specified];
    if (found) lines.push(...hashSiteLines(found));
  }
  const failed = details.builds.filter((build) => build.status === "failed");
  const finishedAt = details.finishedAt ?? details.startedAt;
  for (const build of failed.slice(0, MAX_SHOWN_FAILURES)) {
    lines.push("", ...failureLines(build, details.hashMismatches, finishedAt));
  }
  if (failed.length > MAX_SHOWN_FAILURES) {
    const rest = failed.slice(MAX_SHOWN_FAILURES).map((build) => build.drv);
    lines.push("", `Also failed (read with nix_log): ${rest.join(", ")}`);
  }
  if (failed.some((build) => build.excerpt)) {
    lines.push("", "nix_log reads more of a failed log: pass drv with offset or pattern.");
  }
  const hasBuildFailures = failed.length > 0 || details.hashMismatches.length > 0;
  const otherErrors = extraErrors(details.errors, hasBuildFailures);
  if (otherErrors.length > 0) {
    lines.push("", ...otherErrors);
  } else if (!hasBuildFailures) {
    lines.push("", ...plainStderr);
  }
  const hints = details.hints ?? [];
  if (hints.length > 0) {
    lines.push("", "Hints:", ...hints.map((item) => `- ${formatHintLine(item)}`));
  }
  if (details.profile) lines.push("", ...formatProfileText(details.profile));
  return truncateTail(lines.join("\n"), { maxBytes: DEFAULT_MAX_BYTES }).content;
}

/** Where the specified hash is written, with the line to put there instead. */
function hashSiteLines({ repo, sites, omitted }: HashSites): string[] {
  if (sites.length === 0) {
    return [
      `  Not written in ${repo === "." ? "this repository" : repo} in SRI, nix32 or hex form; it may come from an input or be computed.`,
    ];
  }
  const lines =
    sites.length + omitted === 1
      ? []
      : [
          `  Written in ${plural(sites.length + omitted, "place")}; change the one for this derivation:`,
        ];
  for (const site of sites) {
    lines.push(`  ${site.file}:${site.line}`, `    old: ${site.old}`, `    new: ${site.new}`);
  }
  if (omitted > 0) lines.push(`  … and ${omitted} more`);
  return lines;
}

/** One failed derivation for the model; a failure it has seen before shrinks to what changed. */
function failureLines(
  build: BuildView,
  mismatches: BuildDetails["hashMismatches"],
  finishedAt: number,
): string[] {
  const mismatched = isMismatchedBuild(build, mismatches);
  const where = [build.phase && `in ${build.phase}`, build.host && `on ${formatPeer(build.host)}`];
  const lines = [`Failed: ${build.drv} ${where.filter(Boolean).join(" ")}`.trimEnd()];
  const { repeat, excerpt } = build;
  if (repeat) {
    const when = `${formatDuration(finishedAt - repeat.previousAt)} ago`;
    const attempt = `failure ${repeat.attempt} of ${build.name} in this session`;
    if (repeat.sameDrv && repeat.sameError) {
      lines.push(
        `Repeat (${attempt}): same .drv and same error as ${when}. Nothing that goes into this build changed, so edits since then did not reach it.`,
      );
    } else if (repeat.sameDrv) {
      lines.push(
        `Repeat (${attempt}): same .drv as ${when} but a different error, so the build may be nondeterministic or depend on the machine.`,
      );
    } else if (repeat.sameError) {
      lines.push(
        `Repeat (${attempt}): the .drv changed since ${when}, but the error is the same, so the change did not fix it.`,
      );
    }
  }
  if (repeat?.sameError && excerpt?.anchorLine !== undefined) {
    lines.push(`Error (line ${excerpt.anchorLine} of ${excerpt.total}): ${excerpt.signature}`);
    return lines;
  }
  if (excerpt) {
    lines.push(`Log excerpt (${excerptSummary(excerpt)}):`, ...excerpt.rows);
  } else if (build.log?.length) {
    lines.push(`Last ${build.log.length} log lines:`, ...build.log);
  } else if (build.error && !mismatched) {
    lines.push(build.error);
  }
  if (build.drvContext && !mismatched && !repeat?.sameDrv) {
    lines.push(...formatDrvContextText(build.drvContext));
  }
  return lines;
}

function summarizeDryRun(details: BuildDetails): string {
  const took = formatDuration((details.finishedAt ?? details.startedAt) - details.startedAt);
  const plannedBuilds = details.counts.builds.planned;
  const plannedFetches = details.counts.downloads.planned;
  const ifdBuilt = details.counts.builds.done;
  const ifdFetched = details.counts.downloads.done;
  const evalNote =
    ifdBuilt > 0 || ifdFetched > 0
      ? ` (during eval: ${ifdBuilt} built, ${ifdFetched} fetched)`
      : "";
  const counts = `${plural(plannedBuilds, "derivation")} to build, ${plural(plannedFetches, "path")} to fetch`;
  if (plannedBuilds === 0 && plannedFetches === 0) {
    const lines = [
      `${details.command} evaluated in ${took}${evalNote}: ${counts} (already up to date).`,
    ];
    if (details.outputs.length > 0) lines.push("Outputs:", ...details.outputs);
    return truncateHead(lines.join("\n"), { maxBytes: DEFAULT_MAX_BYTES }).content;
  }

  const lines = [`${details.command} evaluated in ${took}${evalNote}: ${counts}.`];
  if (plannedBuilds > 0) {
    const estimate = dryRunEstimate(details);
    lines.push(
      estimate.totalMs !== undefined
        ? `Estimated build time: ~${formatDuration(estimate.totalMs)} (based on historical medians for ${estimate.known}/${estimate.planned} derivations).`
        : `Estimated build time: unknown (no historical durations for ${plural(estimate.planned, "derivation")}).`,
    );
    const frontierLines = formatFrontierText(details.frontier);
    if (frontierLines.length > 0) lines.push(...frontierLines);
    const byDrv = new Map<string, BuildView>(details.builds.map((build) => [build.drv, build]));
    const pruned = pruneForest(details.tree ?? [], MAX_DRY_RUN_TREE_LINES);
    if (pruned.rows.length > 0) {
      const shownLabel =
        pruned.rows.length < estimate.planned || pruned.omittedRoots > 0
          ? `, showing ${pruned.rows.length} of ${estimate.planned}`
          : "";
      lines.push(`Planned derivations (top-level first${shownLabel}):`);
      for (const row of pruned.rows) {
        const build = byDrv.get(row.drv);
        const name = build?.name ?? row.drv;
        const own =
          build?.estimateMs !== undefined ? `~${formatDuration(build.estimateMs)}` : undefined;
        let hidden: string | undefined;
        if (row.hiddenDescendants > 0) {
          const subEst = sumEstimates(row.hiddenDrvs, byDrv);
          const estPart = subEst !== undefined ? `, ~${formatDuration(subEst)}` : "";
          hidden = `+${plural(row.hiddenDescendants, "dep")}${estPart}`;
        }
        const meta = [own, hidden].filter(Boolean).join("; ");
        lines.push(`${row.prefix}${name}${meta ? ` (${meta})` : ""}`);
      }
      if (pruned.omittedRoots > 0) {
        lines.push(`… and ${plural(pruned.omittedRoots, "more top-level derivation")}`);
      }
    } else {
      const planned = details.builds.filter((build) => build.status === "planned");
      const shown = planned.slice(0, MAX_DRY_RUN_TREE_LINES);
      lines.push("Planned derivations:");
      for (const build of shown) {
        const est = build.estimateMs !== undefined ? ` (~${formatDuration(build.estimateMs)})` : "";
        lines.push(`${build.name}${est}`);
      }
      if (shown.length < planned.length) {
        lines.push(`… and ${plural(planned.length - shown.length, "more derivation")}`);
      }
    }
  }
  if (details.outputs.length > 0) {
    lines.push("Outputs:", ...details.outputs);
  }
  return truncateHead(lines.join("\n"), { maxBytes: DEFAULT_MAX_BYTES }).content;
}
