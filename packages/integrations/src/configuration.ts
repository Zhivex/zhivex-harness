import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { serializeJsonValue, type McpClient, type McpListedTool, type McpCallToolOptions } from "@zhivex-ai/core";
import type { McpHttpAuthProvider, McpDestinationPolicy } from "@zhivex-ai/core/mcp-http";
import { z } from "zod";
import { HarnessConfigError, HarnessError, HarnessWorkspaceError } from "../../kernel/src/errors.js";
import { readRegularFileNoFollow } from "../../workspace/src/file-security.js";

export const HARNESS_MCP_CONFIG_SCHEMA_VERSION = 1 as const;
export const HARNESS_MCP_PERMISSIONS = [
  "read",
  "network",
  "write",
  "external-side-effect"
] as const;

export type HarnessMcpPermission = (typeof HARNESS_MCP_PERMISSIONS)[number];
export type HarnessMcpTransport = "http" | "custom";

export interface HarnessMcpServerConfig {
  name: string;
  transport: HarnessMcpTransport;
  /** Explicit migration; absence retains the legacy 2025-06-18 handshake. */
  protocolVersion?: "2025-06-18" | "2025-11-25";
  url?: string;
  includeTools: readonly string[];
  /** Exact resource URIs only; templates and wildcard grants are not supported. */
  includeResources?: readonly string[];
  excludeTools: readonly string[];
  toolNamePrefix: string;
  permissions: readonly HarnessMcpPermission[];
  headerEnv: Readonly<Record<string, string>>;
  trustServerToolAnnotations: boolean;
  maxListPages: number;
  maxListedTools: number;
  listToolsTimeoutMs: number;
  callToolTimeoutMs: number;
  maxOutputBytes: number;
}

export interface HarnessMcpConfiguration {
  schemaVersion: typeof HARNESS_MCP_CONFIG_SCHEMA_VERSION;
  servers: readonly HarnessMcpServerConfig[];
}

export interface HarnessMcpResourceClient extends Omit<McpClient, "listResources" | "readResource"> {
  listResources?(input?: { cursor?: string }, options?: McpCallToolOptions): Promise<unknown>;
  readResource?(input: { uri: string }, options?: McpCallToolOptions): Promise<unknown>;
}
export interface HarnessMcpHttpOptions {
  /** Host-owned SDK OAuth/token provider; never serialized into workspace configuration. */
  auth?: McpHttpAuthProvider;
  /** Additional host DNS/IP/tenant restriction; cannot expand the configured endpoint. */
  destinationPolicy?: McpDestinationPolicy;
}
export type HarnessMcpClients = Readonly<Record<string, HarnessMcpResourceClient>>;

const identifier = z.string().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_-]*$/);
const toolName = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/);
export const resourceUri = z.string().min(1).max(2_048).regex(/^[A-Za-z][A-Za-z0-9+.-]*:[^\s\x00-\x1f\x7f{}*]*$/)
  .refine(value => { try { const uri = new URL(value); return !uri.username && !uri.password; } catch { return false; } }, "Resource URI cannot contain credentials");
const mcpCredentialEnvironmentVariable = z.string()
  .min(12)
  .max(128)
  .regex(/^ZHIVEX_MCP_[A-Z0-9_]+$/);
const serverSchema = z.object({
  name: identifier,
  transport: z.enum(["http", "custom"]),
  protocolVersion: z.enum(["2025-06-18", "2025-11-25"]).optional(),
  url: z.string().max(2_048).optional(),
  includeTools: z.array(toolName).max(200).default([]),
  includeResources: z.array(resourceUri).max(200).default([]),
  excludeTools: z.array(toolName).max(200).default([]),
  toolNamePrefix: z.string().min(1).max(80).regex(/^[A-Za-z][A-Za-z0-9_]*$/).optional(),
  permissions: z.array(z.enum(HARNESS_MCP_PERMISSIONS)).min(1).max(4),
  headerEnv: z.record(
    z.string().min(1).max(128).regex(/^[A-Za-z0-9-]+$/),
    mcpCredentialEnvironmentVariable
  ).default({}),
  trustServerToolAnnotations: z.boolean().default(false),
  maxListPages: z.number().int().min(1).max(20).default(5),
  maxListedTools: z.number().int().min(1).max(500).default(100),
  listToolsTimeoutMs: z.number().int().min(100).max(60_000).default(5_000),
  callToolTimeoutMs: z.number().int().min(100).max(10 * 60_000).default(30_000),
  maxOutputBytes: z.number().int().min(1_024).max(4 * 1024 * 1024).default(256 * 1024)
}).strict();

