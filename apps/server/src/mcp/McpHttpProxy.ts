// oxlint-disable effecttsgo/global-json-in-effect -- These MCP messages have opaque JSON payloads.
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { mcpServerVariableRecord, type ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  MCP_TOOL_EXPOSURE_HEADER,
  parseMcpToolExposureMode,
  type McpProxiedHttpTarget,
} from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { MCP_HTTP_PROXY_PREFIX } from "../httpCors.ts";
import {
  buildDeferredProxyTools,
  DEFERRED_PROXY_MAX_LIST_PAGES,
  encodeMcpHeaderValue,
  extractJsonRpcResponse,
  extractMcpParamHeaders,
  jsonRpcErrorResponse,
  jsonRpcSuccessResponse,
  parseJsonRpcObject,
  parseToolsListResult,
  searchProxiedTools,
  shouldDeferProxiedTools,
  type ProxiedMcpTool,
} from "./McpProxyToolExposure.ts";
import * as McpServerOAuth from "./McpServerOAuth.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { TOOL_CALL, TOOL_SEARCH } from "./McpToolExposure.ts";

const UPSTREAM_REQUEST_TIMEOUT = Duration.minutes(5);
const MAX_CACHED_CATALOGS = 256;
const FORWARDED_REQUEST_HEADERS = new Set(["accept", "content-type", "last-event-id"]);
// MCP 2026-07-28 servers reject a call whose mcp-* headers are missing, and tools choose
// their own Mcp-Param-<name> headers, so every mcp-* header passes through.
const isForwardedRequestHeader = (name: string) =>
  name.startsWith("mcp-") || FORWARDED_REQUEST_HEADERS.has(name);
const isToolCallRoutingHeader = (name: string) =>
  name === "mcp-name" || name.startsWith("mcp-param-");
const FORWARDED_RESPONSE_HEADERS = [
  "cache-control",
  "content-type",
  "mcp-protocol-version",
  "mcp-session-id",
  "retry-after",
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

type CachedProxyCatalog =
  | { readonly deferred: false }
  | { readonly deferred: true; readonly tools: ReadonlyArray<ProxiedMcpTool> };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function forwardedResponseHeaders(
  headers: Record<string, string | undefined>,
): Record<string, string> {
  const responseHeaders: Record<string, string> = {};
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = headers[name];
    if (value !== undefined) {
      responseHeaders[name] = value;
    }
  }
  return responseHeaders;
}

function sessionResponseHeaders(
  headers: Record<string, string | undefined>,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (headers["mcp-session-id"] !== undefined) {
    result["mcp-session-id"] = headers["mcp-session-id"];
  }
  if (headers["mcp-protocol-version"] !== undefined) {
    result["mcp-protocol-version"] = headers["mcp-protocol-version"];
  }
  return result;
}

function jsonRpcHttpResponse(
  payload: Record<string, unknown>,
  headers: Record<string, string | undefined> = {},
): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.text(JSON.stringify(payload), {
    status: 200,
    headers: {
      ...sessionResponseHeaders(headers),
      "content-type": "application/json",
    },
  });
}

