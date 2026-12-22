import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseBoundless } from '../scripts/lib.mjs';

// Unmodified https://inference.boundless.network/api/catalog response, 2026-12-22.
const fixture = JSON.parse(await readFile(new URL('./fixtures/boundless-catalog.json', import.meta.url), 'utf8'));
const byId = (id) => parseBoundless(fixture).find((m) => m.id === id);

test('Boundless catalog prices pass through as USD per million', () => {
  const glm = byId('z-ai/glm-5.3-flash');
  assert.deepEqual(glm.pricing, { input: 0.065, output: 0.217, cache_read: 0.013, cache_write: null });
  assert.equal(glm.context_length, 1048576);
  assert.deepEqual(glm.input_modalities, ['text', 'image', 'video']);
  assert.equal(byId('moonshotai/kimi-k3.1-pro').org, 'moonshot');
  assert.equal(byId('harness-hub/inkling-2-mini-pi-adapted').org, 'thinkingmachines');
});

test('Boundless ZDR is tagged only on models the catalog marks zdr', () => {
  assert.equal(byId('z-ai/glm-5.3').zdr, true);
  assert.equal(byId('anthropic/claude-opus-5.6').zdr, undefined); // non-zdr
  assert.equal(byId('openai/gpt-6-luna').zdr, undefined);         // no retention claim published
});

test('Boundless flags application-only models and credits the original creator', () => {
  const gated = parseBoundless(fixture).filter((m) => m.approval_required);
  assert.deepEqual(Object.fromEntries(gated.map((m) => [m.id, m.org])), {
    'boundless/qwen4-35b-a3b-uncensored': 'qwen',
    'boundless/inkling-2-mini-abliterated': 'thinkingmachines',
    'boundless/glm-5.3-flash-abliterated': 'z-ai',
    'boundless/deepseek-v4.1-flash-1214-abliterated': 'deepseek',
    'boundless/deepseek-v4.1-flash-1017-abliterated': 'deepseek',
    'boundless/ergo-cyber': 'amazon',
    'boundless/kimi-k3.1-pro-abliterated': 'moonshot',
  });
});

test('Boundless skips unpriced and non-serving models', () => {
  const rows = parseBoundless(fixture);
  assert.equal(rows.length, 27);
  assert.ok(!rows.some((m) => m.id === 'convaiinnovations/laya'));
  const down = { ...fixture, data: [{ ...fixture.data[0], serving: false }] };
  assert.deepEqual(parseBoundless(down), []);
});

test('Boundless rejects a changed price unit and keeps a missing cache price unknown', () => {
  assert.throws(() => parseBoundless({ ...fixture, unit: 'per_token' }), /unit changed/);
  const [row] = parseBoundless({ ...fixture, data: [{ ...fixture.data[0], cachedInputPerMillionTokens: null }] });
  assert.equal(row.pricing.cache_read, null);
});
