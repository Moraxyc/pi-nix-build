import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { type Static, type TObject, Type } from "typebox";
import { progressLine, startCommand } from "../build-run.ts";
import { BACKGROUND_PARAM, type BuildCommand } from "../command.ts";
import type { BuildDetails } from "../details.ts";
import { singleLine } from "../format.ts";
import { type JobManager, watchLines } from "../jobs/manager.ts";
import type { LiveSink } from "../live.ts";
import type { SessionDrvTracker } from "../nix/drv-session.ts";
import { renderBuild } from "../render.ts";
import type { SessionRuns } from "../runs.ts";
import { StringEnum } from "../schema.ts";

const backgroundParameters = {
  [BACKGROUND_PARAM]: Type.Optional(
    Type.Boolean({ description: "Run async, return job id (see nix_jobs)." }),
  ),
};

const backgroundSchema = Type.Object(backgroundParameters);
type BackgroundParams = Static<typeof backgroundSchema>;

/** What codemode scripts receive, also for a failed run; the model reads `summary` as text. */
const outputSchema = Type.Object({
  status: StringEnum(["running", "succeeded", "failed", "cancelled"] as const),
  job: Type.Optional(Type.String({ description: "Job id, with background." })),
  summary: Type.String({ description: "Result text, with log excerpts of failures." }),
  outputs: Type.Array(Type.String(), { description: "Output store paths." }),
  planned: Type.Array(Type.String(), {
    description: ".drv paths not built; the plan of a dryRun.",
  }),
  failed: Type.Array(
    Type.Object({
      drv: Type.String(),
      name: Type.String(),
      phase: Type.Optional(Type.String()),
      logFile: Type.Optional(Type.String()),
    }),
  ),
  hashMismatches: Type.Array(
    Type.Object({ drv: Type.String(), specified: Type.String(), got: Type.String() }),
  ),
});

function commandOutput(details: BuildDetails, summary: string): Static<typeof outputSchema> {
  return {
    status: details.status,
    summary,
    outputs: details.outputs,
    planned: details.builds.filter(({ status }) => status === "planned").map(({ drv }) => drv),
    failed: details.builds
      .filter(({ status }) => status === "failed")
      .map(({ drv, name, phase, logFile }) => ({ drv, name, phase, logFile })),
    hashMismatches: details.hashMismatches,
  };
}

/** What nix_build and nix_check differ in; both run their command with live progress or as a job. */
export interface CommandTool<T extends TObject> {
  name: string;
  label: string;
  description: string;
  promptSnippet: string;
  promptGuidelines?: string[];
  /** The command's own parameters; `background` is added here. */
  parameters: T;
  command(params: Static<T>): BuildCommand;
}

export function registerCommandTool<T extends TObject>(
  pi: ExtensionAPI,
  tool: CommandTool<T>,
  progress: LiveSink,
  jobs: JobManager,
  sessionDrvs?: SessionDrvTracker,
  runs?: SessionRuns,
): void {
  const { parameters, command, ...metadata } = tool;
  pi.registerTool({
    ...metadata,
    parameters: Type.Object({ ...parameters.properties, ...backgroundParameters }),
    annotations: { destructiveHint: false },
    outputSchema,

    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const nixCommand = command(params as Static<T>);
      if ((params as BackgroundParams).background) {
        const job = await jobs.start(nixCommand, ctx);
        const text = [
          `Started ${job.id} in the background: ${job.run.live.command}`,
          ...watchLines(job),
          "Keep working; you will be notified. nix_jobs can wait for, watch, or stop it.",
        ].join("\n");
        return {
          content: [{ type: "text", text }],
          details: undefined,
          structuredContent: { ...commandOutput(job.run.live.details(), text), job: job.id },
        };
      }
      const run = await startCommand(nixCommand, {
        cwd: ctx.cwd,
        signal,
        sessionDrvs,
        runs,
        onTick: (details) => {
          if (ctx.hasUI) progress.update(ctx.ui, toolCallId, run.live);
          onUpdate?.({ content: [{ type: "text", text: progressLine(details) }], details });
        },
      });
      try {
        const { details, text, isError } = await run.finished;
        return {
          content: [{ type: "text", text }],
          details,
          structuredContent: commandOutput(details, text),
          isError,
        };
      } finally {
        progress.remove(toolCallId);
      }
    },

    renderCall(args, theme) {
      return renderCommandCall(tool.name, command, args as Static<T>, theme);
    },

    renderResult(result, { expanded }, theme) {
      const details = result.details as BuildDetails | undefined;
      if (!details) {
        const text = result.content.find((part) => part.type === "text");
        return new Text(text?.type === "text" ? text.text : "", 0, 0);
      }
      return renderBuild(details, { expanded, now: Date.now() }, theme);
    },
  });
}

export function renderCommandCall<T>(
  fallbackTitle: string,
  resolve: (args: T) => Pick<BuildCommand, "title" | "shownArgs">,
  args: T,
  theme: Theme,
): Component {
  let title = fallbackTitle;
  let shown: string[] = [];
  try {
    ({ title, shownArgs: shown } = resolve(args));
  } catch {
    // Invalid argument combinations are reported by execute().
  }
  return new Text(
    `${theme.fg("toolTitle", theme.bold(title))} ${singleLine(shown.join(" "))}`,
    0,
    0,
  );
}
