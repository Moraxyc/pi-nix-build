import { Type } from "typebox";

/** `file`, `expr` and `attrs`: how `nix-build` and `nix-instantiate` select what to work on. */
export function legacySourceParameters() {
  return {
    file: Type.Optional(
      Type.String({ description: "Nix file (default ./default.nix with attrs)." }),
    ),
    expr: Type.Optional(Type.String({ description: "Nix expression (-E)." })),
    attrs: Type.Optional(Type.Array(Type.String(), { description: "Attr paths (-A)." })),
  };
}

export interface LegacySource {
  file?: string;
  expr?: string;
  attrs?: string[];
}

export function isLegacySource(params: LegacySource): boolean {
  return Boolean(params.file || params.expr || params.attrs?.length);
}

/** `-E expr` or the file, then one `-A` per attribute path. */
export function legacySourceArgs(params: LegacySource): string[] {
  if (params.file && params.expr) {
    throw new Error("Pass either file or expr, not both.");
  }
  const source = params.expr ? ["-E", params.expr] : params.file ? [params.file] : [];
  return [...source, ...(params.attrs ?? []).flatMap((attr) => ["-A", attr])];
}
