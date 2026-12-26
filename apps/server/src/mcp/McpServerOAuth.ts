import { ProviderMcpSignInError } from "@t3tools/contracts/provider";
import { oauthCallbackUrl, pastedUrl } from "@t3tools/shared/oauthCallback";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { base64UrlEncode } from "../auth/utils.ts";

export const MCP_CLIENT_OAUTH_CALLBACK_PATH = "/oauth/mcp-client/callback";
export const MCP_CLIENT_OAUTH_METADATA_PATH = "/oauth/mcp-client/metadata.json";
export const DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL =
  "https://cdn.jsdelivr.net/gh/atlitech/skald-code@atli/oauth/mcp-client-metadata.json";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const PENDING_FLOW_TTL_MS = 10 * 60 * 1_000;
const COMPLETED_FLOW_RETENTION_MS = 5 * 60 * 1_000;
const MAX_PENDING_FLOWS = 64;
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const OAUTH_HTTP_TIMEOUT = Duration.seconds(15);
const REVOCATION_TIMEOUT = Duration.seconds(5);
const DEFAULT_CLIENT_NAME = "Skald Code";

export interface McpServerOAuthTarget {
  readonly serverName: string;
  readonly url: string;
  readonly clientId?: string | undefined;
  readonly clientSecret?: string | undefined;
}

export type McpServerOAuthStatusKind = "none" | "signed-in" | "needs-auth";

export interface McpServerOAuthStatus {
  readonly status: McpServerOAuthStatusKind;
  readonly signedInAt: string | null;
}

export interface McpServerOAuthStartResult {
  readonly authorizationUrl: string | null;
  readonly signedInAt: string | null;
  readonly flowId: string | null;
  readonly autoCallback: boolean;
}

export interface McpServerOAuthHttpCallbackResult {
  readonly ok: boolean;
  readonly serverName: string | null;
  readonly message: string;
}

export interface McpServerOAuthShape {
  readonly start: (input: {
    readonly target: McpServerOAuthTarget;
    readonly callbackOrigin?: string | undefined;
    readonly force?: boolean | undefined;
  }) => Effect.Effect<McpServerOAuthStartResult, ProviderMcpSignInError>;
  readonly completeFromCallbackUrl: (input: {
    readonly serverName: string;
    readonly callbackUrl: string;
  }) => Effect.Effect<
    { readonly signedInAt: string; readonly url: string },
    ProviderMcpSignInError
  >;
  readonly completeFromHttpCallback: (input: {
    readonly state: string | undefined;
    readonly code: string | undefined;
    readonly error: string | undefined;
    readonly errorDescription: string | undefined;
  }) => Effect.Effect<McpServerOAuthHttpCallbackResult>;
  readonly waitForFlow: (input: {
    readonly serverName: string;
    readonly flowId: string;
  }) => Effect.Effect<{ readonly signedInAt: string }, ProviderMcpSignInError>;
  readonly getAccessToken: (
    target: McpServerOAuthTarget,
    options?: { readonly forceRefresh?: boolean | undefined },
  ) => Effect.Effect<string | undefined>;
  readonly getStatus: (target: McpServerOAuthTarget) => Effect.Effect<McpServerOAuthStatus>;
  readonly recordAuthChallenge: (
    target: McpServerOAuthTarget,
    wwwAuthenticate: string | undefined,
  ) => Effect.Effect<void>;
  readonly signOut: (target: McpServerOAuthTarget) => Effect.Effect<void>;
  readonly onSignedIn: (
    listener: (event: { readonly serverName: string; readonly url: string }) => Effect.Effect<void>,
  ) => () => void;
}

export class McpServerOAuth extends Context.Service<McpServerOAuth, McpServerOAuthShape>()(
  "t3/mcp/McpServerOAuth",
) {}

const StoredCredentialSchema = Schema.Struct({
  url: Schema.String,
  resource: Schema.optional(Schema.String),
  authorizationEndpoint: Schema.String,
  tokenEndpoint: Schema.String,
  revocationEndpoint: Schema.optional(Schema.String),
  clientId: Schema.String,
  clientSecret: Schema.optional(Schema.String),
  redirectUri: Schema.optional(Schema.String),
  accessToken: Schema.String,
  refreshToken: Schema.optional(Schema.String),
  tokenType: Schema.String,
  scope: Schema.optional(Schema.String),
  expiresAtMs: Schema.optional(Schema.Number),
  signedInAt: Schema.String,
});
type StoredCredential = typeof StoredCredentialSchema.Type;

const decodeStoredCredential = Schema.decodeUnknownOption(
  Schema.fromJsonString(StoredCredentialSchema),
);
const encodeStoredCredential = Schema.encodeSync(Schema.fromJsonString(StoredCredentialSchema));

const ProtectedResourceMetadataSchema = Schema.Struct({
  resource: Schema.optional(Schema.String),
  authorization_servers: Schema.optional(Schema.Array(Schema.String)),
  scopes_supported: Schema.optional(Schema.Array(Schema.String)),
});
const decodeProtectedResourceMetadata = Schema.decodeUnknownOption(
  Schema.fromJsonString(ProtectedResourceMetadataSchema),
);

