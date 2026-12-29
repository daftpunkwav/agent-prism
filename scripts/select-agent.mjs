/**
 * @file select-agent
 * @description One-command business-fit agent selection against a running server.
 *
 * Responsibilities:
 * - POST a selection spec (scenario + candidate agents) to /api/arena/selection/run
 * - Stream progress, print the ranking table, and optionally write JSON + Markdown reports
 *
 * Usage:
 *   node scripts/select-agent.mjs --spec examples/selection/support-reply.json \
 *     [--base http://localhost:8281] [--out selection-report.json] \
 *     [--md selection-report.md] [--timeout-ms 1800000]
 *
 * The spec is a SelectionRunRequest: either an inline `scenario` or a `scenario_id`
 * from GET /api/arena/selection/scenarios, plus `candidates`. Requires a configured
 * provider (runs spend real model calls).
 */

const DEFAULT_BASE = process.env["ARENA_BASE"] ?? "http://localhost:8281";

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1 || index + 1 >= process.argv.length) return fallback;
  return process.argv[index + 1] ?? fallback;
}

function formatNumber(value, digits = 3) {
  return value === null || value === undefined ? "n/a" : Number(value).toFixed(digits);
}

function renderMarkdown(report) {
  const lines = [
    "# Agent selection report",
    "",
    `- scenario: ${report.scenario.name} (${report.scenario.id || "inline"})`,
    `- recommendation: ${report.recommended_candidate_id ?? "none"}`,
    `- runner-up: ${report.runner_up_candidate_id ?? "none"}`,
    `- algorithm: ${report.algorithm_version}`,
    `- duration: ${Math.round((report.finished_at - report.started_at) / 1000)}s`,
    `- summary: ${report.summary}`,
    "",
    "| rank | candidate | eligible | composite | quality | pass rate | success rate | latency ms | tokens | cost USD | violations |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const candidate of report.candidates) {
    lines.push(
      `| ${candidate.rank ?? "-"} | ${candidate.name || candidate.candidate_id} | ${candidate.eligible ? "yes" : "no"} | ` +
        `${formatNumber(candidate.composite_score, 4)} | ${formatNumber(candidate.quality, 3)} | ` +
        `${formatNumber(candidate.pass_rate, 3)} | ${formatNumber(candidate.success_rate, 3)} | ` +
        `${formatNumber(candidate.mean_latency_ms, 0)} | ${formatNumber(candidate.mean_total_tokens, 0)} | ` +
        `${formatNumber(candidate.mean_cost_usd, 6)} | ${candidate.violations.join("; ") || "-"} |`,
    );
  }
  if (report.notes.length > 0) {
    lines.push("", "## Notes", "");
    for (const note of report.notes) lines.push(`- ${note}`);
  }
  lines.push("", "## Explanations", "");
  for (const candidate of report.candidates) {
    lines.push(`- **${candidate.candidate_id}**: ${candidate.explanation || "-"}`);
  }
  return lines.join("\n") + "\n";
}

async function main() {
  const specPath = argValue("--spec", "");
  if (specPath === "") throw new Error("--spec <file> is required");
  const base = argValue("--base", DEFAULT_BASE);
  const out = argValue("--out", "");
  const mdOut = argValue("--md", "");
  const timeoutMs = Number.parseInt(argValue("--timeout-ms", "1800000"), 10);

  const { readFile } = await import("node:fs/promises");
  const spec = JSON.parse(await readFile(specPath, "utf-8"));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let report = null;
  try {
    const res = await fetch(`${base}/api/arena/selection/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify(spec),
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      const text = await res.text();
      throw new Error(`selection failed: HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        for (const line of block.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "" || payload === "[DONE]") continue;
          const item = JSON.parse(payload);
          if (item.type === "selection_progress") {
            process.stdout.write(
              `[${item.status}] ${item.task_id} trial ${item.trial}${item.error ? ` (${item.error})` : ""}\n`,
            );
          } else if (item.type === "selection_report") {
            report = item.report;
          } else if (item.type === "error") {
            throw new Error(item.message ?? "selection stream error");
          }
        }
      }
    }
  } finally {
    clearTimeout(timer);
  }
  if (report === null) throw new Error("selection stream ended without a report");
  const markdown = renderMarkdown(report);
  process.stdout.write(markdown);
  if (out !== "") {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(out, JSON.stringify(report, null, 2) + "\n", "utf-8");
  }
  if (mdOut !== "") {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(mdOut, markdown, "utf-8");
  }
}

main().catch((error) => {
  console.error(`select-agent failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
