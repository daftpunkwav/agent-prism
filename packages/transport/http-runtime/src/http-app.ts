/**
 * @file http-app
 * @description HTTP transport shell: middleware, health checks, error mapping.
 *
 * Responsibilities:
 * - Keep middleware and health checks; expose the composed-app shell
 * - Map application and builder errors onto JSON responses
 *
 * Domain routes live in the route-* leaves and are mounted by the composition
 * root (apps/server); this shell never imports them (no runtime cycle).
 *
 * Protocol only: never listens on ports, creates drivers, or reads storage —
 * port ownership belongs to apps/server (owns listen/serve).
 */

import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import type { Clock, McpServerConfigView } from "@agentprism/contracts";
import { isLoopbackHost, sanitizeErrorMessage } from "@agentprism/contracts";
import { buildCorsOriginList, type RuntimeKnobFieldMeta, type RuntimeKnobs, type Settings } from "@agentprism/config";
import { AppError, type ArenaLogsService, type ArenaService, type MatrixService, type ProviderService, type ProjectStore, type SelectionService, type SessionService, type ThreadService, type WorkspaceFileService } from "@agentprism/application";
import { BuilderError, type BuilderService } from "@agentprism/builder-service";
import { assertBodySize, type HttpApp } from "./route-plumbing.js";

/** Live runtime-knob controller backing the settings/knobs routes (composition root provides). */
export interface RuntimeKnobsController {
  current(): RuntimeKnobs;
  /** Field metadata (group/kind/range/options/defaults) for settings UI rendering. */
  fields(): readonly RuntimeKnobFieldMeta[];
  update(raw: unknown): Promise<RuntimeKnobs>;
}

/** Skill management controller backing the settings/skills routes (composition root provides). */
export interface SkillsController {
  list(): Array<{ name: string; description: string; source: string; enabled: boolean }>;
  create(input: { name: string; description: string; body: string }): { name: string };
  update(name: string, patch: { description?: string; body?: string }): { name: string };
  remove(name: string): void;
  setEnabled(name: string, enabled: boolean): void;
}

/** Managed MCP server list controller backing the settings/mcp routes. */
export interface McpController {
  list(): ReadonlyArray<McpServerConfigView>;
  /** Full-list replace; throws the contracts-sourced McpStoreError on invalid input. */
  replace(input: unknown): ReadonlyArray<McpServerConfigView>;
}

/** Memory store status snapshot + maintenance action. */
export interface MemoryStatusController {
  status(): { episodicCount: number; semanticCount: number; episodicPath: string; semanticPath: string };
  /**
   * Clears both stores. Async because clearing persists: the route awaits it, so a
   * failed write surfaces as a 5xx instead of an unhandled rejection that would take
   * the server (and every running arena column) down.
   */
  clear(): Promise<void>;
}

export interface HttpApplicationDeps {
  settings: Settings;
  arena: ArenaService;
  /** Read side of the per-run column observability logs (events + LLM wire). */
  arenaLogs: ArenaLogsService;
  matrix: MatrixService;
  /** Business-fit selection use case; absent = selection routes not registered. */
  selection?: SelectionService;
  providers: ProviderService;
  workspaces: WorkspaceFileService;
  projects: ProjectStore;
  builder: BuilderService;
  sessions: SessionService;
  threads: ThreadService;
  clock: Clock;
  /** Runtime knob controller (absent = knobs routes not registered). */
  runtimeKnobs?: RuntimeKnobsController;
  /** Memory status controller (absent = memory routes not registered). */
  memoryStatus?: MemoryStatusController;
  /** Skill management controller (absent = skills routes not registered). */
  skills?: SkillsController;
  /** Managed MCP server list controller (absent = mcp routes not registered). */
  mcp?: McpController;
}

/**
 * Constant-time token comparison: timingSafeEqual over the raw UTF-8 bytes, so
 * the request-boundary check does not leak token content through an early-exit
 * string compare (the server may be exposed on the LAN). A length mismatch
 * burns the same one-buffer comparison work before failing, keeping the two
 * branches indistinguishable by timing.
 */
