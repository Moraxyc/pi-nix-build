import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { TOOL_NAMES } from "../command.ts";
import type { JobManager } from "../jobs/manager.ts";
import type { LiveSink } from "../live.ts";
import type { SessionDrvTracker } from "../nix/drv-session.ts";
import type { SessionRuns } from "../runs.ts";
import { checkCommand, checkParameters } from "./check-command.ts";
import { registerCommandTool } from "./run-tool.ts";

export function registerCheckTool(
  pi: ExtensionAPI,
  progress: LiveSink,
  jobs: JobManager,
  sessionDrvs?: SessionDrvTracker,
  runs?: SessionRuns,
): void {
  registerCommandTool(
    pi,
    {
      name: TOOL_NAMES.check,
      label: "Nix Check",
      description: "Run nix flake check. Same failure diagnostics as nix_build.",
      promptSnippet: "Run nix flake check (live progress, failure diagnostics)",
      parameters: checkParameters,
      command: checkCommand,
    },
    progress,
    jobs,
    sessionDrvs,
    runs,
  );
}
