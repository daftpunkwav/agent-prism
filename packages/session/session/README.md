# `@agentprism/session`

The `SessionStore` port lives in `contracts`, following `ToolRegistry` and `DriverLookup`. This leaf provides `InMemorySessionStore`, which applies the same validation as the file backend and suits tests and throwaway ledgers, plus the caps for title, entries, and session count that the file backend references from the same source. Appends are serialized per session (the blob spill awaits, so concurrent appends would otherwise claim one seq), matching the durable backends. Records carry an opaque `owner` stamped at creation (an omitted owner stamps the new id); `list` filters by exact owner, and legacy rows load as unowned.

## Dependencies

- Runtime: `contracts` only.
