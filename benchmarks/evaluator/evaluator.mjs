import { readFile } from 'node:fs/promises';

const [fixture, ...extra] = process.argv.slice(2);
if ((fixture !== 'pass' && fixture !== 'fail') || extra.length > 0) {
  console.error('Usage: node benchmarks/evaluator/evaluator.mjs <pass|fail>');
  process.exitCode = 2;
} else {
  const input = new URL(`./fixtures/${fixture}.json`, import.meta.url);
  const observation = JSON.parse(await readFile(input, 'utf8'));
  const checks = [
    { id: 'SMOKE-01', passed: observation.statusCode === 200 },
    { id: 'SMOKE-02', passed: observation.body?.ready === true },
  ];
  const fullSuccess = checks.every(({ passed }) => passed);
  const acceptance = checks.map(({ id, passed }) => ({
    id,
    status: passed ? 'pass' : 'fail',
  }));

  console.log(JSON.stringify({
    mode: 'dry-run',
    experimentStatus: 'NOT_RUN',
    fixture,
    fullSuccess,
    acceptance,
  }));
  process.exitCode = fullSuccess ? 0 : 1;
}
