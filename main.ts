// Sandbox entrypoint for predicted-perps-week-01 (program/v1, Node 22).
// Validates PREDICTED.json, then copies it byte-identical to
// /output/PREDICTED.json. The live bot (node/bot.mjs) runs outside the
// sandbox on the entrant's own machine; nothing else here is scored.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const botDir = process.env.MAKEFUN_BOT_DIR ?? (existsSync('/bot/PREDICTED.json') ? '/bot' : here);
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const source = join(botDir, 'PREDICTED.json');

let raw: Buffer;
try {
  raw = readFileSync(source);
} catch (err) {
  console.error(`cannot read ${source}: ${(err as Error).message}`);
  process.exit(1);
}

if (raw.length === 0 || raw.length > 16384) {
  console.error(`PREDICTED.json size ${raw.length} outside 1..16384 bytes`);
  process.exit(1);
}

let doc: { handle?: unknown; order?: { client_order_id?: unknown }; receipt?: { signature?: unknown } };
try {
  doc = JSON.parse(raw.toString('utf8'));
} catch (err) {
  console.error(`PREDICTED.json is not valid JSON: ${(err as Error).message}`);
  process.exit(1);
}

const nonce = doc.order?.client_order_id;
if (typeof doc.handle !== 'string' || doc.handle.length === 0) {
  console.error('PREDICTED.json is missing a handle');
  process.exit(1);
}
if (typeof nonce !== 'string' || !/^mf1:[a-z2-7]{40}$/.test(nonce)) {
  console.error('PREDICTED.json order.client_order_id is not an mf1:<40-char base32> nonce');
  process.exit(1);
}
if (typeof doc.receipt?.signature !== 'string' || doc.receipt.signature.length === 0) {
  console.error('PREDICTED.json is missing receipt.signature');
  process.exit(1);
}

// Copy the exact bytes: the grader runs this twice and compares output.
mkdirSync(outputDir, { recursive: true });
writeFileSync(join(outputDir, 'PREDICTED.json'), raw);
console.log(`copied PREDICTED.json (${raw.length} bytes, handle=${doc.handle}) to ${outputDir}`);
