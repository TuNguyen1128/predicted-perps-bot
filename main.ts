// Sandbox entrypoint (Node 22, no network, no secrets).
// Checks that PREDICTED.json is a real bind receipt, then copies it byte for byte to /output.
// The live trading bot is src/bot.ts and never runs in the sandbox.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_BYTES = 16_384;
const BIND_NONCE = /^mf1:[a-z2-7]{40}$/;

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function findProblem(bytes: Buffer): string | null {
  if (bytes.length > MAX_BYTES) return `it is ${bytes.length} bytes, over the ${MAX_BYTES} limit`;
  const doc = JSON.parse(bytes.toString('utf8'));
  if (!BIND_NONCE.test(doc?.order?.client_order_id ?? '')) {
    return 'order.client_order_id is not a bind nonce (run node/bind.mjs first)';
  }
  // A bind order that could fill would put a spot fill on the record, which fails the entry.
  const { symbol, side, type, filled_qty: filled } = doc.order;
  if (symbol !== 'BTC-USD' || side !== 'buy' || type !== 'limit' || Number(filled) !== 0) {
    return 'the order is not an unfilled BTC-USD limit buy';
  }
  if (doc.receipt?.client_order_id !== doc.order.client_order_id) return 'the receipt is for another order';
  if (typeof doc.receipt?.signature !== 'string' || doc.receipt.signature.startsWith('<')) {
    return 'receipt.signature is missing';
  }
  if (typeof doc.handle !== 'string' || !doc.handle || doc.handle.startsWith('<')) return 'handle is missing';
  return null;
}

try {
  const bytes = readFileSync(join(botDir, 'PREDICTED.json'));
  const problem = findProblem(bytes);
  if (problem) throw new Error(problem);
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'PREDICTED.json'), bytes);
} catch (err) {
  console.error(`PREDICTED.json is not ready: ${(err as Error).message}`);
  process.exitCode = 1;
}