const AuthorizationServerMetadataSchema = Schema.Struct({
  issuer: Schema.optional(Schema.String),
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  registration_endpoint: Schema.optional(Schema.String),
  revocation_endpoint: Schema.optional(Schema.String),
  scopes_supported: Schema.optional(Schema.Array(Schema.String)),
  client_id_metadata_document_supported: Schema.optional(Schema.Boolean),
});
const decodeAuthorizationServerMetadata = Schema.decodeUnknownOption(
  Schema.fromJsonString(AuthorizationServerMetadataSchema),
);

const ClientRegistrationRequestSchema = Schema.Struct({
  client_name: Schema.String,
  redirect_uris: Schema.Array(Schema.String),
  grant_types: Schema.Array(Schema.String),
  response_types: Schema.Array(Schema.String),
  token_endpoint_auth_method: Schema.String,
});
const encodeClientRegistrationRequest = Schema.encodeSync(
  Schema.fromJsonString(ClientRegistrationRequestSchema),
);

const ClientRegistrationResponseSchema = Schema.Struct({
  client_id: Schema.String,
  client_secret: Schema.optional(Schema.String),
});
const decodeClientRegistrationResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(ClientRegistrationResponseSchema),
);

const TokenResponseSchema = Schema.Struct({
  access_token: Schema.String,
  token_type: Schema.optional(Schema.String),
  expires_in: Schema.optional(Schema.Number),
  refresh_token: Schema.optional(Schema.String),
  scope: Schema.optional(Schema.String),
});
const decodeTokenResponse = Schema.decodeUnknownOption(Schema.fromJsonString(TokenResponseSchema));

const OAuthErrorBodySchema = Schema.Struct({
  error: Schema.optional(Schema.String),
  error_description: Schema.optional(Schema.String),
});
const decodeOAuthErrorBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(OAuthErrorBodySchema),
);

interface DiscoveredOAuthMetadata {
  readonly resource?: string | undefined;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint?: string | undefined;
  readonly revocationEndpoint?: string | undefined;
  readonly scope?: string | undefined;
  readonly clientIdMetadataDocumentSupported: boolean;
}

interface PendingOAuthFlow {
  readonly state: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly secretKey: string;
  readonly serverName: string;
  readonly url: string;
  readonly resource?: string | undefined;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint?: string | undefined;
  readonly clientId: string;
  readonly clientSecret?: string | undefined;
  readonly createdAtMs: number;
  finishing: boolean;
  readonly completed: Deferred.Deferred<Result.Result<string, string>>;
}

interface CompletedFlowRecord {
  readonly signedInAt: string;
  readonly url: string;
  readonly serverName: string;
  readonly completedAtMs: number;
}

interface ChallengeHint {
  readonly resourceMetadataUrl?: string | undefined;
  readonly scope?: string | undefined;
  readonly recordedAtMs: number;
}

function canonicalMcpServerUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  parsed.hash = "";
  return parsed.toString();
}

export function tryCanonicalMcpServerUrl(rawUrl: string): string | undefined {
  try {
    return canonicalMcpServerUrl(rawUrl);
  } catch {
    return undefined;
  }
}

export function isLoopbackOrigin(origin: string): boolean {
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(origin).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isValidClientMetadataDocumentUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return false;
    if (parsed.username.length > 0 || parsed.password.length > 0) return false;
    if (parsed.hash.length > 0) return false;
    if (LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) return false;
    return parsed.pathname.length > 1;
  } catch {
    return false;
  }
}

export function isAllowedOAuthEndpointUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") return true;
    return parsed.protocol === "http:" && LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function parseWwwAuthenticateBearer(header: string | undefined): {
  readonly resourceMetadataUrl?: string | undefined;
  readonly scope?: string | undefined;
} {
  if (!header) return {};
  const match = /\bBearer\b(.*)$/i.exec(header);
  if (!match) return {};
  const rest = match[1] ?? "";
  let resourceMetadataUrl: string | undefined;
  let scope: string | undefined;
  const paramPattern = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|([^\s,]*))/g;
  for (const param of rest.matchAll(paramPattern)) {
    const key = param[1]?.toLowerCase();
    const value = (param[2] ?? param[3] ?? "").trim();
    if (!value) continue;
    if (key === "resource_metadata" && isAllowedOAuthEndpointUrl(value)) {
      resourceMetadataUrl = value;
    } else if (key === "scope") {
      scope = value;
    }
  }
  return { resourceMetadataUrl, scope };
}

