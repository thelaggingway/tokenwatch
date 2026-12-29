import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseCerebras,
  parseFireworksMarkdown,
  validateFireworksSnapshot,
  parseTogetherMarkdown,
  validateTogetherSnapshot,
  parseHyperbolicMarkdown,
  validateHyperbolicSnapshot,
  parseBloodrunnerSnapshot,
  validateBloodrunnerSnapshot,
  dedupModels,
} from '../scripts/lib.mjs';
import {
  deliveryVariant,
  normalizeDeliveryVariant,
  stripDeliveryVariant,
} from '../shared/normalize.mjs';
import { skuFromId } from '../shared/price-history.mjs';

const readFixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

test('Cerebras public JSON parser extracts pricing, limits, and capabilities', () => {
  const data = JSON.parse(readFixture('cerebras-models.json'));
  const rows = parseCerebras(data);
  assert.equal(rows.length, 3);
  const qwen = rows.find((r) => r.id === 'qwen/qwen3.8-27b');
  assert.ok(qwen, 'should align qwen-3.8-27b via hugging_face_id');
  assert.equal(qwen.provider, 'cerebras');
  assert.equal(qwen.pricing.input, 0.99);
  assert.equal(qwen.pricing.output, 1.49);
  assert.equal(qwen.context_length, 65536);
  assert.equal(qwen.max_completion_tokens, 32768);
  assert.equal(qwen.supports_tool_choice, true);
  assert.ok(qwen.supported_parameters.includes('tools'));
  assert.ok(qwen.supported_parameters.includes('structured_outputs'));
});

test('Fireworks markdown parser emits standard + priority + spot + inline tiers and skips (US)', () => {
  const md = readFixture('fireworks-pricing.md');
  const rows = parseFireworksMarkdown(md);
  assert.ok(rows.length >= 60, `expected >= 60 rows, got ${rows.length}`);
  assert.equal(rows.filter((r) => /\(US(?:-only)?\)/i.test(r.name)).length, 0);

  const dsStd = rows.find((r) => r.id === 'deepseek-v4.1-flash-1214');
  assert.deepEqual(dsStd?.pricing, { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: null });

  const dsPrio = rows.find((r) => r.id === 'deepseek-v4.1-flash-1214:priority');
  assert.deepEqual(dsPrio?.pricing, { input: 0.1875, output: 0.75, cache_read: 0.00375, cache_write: null });

  const dsSpot = rows.find((r) => r.id === 'deepseek-v4.1-flash-1214:spot');
  assert.deepEqual(dsSpot?.pricing, { input: 0.075, output: 0.3, cache_read: 0.0015, cache_write: null });

  const dsFlex = rows.find((r) => r.id === 'deepseek-v4.1-flash-1214:flex');
  assert.ok(dsFlex);
  assert.equal(dsFlex.pricing.input, 0.075);

  const dsUltra = rows.find((r) => r.id === 'deepseek-v4.1-flash-1214:ultrafast');
  assert.ok(dsUltra);
  assert.equal(dsUltra.pricing.input, 0.375);

  // Decision model Rune ($0 output) and embeddings must not be emitted
  assert.equal(rows.find((r) => r.id.includes('rune')), undefined);

  assert.equal(validateFireworksSnapshot({ models: rows }), null);
  assert.match(
    validateFireworksSnapshot({ models: rows.slice(0, 20) }, { models: rows }),
    /dropped/i,
  );
});

