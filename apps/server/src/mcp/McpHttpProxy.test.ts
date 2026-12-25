import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { McpServerName, type ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpProxy from "./McpHttpProxy.ts";
import { DEFERRED_PROXY_MAX_SEARCH_RESULT_BYTES } from "./McpProxyToolExposure.ts";
import * as McpServerOAuth from "./McpServerOAuth.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpServerOAuthHttp from "./mcpServerOAuthHttp.ts";

const MCP_URL = "https://skald-mcp.example.test/orgs/123/mcp";
const AUTH_ORIGIN = "https://auth.example.test";
const THREAD_ID = ThreadId.make("thread-proxy-test");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("antigravity-default");

interface UpstreamCall {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
}

const makeMockHttpClient = (handler: (call: UpstreamCall) => Effect.Effect<Response>) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const headers = new Headers();
        for (const [key, value] of Object.entries(request.headers)) {
          headers.set(key, value);
        }
        const response = yield* handler({
          method: request.method,
          url: request.url,
          headers,
          body,
        });
        return HttpClientResponse.fromWeb(request, response);
      }),
    ),
  );

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const withProxyHarness = <A, E>(
  upstream: (call: UpstreamCall) => Effect.Effect<Response>,
  use: (harness: {
    readonly fetch: (path: string, init?: RequestInit) => Effect.Effect<Response>;
    readonly oauth: McpServerOAuth.McpServerOAuth["Service"];
    readonly registry: McpSessionRegistry.McpSessionRegistry["Service"];
    readonly sessions: McpProviderSessions.McpProviderSessions["Service"];
    readonly authRequiredEvents: Array<McpHttpProxy.McpHttpProxyAuthRequiredEvent>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const authRequiredEvents: Array<McpHttpProxy.McpHttpProxyAuthRequiredEvent> = [];
    let capturedOAuth!: McpServerOAuth.McpServerOAuth["Service"];
    let capturedRegistry!: McpSessionRegistry.McpSessionRegistry["Service"];
    let capturedSessions!: McpProviderSessions.McpProviderSessions["Service"];

    const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-proxy-test-" });
    const layerHttpClient = makeMockHttpClient(upstream);
    const layerOAuth = McpServerOAuth.__testing
      .layerWithOptions({ localOrigin: "http://127.0.0.1:4321" })
      .pipe(
        Layer.provideMerge(ServerSecretStore.layer),
        Layer.provide(layerConfig),
        Layer.provide(layerHttpClient),
      );
    const layerRegistry = McpSessionRegistry.layer.pipe(
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-proxy-test")),
        } as ServerEnvironment.ServerEnvironment["Service"]),
      ),
      Layer.provide(
        Layer.succeed(HttpServer.HttpServer, {
          address: {
            _tag: "InetAddress",
            address: { _tag: "IPv4", address: [127, 0, 0, 1] },
            port: 4321,
          },
          serve: () => Effect.void,
        } as unknown as HttpServer.HttpServer["Service"]),
      ),
    );
    const layerSessions = McpProviderSessions.layer;
    const layerNotifier = Layer.succeed(McpHttpProxy.McpHttpProxyAuthNotifier, {
      notifyAuthRequired: (event) =>
        Effect.sync(() => {
          authRequiredEvents.push(event);
        }),
    });

    const layerRoutes = Layer.mergeAll(
      Layer.effectDiscard(
        Effect.gen(function* () {
          capturedOAuth = yield* McpServerOAuth.McpServerOAuth;
          capturedRegistry = yield* McpSessionRegistry.McpSessionRegistry;
          capturedSessions = yield* McpProviderSessions.McpProviderSessions;
        }),
      ),
      McpHttpProxy.__testing.routeLayerWithHttpClient,
      McpServerOAuthHttp.routeLayer,
    ).pipe(
      Layer.provideMerge(layerOAuth),
      Layer.provideMerge(layerRegistry),
      Layer.provideMerge(layerSessions),
      Layer.provide(layerNotifier),
      Layer.provide(layerHttpClient),
      Layer.provideMerge(
        HttpPlatform.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          Layer.provideMerge(Etag.layerWeak),
        ),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      (web) =>
        Effect.gen(function* () {
          // Initialize layers once so captured services are populated before first test call.
          yield* Effect.promise(() => web.handler(new Request("http://127.0.0.1/not-found")));
          return yield* use({
            fetch: (path, init) =>
              Effect.promise(() => web.handler(new Request(`http://127.0.0.1${path}`, init))),
            oauth: capturedOAuth,
            registry: capturedRegistry,
            sessions: capturedSessions,
            authRequiredEvents,
          });
        }),
      (web) => Effect.promise(() => web.dispose()),
    );
  });

