import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  McpServerName,
  ProviderInstanceId,
  ThreadId,
  type ResolvedMcpServer,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  Etag,
  HttpClient,
  HttpClientResponse,
  HttpPlatform,
  HttpRouter,
  HttpServer,
} from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpProxy from "./McpHttpProxy.ts";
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
                    },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": "upstream-sess-1",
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
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: { name: "list_items", arguments: {} },
                }),
              });
              assert.equal(afterSignIn.status, 200);
              assert.equal(afterSignIn.headers.get("mcp-session-id"), "upstream-sess-1");
              assert.deepEqual(yield* Effect.promise(() => afterSignIn.json()), {
                jsonrpc: "2.0",
                id: 1,
                result: {
                  ok: true,
                  xOrg: "atli",
                  method: "tools/call",
                  name: "list_items",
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
                result: { ok: true, xOrg: "atli", method: "server/discover", name: null },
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
});
