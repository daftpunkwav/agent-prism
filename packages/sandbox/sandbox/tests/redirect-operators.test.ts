/**
 * @file redirect-operator tests
 * @description Locks clobber (`>|`) and fd-duplication (`>&`) redirect parsing so
 *              write targets stay attached to the segment under known-safe review.
 */

import { describe, expect, it } from "vitest";
import { isKnownSafeCommand, parseShellCommand } from "../src/index.js";

describe("redirect operator parsing", () => {
  it("keeps the target of >| and >& on the writing segment", () => {
    const clobber = parseShellCommand("echo hi >| cat", "linux");
    expect(clobber).toEqual([
      {
        words: [
          { text: "echo", quoted: false },
          { text: "hi", quoted: false },
        ],
        redirects: [{ op: ">", target: { text: "cat", quoted: false } }],
      },
    ]);
    const dup = parseShellCommand("echo hi >& cat", "linux");
    expect(dup).toEqual([
      {
        words: [
          { text: "echo", quoted: false },
          { text: "hi", quoted: false },
        ],
        redirects: [{ op: ">", target: { text: "cat", quoted: false } }],
      },
    ]);
  });

  it("does not classify a redirect to a non-safe target as known-safe", () => {
    expect(isKnownSafeCommand("echo hi >| cat", "linux")).toBe(false);
    expect(isKnownSafeCommand("echo hi >| /tmp/out.txt", "linux")).toBe(false);
    expect(isKnownSafeCommand("echo hi >& cat", "linux")).toBe(false);
    expect(isKnownSafeCommand("cat >| out.txt", "linux")).toBe(false);
  });

  it("still accepts redirects to the safe targets and rejects background operators", () => {
    expect(isKnownSafeCommand("echo hi > /dev/null", "linux")).toBe(true);
    expect(isKnownSafeCommand("cat < README.md", "linux")).toBe(true);
    expect(isKnownSafeCommand("echo hi > /tmp/out.txt", "linux")).toBe(false);
  });
});