const makeProxyHandler = (deps: ProxyHandlerDeps) => {
  const catalogs = new Map<string, CachedProxyCatalog>();
  const setCatalog = (key: string, entry: CachedProxyCatalog) => {
    catalogs.delete(key);
    catalogs.set(key, entry);
    for (const oldest of catalogs.keys()) {
      if (catalogs.size <= MAX_CACHED_CATALOGS) break;
      catalogs.delete(oldest);
    }
  };

  return Effect.fn("McpHttpProxy.handle")(function* () {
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

    const sendUpstream = Effect.fn("McpHttpProxy.sendUpstream")(function* (input: {
      readonly method: "GET" | "POST" | "DELETE";
      readonly bodyBytes?: Uint8Array | undefined;
      readonly headerOverrides?: Readonly<Record<string, string | undefined>> | undefined;
      readonly omitRequestHeaders?: ((name: string) => boolean) | undefined;
    }) {
      const executeUpstream = Effect.fn("McpHttpProxy.executeUpstream")(function* (
        accessToken: string | undefined,
      ) {
        let outbound = HttpClientRequest.make(input.method)(upstreamUrl);
        for (const [name, value] of Object.entries(target.headers)) {
          if (name.toLowerCase() === "authorization") continue;
          outbound = HttpClientRequest.setHeader(outbound, name, value);
        }
        for (const [name, value] of Object.entries(request.headers)) {
          if (isForwardedRequestHeader(name) && !(input.omitRequestHeaders?.(name) ?? false)) {
            outbound = HttpClientRequest.setHeader(outbound, name, value);
          }
        }
        if (input.headerOverrides !== undefined) {
          for (const [name, value] of Object.entries(input.headerOverrides)) {
            if (value !== undefined) {
              outbound = HttpClientRequest.setHeader(outbound, name, value);
            }
          }
        }
        if (accessToken !== undefined) {
          outbound = HttpClientRequest.setHeader(
            outbound,
            "authorization",
            `Bearer ${accessToken}`,
          );
        }
        if (input.bodyBytes !== undefined && input.bodyBytes.byteLength > 0) {
          outbound = HttpClientRequest.setBody(
            outbound,
            HttpBody.uint8Array(
              input.bodyBytes,
              request.headers["content-type"] ?? "application/json",
            ),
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
        return {
          _tag: "response" as const,
          response: HttpServerResponse.text("Bad Gateway", { status: 502 }),
        };
      }

      if (upstream.status === 401 && initialToken !== undefined) {
        const refreshedToken = yield* deps.oauth.getAccessToken(oauthTarget, {
          forceRefresh: true,
        });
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
        return {
          _tag: "response" as const,
          response: HttpServerResponse.text(
            `MCP server ${noticeServerName} requires sign-in in Skald Code.`,
            {
              status: 401,
            },
          ),
        };
      }

      return { _tag: "upstream" as const, upstream };
    });

    const catalogKey = `${scope.thread.providerSessionId}\0${serverName}\0${target.url}`;
    const toolExposure = parseMcpToolExposureMode(request.headers[MCP_TOOL_EXPOSURE_HEADER]);
    const rpcRequest = method === "POST" ? parseJsonRpcObject(bodyBytes) : undefined;
    const requestMeta =
      isRecord(rpcRequest?.params) && isRecord(rpcRequest.params._meta)
        ? rpcRequest.params._meta
        : undefined;

    if (
      method === "DELETE" ||
      rpcRequest?.method === "initialize" ||
      rpcRequest?.method === "server/discover"
    ) {
      catalogs.delete(catalogKey);
    }

    const fetchAndCacheToolsList = Effect.fn("McpHttpProxy.fetchAndCacheToolsList")(function* (
      requestId: unknown,
      firstPageBody: Uint8Array,
      pageMeta?: Record<string, unknown> | undefined,
    ) {
      const toolsListHeaderOverrides =
        request.headers["mcp-method"] !== undefined ? { "mcp-method": "tools/list" } : undefined;
      const firstResult = yield* sendUpstream({
        method: "POST",
        bodyBytes: firstPageBody,
        omitRequestHeaders: isToolCallRoutingHeader,
        headerOverrides: toolsListHeaderOverrides,
      });
      if (firstResult._tag === "response") {
        return { _tag: "early" as const, response: firstResult.response };
      }
      const firstUpstream = firstResult.upstream;
      const firstHeaders = forwardedResponseHeaders(firstUpstream.headers);
      const firstBytes = yield* firstUpstream.arrayBuffer.pipe(
        Effect.map((buffer) => new Uint8Array(buffer)),
        Effect.orElseSucceed(() => new Uint8Array(0)),
      );
      if (firstUpstream.status !== 200) {
        return {
          _tag: "passthrough" as const,
          response: HttpServerResponse.uint8Array(firstBytes, {
            status: firstUpstream.status,
            headers: firstHeaders,
          }),
        };
      }
      const firstRpc = extractJsonRpcResponse(
        firstBytes,
        firstUpstream.headers["content-type"],
        requestId,
      );
      const firstParsed = firstRpc === undefined ? undefined : parseToolsListResult(firstRpc);
      if (firstParsed === undefined) {
        return {
          _tag: "passthrough" as const,
          response: HttpServerResponse.uint8Array(firstBytes, {
            status: firstUpstream.status,
            headers: firstHeaders,
          }),
        };
      }

      const allTools: Array<ProxiedMcpTool> = [...firstParsed.tools];
      const {
        tools: _firstTools,
        nextCursor: _firstNextCursor,
        ...resultEnvelope
      } = isRecord(firstRpc?.result) ? firstRpc.result : {};
      let nextCursor = firstParsed.nextCursor;
      let hadMultiplePages = false;
      const seenCursors = new Set<string>();
      const sessionId =
        firstUpstream.headers["mcp-session-id"] ?? request.headers["mcp-session-id"];
      const protocolVersion =
        firstUpstream.headers["mcp-protocol-version"] ?? request.headers["mcp-protocol-version"];

      for (
        let page = 1;
        nextCursor !== undefined && page < DEFERRED_PROXY_MAX_LIST_PAGES;
        page += 1
      ) {
        if (seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        hadMultiplePages = true;
        const pageRequestBody = new TextEncoder().encode(
          JSON.stringify({
            jsonrpc: "2.0",
            id: requestId,
            method: "tools/list",
            params: {
              cursor: nextCursor,
              ...(pageMeta === undefined ? {} : { _meta: pageMeta }),
            },
          }),
        );
        const pageResult = yield* sendUpstream({
          method: "POST",
          bodyBytes: pageRequestBody,
          omitRequestHeaders: isToolCallRoutingHeader,
          headerOverrides: {
            ...toolsListHeaderOverrides,
            "mcp-session-id": sessionId,
            "mcp-protocol-version": protocolVersion,
          },
        });
        if (pageResult._tag === "response") {
          return { _tag: "early" as const, response: pageResult.response };
        }
        const pageUpstream = pageResult.upstream;
        if (pageUpstream.status !== 200) break;
        const pageBytes = yield* pageUpstream.arrayBuffer.pipe(
          Effect.map((buffer) => new Uint8Array(buffer)),
          Effect.orElseSucceed(() => new Uint8Array(0)),
        );
        const pageRpc = extractJsonRpcResponse(
          pageBytes,
          pageUpstream.headers["content-type"],
          requestId,
        );
        const pageParsed = pageRpc === undefined ? undefined : parseToolsListResult(pageRpc);
        if (pageParsed === undefined) break;
        allTools.push(...pageParsed.tools);
        nextCursor = pageParsed.nextCursor;
      }

      const deferred = shouldDeferProxiedTools(allTools);
      setCatalog(catalogKey, deferred ? { deferred: true, tools: allTools } : { deferred: false });
      return {
        _tag: "loaded" as const,
        deferred,
        tools: allTools,
        resultEnvelope,
        hadMultiplePages,
        firstBytes,
        firstStatus: firstUpstream.status,
        firstHeaders,
      };
    });

    if (
      toolExposure === "deferred-proxy" &&
      rpcRequest !== undefined &&
      rpcRequest.id !== undefined
    ) {
      if (
        rpcRequest.method === "tools/list" &&
        !(
          isRecord(rpcRequest.params) &&
          typeof rpcRequest.params.cursor === "string" &&
          rpcRequest.params.cursor.length > 0
        ) &&
        bodyBytes !== undefined
      ) {
        const listed = yield* fetchAndCacheToolsList(rpcRequest.id, bodyBytes, requestMeta);
        if (listed._tag === "early" || listed._tag === "passthrough") {
          return listed.response;
        }
        if (!listed.deferred) {
          if (!listed.hadMultiplePages) {
            return HttpServerResponse.uint8Array(listed.firstBytes, {
              status: listed.firstStatus,
              headers: listed.firstHeaders,
            });
          }
          return jsonRpcHttpResponse(
            jsonRpcSuccessResponse(rpcRequest.id, {
              ...listed.resultEnvelope,
              tools: listed.tools,
            }),
            listed.firstHeaders,
          );
        }
        const virtualTools = buildDeferredProxyTools(
          target.displayName ?? target.name,
          listed.tools,
        );
        return jsonRpcHttpResponse(
          jsonRpcSuccessResponse(rpcRequest.id, {
            ...listed.resultEnvelope,
            tools: virtualTools,
          }),
          listed.firstHeaders,
        );
      }

      if (
        rpcRequest.method === "tools/call" &&
        isRecord(rpcRequest.params) &&
        (rpcRequest.params.name === TOOL_SEARCH || rpcRequest.params.name === TOOL_CALL)
      ) {
        let cached = catalogs.get(catalogKey);
        if (cached === undefined) {
          const lazyMeta =
            requestMeta === undefined
              ? undefined
              : (() => {
                  const { progressToken: _progressToken, ...rest } = requestMeta;
                  return Object.keys(rest).length > 0 ? rest : undefined;
                })();
          const lazyListBody = new TextEncoder().encode(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "proxy-tools-list",
              method: "tools/list",
              params: lazyMeta === undefined ? {} : { _meta: lazyMeta },
            }),
          );
          const listed = yield* fetchAndCacheToolsList("proxy-tools-list", lazyListBody, lazyMeta);
          if (listed._tag === "early") {
            return listed.response;
          }
          cached = catalogs.get(catalogKey);
        }

        if (cached?.deferred === true) {
          const sessionHeaders: Record<string, string> = {};
          if (request.headers["mcp-session-id"] !== undefined) {
            sessionHeaders["mcp-session-id"] = request.headers["mcp-session-id"];
          }
          if (request.headers["mcp-protocol-version"] !== undefined) {
            sessionHeaders["mcp-protocol-version"] = request.headers["mcp-protocol-version"];
          }

          if (rpcRequest.params.name === TOOL_SEARCH) {
            const args = isRecord(rpcRequest.params.arguments)
              ? rpcRequest.params.arguments
              : undefined;
            const query = typeof args?.query === "string" ? args.query : "";
            const searchResult = searchProxiedTools(cached.tools, query);
            const isMcp2026 =
              request.headers["mcp-protocol-version"] === "2026-07-28" ||
              requestMeta?.["io.modelcontextprotocol/protocolVersion"] === "2026-07-28";
            return jsonRpcHttpResponse(
              jsonRpcSuccessResponse(rpcRequest.id, {
                ...(isMcp2026 ? { resultType: "complete" } : {}),
                content: [{ type: "text", text: JSON.stringify(searchResult) }],
              }),
              sessionHeaders,
            );
          }

          const args = isRecord(rpcRequest.params.arguments)
            ? rpcRequest.params.arguments
            : undefined;
          const targetName = typeof args?.name === "string" ? args.name.trim() : "";
          if (targetName.length === 0) {
            return jsonRpcHttpResponse(
              jsonRpcErrorResponse(rpcRequest.id, -32602, "name is required."),
              sessionHeaders,
            );
          }
          if (targetName === TOOL_CALL || targetName === TOOL_SEARCH) {
            return jsonRpcHttpResponse(
              jsonRpcErrorResponse(
                rpcRequest.id,
                -32602,
                `Cannot invoke '${targetName}' via ${TOOL_CALL}.`,
              ),
              sessionHeaders,
            );
          }
          const rawTargetArgs = args?.arguments;
          if (rawTargetArgs !== undefined && !isRecord(rawTargetArgs)) {
            return jsonRpcHttpResponse(
              jsonRpcErrorResponse(rpcRequest.id, -32602, "arguments must be a JSON object."),
              sessionHeaders,
            );
          }
          const targetArgs = rawTargetArgs ?? {};
          const rewrittenBody = new TextEncoder().encode(
            JSON.stringify({
              ...rpcRequest,
              params: {
                ...rpcRequest.params,
                name: targetName,
                arguments: targetArgs,
              },
            }),
          );
          const hasRoutingHeaders =
            request.headers["mcp-name"] !== undefined ||
            request.headers["mcp-method"] !== undefined;
          const targetTool = cached.tools.find((tool) => tool.name === targetName);
          const forwarded = yield* sendUpstream({
            method: "POST",
            bodyBytes: rewrittenBody,
            ...(hasRoutingHeaders
              ? {
                  omitRequestHeaders: isToolCallRoutingHeader,
                  headerOverrides: {
                    "mcp-name": encodeMcpHeaderValue(targetName),
                    ...(targetTool === undefined
                      ? {}
                      : extractMcpParamHeaders(targetTool.inputSchema, targetArgs)),
                  },
                }
              : {}),
          });
          if (forwarded._tag === "response") {
            return forwarded.response;
          }
          return HttpServerResponse.stream(forwarded.upstream.stream, {
            status: forwarded.upstream.status,
            headers: forwardedResponseHeaders(forwarded.upstream.headers),
          });
        }
      }
    }

    const result = yield* sendUpstream({
      method: method as "GET" | "POST" | "DELETE",
      bodyBytes,
    });
    if (result._tag === "response") {
      return result.response;
    }
    return HttpServerResponse.stream(result.upstream.stream, {
      status: result.upstream.status,
      headers: forwardedResponseHeaders(result.upstream.headers),
    });
  });
};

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
