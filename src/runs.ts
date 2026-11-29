import type { BuildState } from "./nix/state.ts";

const MAX_RUNS = 30;
const MAX_FAILED_NAMES = 500;

/** A Nix run of this session whose builder logs stay readable. */
export interface SessionRun {
  command: string;
  logFile: string;
  state: BuildState;
}

/** How a derivation's failure repeats its last failure in this session. */
export interface FailureRepeat {
  previousAt: number;
  /** Failures of this derivation name in the session, this one included. */
  attempt: number;
  /** The `.drv` path is the same, so nothing that goes into the build changed. */
  sameDrv: boolean;
  /** The log excerpt starts from the same error line. */
  sameError: boolean;
}

interface Failure {
  drv: string;
  at: number;
  attempt: number;
  signature?: string;
}

/** The runs of this session and the failures they ended with, newest last. */
export class SessionRuns {
  private readonly runs: SessionRun[] = [];
  private readonly failures = new Map<string, Failure>();

  add(run: SessionRun): void {
    this.runs.push(run);
    if (this.runs.length > MAX_RUNS) this.runs.shift();
  }

  /** Newest first. */
  recent(): SessionRun[] {
    return [...this.runs].reverse();
  }

  /** Records a failure of derivation `name` and how it repeats the previous one, if any. */
  recordFailure(
    name: string,
    drv: string,
    signature: string | undefined,
    at: number,
  ): FailureRepeat | undefined {
    const previous = this.failures.get(name);
    // Re-inserting keeps the map in least recently failed order for eviction.
    this.failures.delete(name);
    const attempt = (previous?.attempt ?? 0) + 1;
    this.failures.set(name, { drv, at, attempt, signature });
    if (this.failures.size > MAX_FAILED_NAMES) {
      const oldest = this.failures.keys().next().value;
      if (oldest !== undefined) this.failures.delete(oldest);
    }
    if (!previous) return undefined;
    return {
      previousAt: previous.at,
      attempt,
      sameDrv: previous.drv === drv,
      sameError: signature !== undefined && signature === previous.signature,
    };
  }

  clear(): void {
    this.runs.length = 0;
    this.failures.clear();
  }
}