describe("McpHttpProxy", () => {
  it("rewrites only OAuth-eligible HTTP MCP servers", () => {
    const servers: ReadonlyArray<ResolvedMcpServer> = [
      {
        name: McpServerName.make("skald"),
        transport: {
          type: "http",
          url: MCP_URL,
          headers: [{ name: "X-Org", value: "atli", sensitive: false }],
        },
      },
      {
        name: McpServerName.make("github"),
        transport: {
          type: "http",
          url: "https://api.githubcopilot.com/mcp/",
          headers: [{ name: "Authorization", value: "Bearer ghp_123", sensitive: true }],
        },
      },
      {
        name: McpServerName.make("local-stdio"),
        transport: {
          type: "stdio",
          command: "npx",
          args: ["server"],
          env: [],
        },
      },
    ];

    const result = McpHttpProxy.rewriteMcpServersForProxy({
      servers,
      mcpEndpoint: "http://127.0.0.1:4321/mcp",
      authorizationHeader: "Bearer session-secret",
    });

    assert.equal(result.servers.length, 3);
    assert.deepEqual(result.servers[0], {
      name: McpServerName.make("skald"),
      transport: {
        type: "http",
        url: "http://127.0.0.1:4321/mcp/proxy/skald",
        headers: [{ name: "Authorization", value: "Bearer session-secret", sensitive: true }],
      },
    });
    assert.deepEqual(result.servers[1], servers[1]);
    assert.deepEqual(result.servers[2], servers[2]);
    assert.equal(result.proxyTargets.get("skald")?.url, MCP_URL);
    assert.deepEqual(result.proxyTargets.get("skald")?.headers, { "X-Org": "atli" });

    const pluginProxyUrl = result.registerProxyTarget({
      name: "skald_skald",
      url: MCP_URL,
      headers: {},
    });
    assert.equal(pluginProxyUrl, "http://127.0.0.1:4321/mcp/proxy/skald_skald");
    assert.equal(result.proxyTargets.get("skald_skald")?.url, MCP_URL);
  });

  it.live(
    "enforces origin/bearer guards, emits auth-required on 401, completes via HTTP callback, and refreshes on stale token",
    () =>
      Effect.gen(function* () {
        let validToken = "token-v1";
        let upstreamAuthHeaders: string[] = [];

        yield* withProxyHarness(
          ({ method, url, headers, body }) => {
            if (method === "GET" && url.includes("/.well-known/oauth-protected-resource")) {
              return Effect.succeed(
                jsonResponse({ resource: MCP_URL, authorization_servers: [AUTH_ORIGIN] }),
              );
            }
            if (
              method === "GET" &&
              url === `${AUTH_ORIGIN}/.well-known/oauth-authorization-server`
            ) {
              return Effect.succeed(
                jsonResponse({
                  authorization_endpoint: `${AUTH_ORIGIN}/authorize`,
                  token_endpoint: `${AUTH_ORIGIN}/token`,
                  registration_endpoint: `${AUTH_ORIGIN}/register`,
                }),
              );
            }
            if (method === "POST" && url === `${AUTH_ORIGIN}/register`) {
              return Effect.succeed(jsonResponse({ client_id: "proxy-client" }, 201));
            }
            if (method === "POST" && url === `${AUTH_ORIGIN}/token`) {
              const params = new URLSearchParams(body);
              if (params.get("grant_type") === "authorization_code") {
                return Effect.succeed(
                  jsonResponse({
                    access_token: "token-v1",
                    refresh_token: "refresh-v1",
                    expires_in: 3600,
                  }),
                );
              }
              if (params.get("grant_type") === "refresh_token") {
                validToken = "token-v2";
                return Effect.succeed(
                  jsonResponse({
                    access_token: "token-v2",
                    refresh_token: "refresh-v2",
                    expires_in: 3600,
                  }),
                );
              }
            }
            if (url === MCP_URL) {
              const auth = headers.get("authorization") ?? "";
              upstreamAuthHeaders.push(auth);
              if (auth !== `Bearer ${validToken}`) {
                return Effect.succeed(
                  new Response("Unauthorized", {
                    status: 401,
                    headers: {
                      "www-authenticate": `Bearer resource_metadata="https://skald-mcp.example.test/.well-known/oauth-protected-resource"`,
                    },
                  }),
                );
              }
              return Effect.succeed(
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    result: {
                      ok: true,
                      xOrg: headers.get("x-org"),
                      method: headers.get("mcp-method"),
                      name: headers.get("mcp-name"),
                      param: headers.get("mcp-param-region"),
                    },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": "upstream-sess-1",
                      "retry-after": "30",
                    },
                  },
                ),
              );
            }
            return Effect.succeed(new Response("Not Found", { status: 404 }));
          },
          ({ fetch, oauth, registry, sessions, authRequiredEvents }) =>
            Effect.gen(function* () {
              const issued = yield* registry.issue({
                threadId: THREAD_ID,
                providerInstanceId: PROVIDER_INSTANCE_ID,
              });
              const { proxyTargets } = McpHttpProxy.rewriteMcpServersForProxy({
                servers: [
                  {
                    name: McpServerName.make("skald"),
                    transport: {
                      type: "http",
                      url: MCP_URL,
                      headers: [{ name: "X-Org", value: "atli", sensitive: false }],
                    },
                  },
                ],
                mcpEndpoint: issued.config.endpoint,
                authorizationHeader: issued.config.authorizationHeader,
              });
              yield* sessions.set({ ...issued.config, proxyTargets });

              // Browser Origin header is rejected with 403.
              const forbidden = yield* fetch("/mcp/proxy/skald", {
                method: "POST",
                headers: {
                  origin: "https://evil.example",
                  authorization: issued.config.authorizationHeader,
                },
              });
              assert.equal(forbidden.status, 403);

              // Missing bearer token is rejected with 401.
              const unauth = yield* fetch("/mcp/proxy/skald", { method: "POST" });
              assert.equal(unauth.status, 401);

              // Unknown server is rejected with 404 (no SSRF).
              const unknown = yield* fetch("/mcp/proxy/other", {
                method: "POST",
                headers: { authorization: issued.config.authorizationHeader },
              });
              assert.equal(unknown.status, 404);

              // Before sign-in: upstream returns 401, notifier fires, WWW-Authenticate is stripped.
              const beforeSignIn = yield* fetch("/mcp/proxy/skald", {
                method: "POST",
                headers: {
                  authorization: issued.config.authorizationHeader,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
              });
              assert.equal(beforeSignIn.status, 401);
              assert.isNull(beforeSignIn.headers.get("www-authenticate"));
              assert.equal(authRequiredEvents.length, 1);
              assert.equal(authRequiredEvents[0]?.serverName, "skald");

              // Sign in via HTTP callback route.
              const started = yield* oauth.start({
                target: { serverName: "skald", url: MCP_URL },
                callbackOrigin: "http://127.0.0.1:4321",
              });
              const callbackPage = yield* fetch(
                `/oauth/mcp-client/callback?code=cb-code-1&state=${encodeURIComponent(started.flowId!)}`,
              );
              assert.equal(callbackPage.status, 200);
              assert.include(
                yield* Effect.promise(() => callbackPage.text()),
                "Signed in to skald",
              );

              // Proxy now attaches upstream Bearer token and custom headers.
              const afterSignIn = yield* fetch("/mcp/proxy/skald", {
                method: "POST",
                headers: {
                  authorization: issued.config.authorizationHeader,
                  "content-type": "application/json",
                  "mcp-method": "tools/call",
                  "mcp-name": "list_items",
                  "mcp-param-region": "us-east",
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: { name: "list_items", arguments: { region: "us-east" } },
                }),
              });
              assert.equal(afterSignIn.status, 200);
              assert.equal(afterSignIn.headers.get("mcp-session-id"), "upstream-sess-1");
              assert.equal(afterSignIn.headers.get("retry-after"), "30");
              assert.deepEqual(yield* Effect.promise(() => afterSignIn.json()), {
                jsonrpc: "2.0",
                id: 1,
                result: {
                  ok: true,
                  xOrg: "atli",
                  method: "tools/call",
                  name: "list_items",
                  param: "us-east",
                },
              });

              // Simulate upstream rejecting stale token-v1 -> proxy auto-refreshes and retries once.
              validToken = "token-v2";
              upstreamAuthHeaders = [];
              const afterRefresh = yield* fetch("/mcp/proxy/skald", {
                method: "POST",
                headers: {
                  authorization: issued.config.authorizationHeader,
                  "content-type": "application/json",
                  "mcp-method": "server/discover",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "server/discover" }),
              });
              assert.equal(afterRefresh.status, 200);
              assert.deepInclude(yield* Effect.promise(() => afterRefresh.json()), {
                result: {
                  ok: true,
                  xOrg: "atli",
                  method: "server/discover",
                  name: null,
                  param: null,
                },
              });
              assert.deepEqual(upstreamAuthHeaders, ["Bearer token-v1", "Bearer token-v2"]);

              // Self-hosted CIMD metadata endpoint serves JSON over HTTPS and 404 over loopback HTTP.
              const localMetadata = yield* fetch("/oauth/mcp-client/metadata.json");
              assert.equal(localMetadata.status, 404);
              const httpsMetadata = yield* fetch("/oauth/mcp-client/metadata.json", {
                headers: {
                  host: "skald.example.com",
                  "x-forwarded-proto": "https",
                },
              });
              assert.equal(httpsMetadata.status, 200);
              assert.include(httpsMetadata.headers.get("content-type") ?? "", "application/json");
              assert.deepEqual(yield* Effect.promise(() => httpsMetadata.json()), {
                client_id: "https://skald.example.com/oauth/mcp-client/metadata.json",
                client_name: "Skald Code",
                client_uri: "https://skald.example.com",
                redirect_uris: [
                  "https://skald.example.com/oauth/mcp-client/callback",
                  "http://127.0.0.1/oauth/mcp-client/callback",
                  "http://localhost/oauth/mcp-client/callback",
                  "http://[::1]/oauth/mcp-client/callback",
                ],
                grant_types: ["authorization_code", "refresh_token"],
                response_types: ["code"],
                token_endpoint_auth_method: "none",
              });

              // An aliased plugin proxy target reports its displayName in 401 notifications.
              yield* oauth.signOut({ serverName: "skald", url: MCP_URL });
              const aliasTargets = new Map(proxyTargets);
              aliasTargets.set("skald_skald", {
                name: "skald_skald",
                url: MCP_URL,
                headers: {},
                displayName: "skald",
              });
              yield* sessions.set({ ...issued.config, proxyTargets: aliasTargets });
              const alias401 = yield* fetch("/mcp/proxy/skald_skald", {
                method: "POST",
                headers: {
                  authorization: issued.config.authorizationHeader,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize" }),
              });
              assert.equal(alias401.status, 401);
              assert.equal(authRequiredEvents.at(-1)?.serverName, "skald");
            }),
        );
      }),
  );

  it.live(
    "defers oversized proxied HTTP MCP catalogs behind tool_search and tool_call only when t3-tool-exposure is deferred-proxy",
    () =>
      Effect.gen(function* () {
        const hugeDescription = `Returns plans waiting on people. ${"Detailed workflow instructions. ".repeat(650)}`;
        const largeSchema = {
          type: "object",
          properties: {
            projectId: { type: "string", description: "Target project ID" },
            includeArchived: { type: "boolean" },
          },
          required: ["projectId"],
        };
        const page1Tools = [
          ...Array.from({ length: 12 }, (_, index) => ({
            name: `plan_tool_${index + 1}`,
            description: `Plan helper tool ${index + 1}`,
            inputSchema: { type: "object", properties: { id: { type: "string" } } },
          })),
          {
            name: "plan_awaiting_people",
            description: hugeDescription,
            inputSchema: largeSchema,
          },
        ];
        const page2Tools = [
          ...Array.from({ length: 8 }, (_, index) => ({
            name: `finding_tool_${index + 1}`,
            description: `Finding helper tool ${index + 1}`,
            inputSchema: { type: "object", properties: { findingId: { type: "string" } } },
          })),
          {
            name: "finding_respond",
            description: "Respond to a review finding thread.",
            inputSchema: {
              type: "object",
              properties: {
                findingId: { type: "string", "x-mcp-header": "Finding-Id" },
                message: { type: "string" },
                context: {
                  type: "object",
                  properties: {
                    region: { type: "string", "x-mcp-header": "Region" },
                  },
                },
              },
              required: ["findingId", "message"],
            },
          },
        ];
        const smallTools = [
          {
            name: "ping",
            description: "Ping upstream",
            inputSchema: { type: "object", properties: {} },
          },
        ];
        const preFacadeTools = [
          {
            name: "tool_search",
            description: "Upstream search",
            inputSchema: { type: "object", properties: { query: { type: "string" } } },
          },
          {
            name: "tool_call",
            description: "Upstream call",
            inputSchema: { type: "object", properties: { name: { type: "string" } } },
          },
          ...Array.from({ length: 20 }, (_, index) => ({
            name: `extra_${index + 1}`,
            description: `Extra tool ${index + 1}`,
            inputSchema: { type: "object", properties: {} },
          })),
        ];

        const upstreamSeenExposureHeaders: Array<string | null> = [];
        const upstreamForwardedCalls: Array<Record<string, unknown>> = [];
        let listRequestCount = 0;

        const sseResponse = (payload: unknown, sessionId?: string) =>
          new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
            status: 200,
            headers: {
              "content-type": "text/event-stream",
              ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
            },
          });

        yield* withProxyHarness(
          ({ url, headers, body }) => {
            upstreamSeenExposureHeaders.push(headers.get("t3-tool-exposure"));
            const rpc = JSON.parse(body || "{}") as {
              id?: unknown;
              method?: string;
              params?: Record<string, unknown>;
            };

            if (url === "https://small.example.test/mcp") {
              return Effect.succeed(
                jsonResponse({ jsonrpc: "2.0", id: rpc.id, result: { tools: smallTools } }),
              );
            }
            if (url === "https://facade.example.test/mcp") {
              return Effect.succeed(
                jsonResponse({ jsonrpc: "2.0", id: rpc.id, result: { tools: preFacadeTools } }),
              );
            }
            if (rpc.method === "initialize") {
              return Effect.succeed(
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: rpc.id,
                    result: { protocolVersion: "2025-03-26" },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": "skald-sess-1",
                    },
                  },
                ),
              );
            }
            if (rpc.method === "server/discover") {
              return Effect.succeed(
                jsonResponse({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    resultType: "complete",
                    ttlMs: 60_000,
                    cacheScope: "private",
                    supportedVersions: ["2026-07-28"],
                    capabilities: { tools: {} },
                  },
                }),
              );
            }
            if (rpc.method === "tools/list") {
              const mcpMethod = headers.get("mcp-method");
              if (mcpMethod !== null && mcpMethod !== "tools/list") {
                return Effect.succeed(
                  new Response(
                    `Header mismatch: Mcp-Method header value '${mcpMethod}' does not match body value 'tools/list'.`,
                    { status: 400 },
                  ),
                );
              }
              if (headers.get("mcp-name") !== null || headers.get("mcp-param-stale") !== null) {
                return Effect.succeed(
                  new Response("Unexpected tools/call routing header on tools/list.", {
                    status: 400,
                  }),
                );
              }
              const is2026 = headers.get("mcp-protocol-version") === "2026-07-28";
              const meta =
                typeof rpc.params?._meta === "object" && rpc.params._meta !== null
                  ? (rpc.params._meta as Record<string, unknown>)
                  : undefined;
              if (
                is2026 &&
                (meta?.["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28" ||
                  "progressToken" in meta)
              ) {
                return Effect.succeed(
                  new Response("Missing or invalid MCP 2026-07-28 _meta on tools/list.", {
                    status: 400,
                  }),
                );
              }
              const envelope2026 = is2026
                ? {
                    resultType: "complete",
                    ttlMs: 60_000,
                    cacheScope: "private",
                    _meta: {
                      "io.modelcontextprotocol/serverInfo": { name: "skald", version: "1.0.0" },
                    },
                  }
                : {};
              listRequestCount += 1;
              if (rpc.params?.cursor === "page-2") {
                return Effect.succeed(
                  sseResponse(
                    {
                      jsonrpc: "2.0",
                      id: rpc.id,
                      result: { ...envelope2026, tools: page2Tools },
                    },
                    "skald-sess-1",
                  ),
                );
              }
              return Effect.succeed(
                sseResponse(
                  {
                    jsonrpc: "2.0",
                    id: rpc.id,
                    result: { ...envelope2026, tools: page1Tools, nextCursor: "page-2" },
                  },
                  "skald-sess-1",
                ),
              );
            }
            if (rpc.method === "tools/call") {
              const mcpName = headers.get("mcp-name");
              if (mcpName !== null && mcpName !== rpc.params?.name) {
                return Effect.succeed(
                  new Response(
                    `Header mismatch: Mcp-Name header value '${mcpName}' does not match body value '${String(rpc.params?.name)}'.`,
                    { status: 400 },
                  ),
                );
              }
              upstreamForwardedCalls.push(rpc);
              return Effect.succeed(
                jsonResponse({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: JSON.stringify({
                          called: rpc.params?.name,
                          args: rpc.params?.arguments,
                          meta: rpc.params?._meta,
                          mcpMethod: headers.get("mcp-method"),
                          mcpName,
                          mcpParamFindingId: headers.get("mcp-param-finding-id"),
                          mcpParamRegion: headers.get("mcp-param-region"),
                          mcpParamStale: headers.get("mcp-param-stale"),
                        }),
                      },
                    ],
                  },
                }),
              );
            }
            return Effect.succeed(new Response("Not Found", { status: 404 }));
          },
          ({ fetch, registry, sessions }) =>
            Effect.gen(function* () {
              const issued = yield* registry.issue({
                threadId: THREAD_ID,
                providerInstanceId: PROVIDER_INSTANCE_ID,
              });
              const { proxyTargets, registerProxyTarget } = McpHttpProxy.rewriteMcpServersForProxy({
                servers: [
                  {
                    name: McpServerName.make("skald"),
                    transport: { type: "http", url: MCP_URL, headers: [] },
                  },
                  {
                    name: McpServerName.make("small"),
                    transport: {
                      type: "http",
                      url: "https://small.example.test/mcp",
                      headers: [],
                    },
                  },
                  {
                    name: McpServerName.make("facade"),
                    transport: {
                      type: "http",
                      url: "https://facade.example.test/mcp",
                      headers: [],
                    },
                  },
                ],
                mcpEndpoint: issued.config.endpoint,
                authorizationHeader: issued.config.authorizationHeader,
              });
              registerProxyTarget({
                name: "skald_skald",
                url: MCP_URL,
                headers: {},
                displayName: "skald",
              });
              yield* sessions.set({ ...issued.config, proxyTargets });

              const postMcp = (
                serverPath: string,
                payload: Record<string, unknown>,
                extraHeaders: Record<string, string> = {},
              ) =>
                fetch(`/mcp/proxy/${serverPath}`, {
                  method: "POST",
                  headers: {
                    authorization: issued.config.authorizationHeader,
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                    ...extraHeaders,
                  },
                  body: JSON.stringify(payload),
                });

              // Without t3-tool-exposure: deferred-proxy (Claude/Codex), upstream SSE passes through untouched.
              const rawList = yield* postMcp("skald_skald", {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/list",
              });
              assert.equal(rawList.status, 200);
              assert.equal(rawList.headers.get("content-type"), "text/event-stream");
              assert.include(yield* Effect.promise(() => rawList.text()), "plan_awaiting_people");

              // Small toolsets pass through directly even in deferred-proxy mode.
              const smallList = yield* postMcp(
                "small",
                { jsonrpc: "2.0", id: 2, method: "tools/list" },
                { "t3-tool-exposure": "deferred-proxy" },
              );
              assert.equal(smallList.status, 200);
              const smallBody = (yield* Effect.promise(() => smallList.json())) as {
                result: { tools: Array<{ name: string }> };
              };
              assert.deepEqual(
                smallBody.result.tools.map((tool) => tool.name),
                ["ping"],
              );

              // Upstream servers that already expose tool_search + tool_call pass through untouched.
              const facadeList = yield* postMcp(
                "facade",
                { jsonrpc: "2.0", id: 3, method: "tools/list" },
                { "t3-tool-exposure": "deferred-proxy" },
              );
              const facadeBody = (yield* Effect.promise(() => facadeList.json())) as {
                result: { tools: Array<{ name: string }> };
              };
              assert.equal(facadeBody.result.tools.length, 22);

              // Large paginated SSE server collapses to tool_search + tool_call in deferred-proxy mode.
              const deferredList = yield* postMcp(
                "skald_skald",
                { jsonrpc: "2.0", id: 4, method: "tools/list" },
                { "t3-tool-exposure": "deferred-proxy" },
              );
              assert.equal(deferredList.status, 200);
              assert.equal(deferredList.headers.get("mcp-session-id"), "skald-sess-1");
              const deferredBody = (yield* Effect.promise(() => deferredList.json())) as {
                result: { tools: Array<{ name: string; description: string }> };
              };
              assert.deepEqual(
                deferredBody.result.tools.map((tool) => tool.name),
                ["tool_search", "tool_call"],
              );
              assert.include(deferredBody.result.tools[0]!.description, "22 deferred tools");
              assert.include(deferredBody.result.tools[0]!.description, '"skald"');
              assert.include(deferredBody.result.tools[0]!.description, "plan_*");
              assert.include(deferredBody.result.tools[0]!.description, "finding_*");

              // Exact search on a tool with a ~20 KB description keeps the full inputSchema under 8 KB.
              const exactSearch = yield* postMcp(
                "skald_skald",
                {
                  jsonrpc: "2.0",
                  id: 5,
                  method: "tools/call",
                  params: {
                    name: "tool_search",
                    arguments: { query: "plan_awaiting_people" },
                  },
                },
                { "t3-tool-exposure": "deferred-proxy", "mcp-session-id": "skald-sess-1" },
              );
              assert.equal(exactSearch.status, 200);
              const exactSearchRpc = (yield* Effect.promise(() => exactSearch.json())) as {
                result: { content: Array<{ text: string }> };
              };
              const searchPayloadText = exactSearchRpc.result.content[0]!.text;
              assert.isAtMost(
                Buffer.byteLength(searchPayloadText, "utf8"),
                DEFERRED_PROXY_MAX_SEARCH_RESULT_BYTES,
              );
              const parsedSearch = JSON.parse(searchPayloadText) as {
                totalTools: number;
                tools: Array<{ name: string; description: string; inputSchema?: unknown }>;
              };
              assert.equal(parsedSearch.totalTools, 22);
              assert.equal(parsedSearch.tools[0]?.name, "plan_awaiting_people");
              assert.deepEqual(parsedSearch.tools[0]?.inputSchema, largeSchema);
              assert.isBelow(parsedSearch.tools[0]!.description.length, hugeDescription.length);

              // Page-2 tools are searchable too.
              const page2Search = yield* postMcp(
                "skald_skald",
                {
                  jsonrpc: "2.0",
                  id: 6,
                  method: "tools/call",
                  params: { name: "tool_search", arguments: { query: "finding respond" } },
                },
                { "t3-tool-exposure": "deferred-proxy", "mcp-session-id": "skald-sess-1" },
              );
              const page2SearchRpc = (yield* Effect.promise(() => page2Search.json())) as {
                result: { content: Array<{ text: string }> };
              };
              const parsedPage2 = JSON.parse(page2SearchRpc.result.content[0]!.text) as {
                tools: Array<{ name: string }>;
              };
              assert.equal(parsedPage2.tools[0]?.name, "finding_respond");

              // tool_call unwraps to the real upstream tool name, arguments, _meta, and MCP 2026 headers.
              const delegatedCall = yield* postMcp(
                "skald_skald",
                {
                  jsonrpc: "2.0",
                  id: 7,
                  method: "tools/call",
                  params: {
                    name: "tool_call",
                    arguments: {
                      name: "finding_respond",
                      arguments: {
                        findingId: "f-1",
                        message: "Fixed",
                        context: { region: "eu-west\u00e9" },
                      },
                      toolSummary: "Respond to finding",
                    },
                    _meta: { progressToken: "prog-7" },
                  },
                },
                {
                  "t3-tool-exposure": "deferred-proxy",
                  "mcp-session-id": "skald-sess-1",
                  "mcp-protocol-version": "2026-07-28",
                  "mcp-method": "tools/call",
                  "mcp-name": "tool_call",
                  "mcp-param-stale": "drop-me",
                },
              );
              assert.equal(delegatedCall.status, 200);
              const delegatedRpc = (yield* Effect.promise(() => delegatedCall.json())) as {
                result: { content: Array<{ text: string }> };
              };
              assert.deepEqual(JSON.parse(delegatedRpc.result.content[0]!.text), {
                called: "finding_respond",
                args: {
                  findingId: "f-1",
                  message: "Fixed",
                  context: { region: "eu-west\u00e9" },
                },
                meta: { progressToken: "prog-7" },
                mcpMethod: "tools/call",
                mcpName: "finding_respond",
                mcpParamFindingId: "f-1",
                mcpParamRegion: `=?base64?${Buffer.from("eu-west\u00e9", "utf8").toString("base64")}?=`,
                mcpParamStale: null,
              });
              assert.equal(upstreamForwardedCalls.length, 1);

              // Without MCP 2026 routing headers (older clients), tool_call does not synthesize them.
              const legacyCall = yield* postMcp(
                "skald_skald",
                {
                  jsonrpc: "2.0",
                  id: 71,
                  method: "tools/call",
                  params: {
                    name: "tool_call",
                    arguments: {
                      name: "finding_respond",
                      arguments: { findingId: "f-2", message: "Legacy" },
                    },
                  },
                },
                { "t3-tool-exposure": "deferred-proxy", "mcp-session-id": "skald-sess-1" },
              );
              assert.equal(legacyCall.status, 200);
              const legacyRpc = (yield* Effect.promise(() => legacyCall.json())) as {
                result: { content: Array<{ text: string }> };
              };
              assert.deepEqual(JSON.parse(legacyRpc.result.content[0]!.text), {
                called: "finding_respond",
                args: { findingId: "f-2", message: "Legacy" },
                mcpMethod: null,
                mcpName: null,
                mcpParamFindingId: null,
                mcpParamRegion: null,
                mcpParamStale: null,
              });
              assert.equal(upstreamForwardedCalls.length, 2);

              // Invalid tool_call payloads return JSON-RPC -32602 without calling upstream.
              const recursiveCall = yield* postMcp(
                "skald_skald",
                {
                  jsonrpc: "2.0",
                  id: 8,
                  method: "tools/call",
                  params: { name: "tool_call", arguments: { name: "tool_call" } },
                },
                { "t3-tool-exposure": "deferred-proxy" },
              );
              const recursiveRpc = (yield* Effect.promise(() => recursiveCall.json())) as {
                error?: { code: number };
              };
              assert.equal(recursiveRpc.error?.code, -32602);
              assert.equal(upstreamForwardedCalls.length, 2);

              // initialize invalidates the cache, and a subsequent tool_search lazily reloads tools/list
              // with tools/list routing headers (not the incoming tools/call headers) and MCP 2026 _meta.
              const countBeforeInit = listRequestCount;
              const reinit = yield* postMcp(
                "skald_skald",
                { jsonrpc: "2.0", id: 9, method: "initialize" },
                { "t3-tool-exposure": "deferred-proxy" },
              );
              assert.equal(reinit.status, 200);
              const lazySearch = yield* postMcp(
                "skald_skald",
                {
                  jsonrpc: "2.0",
                  id: 10,
                  method: "tools/call",
                  params: {
                    name: "tool_search",
                    arguments: { query: "finding_respond" },
                    _meta: {
                      progressToken: "prog-10",
                      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                      "io.modelcontextprotocol/clientCapabilities": {},
                    },
                  },
                },
                {
                  "t3-tool-exposure": "deferred-proxy",
                  "mcp-session-id": "skald-sess-1",
                  "mcp-protocol-version": "2026-07-28",
                  "mcp-method": "tools/call",
                  "mcp-name": "tool_search",
                  "mcp-param-stale": "drop-me",
                },
              );
              assert.equal(lazySearch.status, 200);
              const lazySearchRpc = (yield* Effect.promise(() => lazySearch.json())) as {
                result: { resultType?: string; content: Array<{ text: string }> };
              };
              assert.equal(lazySearchRpc.result.resultType, "complete");
              const parsedLazy = JSON.parse(lazySearchRpc.result.content[0]!.text) as {
                tools: Array<{ name: string }>;
              };
              assert.equal(parsedLazy.tools[0]?.name, "finding_respond");
              assert.isAbove(listRequestCount, countBeforeInit);

              // server/discover invalidates the cache, and a 2026-07-28 paginated tools/list preserves
              // params._meta across pages and keeps the 2026-07-28 result envelope without nextCursor.
              const countBeforeDiscover = listRequestCount;
              const discover = yield* postMcp(
                "skald_skald",
                {
                  jsonrpc: "2.0",
                  id: 11,
                  method: "server/discover",
                  params: {
                    _meta: {
                      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                      "io.modelcontextprotocol/clientCapabilities": {},
                    },
                  },
                },
                {
                  "t3-tool-exposure": "deferred-proxy",
                  "mcp-protocol-version": "2026-07-28",
                  "mcp-method": "server/discover",
                },
              );
              assert.equal(discover.status, 200);
              const postDiscoverSearch = yield* postMcp(
                "skald_skald",
                {
                  jsonrpc: "2.0",
                  id: 111,
                  method: "tools/call",
                  params: {
                    name: "tool_search",
                    arguments: { query: "finding_respond" },
                    _meta: {
                      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                      "io.modelcontextprotocol/clientCapabilities": {},
                    },
                  },
                },
                {
                  "t3-tool-exposure": "deferred-proxy",
                  "mcp-protocol-version": "2026-07-28",
                  "mcp-method": "tools/call",
                  "mcp-name": "tool_search",
                },
              );
              assert.equal(postDiscoverSearch.status, 200);
              assert.equal(listRequestCount, countBeforeDiscover + 2);
              const countBeforeList2026 = listRequestCount;
              const list2026 = yield* postMcp(
                "skald_skald",
                {
                  jsonrpc: "2.0",
                  id: 12,
                  method: "tools/list",
                  params: {
                    _meta: {
                      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                      "io.modelcontextprotocol/clientCapabilities": {},
                    },
                  },
                },
                {
                  "t3-tool-exposure": "deferred-proxy",
                  "mcp-protocol-version": "2026-07-28",
                  "mcp-method": "tools/list",
                },
              );
              assert.equal(list2026.status, 200);
              const list2026Body = (yield* Effect.promise(() => list2026.json())) as {
                result: {
                  resultType?: string;
                  ttlMs?: number;
                  cacheScope?: string;
                  nextCursor?: string;
                  _meta?: Record<string, unknown>;
                  tools: Array<{ name: string }>;
                };
              };
              assert.equal(list2026Body.result.resultType, "complete");
              assert.equal(list2026Body.result.ttlMs, 60_000);
              assert.equal(list2026Body.result.cacheScope, "private");
              assert.isUndefined(list2026Body.result.nextCursor);
              assert.deepEqual(list2026Body.result._meta, {
                "io.modelcontextprotocol/serverInfo": { name: "skald", version: "1.0.0" },
              });
              assert.deepEqual(
                list2026Body.result.tools.map((tool) => tool.name),
                ["tool_search", "tool_call"],
              );
              // Both page 1 and page 2 succeeded with MCP 2026-07-28 _meta preserved.
              assert.equal(listRequestCount, countBeforeList2026 + 2);

              // t3-tool-exposure is never leaked to upstream servers.
              assert.isTrue(upstreamSeenExposureHeaders.every((header) => header === null));
            }),
        );
      }),
  );
});