const configurationSchema = z.object({
  schemaVersion: z.literal(HARNESS_MCP_CONFIG_SCHEMA_VERSION),
  servers: z.array(serverSchema).max(20)
}).strict();

const isInsidePath = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);
  return relative === "" || (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

export const validatedHttpUrl = (value: string, serverName: string) => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`MCP server ${serverName} has an invalid URL.`);
  }
  const loopback = url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]" ||
    url.hostname === "::1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error(`MCP server ${serverName} must use HTTPS or loopback HTTP.`);
  }
  if (url.username || url.password || url.hash) {
    throw new Error(`MCP server ${serverName} URL cannot contain credentials or a fragment.`);
  }
  return url.toString();
};

const forbiddenHeaders = new Set([
  "connection",
  "content-length",
  "content-type",
  "host",
  "mcp-protocol-version",
  "mcp-session-id",
  "transfer-encoding"
]);

const credentialHeaders: ReadonlyMap<string, string> = new Map([
  ["authorization", "authorization"],
  ["x-api-key", "x-api-key"]
] as const);

const normalizeHarnessMcpConfigurationUnsafe = (value: unknown): HarnessMcpConfiguration => {
  const parsed = configurationSchema.parse(value);
  const names = new Set<string>();
  const prefixes = new Set<string>();
  const servers = parsed.servers.map((server): HarnessMcpServerConfig => {
    if (names.has(server.name)) {
      throw new Error(`Duplicate MCP server name: ${server.name}.`);
    }
    names.add(server.name);
    const prefix = server.toolNamePrefix ?? `${server.name}_`;
    if (prefixes.has(prefix)) {
      throw new Error(`Duplicate MCP tool prefix: ${prefix}.`);
    }
    prefixes.add(prefix);
    const includeTools = [...new Set(server.includeTools)];
    const includeResources = [...new Set(server.includeResources)];
    if (includeTools.length === 0 && includeResources.length === 0) {
      throw new Error(`MCP server ${server.name} requires an explicit tool or resource allowlist.`);
    }
    const excludeTools = [...new Set(server.excludeTools)];
    if (includeTools.some((name) => excludeTools.includes(name))) {
      throw new Error(`MCP server ${server.name} includes and excludes the same tool.`);
    }
    const headerEnv: Record<string, string> = {};
    for (const [header, variable] of Object.entries(server.headerEnv)) {
      const lowerHeader = header.toLowerCase();
      if (forbiddenHeaders.has(lowerHeader)) {
        throw new Error(`MCP server ${server.name} cannot configure header ${header}.`);
      }
      const canonicalHeader = credentialHeaders.get(lowerHeader);
      if (!canonicalHeader) {
        throw new Error(
          `MCP server ${server.name} supports only authorization and x-api-key credential headers.`
        );
      }
      if (headerEnv[canonicalHeader]) {
        throw new Error(`MCP server ${server.name} configures duplicate header ${canonicalHeader}.`);
      }
      headerEnv[canonicalHeader] = variable;
    }
    if (server.transport === "http" && !server.url) {
      throw new Error(`MCP server ${server.name} requires url for HTTP transport.`);
    }
    if (server.protocolVersion && server.transport !== "http") throw new Error(`MCP server ${server.name} can select a protocol only for HTTP transport.`);
    if (server.protocolVersion === "2025-11-25" && server.url && new URL(validatedHttpUrl(server.url, server.name)).protocol !== "https:") {
      throw new Error(`MCP server ${server.name} SDK transport requires HTTPS.`);
    }
    if (server.transport === "custom" && server.url) {
      throw new Error(`MCP server ${server.name} cannot set url for custom transport.`);
    }
    if (server.transport === "http" && !server.permissions.includes("network")) {
      throw new Error(`MCP server ${server.name} must declare the network permission.`);
    }
    const annotationTrustAllowed = server.transport === "custom" &&
      server.permissions.length === 1 &&
      server.permissions[0] === "read";
    if (server.trustServerToolAnnotations && !annotationTrustAllowed) {
      throw new Error(
        `MCP server ${server.name} can trust annotations only for an injected read-only custom transport.`
      );
    }
    return {
      name: server.name,
      transport: server.transport,
      ...(server.protocolVersion ? { protocolVersion: server.protocolVersion } : {}),
      ...(server.url ? { url: validatedHttpUrl(server.url, server.name) } : {}),
      includeTools,
      ...(includeResources.length ? { includeResources } : {}),
      excludeTools,
      toolNamePrefix: prefix,
      permissions: [...new Set(server.permissions)],
      headerEnv,
      trustServerToolAnnotations: server.trustServerToolAnnotations,
      maxListPages: server.maxListPages,
      maxListedTools: server.maxListedTools,
      listToolsTimeoutMs: server.listToolsTimeoutMs,
      callToolTimeoutMs: server.callToolTimeoutMs,
      maxOutputBytes: server.maxOutputBytes
    };
  });
  return { schemaVersion: HARNESS_MCP_CONFIG_SCHEMA_VERSION, servers };
};

