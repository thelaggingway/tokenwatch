import { SITE, esc, renderStaticPage } from './seo-pages.mjs';
import {
  SCENARIO_PATH,
  SCENARIO_IMAGE_PATH,
  SCENARIO_TITLE,
  SCENARIO_DESCRIPTION,
  SCENARIO_HEADING,
  SCENARIO_SUBTITLE,
  SCENARIO_IMAGE_ALT,
  SCENARIO_AGENTIC,
  SCENARIO_DEFAULT_TOKENS_M,
  scenarioMix,
  scenarioModels,
  defaultScenarioModel,
  scenarioRows,
  scenarioSummary,
  formatScenarioMix,
  formatScenarioTokens,
  renderScenarioControls,
  renderScenarioSummaryHtml,
  renderScenarioTableHtml,
} from '../shared/scenario.mjs';

export function scenarioStructuredData() {
  const url = `${SITE}${SCENARIO_PATH}`;
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebPage',
        '@id': `${url}#page`,
        url,
        name: 'Coding-agent caching cost scenario',
        description: SCENARIO_DESCRIPTION,
        isPartOf: { '@type': 'WebSite', name: 'TokenWatch', url: `${SITE}/` },
        publisher: { '@type': 'Organization', name: 'WyrdWerk', url: 'https://wyrdwerk.com' },
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Text pricing', item: `${SITE}/` },
          { '@type': 'ListItem', position: 2, name: 'Coding-agent caching', item: url },
        ],
      },
    ],
  };
}

export function renderScenarioPage(pricing) {
  const models = pricing?.models || [];
  const providers = pricing?.providers || [];
  const providersMeta = pricing?.providers_meta || {};
  const modelOptions = scenarioModels(models);
  const state = {
    model: defaultScenarioModel(modelOptions),
    tokensM: SCENARIO_DEFAULT_TOKENS_M,
    cachedPct: SCENARIO_AGENTIC.cacheReadPct,
  };
  const rows = scenarioRows(models, {
    modelId: state.model,
    tokensM: state.tokensM,
    cachedPct: state.cachedPct,
    providers,
    providersMeta,
  });
  const summary = scenarioSummary(rows);
  const modelName = modelOptions.find((option) => option.id === state.model)?.name || state.model || 'this model';
  const mix = scenarioMix(state.cachedPct);
  const resultsNote = state.model
    ? `${esc(modelName)} · ${esc(formatScenarioTokens(state.tokensM))}M tokens · ${rows.length} providers priced at both mixes`
    : 'Choose a model to compare providers.';

  const body = `
    <section class="scenario-intro seo-prose">
      <p>The <strong>Agentic</strong> preset assumes 97% of prompt tokens are cached reads; <strong>No cached reads</strong> assumes 0%. This scenario holds one model and one total token volume fixed, then moves the cached share between those two presets so you can see how provider totals and rankings change.</p>
    </section>
    <section class="scenario-controls" id="scenarioControls" aria-label="Scenario controls">
      ${renderScenarioControls({ modelOptions, state })}
    </section>
    <section class="scenario-results" aria-labelledby="scenarioResultsHeading">
      <div class="scenario-results-head">
        <h2 id="scenarioResultsHeading">Provider totals and rankings</h2>
        <p id="scenarioResultsNote" class="choose-muted">${resultsNote}</p>
      </div>
      <div id="scenarioSummary" class="scenario-summary-grid" aria-live="polite">
        ${renderScenarioSummaryHtml({ summary, state })}
      </div>
      <div class="table-wrap scenario-table-wrap" id="scenarioTableWrap">
        ${renderScenarioTableHtml({ rows, state })}
      </div>
      <p class="seo-note">Prices are published USD per million tokens at <span id="scenarioMixNote">${esc(formatScenarioMix(mix))}</span>. Providers that cannot be priced at both mixes are omitted. Fresh input includes the published cache-write tariff where it applies; caching estimates exclude additional cache-storage charges and are not invoices.</p>
    </section>
    <section class="seo-prose scenario-about">
      <h2>How this scenario works</h2>
      <p>The endpoints are the existing text-calculator presets, unchanged:</p>
      <ul class="scenario-preset-list">
        <li><strong>Agentic preset — 97% cached:</strong> 2.5% fresh input · 97% cached input · 0.5% output.</li>
        <li><strong>No cached reads preset — 0% cached:</strong> 70% fresh input · 0% cached input · 30% output.</li>
      </ul>
      <p>Between 0% and 97%, fresh input and output shares interpolate linearly with the cached share, so the mix always totals 100%. At 97% it is exactly the Agentic preset; at 0% it is exactly No cached reads. The model and total token volume stay fixed while you move the slider or switch presets.</p>
      <p>Totals use each provider's published prices for the model and mix; blended $/M is the effective rate before multiplying by token volume. Missing cache-read pricing falls back to the original input rate, never to $0. For the full calculator and other filters, use the <a href="/">text pricing calculator</a>; for model suggestions, see the <a href="/choose/?useCase=agentic-coding">coding-agent model finder</a>; the calculation rules are on the <a href="/docs/methodology/">methodology page</a>.</p>
    </section>`;

  return renderStaticPage({
    title: SCENARIO_TITLE,
    description: SCENARIO_DESCRIPTION,
    canonicalPath: SCENARIO_PATH,
    heading: SCENARIO_HEADING,
    subtitle: SCENARIO_SUBTITLE,
    breadcrumbs: [
      { name: 'Text pricing', path: '/' },
      { name: 'Coding-agent caching', path: SCENARIO_PATH },
    ],
    body,
    structuredData: scenarioStructuredData(),
    scripts: '<script type="module" src="/scenario-app.js?v=dev"></script>',
    image: SCENARIO_IMAGE_PATH,
    imageAlt: SCENARIO_IMAGE_ALT,
  });
}
