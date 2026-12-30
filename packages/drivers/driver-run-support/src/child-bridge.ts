/**
 * @file child-bridge
 * @description NDJSON child-process bridge engine: spawn, line framing, request
 *              correlation, and cancellation for the framework bootstrap bridge.
 *
 * Responsibilities:
 * - Spawn the bootstrap process and frame its stdout into protocol messages
 * - Answer the child's llm/tool requests through the injected host handlers
 * - Surface framework events through the onEvent callback
 * - Kill the child on abort, idle silence, oversized protocol lines, or host
 *   handler failure, and report that failure instead of a success
 *
 * The engine is transport-only: no framework knowledge and no event semantics.
 * Callers provide the handshake, the llm/tool handlers, and the event callback;
 * the promise settles when the child closes after writing `final` or `error`.
 */

import { spawn, type ChildProcess } from "node:child_process";
import type {
  BridgeStart,
  ChildToHost,
  HostToChild,
} from "./bridge-protocol.js";

/** Host-side handler signatures the child can invoke over the bridge. */
export interface ChildBridgeHandlers {
  /** Round-trips one framework LLM completion to the arena model. */
  llmComplete(request: Extract<ChildToHost, { type: "llm_request" }>): Promise<string>;
  /** Executes one arena tool call; a thrown error becomes an ok:false tool_result. */
  toolExecute(request: Extract<ChildToHost, { type: "tool_request" }>): Promise<string>;
}

export interface ChildBridgeOptions {
  command: string;
  args: string[];
  cwd: string;
  start: BridgeStart;
  handlers: ChildBridgeHandlers;
  signal?: AbortSignal;
  /** Called for every `event` message, in arrival order. */
  onEvent?: (event: Extract<ChildToHost, { type: "event" }>) => void;
  /**
   * Run-level watchdog: kill the child after this many milliseconds without any
   * inbound protocol message. Defaults to DEFAULT_BRIDGE_IDLE_TIMEOUT_MS, which
   * exceeds the bootstraps' 600 s request timeout; pass 0 or null to disable.
   */
  idleTimeoutMs?: number | null;
  /**
   * Maximum size of one inbound protocol line, in bytes. Larger lines fail the
   * session and kill the child instead of being trimmed into unparseable JSON.
   * Defaults to DEFAULT_BRIDGE_MAX_LINE_BYTES.
   */
  maxLineBytes?: number;
}

export type ChildBridgeOutcome =
  | { ok: true; answer: string }
  | { ok: false; message: string };

/**
 * Default ceiling for one inbound protocol line, in bytes. Legitimate lines
 * carry full transcripts, tool results, and answers, so the budget sits far
 * above the historical 1 MiB cap and is enforced per line as bytes arrive.
 */
export const DEFAULT_BRIDGE_MAX_LINE_BYTES = 16 * 1024 * 1024;

/**
 * Default idle budget before an unresponsive child is killed. Fifteen minutes
 * leaves headroom over the bootstraps' 600 s request timeout.
 */
export const DEFAULT_BRIDGE_IDLE_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Minimal environment allowlist for the interpreter child. The bridge protocol
 * carries model credentials on stdin only; inheriting the full host environment
 * would expose every provider key and unrelated secret to third-party framework
 * packages. Python's UTF-8 mode is forced so non-ASCII prompts survive the pipes
 * on Windows consoles whose default encoding is not UTF-8.
 */
const CHILD_ENV_ALLOWLIST = [
  "PATH",
  "Path",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "COMSPEC",
  "PATHEXT",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONUSERBASE",
  "VIRTUAL_ENV",
  "CONDA_PREFIX",
  "CONDA_DEFAULT_ENV",
  "ARENA_PYTHON",
  "ARENA_CREWAI_PROCESS",
  // Test fixture selector read only by the scripted fake bootstraps.
  "FAKE_SCENARIO",
];

function childProcessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env["PYTHONUTF8"] = "1";
  env["PYTHONIOENCODING"] = "utf-8";
  return env;
}

/**
 * Runs one bootstrap session to completion. Resolves with the final answer on
 * success, or a failure object when the child errored, exited without a final,
 * or the signal aborted (message carries the abort reason).
 */
