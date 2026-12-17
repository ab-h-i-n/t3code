/**
 * Moves a thread's linked Linear issues to In Progress when work starts, to Done when the thread
 * settles, and back when it unsettles. A team without a matching status is skipped.
 * @module issue/LinearStatusSync
 */
import type { IssueState, ThreadId, ThreadIssueLink } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as IssueService from "./IssueService.ts";

type Target = "started" | "done";

// A link made right after the first run, as the todos card does, is caught on the link event.
const FRESH_LINK_MS = 2 * 60 * 1_000;

const IN_PROGRESS = [/^in progress$/i, /progress|started|doing|working/i];

/** The status a team uses for the target, by Linear's default names first. */
export function pickState(states: ReadonlyArray<IssueState>, target: Target): IssueState | null {
  if (target === "started") {
    for (const pattern of IN_PROGRESS) {
      const match = states.find((state) => state.category === "open" && pattern.test(state.name));
      if (match) return match;
    }
    return null;
  }
  return (
    states.find((state) => state.category === "closed" && /^done$/i.test(state.name)) ??
    states.find((state) => state.category === "closed" && state.closeReason === "completed") ??
    null
  );
}

/** Whether an issue in `current` should move for `target`; a move never skips past done. */
export function shouldMove(
  current: IssueState,
  next: IssueState,
  target: Target,
  reason: "run" | "settled" | "unsettled",
): boolean {
  if (current.name === next.name) return false;
  if (target === "done") return current.category === "open";
  // New work reopens nothing; only unsettling takes back a Done this sync set.
  return reason === "unsettled"
    ? current.category === "open" || current.closeReason === "completed"
    : current.category === "open";
}

const backoff = Schedule.exponential("5 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(10))),
  ),
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const issues = yield* IssueService.IssueService;

    const move = Effect.fn("LinearStatusSync.move")(function* (
      link: ThreadIssueLink,
      target: Target,
      reason: "run" | "settled" | "unsettled",
    ) {
      const ref = {
        projectId: link.projectId,
        tracker: link.tracker,
        host: link.host,
        scope: link.scope,
        key: link.key,
      };
      const detail = yield* issues.detail({ ...ref, refresh: true });
      if (!detail.writable || !detail.viewerPermissions.setState) return;
      const next = pickState(detail.states, target);
      if (next === null || !shouldMove(detail.state, next, target, reason)) return;
      yield* issues.setState({ ...ref, state: next.name });
      yield* Effect.logInfo("linear status synced", {
        issue: link.displayKey,
        from: detail.state.name,
        to: next.name,
        reason,
      });
    });

    const sync = (
      threadId: ThreadId,
      links: ReadonlyArray<ThreadIssueLink> | undefined,
      target: Target,
      reason: "run" | "settled" | "unsettled",
    ) =>
      Effect.forEach(
        (links ?? []).filter((link) => link.tracker === "linear"),
        (link) =>
          move(link, target, reason).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("linear status sync failed", {
                threadId,
                issue: link.displayKey,
                cause,
              }),
            ),
          ),
        { discard: true },
      );

    const handledLinks = new Set<string>();
    const freshLinks = (
      threadId: ThreadId,
      links: ReadonlyArray<ThreadIssueLink> | undefined,
      now: number,
    ) =>
      (links ?? []).filter((link) => {
        const id = `${threadId}:${link.scope}:${link.key}`;
        if (link.tracker !== "linear" || handledLinks.has(id)) return false;
        if (now - Date.parse(link.linkedAt) > FRESH_LINK_MS) return false;
        handledLinks.add(id);
        return true;
      });

    // Only events from now on: a restart does not replay old runs into status changes.
    const stream = Stream.unwrap(
      events.latestApplicationSequence.pipe(
        Effect.map((afterSequence) => events.streamApplicationEvents({ afterSequence })),
      ),
    ).pipe(
      // A failed subscription resubscribes from the current cursor.
      Stream.tapCause((cause) => Effect.logWarning("linear status sync stream failed", { cause })),
      Stream.retry(backoff),
      Stream.runForEach((stored) => {
        if (!("event" in stored)) return Effect.void;
        const event = stored.event;
        switch (event.type) {
          case "run.created":
            return projections.getThreadShell(event.payload.threadId).pipe(
              Effect.flatMap((shell) =>
                shell ? sync(shell.id, shell.issues, "started", "run") : Effect.void,
              ),
              Effect.ignoreCause,
            );
          case "thread.metadata-updated":
          case "thread.issue-synced": {
            const thread = event.payload;
            const settled =
              thread.settledOverride === "settled" ||
              (thread.settledAt !== null && thread.settledOverride !== "active");
            if (settled) return Effect.void;
            return Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) => {
                const links = freshLinks(thread.id, thread.issues, now);
                if (links.length === 0) return Effect.void;
                return projections
                  .getThreadShell(thread.id)
                  .pipe(
                    Effect.flatMap((shell) =>
                      shell?.latestRunId ? sync(thread.id, links, "started", "run") : Effect.void,
                    ),
                  );
              }),
              Effect.ignoreCause,
            );
          }
          case "thread.settled":
            return sync(event.payload.id, event.payload.issues, "done", "settled");
          case "thread.unsettled":
            return sync(event.payload.id, event.payload.issues, "started", "unsettled");
          default:
            return Effect.void;
        }
      }),
    );

    yield* forkParked(stream);
  }),
);
