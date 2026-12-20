import type { McpStdioLaunchProposal } from './mcp-stdio-admission.js';
import { McpStdioClientError } from './mcp-stdio-client.js';
import { createJournaledMcpClient as journal, type JournaledMcpOptions } from '../../persistence/src/mcp-execution-journal.js';

export { McpExecutionJournalError } from '../../persistence/src/mcp-execution-journal.js';

export function createJournaledMcpClient(options: JournaledMcpOptions<McpStdioLaunchProposal>) {
  return journal(options, McpStdioClientError);
}
