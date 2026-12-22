/**
 * shared/scenario.mjs — coding-agent caching scenario math and view helpers.
 *
 * Holds one canonical model and total token volume fixed while varying the
 * cached share between the existing Agentic preset (97% cached, 2.5% fresh
 * input, 0.5% output) and No cached reads (0% cached, 70% fresh input, 30%
 * output). Between the endpoints, fresh input and output shares interpolate
 * linearly so the mix always totals 100%. Pure/Worker-safe and imported by
 * both the Node SEO generator and public/scenario-app.js.
 */

import { canonicalId, deliveryVariant } from './normalize.mjs';
import { blendedRate, AGENTIC_MIX } from './cost.mjs';
import { modelDisplayName, providerDisplayName } from './choose-page.mjs';

export const SCENARIO_PATH = '/scenarios/coding-agent/';
export const SCENARIO_IMAGE_PATH = '/og/og-coding-agent.png';
export const SCENARIO_TITLE = 'How Much Does Caching Save? Coding-Agent Costs | TokenWatch';
export const SCENARIO_DESCRIPTION = 'Hold the model and total token volume fixed, vary the cached share from 97% (the Agentic preset) to 0% (No cached reads), and compare every provider’s total and rank.';
export const SCENARIO_HEADING = 'How much does caching save?';
export const SCENARIO_SUBTITLE = 'Hold the model and total token volume fixed, then vary the cached share to see how provider totals and rankings change.';
export const SCENARIO_IMAGE_ALT = 'How much does caching save? 97% cached vs 0% cached';

/** The Agentic preset's mix — camera-ready match for the 97% cached pill. */
export const SCENARIO_AGENTIC = Object.freeze({
  inputPct: AGENTIC_MIX.inputPct,
  cacheReadPct: AGENTIC_MIX.cacheReadPct,
  outputPct: AGENTIC_MIX.outputPct,
});
/** The No cached reads preset's mix — camera-ready match for the 0% cached pill. */
export const SCENARIO_NO_CACHE = Object.freeze({ inputPct: 70, cacheReadPct: 0, outputPct: 30 });
export const SCENARIO_CACHED_MAX = SCENARIO_AGENTIC.cacheReadPct;
export const SCENARIO_DEFAULT_TOKENS_M = 100;
export const SCENARIO_DEFAULT_MODEL = 'deepseek-v4.1-flash-1017';

export function isStandardOffering(model) {
  const id = String(model?.id || '');
  return deliveryVariant(id) === null && !/:free$/i.test(id) && !/-batch$/i.test(id);
}

function clampCachedPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return SCENARIO_CACHED_MAX;
  return Math.min(SCENARIO_CACHED_MAX, Math.max(0, n));
}

/** Mix for a cached share between 0% and 97%. Endpoints equal the two presets. */
export function scenarioMix(cachedPct) {
  const c = clampCachedPct(cachedPct);
  if (c === SCENARIO_AGENTIC.cacheReadPct) return { ...SCENARIO_AGENTIC };
  if (c === 0) return { ...SCENARIO_NO_CACHE };
  const t = c / SCENARIO_CACHED_MAX;
  return {
    inputPct: SCENARIO_NO_CACHE.inputPct + (SCENARIO_AGENTIC.inputPct - SCENARIO_NO_CACHE.inputPct) * t,
    cacheReadPct: c,
    outputPct: SCENARIO_NO_CACHE.outputPct + (SCENARIO_AGENTIC.outputPct - SCENARIO_NO_CACHE.outputPct) * t,
  };
}

function scenarioModelName(id, offerings) {
  const names = offerings.map((offering) => String(offering?.name || '')).filter(Boolean);
  const prefixed = names.find((name) => /^[^/:]+: \S/.test(name));
  if (prefixed) return prefixed.slice(prefixed.indexOf(': ') + 2).trim();
  const bare = names.find((name) => !name.includes('/'));
  return modelDisplayName({ id, name: bare || undefined });
}

/**
 * Canonical models with at least two providers priced at both endpoint mixes,
 * most widely offered first. Standard delivery only (no :batch/tier/:free rows).
 */
