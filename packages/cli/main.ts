import { spawnSync } from 'node:child_process';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { createProject, isStack, ScaffoldInputError } from '../create-ocf/scaffold.ts';
import { checkConfig } from './config.ts';

const usage = 'Usage: ocf init --stack view|serve|full --dir PATH | ocf doctor [--json] | ocf metrics [--json] | ocf mcp [--allow-verify]';
const schemaVersion = '1.0';

type ToolStatus =
  | { status: 'available'; version: string }
  | { status: 'missing' }
  | { status: 'error'; reason: string };

function probe(command: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): ToolStatus {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
    shell: false,
    timeout: 3000,
    windowsHide: true,
  });
  if (result.status === 0) return { status: 'available', version: result.stdout.trim() };
  const failure = result.error as NodeJS.ErrnoException | undefined;
  if (failure?.code === 'ENOENT') return { status: 'missing' };
  return { status: 'error', reason: failure?.code ?? `Command exited with ${result.status}` };
}

function pnpmVersion(): ToolStatus {
  const direct = probe('pnpm', ['--version'], { COREPACK_ENABLE_NETWORK: '0' });
  if (direct.status !== 'missing') return direct;
  return probe('corepack', ['pnpm', '--version'], { COREPACK_ENABLE_NETWORK: '0' });
}

function doctor(json: boolean): number {
  const config = checkConfig(process.cwd());
  const required = config.status === 'valid'
    ? { pnpm: config.stack !== 'serve', go: config.stack !== 'view' }
    : { pnpm: false, go: false };
  const tools: Record<string, ToolStatus & { required: boolean }> = {
    node: { status: 'available', version: process.version, required: true },
    pnpm: { ...pnpmVersion(), required: required.pnpm },
    go: { ...probe('go', ['version'], { GOTOOLCHAIN: 'local' }), required: required.go },
    docker: { ...probe('docker', ['--version']), required: false },
  };
  const missing = Object.values(tools).some(({ status, required: needed }) => needed && status !== 'available');
  const status = config.status === 'invalid' || missing ? 'fail' : 'pass';
  if (json) {
    console.log(JSON.stringify({ schemaVersion, status, config, tools }));
  } else {
    console.log(`ocf doctor: ${status}`);
    console.log(`  config: ${config.status}${config.status === 'invalid' ? ` (${config.reason})` : ''}`);
    for (const [name, tool] of Object.entries(tools)) {
      console.log(`  ${name}: ${tool.status === 'available' ? tool.version : tool.status}${tool.required ? ' (required)' : ''}`);
    }
  }
  if (config.status === 'invalid') return 2;
  return missing ? 1 : 0;
}

function argumentsFor<T extends NonNullable<ParseArgsConfig['options']>>(args: string[], options: T) {
  const parsed = parseArgs({ args, options, tokens: true });
  const seen = new Set();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw new ScaffoldInputError(`Duplicate option: --${token.name}`);
    seen.add(token.name);
  }
  return parsed.values;
}

async function main([command, ...args]: string[]): Promise<number> {
  if (command === 'verify') {
    const { verifyCommand } = await import('./verify-command.ts');
    return verifyCommand(process.cwd(), args);
  }
  if (command === 'dev' || command === 'build') {
    const { runNativeCommand, NativeInputError } = await import('./native-command.ts');
    const { stack } = argumentsFor(args, { stack: { type: 'string' } });
    if (!isStack(stack)) throw new ScaffoldInputError('Select --stack view, serve or full');
    try {
      return await runNativeCommand(command, process.cwd(), stack);
    } catch (error) {
      if (error instanceof NativeInputError) throw new ScaffoldInputError(error.message);
      throw error;
    }
  }
  if (command === 'explain') {
    const { explainCommand } = await import('./explain-command.ts');
    return explainCommand(args);
  }
  if (command && ['scan', 'generate', 'inspect', 'context', 'graph', 'impact', 'check'].includes(command)) {
    const { projectCommand } = await import('./project-command.ts');
    return projectCommand(process.cwd(), command, args);
  }
  if (command === 'metrics') {
    const { metricsCommand } = await import('./metrics-command.ts');
    return metricsCommand(process.cwd(), args);
  }
  if (command === 'mcp') {
    const { mcpCommand } = await import('./mcp-command.ts');
    return mcpCommand(process.cwd(), args);
  }
  if (command === 'doctor') return doctor(argumentsFor(args, { json: { type: 'boolean' } }).json ?? false);
  if (command !== 'init') throw new ScaffoldInputError(usage);

  const { stack, dir } = argumentsFor(args, { stack: { type: 'string' }, dir: { type: 'string' } });
  if (!isStack(stack) || !dir?.trim()) throw new ScaffoldInputError(usage);
  console.log(`Created ${stack} project in ${createProject(process.cwd(), dir, stack)}`);
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const failure = error as NodeJS.ErrnoException;
  console.error(failure.message);
  process.exitCode = failure instanceof ScaffoldInputError || failure.code?.startsWith('ERR_PARSE_ARGS') ? 2 : 3;
}
