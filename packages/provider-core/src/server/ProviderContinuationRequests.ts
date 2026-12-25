import { MessageId, ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { Quiescence } from "@t3tools/shared/Quiescence";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

export interface ProviderContinuationRequest {
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly driver: ProviderDriverKind;
  readonly detail: string | null;
  readonly notification?: OrchestrationV2Notification;
  readonly delegatedCompletion?: {
    readonly parentRunId: RunId;
    readonly generation: number;
    readonly messageId: MessageId;
  };
  /** Optional backoff before dispatching a retried delegated completion wake. */
  readonly delayMs?: number;
  /** adapter_buffered (default) ingests existing CLI output; message_text delivers app-owned wake text. */
  readonly delivery?: "adapter_buffered" | "message_text";
  readonly messageId?: MessageId;
  readonly dispatchIfCurrent?: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly clearIfCurrent?: () => Effect.Effect<void>;
  /** Called when the run this request dispatched ends without starting, such as a cancelled queued run. */
  readonly onRunEndedWithoutStarting?: () => Effect.Effect<void>;
}

export interface TrackedProviderContinuationRequest {
  readonly request: ProviderContinuationRequest;
  /** Call once the work the request starts is tracked elsewhere. */
  readonly release: () => void;
  /** The request's dispatch committed or failed. */
  readonly settle: () => void;
}

/** The default drops requests; share the live layer with the worker that drains them. */
export class ProviderContinuationRequests extends Context.Reference<{
  readonly offer: (request: ProviderContinuationRequest) => Effect.Effect<void>;
  readonly take: Effect.Effect<TrackedProviderContinuationRequest>;
  /** Counts a run that is on its way for the thread. Call the result once it is active or failed. */
  readonly track?: (threadId: ThreadId) => () => void;
  /** Ends when the next run on its way for the thread settles. Undefined when there is none. */
  readonly settled?: (threadId: ThreadId) => Effect.Effect<void> | undefined;
}>("@t3tools/provider-core/server/ProviderContinuationRequests", {
  defaultValue: () => ({ offer: () => Effect.void, take: Effect.never }),
}) {}

/** Message-scoped native wake cleanup, settled by post-commit effects. */
export class ProviderContinuationCleanup extends Context.Reference<{
  readonly register: (messageId: MessageId, clear: Effect.Effect<void>) => Effect.Effect<void>;
  readonly discard: (messageId: MessageId) => Effect.Effect<void>;
  readonly release: (messageId: MessageId) => Effect.Effect<void>;
}>("t3/orchestration-v2/ProviderContinuationCleanup", {
  defaultValue: () => ({
    register: () => Effect.void,
    discard: () => Effect.void,
    release: () => Effect.void,
  }),
}) {}

const layerCleanup = Layer.effect(
  ProviderContinuationCleanup,
  Effect.gen(function* () {
    const callbacks = yield* Ref.make(new Map<MessageId, Effect.Effect<void>>());
    const take = (messageId: MessageId) =>
      Ref.modify(callbacks, (current) => {
        const clear = current.get(messageId);
        if (clear === undefined) return [undefined, current] as const;
        const next = new Map(current);
        next.delete(messageId);
        return [clear, next] as const;
      });
    return {
      register: Effect.fn("ProviderContinuationCleanup.register")(
        (messageId: MessageId, clear: Effect.Effect<void>) =>
          Ref.update(callbacks, (current) => new Map(current).set(messageId, clear)),
      ),
      discard: Effect.fn("ProviderContinuationCleanup.discard")((messageId: MessageId) =>
        take(messageId).pipe(Effect.flatMap((clear) => clear ?? Effect.void)),
      ),
      release: Effect.fn("ProviderContinuationCleanup.release")((messageId: MessageId) =>
        take(messageId).pipe(Effect.asVoid),
      ),
    };
  }),
);

const layerRequests = Layer.effect(
  ProviderContinuationRequests,
  Effect.gen(function* () {
    const quiescence = yield* Quiescence;
    const queue = yield* Queue.unbounded<TrackedProviderContinuationRequest>();
    const open = new Map<ThreadId, { count: number; next: Deferred.Deferred<void> }>();
    const track = (threadId: ThreadId) => {
      const entry = open.get(threadId) ?? { count: 0, next: Deferred.makeUnsafe<void>() };
      entry.count += 1;
      open.set(threadId, entry);
      return () => {
        const settled = entry.next;
        entry.count -= 1;
        entry.next = Deferred.makeUnsafe<void>();
        if (entry.count === 0) open.delete(threadId);
        Deferred.doneUnsafe(settled, Exit.void);
      };
    };
    return {
      offer: Effect.fn("ProviderContinuationRequests.offer")(function (
        request: ProviderContinuationRequest,
      ) {
        return Effect.suspend(() => {
          const release = quiescence.enqueue();
          const settle = track(request.threadId);
          return Queue.offer(queue, { request, release, settle }).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                release();
                settle();
              }),
            ),
            Effect.asVoid,
          );
        });
      }),
      take: Queue.take(queue),
      track,
      settled: (threadId: ThreadId) => {
        const entry = open.get(threadId);
        return entry === undefined ? undefined : Deferred.await(entry.next);
      },
    };
  }),
);

export const layer = Layer.merge(layerRequests, layerCleanup);
