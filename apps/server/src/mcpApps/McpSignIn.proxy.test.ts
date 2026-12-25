import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  EventId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as McpHttpProxy from "../mcp/McpHttpProxy.ts";
import * as McpServerOAuth from "../mcp/McpServerOAuth.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as McpSignIn from "./McpSignIn.ts";

const MCP_URL = "https://skald-mcp.example.test/orgs/123/mcp";
const AUTH_ORIGIN = "https://auth.example.test";
const THREAD_ID = ThreadId.make("thread-mcp-signin-1");
const PROVIDER_THREAD_ID = ProviderThreadId.make("pt-mcp-signin-1");
const PROVIDER_SESSION_ID = ProviderSessionId.make("ps-mcp-signin-1");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("antigravity-default");
const PROJECT_ID = ProjectId.make("project-atli");
const RUN_ID = RunId.make("run-mcp-signin-1");
const NODE_ID = NodeId.make("node-mcp-signin-1");

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const makeMockOAuthHttp = () =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const url = request.url;
        if (request.method === "GET" && url.includes("/.well-known/oauth-protected-resource")) {
          return HttpClientResponse.fromWeb(
            request,
            jsonResponse({ resource: MCP_URL, authorization_servers: [AUTH_ORIGIN] }),
          );
        }
        if (
          request.method === "GET" &&
          url === `${AUTH_ORIGIN}/.well-known/oauth-authorization-server`
        ) {
          return HttpClientResponse.fromWeb(
            request,
            jsonResponse({
              authorization_endpoint: `${AUTH_ORIGIN}/authorize`,
              token_endpoint: `${AUTH_ORIGIN}/token`,
              registration_endpoint: `${AUTH_ORIGIN}/register`,
            }),
          );
        }
        if (request.method === "POST" && url === `${AUTH_ORIGIN}/register`) {
          return HttpClientResponse.fromWeb(
            request,
            jsonResponse({ client_id: "signin-client" }, 201),
          );
        }
        if (request.method === "POST" && url === `${AUTH_ORIGIN}/token`) {
          return HttpClientResponse.fromWeb(
            request,
            jsonResponse({
              access_token: "skald-access-token",
              refresh_token: "skald-refresh-token",
              expires_in: 3600,
            }),
          );
        }
        return HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 }));
      }),
    ),
  );

