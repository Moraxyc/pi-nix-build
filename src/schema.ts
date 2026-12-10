import { Type } from "typebox";

export const envParameter = Type.Optional(
  Type.Array(Type.String(), {
    description:
      'Env vars as NAME=value (e.g. ["NIXPKGS_ALLOW_UNFREE=1"]); flake commands get --impure.',
  }),
);

/** `{ type: "string", enum }`: providers such as Google reject the `anyOf` of a literal union. */
export function StringEnum<const T extends readonly string[]>(
  values: T,
  options: { description?: string } = {},
) {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}
