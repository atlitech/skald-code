// @effect-diagnostics globalJsonInEffect:off
import { TOOL_CALL, TOOL_SEARCH } from "./McpToolExposure.ts";

const DEFERRED_PROXY_MAX_DIRECT_TOOLS = 16;
const DEFERRED_PROXY_MAX_DIRECT_BYTES = 12_000;
export const DEFERRED_PROXY_MAX_LIST_PAGES = 50;
// Antigravity caps inline MCP tool results around 10 KB; stay safely below it so schemas never truncate.
export const DEFERRED_PROXY_MAX_SEARCH_RESULT_BYTES = 8_000;
const MAX_SEARCH_RESULTS = 10;
const MAX_PREFIX_HINTS = 10;

export interface ProxiedMcpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

export interface ProxiedToolSearchResultEntry {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

export interface ProxiedToolSearchResult {
  readonly totalTools: number;
  readonly matched: number;
  readonly tools: ReadonlyArray<ProxiedToolSearchResultEntry>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const utf8Bytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

export function parseJsonRpcObject(
  bytes: Uint8Array | undefined,
): Record<string, unknown> | undefined {
  if (bytes === undefined || bytes.byteLength === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseSsePayloads(text: string): ReadonlyArray<unknown> {
  const payloads: Array<unknown> = [];
  for (const rawEvent of text.split(/(?:\r\n|\r(?!\n)|\n){2}/u)) {
    const data = rawEvent
      .split(/\r\n|\r|\n/u)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trimStart())
      .join("\n");
    if (data.length === 0) continue;
    try {
      payloads.push(JSON.parse(data));
    } catch {
      // Ignore non-JSON SSE keepalives or comments.
    }
  }
  return payloads;
}

export function extractJsonRpcResponse(
  bytes: Uint8Array,
  contentType: string | undefined,
  expectedId: unknown,
): Record<string, unknown> | undefined {
  const text = new TextDecoder().decode(bytes);
  const mediaType = (contentType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  let candidates: ReadonlyArray<unknown>;
  if (mediaType === "text/event-stream") {
    candidates = parseSsePayloads(text);
  } else {
    if (text.trim().length === 0) return undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      candidates = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return undefined;
    }
  }
  let fallback: Record<string, unknown> | undefined;
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    if (!("result" in candidate) && !("error" in candidate)) continue;
    if (expectedId !== undefined && candidate.id === expectedId) {
      return candidate;
    }
    fallback ??= candidate;
  }
  return fallback;
}

export function parseToolsListResult(response: Record<string, unknown>):
  | {
      readonly tools: ReadonlyArray<ProxiedMcpTool>;
      readonly nextCursor?: string | undefined;
    }
  | undefined {
  if (!isRecord(response.result) || !Array.isArray(response.result.tools)) {
    return undefined;
  }
  const tools: Array<ProxiedMcpTool> = [];
  for (const rawTool of response.result.tools) {
    if (
      !isRecord(rawTool) ||
      typeof rawTool.name !== "string" ||
      rawTool.name.trim().length === 0
    ) {
      return undefined;
    }
    tools.push({
      name: rawTool.name,
      description: typeof rawTool.description === "string" ? rawTool.description : "",
      inputSchema: rawTool.inputSchema ?? { type: "object", properties: {} },
    });
  }
  const nextCursor =
    typeof response.result.nextCursor === "string" && response.result.nextCursor.length > 0
      ? response.result.nextCursor
      : undefined;
  return { tools, ...(nextCursor === undefined ? {} : { nextCursor }) };
}

export function shouldDeferProxiedTools(tools: ReadonlyArray<ProxiedMcpTool>): boolean {
  const hasSearch = tools.some((tool) => tool.name === TOOL_SEARCH);
  const hasCall = tools.some((tool) => tool.name === TOOL_CALL);
  if (hasSearch && hasCall) return false;
  if (tools.length > DEFERRED_PROXY_MAX_DIRECT_TOOLS) return true;
  return utf8Bytes(tools) > DEFERRED_PROXY_MAX_DIRECT_BYTES;
}

function summarizeToolPrefixes(tools: ReadonlyArray<ProxiedMcpTool>): ReadonlyArray<string> {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    const match = /^([a-zA-Z0-9]+)[_-]/u.exec(tool.name);
    if (!match?.[1]) continue;
    const prefix = `${match[1]}_*`;
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .toSorted((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, MAX_PREFIX_HINTS)
    .map(([prefix]) => prefix);
}

export function buildDeferredProxyTools(
  serverLabel: string,
  tools: ReadonlyArray<ProxiedMcpTool>,
): ReadonlyArray<Record<string, unknown>> {
  const prefixes = summarizeToolPrefixes(tools);
  const prefixHint = prefixes.length > 0 ? ` (e.g. ${prefixes.join(", ")})` : "";
  return [
    {
      name: TOOL_SEARCH,
      description: `Search ${tools.length} deferred tools on MCP server "${serverLabel}"${prefixHint}. Returns matching tool names, descriptions, and input schemas so you can invoke them with ${TOOL_CALL}. Exact tool names work too.`,
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Keywords or exact tool name to search for (use '*' to browse).",
          },
        },
        required: ["query"],
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
    },
    {
      name: TOOL_CALL,
      description: `Invoke any deferred tool on MCP server "${serverLabel}" by exact name (find schemas with ${TOOL_SEARCH} first).`,
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Exact tool name to invoke.",
          },
          arguments: {
            type: "object",
            description: "Arguments object for that tool.",
          },
        },
        required: ["name"],
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: true,
      },
    },
  ];
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  const cut = text.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/u, "");
  return `${cut}…`;
}

