// @vitest-environment jsdom
/**
 * @file arena workspace focus tests
 * @description Locks workspace explorer choice derivation and focus fallback behavior.
 */

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useArenaWorkspaceFocus } from "../src/app/arena/useArenaWorkspaceFocus.js";

interface FocusColumn {
  label: string;
  workspace?: string;
}

afterEach(() => {
  cleanup();
});

function renderFocus(columns: FocusColumn[]) {
  return renderHook(
    ({ columns: current }: { columns: FocusColumn[] }) => useArenaWorkspaceFocus(current),
    { initialProps: { columns } },
  );
}

describe("useArenaWorkspaceFocus", () => {
  it("derives choices from columns that own a workspace and focuses the first", () => {
    const { result } = renderFocus([
      { label: "Native", workspace: "ws-native" },
      { label: "Pending" },
      { label: "LangChain", workspace: "ws-langchain" },
    ]);
    expect(result.current.workspaceChoices).toEqual([
      { label: "Native", workspace: "ws-native" },
      { label: "LangChain", workspace: "ws-langchain" },
    ]);
    expect(result.current.workspaceFocusLabel).toBe("Native");
  });

  it("keeps an explicit focus selection across streamed column updates", () => {
    const { result, rerender } = renderFocus([
      { label: "Native", workspace: "ws-native" },
      { label: "LangChain", workspace: "ws-langchain" },
    ]);
    act(() => {
      result.current.setWorkspaceFocusLabel("LangChain");
    });
    rerender({
      columns: [
        { label: "LangChain", workspace: "ws-langchain" },
        { label: "Native", workspace: "ws-native" },
      ],
    });
    expect(result.current.workspaceFocusLabel).toBe("LangChain");
  });

  it("falls back to the first remaining choice when the focused column disappears", () => {
    const { result, rerender } = renderFocus([
      { label: "Native", workspace: "ws-native" },
      { label: "LangChain", workspace: "ws-langchain" },
    ]);
    act(() => {
      result.current.setWorkspaceFocusLabel("LangChain");
    });
    rerender({ columns: [{ label: "Native", workspace: "ws-native" }] });
    expect(result.current.workspaceFocusLabel).toBe("Native");
  });

  it("clears the focus when no choice owns a workspace", () => {
    const { result, rerender } = renderFocus([{ label: "Native", workspace: "ws-native" }]);
    rerender({ columns: [{ label: "Pending" }] });
    expect(result.current.workspaceChoices).toEqual([]);
    expect(result.current.workspaceFocusLabel).toBeNull();
  });

  it("selects the first workspace when one appears after an empty start", () => {
    const { result, rerender } = renderFocus([]);
    expect(result.current.workspaceFocusLabel).toBeNull();
    rerender({ columns: [{ label: "Native", workspace: "ws-native" }] });
    expect(result.current.workspaceFocusLabel).toBe("Native");
  });
});