export function scenarioModels(models) {
  const groups = new Map();
  for (const model of models || []) {
    if (!model || !isStandardOffering(model)) continue;
    const id = canonicalId(model.id);
    if (!groups.has(id)) groups.set(id, { id, offerings: [] });
    groups.get(id).offerings.push(model);
  }
  const out = [];
  for (const group of groups.values()) {
    const providers = new Set();
    for (const offering of group.offerings) {
      if (blendedRate(offering.pricing, SCENARIO_AGENTIC) == null) continue;
      if (blendedRate(offering.pricing, SCENARIO_NO_CACHE) == null) continue;
      providers.add(offering.provider);
    }
    if (providers.size < 2) continue;
    out.push({
      id: group.id,
      name: scenarioModelName(group.id, group.offerings),
      providerCount: providers.size,
    });
  }
  return out.sort((a, b) => b.providerCount - a.providerCount || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function defaultScenarioModel(modelOptions) {
  const options = modelOptions || [];
  if (options.some((option) => option.id === SCENARIO_DEFAULT_MODEL)) return SCENARIO_DEFAULT_MODEL;
  return options[0]?.id || null;
}

/**
 * Provider totals for one canonical model at a cached share, each compared
 * with the same model and token volume at 0% cached. Providers that cannot be
 * priced at either mix are omitted; rows are ordered by current total.
 */
export function scenarioRows(models, {
  modelId, tokensM = SCENARIO_DEFAULT_TOKENS_M, cachedPct = SCENARIO_CACHED_MAX,
  providers = [], providersMeta = {},
}) {
  const target = canonicalId(modelId);
  const mix = scenarioMix(cachedPct);
  const tokens = Number(tokensM);
  const tokenVolume = Number.isFinite(tokens) && tokens >= 0 ? tokens : 0;
  const byProvider = new Map();
  for (const model of models || []) {
    if (!model || !isStandardOffering(model) || canonicalId(model.id) !== target) continue;
    const currentRate = blendedRate(model.pricing, mix);
    const baseRate = blendedRate(model.pricing, SCENARIO_NO_CACHE);
    if (currentRate == null || baseRate == null) continue;
    const prev = byProvider.get(model.provider);
    if (!prev || currentRate < prev.currentRate) {
      byProvider.set(model.provider, {
        provider: model.provider,
        providerName: providerDisplayName(model.provider, model, providers, providersMeta),
        offering: model,
        currentRate,
        baseRate,
      });
    }
  }
  const rows = [...byProvider.values()].map((row) => ({
    ...row,
    currentTotal: row.currentRate * tokenVolume,
    baseTotal: row.baseRate * tokenVolume,
    savings: (row.baseRate - row.currentRate) * tokenVolume,
    savingsPct: row.baseRate > 0 ? (1 - row.currentRate / row.baseRate) * 100 : 0,
  }));
  const byCurrent = [...rows].sort((a, b) =>
    a.currentTotal - b.currentTotal || a.providerName.localeCompare(b.providerName) || a.provider.localeCompare(b.provider));
  const byBase = [...rows].sort((a, b) =>
    a.baseTotal - b.baseTotal || a.providerName.localeCompare(b.providerName) || a.provider.localeCompare(b.provider));
  byBase.forEach((row, index) => { row.baseRank = index + 1; });
  byCurrent.forEach((row, index) => {
    row.rank = index + 1;
    row.rankDelta = row.baseRank - row.rank;
  });
  return byCurrent;
}

export function scenarioSummary(rows) {
  const list = rows || [];
  const cheapest = list[0] || null;
  const baseCheapest = list.reduce((best, row) => (!best || row.baseRank < best.baseRank ? row : best), null);
  const cheapestSaving = cheapest && baseCheapest ? baseCheapest.baseTotal - cheapest.currentTotal : 0;
  const cheapestSavingPct = cheapest && baseCheapest && baseCheapest.baseTotal > 0
    ? (1 - cheapest.currentTotal / baseCheapest.baseTotal) * 100
    : 0;
  const movers = list
    .filter((row) => row.rankDelta !== 0)
    .sort((a, b) => Math.abs(b.rankDelta) - Math.abs(a.rankDelta) || b.rankDelta - a.rankDelta || a.providerName.localeCompare(b.providerName));
  return {
    pricedProviders: list.length,
    cheapest,
    baseCheapest,
    cheapestSaving,
    cheapestSavingPct,
    biggestMover: movers[0] || null,
  };
}

/** Mirror of scripts/seo-pages.mjs fmtPrice so server and client show identical USD values. */
export function formatScenarioPrice(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  if (n === 0) return '$0';
  if (Math.abs(n) < 0.01) return '$' + n.toFixed(4);
  if (Math.abs(n) < 1) return '$' + n.toFixed(3);
  return '$' + n.toFixed(2);
}

export function formatScenarioPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return String(Math.round(n * 100) / 100);
}

export function formatScenarioTokens(tokensM) {
  const n = Number(tokensM);
  return Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: 2 }) : '0';
}