function scoreTool(
  tool: ProxiedMcpTool,
  rawQuery: string,
  wholeTerms: ReadonlyArray<string>,
  subTerms: ReadonlyArray<string>,
): number {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  const nameTokens = new Set(name.split(/[^a-z0-9]+/u).filter(Boolean));
  let total = 0;

  if (name === rawQuery || wholeTerms.includes(name)) {
    total += 1_000;
  } else if (rawQuery.length >= 2 && name.startsWith(rawQuery)) {
    total += 200;
  }

  let matchedSubTerms = 0;
  for (const term of subTerms) {
    if (nameTokens.has(term)) {
      total += 25;
      matchedSubTerms += 1;
    } else if (name.includes(term)) {
      total += 10;
      matchedSubTerms += 1;
    } else if (description.includes(term)) {
      total += 2;
      matchedSubTerms += 1;
    }
  }

  if (subTerms.length > 1 && matchedSubTerms === subTerms.length) {
    total += 50;
  }

  return total;
}

function fitDescriptionWithSchema(input: {
  readonly basePayload: (entry: ProxiedToolSearchResultEntry) => ProxiedToolSearchResult;
  readonly tool: ProxiedMcpTool;
  readonly maxBytes: number;
  readonly maxDescriptionChars: number;
}): ProxiedToolSearchResultEntry | undefined {
  const minimal: ProxiedToolSearchResultEntry = {
    name: input.tool.name,
    description: "",
    inputSchema: input.tool.inputSchema,
  };
  const minimalBytes = utf8Bytes(input.basePayload(minimal));
  if (minimalBytes > input.maxBytes) return undefined;

  const full: ProxiedToolSearchResultEntry = {
    name: input.tool.name,
    description: truncateText(input.tool.description, input.maxDescriptionChars),
    inputSchema: input.tool.inputSchema,
  };
  if (utf8Bytes(input.basePayload(full)) <= input.maxBytes) {
    return full;
  }

  let low = 0;
  let high = Math.min(input.tool.description.length, input.maxDescriptionChars);
  let best = minimal;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate: ProxiedToolSearchResultEntry = {
      name: input.tool.name,
      description: truncateText(input.tool.description, mid),
      inputSchema: input.tool.inputSchema,
    };
    if (utf8Bytes(input.basePayload(candidate)) <= input.maxBytes) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

export function searchProxiedTools(
  catalog: ReadonlyArray<ProxiedMcpTool>,
  query: string,
  maxBytes = DEFERRED_PROXY_MAX_SEARCH_RESULT_BYTES,
): ProxiedToolSearchResult {
  const rawQuery = query.trim().toLowerCase();
  const browseAll = rawQuery.length === 0 || rawQuery === "*";

  const ranked = browseAll
    ? catalog.toSorted((left, right) => left.name.localeCompare(right.name))
    : (() => {
        const wholeTerms = rawQuery.split(/[^a-z0-9_.-]+/u).filter(Boolean);
        const subTerms = rawQuery.split(/[^a-z0-9]+/u).filter(Boolean);
        return catalog
          .map((tool) => ({ tool, score: scoreTool(tool, rawQuery, wholeTerms, subTerms) }))
          .filter((entry) => entry.score > 0)
          .toSorted(
            (left, right) =>
              right.score - left.score ||
              left.tool.name.length - right.tool.name.length ||
              left.tool.name.localeCompare(right.tool.name),
          )
          .map((entry) => entry.tool);
      })();

  const topMatches = ranked.slice(0, MAX_SEARCH_RESULTS);
  const results: Array<ProxiedToolSearchResultEntry> = [];
  const makePayload = (next?: ProxiedToolSearchResultEntry): ProxiedToolSearchResult => ({
    totalTools: catalog.length,
    matched: ranked.length,
    tools: next === undefined ? results : [...results, next],
  });

  for (const [index, tool] of topMatches.entries()) {
    const isExactOnlyFocus = index === 0 && !browseAll && tool.name.toLowerCase() === rawQuery;
    const maxDescriptionChars = isExactOnlyFocus ? 2_000 : index === 0 && !browseAll ? 600 : 240;

    if (!browseAll) {
      const withSchema = fitDescriptionWithSchema({
        basePayload: makePayload,
        tool,
        maxBytes,
        maxDescriptionChars,
      });
      if (withSchema !== undefined) {
        results.push(withSchema);
        continue;
      }
    }

    const compact: ProxiedToolSearchResultEntry = {
      name: tool.name,
      description: truncateText(tool.description, browseAll ? 120 : 200),
    };
    if (utf8Bytes(makePayload(compact)) <= maxBytes) {
      results.push(compact);
      continue;
    }

    if (results.length === 0) {
      results.push({
        name: tool.name,
        description: truncateText(tool.description, 160),
      });
    }
    break;
  }

  return makePayload();
}

const MCP_HEADER_BASE64_PREFIX = "=?base64?";
const MCP_HEADER_BASE64_SUFFIX = "?=";
const MCP_HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MCP_HEADER_PARAM_TYPES = new Set(["string", "integer", "boolean"]);
const SCHEMA_KEYWORDS = new Set([
  "additionalProperties",
  "unevaluatedProperties",
  "propertyNames",
  "items",
  "additionalItems",
  "unevaluatedItems",
  "contains",
  "not",
  "if",
  "then",
  "else",
  "contentSchema",
]);
const SCHEMA_MAP_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
]);
const SCHEMA_ARRAY_KEYWORDS = new Set(["allOf", "anyOf", "oneOf", "prefixItems", "items"]);

