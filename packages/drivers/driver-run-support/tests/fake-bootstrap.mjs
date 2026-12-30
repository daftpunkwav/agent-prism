// Fake bootstrap: replays protocol scenarios for the child-bridge tests.
// Usage: node fake-bootstrap.mjs '{"scenario":"happy", ...overrides}'
// The start handshake arrives on stdin but scenarios ignore it; the happy
// scenario issues one llm request and one tool request, then finishes after
// the host's tool_result line arrives.

import { createInterface } from "node:readline";

const scenario = JSON.parse(process.argv[2] ?? "{}").scenario ?? "happy";
const emit = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);

if (scenario === "happy") {
  emit({ type: "llm_request", id: "llm-1", messages: [{ role: "user", content: "q?" }] });
  emit({ type: "tool_request", id: "tool-1", name: "read", args: "{}" });
  emit({ type: "event", kind: "phase", speaker: "system", content: "phase-1" });
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.type === "tool_result" && message.ok) {
      emit({ type: "event", kind: "assistant", speaker: "coder", content: `assistant-1:${message.result}` });
      emit({ type: "final", answer: "bridge answer" });
      // The readline interface holds stdin open; a real bootstrap exits when
      // main returns, so mirror that explicitly.
      process.exit(0);
    }
  });
} else if (scenario === "error") {
  emit({ type: "error", message: "framework exploded" });
} else if (scenario === "junk") {
  // Valid-JSON lines that are not protocol messages (the bare `null` used to
  // crash the host): all of them must be dropped, the final must still land.
  process.stdout.write("plain framework print noise\n");
  process.stdout.write("null\n");
  process.stdout.write("\"just a string\"\n");
  process.stdout.write("[1, 2, 3]\n");
  emit({ type: "final", answer: "bridge answer" });
} else if (scenario === "large-final") {
  // One legitimate protocol line larger than the old 1 MiB tail-trim cap: the
  // full answer must survive intact.
  emit({ type: "final", answer: "x".repeat(2_000_000) });
} else if (scenario === "oversized") {
  const bytes = Number(JSON.parse(process.argv[2] ?? "{}").bytes ?? 8192);
  // An oversized line followed by a final: the over-limit line must fail the
  // session instead of being treated as noise, and the final must not rescue it.
  emit({ type: "event", kind: "phase", speaker: "system", content: "y".repeat(bytes) });
  emit({ type: "final", answer: "must not be reported" });
  // Wait for the host kill instead of exiting on our own.
  setInterval(() => {}, 1_000);
} else if (scenario === "llm-once") {
  // One llm request; the child reports any response and finishes, so an empty
  // completion written by the host would surface as a successful run.
  emit({ type: "llm_request", id: "llm-1", messages: [{ role: "user", content: "q?" }] });
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.type === "llm_response") {
      emit({ type: "event", kind: "assistant", speaker: "coder", content: `completion:${message.content}` });
      emit({ type: "final", answer: "bridge answer" });
      process.exit(0);
    }
  });
} else if (scenario === "final-then-llm") {
  // Writes the final answer first and only then issues an llm request: a host
  // handler failure after the final must still fail the session.
  emit({ type: "final", answer: "bridge answer" });
  emit({ type: "llm_request", id: "llm-1", messages: [{ role: "user", content: "q?" }] });
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    try {
      if (JSON.parse(line).type === "llm_response") process.exit(0);
    } catch {
      // Ignore malformed host lines in this fixture.
    }
  });
} else if (scenario === "hang") {
  // One llm request, then nothing: the host's abort/kill is the only way out,
  // and the late llm_response write lands on the dead child's stdin. The
  // interval holds the process open until the kill arrives.
  emit({ type: "llm_request", id: "llm-1", messages: [{ role: "user", content: "q?" }] });
  setInterval(() => {}, 1_000);
} else if (scenario === "final-then-hang") {
  // Writes the final answer but never exits: the host's abort must win the
  // settlement race — a cancelled session reports the abort, not the answer.
  emit({ type: "final", answer: "bridge answer" });
  setInterval(() => {}, 1_000);
} else if (scenario === "env") {
  // Reports the child's effective environment to lock the secret-stripping and
  // UTF-8 defaults without spawning an ad-hoc interpreter script.
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.type === "start") {
      emit({
        type: "final",
        answer: [
          process.env.OPENAI_API_KEY ?? "absent",
          process.env.PYTHONUTF8 ?? "unset",
          process.env.PYTHONIOENCODING ?? "unset",
        ].join("|"),
      });
      process.exit(0);
    }
  });
}
// scenario "silent": exit with no protocol lines at all.
