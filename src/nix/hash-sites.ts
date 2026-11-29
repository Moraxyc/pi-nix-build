import { execFile } from "node:child_process";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import type { HashMismatch } from "./state.ts";

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 20_000;
const MAX_SITES = 5;
/** Longer lines, such as one-line JSON locks, are shown as a window around the hash. */
const MAX_SHOWN_LINE = 200;
const WINDOW_CHARS = 60;

const NIX32_ALPHABET = "0123456789abcdfghijklmnpqrsvwxyz";
const SRI = /^(md5|sha1|sha256|sha512)-([A-Za-z0-9+/]+=*)$/;
/**
 * Placeholders Nix reports as an all-zero hash, besides the zero hash itself, with the attribute
 * path in front (`pkgs.lib.fakeHash`) so the replacement takes the whole expression.
 */
const FAKE_EXPR = /(?:[A-Za-z_][\w'-]*\.)*fake(?:Hash|Sha256|Sha512)\b/;
const EMPTY_HASH_ATTR = /(?:[A-Za-z]*[Hh]ash|sha256|sha512)\s*=\s*""/;
/** The same for `git grep -E`, which has no `(?:` or `\s`. */
const FAKE_ERE = "fake(Hash|Sha256|Sha512)";
const EMPTY_HASH_ATTR_ERE = '([A-Za-z]*[Hh]ash|sha256|sha512)[[:space:]]*=[[:space:]]*""';
/**
 * A placeholder only means something in a Nix expression; elsewhere, as in code or docs about
 * fake hashes, it is noise. A real hash can also sit in JSON or lock files, so it is searched for
 * everywhere.
 */
const NIX_FILES = "*.nix";

/** A place in the repository that holds the hash a fixed-output derivation specified. */
export interface HashSite {
  /** Path relative to the working directory. */
  file: string;
  line: number;
  old: string;
  new: string;
}

export interface HashSites {
  /** Repository searched, relative to the working directory. */
  repo: string;
  sites: HashSite[];
  /** Matches beyond the ones listed. */
  omitted: number;
}

/**
 * Finds where the repository around `cwd` writes each mismatch's specified hash, in SRI, nix32 or
 * hex form, or as a fake-hash placeholder, with the line rewritten to the hash Nix got. Undefined
 * outside a git repository; rejects when the search fails or times out.
 */
export async function findHashSites(
  mismatches: readonly HashMismatch[],
  cwd: string,
): Promise<Map<string, HashSites> | undefined> {
  const root = await gitRoot(cwd);
  if (!root) return undefined;
  const result = new Map<string, HashSites>();
  for (const mismatch of mismatches) {
    if (result.has(mismatch.specified)) continue;
    const forms = hashForms(mismatch.specified);
    const pathspec = forms.fake ? NIX_FILES : undefined;
    const hits = await grep(root, forms.literals, false, pathspec);
    if (forms.fake) {
      hits.push(...(await grep(root, [FAKE_ERE, EMPTY_HASH_ATTR_ERE], true, NIX_FILES)));
    }
    hits.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    const sites: HashSite[] = [];
    for (const [i, hit] of hits.entries()) {
      const previous = hits[i - 1];
      if (previous && previous.file === hit.file && previous.line === hit.line) continue;
      const fixed = rewrite(hit.text, forms, mismatch.got);
      if (!fixed) continue;
      sites.push({
        file: relative(cwd, join(root, hit.file)) || hit.file,
        line: hit.line,
        ...fixed,
      });
    }
    result.set(mismatch.specified, {
      repo: relative(cwd, root) || ".",
      sites: sites.slice(0, MAX_SITES),
      omitted: Math.max(0, sites.length - MAX_SITES),
    });
  }
  return result;
}

/** The ways a source file can write `hash`, longest first so a replacement takes the whole token. */
export function hashForms(hash: string): { literals: string[]; fake: boolean } {
  const sri = SRI.exec(hash);
  if (!sri) return { literals: [hash], fake: false };
  const [, algo, base64] = sri;
  const bytes = Buffer.from(base64, "base64");
  const nix32 = toNix32(bytes);
  const hex = bytes.toString("hex");
  const literals = [hash, `${algo}:${nix32}`, `${algo}:${hex}`, nix32, hex];
  const fake = bytes.every((byte) => byte === 0);
  // An all-zero nix32 hash is a prefix of the zero hex one.
  literals.sort((a, b) => b.length - a.length);
  return { literals, fake };
}

/** Nix's base-32 encoding, which reads the bytes from the end. */
export function toNix32(bytes: Uint8Array): string {
  const length = Math.ceil((bytes.length * 8) / 5);
  let out = "";
  for (let n = length - 1; n >= 0; n--) {
    const bit = n * 5;
    const i = Math.floor(bit / 8);
    const j = bit % 8;
    const c = (bytes[i] >> j) | (i + 1 < bytes.length ? bytes[i + 1] << (8 - j) : 0);
    out += NIX32_ALPHABET[c & 0x1f];
  }
  return out;
}

interface GrepHit {
  file: string;
  line: number;
  text: string;
}

async function gitRoot(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await run("git", ["rev-parse", "--show-toplevel"], { cwd });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function grep(
  root: string,
  patterns: string[],
  extended: boolean,
  pathspec?: string,
): Promise<GrepHit[]> {
  const args = ["grep", "-n", "-I", "--untracked", "--full-name", extended ? "-E" : "-F"];
  for (const pattern of patterns) args.push("-e", pattern);
  if (pathspec) args.push("--", pathspec);
  try {
    const { stdout } = await run("git", args, {
      cwd: root,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout.split("\n").flatMap((row) => {
      const match = /^(.+?):(\d+):(.*)$/.exec(row);
      return match ? [{ file: match[1], line: Number(match[2]), text: match[3] }] : [];
    });
  } catch (error) {
    // git grep exits with 1 when nothing matches. A timeout or other failure must not read as
    // "not found", so it propagates and the caller leaves the location out.
    if ((error as { code?: unknown }).code === 1) return [];
    throw error;
  }
}

/** The line with the first written form of the hash replaced by `got`. */
function rewrite(
  text: string,
  { literals, fake }: { literals: string[]; fake: boolean },
  got: string,
): { old: string; new: string } | undefined {
  let from = -1;
  let to = -1;
  let replacement = got;
  for (const literal of literals) {
    const at = text.indexOf(literal);
    if (at < 0) continue;
    from = at;
    to = at + literal.length;
    break;
  }
  const placeholder = fake && from < 0 ? FAKE_EXPR.exec(text) : null;
  if (placeholder) {
    from = placeholder.index;
    to = from + placeholder[0].length;
    // A placeholder is an expression; the hash replacing it needs quotes.
    replacement = `"${got}"`;
  }
  if (from < 0) {
    const empty = fake ? EMPTY_HASH_ATTR.exec(text) : null;
    if (!empty) return undefined;
    from = empty.index + empty[0].length - 1;
    to = from;
  }
  const fixed = text.slice(0, from) + replacement + text.slice(to);
  const trimmed = text.trimStart();
  if (trimmed.length <= MAX_SHOWN_LINE) {
    const indent = text.length - trimmed.length;
    return { old: trimmed.trimEnd(), new: fixed.slice(indent).trimEnd() };
  }
  const start = Math.max(0, from - WINDOW_CHARS);
  return {
    old: text.slice(start, to + WINDOW_CHARS),
    new: fixed.slice(start, from + replacement.length + WINDOW_CHARS),
  };
}