function normalizeCallbackOrigin(rawOrigin: string | undefined): string | undefined {
  if (!rawOrigin) return undefined;
  try {
    const parsed = new URL(rawOrigin.trim());
    if (parsed.protocol === "https:") return parsed.origin;
    if (parsed.protocol === "http:" && LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
      return parsed.origin;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function getLocalOriginFromHttpServer(
  httpServer: Option.Option<HttpServer.HttpServer["Service"]>,
  override?: string | undefined,
): string {
  if (override) return new URL(override).origin;
  if (Option.isSome(httpServer) && NetAddress.isInetAddress(httpServer.value.address)) {
    const host = NetAddress.isUnspecified(httpServer.value.address.address)
      ? "127.0.0.1"
      : NetAddress.formatUrlHostString(NetAddress.formatIp(httpServer.value.address.address));
    return `http://${host}:${httpServer.value.address.port}`;
  }
  return "http://127.0.0.1";
}

function protectedResourceMetadataCandidates(
  mcpUrl: URL,
  hintedUrl: string | undefined,
): ReadonlyArray<string> {
  const candidates: string[] = [];
  if (hintedUrl && isAllowedOAuthEndpointUrl(hintedUrl)) {
    candidates.push(hintedUrl);
  }
  const pathname = mcpUrl.pathname.replace(/\/+$/, "");
  if (pathname.length > 0 && pathname !== "/") {
    candidates.push(`${mcpUrl.origin}/.well-known/oauth-protected-resource${pathname}`);
  }
  candidates.push(`${mcpUrl.origin}/.well-known/oauth-protected-resource`);
  return [...new Set(candidates)];
}

function authorizationServerMetadataCandidates(issuerRaw: string): ReadonlyArray<string> {
  const issuer = new URL(issuerRaw);
  const pathname = issuer.pathname.replace(/\/+$/, "");
  if (pathname.length > 0 && pathname !== "/") {
    return [
      `${issuer.origin}/.well-known/oauth-authorization-server${pathname}`,
      `${issuer.origin}/.well-known/openid-configuration${pathname}`,
      `${issuer.origin}${pathname}/.well-known/openid-configuration`,
    ];
  }
  return [
    `${issuer.origin}/.well-known/oauth-authorization-server`,
    `${issuer.origin}/.well-known/openid-configuration`,
  ];
}

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export interface McpServerOAuthOptions {
  readonly localOrigin?: string | undefined;
  readonly clientName?: string | undefined;
  readonly clientMetadataUrl?: string | null | undefined;
}

export function resolveClientMetadataUrl(option?: string | null | undefined): string | undefined {
  if (option === null) return undefined;
  const candidate =
    option ??
    process.env.T3CODE_MCP_OAUTH_CLIENT_METADATA_URL?.trim() ??
    DEFAULT_MCP_OAUTH_CLIENT_METADATA_URL;
  return candidate.length > 0 && isValidClientMetadataDocumentUrl(candidate)
    ? candidate.trim()
    : undefined;
}

const makeWithOptions = Effect.fn("McpServerOAuth.make")(function* (
  options: McpServerOAuthOptions = {},
) {
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const httpClient = yield* HttpClient.HttpClient;
  const httpServerOption = yield* Effect.serviceOption(HttpServer.HttpServer);
  const localOrigin = getLocalOriginFromHttpServer(httpServerOption, options.localOrigin);
  const clientName = options.clientName ?? DEFAULT_CLIENT_NAME;
  const resolvedClientMetadataUrl = resolveClientMetadataUrl(options.clientMetadataUrl);

  const credentialCache = new Map<string, StoredCredential | null>();
  const needsAuthKeys = new Set<string>();
  const challengeHints = new Map<string, ChallengeHint>();
  const refreshSemaphores = new Map<string, Semaphore.Semaphore>();
  const pendingFlows = new Map<string, PendingOAuthFlow>();
  const completedFlows = new Map<string, CompletedFlowRecord>();
  const signedInListeners = new Set<
    (event: { readonly serverName: string; readonly url: string }) => Effect.Effect<void>
  >();

  const fail = (server: string, detail: string) => new ProviderMcpSignInError({ server, detail });

  const secretKeyFor = Effect.fnUntraced(function* (url: string, clientId?: string | undefined) {
    const canonical = canonicalMcpServerUrl(url);
    const hash = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(`${canonical}\0${clientId ?? ""}`))
      .pipe(Effect.map(bytesToHex), Effect.orDie);
    return { canonical, secretKey: `mcp-oauth-${hash.slice(0, 32)}` };
  });

  const getSemaphore = (secretKey: string) => {
    let semaphore = refreshSemaphores.get(secretKey);
    if (semaphore === undefined) {
      semaphore = Semaphore.makeUnsafe(1);
      refreshSemaphores.set(secretKey, semaphore);
    }
    return semaphore;
  };

  const readStoredCredential = Effect.fn("McpServerOAuth.readStoredCredential")(function* (
    secretKey: string,
  ) {
    const cached = credentialCache.get(secretKey);
    if (cached !== undefined) return cached;
    const raw = yield* secretStore.get(secretKey).pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(raw)) {
      credentialCache.set(secretKey, null);
      return null;
    }
    const decoded = decodeStoredCredential(new TextDecoder().decode(raw.value));
    const value = Option.getOrNull(decoded);
    credentialCache.set(secretKey, value);
    return value;
  });

  const writeStoredCredential = Effect.fn("McpServerOAuth.writeStoredCredential")(function* (
    secretKey: string,
    credential: StoredCredential,
  ) {
    const encoded = new TextEncoder().encode(encodeStoredCredential(credential));
    yield* secretStore
      .set(secretKey, encoded)
      .pipe(Effect.mapError(() => fail(credential.url, "Couldn't save the sign-in credential.")));
    credentialCache.set(secretKey, credential);
    needsAuthKeys.delete(secretKey);
  });

  const removeStoredCredential = Effect.fn("McpServerOAuth.removeStoredCredential")(function* (
    secretKey: string,
  ) {
    yield* secretStore.remove(secretKey).pipe(Effect.ignore);
    credentialCache.set(secretKey, null);
  });

  const pruneFlows = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const [state, flow] of pendingFlows) {
      if (!flow.finishing && now - flow.createdAtMs > PENDING_FLOW_TTL_MS) {
        pendingFlows.delete(state);
        yield* Deferred.succeed(flow.completed, Result.fail("Sign-in expired. Start again."));
      }
    }
    for (const [state, done] of completedFlows) {
      if (now - done.completedAtMs > COMPLETED_FLOW_RETENTION_MS) {
        completedFlows.delete(state);
      }
    }
    while (pendingFlows.size >= MAX_PENDING_FLOWS) {
      const oldest = pendingFlows.keys().next().value;
      if (oldest === undefined) break;
      const evicted = pendingFlows.get(oldest);
      pendingFlows.delete(oldest);
      if (evicted !== undefined) {
        yield* Deferred.succeed(evicted.completed, Result.fail("Sign-in expired. Start again."));
      }
    }
  });

  const fetchJsonText = (url: string) =>
    httpClient
      .execute(
        HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("accept", "application/json")),
      )
      .pipe(
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeout(OAUTH_HTTP_TIMEOUT),
        Effect.flatMap((response) =>
          response.status >= 200 && response.status < 300
            ? response.text.pipe(Effect.asSome)
            : Effect.succeedNone,
        ),
        Effect.orElseSucceed(() => Option.none<string>()),
      );

  const probeAuthChallenge = (url: string) =>
    httpClient
      .execute(
        HttpClientRequest.get(url).pipe(
          HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
        ),
      )
      .pipe(
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeout(OAUTH_HTTP_TIMEOUT),
        Effect.map((response) =>
          response.status === 401
            ? parseWwwAuthenticateBearer(response.headers["www-authenticate"])
            : {},
        ),
        Effect.orElseSucceed(
          (): {
            readonly resourceMetadataUrl?: string | undefined;
            readonly scope?: string | undefined;
          } => ({}),
        ),
      );

  const discoverOAuthMetadata = Effect.fn("McpServerOAuth.discoverOAuthMetadata")(function* (
    target: McpServerOAuthTarget,
    secretKey: string,
  ): Effect.fn.Return<DiscoveredOAuthMetadata, ProviderMcpSignInError> {
    const mcpUrl = yield* Effect.try({
      try: () => new URL(canonicalMcpServerUrl(target.url)),
      catch: () => fail(target.serverName, `${target.serverName} has an invalid URL.`),
    });
    if (!isAllowedOAuthEndpointUrl(mcpUrl.toString())) {
      return yield* fail(
        target.serverName,
        `${target.serverName} must use HTTPS (or localhost) for OAuth sign-in.`,
      );
    }

    let hint = challengeHints.get(secretKey);
    if (hint?.resourceMetadataUrl === undefined) {
      const probed = yield* probeAuthChallenge(mcpUrl.toString());
      if (probed.resourceMetadataUrl || probed.scope) {
        hint = {
          resourceMetadataUrl: probed.resourceMetadataUrl ?? hint?.resourceMetadataUrl,
          scope: probed.scope ?? hint?.scope,
          recordedAtMs: yield* Clock.currentTimeMillis,
        };
        challengeHints.set(secretKey, hint);
      }
    }

    let protectedResource: typeof ProtectedResourceMetadataSchema.Type | undefined;
    for (const candidate of protectedResourceMetadataCandidates(
      mcpUrl,
      hint?.resourceMetadataUrl,
    )) {
      const text = yield* fetchJsonText(candidate);
      if (Option.isNone(text)) continue;
      const parsed = decodeProtectedResourceMetadata(text.value);
      if (Option.isSome(parsed)) {
        protectedResource = parsed.value;
        break;
      }
    }

    const issuerCandidates =
      protectedResource?.authorization_servers && protectedResource.authorization_servers.length > 0
        ? protectedResource.authorization_servers.filter(isAllowedOAuthEndpointUrl)
        : [mcpUrl.origin];

    for (const issuer of issuerCandidates) {
      for (const candidate of authorizationServerMetadataCandidates(issuer)) {
        const text = yield* fetchJsonText(candidate);
        if (Option.isNone(text)) continue;
        const parsed = decodeAuthorizationServerMetadata(text.value);
        if (Option.isNone(parsed)) continue;
        const meta = parsed.value;
        if (
          !isAllowedOAuthEndpointUrl(meta.authorization_endpoint) ||
          !isAllowedOAuthEndpointUrl(meta.token_endpoint)
        ) {
          continue;
        }
        const registrationEndpoint =
          meta.registration_endpoint && isAllowedOAuthEndpointUrl(meta.registration_endpoint)
            ? meta.registration_endpoint
            : undefined;
        const revocationEndpoint =
          meta.revocation_endpoint && isAllowedOAuthEndpointUrl(meta.revocation_endpoint)
            ? meta.revocation_endpoint
            : undefined;
        const scope =
          hint?.scope ??
          (protectedResource?.scopes_supported && protectedResource.scopes_supported.length > 0
            ? protectedResource.scopes_supported.join(" ")
            : undefined);
        return {
          resource: protectedResource?.resource ?? mcpUrl.toString(),
          authorizationEndpoint: meta.authorization_endpoint,
          tokenEndpoint: meta.token_endpoint,
          registrationEndpoint,
          revocationEndpoint,
          scope,
          clientIdMetadataDocumentSupported: meta.client_id_metadata_document_supported === true,
        };
      }
    }

    return yield* fail(
      target.serverName,
      `Couldn't discover OAuth sign-in metadata for ${target.serverName}.`,
    );
  });

  const registerClient = Effect.fn("McpServerOAuth.registerClient")(function* (input: {
    readonly serverName: string;
    readonly registrationEndpoint: string;
    readonly redirectUri: string;
  }) {
    const body = encodeClientRegistrationRequest({
      client_name: clientName,
      redirect_uris: [input.redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
    const response = yield* httpClient
      .execute(
        HttpClientRequest.post(input.registrationEndpoint).pipe(
          HttpClientRequest.setHeader("accept", "application/json"),
          HttpClientRequest.setBody(HttpBody.text(body, "application/json")),
        ),
      )
      .pipe(
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeout(OAUTH_HTTP_TIMEOUT),
        Effect.mapError(() =>
          fail(input.serverName, `Couldn't register an OAuth client with ${input.serverName}.`),
        ),
      );
    if (response.status < 200 || response.status >= 300) {
      return yield* fail(
        input.serverName,
        `${input.serverName} rejected OAuth client registration (${response.status}).`,
      );
    }
    const text = yield* response.text.pipe(
      Effect.mapError(() =>
        fail(input.serverName, `Couldn't read OAuth registration from ${input.serverName}.`),
      ),
    );
    const parsed = decodeClientRegistrationResponse(text);
    if (Option.isNone(parsed)) {
      return yield* fail(
        input.serverName,
        `${input.serverName} returned an invalid OAuth client registration.`,
      );
    }
    return {
      clientId: parsed.value.client_id,
      clientSecret: parsed.value.client_secret,
    };
  });

  const exchangeTokenRequest = Effect.fn("McpServerOAuth.exchangeTokenRequest")(function* (input: {
    readonly serverName: string;
    readonly tokenEndpoint: string;
    readonly params: URLSearchParams;
  }) {
    const response = yield* httpClient
      .execute(
        HttpClientRequest.post(input.tokenEndpoint).pipe(
          HttpClientRequest.setHeader("accept", "application/json"),
          HttpClientRequest.setBody(
            HttpBody.text(input.params.toString(), "application/x-www-form-urlencoded"),
          ),
        ),
      )
      .pipe(
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeout(OAUTH_HTTP_TIMEOUT),
        Effect.mapError(() =>
          fail(input.serverName, `Couldn't reach ${input.serverName}'s token endpoint.`),
        ),
      );
    const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    if (response.status < 200 || response.status >= 300) {
      const oauthError = Option.getOrUndefined(decodeOAuthErrorBody(text));
      const detail = oauthError?.error_description ?? oauthError?.error;
      return yield* Effect.fail({
        status: response.status,
        error: fail(
          input.serverName,
          detail
            ? `${input.serverName} rejected the sign-in (${detail}).`
            : `${input.serverName} rejected the sign-in (${response.status}).`,
        ),
      });
    }
    const parsed = decodeTokenResponse(text);
    if (Option.isNone(parsed)) {
      return yield* Effect.fail({
        status: response.status,
        error: fail(input.serverName, `${input.serverName} returned an invalid token response.`),
      });
    }
    return parsed.value;
  });

  const notifySignedIn = Effect.fnUntraced(function* (event: {
    readonly serverName: string;
    readonly url: string;
  }) {
    for (const listener of signedInListeners) {
      yield* listener(event).pipe(Effect.ignore);
    }
  });

  const refreshStoredCredential = Effect.fn("McpServerOAuth.refreshStoredCredential")(function* (
    target: McpServerOAuthTarget,
    secretKey: string,
    forceRefresh: boolean,
  ): Effect.fn.Return<string | undefined> {
    const semaphore = getSemaphore(secretKey);
    return yield* semaphore.withPermits(1)(
      Effect.gen(function* () {
        const stored = yield* readStoredCredential(secretKey);
        if (stored === null) return undefined;
        const now = yield* Clock.currentTimeMillis;
        if (
          !forceRefresh &&
          stored.accessToken.length > 0 &&
          (stored.expiresAtMs === undefined || now + TOKEN_REFRESH_MARGIN_MS < stored.expiresAtMs)
        ) {
          return stored.accessToken;
        }
        if (!stored.refreshToken) {
          if (forceRefresh || (stored.expiresAtMs !== undefined && now >= stored.expiresAtMs)) {
            needsAuthKeys.add(secretKey);
            return undefined;
          }
          return stored.accessToken;
        }
        const params = new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: stored.refreshToken,
          client_id: stored.clientId,
        });
        if (stored.clientSecret) params.set("client_secret", stored.clientSecret);
        if (stored.resource) params.set("resource", stored.resource);

        const refreshed = yield* exchangeTokenRequest({
          serverName: target.serverName,
          tokenEndpoint: stored.tokenEndpoint,
          params,
        }).pipe(Effect.result);

        if (Result.isFailure(refreshed)) {
          const failure = refreshed.failure;
          const status = Predicate.isObject(failure) && "status" in failure ? failure.status : 0;
          if (status === 400 || status === 401) {
            needsAuthKeys.add(secretKey);
            yield* removeStoredCredential(secretKey);
          }
          return undefined;
        }

        const token = refreshed.success;
        const expiresAtMs =
          token.expires_in !== undefined &&
          Number.isFinite(token.expires_in) &&
          token.expires_in > 0
            ? now + Math.floor(token.expires_in * 1_000)
            : undefined;
        const updated: StoredCredential = {
          ...stored,
          accessToken: token.access_token,
          refreshToken: token.refresh_token ?? stored.refreshToken,
          tokenType: token.token_type ?? stored.tokenType,
          scope: token.scope ?? stored.scope,
          ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        };
        yield* writeStoredCredential(secretKey, updated).pipe(Effect.ignore);
        return updated.accessToken;
      }),
    );
  });

  const finishFlow = Effect.fn("McpServerOAuth.finishFlow")(function* (input: {
    readonly state: string;
    readonly code: string | undefined;
    readonly error: string | undefined;
    readonly errorDescription: string | undefined;
  }): Effect.fn.Return<
    { readonly signedInAt: string; readonly url: string; readonly serverName: string },
    ProviderMcpSignInError
  > {
    yield* pruneFlows();
    const alreadyDone = completedFlows.get(input.state);
    if (alreadyDone !== undefined) {
      return {
        signedInAt: alreadyDone.signedInAt,
        url: alreadyDone.url,
        serverName: alreadyDone.serverName,
      };
    }
    const flow = pendingFlows.get(input.state);
    if (flow === undefined) {
      return yield* fail(
        "MCP server",
        "That sign-in expired or doesn't match an active attempt. Start again.",
      );
    }
    if (flow.finishing) {
      const outcome = yield* Deferred.await(flow.completed);
      if (Result.isFailure(outcome)) return yield* fail(flow.serverName, outcome.failure);
      return { signedInAt: outcome.success, url: flow.url, serverName: flow.serverName };
    }
    flow.finishing = true;

    return yield* Effect.gen(function* () {
      if (input.error) {
        const message = input.errorDescription
          ? `${flow.serverName} denied sign-in (${input.errorDescription}).`
          : `${flow.serverName} denied sign-in (${input.error}).`;
        yield* Deferred.succeed(flow.completed, Result.fail(message));
        return yield* fail(flow.serverName, message);
      }
      if (!input.code) {
        const message = "The redirect address didn't include an authorization code.";
        yield* Deferred.succeed(flow.completed, Result.fail(message));
        return yield* fail(flow.serverName, message);
      }

      const params = new URLSearchParams({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: flow.redirectUri,
        client_id: flow.clientId,
        code_verifier: flow.codeVerifier,
      });
      if (flow.clientSecret) params.set("client_secret", flow.clientSecret);
      if (flow.resource) params.set("resource", flow.resource);

      const tokenResult = yield* exchangeTokenRequest({
        serverName: flow.serverName,
        tokenEndpoint: flow.tokenEndpoint,
        params,
      }).pipe(
        Effect.mapError((cause) =>
          Predicate.isObject(cause) && "error" in cause
            ? (cause.error as ProviderMcpSignInError)
            : fail(flow.serverName, `Couldn't finish the sign-in to ${flow.serverName}.`),
        ),
        Effect.result,
      );

      if (Result.isFailure(tokenResult)) {
        yield* Deferred.succeed(flow.completed, Result.fail(tokenResult.failure.detail));
        return yield* tokenResult.failure;
      }

      const token = tokenResult.success;
      const now = yield* Clock.currentTimeMillis;
      const signedInAt = DateTime.formatIso(yield* DateTime.now);
      const expiresAtMs =
        token.expires_in !== undefined && Number.isFinite(token.expires_in) && token.expires_in > 0
          ? now + Math.floor(token.expires_in * 1_000)
          : undefined;
      const credential: StoredCredential = {
        url: flow.url,
        ...(flow.resource === undefined ? {} : { resource: flow.resource }),
        authorizationEndpoint: flow.authorizationEndpoint,
        tokenEndpoint: flow.tokenEndpoint,
        ...(flow.revocationEndpoint === undefined
          ? {}
          : { revocationEndpoint: flow.revocationEndpoint }),
        clientId: flow.clientId,
        ...(flow.clientSecret === undefined ? {} : { clientSecret: flow.clientSecret }),
        redirectUri: flow.redirectUri,
        accessToken: token.access_token,
        ...(token.refresh_token === undefined ? {} : { refreshToken: token.refresh_token }),
        tokenType: token.token_type ?? "Bearer",
        ...(token.scope === undefined ? {} : { scope: token.scope }),
        ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        signedInAt,
      };

      yield* writeStoredCredential(flow.secretKey, credential).pipe(
        Effect.tapError((error) => Deferred.succeed(flow.completed, Result.fail(error.detail))),
      );
      completedFlows.set(input.state, {
        signedInAt,
        url: flow.url,
        serverName: flow.serverName,
        completedAtMs: now,
      });
      yield* Deferred.succeed(flow.completed, Result.succeed(signedInAt));
      yield* notifySignedIn({ serverName: flow.serverName, url: flow.url });
      return { signedInAt, url: flow.url, serverName: flow.serverName };
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          pendingFlows.delete(input.state);
        }),
      ),
    );
  });

  const start: McpServerOAuthShape["start"] = Effect.fn("McpServerOAuth.start")(function* ({
    target,
    callbackOrigin,
    force,
  }) {
    yield* pruneFlows();
    const { canonical, secretKey } = yield* secretKeyFor(target.url, target.clientId);

    if (!force) {
      const existingToken = yield* refreshStoredCredential(target, secretKey, false);
      if (existingToken !== undefined) {
        const stored = yield* readStoredCredential(secretKey);
        return {
          authorizationUrl: null,
          signedInAt: stored?.signedInAt ?? DateTime.formatIso(yield* DateTime.now),
          flowId: null,
          autoCallback: false,
        };
      }
    }

    const metadata = yield* discoverOAuthMetadata(target, secretKey);
    const reachableOrigin = normalizeCallbackOrigin(callbackOrigin);

    let clientId = target.clientId;
    let clientSecret = target.clientSecret;
    let autoCallback = reachableOrigin !== undefined;
    let redirectUri = `${reachableOrigin ?? localOrigin}${MCP_CLIENT_OAUTH_CALLBACK_PATH}`;

    if (!clientId) {
      if (metadata.clientIdMetadataDocumentSupported && resolvedClientMetadataUrl !== undefined) {
        const cimdOrigin = new URL(resolvedClientMetadataUrl).origin;
        const cimdAllowsReachable =
          reachableOrigin !== undefined &&
          (isLoopbackOrigin(reachableOrigin) || reachableOrigin === cimdOrigin);
        autoCallback = cimdAllowsReachable;
        redirectUri = `${cimdAllowsReachable ? reachableOrigin : localOrigin}${MCP_CLIENT_OAUTH_CALLBACK_PATH}`;
        clientId = resolvedClientMetadataUrl;
        clientSecret = undefined;
      } else {
        const existing = yield* readStoredCredential(secretKey);
        if (existing && existing.redirectUri === redirectUri && existing.clientId.length > 0) {
          clientId = existing.clientId;
          clientSecret = existing.clientSecret;
        } else if (metadata.registrationEndpoint) {
          const registered = yield* registerClient({
            serverName: target.serverName,
            registrationEndpoint: metadata.registrationEndpoint,
            redirectUri,
          });
          clientId = registered.clientId;
          clientSecret = registered.clientSecret;
        } else {
          return yield* fail(
            target.serverName,
            `${target.serverName} requires a pre-registered OAuth clientId in settings.json.`,
          );
        }
      }
    }

    const state = base64UrlEncode(yield* random.randomBytes(32).pipe(Effect.orDie));
    const codeVerifier = base64UrlEncode(yield* random.randomBytes(32).pipe(Effect.orDie));
    const codeChallenge = base64UrlEncode(
      yield* digest
        .digest(Digest.sha256, new TextEncoder().encode(codeVerifier))
        .pipe(Effect.orDie),
    );

    const authUrl = new URL(metadata.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    if (metadata.scope) authUrl.searchParams.set("scope", metadata.scope);
    if (metadata.resource) authUrl.searchParams.set("resource", metadata.resource);

    const flow: PendingOAuthFlow = {
      state,
      codeVerifier,
      redirectUri,
      secretKey,
      serverName: target.serverName,
      url: canonical,
      resource: metadata.resource,
      authorizationEndpoint: metadata.authorizationEndpoint,
      tokenEndpoint: metadata.tokenEndpoint,
      revocationEndpoint: metadata.revocationEndpoint,
      clientId,
      clientSecret,
      createdAtMs: yield* Clock.currentTimeMillis,
      finishing: false,
      completed: yield* Deferred.make<Result.Result<string, string>>(),
    };
    pendingFlows.set(state, flow);

    return {
      authorizationUrl: authUrl.toString(),
      signedInAt: null,
      flowId: state,
      autoCallback,
    };
  });

  const completeFromCallbackUrl: McpServerOAuthShape["completeFromCallbackUrl"] = Effect.fn(
    "McpServerOAuth.completeFromCallbackUrl",
  )(function* ({ serverName, callbackUrl }) {
    yield* pruneFlows();
    const parsed = yield* Effect.try({
      try: () => pastedUrl(callbackUrl),
      catch: () =>
        fail(serverName, "That isn't an address. Paste the whole address from your browser."),
    });
    const state = parsed.searchParams.get("state") ?? "";
    if (!state) {
      return yield* fail(
        serverName,
        "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
      );
    }
    const completed = completedFlows.get(state);
    if (completed !== undefined) {
      return { signedInAt: completed.signedInAt, url: completed.url };
    }
    const flow = pendingFlows.get(state);
    if (flow === undefined) {
      return yield* fail(
        serverName,
        "That address isn't from this sign-in, or it expired. Start again.",
      );
    }
    const validated = yield* Effect.try({
      try: () => oauthCallbackUrl(callbackUrl, flow.redirectUri, flow.state),
      catch: () =>
        fail(
          serverName,
          "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
        ),
    });
    const finished = yield* finishFlow({
      state: flow.state,
      code: validated.searchParams.get("code") ?? undefined,
      error: validated.searchParams.get("error") ?? undefined,
      errorDescription: validated.searchParams.get("error_description") ?? undefined,
    });
    return { signedInAt: finished.signedInAt, url: finished.url };
  });

  const completeFromHttpCallback: McpServerOAuthShape["completeFromHttpCallback"] = Effect.fn(
    "McpServerOAuth.completeFromHttpCallback",
  )(function* (input) {
    if (!input.state) {
      return {
        ok: false,
        serverName: null,
        message: "Missing sign-in state. Close this page and start again from Skald Code.",
      };
    }
    const finished = yield* finishFlow({
      state: input.state,
      code: input.code,
      error: input.error,
      errorDescription: input.errorDescription,
    }).pipe(Effect.result);
    if (Result.isFailure(finished)) {
      return {
        ok: false,
        serverName: null,
        message: finished.failure.detail,
      };
    }
    return {
      ok: true,
      serverName: finished.success.serverName,
      message: `Signed in to ${finished.success.serverName}. You can close this page and return to Skald Code.`,
    };
  });

  const waitForFlow: McpServerOAuthShape["waitForFlow"] = Effect.fn("McpServerOAuth.waitForFlow")(
    function* ({ serverName, flowId }) {
      yield* pruneFlows();
      const completed = completedFlows.get(flowId);
      if (completed !== undefined) {
        return { signedInAt: completed.signedInAt };
      }
      const flow = pendingFlows.get(flowId);
      if (flow === undefined) {
        return yield* fail(serverName, "Sign-in expired. Start again.");
      }
      const outcome = yield* Deferred.await(flow.completed).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(PENDING_FLOW_TTL_MS),
          orElse: () => Effect.succeed(Result.fail("Sign-in timed out. Start again.")),
        }),
      );
      if (Result.isFailure(outcome)) {
        return yield* fail(serverName, outcome.failure);
      }
      return { signedInAt: outcome.success };
    },
  );

  const getAccessToken: McpServerOAuthShape["getAccessToken"] = Effect.fn(
    "McpServerOAuth.getAccessToken",
  )(function* (target, tokenOptions) {
    const { secretKey } = yield* secretKeyFor(target.url, target.clientId);
    return yield* refreshStoredCredential(target, secretKey, tokenOptions?.forceRefresh === true);
  });

  const getStatus: McpServerOAuthShape["getStatus"] = Effect.fn("McpServerOAuth.getStatus")(
    function* (target) {
      const { secretKey } = yield* secretKeyFor(target.url, target.clientId);
      const stored = yield* readStoredCredential(secretKey);
      if (stored !== null && !needsAuthKeys.has(secretKey)) {
        const now = yield* Clock.currentTimeMillis;
        const usable =
          stored.refreshToken !== undefined ||
          stored.expiresAtMs === undefined ||
          now < stored.expiresAtMs;
        if (usable) {
          return { status: "signed-in" as const, signedInAt: stored.signedInAt };
        }
      }
      if (needsAuthKeys.has(secretKey)) {
        return { status: "needs-auth" as const, signedInAt: null };
      }
      return { status: "none" as const, signedInAt: null };
    },
  );

  const recordAuthChallenge: McpServerOAuthShape["recordAuthChallenge"] = Effect.fn(
    "McpServerOAuth.recordAuthChallenge",
  )(function* (target, wwwAuthenticate) {
    const { secretKey } = yield* secretKeyFor(target.url, target.clientId);
    needsAuthKeys.add(secretKey);
    const parsed = parseWwwAuthenticateBearer(wwwAuthenticate);
    if (parsed.resourceMetadataUrl || parsed.scope) {
      challengeHints.set(secretKey, {
        resourceMetadataUrl: parsed.resourceMetadataUrl,
        scope: parsed.scope,
        recordedAtMs: yield* Clock.currentTimeMillis,
      });
    }
  });

  const signOut: McpServerOAuthShape["signOut"] = Effect.fn("McpServerOAuth.signOut")(
    function* (target) {
      const { secretKey } = yield* secretKeyFor(target.url, target.clientId);
      const stored = yield* readStoredCredential(secretKey);
      needsAuthKeys.delete(secretKey);
      challengeHints.delete(secretKey);
      yield* removeStoredCredential(secretKey);
      if (stored?.revocationEndpoint && (stored.refreshToken || stored.accessToken)) {
        const params = new URLSearchParams({
          token: stored.refreshToken ?? stored.accessToken,
          client_id: stored.clientId,
        });
        if (stored.clientSecret) params.set("client_secret", stored.clientSecret);
        yield* httpClient
          .execute(
            HttpClientRequest.post(stored.revocationEndpoint).pipe(
              HttpClientRequest.setBody(
                HttpBody.text(params.toString(), "application/x-www-form-urlencoded"),
              ),
            ),
          )
          .pipe(
            Effect.provideService(HttpClient.TracerPropagationEnabled, false),
            Effect.timeout(REVOCATION_TIMEOUT),
            Effect.ignore,
          );
      }
    },
  );

  const onSignedIn: McpServerOAuthShape["onSignedIn"] = (listener) => {
    signedInListeners.add(listener);
    return () => {
      signedInListeners.delete(listener);
    };
  };

  return McpServerOAuth.of({
    start,
    completeFromCallbackUrl,
    completeFromHttpCallback,
    waitForFlow,
    getAccessToken,
    getStatus,
    recordAuthChallenge,
    signOut,
    onSignedIn,
  });
});

export const layer = Layer.effect(McpServerOAuth, makeWithOptions()).pipe(
  Layer.provide(FetchHttpClient.layer),
);

export const __testing = {
  make: makeWithOptions,
  layerWithOptions: (options: McpServerOAuthOptions) =>
    Layer.effect(McpServerOAuth, makeWithOptions(options)),
};