test('Together markdown parser extracts Chat + Vision, normalizes :fast/:spot, and skips Free/US-only', () => {
  const md = readFixture('together-models.md');
  const rows = parseTogetherMarkdown(md);
  assert.ok(rows.length >= 20, `expected >= 20 rows, got ${rows.length}`);

  const dsFast = rows.find((r) => r.id === 'deepseek-ai/DeepSeek-V4.1-Flash-1017:fast');
  assert.ok(dsFast);
  assert.equal(dsFast.pricing.input, 0.6);
  assert.equal(dsFast.quantization, 'fp8');
  assert.equal(dsFast.context_length, 1000000);
  assert.deepEqual(dsFast.supported_parameters, ['tools', 'structured_outputs']);

  const dsSpot = rows.find((r) => r.id === 'deepseek-ai/DeepSeek-V4.1-Flash-1017:spot');
  assert.ok(dsSpot);
  assert.equal(dsSpot.pricing.input, 0.2);
  assert.equal(dsSpot.quantization, 'nvfp4');

  // Free model (Ternary Bonsai 27B) and US-only rows excluded
  assert.equal(rows.find((r) => r.id.includes('Ternary-Bonsai')), undefined);
  assert.equal(rows.filter((r) => /\(US-only\)/i.test(r.name)).length, 0);

  assert.equal(validateTogetherSnapshot({ models: rows }), null);
});

test('Hyperbolic markdown parser joins prices with Context and output limits', () => {
  const md = readFixture('hyperbolic-overview.md');
  const rows = parseHyperbolicMarkdown(md);
  assert.equal(rows.length, 10);
  const glm = rows.find((r) => r.id === 'glm-5.3-flash');
  assert.deepEqual(glm?.pricing, { input: 0.15, output: 0.5, cache_read: 0.03, cache_write: null });
  assert.equal(glm.context_length, 1048576);
  assert.equal(glm.max_completion_tokens, 131072);
  assert.equal(validateHyperbolicSnapshot({ models: rows }), null);
});

test('Baseten Bloodrunner snapshot validates and parses cleanly', () => {
  const snap = JSON.parse(readFileSync(new URL('../data/bloodrunner/baseten-pricing.json', import.meta.url), 'utf8'));
  assert.equal(validateBloodrunnerSnapshot(snap), null);
  const rows = parseBloodrunnerSnapshot(snap);
  assert.equal(rows.length, 21);
  const glm = rows.find((r) => r.id === 'z-ai/glm-5.3');
  assert.deepEqual(glm?.pricing, { input: 1.4, output: 4.4, cache_read: 0.14, cache_write: null });
  const fast = rows.find((r) => r.id === 'deepseek/deepseek-v4.1-flash:fast');
  assert.ok(fast, 'includes DeepSeek V4.1 Flash Fast missing from OpenRouter');
  assert.match(validateBloodrunnerSnapshot({ provider: 'baseten', source_url: 'https://x.test', models: [] }), /expected at least 1/i);
});

test(':spot delivery variant is recognized across normalize and price-history helpers', () => {
  assert.equal(deliveryVariant('fireworks/ember-1:spot'), 'spot');
  assert.equal(stripDeliveryVariant('fireworks/ember-1:spot'), 'fireworks/ember-1');
  assert.equal(normalizeDeliveryVariant('deepseek-v4.1-flash-spot'), 'deepseek-v4.1-flash:spot');
  assert.equal(skuFromId('fireworks/ember-1:spot'), ':spot');
});

test('Fireworks aliases retain direct tariffs and distinct delivery tiers, including cached IDs', () => {
  const direct = parseFireworksMarkdown(readFixture('fireworks-pricing.md'))
    .filter(m => /^(qwen3\.8-max|nemotron-3-ultra-nvfp4)/.test(m.id));
  const routes = ['qwen/qwen3.8-2.4t-a95b', 'nvidia/nemotron-3-ultra-550b-a55b', 'nvidia/nemotron-3-ultra-550b-a55b:spot']
    .map(id => ({ id, provider: 'fireworks', quantization: 'unknown', context_length: 1000000, pricing: { input: 99 } }));
  const rows = dedupModels([...direct, ...routes], { getSource: m => routes.includes(m) ? 'openrouter' : 'direct' });
  assert.equal(rows.length, 5);
  const qwen = rows.find(m => m.id === 'qwen3.8-2.4t-a95b');
  assert.equal(qwen.provider_model_id, 'qwen3.8-max');
  assert.equal(qwen.context_length, 1000000);
  assert.equal(qwen.pricing.input, 2);
  assert.ok(rows.some(m => m.id === 'qwen3.8-2.4t-a95b:priority' && m.context_length == null));
  const ultra = rows.filter(m => m.id.startsWith('nemotron-3-ultra-nvfp4'));
  assert.deepEqual(ultra.map(m => m.pricing.input), [0.6, 0.75, 0.3]);
  assert.ok(ultra.every(m => m.quantization === 'nvfp4'));
  assert.equal(ultra[2].context_length, 1000000);
});

