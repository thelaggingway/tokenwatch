import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  SCENARIO_AGENTIC,
  SCENARIO_NO_CACHE,
  SCENARIO_CACHED_MAX,
  SCENARIO_DEFAULT_TOKENS_M,
  scenarioMix,
  scenarioModels,
  defaultScenarioModel,
  scenarioRows,
  scenarioSummary,
  renderScenarioControls,
  renderScenarioSummaryHtml,
  renderScenarioTableHtml,
} from '../shared/scenario.mjs';
import { renderScenarioPage } from '../scripts/scenario-page.mjs';
import { assertScenarioPage, assertSocialMeta } from '../scripts/verify-seo.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// Card B preset check: "97% cached vs 0% cached" must match real presets.
// ---------------------------------------------------------------------------

test('scenario endpoints match the existing Agentic and No cached reads presets', async () => {
  assert.deepEqual(SCENARIO_AGENTIC, { inputPct: 2.5, cacheReadPct: 97, outputPct: 0.5 });
  assert.deepEqual(SCENARIO_NO_CACHE, { inputPct: 70, cacheReadPct: 0, outputPct: 30 });
  assert.equal(SCENARIO_CACHED_MAX, 97);
  assert.equal(SCENARIO_DEFAULT_TOKENS_M, 100);

  // Guard against preset drift in the classic text calculator script.
  const app = await readFile(join(ROOT, 'public', 'app.js'), 'utf8');
  assert.match(app, /agentic:\s*\{\s*totalTokens:\s*1000,\s*inputPct:\s*2\.5,\s*cacheReadPct:\s*97,\s*outputPct:\s*0\.5\s*\}/);
  assert.match(app, /'no-cache':\s*\{\s*totalTokens:\s*1000,\s*inputPct:\s*70,\s*cacheReadPct:\s*0,\s*outputPct:\s*30\s*\}/);
});

test('scenarioMix returns both presets exactly and interpolates to 100% between them', () => {
  assert.deepEqual(scenarioMix(97), SCENARIO_AGENTIC);
  assert.deepEqual(scenarioMix(0), SCENARIO_NO_CACHE);
  for (const cached of [0, 1, 25, 50, 73, 97]) {
    const mix = scenarioMix(cached);
    assert.equal(mix.cacheReadPct, cached);
    assert.ok(Math.abs(mix.inputPct + mix.cacheReadPct + mix.outputPct - 100) < 1e-9, `mix sums to 100 at ${cached}%`);
    assert.ok(mix.inputPct >= 2.5 && mix.inputPct <= 70);
    assert.ok(mix.outputPct >= 0.5 && mix.outputPct <= 30);
  }
  assert.deepEqual(scenarioMix(999), SCENARIO_AGENTIC, 'cached share clamps to 97');
  assert.deepEqual(scenarioMix(-5), SCENARIO_NO_CACHE, 'cached share clamps to 0');
});

// ---------------------------------------------------------------------------
// Scenario comparison math
// ---------------------------------------------------------------------------

const catalogModels = [
  // Cheap when cached, expensive when not.
  { id: 'org/model', name: 'Org: Test Model', provider: 'cache-lover', provider_display: 'Cache Lover', pricing: { input: 4, output: 8, cache_read: 0.4 } },
  // Cheap with no cache, worse with cache.
  { id: 'org/model', name: 'Org: Test Model', provider: 'plain', pricing: { input: 1, output: 2, cache_read: 0.5 } },
  // Missing output price cannot be priced at either mix here (0% cached needs output).
  { id: 'org/model', name: 'Org: Test Model', provider: 'broken', pricing: { input: 1, output: null, cache_read: 0.1 } },
  // Delivery variants stay out of the provider comparison.
  { id: 'org/model:batch', name: 'Org: Test Model (batch)', provider: 'batch', pricing: { input: 0.1, output: 0.2, cache_read: 0.01 } },
];