function tokensMatch(presented: string, expected: string): boolean {
  const presentedBytes = Buffer.from(presented, "utf-8");
  const expectedBytes = Buffer.from(expected, "utf-8");
  if (presentedBytes.length !== expectedBytes.length) {
    timingSafeEqual(expectedBytes, expectedBytes);
    return false;
  }
  return timingSafeEqual(presentedBytes, expectedBytes);
}

/**
 * Methods that can change server state. Browsers attach an Origin header to
 * cross-site requests of every one of these — including the "simple" requests
 * that skip CORS preflight.
 */
const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Cross-site state-change guard: the CORS allowlist alone cannot stop another
 * website from SENDING a state-changing request to this API — "simple" requests
 * (e.g. Content-Type: text/plain) skip the preflight, the browser executes them,
 * and only the response is withheld from the attacker's page. A malicious page
 * could therefore drive the loopback listener (unauthenticated under the default
 * empty API_TOKEN) into runs, config writes, or MCP-list changes. Browsers always
 * attach Origin to such requests, so a state-changing request carrying a
 * non-allowlisted Origin is rejected outright. Origin-less requests (curl,
 * server-to-server) and allowlisted frontend origins pass unchanged; reading
 * (GET/HEAD) stays open and keeps leaning on the CORS response filter.
 */
function crossSiteGuard(allowedOrigins: string[]): MiddlewareHandler {
  const allowed = new Set(allowedOrigins);
  return async (c, next) => {
    if (!STATE_CHANGING_METHODS.has(c.req.method.toUpperCase())) {
      await next();
      return;
    }
    const origin = c.req.header("Origin");
    if (origin === undefined || origin === "" || allowed.has(origin)) {
      await next();
      return;
    }
    return c.json({ detail: "Forbidden: cross-origin request" }, 403);
  };
}

/** API token auth: /api/health and /health are exempt. */
function apiTokenMiddleware(token: string): MiddlewareHandler {
  return async (c, next) => {
    if (token.length === 0) return next();
    const path = new URL(c.req.url).pathname;
    if (path === "/api/health" || path === "/health") return next();
    const authorization = c.req.header("Authorization") ?? "";
    const headerToken = c.req.header("X-API-Token") ?? "";
    const bearerMatch = /^bearer\s+(.+)$/i.exec(authorization);
    const presented = bearerMatch?.[1]?.trim() ?? "";
    if (tokensMatch(presented, token) || tokensMatch(headerToken, token)) return next();
    return c.json({ detail: "Unauthorized: a valid API Token is required" }, 401);
  };
}

/**
 * DNS-rebinding guard for the loopback-default deployment. The cross-site guard
 * above covers state-changing methods (their foreign Origin header is visible),
 * but plain reads stay open — and a page that rebinds its own hostname to the
 * loopback address becomes same-origin with this listener and could read
 * sessions, workspace files, and provider config. Browsers always send Host, so
 * while the server binds a loopback address, a non-allowlisted Host is the
 * rebinding signature and is rejected. Requests without a Host header pass
 * (HTTP/1.0-style and in-process test clients; a rebinding attack needs a
 * browser, which always sends Host). The allowlist shares the CORS single
 * source: an operator-declared frontend origin stays reachable through it, the
 * same CORS_ORIGINS remedy as every other browser-facing guard. A non-loopback
 * bind means the operator deliberately exposed named hosts, and the token gate
 * then applies anyway, so the guard is not registered there.
 */