describe("McpSignIn", () => {
  it.effect(
    "signs in an Antigravity thread to a managed HTTP MCP server and releases its idle session",
    () =>
      Effect.gen(function* () {
        const releasedSessions: string[] = [];
        const settings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          mcpServers: {
            skald: {
              enabled: true,
              transport: { type: "http", url: MCP_URL, headers: [] },
            },
          },
        };

        const layerConfig = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-mcp-signin-test-",
        });
        const layerOAuth = McpServerOAuth.__testing
          .layerWithOptions({ localOrigin: "http://127.0.0.1:4321" })
          .pipe(
            Layer.provideMerge(ServerSecretStore.layer),
            Layer.provide(layerConfig),
            Layer.provide(makeMockOAuthHttp()),
          );

        const layerSignIn = McpSignIn.layer.pipe(
          Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
          Layer.provide(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
          Layer.provide(
            Layer.succeed(ThreadManagementService.ThreadManagementService, {
              getThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    id: THREAD_ID,
                    projectId: PROJECT_ID,
                    activeProviderThreadId: PROVIDER_THREAD_ID,
                  },
                  providerThreads: [
                    {
                      id: PROVIDER_THREAD_ID,
                      providerSessionId: PROVIDER_SESSION_ID,
                      providerInstanceId: PROVIDER_INSTANCE_ID,
                    },
                  ],
                }),
            } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
          ),
          Layer.provide(
            Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
              // Simulate Antigravity/ACP runtime with no native mcpSignIn hook.
              get: () => Effect.succeedSome({ mcpSignIn: undefined }),
              releaseUnlessBusy: ({ providerSessionId }: { readonly providerSessionId: string }) =>
                Effect.sync(() => {
                  releasedSessions.push(providerSessionId);
                  return true;
                }),
            } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
          ),
          Layer.provide(ServerSettingsModule.layerTest(settings)),
          Layer.provide(McpProviderSessions.layer),
          Layer.provideMerge(layerOAuth),
          Layer.provide(NodeServices.layer),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const signIn = yield* McpSignIn.McpSignIn;
          const oauth = yield* McpServerOAuth.McpServerOAuth;

          const started = yield* signIn.start({
            threadId: THREAD_ID,
            providerThreadId: PROVIDER_THREAD_ID,
            server: "skald",
            callbackOrigin: "https://atli-dev-01.tail.ts.net",
          });
          assert.isNotNull(started.authorizationUrl);
          assert.isTrue(started.autoCallback);
          assert.isNotNull(started.flowId);

          const completed = yield* signIn.complete({
            threadId: THREAD_ID,
            providerThreadId: PROVIDER_THREAD_ID,
            server: "skald",
            callbackUrl: `https://atli-dev-01.tail.ts.net/oauth/mcp-client/callback?code=ok-1&state=${started.flowId}`,
          });
          assert.isNotEmpty(completed.signedInAt);
          assert.deepEqual(releasedSessions, [PROVIDER_SESSION_ID]);
          assert.equal(
            yield* oauth.getAccessToken({ serverName: "skald", url: MCP_URL }),
            "skald-access-token",
          );

          // Standalone Settings sign-out clears the credential.
          yield* signIn.signOutServer({ server: "skald" });
          assert.isUndefined(yield* oauth.getAccessToken({ serverName: "skald", url: MCP_URL }));
        }).pipe(Effect.provide(layerSignIn));
      }),
  );

  it.effect("layerAuthNotifier emits one deduplicated system_notice per run with mcpSignIn", () =>
    Effect.gen(function* () {
      const writtenEvents: Array<OrchestrationV2StoredEvent["event"]> = [];
      let nextEvent = 0;

      const layer = McpSignIn.layerAuthNotifier.pipe(
        Layer.provide(
          Layer.succeed(EventSink.EventSinkV2, {
            write: ({
              events,
            }: {
              readonly events: ReadonlyArray<OrchestrationV2StoredEvent["event"]>;
            }) =>
              Effect.sync(() => {
                writtenEvents.push(...events);
              }),
          } as unknown as EventSink.EventSinkV2["Service"]),
        ),
        Layer.provide(
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            getThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: THREAD_ID,
                  projectId: PROJECT_ID,
                  activeProviderThreadId: PROVIDER_THREAD_ID,
                },
                runs: [
                  {
                    id: RUN_ID,
                    status: "running",
                    providerInstanceId: PROVIDER_INSTANCE_ID,
                  },
                ],
                nodes: [{ id: NODE_ID, runId: RUN_ID, parentNodeId: null }],
                providerThreads: [
                  {
                    id: PROVIDER_THREAD_ID,
                    providerInstanceId: PROVIDER_INSTANCE_ID,
                  },
                ],
                turnItems: [],
              }),
          } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
        ),
        Layer.provide(
          Layer.succeed(IdAllocator.IdAllocatorV2, {
            allocate: {
              event: () => Effect.sync(() => EventId.make(`evt-${++nextEvent}`)),
            },
            derive: {
              runSignalTurnItem: ({ runId, signal }: { runId: string; signal: string }) =>
                `${runId}:${signal}`,
            },
          } as unknown as IdAllocator.IdAllocatorV2["Service"]),
        ),
      );

      yield* Effect.gen(function* () {
        const notifier = yield* McpHttpProxy.McpHttpProxyAuthNotifier;
        const event = {
          threadId: THREAD_ID,
          providerInstanceId: PROVIDER_INSTANCE_ID,
          providerSessionId: PROVIDER_SESSION_ID,
          serverName: "skald",
          url: MCP_URL,
        };
        yield* notifier.notifyAuthRequired(event);
        yield* notifier.notifyAuthRequired(event);
        // A second server alias pointing to the same canonical URL deduplicates to the same notice.
        yield* notifier.notifyAuthRequired({
          ...event,
          serverName: "skald_skald",
          url: `${MCP_URL}#fragment`,
        });

        assert.equal(writtenEvents.length, 1);
        const committed = writtenEvents[0]!;
        assert.equal(committed.type, "turn-item.updated");
        if (committed.type === "turn-item.updated" && committed.payload.type === "system_notice") {
          assert.deepEqual(committed.payload.mcpSignIn, { server: "skald" });
          assert.equal(committed.payload.title, "MCP server skald needs a sign-in");
        } else {
          assert.fail("Expected a turn-item.updated system_notice event");
        }
      }).pipe(Effect.provide(layer));
    }),
  );
});
