/**
 * @file cli-path
 * @description Locates the Claude Code CLI the SDK subprocess runs.
 *
 * Responsibilities:
 * - Honor the ARENA_CLAUDE_CODE_PATH override, failing fast when it is wrong
 * - Fall back to a globally installed Claude Code (npm prefix, pnpm global
 *   store, then PATH launchers), keeping Windows launchable
 *
 * The SDK resolves only its own bundled native binary (a per-platform optional
 * dependency this repo deliberately does not install: hundreds of MB, and the
 * download is unreliable) and has no PATH fallback, so the launcher is resolved
 * here. Returning undefined lets the SDK try its bundled binary before the run
 * fails with its own message.
 */

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { ConfigurationError } from "@agentprism/contracts";

/** Env var overriding CLI discovery (window: set it to the executable or cli.js path). */
export const CLAUDE_CODE_PATH_ENV = "ARENA_CLAUDE_CODE_PATH";

/** Relative locations of a globally installed Claude Code inside a package tree. */
const PACKAGE_CLI_CANDIDATES = [
  path.join("node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
  path.join("node_modules", "@anthropic-ai", "claude-code", "cli.js"),
];

/**
 * Launcher names accepted directly on PATH. Windows only runs real executables:
 * npm/pnpm launchers there are extensionless sh scripts or .cmd/.ps1 wrappers,
 * none of which the SDK's direct spawn can execute. Their package directories
 * are covered by the package-tree scans instead.
 */
const PATH_LAUNCHERS: Record<"win32" | "posix", readonly string[]> = {
  win32: ["claude.exe"],
  posix: ["claude.exe", "claude"],
};

/** Injectable platform/filesystem probes (tests do not touch a real install). */
export interface ClaudeCodePathOptions {
  platform?: NodeJS.Platform;
  readdir?: (directory: string) => string[];
}

function defaultReaddir(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch {
    // Missing/unreadable pnpm store dirs are not an error for discovery: the
    // remaining layouts and the SDK's own bundled-binary failure still apply.
    return [];
  }
}

/** Candidate pnpm global homes derived from PNPM_HOME, PATH entries and platform defaults. */
function pnpmGlobalHomes(
  env: NodeJS.ProcessEnv,
  pathEntries: readonly string[],
  platform: NodeJS.Platform,
): string[] {
  const homes = new Set<string>();
  const add = (value: string | undefined): void => {
    const trimmed = value?.trim() ?? "";
    if (trimmed !== "") homes.add(trimmed);
  };
  add(env["PNPM_HOME"]);
  for (const entry of pathEntries) {
    add(entry);
    // pnpm 10+ on Windows keeps shims in <home>/bin while packages live in
    // <home>/global/<major>/node_modules; both the bin dir and its parent can
    // therefore be the PNPM_HOME root.
    if (path.basename(entry).toLowerCase() === "bin") add(path.dirname(entry));
  }
  if (platform === "win32") {
    const localAppData = env["LOCALAPPDATA"];
    if (localAppData !== undefined && localAppData.trim() !== "") add(path.join(localAppData, "pnpm"));
  } else {
    const xdgData = env["XDG_DATA_HOME"];
    const home = env["HOME"];
    if (xdgData !== undefined && xdgData.trim() !== "") add(path.join(xdgData, "pnpm"));
    else if (home !== undefined && home.trim() !== "") add(path.join(home, ".local", "share", "pnpm"));
    if (platform === "darwin" && home !== undefined && home.trim() !== "") add(path.join(home, "Library", "pnpm"));
  }
  return [...homes];
}

/** Package-tree candidates under one pnpm global store root, newest layout first is unnecessary: all are scanned. */
function pnpmPackageCandidates(
  home: string,
  exists: (candidate: string) => boolean,
  readdir: (directory: string) => string[],
): string[] {
  const globalDir = path.join(home, "global");
  if (!exists(globalDir)) return [];
  const versions = readdir(globalDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  const out: string[] = [];
  for (const version of versions) {
    const prefix = path.join(globalDir, version);
    for (const candidate of PACKAGE_CLI_CANDIDATES) out.push(path.join(prefix, candidate));
  }
  return out;
}

/**
 * Resolves the Claude Code CLI path.
 *
 * @param env Environment to read (PATH + the override).
 * @param exists Existence probe (injected for tests).
 * @param options Platform and directory-listing probes (injected for tests).
 * @returns Absolute CLI path, or undefined when nothing is found.
 * @throws ConfigurationError when the override is set but does not exist.
 */
export function resolveClaudeCodePath(
  env: NodeJS.ProcessEnv = process.env,
  exists: (candidate: string) => boolean = existsSync,
  options: ClaudeCodePathOptions = {},
): string | undefined {
  const override = env[CLAUDE_CODE_PATH_ENV]?.trim();
  if (override !== undefined && override !== "") {
    if (!exists(override)) {
      throw new ConfigurationError(`${CLAUDE_CODE_PATH_ENV} points at a missing file: ${override}`);
    }
    return override;
  }
  const platform = options.platform ?? process.platform;
  const readdir = options.readdir ?? defaultReaddir;
  const entries = (env["PATH"] ?? "").split(path.delimiter).filter((entry) => entry !== "");
  // Global npm installs keep the real launcher inside node_modules; prefer it
  // over the .cmd/.ps1 shims, which cannot be spawned without a shell. The SDK
  // runs a JavaScript entry through node itself, so cli.js stays a candidate.
  for (const entry of entries) {
    for (const candidate of PACKAGE_CLI_CANDIDATES) {
      const full = path.join(entry, candidate);
      if (exists(full)) return full;
    }
  }
  // pnpm global installs keep packages outside the PATH bin directory, under
  // <pnpm home>/global/<major>/node_modules. Scan the package tree instead of
  // returning a shim the platform cannot execute.
  for (const home of pnpmGlobalHomes(env, entries, platform)) {
    for (const candidate of pnpmPackageCandidates(home, exists, readdir)) {
      if (exists(candidate)) return candidate;
    }
  }
  const launchers = platform === "win32" ? PATH_LAUNCHERS.win32 : PATH_LAUNCHERS.posix;
  for (const entry of entries) {
    for (const launcher of launchers) {
      const full = path.join(entry, launcher);
      if (exists(full)) return full;
    }
  }
  return undefined;
}
