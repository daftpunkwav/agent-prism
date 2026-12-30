/**
 * @file useArenaWorkspaceFocus
 * @description Workspace explorer choices and focus selection for the Arena page.
 *
 * Responsibilities:
 * - Derive the explorer's column-to-workspace choices from the live column list
 * - Keep a focused column selected across streamed updates, falling back to the first choice
 * - Expose the focus setter for the explorer's attribution select
 *
 * Streamed events produce a fresh column array on every update, so the fallback
 * dispatch is guarded by an equality check to avoid a render loop.
 */

"use client";

import { type Dispatch, type SetStateAction, useEffect, useMemo, useState } from "react";

/** Column fields the explorer needs; ColumnState is structurally assignable. */
interface WorkspaceFocusColumn {
  label: string;
  workspace?: string;
}

/** One explorer entry: the column label and the workspace it owns. */
interface WorkspaceFocusChoice {
  label: string;
  workspace: string;
}

/** Choices plus the selected focus label for one Arena execution. */
export interface ArenaWorkspaceFocus {
  workspaceChoices: WorkspaceFocusChoice[];
  workspaceFocusLabel: string | null;
  setWorkspaceFocusLabel: Dispatch<SetStateAction<string | null>>;
}

/** Derives explorer choices and maintains the focused column label. */
export function useArenaWorkspaceFocus(columns: readonly WorkspaceFocusColumn[]): ArenaWorkspaceFocus {
  const [workspaceFocusLabel, setWorkspaceFocusLabel] = useState<string | null>(null);
  const workspaceChoices = useMemo<WorkspaceFocusChoice[]>(
    () =>
      columns.flatMap((col) =>
        col.workspace ? [{ label: col.label, workspace: col.workspace }] : [],
      ),
    [columns],
  );

  useEffect(() => {
    if (workspaceFocusLabel && workspaceChoices.some((c) => c.label === workspaceFocusLabel)) return;
    // Dispatch only on an actual change: workspaceChoices is a fresh array on every
    // streamed event, and an unchanged setter call still counts toward React's
    // nested passive-update limit (and costs a render).
    const nextFocusLabel = workspaceChoices[0]?.label ?? null;
    if (nextFocusLabel === workspaceFocusLabel) return;
    setWorkspaceFocusLabel(nextFocusLabel);
  }, [workspaceChoices, workspaceFocusLabel]);

  return { workspaceChoices, workspaceFocusLabel, setWorkspaceFocusLabel };
}