// MCP 2026-07-28 Base64-wraps values that aren't plain trimmed visible ASCII or resemble the sentinel.
export function encodeMcpHeaderValue(value: string): string {
  if (
    /^[\x20-\x7e]*$/.test(value) &&
    value.trim() === value &&
    !(value.startsWith(MCP_HEADER_BASE64_PREFIX) && value.endsWith(MCP_HEADER_BASE64_SUFFIX))
  ) {
    return value;
  }
  return `${MCP_HEADER_BASE64_PREFIX}${Buffer.from(value, "utf8").toString("base64")}${MCP_HEADER_BASE64_SUFFIX}`;
}

export function extractMcpParamHeaders(
  inputSchema: unknown,
  args: Record<string, unknown>,
): Record<string, string> {
  const parameters: Array<{
    readonly path: ReadonlyArray<string>;
    readonly header: string;
    readonly type: string;
  }> = [];
  const names = new Set<string>();

  const visit = (schema: unknown, path: ReadonlyArray<string> | undefined): boolean => {
    if (!isRecord(schema)) return true;
    const rawName = schema["x-mcp-header"];
    if (rawName !== undefined) {
      if (
        path === undefined ||
        path.length === 0 ||
        typeof rawName !== "string" ||
        !MCP_HEADER_TOKEN.test(rawName) ||
        names.has(rawName.toLowerCase()) ||
        typeof schema.type !== "string" ||
        !MCP_HEADER_PARAM_TYPES.has(schema.type)
      ) {
        return false;
      }
      const normalized = rawName.toLowerCase();
      names.add(normalized);
      parameters.push({ path, header: `mcp-param-${normalized}`, type: schema.type });
    }
    return Object.entries(schema).every(([keyword, value]) => {
      if (SCHEMA_MAP_KEYWORDS.has(keyword) && isRecord(value)) {
        return Object.entries(value).every(([key, child]) =>
          visit(child, keyword === "properties" && path !== undefined ? [...path, key] : undefined),
        );
      }
      if (Array.isArray(value)) {
        return (
          !SCHEMA_ARRAY_KEYWORDS.has(keyword) || value.every((child) => visit(child, undefined))
        );
      }
      return !SCHEMA_KEYWORDS.has(keyword) || visit(value, undefined);
    });
  };

  if (!visit(inputSchema, [])) return {};

  const headers: Record<string, string> = {};
  for (const { header, path, type } of parameters) {
    let value: unknown = args;
    for (const key of path) {
      value = isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
    }
    if (value === undefined || value === null) continue;
    if (type === "integer" ? !Number.isSafeInteger(value) : typeof value !== type) continue;
    headers[header] = encodeMcpHeaderValue(String(value));
  }
  return headers;
}

export function jsonRpcSuccessResponse(id: unknown, result: unknown): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

export function jsonRpcErrorResponse(
  id: unknown,
  code: number,
  message: string,
): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message },
  };
}
