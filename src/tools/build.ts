import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { TOOL_NAMES } from "../command.ts";
import type { JobManager } from "../jobs/manager.ts";
import type { LiveSink } from "../live.ts";
import type { SessionDrvTracker } from "../nix/drv-session.ts";
import type { SessionRuns } from "../runs.ts";
import { buildCommand, buildParameters } from "./build-command.ts";
import {
  backgroundParameters,
  executeNixCommand,
  renderCommandCall,
  renderCommandResult,
} from "./run-tool.ts";

const parameters = Type.Object({
  ...buildParameters.properties,
  ...backgroundParameters,
});

export function registerBuildTool(
  pi: ExtensionAPI,
  progress: LiveSink,
  jobs: JobManager,
  sessionDrvs?: SessionDrvTracker,
  runs?: SessionRuns,
): void {
  pi.registerTool({
    name: TOOL_NAMES.build,
    label: "Nix Build",
    description:
      "Run nix build or nix-build. On failure: log excerpts, .drv context, hash mismatches, hints.",
    promptSnippet: "Build Nix targets (live progress, outputs, failure diagnostics)",
    promptGuidelines: [
      "Use background: true for multi-minute builds/checks instead of polling nix_jobs.",
    ],
    parameters,

    execute(toolCallId, params, signal, onUpdate, ctx) {
      return executeNixCommand(
        buildCommand(params),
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
      return renderCommandCall(TOOL_NAMES.build, buildCommand, args, theme);
    },

    renderResult(result, options, theme) {
      return renderCommandResult(result, options, theme);
    },
  });
}
