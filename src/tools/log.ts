import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { TOOL_NAMES } from "../command.ts";
import { DEFAULT_LOG_LIMIT, MAX_CONTEXT_LINES, MAX_LOG_LIMIT, sessionLog } from "../logs.ts";
import type { SessionRuns } from "../runs.ts";

const parameters = Type.Object({
  drv: Type.Optional(
    Type.String({
      description:
        "Drv path, name, or unique substring from this session; or a store path/installable for `nix log`. Default: the latest failed derivation.",
    }),
  ),
  pattern: Type.Optional(
    Type.String({ description: "Return only matching lines (literal unless regex)." }),
  ),
  regex: Type.Optional(Type.Boolean({ description: "pattern is a regex." })),
  ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive pattern." })),
  context: Type.Optional(
    Type.Integer({
      minimum: 0,
      maximum: MAX_CONTEXT_LINES,
      description: "Context lines around matches (default 0).",
    }),
  ),
  offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-based start line." })),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_LOG_LIMIT,
      description: `Max lines or matches (default ${DEFAULT_LOG_LIMIT}; from the end without offset).`,
    }),
  ),
});

export function registerLogTool(pi: ExtensionAPI, runs: SessionRuns): void {
  pi.registerTool({
    name: TOOL_NAMES.log,
    label: "Nix Log",
    description:
      "Read a derivation's build log from this session's nix_build/nix_check/nix_eval runs (foreground or background), or from the store via `nix log`. Without offset, limit or pattern it returns the error excerpt; line numbers match across calls.",
    promptSnippet: "Read or search Nix build logs (error excerpt, line ranges, pattern search)",
    promptGuidelines: [
      "Use nix_log instead of `nix log`, or reading pi-nix-build log files, to dig into a failed derivation.",
    ],
    parameters,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const text = await sessionLog(runs.recent(), params, ctx.cwd);
      return { content: [{ type: "text", text }], details: undefined };
    },
  });
}
