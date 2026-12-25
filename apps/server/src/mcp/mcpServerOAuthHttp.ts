import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { requestUrl } from "../requestUrl.ts";
import * as McpServerOAuth from "./McpServerOAuth.ts";

const ClientMetadataDocumentSchema = Schema.Struct({
  client_id: Schema.String,
  client_name: Schema.String,
  client_uri: Schema.String,
  redirect_uris: Schema.Array(Schema.String),
  grant_types: Schema.Array(Schema.String),
  response_types: Schema.Array(Schema.String),
  token_endpoint_auth_method: Schema.String,
});
const encodeClientMetadataDocument = Schema.encodeSync(
  Schema.fromJsonString(ClientMetadataDocumentSchema),
);

const PAGE_HEADERS = {
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/gu,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );

const STYLES = `
  :root { color-scheme: light dark; font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 32px 16px; background: #f6f7f9; color: #17191f; }
  main { width: min(100%, 440px); }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p { margin: 0 0 12px; line-height: 1.5; color: #4b5060; }
  @media (prefers-color-scheme: dark) {
    body { background: #0f1115; color: #e6e8ee; }
    p { color: #a0a6b4; }
  }
`;

const renderPage = (title: string, heading: string, detail: string) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>${escapeHtml(title)}</title>
    <style>${STYLES}</style>
  </head>
  <body>
    <main>
      <h1>${escapeHtml(heading)}</h1>
      <p>${escapeHtml(detail)}</p>
    </main>
  </body>
</html>`;

export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const oauth = yield* McpServerOAuth.McpServerOAuth;
    return Layer.mergeAll(
      HttpRouter.add(
        "GET",
        McpServerOAuth.MCP_CLIENT_OAUTH_CALLBACK_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const url = new URL(request.url, "http://localhost");
          const outcome = yield* oauth.completeFromHttpCallback({
            state: url.searchParams.get("state") ?? undefined,
            code: url.searchParams.get("code") ?? undefined,
            error: url.searchParams.get("error") ?? undefined,
            errorDescription: url.searchParams.get("error_description") ?? undefined,
          });
          if (outcome.ok) {
            return HttpServerResponse.text(
              renderPage(
                "Signed in",
                outcome.serverName ? `Signed in to ${outcome.serverName}` : "Signed in",
                outcome.message,
              ),
              {
                status: 200,
                contentType: "text/html; charset=utf-8",
                headers: PAGE_HEADERS,
              },
            );
          }
          return HttpServerResponse.text(
            renderPage("Sign-in failed", "This sign-in couldn't finish", outcome.message),
            {
              status: 400,
              contentType: "text/html; charset=utf-8",
              headers: PAGE_HEADERS,
            },
          );
        }),
      ),
      HttpRouter.add(
        "GET",
        McpServerOAuth.MCP_CLIENT_OAUTH_METADATA_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const resolved = requestUrl(request);
          if (
            Option.isNone(resolved) ||
            resolved.value.protocol !== "https:" ||
            McpServerOAuth.isLoopbackOrigin(resolved.value.origin)
          ) {
            return HttpServerResponse.text("Not Found", { status: 404 });
          }
          const origin = resolved.value.origin;
          const document = {
            client_id: `${origin}${McpServerOAuth.MCP_CLIENT_OAUTH_METADATA_PATH}`,
            client_name: "Skald Code",
            client_uri: origin,
            redirect_uris: [
              `${origin}${McpServerOAuth.MCP_CLIENT_OAUTH_CALLBACK_PATH}`,
              `http://127.0.0.1${McpServerOAuth.MCP_CLIENT_OAUTH_CALLBACK_PATH}`,
              `http://localhost${McpServerOAuth.MCP_CLIENT_OAUTH_CALLBACK_PATH}`,
              `http://[::1]${McpServerOAuth.MCP_CLIENT_OAUTH_CALLBACK_PATH}`,
            ],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          };
          return HttpServerResponse.text(encodeClientMetadataDocument(document), {
            status: 200,
            contentType: "application/json; charset=utf-8",
            headers: {
              "cache-control": "public, max-age=3600",
              "x-content-type-options": "nosniff",
            },
          });
        }),
      ),
    );
  }),
);