test('scenarioRows holds the model and token volume fixed while cached share changes totals and ranks', () => {
  const cachedRows = scenarioRows(catalogModels, { modelId: 'model', tokensM: 100, cachedPct: 97 });
  assert.deepEqual(cachedRows.map((row) => row.provider), ['plain', 'cache-lover'], 'standard offerings only, ordered by current total');
  const plain = cachedRows[0];
  const lover = cachedRows[1];

  // cache-lover at 97% cached: 2.5%*4 + 97%*0.4 + 0.5%*8 = 0.528/M -> $52.80 for 100M
  assert.ok(Math.abs(lover.currentRate - 0.528) < 1e-9);
  assert.ok(Math.abs(lover.currentTotal - 52.8) < 1e-9);
  // plain at 97% cached: 2.5%*1 + 97%*0.5 + 0.5%*2 = 0.520/M -> $52.00 for 100M
  assert.ok(Math.abs(plain.currentTotal - 52) < 1e-9);
  assert.equal(lover.rank, 2);
  assert.equal(plain.rank, 1);
  assert.equal(lover.providerName, 'Cache Lover');

  // At 0% cached both use 70% input + 30% output:
  // cache-lover: 0.7*4 + 0.3*8 = 5.2/M -> $520; plain: 0.7*1 + 0.3*2 = 1.3/M -> $130.
  assert.ok(Math.abs(lover.baseTotal - 520) < 1e-9);
  assert.ok(Math.abs(plain.baseTotal - 130) < 1e-9);
  assert.equal(lover.baseRank, 2);
  assert.equal(plain.baseRank, 1);
  assert.equal(lover.rankDelta, 0);

  // At 0% cached the current and baseline views are identical.
  const noCacheRows = scenarioRows(catalogModels, { modelId: 'model', tokensM: 100, cachedPct: 0 });
  for (const row of noCacheRows) {
    assert.equal(row.currentTotal, row.baseTotal);
    assert.equal(row.rank, row.baseRank);
    assert.equal(row.savings, 0);
  }
});

test('scenario rank changes and savings compare each provider at the same fixed workload', () => {
  const models = [
    { id: 'org/m', name: 'Org: M', provider: 'cached-winner', pricing: { input: 10, output: 20, cache_read: 0.1 } },
    { id: 'org/m', name: 'Org: M', provider: 'uncached-winner', pricing: { input: 1, output: 2, cache_read: 1 } },
  ];
  const rows = scenarioRows(models, { modelId: 'm', tokensM: 10, cachedPct: 97 });
  const cached = rows.find((row) => row.provider === 'cached-winner');
  const uncached = rows.find((row) => row.provider === 'uncached-winner');
  // cached-winner: (0.025*10 + 0.97*0.1 + 0.005*20)*10 = (0.25+0.097+0.1)*10 = $4.47
  // uncached-winner: (0.025*1 + 0.97*1 + 0.005*2)*10 = 1.005*10 = $10.05
  assert.ok(Math.abs(cached.currentTotal - 4.47) < 1e-9);
  assert.ok(Math.abs(uncached.currentTotal - 10.05) < 1e-9);
  // At 0% cached: cached-winner (7+6)*10=$130; uncached-winner (0.7+0.6)*10=$13.
  assert.equal(uncached.baseRank, 1);
  assert.equal(cached.baseRank, 2);
  assert.equal(cached.rank, 1);
  assert.equal(uncached.rank, 2);
  assert.equal(cached.rankDelta, 1);
  assert.equal(uncached.rankDelta, -1);

  const summary = scenarioSummary(rows);
  assert.equal(summary.cheapest.provider, 'cached-winner');
  assert.equal(summary.baseCheapest.provider, 'uncached-winner');
  assert.equal(summary.biggestMover.provider, 'cached-winner');
  assert.ok(Math.abs(summary.cheapestSaving - (13 - 4.47)) < 1e-9);
  assert.ok(summary.cheapestSavingPct > 0);
});

test('scenarioModels keeps standard models with at least two providers priceable at both mixes', () => {
  const options = scenarioModels([
    ...catalogModels,
    { id: 'solo/x', name: 'Solo X', provider: 'one', pricing: { input: 1, output: 2, cache_read: 0.1 } },
  ]);
  assert.deepEqual(options, [{ id: 'model', name: 'Test Model', providerCount: 2 }]);
  assert.equal(defaultScenarioModel(options), 'model');
  assert.equal(defaultScenarioModel([]), null);
});

// ---------------------------------------------------------------------------
// Server-rendered scenario page and metadata
// ---------------------------------------------------------------------------

