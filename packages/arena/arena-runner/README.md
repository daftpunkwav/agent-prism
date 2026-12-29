# `@agentprism/arena-runner`

Parallel multi-column execution: `ArenaRunner` (breaker/semaphore/event-channel orchestration); the column-factory port lives in contracts as `ColumnRuntimeFactory`. A run accepts either per-axis routing or named whole-agent candidates (complete `PipelineConfig` snapshots labelled by candidate id).

## Dependencies

- Runtime: `contracts / runtime / agent / tool-mcp`, plus `arena-dimensions` types.
