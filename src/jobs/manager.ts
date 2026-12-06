import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { type BuildRun, type FinishedBuild, progressLine, startCommand } from "../build-run.ts";
import type { BuildCommand } from "../command.ts";
import type { BuildDetails } from "../details.ts";
import { formatDuration, formatPeer } from "../format.ts";
import type { LiveSink } from "../live.ts";
import type { SessionDrvTracker } from "../nix/drv-session.ts";
import type { Build, Status } from "../nix/state.ts";
import type { SessionRuns } from "../runs.ts";
import { AdoptedProcess } from "./processes.ts";
import { type Attention, describeWatch, type Fired, runningLines, WatchSet } from "./watches.ts";

export const JOB_MESSAGE = "nix-job";
/** How long a stop may take before pi-processes reports it as timed out. */
const STOP_TIMEOUT_MS = 10_000;
/** Cap on finished jobs kept in memory for `nix_jobs list/status/drv`. */
const MAX_FINISHED_JOBS = 50;

export interface JobMessageDetails {
  job: string;
  command: string;
  /** `finished` and the events of the watches that fired, comma-separated. */
  event: string;
  isError?: boolean;
}

/** One event of a job message. */
interface Section {
  event: string;
  text: string;
}

function section(fired: Fired): Section {
  return { event: fired.watch.event, text: fired.text };
}

export interface Job {
  id: string;
  run: BuildRun;
  startedAt: number;
  onSuccess: Attention;
  onFailure: Attention;
  watches: WatchSet;
  /** Listed in pi-processes, which then reports the exit. */
  adopted: AdoptedProcess | undefined;
  /** Set once the job ended and its end was reported. */
  result?: FinishedBuild;
  /** Resolves once `result` is set. */
  ended: Promise<FinishedBuild>;
  stop(): void;
  /** Calls of `wait` in progress; their caller gets the result, so the end does not wake. */
  waiters: number;
}

/** Background builds of this session. */
export class JobManager {
  private readonly pi: ExtensionAPI;
  private readonly progress: LiveSink;
  private readonly sessionDrvs?: SessionDrvTracker;
  private readonly runs?: SessionRuns;
  private readonly jobs = new Map<string, Job>();
  private nextId = 1;

  constructor(
    pi: ExtensionAPI,
    progress: LiveSink,
    sessionDrvs?: SessionDrvTracker,
    runs?: SessionRuns,
  ) {
    this.pi = pi;
    this.progress = progress;
    this.sessionDrvs = sessionDrvs;
    this.runs = runs;
  }

  async start(command: BuildCommand, ctx: ExtensionContext): Promise<Job> {
    const watches = new WatchSet();
    const id = `nix-${this.nextId++}`;
    const ui = ctx.hasUI ? ctx.ui : undefined;
    const controller = new AbortController();
    const statuses = new Map<string, Status>();
    let lastTransitionVersion = -1;
    let job: Job | undefined;
    let adopted: AdoptedProcess | undefined;
    // In the pi-processes log a build's status line comes before its first log line.
    const logTransitions = (builds: Iterable<Build>) => {
      if (!adopted) return;
      for (const build of builds) {
        if (statuses.get(build.drv) === build.status) continue;
        statuses.set(build.drv, build.status);
        const line = transitionLine(build.status, build.name, build.host, build.phase);
        if (line) adopted.log(line);
      }
    };
    const run = await startCommand(command, {
      cwd: ctx.cwd,
      signal: controller.signal,
      detached: true,
      sessionDrvs: this.sessionDrvs,
      runs: this.runs,
      onLog: (build, line) => {
        watches.log(build, line);
        logTransitions([build]);
        adopted?.log(`${build.name}> ${line}`);
      },
      onTick: (details) => {
        if (!job) return;
        const { state } = job.run.live;
        if (adopted && state.structureVersion !== lastTransitionVersion) {
          lastTransitionVersion = state.structureVersion;
          logTransitions(state.builds.values());
        }
        this.tick(job, details, ui);
      },
    });
    adopted =
      run.pid === undefined
        ? undefined
        : AdoptedProcess.adopt(this.pi.events, {
            name: id,
            command: run.live.command,
            cwd: ctx.cwd,
            pid: run.pid,
          });
    const started: Job = {
      id,
      run,
      startedAt: Date.now(),
      onSuccess: "turn",
      onFailure: "turn",
      watches,
      adopted,
      ended: run.finished.then(
        (result) => {
          logTransitions(run.live.state.builds.values());
          return this.finish(started, result);
        },
        (error: unknown) =>
          this.finish(started, {
            details: run.live.details(),
            text: `${run.live.command} failed: ${error instanceof Error ? error.message : String(error)}`,
            isError: true,
            stdout: "",
          }),
      ),
      stop: () => {
        if (started.result) return;
        adopted?.kill(STOP_TIMEOUT_MS);
        controller.abort();
      },
      waiters: 0,
    };
    job = started;
    this.jobs.set(id, started);
    if (ui) this.progress.update(ui, id, run.live);
    return started;
  }

  get(id: string): Job {
    const job = this.jobs.get(id);
    if (job) return job;
    const known = [...this.jobs.keys()];
    throw new Error(
      `No Nix job ${id}. ${known.length > 0 ? `Jobs: ${known.join(", ")}.` : "No jobs were started."}`,
    );
  }

  list(): Job[] {
    return [...this.jobs.values()];
  }