test('conflicting Fireworks precision warns without dropping rows or merging other hosts or tiers', () => {
  const direct = { provider: 'fireworks', id: 'nemotron-3-ultra-nvfp4', quantization: 'nvfp4' };
  const route = { provider: 'fireworks', id: 'nvidia/nemotron-3-ultra-550b-a55b', quantization: 'fp8' };
  const input = [direct, { ...direct, provider: 'other' }, route, { ...route, provider: 'other', quantization: null },
    { ...route, id: `${route.id}:spot`, quantization: null }];
  const issues = [];
  const rows = dedupModels(input, { getSource: m => m === direct || m.id === direct.id ? 'direct' : 'openrouter', onAliasConflict: s => issues.push(s) });
  assert.deepEqual(rows, input);
  assert.equal(issues.length, 1);
  assert.match(issues[0], /fp8/i);
});

test('new OpenRouter spelling differences warn but do not silently collapse offerings', () => {
  const direct = { provider: 'together', id: 'org/model-1.5', name: 'Model 1.5' };
  const route = { provider: 'together', id: 'org/model-v1.5', name: 'Org: Model 1.5' };
  const rows = [direct, route, { ...route, id: 'org/model-v1.5:spot' }, { ...route, provider: 'baseten' }];
  const issues = [];
  assert.deepEqual(dedupModels(rows, {
    getSource: m => m === direct ? 'direct' : 'openrouter',
    onAliasConflict: s => issues.push(s),
  }), rows);
  assert.equal(issues.length, 1);
  assert.match(issues[0], /model-v1\.5/);
});

test('dedupModels safely backfills OpenRouter operational metadata onto direct winners without copying zdr or uptime', () => {
  const directRow = {
    id: 'z-ai/glm-5.3',
    name: 'GLM-5.3',
    provider: 'baseten',
    quantization: null,
    context_length: null,
    max_completion_tokens: null,
    supported_parameters: null,
    supports_tool_choice: null,
    pricing: { input: 1.4, output: 4.4, cache_read: 0.14, cache_write: null },
  };
  const orRow = {
    id: 'z-ai/glm-5.3',
    name: 'Z.AI: GLM 5.3',
    provider: 'baseten',
    quantization: 'fp8',
    context_length: 1048576,
    max_completion_tokens: 131072,
    supported_parameters: ['tools', 'structured_outputs'],
    supports_tool_choice: true,
    uptime_30m: 99.8,
    uptime_1d: 99.9,
    zdr: true,
    pricing: { input: 1.82, output: 5.72, cache_read: 0.182, cache_write: null },
  };
  const src = new WeakMap([[directRow, 'direct'], [orRow, 'openrouter']]);
  const deduped = dedupModels([directRow, orRow], { getSource: (m) => src.get(m) });

  assert.equal(deduped.length, 1);
  const out = deduped[0];
  // Direct pricing wins
  assert.equal(out.pricing.input, 1.4);
  assert.equal(out.pricing.output, 4.4);
  // Safe operational metadata backfilled
  assert.equal(out.context_length, 1048576);
  assert.equal(out.max_completion_tokens, 131072);
  assert.equal(out.quantization, 'fp8');
  assert.deepEqual(out.supported_parameters, ['tools', 'structured_outputs']);
  assert.equal(out.supports_tool_choice, true);
  // Route-specific ZDR and uptime MUST NOT be copied onto direct rows
  assert.equal(out.zdr, undefined);
  assert.equal(out.uptime_30m, undefined);
  assert.equal(out.uptime_1d, undefined);
});
