import type { McpStdioLaunchProposal } from './mcp-stdio-admission.js';
import { reserveMcpResources as reserve } from '../../persistence/src/mcp-resource-journal.js';

export * from '../../persistence/src/mcp-resource-journal.js';
// Require the full admitted proposal at the integration boundary.
export const reserveMcpResources = reserve<McpStdioLaunchProposal>;
