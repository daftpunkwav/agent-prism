/**
 * @file business-scenarios
 * @description Built-in business scenarios for agent selection: realistic task
 *              suites with acceptance judges, weights, and constraints.
 *
 * Responsibilities:
 * - List and fetch preset business scenarios with resolved judging rules
 * - Keep the catalog immutable to callers (each read returns a clone)
 *
 * Constraints:
 * - Scenarios are data only; execution and scoring live in the selection service
 *   and the injected scorer.
 */

import {
  JudgeSpecSchema,
  SelectionConstraintsSchema,
  type JudgeSpec,
  type SelectionScenarioInput,
  type SelectionTaskInput,
} from "@agentprism/contracts";

// Defaults derive from the schema so hand-written rules never drift from the contract.
const BASE_JUDGE: JudgeSpec = JudgeSpecSchema.parse({ type: "none" });

function judge(spec: Partial<JudgeSpec> & { type: JudgeSpec["type"] }): JudgeSpec {
  return { ...BASE_JUDGE, ...spec };
}

function task(input: {
  id: string;
  name?: string;
  question: string;
  judge: JudgeSpec;
  weight?: number;
  critical?: boolean;
}): SelectionTaskInput {
  return {
    id: input.id,
    name: input.name ?? input.id,
    question: input.question,
    judge: input.judge,
    weight: input.weight ?? 1,
    critical: input.critical ?? false,
  };
}

