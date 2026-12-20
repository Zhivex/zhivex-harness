import type { ToolSet } from "@zhivex-ai/core";
import type {
  HarnessMcpClients, HarnessMcpConfiguration, HarnessMcpHttpOptions,
  HarnessMcpResourceClient, HarnessMcpServerConfig
} from "../../../integrations/src/configuration.js";
import { HARNESS_VERSION } from "../version.js";
import { httpMcpClientFor } from "../../../integrations/src/http.js";
import { mcpToolsFor } from "../../../integrations/src/mcp.js";

export {
  HARNESS_MCP_CONFIG_SCHEMA_VERSION, HARNESS_MCP_PERMISSIONS,
  normalizeHarnessMcpConfiguration, loadHarnessMcpConfiguration, mcpConfigurationFingerprintInput,
  type HarnessMcpPermission, type HarnessMcpTransport, type HarnessMcpServerConfig,
  type HarnessMcpConfiguration, type HarnessMcpResourceClient, type HarnessMcpHttpOptions,
  type HarnessMcpClients, type McpClient, type McpListedTool
} from "../../../integrations/src/configuration.js";

// Keep the published declaration aliases independent of inferred factory types.
type FetchImplementation = typeof fetch;
export const createHttpMcpClient: (
  server: HarnessMcpServerConfig, env?: NodeJS.ProcessEnv,
  fetchImplementation?: FetchImplementation, options?: HarnessMcpHttpOptions
) => HarnessMcpResourceClient = httpMcpClientFor(HARNESS_VERSION);

export const createHarnessMcpTools: (configuration: HarnessMcpConfiguration, options?: {
  clients?: HarnessMcpClients;
  httpOptions?: Readonly<Record<string, HarnessMcpHttpOptions>>;
  env?: NodeJS.ProcessEnv;
  fetchImplementation?: FetchImplementation;
}) => Promise<ToolSet> = mcpToolsFor(createHttpMcpClient);
