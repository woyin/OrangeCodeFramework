import { parseArgs } from 'node:util';
import { explainDiagnostic } from '../core/src/explain.ts';

function fail(message: string, status: 1 | 2, json: boolean): number {
  if (json) console.log(JSON.stringify({ schemaVersion: '1.0', status: 'error', error: { message } }));
  else console.error(message);
  return status;
}

export function explainCommand(args: string[]): number {
  const json = args.includes('--json');
  let parsed;
  try {
    parsed = parseArgs({ args, options: { json: { type: 'boolean' } }, allowPositionals: true });
  } catch (error) {
    return fail((error as Error).message, 2, json);
  }

  if (parsed.positionals.length !== 1) return fail('Expected one diagnostic code', 2, json);
  const [code] = parsed.positionals;
  const result = explainDiagnostic(code);
  if (!result) return fail(`Unknown diagnostic code: ${code}`, 1, json);
  if (json) console.log(JSON.stringify(result));
  else console.log(`${result.code}\n${result.message}\n${result.action}`);
  return 0;
}
