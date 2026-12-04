import {
  ProviderMcpSignInError,
  type McpServerAuthCompleteInput,
  type McpServerAuthStartInput,
  type McpServerAuthTargetInput,
  type McpServerAuthWaitInput,
  type ProjectId,
  type ProviderMcpSignInCompleteInput,
  type ProviderMcpSignInCompleteResult,
  type ProviderMcpSignInStartInput,
  type ProviderMcpSignInStartResult,
  type ProviderMcpSignInWaitInput,
  type ProviderThreadId,
  type ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as McpHttpProxy from "../mcp/McpHttpProxy.ts";
import * as McpServerOAuth from "../mcp/McpServerOAuth.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";

/**
 * Signs an MCP server in. HTTP servers configured in Skald Code (or workspace plugins routed
 * through the local proxy) use Skald Code's server-managed OAuth so one sign-in works across every
 * provider (including Antigravity). Externally configured Claude/Codex servers fall back to the
 * live provider session's native `mcpSignIn`.
 */
export class McpSignIn extends Context.Service<
  McpSignIn,
  {
    readonly start: (
      input: ProviderMcpSignInStartInput,
    ) => Effect.Effect<ProviderMcpSignInStartResult, ProviderMcpSignInError>;
    readonly complete: (
      input: ProviderMcpSignInCompleteInput,
    ) => Effect.Effect<ProviderMcpSignInCompleteResult, ProviderMcpSignInError>;
    readonly wait: (
      input: ProviderMcpSignInWaitInput,
    ) => Effect.Effect<ProviderMcpSignInCompleteResult, ProviderMcpSignInError>;
    readonly startServer: (
      input: McpServerAuthStartInput,
    ) => Effect.Effect<ProviderMcpSignInStartResult, ProviderMcpSignInError>;
    readonly completeServer: (
      input: McpServerAuthCompleteInput,
    ) => Effect.Effect<ProviderMcpSignInCompleteResult, ProviderMcpSignInError>;
    readonly waitServer: (
      input: McpServerAuthWaitInput,
    ) => Effect.Effect<ProviderMcpSignInCompleteResult, ProviderMcpSignInError>;
    readonly signOutServer: (
      input: McpServerAuthTargetInput,
    ) => Effect.Effect<void, ProviderMcpSignInError>;
  }
>()("t3/mcpApps/McpSignIn") {}

const isSignInError = Schema.is(ProviderMcpSignInError);

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const mcpServerOAuth = yield* Effect.serviceOption(McpServerOAuth.McpServerOAuth);
  const mcpSessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);

  const fail = (server: string, detail: string) => new ProviderMcpSignInError({ server, detail });
  const stopped = (server: string) =>
    fail(server, "The agent session has ended. Send a message, then sign in again.");

  const resolveConfiguredTarget = Effect.fn("McpSignIn.resolveConfiguredTarget")(function* (input: {
    readonly server: string;
    readonly projectId?: ProjectId | null | undefined;
    readonly threadId?: ThreadId | undefined;
  }): Effect.fn.Return<McpServerOAuth.McpServerOAuthTarget | undefined> {
    if (input.threadId !== undefined && Option.isSome(mcpSessions)) {
      const session = yield* mcpSessions.value.read(input.threadId);
      const proxied = session?.proxyTargets?.get(input.server);
      if (proxied !== undefined) {
        return {
          serverName: proxied.name,
          url: proxied.url,
          clientId: proxied.clientId,
          clientSecret: proxied.clientSecret,
        };
      }
    }
    if (Option.isNone(serverSettings)) return undefined;
    const settings = yield* serverSettings.value.getSettings.pipe(Effect.option);
    if (Option.isNone(settings)) return undefined;
    let projectId: ProjectId | null = input.projectId ?? null;
    if (projectId === null && input.threadId !== undefined) {
      const records = yield* threadManagement
        .getThreadRecords(input.threadId, [])
        .pipe(Effect.option);
      if (Option.isSome(records)) {
        projectId = records.value.thread.projectId;
      }
    }
    const effective = resolveProjectSettings(settings.value, projectId).settings;
    const entry = effective.mcpServers[input.server];
    if (entry === undefined || entry.transport.type !== "http") return undefined;
    if (McpHttpProxy.hasStaticAuthorizationHeader(entry.transport.headers)) return undefined;
    if (!McpServerOAuth.isAllowedOAuthEndpointUrl(entry.transport.url)) return undefined;
    return {
      serverName: input.server,
      url: entry.transport.url,
      clientId: entry.transport.oauth?.clientId,
      clientSecret:
        entry.transport.oauth?.clientSecret?.value &&
        entry.transport.oauth.clientSecret.value.length > 0
          ? entry.transport.oauth.clientSecret.value
          : undefined,
    };
  });

  const refreshThreadSessionAfterSignIn = Effect.fn("McpSignIn.refreshThreadSessionAfterSignIn")(
    function* (threadId: ThreadId, providerThreadId: ProviderThreadId) {
      const projection = yield* threadManagement
        .getThreadRecords(threadId, ["providerThreads"])
        .pipe(Effect.option);
      if (Option.isNone(projection)) return;
      const providerThread = projection.value.providerThreads.find(
        (candidate) => candidate.id === providerThreadId,
      );
      if (providerThread?.providerSessionId == null) return;
      // Release idle sessions (e.g. Antigravity/ACP) so the next turn reconnects to the
      // now-authenticated proxy without interrupting an active turn.
      yield* providerSessions
        .releaseUnlessBusy({
          providerSessionId: providerThread.providerSessionId,
          ownProviderThreadIds: [],
          throughRunOrdinal: 0,
          reason: "manual_shutdown",
        })
        .pipe(Effect.ignore);
    },
  );

  const resolveNativeRuntime = Effect.fn("McpSignIn.resolveNativeRuntime")(function* (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly server: string;
  }) {
    const projection = yield* threadManagement.getThreadRecords(input.threadId, [
      "providerThreads",
    ]);
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === input.providerThreadId,
    );
    if (providerThread?.providerSessionId == null) return yield* stopped(input.server);
    const runtime = Option.getOrUndefined(
      yield* providerSessions.get(providerThread.providerSessionId),
    );
    if (runtime === undefined) return yield* stopped(input.server);
    if (runtime.mcpSignIn === undefined) {
      return yield* fail(input.server, "This agent can't sign MCP servers in from T3 Code.");
    }
    return { providerThread, mcpSignIn: runtime.mcpSignIn };
  });

  /** Adapter and lookup failures can echo URLs or tokens, so callers see only a generic line. */
  const toSignInError = (server: string, detail: string, threadId?: ThreadId) => (cause: unknown) =>
    isSignInError(cause)
      ? Effect.fail(cause)
      : Predicate.isTagged(cause, "ProviderAdapterSessionStoppedError")
        ? Effect.fail(stopped(server))
        : Effect.logWarning("mcp-sign-in.failed", {
            ...(threadId === undefined ? {} : { threadId }),
            server,
            cause: Predicate.hasProperty(cause, "_tag") ? cause._tag : "unknown",
          }).pipe(Effect.andThen(Effect.fail(fail(server, detail))));

  const start = Effect.fn("McpSignIn.start")(
    function* (input: ProviderMcpSignInStartInput) {
      if (Option.isSome(mcpServerOAuth)) {
        const managed = yield* resolveConfiguredTarget({
          server: input.server,
          threadId: input.threadId,
        });
        if (managed !== undefined) {
          const started = yield* mcpServerOAuth.value.start({
            target: managed,
            callbackOrigin: input.callbackOrigin,
          });
          if (started.authorizationUrl === null) {
            yield* refreshThreadSessionAfterSignIn(input.threadId, input.providerThreadId);
          }
          return {
            authorizationUrl: started.authorizationUrl,
            signedInAt: started.signedInAt,
            flowId: started.flowId,
            autoCallback: started.autoCallback,
          };
        }
      }
      const { providerThread, mcpSignIn } = yield* resolveNativeRuntime(input);
      const { authorizationUrl } = yield* mcpSignIn.start({
        providerThread,
        server: input.server,
      });
      return {
        authorizationUrl,
        signedInAt: authorizationUrl === null ? DateTime.formatIso(yield* DateTime.now) : null,
      };
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(
          toSignInError(
            input.server,
            `Couldn't start the sign-in to ${input.server}.`,
            input.threadId,
          ),
        ),
      ),
  );

  const complete = Effect.fn("McpSignIn.complete")(
    function* (input: ProviderMcpSignInCompleteInput) {
      if (Option.isSome(mcpServerOAuth)) {
        const managed = yield* resolveConfiguredTarget({
          server: input.server,
          threadId: input.threadId,
        });
        if (managed !== undefined) {
          const finished = yield* mcpServerOAuth.value.completeFromCallbackUrl({
            serverName: input.server,
            callbackUrl: input.callbackUrl,
          });
          yield* refreshThreadSessionAfterSignIn(input.threadId, input.providerThreadId);
          return { signedInAt: finished.signedInAt };
        }
      }
      const { providerThread, mcpSignIn } = yield* resolveNativeRuntime(input);
      yield* mcpSignIn.complete({
        providerThread,
        server: input.server,
        callbackUrl: input.callbackUrl,
      });
      return { signedInAt: DateTime.formatIso(yield* DateTime.now) };
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(
          toSignInError(
            input.server,
            `Couldn't finish the sign-in to ${input.server}.`,
            input.threadId,
          ),
        ),
      ),
  );

  const wait = Effect.fn("McpSignIn.wait")(
    function* (input: ProviderMcpSignInWaitInput) {
      if (Option.isNone(mcpServerOAuth)) {
        return yield* fail(input.server, "OAuth callback tracking isn't available on this server.");
      }
      const finished = yield* mcpServerOAuth.value.waitForFlow({
        serverName: input.server,
        flowId: input.flowId,
      });
      yield* refreshThreadSessionAfterSignIn(input.threadId, input.providerThreadId);
      return finished;
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(
          toSignInError(
            input.server,
            `Couldn't finish the sign-in to ${input.server}.`,
            input.threadId,
          ),
        ),
      ),
  );

  const requireServerOAuth = (server: string) =>
    Effect.fromOption(mcpServerOAuth).pipe(
      Effect.mapError(() => fail(server, "MCP OAuth isn't available on this server.")),
    );

  const requireConfiguredTarget = Effect.fn("McpSignIn.requireConfiguredTarget")(function* (
    input: McpServerAuthTargetInput,
  ) {
    const target = yield* resolveConfiguredTarget({
      server: input.server,
      projectId: input.projectId ?? null,
    });
    if (target === undefined) {
      return yield* fail(
        input.server,
        `${input.server} isn't an OAuth-managed HTTP MCP server in settings.`,
      );
    }
    return target;
  });

  const startServer = Effect.fn("McpSignIn.startServer")(
    function* (input: McpServerAuthStartInput) {
      const oauth = yield* requireServerOAuth(input.server);
      const target = yield* requireConfiguredTarget(input);
      const started = yield* oauth.start({
        target,
        callbackOrigin: input.callbackOrigin,
        force: input.force,
      });
      return {
        authorizationUrl: started.authorizationUrl,
        signedInAt: started.signedInAt,
        flowId: started.flowId,
        autoCallback: started.autoCallback,
      };
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(toSignInError(input.server, `Couldn't start the sign-in to ${input.server}.`)),
      ),
  );

  const completeServer = Effect.fn("McpSignIn.completeServer")(
    function* (input: McpServerAuthCompleteInput) {
      const oauth = yield* requireServerOAuth(input.server);
      yield* requireConfiguredTarget(input);
      const finished = yield* oauth.completeFromCallbackUrl({
        serverName: input.server,
        callbackUrl: input.callbackUrl,
      });
      return { signedInAt: finished.signedInAt };
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(
          toSignInError(input.server, `Couldn't finish the sign-in to ${input.server}.`),
        ),
      ),
  );

  const waitServer = Effect.fn("McpSignIn.waitServer")(
    function* (input: McpServerAuthWaitInput) {
      const oauth = yield* requireServerOAuth(input.server);
      yield* requireConfiguredTarget(input);
      return yield* oauth.waitForFlow({
        serverName: input.server,
        flowId: input.flowId,
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(
          toSignInError(input.server, `Couldn't finish the sign-in to ${input.server}.`),
        ),
      ),
  );

  const signOutServer = Effect.fn("McpSignIn.signOutServer")(
    function* (input: McpServerAuthTargetInput) {
      const oauth = yield* requireServerOAuth(input.server);
      const target = yield* requireConfiguredTarget(input);
      yield* oauth.signOut(target);
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(toSignInError(input.server, `Couldn't sign out of ${input.server}.`)),
      ),
  );

  return McpSignIn.of({
    start,
    complete,
    wait,
    startServer,
    completeServer,
    waitServer,
    signOutServer,
  });
});

