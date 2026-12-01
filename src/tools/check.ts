import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { TOOL_NAMES } from "../command.ts";
import type { JobManager } from "../jobs/manager.ts";
import type { LiveSink } from "../live.ts";
import type { SessionDrvTracker } from "../nix/drv-session.ts";
import type { SessionRuns } from "../runs.ts";
import { checkCommand, checkParameters } from "./check-command.ts";
import {
  backgroundParameters,
  executeNixCommand,
  renderCommandCall,
  renderCommandResult,
} from "./run-tool.ts";

const parameters = Type.Object({
  ...checkParameters.properties,
  ...backgroundParameters,
});

export function registerCheckTool(
  pi: ExtensionAPI,
  progress: LiveSink,
  jobs: JobManager,
  sessionDrvs?: SessionDrvTracker,
  runs?: SessionRuns,
): void {
  pi.registerTool({
    name: TOOL_NAMES.check,
    label: "Nix Check",
    description: "Run nix flake check. Same failure diagnostics as nix_build.",
    promptSnippet: "Run nix flake check (live progress, failure diagnostics)",
    parameters,

    execute(toolCallId, params, signal, onUpdate, ctx) {
      return executeNixCommand(
        checkCommand(params),
        params,
        toolCallId,
        signal,
        onUpdate,
        ctx,
        progress,
        jobs,
        sessionDrvs,
        runs,
      );
    },

    renderCall(args, theme) {
      return renderCommandCall(TOOL_NAMES.check, checkCommand, args, theme);
    },

    renderResult(result, options, theme) {
      return renderCommandResult(result, options, theme);
    },
  });
}
