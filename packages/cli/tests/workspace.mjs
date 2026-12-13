import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scratchRoot = fileURLToPath(new URL('../../../.ocf/', import.meta.url));

export function workspace(t, prefix) {
  mkdirSync(scratchRoot, { recursive: true });
  const directory = mkdtempSync(join(scratchRoot, prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
