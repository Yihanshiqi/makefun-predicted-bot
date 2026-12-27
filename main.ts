// Sandbox entrypoint for predicted-predictions-week-01 (Node 22+, stdlib only).
// Runs offline in the grading sandbox with env_secrets: false and copies
// PREDICTED.json byte-identically to /output/PREDICTED.json.

import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BIND_BYTES = 16_384;
const FILENAME = 'PREDICTED.json';

function locateBindFile(): string {
  const candidates: string[] = [];

  if (process.env.MAKEFUN_BOT_DIR?.trim()) {
    candidates.push(join(process.env.MAKEFUN_BOT_DIR.trim(), FILENAME));
  }
  candidates.push(join('/bot', FILENAME));

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  candidates.push(join(scriptDir, FILENAME));
  candidates.push(resolve(process.cwd(), FILENAME));

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Could not locate ${FILENAME} in any of: ${candidates.join(', ')}`);
}

function main(): void {
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR?.trim() || '/output';
  const sourcePath = locateBindFile();
  const stats = statSync(sourcePath);

  if (stats.size === 0) {
    throw new Error(`${sourcePath} is empty`);
  }
  if (stats.size > MAX_BIND_BYTES) {
    throw new Error(`${sourcePath} exceeds ${MAX_BIND_BYTES} byte limit (${stats.size} bytes)`);
  }

  mkdirSync(outputDir, { recursive: true });
  const destPath = join(outputDir, FILENAME);
  copyFileSync(sourcePath, destPath);
}

try {
  main();
} catch (err) {
  console.error(`Sandbox copy failed: ${(err as Error).message}`);
  process.exit(1);
}