export const normalizeHarnessMcpConfiguration = (value: unknown): HarnessMcpConfiguration => {
  try {
    return normalizeHarnessMcpConfigurationUnsafe(value);
  } catch (error) {
    if (error instanceof HarnessError) throw error;
    throw new HarnessConfigError(
      error instanceof Error ? error.message : "Harness MCP configuration is invalid.",
      { cause: error }
    );
  }
};

const loadHarnessMcpConfigurationUnsafe = async (
  workspace: string,
  configPath: string
): Promise<HarnessMcpConfiguration> => {
  const entry = await lstat(configPath);
  if (entry.isSymbolicLink() || !entry.isFile()) {
    throw new HarnessWorkspaceError(`MCP configuration must be a regular non-symlink file: ${configPath}.`);
  }
  const [canonicalWorkspace, canonicalConfigParent] = await Promise.all([
    realpath(workspace),
    realpath(path.dirname(configPath))
  ]);
  const canonicalConfig = path.join(canonicalConfigParent, path.basename(configPath));
  if (!isInsidePath(canonicalWorkspace, canonicalConfig)) {
    throw new HarnessWorkspaceError("MCP configuration must remain inside the canonical workspace.");
  }
  let contents: Buffer;
  try {
    const file = await readRegularFileNoFollow(canonicalConfig, {
      label: "MCP configuration",
      maxBytes: 1024 * 1024,
      requireSingleLink: true
    });
    if (file.stat.dev !== entry.dev || file.stat.ino !== entry.ino) {
      throw new HarnessWorkspaceError("MCP configuration changed before its descriptor-bound read.");
    }
    contents = file.contents;
  } catch (error) {
    throw new HarnessWorkspaceError(
      error instanceof Error ? error.message : "MCP configuration could not be read safely.",
      { cause: error }
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(contents.toString("utf8"));
  } catch (error) {
    throw new HarnessConfigError("MCP configuration is not valid JSON.", { cause: error });
  }
  return normalizeHarnessMcpConfiguration(value);
};

export const loadHarnessMcpConfiguration = async (
  workspace: string,
  configPath: string
): Promise<HarnessMcpConfiguration> => {
  try {
    return await loadHarnessMcpConfigurationUnsafe(workspace, configPath);
  } catch (error) {
    if (error instanceof HarnessError) throw error;
    throw new HarnessWorkspaceError(`MCP configuration could not be read safely: ${configPath}.`, {
      cause: error
    });
  }
};

export const mcpConfigurationFingerprintInput = (configuration: HarnessMcpConfiguration) =>
  serializeJsonValue(configuration);

export type { McpClient, McpListedTool };