export const layer = Layer.effect(McpSignIn, make);

/**
 * Emits an inline `system_notice` with a `Sign in` button into the thread timeline whenever
 * `/mcp/proxy/:server` receives a 401 from an upstream MCP server, giving every provider
 * (including Antigravity/ACP) the same in-thread sign-in flow.
 */
export const layerAuthNotifier = Layer.effect(
  McpHttpProxy.McpHttpProxyAuthNotifier,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const oauth = yield* Effect.serviceOption(McpServerOAuth.McpServerOAuth);
    const announced = new Set<string>();

    if (Option.isSome(oauth)) {
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          oauth.value.onSignedIn(({ serverName, url }) =>
            Effect.sync(() => {
              const serverSuffix = `:${serverName}`;
              const canonicalUrl = McpServerOAuth.tryCanonicalMcpServerUrl(url);
              const urlSuffix = canonicalUrl === undefined ? undefined : `:${canonicalUrl}`;
              for (const key of announced) {
                if (
                  key.endsWith(serverSuffix) ||
                  (urlSuffix !== undefined && key.endsWith(urlSuffix))
                ) {
                  announced.delete(key);
                }
              }
            }),
          ),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      );
    }

    return McpHttpProxy.McpHttpProxyAuthNotifier.of({
      notifyAuthRequired: Effect.fn("McpSignIn.notifyAuthRequired")(function* (event) {
        const records = yield* projectionStore
          .getThreadRecords(event.threadId, ["runs", "nodes", "providerThreads", "turnItems"])
          .pipe(Effect.option);
        if (Option.isNone(records)) return;
        const projection = records.value;
        const run =
          projection.runs.findLast(
            (candidate) =>
              candidate.status === "preparing" ||
              candidate.status === "starting" ||
              candidate.status === "running" ||
              candidate.status === "waiting",
          ) ?? projection.runs.at(-1);
        if (run === undefined) return;

        const dedupTarget = McpServerOAuth.tryCanonicalMcpServerUrl(event.url) ?? event.serverName;
        const key = `${event.threadId}:${run.id}:${dedupTarget}`;
        if (announced.has(key)) return;
        announced.add(key);

        const rootNode =
          projection.nodes.find((node) => node.runId === run.id && node.parentNodeId === null) ??
          projection.nodes.find((node) => node.runId === run.id);
        if (rootNode === undefined) return;

        const providerThread =
          projection.providerThreads.find(
            (candidate) => candidate.id === projection.thread.activeProviderThreadId,
          ) ??
          projection.providerThreads.find(
            (candidate) => candidate.providerInstanceId === event.providerInstanceId,
          );
        if (providerThread === undefined) return;

        const createdAt = yield* DateTime.now;
        const ordinal =
          Math.max(
            0,
            ...projection.turnItems
              .filter((item) => item.runId === run.id)
              .map((item) => item.ordinal),
          ) + 1;

        const eventId = yield* idAllocator.allocate
          .event({ threadId: event.threadId })
          .pipe(Effect.option);
        if (Option.isNone(eventId)) return;

        yield* eventSink
          .write({
            events: [
              {
                id: eventId.value,
                type: "turn-item.updated" as const,
                threadId: event.threadId,
                runId: run.id,
                providerInstanceId: event.providerInstanceId,
                occurredAt: createdAt,
                payload: {
                  id: idAllocator.derive.runSignalTurnItem({
                    runId: run.id,
                    signal: `mcp-sign-in:${dedupTarget}`,
                  }),
                  threadId: event.threadId,
                  runId: run.id,
                  nodeId: rootNode.id,
                  providerThreadId: providerThread.id,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal,
                  type: "system_notice" as const,
                  status: "completed" as const,
                  title: `MCP server ${event.serverName} needs a sign-in`,
                  message: `The ${event.serverName} MCP server needs a sign-in before the agent can use it.`,
                  mcpSignIn: { server: event.serverName },
                  startedAt: createdAt,
                  completedAt: createdAt,
                  updatedAt: createdAt,
                },
              },
            ],
          })
          .pipe(Effect.ignore);
      }),
    });
  }),
);
