import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpServerOAuth from "./McpServerOAuth.ts";

const MCP_URL = "https://skald-mcp.example.test/orgs/123/mcp";
const AUTH_ORIGIN = "https://auth.example.test";

interface MockHandlerContext {
  readonly method: string;
  readonly url: string;
  readonly body: string;
  readonly headers: Headers;
}

const makeMockHttpClient = (handler: (context: MockHandlerContext) => Effect.Effect<Response>) =>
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
          body,
          headers,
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

const makeLayer = (
  handler: (context: MockHandlerContext) => Effect.Effect<Response>,
  options?: McpServerOAuth.McpServerOAuthOptions,
) =>
  McpServerOAuth.__testing
    .layerWithOptions({ localOrigin: "http://127.0.0.1:4321", ...options })
    .pipe(
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-oauth-client-" })),
      Layer.provide(makeMockHttpClient(handler)),
      Layer.provide(NodeServices.layer),
      Layer.provide(NodeCrypto.layer),
    );

describe("McpServerOAuth", () => {
  it.effect(
    "discovers metadata, registers dynamically, exchanges PKCE code, and persists tokens",
    () =>
      Effect.gen(function* () {
        let registeredRedirectUri = "";
        let capturedTokenParams = "";

        const layer = makeLayer(({ method, url, body }) => {
          if (method === "GET" && url === MCP_URL) {
            return Effect.succeed(
              new Response("Unauthorized", {
                status: 401,
                headers: {
                  "www-authenticate": `Bearer resource_metadata="https://skald-mcp.example.test/.well-known/oauth-protected-resource/orgs/123/mcp", scope="mcp:tools"`,
                },
              }),
            );
          }
          if (
            method === "GET" &&
            url ===
              "https://skald-mcp.example.test/.well-known/oauth-protected-resource/orgs/123/mcp"
          ) {
            return Effect.succeed(
              jsonResponse({
                resource: MCP_URL,
                authorization_servers: [AUTH_ORIGIN],
                scopes_supported: ["mcp:tools"],
              }),
            );
          }
          if (method === "GET" && url === `${AUTH_ORIGIN}/.well-known/oauth-authorization-server`) {
            return Effect.succeed(
              jsonResponse({
                issuer: AUTH_ORIGIN,
                authorization_endpoint: `${AUTH_ORIGIN}/authorize`,
                token_endpoint: `${AUTH_ORIGIN}/token`,
                registration_endpoint: `${AUTH_ORIGIN}/register`,
                revocation_endpoint: `${AUTH_ORIGIN}/revoke`,
              }),
            );
          }
          if (method === "POST" && url === `${AUTH_ORIGIN}/register`) {
            const parsed = JSON.parse(body) as { redirect_uris: string[] };
            registeredRedirectUri = parsed.redirect_uris[0] ?? "";
            return Effect.succeed(jsonResponse({ client_id: "dcr-client-1" }, 201));
          }
          if (method === "POST" && url === `${AUTH_ORIGIN}/token`) {
            capturedTokenParams = body;
            return Effect.succeed(
              jsonResponse({
                access_token: "access-token-1",
                refresh_token: "refresh-token-1",
                token_type: "Bearer",
                expires_in: 3600,
              }),
            );
          }
          return Effect.succeed(new Response("Not found", { status: 404 }));
        });

        yield* Effect.gen(function* () {
          const oauth = yield* McpServerOAuth.McpServerOAuth;
          const target = { serverName: "skald", url: MCP_URL };

          assert.deepEqual(yield* oauth.getStatus(target), { status: "none", signedInAt: null });

          const started = yield* oauth.start({ target });
          assert.isNotNull(started.authorizationUrl);
          assert.isNull(started.signedInAt);
          assert.isFalse(started.autoCallback);
          assert.equal(registeredRedirectUri, "http://127.0.0.1:4321/oauth/mcp-client/callback");

          const authUrl = new URL(started.authorizationUrl!);
          assert.equal(authUrl.origin, AUTH_ORIGIN);
          assert.equal(authUrl.pathname, "/authorize");
          assert.equal(authUrl.searchParams.get("client_id"), "dcr-client-1");
          assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
          assert.equal(authUrl.searchParams.get("resource"), MCP_URL);
          assert.equal(authUrl.searchParams.get("scope"), "mcp:tools");
          const state = authUrl.searchParams.get("state")!;
          assert.equal(started.flowId, state);

          const callback = `http://127.0.0.1:4321/oauth/mcp-client/callback?code=auth-code-xyz&state=${state}`;
          const completed = yield* oauth.completeFromCallbackUrl({
            serverName: "skald",
            callbackUrl: callback,
          });
          assert.equal(completed.url, MCP_URL);

          const tokenParams = new URLSearchParams(capturedTokenParams);
          assert.equal(tokenParams.get("grant_type"), "authorization_code");
          assert.equal(tokenParams.get("code"), "auth-code-xyz");
          assert.equal(tokenParams.get("client_id"), "dcr-client-1");
          assert.isNotEmpty(tokenParams.get("code_verifier") ?? "");

          // Re-submitting the same completed callback URL is idempotent.
          const second = yield* oauth.completeFromCallbackUrl({
            serverName: "skald",
            callbackUrl: callback,
          });
          assert.equal(second.signedInAt, completed.signedInAt);

          assert.equal(yield* oauth.getAccessToken(target), "access-token-1");
          assert.equal((yield* oauth.getStatus(target)).status, "signed-in");

          // Starting again while signed in short-circuits immediately.
          const alreadySignedIn = yield* oauth.start({ target });
          assert.isNull(alreadySignedIn.authorizationUrl);
          assert.equal(alreadySignedIn.signedInAt, completed.signedInAt);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("auto-completes via HTTP callback when browser callbackOrigin is HTTPS", () =>
    Effect.gen(function* () {
      const layer = makeLayer(({ method, url }) => {
        if (method === "GET" && url === `${AUTH_ORIGIN}/.well-known/oauth-authorization-server`) {
          return Effect.succeed(
            jsonResponse({
              authorization_endpoint: `${AUTH_ORIGIN}/authorize`,
              token_endpoint: `${AUTH_ORIGIN}/token`,
              registration_endpoint: `${AUTH_ORIGIN}/register`,
            }),
          );
        }
        if (method === "GET" && url.includes("/.well-known/oauth-protected-resource")) {
          return Effect.succeed(
            jsonResponse({
              resource: MCP_URL,
              authorization_servers: [AUTH_ORIGIN],
            }),
          );
        }
        if (method === "POST" && url === `${AUTH_ORIGIN}/register`) {
          return Effect.succeed(jsonResponse({ client_id: "dcr-https-client" }, 201));
        }
        if (method === "POST" && url === `${AUTH_ORIGIN}/token`) {
          return Effect.succeed(
            jsonResponse({
              access_token: "https-access-token",
              refresh_token: "https-refresh-token",
              expires_in: 3600,
            }),
          );
        }
        return Effect.succeed(new Response("Not found", { status: 404 }));
      });

      yield* Effect.gen(function* () {
        const oauth = yield* McpServerOAuth.McpServerOAuth;
        const target = { serverName: "skald", url: MCP_URL };
        const started = yield* oauth.start({
          target,
          callbackOrigin: "https://atli-dev-01.tail.ts.net",
        });
        assert.isTrue(started.autoCallback);
        assert.isNotNull(started.flowId);
        const authUrl = new URL(started.authorizationUrl!);
        assert.equal(
          authUrl.searchParams.get("redirect_uri"),
          "https://atli-dev-01.tail.ts.net/oauth/mcp-client/callback",
        );

        const waitFiber = yield* Effect.forkChild(
          oauth.waitForFlow({ serverName: "skald", flowId: started.flowId! }),
        );
        const httpResult = yield* oauth.completeFromHttpCallback({
          state: started.flowId!,
          code: "browser-code-1",
          error: undefined,
          errorDescription: undefined,
        });
        assert.isTrue(httpResult.ok);
        assert.equal(httpResult.serverName, "skald");

        const waited = yield* Fiber.join(waitFiber);
        assert.isNotEmpty(waited.signedInAt);
        assert.equal(yield* oauth.getAccessToken(target), "https-access-token");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("refreshes expiring tokens single-flight and revokes on signOut", () =>
    Effect.gen(function* () {
      let refreshCalls = 0;
      let revokedToken = "";
      const refreshGate = yield* Deferred.make<void>();
      const refreshStarted = yield* Deferred.make<void>();

      const layer = makeLayer(({ method, url, body }) => {
        if (method === "GET" && url.includes("/.well-known/oauth-protected-resource")) {
          return Effect.succeed(
            jsonResponse({ resource: MCP_URL, authorization_servers: [AUTH_ORIGIN] }),
          );
        }
        if (method === "GET" && url === `${AUTH_ORIGIN}/.well-known/oauth-authorization-server`) {
          return Effect.succeed(
            jsonResponse({
              authorization_endpoint: `${AUTH_ORIGIN}/authorize`,
              token_endpoint: `${AUTH_ORIGIN}/token`,
              revocation_endpoint: `${AUTH_ORIGIN}/revoke`,
            }),
          );
        }
        if (method === "POST" && url === `${AUTH_ORIGIN}/token`) {
          const params = new URLSearchParams(body);
          if (params.get("grant_type") === "authorization_code") {
            assert.equal(params.get("client_id"), "pre-client");
            assert.equal(params.get("client_secret"), "pre-secret");
            return Effect.succeed(
              jsonResponse({
                access_token: "short-lived-token",
                refresh_token: "refresh-1",
                expires_in: 120,
              }),
            );
          }
          if (params.get("grant_type") === "refresh_token") {
            refreshCalls += 1;
            return Deferred.succeed(refreshStarted, undefined).pipe(
              Effect.andThen(Deferred.await(refreshGate)),
              Effect.as(
                jsonResponse({
                  access_token: "refreshed-token-2",
                  refresh_token: "refresh-2",
                  expires_in: 3600,
                }),
              ),
            );
          }
        }
        if (method === "POST" && url === `${AUTH_ORIGIN}/revoke`) {
          revokedToken = new URLSearchParams(body).get("token") ?? "";
          return Effect.succeed(new Response(null, { status: 200 }));
        }
        return Effect.succeed(new Response("Not found", { status: 404 }));
      });

      yield* Effect.gen(function* () {
        const oauth = yield* McpServerOAuth.McpServerOAuth;
        const target = {
          serverName: "skald",
          url: MCP_URL,
          clientId: "pre-client",
          clientSecret: "pre-secret",
        };
        const started = yield* oauth.start({ target });
        yield* oauth.completeFromHttpCallback({
          state: started.flowId!,
          code: "code-1",
          error: undefined,
          errorDescription: undefined,
        });
        assert.equal(yield* oauth.getAccessToken(target), "short-lived-token");

        // Advance past refresh margin (120s expiry - 60s margin = 60s).
        yield* TestClock.adjust("70 seconds");

        const first = yield* Effect.forkChild(oauth.getAccessToken(target));
        const second = yield* Effect.forkChild(oauth.getAccessToken(target));
        yield* Deferred.await(refreshStarted);
        yield* Deferred.succeed(refreshGate, undefined);

        assert.equal(yield* Fiber.join(first), "refreshed-token-2");
        assert.equal(yield* Fiber.join(second), "refreshed-token-2");
        assert.equal(refreshCalls, 1);

        yield* oauth.signOut(target);
        assert.equal(revokedToken, "refresh-2");
        assert.isUndefined(yield* oauth.getAccessToken(target));
        assert.deepEqual(yield* oauth.getStatus(target), { status: "none", signedInAt: null });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "marks server needs-auth and clears credentials when refresh is rejected with 400",
    () =>
      Effect.gen(function* () {
        const layer = makeLayer(({ method, url, body }) => {
          if (method === "GET" && url.includes("/.well-known/oauth-protected-resource")) {
            return Effect.succeed(
              jsonResponse({ resource: MCP_URL, authorization_servers: [AUTH_ORIGIN] }),
            );
          }
          if (method === "GET" && url === `${AUTH_ORIGIN}/.well-known/oauth-authorization-server`) {
            return Effect.succeed(
              jsonResponse({
                authorization_endpoint: `${AUTH_ORIGIN}/authorize`,
                token_endpoint: `${AUTH_ORIGIN}/token`,
                registration_endpoint: `${AUTH_ORIGIN}/register`,
              }),
            );
          }
          if (method === "POST" && url === `${AUTH_ORIGIN}/register`) {
            return Effect.succeed(jsonResponse({ client_id: "c1" }, 201));
          }
          if (method === "POST" && url === `${AUTH_ORIGIN}/token`) {
            const params = new URLSearchParams(body);
            if (params.get("grant_type") === "authorization_code") {
              return Effect.succeed(
                jsonResponse({
                  access_token: "token-1",
                  refresh_token: "bad-refresh",
                  expires_in: 3600,
                }),
              );
            }
            return Effect.succeed(jsonResponse({ error: "invalid_grant" }, 400));
          }
          return Effect.succeed(new Response("Not found", { status: 404 }));
        });

        yield* Effect.gen(function* () {
          const oauth = yield* McpServerOAuth.McpServerOAuth;
          const target = { serverName: "skald", url: MCP_URL };
          const started = yield* oauth.start({ target });
          yield* oauth.completeFromHttpCallback({
            state: started.flowId!,
            code: "code-1",
            error: undefined,
            errorDescription: undefined,
          });

          const forced = yield* oauth.getAccessToken(target, { forceRefresh: true });
          assert.isUndefined(forced);
          assert.deepEqual(yield* oauth.getStatus(target), {
            status: "needs-auth",
            signedInAt: null,
          });
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "uses client ID metadata document (CIMD) when advertised without DCR and keeps loopback callback for foreign origins",
    () =>
      Effect.gen(function* () {
        let capturedTokenParams = "";
        const cimdHandler = ({ method, url, body }: MockHandlerContext) => {
          if (method === "GET" && url.includes("/.well-known/oauth-protected-resource")) {
            return Effect.succeed(
              jsonResponse({
                resource: MCP_URL,
                authorization_servers: [AUTH_ORIGIN],
                scopes_supported: ["skald-mcp"],
              }),
            );
          }
          if (method === "GET" && url === `${AUTH_ORIGIN}/.well-known/oauth-authorization-server`) {
            return Effect.succeed(
              jsonResponse({
                issuer: AUTH_ORIGIN,
                authorization_endpoint: `${AUTH_ORIGIN}/authorize`,
                token_endpoint: `${AUTH_ORIGIN}/token`,
                client_id_metadata_document_supported: true,
              }),
            );
          }
          if (method === "POST" && url === `${AUTH_ORIGIN}/token`) {
            capturedTokenParams = body;
            return Effect.succeed(
              jsonResponse({
                access_token: "cimd-access-token",
                refresh_token: "cimd-refresh-token",
                expires_in: 3600,
              }),
            );
          }
          return Effect.succeed(new Response("Not found", { status: 404 }));
        };

        // Default hosted CIMD: loopback callback auto-completes, foreign HTTPS origin falls back to loopback paste flow.
        yield* Effect.gen(function* () {
          const oauth = yield* McpServerOAuth.McpServerOAuth;
          const target = { serverName: "skald", url: MCP_URL };

          const remote = yield* oauth.start({
            target,
            callbackOrigin: "https://mac.tail123.ts.net",
          });
          assert.isFalse(remote.autoCallback);
          const remoteAuth = new URL(remote.authorizationUrl!);
          assert.equal(
            remoteAuth.searchParams.get("client_id"),
            McpServerOAuth.DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL,
          );
          assert.equal(
            remoteAuth.searchParams.get("redirect_uri"),
            "http://127.0.0.1:4321/oauth/mcp-client/callback",
          );

          const local = yield* oauth.start({
            target,
            callbackOrigin: "http://127.0.0.1:4321",
          });
          assert.isTrue(local.autoCallback);
          const localAuth = new URL(local.authorizationUrl!);
          assert.equal(
            localAuth.searchParams.get("client_id"),
            McpServerOAuth.DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL,
          );
          assert.equal(
            localAuth.searchParams.get("redirect_uri"),
            "http://127.0.0.1:4321/oauth/mcp-client/callback",
          );

          const finished = yield* oauth.completeFromHttpCallback({
            state: local.flowId!,
            code: "cimd-code-1",
            error: undefined,
            errorDescription: undefined,
          });
          assert.isTrue(finished.ok);
          const tokenParams = new URLSearchParams(capturedTokenParams);
          assert.equal(
            tokenParams.get("client_id"),
            McpServerOAuth.DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL,
          );
          assert.equal(yield* oauth.getAccessToken(target), "cimd-access-token");
        }).pipe(Effect.provide(makeLayer(cimdHandler)));

        // Self-hosted HTTPS CIMD allows automatic callback on its matching origin.
        yield* Effect.gen(function* () {
          const oauth = yield* McpServerOAuth.McpServerOAuth;
          const started = yield* oauth.start({
            target: { serverName: "skald", url: MCP_URL },
            callbackOrigin: "https://skald.example.com",
          });
          assert.isTrue(started.autoCallback);
          const authUrl = new URL(started.authorizationUrl!);
          assert.equal(
            authUrl.searchParams.get("client_id"),
            "https://skald.example.com/oauth/mcp-client/metadata.json",
          );
          assert.equal(
            authUrl.searchParams.get("redirect_uri"),
            "https://skald.example.com/oauth/mcp-client/callback",
          );
        }).pipe(
          Effect.provide(
            makeLayer(cimdHandler, {
              clientMetadataUrl: "https://skald.example.com/oauth/mcp-client/metadata.json",
            }),
          ),
        );
      }),
  );
});
