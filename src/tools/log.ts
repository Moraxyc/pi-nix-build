import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { TOOL_NAMES } from "../command.ts";
import { DEFAULT_LOG_LIMIT, MAX_CONTEXT_LINES, MAX_LOG_LIMIT, sessionLog } from "../logs.ts";
import type { SessionRuns } from "../runs.ts";

const parameters = Type.Object({
  drv: Type.Optional(
    Type.String({
      description: "Session drv/name/substring, or store path/installable. Default: latest failed.",
    }),
  ),
  pattern: Type.Optional(Type.String({ description: "Filter lines (literal unless regex)." })),
  regex: Type.Optional(Type.Boolean()),
  ignoreCase: Type.Optional(Type.Boolean()),
  context: Type.Optional(
    Type.Integer({
      minimum: 0,
      maximum: MAX_CONTEXT_LINES,
      description: "Around match (default 0).",
    }),
  ),
  offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-based start line." })),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_LOG_LIMIT,
      description: `Default ${DEFAULT_LOG_LIMIT} (from end without offset).`,
    }),
  ),
});

export function registerLogTool(pi: ExtensionAPI, runs: SessionRuns): void {
  pi.registerTool({
    name: TOOL_NAMES.log,
    label: "Nix Log",
    description:
      "Read session or store build logs. No range/pattern returns the error excerpt; line numbers match across calls.",
    promptSnippet: "Read or search Nix build logs",
    parameters,
    annotations: { readOnlyHint: true },

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const text = await sessionLog(runs.recent(), params, ctx.cwd);
      return { content: [{ type: "text", text }], details: undefined };
    },
  });
}
