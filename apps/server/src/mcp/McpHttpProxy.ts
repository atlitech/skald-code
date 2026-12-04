import {
  mcpServerVariableRecord,
  type ProviderInstanceId,
  type ResolvedMcpServer,
  type ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpProxiedHttpTarget } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { MCP_HTTP_PROXY_PREFIX } from "../httpCors.ts";
import * as McpServerOAuth from "./McpServerOAuth.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";

const UPSTREAM_REQUEST_TIMEOUT = Duration.minutes(5);
const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "last-event-id",
  "mcp-method",
  "mcp-name",
  "mcp-protocol-version",
  "mcp-session-id",
] as const;
const FORWARDED_RESPONSE_HEADERS = [
  "cache-control",
  "content-type",
  "mcp-protocol-version",
  "mcp-session-id",
  "x-accel-buffering",
] as const;

export interface McpHttpProxyAuthRequiredEvent {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerSessionId: string;
  readonly serverName: string;
  readonly url: string;
}

export class McpHttpProxyAuthNotifier extends Context.Service<
  McpHttpProxyAuthNotifier,
  {
    readonly notifyAuthRequired: (event: McpHttpProxyAuthRequiredEvent) => Effect.Effect<void>;
  }
>()("t3/mcp/McpHttpProxy/McpHttpProxyAuthNotifier") {}

export function hasStaticAuthorizationHeader(
  headers: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
    readonly valueRedacted?: boolean | undefined;
  }>,
): boolean {
  return headers.some(
    (header) =>
      header.name.toLowerCase() === "authorization" &&
      (header.value.length > 0 || header.valueRedacted === true),
  );
}

function mcpProxyBaseUrlFromEndpoint(mcpEndpoint: string): string {
  const url = new URL(mcpEndpoint);
  return `${url.origin}${MCP_HTTP_PROXY_PREFIX.replace(/\/$/, "")}`;
}

function mcpProxyServerUrl(mcpEndpoint: string, serverName: string): string {
  return `${mcpProxyBaseUrlFromEndpoint(mcpEndpoint)}/${encodeURIComponent(serverName)}`;
}

export function isMcpProxyUrl(url: string): boolean {
  try {
    return new URL(url).pathname.startsWith(MCP_HTTP_PROXY_PREFIX);
  } catch {
    return false;
  }
}

/**
 * Rewrites OAuth-eligible HTTP MCP servers (those without a static Authorization header) to point
 * through Skald Code's authenticated local proxy so one OAuth sign-in works across every provider.
 */
export function rewriteMcpServersForProxy(input: {
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  readonly mcpEndpoint: string;
  readonly authorizationHeader: string;
}): {
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  readonly proxyTargets: Map<string, McpProxiedHttpTarget>;
  readonly registerProxyTarget: (target: McpProxiedHttpTarget) => string;
} {
  const proxyTargets = new Map<string, McpProxiedHttpTarget>();
  const registerProxyTarget = (target: McpProxiedHttpTarget): string => {
    proxyTargets.set(target.name, target);
    return mcpProxyServerUrl(input.mcpEndpoint, target.name);
  };

  const rewritten = input.servers.map((server): ResolvedMcpServer => {
    if (server.transport.type !== "http") return server;
    if (isMcpProxyUrl(server.transport.url)) return server;
    if (hasStaticAuthorizationHeader(server.transport.headers)) return server;
    if (!McpServerOAuth.isAllowedOAuthEndpointUrl(server.transport.url)) return server;

    const proxyUrl = registerProxyTarget({
      name: server.name,
      url: server.transport.url,
      headers: mcpServerVariableRecord(server.transport.headers),
      clientId: server.transport.oauth?.clientId,
      clientSecret:
        server.transport.oauth?.clientSecret?.value &&
        server.transport.oauth.clientSecret.value.length > 0
          ? server.transport.oauth.clientSecret.value
          : undefined,
    });

    return {
      name: server.name,
      transport: {
        type: "http",
        url: proxyUrl,
        headers: [
          {
            name: "Authorization",
            value: input.authorizationHeader,
            sensitive: true,
          },
        ],
      },
    };
  });

  return { servers: rewritten, proxyTargets, registerProxyTarget };
}

function buildUpstreamUrl(targetUrl: string, incomingRequestUrl: string): string {
  const incoming = new URL(incomingRequestUrl, "http://localhost");
  if (!incoming.search) return targetUrl;
  const target = new URL(targetUrl);
  for (const [key, value] of incoming.searchParams) {
    target.searchParams.set(key, value);
  }
  return target.toString();
}

