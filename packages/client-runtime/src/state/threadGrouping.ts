import {
  isListedThreadLineage,
  type OrchestrationV2AppThreadLineage,
  type OrchestrationV2DelegatedFrom,
} from "@t3tools/contracts/orchestrationV2";

import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

export type ThreadGroupSection = "pinned" | "active" | "working" | "snoozed" | "settled";

/** What a thread list row carries when it can nest under, or hold, other threads. */
export interface ThreadListGrouping {
  readonly depth?: number | undefined;
  readonly groupingParentKey?: string | undefined;
  readonly childCount?: number | undefined;
  readonly childWorkingCount?: number | undefined;
  readonly childAttentionCount?: number | undefined;
  readonly childrenExpanded?: boolean | undefined;
  readonly containsSelection?: boolean | undefined;
}

export function threadListGroupingIsEqual(
  previous: ThreadListGrouping,
  next: ThreadListGrouping,
): boolean {
  return (
    previous.depth === next.depth &&
    previous.groupingParentKey === next.groupingParentKey &&
    previous.childCount === next.childCount &&
    previous.childWorkingCount === next.childWorkingCount &&
    previous.childAttentionCount === next.childAttentionCount &&
    previous.childrenExpanded === next.childrenExpanded &&
    previous.containsSelection === next.containsSelection
  );
}

/** The section a thread would list in on its own, before its nested threads are considered. */
export function resolveThreadOwnSection(
  thread: EnvironmentThreadShell,
  input: {
    readonly now: string;
    readonly queuedThreadKeys?: ReadonlySet<string> | undefined;
    readonly workingShelfEnabled?: boolean | undefined;
    readonly isWorking?: ((thread: EnvironmentThreadShell) => boolean) | undefined;
  },
): ThreadGroupSection {
  if (effectiveSnoozed(thread, { now: input.now })) return "snoozed";
  if (
    thread.settledOverride === "settled" &&
    !input.queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`)
  )
    return "settled";
  if (thread.pinnedAt != null) return "pinned";
  return input.workingShelfEnabled && !thread.group && (input.isWorking ?? isThreadWorking)(thread)
    ? "working"
    : "active";
}

interface GroupableThread {
  readonly id: string;
  readonly environmentId: string;
  readonly projectId: string;
  readonly groupingParentThreadId?: string | null;
  readonly archivedAt: string | null;
  readonly deletedAt?: string | null;
  readonly settledOverride?: "settled" | "active" | null;
  readonly delegatedFrom?: OrchestrationV2DelegatedFrom | null | undefined;
  readonly lineage: OrchestrationV2AppThreadLineage;
}

function isThreadGroupingParent(
  thread: Pick<GroupableThread, "archivedAt" | "deletedAt" | "lineage" | "delegatedFrom">,
) {
  return (
    thread.archivedAt === null &&
    thread.deletedAt == null &&
    thread.delegatedFrom == null &&
    isListedThreadLineage(thread.lineage)
  );
}

export function buildThreadGrouping<T extends GroupableThread>(threads: readonly T[]) {
  const byKey = new Map(threads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread]));
  const parentByChild = new Map<string, string>();
  for (const [key, thread] of byKey) {
    if (thread.groupingParentThreadId == null) continue;
    const parentKey = `${thread.environmentId}:${thread.groupingParentThreadId}`;
    const parent = byKey.get(parentKey);
    if (
      parent !== undefined &&
      parentKey !== key &&
      parent.projectId === thread.projectId &&
      isThreadGroupingParent(parent)
    ) {
      parentByChild.set(key, parentKey);
    }
  }
  const visited = new Set<string>();
  for (const key of parentByChild.keys()) {
    const path = new Map<string, number>();
    let cursor: string | undefined = key;
    while (cursor !== undefined && !visited.has(cursor) && !path.has(cursor)) {
      path.set(cursor, path.size);
      cursor = parentByChild.get(cursor);
    }
    const cycleStart = cursor === undefined ? undefined : path.get(cursor);
    for (const [member, index] of path) {
      visited.add(member);
      if (cycleStart !== undefined && index >= cycleStart) parentByChild.delete(member);
    }
  }
  const roots: T[] = [];
  const childrenByParent = new Map<string, T[]>();
  for (const [key, thread] of byKey) {
    const parent = parentByChild.get(key);
    if (parent === undefined) roots.push(thread);
    else {
      const children = childrenByParent.get(parent);
      if (children) children.push(thread);
      else childrenByParent.set(parent, [thread]);
    }
  }
  return { roots, childrenByParent, parentByChild };
}

export function resolveThreadGroupSections<
  T extends GroupableThread &
    Pick<
      EnvironmentThreadShell,
      | "hasPendingApprovals"
      | "hasPendingUserInput"
      | "pendingSubagentRequest"
      | "pendingGuestMessageCount"
      | "hasActionableProposedPlan"
      | "interactionMode"
      | "latestRun"
      | "runtime"
    >,
>(
  grouping: ReturnType<typeof buildThreadGrouping<T>>,
  sections: ReadonlyMap<string, ThreadGroupSection>,
  workingShelfEnabled = true,
): ReadonlyMap<string, ThreadGroupSection> {
  const result = new Map(sections);
  type GroupState = { blocked: boolean; finished: boolean; working: boolean; active: boolean };
  const visit = (thread: T): GroupState => {
    const key = `${thread.environmentId}:${thread.id}`;
    const own = sections.get(key) ?? "active";
    const parked = own === "settled" || own === "snoozed";
    let working =
      own === "working" || (workingShelfEnabled && own === "pinned" && isThreadWorking(thread));
    let blocked =
      !parked &&
      Boolean(
        thread.hasPendingApprovals ||
        thread.hasPendingUserInput ||
        thread.pendingSubagentRequest ||
        (thread.pendingGuestMessageCount ?? 0) > 0 ||
        (!working && thread.hasActionableProposedPlan),
      );
    let finished = !parked && !working && Boolean(thread.latestRun?.completedAt);
    let active = own === "active" || own === "pinned";
    const children = grouping.childrenByParent.get(key) ?? [];
    for (const child of children) {
      const state = visit(child);
      blocked ||= state.blocked;
      finished ||= state.finished;
      working ||= state.working;
      active ||= state.active;
    }
    if (children.length > 0 && own !== "pinned") {
      // A finished member waits for review only once the rest of the group stops working.
      const review = blocked || (finished && !working);
      result.set(key, review ? "active" : working ? "working" : active ? "active" : own);
    }
    return { blocked, finished, working, active };
  };
  for (const root of grouping.roots) visit(root);
  return result;
}