export function runChildBridge(options: ChildBridgeOptions): Promise<ChildBridgeOutcome> {
  // A pre-aborted signal never fires the listener below, so the child would run
  // to completion and even report success. Fail before spawning anything.
  if (options.signal?.aborted === true) {
    const reason = options.signal.reason instanceof Error ? options.signal.reason.message : "aborted";
    return Promise.resolve({ ok: false, message: reason });
  }
  return new Promise((resolve) => {
    const child: ChildProcess = spawn(options.command, options.args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: childProcessEnv(),
      // The bootstrap is a plain interpreter invocation; a shell adds quoting
      // risk and nothing else.
      shell: false,
    });

    let finalAnswer: string | null = null;
    let errorMessage: string | null = null;
    let settled = false;
    let onAbort: (() => void) | null = null;

    const writeLine = (payload: HostToChild): void => {
      if (child.stdin?.writable) child.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    // A handler may still resolve after the child died (e.g. abort killed it
    // mid llm_request); writing to the dead child's stdin raises EPIPE, and an
    // unhandled 'error' event would take the server down. The write guard
    // above narrows but cannot close that race, so swallow the error — the
    // session outcome comes from the 'close' handler.
    child.stdin?.on("error", () => {});

    const finish = (outcome: ChildBridgeOutcome): void => {
      if (settled) return;
      settled = true;
      if (onAbort !== null) options.signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };

    const handleMessage = async (message: ChildToHost): Promise<void> => {
      switch (message.type) {
        case "llm_request": {
          let content: string;
          try {
            content = await options.handlers.llmComplete(message);
          } catch (error) {
            if (options.signal?.aborted === true) {
              // Cancellation is not a host failure: the abort listener already
              // recorded the abort reason and killed the child. Returning without
              // writing an empty completion keeps that reason intact.
              return;
            }
            // An empty completion would let the framework report a successful turn
            // that silently lost its model call. Fail loudly instead, carrying the
            // request id so the origin is traceable in the server log.
            const detail = error instanceof Error ? error.message : String(error);
            console.error(`[child-bridge] llmComplete handler failed for request ${message.id}: ${detail}`);
            failSession(`bootstrap llm request ${message.id} failed: ${detail}`);
            return;
          }
          writeLine({ type: "llm_response", id: message.id, content });
          return;
        }
        case "tool_request": {
          let ok = true;
          let result = "";
          try {
            result = await options.handlers.toolExecute(message);
          } catch (error) {
            ok = false;
            result = error instanceof Error ? error.message : String(error);
          }
          writeLine({ type: "tool_result", id: message.id, ok, result });
          return;
        }
        case "event":
          options.onEvent?.(message);
          return;
        case "final":
          finalAnswer = message.answer;
          return;
        case "error":
          errorMessage = message.message;
          return;
        default:
          return;
      }
    };

    /**
     * Parses and dispatches one newline-terminated stdout line. Non-JSON print
     * noise and valid-JSON non-protocol values are dropped; protocol messages
     * re-arm the idle watchdog and reach the async handler.
     */
    const dispatchLine = (raw: Buffer): void => {
      const line = raw.toString("utf8").trim();
      if (line === "") return;
      let message: ChildToHost;
      try {
        message = JSON.parse(line) as ChildToHost;
      } catch {
        return; // framework print noise on stdout is dropped, never parsed
      }
      // Valid-JSON non-protocol lines (a bare `null`, a scalar, an array) must
      // be dropped too: touching `.type` on null would throw inside the async
      // handler and surface as an unhandled rejection.
      if (typeof message !== "object" || message === null || typeof message.type !== "string") {
        return;
      }
      // A parsed protocol message is progress: re-arm the idle watchdog.
      armIdleTimer();
      // The handler is async (it awaits tool executes); an unawaited rejection
      // here would surface as an unhandled rejection and take the process down.
      // The llm/tool handlers catch their own failures, so this guard only sees
      // event-consumer crashes and bridge bugs — loud, never silent.
      void handleMessage(message).catch((error: unknown) => {
        console.warn(
          `[child-bridge] message handler failed for ${message.type}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    };

    const maxLineBytes =
      typeof options.maxLineBytes === "number" && Number.isFinite(options.maxLineBytes) && options.maxLineBytes > 0
        ? Math.trunc(options.maxLineBytes)
        : DEFAULT_BRIDGE_MAX_LINE_BYTES;
    // Partial line bytes carried across chunks. Frames are split on the newline
    // byte and only then decoded, so an incomplete line is never trimmed and a
    // multi-byte character split across chunks survives the concatenation.
    let pendingChunks: Buffer[] = [];
    let pendingBytes = 0;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (errorMessage !== null) return;
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(0x0a, offset);
        if (newline === -1) {
          const rest = chunk.subarray(offset);
          pendingBytes += rest.length;
          if (pendingBytes > maxLineBytes) {
            failSession(
              `bootstrap protocol line exceeded ${maxLineBytes} bytes (${pendingBytes} bytes buffered without a newline)`,
            );
            return;
          }
          // Copy out of the stream-owned chunk: it must not be retained by reference.
          pendingChunks.push(Buffer.from(rest));
          return;
        }
        const segment = chunk.subarray(offset, newline);
        const lineBytes = pendingBytes + segment.length;
        if (lineBytes > maxLineBytes) {
          failSession(
            `bootstrap protocol line exceeded ${maxLineBytes} bytes (${lineBytes} bytes before the newline)`,
          );
          return;
        }
        let line: Buffer;
        if (pendingChunks.length === 0) {
          line = Buffer.from(segment);
        } else {
          pendingChunks.push(Buffer.from(segment));
          line = Buffer.concat(pendingChunks, lineBytes);
        }
        pendingChunks = [];
        pendingBytes = 0;
        offset = newline + 1;
        dispatchLine(line);
        if (errorMessage !== null) return;
      }
    });

    let stderrTail = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-2000);
    });

    // The abort escape hatch's force-kill timer; cleared on the exit paths below so
    // a completed session does not leave a pending handle behind.
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;

    // Idle watchdog (see ChildBridgeOptions.idleTimeoutMs). Any inbound protocol
    // message counts as progress; a full budget of silence fails the session and
    // kills the child through the same kill + SIGKILL fallback as the abort path.
    const requestedIdleMs =
      options.idleTimeoutMs === undefined ? DEFAULT_BRIDGE_IDLE_TIMEOUT_MS : options.idleTimeoutMs;
    const idleBudgetMs =
      typeof requestedIdleMs === "number" && Number.isFinite(requestedIdleMs) && requestedIdleMs > 0
        ? Math.trunc(requestedIdleMs)
        : null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const clearIdleTimer = (): void => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const scheduleForceKill = (): void => {
      if (forceKillTimer !== null) clearTimeout(forceKillTimer);
      // Force-kill fallback; on Windows kill() is already terminal so this is a no-op there.
      forceKillTimer = setTimeout(() => child.kill("SIGKILL"), 3000);
      forceKillTimer.unref?.();
    };
    /**
     * Records a session failure and tears the child down. The first recorded
     * error wins; 'close' settles with it even if a final line already arrived.
     */
    const failSession = (message: string): void => {
      if (settled || errorMessage !== null) return;
      errorMessage = message;
      child.kill();
      scheduleForceKill();
    };
    const armIdleTimer = (): void => {
      if (idleBudgetMs === null) return;
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        idleTimer = null;
        failSession(`bootstrap idle timeout after ${idleBudgetMs}ms`);
      }, idleBudgetMs);
      idleTimer.unref?.();
    };

    child.on("close", () => {
      if (forceKillTimer !== null) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      clearIdleTimer();
      // A recorded failure (abort, idle timeout, oversized protocol line, spawn
      // failure, host handler failure) wins over a concurrently-arrived final: a
      // failed session must never be reported as a successful answer.
      if (errorMessage !== null) {
        finish({ ok: false, message: errorMessage });
        return;
      }
      if (finalAnswer !== null) {
        finish({ ok: true, answer: finalAnswer });
        return;
      }
      finish({
        ok: false,
        message: errorMessage ?? `bootstrap exited without a final answer${stderrTail !== "" ? `: ${stderrTail}` : ""}`,
      });
    });

    // A spawn failure (ENOENT on a probed interpreter, EMFILE under load) emits
    // 'error'; with no listener it would be raised as an uncaught exception and
    // take the server down. Record it as the failure — 'close' settles the
    // session on Node >= 20, and `settled` guards against a late duplicate.
    child.on("error", (error: Error) => {
      if (forceKillTimer !== null) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      clearIdleTimer();
      errorMessage = `failed to run bootstrap: ${error.message}`;
      finish({ ok: false, message: errorMessage });
    });

    onAbort = () => {
      errorMessage = options.signal?.reason instanceof Error ? options.signal.reason.message : "aborted";
      // The explicit abort supersedes the idle watchdog: one force-kill timer is enough.
      clearIdleTimer();
      child.kill();
      scheduleForceKill();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    armIdleTimer();
    writeLine(options.start);
  });
}