function loopbackHostGuard(allowedOrigins: string[]): MiddlewareHandler {
  const allowedHosts = new Set<string>(["localhost", "127.0.0.1", "::1", "[::1]"]);
  for (const origin of allowedOrigins) {
    try {
      allowedHosts.add(new URL(origin).hostname.toLowerCase());
    } catch {
      // A malformed allowlist entry is loadSettings' contract, not a Host value.
    }
  }
  return async (c, next) => {
    const raw = c.req.header("host");
    if (raw === undefined || raw === "") return next();
    // URL delimiters are not part of a uri-host[:port] authority; URL parsing
    // would silently absorb them (a trailing /?x lands in the pathname) and a
    // delimiter in Host can change the URL the server constructs downstream.
    if (/[/?#]/.test(raw)) {
      return c.json({ detail: "Forbidden: host header is not allowed" }, 403);
    }
    // Parse through URL so a bracketed IPv6 or a port suffix normalize to the
    // bare hostname the allowlist check expects. The value must be nothing but
    // `uri-host[:port]`: URL components that a Host header cannot carry
    // (userinfo, a path) would otherwise be absorbed by the parse —
    // `attacker.example@localhost` would resolve to the allowlisted hostname.
    let parsed: URL;
    try {
      parsed = new URL(`http://${raw}`);
    } catch {
      return c.json({ detail: "Forbidden: host header is not allowed" }, 403);
    }
    if (parsed.username !== "" || parsed.password !== "" || parsed.pathname !== "/") {
      return c.json({ detail: "Forbidden: host header is not allowed" }, 403);
    }
    if (allowedHosts.has(parsed.hostname.toLowerCase())) return next();
    return c.json({ detail: "Forbidden: host header is not allowed" }, 403);
  };
}

/**
 * Builds the HTTP shell: protocol parsing, middleware, health checks, error
 * mapping, and event serialization only. Domain routes are mounted by the caller
 * (see route-* leaves); this file does not listen on ports, create drivers, or
 * read databases — port ownership belongs to apps/server (owns listen/serve).
 */
export function createHttpApplication(deps: HttpApplicationDeps): HttpApp {
  const { settings } = deps;
  const app = new Hono<{ Variables: { appSettings: Settings } }>();

  // DNS rebinding read guard: only meaningful on a loopback bind (see above).
  if (isLoopbackHost(settings.backendHost)) {
    app.use("*", loopbackHostGuard(buildCorsOriginList(settings.corsOrigins, settings.frontendPort)));
  }

  // CORS: allowlist + credentials. PATCH is a real route method (builder
  // composition hot-swap); leaving it out of the preflight response makes a
  // cross-origin frontend unable to send the request at all.
  app.use(
    "*",
    cors({
      origin: buildCorsOriginList(settings.corsOrigins, settings.frontendPort),
      credentials: true,
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type", "Authorization", "X-API-Token"],
    }),
  );

  // Cross-site state-change guard: shares the CORS allowlist single source
  // (same list, same CORS_ORIGINS remedy for a custom frontend origin).
  app.use("*", crossSiteGuard(buildCorsOriginList(settings.corsOrigins, settings.frontendPort)));
  // Request size precheck (Content-Length) + auth
  app.use("*", async (c, next) => {
    c.set("appSettings", settings);
    const contentLength = c.req.header("Content-Length");
    if (contentLength !== undefined) {
      const size = Number(contentLength);
      if (!Number.isFinite(size)) {
        return c.json({ detail: "Invalid Content-Length header" }, 400);
      }
      assertBodySize(size, settings);
    }
    await next();
  });
  app.use("*", apiTokenMiddleware(settings.apiToken));

  const health = (c: Context) => c.json({ status: "ok", service: "arena" });
  app.get("/api/health", health);
  app.get("/health", health);

  // ===== error mapping =====
  app.onError((error, c) => {
    if (error instanceof AppError) {
      return c.json({ detail: error.detail }, error.status as 400 | 401 | 404 | 409 | 413 | 422 | 500);
    }
    if (error instanceof BuilderError) {
      return c.json({ detail: error.detail }, error.status as 400 | 401 | 404 | 409 | 413 | 422 | 500);
    }
    return c.json({ detail: sanitizeErrorMessage(error) }, 500);
  });

  return app;
}
