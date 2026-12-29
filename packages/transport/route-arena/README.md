# `@agentprism/route-arena`

Arena domain routes: `registerArenaRoutes(app, deps)` mounts run-launch, column-query,
streaming-event, judging, matrix, and business-selection endpoints (selection routes
mount only when the use case is wired).

## Dependencies

- Runtime: `contracts / http-runtime` (services injected via `HttpApplicationDeps`), plus `hono` (SSE streaming).
