import { resourceDeadline } from "./deadline.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHttpClient as createSdkMcpHttpClient, McpHttpError } from "@zhivex-ai/core/mcp-http";
import type { JsonValue, McpCallToolOptions, McpCallToolRequest, McpCallToolResponse, McpListToolsRequest, McpListToolsResponse } from "@zhivex-ai/core";
import { HarnessConfigError, HarnessExecutionError, HarnessProviderError } from "../../kernel/src/errors.js";
import { validatedHttpUrl, type HarnessMcpHttpOptions, type HarnessMcpResourceClient, type HarnessMcpServerConfig } from "./configuration.js";

const resolveHeaders = (server: HarnessMcpServerConfig, env: NodeJS.ProcessEnv) => {
  const headers: Record<string, string> = {};
  for (const [header, variable] of Object.entries(server.headerEnv)) {
    const value = env[variable]?.trim();
    if (!value) {
      throw new Error(`MCP server ${server.name} requires environment variable ${variable}.`);
    }
    if (/\r|\n|\u0000/.test(value)) {
      throw new Error(`MCP server ${server.name} environment variable ${variable} is not a safe header value.`);
    }
    headers[header] = value;
  }
  return headers;
};

const readBoundedBody = async (response: Response, limit: number) => {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new HarnessExecutionError(`MCP HTTP response exceeded ${limit} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
};

const parseHttpPayload = (body: string, contentType: string | null, expectedId: unknown): unknown => {
  if (!body.trim()) return undefined;
  if (!contentType?.toLowerCase().includes("text/event-stream")) return JSON.parse(body);
  // SSE data is joined within an event, never across unrelated notifications.
  const events = body.replace(/\r\n?/g, "\n").split(/\n\n/);
  const matching: unknown[] = [];
  for (const event of events) {
    const data = event.split("\n").filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data.trim() || data.trim() === "[DONE]") continue;
    const payload: unknown = JSON.parse(data);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
    const record = payload as Record<string, unknown>;
    if (record.id === expectedId && ("result" in record || "error" in record)) matching.push(payload);
  }
  if (matching.length !== 1) throw new Error("MCP event stream must contain exactly one matching response.");
  return matching[0];
};

type FetchImplementation = typeof fetch;

export const httpMcpClientFor = (version: string) => (
  server: HarnessMcpServerConfig,
  env: NodeJS.ProcessEnv = process.env,
  fetchImplementation: FetchImplementation = fetch,
  options: HarnessMcpHttpOptions = {}
): HarnessMcpResourceClient => {
  if (server.transport !== "http" || !server.url) {
    throw new HarnessConfigError(`MCP server ${server.name} is not configured for HTTP transport.`);
  }
  let staticHeaders: Record<string, string>;
  try {
    staticHeaders = resolveHeaders(server, env);
  } catch (error) {
    throw new HarnessConfigError(`MCP server ${server.name} headers are not configured safely.`, { cause: error });
  }
  // Revalidate exported direct-call inputs too; only normalization is not a boundary.
  const endpoint = validatedHttpUrl(server.url, server.name);
  if (server.protocolVersion === "2025-11-25") {
    if (new URL(endpoint).protocol !== "https:") throw new HarnessConfigError("SDK MCP transport requires HTTPS.");
    if (options.auth && staticHeaders.authorization) throw new HarnessConfigError("MCP OAuth and authorization header credentials cannot be combined.");
    // SDK initialization has its own shared promise. Carry the initiating caller
    // cancellation into auth/fetch too, so a timed-out discovery cannot keep dispatching.
    const caller = new AsyncLocalStorage<{ signal: AbortSignal; dispatchedTool: boolean }>();
    const sdk = createSdkMcpHttpClient({
      url: endpoint,
      clientInfo: { name: "zhivex-harness", version },
      timeoutMs: server.callToolTimeoutMs,
      maxResponseBytes: server.maxOutputBytes,
      maxRequestBytes: server.maxOutputBytes,
      destinationPolicy: async (url, purpose) => purpose === "server" && url.href === endpoint &&
        (options.destinationPolicy ? await options.destinationPolicy(url, purpose) : true),
      ...(options.auth ? { auth: { async getAccessToken(input) {
        try { const parent = caller.getStore()?.signal; return await options.auth!.getAccessToken({ ...input, abortSignal: parent ? AbortSignal.any([parent, input.abortSignal]) : input.abortSignal }); }
        catch { throw new McpHttpError("AUTH_REJECTED", "Host MCP credential provider failed."); }
      } } } : {}),
      fetch: ((input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url !== endpoint || init?.redirect !== "error") throw new HarnessProviderError("MCP destination rejected.");
        const headers = new Headers(init.headers);
        for (const [name, value] of Object.entries(staticHeaders)) headers.set(name, value);
        const context = caller.getStore();
        const parent = context?.signal;
        const signal = parent && init.signal ? AbortSignal.any([parent, init.signal]) : parent ?? init.signal;
        signal?.throwIfAborted();
        if (context && typeof init.body === "string" && JSON.parse(init.body).method === "tools/call") context.dispatchedTool = true;
        return fetchImplementation(input, { ...init, headers, ...(signal ? { signal } : {}), redirect: "error" });
      }) as FetchImplementation
    });
    const invoke = async <T>(operation: () => Promise<T>, call: McpCallToolOptions | undefined, timeout: number): Promise<T> => {
      let context: { signal: AbortSignal; dispatchedTool: boolean } | undefined;
      try { return await resourceDeadline(Math.min(call?.timeoutMs ?? timeout, timeout), call?.abortSignal, signal => {
        context = { signal, dispatchedTool: false }; return caller.run(context, operation);
      }); }
      catch (error) {
        const code = error instanceof McpHttpError ? error.code : context?.dispatchedTool ? "INDETERMINATE" : "TRANSPORT_FAILED";
        throw new HarnessExecutionError(`MCP server ${server.name} SDK transport failed (${code}). Reconcile indeterminate tool effects before retrying.`);
      }
    };
    return {
      listTools: (input, call) => invoke(() => sdk.listTools(input, call), call, server.listToolsTimeoutMs),
      callTool: (input, call) => invoke(() => sdk.callTool(input, call), call, server.callToolTimeoutMs),
      listResources: (input, call) => invoke(() => sdk.listResources!(input, call), call, server.listToolsTimeoutMs),
      readResource: (input, call) => {
        if (!server.includeResources?.includes(input.uri)) return Promise.reject(new HarnessExecutionError("MCP resource URI is not allowed."));
        return invoke(() => sdk.readResource!(input, call), call, server.callToolTimeoutMs);
      }
    };
  }
  if (options.auth || options.destinationPolicy) throw new HarnessConfigError("Host OAuth/destination policy injection requires MCP protocolVersion 2025-11-25.");
  let sessionId: string | undefined;
  let requestId = 0;
  let initialization: Promise<void> | undefined;
  let supportsResources = false;

  const post = async (
    payload: Record<string, JsonValue | undefined>,
    options: McpCallToolOptions = {},
    expectResponse = true
  ) => {
    let response: Response;
    try {
      response = await fetchImplementation(server.url!, {
        method: "POST",
        redirect: "error",
        headers: {
          ...staticHeaders,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
          ...(sessionId ? { "mcp-session-id": sessionId } : {})
        },
        body: JSON.stringify(payload),
        ...(options.abortSignal ? { signal: options.abortSignal } : {})
      });
    } catch (error) {
      throw new HarnessProviderError(`MCP server ${server.name} could not be reached.`, {
        cause: error,
        retryable: true
      });
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new HarnessProviderError(`MCP server ${server.name} returned HTTP ${response.status}.`, {
        cause: Object.assign(new Error("MCP HTTP failure"), { status: response.status }),
        retryable: response.status === 429 || response.status >= 500
      });
    }
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    if (!expectResponse) {
      await response.body?.cancel();
      return undefined;
    }
    const body = await readBoundedBody(response, server.maxOutputBytes);
    try {
      return parseHttpPayload(body, response.headers.get("content-type"), payload.id);
    } catch (error) {
      throw new HarnessExecutionError(`MCP server ${server.name} returned an invalid response.`, { cause: error });
    }
  };

  const rpc = async (
    method: string,
    params: JsonValue | undefined,
    options: McpCallToolOptions = {}
  ) => {
    const id = ++requestId;
    const payload = await post({ jsonrpc: "2.0", id, method, params }, options);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new HarnessExecutionError(`MCP server ${server.name} returned an invalid JSON-RPC response.`);
    }
    const record = payload as Record<string, unknown>;
    if (record.id !== id) {
      throw new HarnessExecutionError(`MCP server ${server.name} returned a mismatched JSON-RPC id.`);
    }
    if (record.error && typeof record.error === "object") {
      const message = (record.error as { message?: unknown }).message;
      throw new HarnessExecutionError(
        `MCP server ${server.name} JSON-RPC error: ${typeof message === "string" ? message : "unknown error"}.`
      );
    }
    return record.result;
  };

  const ensureInitialized = (options: McpCallToolOptions = {}) => {
    initialization ??= (async () => {
      const result = await rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "zhivex-harness", version }
      }, options);
      if (!result || typeof result !== "object" || Array.isArray(result)) {
        throw new HarnessExecutionError(`MCP server ${server.name} returned an invalid initialize result.`);
      }
      const negotiatedVersion = (result as { protocolVersion?: unknown }).protocolVersion;
      const capabilities = (result as { capabilities?: { resources?: unknown } }).capabilities;
      supportsResources = !!capabilities && typeof capabilities.resources === "object" && capabilities.resources !== null;
      if (negotiatedVersion !== "2025-06-18") {
        throw new HarnessExecutionError(
          `MCP server ${server.name} negotiated unsupported protocol version ${String(negotiatedVersion)}.`
        );
      }
      await post({ jsonrpc: "2.0", method: "notifications/initialized" }, options, false);
    })().catch((error) => {
      initialization = undefined;
      throw error;
    });
    return initialization;
  };

  return {
    async listResources(input = {}, options = {}) {
      await ensureInitialized(options);
      if (!supportsResources) throw new HarnessExecutionError(`MCP server ${server.name} did not declare resource support.`);
      return rpc("resources/list", input as JsonValue, options);
    },
    async readResource(input, options = {}) {
      if (!server.includeResources?.includes(input.uri)) throw new HarnessExecutionError("MCP resource URI is not allowed.");
      await ensureInitialized(options);
      if (!supportsResources) throw new HarnessExecutionError(`MCP server ${server.name} did not declare resource support.`);
      return rpc("resources/read", {uri: input.uri}, options);
    },
    async listTools(input: McpListToolsRequest = {}, options: McpCallToolOptions = {}) {
      await ensureInitialized(options);
      const result = await rpc("tools/list", input as JsonValue, options);
      if (!result || typeof result !== "object" || Array.isArray(result)) {
        throw new HarnessExecutionError(`MCP server ${server.name} returned an invalid tools/list result.`);
      }
      const tools = (result as { tools?: unknown }).tools;
      if (!Array.isArray(tools)) {
        throw new HarnessExecutionError(`MCP server ${server.name} tools/list result has no tools array.`);
      }
      return result as McpListToolsResponse;
    },
    async callTool(input: McpCallToolRequest, options: McpCallToolOptions = {}) {
      await ensureInitialized(options);
      return await rpc("tools/call", {
        name: input.name,
        ...(input.arguments === undefined ? {} : { arguments: input.arguments })
      }, options) as JsonValue | McpCallToolResponse;
    }
  };
};