export function formatScenarioMix(mix) {
  return `${formatScenarioPct(mix.inputPct)}% fresh input · ${formatScenarioPct(mix.cacheReadPct)}% cached input · ${formatScenarioPct(mix.outputPct)}% output`;
}

export function scenarioCalculatorHref(state) {
  const mix = scenarioMix(state.cachedPct);
  const params = new URLSearchParams();
  params.set('model', state.model);
  params.set('tokens', String(state.tokensM));
  params.set('mix', `${mix.inputPct},${mix.cacheReadPct},${mix.outputPct}`);
  return '/#' + params.toString();
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

/** Controls markup shared by the server render and the browser re-render. */
export function renderScenarioControls({ modelOptions, state, statusText = '' }) {
  const options = (modelOptions || []).map((option) =>
    `<option value="${escapeHtml(option.id)}"${option.id === state.model ? ' selected' : ''}>${escapeHtml(option.name)} · ${option.providerCount} providers</option>`).join('');
  const mix = scenarioMix(state.cachedPct);
  const agenticActive = state.cachedPct === SCENARIO_AGENTIC.cacheReadPct;
  const noneActive = state.cachedPct === 0;
  return `<div class="scenario-control-grid">
    <div class="control-group">
      <label for="scenarioModel">Model (held fixed)</label>
      <select id="scenarioModel">${options}</select>
      <small>Changing the model keeps the cached share; changing the cached share never changes the model.</small>
    </div>
    <div class="control-group">
      <label for="scenarioTokens">Total workload (million tokens)</label>
      <input type="number" id="scenarioTokens" min="0.1" step="1" value="${escapeHtml(state.tokensM)}" inputmode="decimal" />
      <small>Same total token volume for every cached share.</small>
    </div>
    <div class="control-group scenario-cache-field">
      <label for="scenarioCached">Cached share <span class="scenario-cached-value" id="scenarioCachedValue">${formatScenarioPct(state.cachedPct)}% cached</span></label>
      <input type="range" id="scenarioCached" min="0" max="${SCENARIO_CACHED_MAX}" step="1" value="${escapeHtml(state.cachedPct)}" />
      <div class="scenario-preset-row">
        <button type="button" class="scenario-preset-btn" data-scenario-cached="${SCENARIO_CACHED_MAX}" aria-pressed="${agenticActive}">${SCENARIO_CACHED_MAX}% cached — Agentic</button>
        <span class="scenario-vs">vs</span>
        <button type="button" class="scenario-preset-btn" data-scenario-cached="0" aria-pressed="${noneActive}">0% cached — No cached reads</button>
      </div>
    </div>
  </div>
  <p class="scenario-mix" id="scenarioMix">${escapeHtml(formatScenarioMix(mix))}</p>
  <div class="scenario-actions">
    <a class="choose-action-secondary" id="scenarioCalculatorLink" href="${escapeHtml(scenarioCalculatorHref(state))}">Open in calculator</a>
    <button type="button" class="choose-action-secondary" id="scenarioCopyLink">Copy link to this setup</button>
    <span class="choose-action-status" id="scenarioStatus" role="status" aria-live="polite">${escapeHtml(statusText)}</span>
  </div>`;
}

export function renderScenarioSummaryHtml({ summary, state }) {
  const { cheapest, baseCheapest, biggestMover, cheapestSaving, cheapestSavingPct, pricedProviders } = summary;
  if (!cheapest) {
    return '<p class="scenario-empty">No providers publish prices for both mixes for this model.</p>';
  }
  const cached = formatScenarioPct(state.cachedPct);
  const savingText = cheapestSaving > 0
    ? `${formatScenarioPrice(cheapestSaving)} (${cheapestSavingPct.toFixed(1)}%)`
    : 'No saving';
  const savingSub = cheapestSaving > 0
    ? `Cheapest bill: ${formatScenarioPrice(baseCheapest.baseTotal)} at 0% → ${formatScenarioPrice(cheapest.currentTotal)} at ${cached}%.`
    : `At ${cached}% cached the cheapest bill matches 0% cached.`;
  let moverValue = 'No rank changes';
  let moverSub = `The provider order is unchanged at ${cached}% cached.`;
  if (biggestMover) {
    const dir = biggestMover.rankDelta > 0 ? 'up' : 'down';
    moverValue = `${biggestMover.providerName} ${biggestMover.rankDelta > 0 ? '↑' : '↓'} ${Math.abs(biggestMover.rankDelta)} place${Math.abs(biggestMover.rankDelta) === 1 ? '' : 's'}`;
    moverSub = `Moved ${dir} from #${biggestMover.baseRank} at 0% cached to #${biggestMover.rank} at ${cached}% cached.`;
  }
  return `<article class="scenario-metric" data-scenario-metric="cheapest">
      <p class="scenario-metric-label">Cheapest at ${cached}% cached</p>
      <p class="scenario-metric-value">${escapeHtml(cheapest.providerName)}</p>
      <p class="scenario-metric-sub">${formatScenarioPrice(cheapest.currentTotal)} total · ${formatScenarioPrice(cheapest.currentRate)}/M blended</p>
    </article>
    <article class="scenario-metric" data-scenario-metric="no-cache">
      <p class="scenario-metric-label">Cheapest at 0% cached</p>
      <p class="scenario-metric-value">${escapeHtml(baseCheapest.providerName)}</p>
      <p class="scenario-metric-sub">${formatScenarioPrice(baseCheapest.baseTotal)} total · ${formatScenarioPrice(baseCheapest.baseRate)}/M blended</p>
    </article>
    <article class="scenario-metric" data-scenario-metric="saving">
      <p class="scenario-metric-label">Caching changes the cheapest bill by</p>
      <p class="scenario-metric-value">${savingText}</p>
      <p class="scenario-metric-sub">${savingSub}</p>
    </article>
    <article class="scenario-metric" data-scenario-metric="mover">
      <p class="scenario-metric-label">Biggest rank move</p>
      <p class="scenario-metric-value">${escapeHtml(moverValue)}</p>
      <p class="scenario-metric-sub">${moverSub} ${pricedProviders} providers priced.</p>
    </article>`;
}

export function renderScenarioTableHtml({ rows, state }) {
  if (!rows || !rows.length) {
    return '<p class="scenario-empty">No provider rows to compare for this model.</p>';
  }
  const cached = formatScenarioPct(state.cachedPct);
  const body = rows.map((row) => {
    const delta = row.rankDelta;
    const moveLabel = delta > 0 ? `↑ ${delta}` : delta < 0 ? `↓ ${Math.abs(delta)}` : '—';
    const moveClass = delta > 0 ? 'scenario-move-up' : delta < 0 ? 'scenario-move-down' : 'scenario-move-flat';
    const moveTitle = delta > 0
      ? `Up ${delta} place${delta === 1 ? '' : 's'} with caching: #${row.baseRank} at 0% cached → #${row.rank} at ${cached}% cached`
      : delta < 0
        ? `Down ${Math.abs(delta)} place${Math.abs(delta) === 1 ? '' : 's'} with caching: #${row.baseRank} at 0% cached → #${row.rank} at ${cached}% cached`
        : `Same rank (#${row.rank}) at 0% and ${cached}% cached`;
    const savings = row.savings > 0
      ? `${formatScenarioPrice(row.savings)} (${row.savingsPct.toFixed(1)}%)`
      : '—';
    return `<tr${row.rank === 1 ? ' class="is-cheapest"' : ''}>
        <td class="num">${row.rank}</td>
        <td>${escapeHtml(row.providerName)}</td>
        <td class="num">${formatScenarioPrice(row.currentTotal)}</td>
        <td class="num">${formatScenarioPrice(row.currentRate)}</td>
        <td class="num">${formatScenarioPrice(row.baseTotal)}</td>
        <td class="num">${savings}</td>
        <td class="num">${row.baseRank}</td>
        <td class="num"><span class="${moveClass}" title="${escapeHtml(moveTitle)}">${moveLabel}</span></td>
      </tr>`;
  }).join('\n      ');
  return `<table class="scenario-table" id="scenarioTable">
      <caption class="sr-only">Provider totals and rankings at ${cached}% cached vs 0% cached</caption>
      <thead><tr>
        <th scope="col" class="num">#</th>
        <th scope="col">Provider</th>
        <th scope="col" class="num">Total at ${cached}% cached</th>
        <th scope="col" class="num">Blended $/M</th>
        <th scope="col" class="num">Total at 0% cached</th>
        <th scope="col" class="num">Saving vs 0%</th>
        <th scope="col" class="num">Rank at 0%</th>
        <th scope="col" class="num">Rank change</th>
      </tr></thead>
      <tbody>
      ${body}
      </tbody>
    </table>`;
}
