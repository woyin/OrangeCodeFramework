import { parseArgs } from 'node:util';
import { createMcpServer, serveStdio } from '../core/src/mcp.ts';
import type { ProjectConfig } from '../core/src/protocol.ts';
import { buildBaseGraph } from './base-graph.ts';
import { readProjectConfig } from './config.ts';

/**
 * Serves the local STDIO MCP adapter. stdout carries JSON-RPC messages only; every log goes to stderr.
 * Native verification stays blocked unless --allow-verify is explicitly supplied.
 */
export async function mcpCommand(root: string, args: string[]): Promise<number> {
  let allowVerify: boolean;
  try {
    const { values } = parseArgs({
      args, options: { 'allow-verify': { type: 'boolean' } }, allowPositionals: false, strict: true,
    });
    allowVerify = values['allow-verify'] ?? false;
  } catch (error) {
    process.stderr.write((error as Error).message + '\n');
    return 2;
  }

  let config: ProjectConfig;
  try {
    config = readProjectConfig(root);
  } catch (error) {
    process.stderr.write((error as Error).message + '\n');
    return 2;
  }

  const server = createMcpServer({
    root,
    config,
    allowVerify,
    log: (message) => process.stderr.write('[ocf mcp] ' + message + '\n'),
  });
  process.stderr.write('[ocf mcp] ready on stdio (' + server.tools.length + ' tools, verification '
    + (allowVerify ? 'allowed' : 'read-only') + ')\n');
  await serveStdio(server, { input: process.stdin, output: process.stdout });
  return 0;
}
