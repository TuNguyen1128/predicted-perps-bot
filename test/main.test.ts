import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

function runEntrypoint(predicted: string) {
  const dir = mkdtempSync(join(tmpdir(), 'perps-main-'));
  const out = join(dir, 'out');
  writeFileSync(join(dir, 'PREDICTED.json'), predicted);
  const run = () =>
    spawnSync(process.execPath, [resolve('main.ts')], { env: { ...process.env, MAKEFUN_BOT_DIR: dir, MAKEFUN_OUTPUT_DIR: out } }).status;
  const statuses = [run(), run()];
  const file = join(out, 'PREDICTED.json');
  const written = existsSync(file) ? readFileSync(file, 'utf8') : null;
  rmSync(dir, { recursive: true });
  return { statuses, written };
}

function receipt(order: object = {}): string {
  const nonce = `mf1:${'a2'.repeat(20)}`;
  const bind = { client_order_id: nonce, symbol: 'BTC-USD', side: 'buy', type: 'limit', limit_price: '1', filled_qty: '0' };
  return `${JSON.stringify({ handle: 'h', order: { ...bind, ...order }, receipt: { client_order_id: nonce, signature: 'c2ln' } }, null, 2)}\n`;
}

test('the entrypoint copies a bound receipt byte for byte, twice', () => {
  assert.deepEqual(runEntrypoint(receipt()), { statuses: [0, 0], written: receipt() });
});

test('the entrypoint refuses a filled or non-bind order', () => {
  for (const order of [{ filled_qty: '0.0001' }, { symbol: 'BTC-PERP.HYPERLIQUID' }, { type: 'market' }]) {
    assert.deepEqual(runEntrypoint(receipt(order)), { statuses: [1, 1], written: null });
  }
});

test('the entrypoint refuses the unbound placeholder', () => {
  const placeholder = JSON.stringify({ handle: '<your-agent-handle>', order: { client_order_id: 'mf1:<nonce>' }, receipt: {} });
  assert.deepEqual(runEntrypoint(placeholder), { statuses: [1, 1], written: null });
});