function extractServerName(requestUrl: string): string | undefined {
  const pathname = new URL(requestUrl, "http://localhost").pathname;
  if (!pathname.startsWith(MCP_HTTP_PROXY_PREFIX)) return undefined;
  const raw = pathname.slice(MCP_HTTP_PROXY_PREFIX.length);
  if (!raw || raw.includes("/")) return undefined;
  try {
    const decoded = decodeURIComponent(raw);
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
}

interface ProxyHandlerDeps {
  readonly sessionRegistry: McpSessionRegistry.McpSessionRegistry["Service"];
  readonly mcpSessions: McpProviderSessions.McpProviderSessions["Service"];
  readonly oauth: McpServerOAuth.McpServerOAuth["Service"];
  readonly httpClient: HttpClient.HttpClient;
  readonly notifier: Option.Option<McpHttpProxyAuthNotifier["Service"]>;
}

const makeProxyHandler = (deps: ProxyHandlerDeps) =>
  Effect.fn("McpHttpProxy.handle")(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.headers.origin !== undefined) {
      return HttpServerResponse.text("Forbidden", { status: 403 });
    }
    const serverName = extractServerName(request.url);
    if (serverName === undefined) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const rawToken = parseBearerToken(request);
    if (rawToken === null) {
      return HttpServerResponse.text("Unauthorized", { status: 401 });
    }

    const scope = yield* deps.sessionRegistry.resolve(rawToken);
    if (scope === undefined) {
      return HttpServerResponse.text("Unauthorized", { status: 401 });
    }

    const session = yield* deps.mcpSessions.read(scope.thread.threadId);
    if (session === undefined || session.providerSessionId !== scope.thread.providerSessionId) {
      return HttpServerResponse.text("Unauthorized", { status: 401 });
    }

    const target = session.proxyTargets?.get(serverName);
    if (target === undefined) {
      return HttpServerResponse.text("Unknown MCP server", { status: 404 });
    }

    const method = request.method.toUpperCase();
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      return HttpServerResponse.empty({ status: 405 });
    }

    const bodyBytes =
      method === "POST" || method === "DELETE"
        ? yield* request.arrayBuffer.pipe(
            Effect.map((buffer) => new Uint8Array(buffer)),
            Effect.orElseSucceed(() => new Uint8Array(0)),
          )
        : undefined;

    const upstreamUrl = buildUpstreamUrl(target.url, request.url);
    const oauthTarget: McpServerOAuth.McpServerOAuthTarget = {
      serverName: target.name,
      url: target.url,
      clientId: target.clientId,
      clientSecret: target.clientSecret,
    };

    const executeUpstream = Effect.fn("McpHttpProxy.executeUpstream")(function* (
      accessToken: string | undefined,
    ) {
      let outbound = HttpClientRequest.make(method as "GET" | "POST" | "DELETE")(upstreamUrl);
      for (const [name, value] of Object.entries(target.headers)) {
        if (name.toLowerCase() === "authorization") continue;
        outbound = HttpClientRequest.setHeader(outbound, name, value);
      }
      for (const name of FORWARDED_REQUEST_HEADERS) {
        const value = request.headers[name];
        if (value !== undefined) {
          outbound = HttpClientRequest.setHeader(outbound, name, value);
        }
      }
      if (accessToken !== undefined) {
        outbound = HttpClientRequest.setHeader(outbound, "authorization", `Bearer ${accessToken}`);
      }
      if (bodyBytes !== undefined && bodyBytes.byteLength > 0) {
        outbound = HttpClientRequest.setBody(
          outbound,
          HttpBody.uint8Array(bodyBytes, request.headers["content-type"] ?? "application/json"),
        );
      }
      return yield* deps.httpClient
        .execute(outbound)
        .pipe(
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.timeout(UPSTREAM_REQUEST_TIMEOUT),
        );
    });

    const initialToken = yield* deps.oauth.getAccessToken(oauthTarget);
    let upstream = yield* executeUpstream(initialToken).pipe(Effect.orElseSucceed(() => null));

    if (upstream === null) {
      return HttpServerResponse.text("Bad Gateway", { status: 502 });
    }

    if (upstream.status === 401 && initialToken !== undefined) {
      const refreshedToken = yield* deps.oauth.getAccessToken(oauthTarget, { forceRefresh: true });
      if (refreshedToken !== undefined && refreshedToken !== initialToken) {
        const retried = yield* executeUpstream(refreshedToken).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (retried !== null) {
          upstream = retried;
        }
      }
    }

    if (upstream.status === 401) {
      yield* deps.oauth.recordAuthChallenge(oauthTarget, upstream.headers["www-authenticate"]);
      const noticeServerName = target.displayName ?? target.name;
      if (Option.isSome(deps.notifier)) {
        yield* deps.notifier.value
          .notifyAuthRequired({
            threadId: scope.thread.threadId,
            providerInstanceId: scope.thread.providerInstanceId,
            providerSessionId: scope.thread.providerSessionId,
            serverName: noticeServerName,
            url: target.url,
          })
          .pipe(Effect.ignore);
      }
      // Strip WWW-Authenticate so providers like Claude/Codex don't trigger a competing native OAuth flow.
      return HttpServerResponse.text(
        `MCP server ${noticeServerName} requires sign-in in Skald Code.`,
        {
          status: 401,
        },
      );
    }

    const responseHeaders: Record<string, string> = {};
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = upstream.headers[name];
      if (value !== undefined) {
        responseHeaders[name] = value;
      }
    }

    return HttpServerResponse.stream(upstream.stream, {
      status: upstream.status,
      headers: responseHeaders,
    });
  });

const routeLayerWithHttpClient = Layer.unwrap(
  Effect.gen(function* () {
    const deps: ProxyHandlerDeps = {
      sessionRegistry: yield* McpSessionRegistry.McpSessionRegistry,
      mcpSessions: yield* McpProviderSessions.McpProviderSessions,
      oauth: yield* McpServerOAuth.McpServerOAuth,
      httpClient: yield* HttpClient.HttpClient,
      notifier: yield* Effect.serviceOption(McpHttpProxyAuthNotifier),
    };
    const handler = makeProxyHandler(deps)();
    return Layer.mergeAll(
      HttpRouter.add("POST", `${MCP_HTTP_PROXY_PREFIX}:serverName`, handler),
      HttpRouter.add("GET", `${MCP_HTTP_PROXY_PREFIX}:serverName`, handler),
      HttpRouter.add("DELETE", `${MCP_HTTP_PROXY_PREFIX}:serverName`, handler),
    );
  }),
);

export const routeLayer = routeLayerWithHttpClient.pipe(Layer.provide(FetchHttpClient.layer));

export const __testing = {
  routeLayerWithHttpClient,
};