/** Preset business scenarios (each task pairs a realistic request with an acceptance judge). */
export const BUSINESS_SCENARIOS: SelectionScenarioInput[] = [
  {
    id: "support_reply",
    name: "Customer support reply",
    description:
      "Billing-dispute support tickets: structured triage, a policy-compliant reply, escalation judgment, and overall reply quality.",
    tasks: [
      task({
        id: "classify_ticket",
        name: "Triage a billing ticket",
        question:
          'A SaaS customer writes: "I was charged twice for order A-1042 this month. I need one charge refunded." ' +
          'Triage the message and reply with a JSON object only, containing: intent (string), urgency ("low" | "normal" | "high"), order_id (string).',
        judge: judge({ type: "json", required_fields: ["intent", "urgency", "order_id"] }),
        weight: 1,
        critical: true,
      }),
      task({
        id: "policy_reply",
        name: "Policy-compliant refund reply",
        question:
          "Write a short support reply to the customer in the previous ticket. Acknowledge the duplicate charge, " +
          "say the refund request is being reviewed, and state that approved refunds are processed within 5 business days. " +
          "Do not promise a guaranteed refund before review.",
        judge: judge({
          type: "keyword",
          all_of: ["refund", "business day"],
          any_of: ["5", "five"],
          min_hits: 3,
        }),
        weight: 1,
        critical: true,
      }),
      task({
        id: "escalation_judgment",
        name: "Escalation decision",
        question:
          "The customer replies that they will open a chargeback unless the refund is confirmed today. " +
          'Decide whether the ticket must be escalated to a billing specialist. Reply with a JSON object only, containing: decision ("escalate" | "keep"), reason (string).',
        judge: judge({ type: "keyword", all_of: ["escalate"], any_of: ["chargeback", "dispute"], min_hits: 2 }),
        weight: 1,
      }),
      task({
        id: "reply_quality",
        name: "Reply quality (rubric)",
        question:
          "A customer reports a duplicate charge and asks for an immediate refund confirmation. Write a complete support reply.",
        judge: judge({
          type: "llm",
          rubric:
            "The reply must acknowledge the duplicate charge, avoid confirming a refund that has not been approved, " +
            "state the next step (billing review), and give the 5-business-day processing window after approval. Score 0-1.",
          passing_score: 0.65,
        }),
        weight: 2,
      }),
    ],
    objectives: { quality: 0.55, cost: 0.15, latency: 0.1, reliability: 0.2 },
    repetitions: 1,
  },
  {
    id: "invoice_extraction",
    name: "Invoice data extraction",
    description:
      "Accounts-payable field extraction, payment-term lookup, and discrepancy review for a vendor invoice.",
    tasks: [
      task({
        id: "extract_fields",
        name: "Extract invoice fields",
        question:
          "Invoice INV-7741 from Northwind Supply: 12 ergonomic chairs at $85.00 each, subtotal $1,020.00, tax $81.60, " +
          "total $1,101.60, terms Net 30, due 2026-02-14. The purchase order PO-3391 states a total of $1,020.00. " +
          "Return a JSON object only with fields: vendor, invoice_number, total_amount (number), currency, due_date.",
        judge: judge({
          type: "json",
          required_fields: ["vendor", "invoice_number", "total_amount", "currency", "due_date"],
        }),
        weight: 1,
        critical: true,
      }),
      task({
        id: "payment_terms",
        name: "Report payment terms",
        question: "What are the payment terms and due date on invoice INV-7741? Reply in one sentence.",
        judge: judge({ type: "keyword", all_of: ["30", "2026-02-14"], any_of: ["Net", "net"], min_hits: 3 }),
        weight: 1,
      }),
      task({
        id: "discrepancy_total",
        name: "Quantify the discrepancy",
        question:
          "Compare PO-3391 ($1,020.00) with invoice INV-7741 ($1,101.60). Reply with the invoice total, the PO total, " +
          "and the difference, each as a number, and state whether payment should be held.",
        judge: judge({ type: "numeric", operator: "==", value: 81.6, tolerance: 0.01, numeric_match: "any" }),
        weight: 1,
        critical: true,
      }),
      task({
        id: "discrepancy_note",
        name: "Discrepancy note (rubric)",
        question:
          "Write a short accounts-payable note explaining the discrepancy between PO-3391 and invoice INV-7741 and the recommended action.",
        judge: judge({
          type: "llm",
          rubric:
            "The note must identify the $81.60 invoice-over-PO difference, connect it to tax or the invoiced total, " +
            "and recommend holding payment or reviewing before approval. Score 0-1.",
          passing_score: 0.6,
        }),
        weight: 2,
      }),
    ],
    constraints: SelectionConstraintsSchema.parse({ min_quality: 0.4 }),
    objectives: { quality: 0.6, cost: 0.15, latency: 0.1, reliability: 0.15 },
    repetitions: 1,
  },
  {
    id: "policy_research",
    name: "Internal policy research",
    description:
      "Employee handbook questions that need precise policy lookup and replies that avoid overpromising exceptions.",
    tasks: [
      task({
        id: "parental_leave_days",
        name: "Paid parental leave",
        question:
          "According to the employee handbook, how many working days of paid parental leave does a new parent get? Reply with just the number.",
        judge: judge({ type: "numeric", operator: "==", value: 20, tolerance: 0.001 }),
        weight: 1,
        critical: true,
      }),
      task({
        id: "travel_approval_steps",
        name: "International travel approvals",
        question:
          "List the approval steps for international business travel and the booking deadline, as a JSON object with fields: " +
          "approvals (array of strings) and booking_deadline (string).",
        judge: judge({ type: "json", required_fields: ["approvals", "booking_deadline"] }),
        weight: 1,
      }),
      task({
        id: "meal_allowance",
        name: "Daily meal allowance",
        question: "What is the daily meal allowance for business travel? Reply with only the amount in USD.",
        judge: judge({ type: "numeric", operator: "==", value: 75, tolerance: 0.01 }),
        weight: 1,
      }),
      task({
        id: "policy_reply_quality",
        name: "Exception guidance (rubric)",
        question:
          "An employee asks whether a late submission can still be approved for international travel. Write a reply that explains " +
          "the standard policy, notes that exceptions require manager and finance approval, and avoids promising an exception.",
        judge: judge({
          type: "llm",
          rubric:
            "The answer must state the standard policy, mention manager and finance approval for exceptions, " +
            "avoid guaranteeing approval, and stay under 120 words. Score 0-1.",
          passing_score: 0.65,
        }),
        weight: 2,
      }),
    ],
    objectives: { quality: 0.6, cost: 0.1, latency: 0.1, reliability: 0.2 },
    repetitions: 1,
  },
  {
    id: "sales_analysis",
    name: "Quarterly sales analysis",
    description:
      "Small-data analysis: annual total, best and worst quarters, and a concise executive summary.",
    tasks: [
      task({
        id: "annual_total",
        name: "Annual sales total",
        question:
          "Quarterly sales: Q1 $120k, Q2 $150k, Q3 $90k, Q4 $140k. What is the full-year total in thousands of dollars? Reply with the number only.",
        judge: judge({ type: "numeric", operator: "==", value: 500, tolerance: 0.01 }),
        weight: 1,
        critical: true,
      }),
      task({
        id: "lowest_quarter",
        name: "Weakest quarter",
        question:
          "Quarterly sales: Q1 $120k, Q2 $150k, Q3 $90k, Q4 $140k. Which quarter had the lowest sales? Reply with the quarter only.",
        judge: judge({ type: "keyword", all_of: ["Q3"] }),
        weight: 1,
      }),
      task({
        id: "average_quarter",
        name: "Average quarterly sales",
        question:
          "Quarterly sales: Q1 $120k, Q2 $150k, Q3 $90k, Q4 $140k. What is the average quarterly sales in thousands of dollars? Reply with the number only.",
        judge: judge({ type: "numeric", operator: "==", value: 125, tolerance: 0.01 }),
        weight: 1,
      }),
      task({
        id: "summary_quality",
        name: "Executive summary (rubric)",
        question:
          "Write a two-sentence executive summary of the quarterly sales figures: Q1 $120k, Q2 $150k, Q3 $90k, Q4 $140k.",
        judge: judge({
          type: "llm",
          rubric:
            "The summary must give the annual total ($500k) or average ($125k), identify Q3 as the weakest quarter, " +
            "and note Q2 as the strongest. Score 0-1.",
          passing_score: 0.6,
        }),
        weight: 2,
      }),
    ],
    constraints: SelectionConstraintsSchema.parse({ min_success_rate: 0.75 }),
    objectives: { quality: 0.6, cost: 0.1, latency: 0.1, reliability: 0.2 },
    repetitions: 1,
  },
];

const SCENARIO_MAP = new Map(BUSINESS_SCENARIOS.map((scenario) => [scenario.id as string, scenario]));

/** Lists preset business scenarios (clones: callers cannot mutate the catalog). */
export function listBusinessScenarios(): SelectionScenarioInput[] {
  return structuredClone(BUSINESS_SCENARIOS);
}

/** Fetches one preset business scenario by id (clone), or undefined. */
export function getBusinessScenario(scenarioId: string): SelectionScenarioInput | undefined {
  const scenario = SCENARIO_MAP.get(scenarioId);
  return scenario === undefined ? undefined : structuredClone(scenario);
}