test('scenario page server-renders the default comparison and Card B metadata', () => {
  const pricing = {
    models: [
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek: DeepSeek V4.1 Flash 1017', provider: 'a', provider_display: 'Alpha', pricing: { input: 4, output: 8, cache_read: 0.4 } },
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek: DeepSeek V4.1 Flash 1017', provider: 'b', provider_display: 'Beta', pricing: { input: 1, output: 2, cache_read: 0.5 } },
    ],
    providers: [],
    providers_meta: {},
  };
  const html = renderScenarioPage(pricing);
  assertScenarioPage(html);
  assertSocialMeta(html, 'scenario fixture');
  assert.match(html, /<title>How Much Does Caching Save\? Coding-Agent Costs \| TokenWatch<\/title>/);
  assert.match(html, /<meta name="twitter:card" content="summary_large_image" \/>/);
  assert.match(html, /<meta name="twitter:title" content="How Much Does Caching Save\? Coding-Agent Costs \| TokenWatch" \/>/);
  assert.match(html, /<meta property="og:image" content="https:\/\/tokenwatch\.wyrdwerk\.com\/og\/og-coding-agent\.png" \/>/);
  assert.match(html, /<meta name="twitter:image" content="https:\/\/tokenwatch\.wyrdwerk\.com\/og\/og-coding-agent\.png" \/>/);
  const table = html.match(/id="scenarioTable"[\s\S]*?<\/table>/)[0];
  assert.match(table, /Beta/);
  assert.match(table, /Alpha/);
  assert.match(html, /data-scenario-cached="97"[^>]*aria-pressed="true"/);
  assert.match(html, /data-scenario-cached="0"[^>]*aria-pressed="false"/);
  assert.match(html, /src="\/scenario-app\.js\?v=dev"/);
});

test('scenario view helpers escape catalog text and mark rank movements', () => {
  const rows = scenarioRows([
    { id: 'm', name: '<b>M</b>', provider: 'p1', provider_display: '<img src=x onerror=1>', pricing: { input: 10, output: 20, cache_read: 0.1 } },
    { id: 'm', name: '<b>M</b>', provider: 'p2', pricing: { input: 1, output: 2, cache_read: 1 } },
  ], { modelId: 'm', tokensM: 10, cachedPct: 97 });
  const state = { model: 'm', tokensM: 10, cachedPct: 97 };
  const html = renderScenarioTableHtml({ rows, state });
  assert.doesNotMatch(html, /<img|<b>/);
  assert.match(html, /&lt;img src=x onerror=1&gt;/);
  assert.match(html, /scenario-move-up/);
  assert.match(html, /scenario-move-down/);
  const summaryHtml = renderScenarioSummaryHtml({ summary: scenarioSummary(rows), state });
  assert.doesNotMatch(summaryHtml, /<img/);
  assert.match(summaryHtml, /Cheapest at 97% cached/);
  const controls = renderScenarioControls({ modelOptions: [{ id: 'm', name: 'M <1>', providerCount: 2 }], state });
  assert.match(controls, /M &lt;1&gt;/);
  assert.match(controls, /97% cached — Agentic/);
  assert.match(controls, /0% cached — No cached reads/);
});

test('every public HTML page carries description, absolute images, and a Twitter large card', async () => {
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'h') continue;
        files.push(...await walk(full));
      } else if (entry.name.endsWith('.html')) files.push(full);
    }
    return files;
  }
  const files = await walk(join(ROOT, 'public'));
  assert.ok(files.length > 200, `expected the built site, found ${files.length} HTML files`);
  for (const file of files) {
    const html = await readFile(file, 'utf8');
    assertSocialMeta(html, file.slice(ROOT.length + 1));
  }
});

test('approved card artwork files are 1200x630 PNGs under /og/', async () => {
  for (const name of ['og-image.png', 'og-card-a.png', 'og-coding-agent.png']) {
    const png = await readFile(join(ROOT, 'public', 'og', name));
    assert.equal(png.subarray(1, 4).toString(), 'PNG', name);
    assert.equal(png.readUInt32BE(16), 1200, name);
    assert.equal(png.readUInt32BE(20), 630, name);
  }
});