  /** Waits for the end of a job, up to `timeoutMs`; returns the result if it ended. */
  async wait(
    job: Job,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<FinishedBuild | undefined> {
    if (job.result) return job.result;
    job.waiters++;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        job.ended,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), timeoutMs);
          onAbort = () => resolve(undefined);
          signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      job.waiters--;
    }
  }

  stopAll(): void {
    for (const job of this.jobs.values()) job.stop();
  }

  private tick(job: Job, details: BuildDetails, ui: ExtensionUIContext | undefined): void {
    if (ui) this.progress.update(ui, job.id, job.run.live);
    const fired = this.fireWatches(job, details, false);
    // Events of one tick go out together, so they wake the agent at most once.
    if (fired.length === 0) return;
    const attention = fired.some((event) => event.attention === "turn") ? "turn" : "context";
    void this.deliver(job, attention, fired.map(section));
  }

  private fireWatches(job: Job, details: BuildDetails, final: boolean): Fired[] {
    return job.watches
      .tick({
        state: job.run.live.state,
        details,
        now: Date.now(),
        lastActivityAt: job.run.lastActivityAt(),
        final,
      })
      .filter((event) => event.attention !== "ignore");
  }

  private async finish(job: Job, result: FinishedBuild): Promise<FinishedBuild> {
    this.progress.remove(job.id);
    const { status } = result.details;
    // Nix often exits within one tick of the last build ending. Those events go out in the
    // finished message: pi delivers separate turn and context messages out of order.
    const fired = status === "cancelled" ? [] : this.fireWatches(job, result.details, true);
    let attention: Attention =
      status === "succeeded"
        ? job.onSuccess
        : job.onFailure === "ignore"
          ? "context"
          : job.onFailure;
    if (fired.some((event) => event.attention === "turn")) attention = "turn";
    else if (fired.length > 0 && attention === "ignore") attention = "context";
    const sections = [...fired.map(section), { event: "finished", text: result.text }];
    // A stop was asked for, or a waiting call returns the result: nothing to wake for.
    if (status === "cancelled" || job.waiters > 0) attention = "context";
    if (job.adopted) {
      // pi-processes wakes the agent once the view exits; the summary must already be there.
      if (attention !== "ignore") attention = "context";
      await this.deliver(job, attention, sections, result.isError);
      for (const output of result.details.outputs) job.adopted.output(output);
      if (result.isError) job.adopted.log(result.text);
      if (status === "cancelled") job.adopted.exit(null, "SIGINT");
      else job.adopted.exit(status === "succeeded" ? 0 : 1);
    } else {
      await this.deliver(job, attention, sections, result.isError);
    }
    // Drop raw stdout once finished so large outputs are not retained in the job list.
    job.result = result.stdout ? { ...result, stdout: "" } : result;
    this.pruneFinished();
    return result;
  }

  private pruneFinished(): void {
    let finished = 0;
    for (const job of this.jobs.values()) {
      if (job.result) finished++;
    }
    if (finished <= MAX_FINISHED_JOBS) return;
    for (const [id, job] of this.jobs) {
      if (!job.result) continue;
      this.jobs.delete(id);
      if (--finished <= MAX_FINISHED_JOBS) break;
    }
  }

  private async deliver(
    job: Job,
    attention: Attention,
    sections: readonly Section[],
    isError = false,
  ): Promise<void> {
    if (attention === "ignore") return;
    const command = job.run.live.command;
    const event = [...new Set(sections.map((s) => s.event))].join(", ");
    const text = sections
      .map((s) => (sections.length > 1 ? `[${s.event}] ${s.text}` : s.text))
      .join("\n\n");
    const details: JobMessageDetails = { job: job.id, command, event, isError };
    await this.pi.sendMessage(
      {
        customType: JOB_MESSAGE,
        content: `Nix job ${job.id} (${command}), ${event}:\n${text}`,
        display: true,
        details,
      },
      attention === "turn" ? { triggerTurn: true, deliverAs: "steer" } : { triggerTurn: false },
    );
  }
}

/** What the model sees about a job when it asks. */
export function jobStatus(job: Job, now: number): string {
  if (job.result) return `${job.id}: ${job.result.text}`;
  const details = job.run.live.details();
  const lines = [
    `${job.id} running for ${formatDuration(now - job.startedAt)}: ${details.command}`,
    progressLine(details),
  ];
  const running = runningLines(details, now);
  if (running) lines.push(running);
  const failed = details.builds.filter((build) => build.status === "failed");
  if (failed.length > 0)
    lines.push(`Failed so far: ${failed.map((build) => build.name).join(", ")}`);
  lines.push(...watchLines(job));
  lines.push(
    'Use nix_log to read derivation logs, or nix_jobs action: "drv" to inspect a derivation context.',
  );
  return lines.join("\n");
}

export function watchLines(job: Job): string[] {
  const exit = job.adopted
    ? `On exit: pi-processes reports it as ${job.adopted.id}`
    : `On exit: success → ${job.onSuccess}, failure → ${job.onFailure}`;
  const watches = job.watches.watches;
  if (watches.length === 0) return [exit, "Watches: none"];
  return [
    exit,
    "Watches:",
    ...watches.map((watch, index) => `  ${index}: ${describeWatch(watch)}`),
  ];
}

export function jobLine(job: Job, now: number): string {
  const details = job.run.live.details();
  const state = job.result ? details.status : "running";
  const took = formatDuration((details.finishedAt ?? now) - job.startedAt);
  return `${job.id}  ${state} ${took}  ${details.command}  ${progressLine(details)}`;
}

function transitionLine(
  status: Status,
  name: string,
  host: string | undefined,
  phase: string | undefined,
): string | undefined {
  const on = host ? ` on ${formatPeer(host)}` : "";
  switch (status) {
    case "running":
      return `building ${name}${on}`;
    case "done":
      return `built ${name}`;
    case "failed":
      return `${name} failed${phase ? ` in ${phase}` : ""}${on}`;
    case "blocked":
      return `${name} not built: a dependency failed`;
    case "planned":
      return undefined;
  }
}
