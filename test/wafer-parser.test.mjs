import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseWafer } from '../scripts/lib.mjs';
import { blendedRate, AGENTIC_MIX } from '../shared/cost.mjs';

// Pricing cards from https://pass.wafer.ai/v1/models on 2026-12-12 (issue #87).
const RESPONSE = {
  object: 'list',
  data: [
    {
      id: 'DeepSeek-V4.1-Flash-1017',
      wafer: {
        display_name: 'DeepSeek V4.1 Flash 1017',
        context_length: 1048576,
        pricing: {
          cache_read_cents_per_million: 1,
          cache_read_microcents_per_million: 650000,
          currency: 'usd',
          input_cents_per_million: 7,
          input_microcents_per_million: 6600000,
          output_cents_per_million: 50,
        },
      },
    },
    {
      id: 'DeepSeek-V4-Flash-0423',
      wafer: {
        pricing: {
          cache_read_cents_per_million: 2,
          cache_read_microcents_per_million: 2400000,
          currency: 'usd',
          input_cents_per_million: 12,
          output_cents_per_million: 17,
        },
      },
    },
    {
      id: 'Ergo',
      wafer: {
        pricing: {
          cache_read_cents_per_million: 3,
          currency: 'usd',
          input_cents_per_million: 100,
          output_cents_per_million: 300,
        },
      },
    },
    {
      id: 'zero-and-missing',
      wafer: {
        pricing: {
          currency: 'usd',
          input_cents_per_million: 7,
          input_microcents_per_million: 0,
          output_cents_per_million: 50,
        },
      },
    },
  ],
};

const rows = Object.fromEntries(parseWafer(RESPONSE).map((r) => [r.id, r]));
const close = (actual, expected) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} !== ${expected}`);

test('parseWafer prefers microcents when the cent field rounds up', () => {
  const { pricing } = rows['DeepSeek-V4.1-Flash-1017'];
  close(pricing.input, 0.066);
  close(pricing.cache_read, 0.0065);
  close(pricing.output, 0.5);
  // 1B tokens at 2.5% fresh / 97% cache read / 0.5% output: $10.455, not the whole-cent $13.95.
  close(blendedRate(pricing, AGENTIC_MIX) * 1000, 10.455);
});

test('parseWafer prefers microcents when the cent field rounds down', () => {
  close(rows['DeepSeek-V4-Flash-0423'].pricing.cache_read, 0.024);
});

test('parseWafer falls back to whole cents when no microcent field is published', () => {
  assert.deepEqual(rows.Ergo.pricing, { input: 1, output: 3, cache_read: 0.03, cache_write: null });
});

test('parseWafer keeps an explicit microcent zero and leaves missing rates null', () => {
  const { pricing } = rows['zero-and-missing'];
  assert.equal(pricing.input, 0);
  assert.equal(pricing.cache_read, null);
  assert.equal(pricing.cache_write, null);
});
