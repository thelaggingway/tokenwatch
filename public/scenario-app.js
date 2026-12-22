import {
  SCENARIO_CACHED_MAX,
  SCENARIO_DEFAULT_TOKENS_M,
  scenarioMix,
  scenarioModels,
  defaultScenarioModel,
  scenarioRows,
  scenarioSummary,
  formatScenarioMix,
  formatScenarioPct,
  formatScenarioTokens,
  scenarioCalculatorHref,
  renderScenarioControls,
  renderScenarioSummaryHtml,
  renderScenarioTableHtml,
} from '/shared/scenario.mjs';

window.TW?.initTheme?.();

const $ = (id) => document.getElementById(id);
let pricing = null;
let modelOptions = [];
let state = { model: null, tokensM: SCENARIO_DEFAULT_TOKENS_M, cachedPct: SCENARIO_CACHED_MAX };

function clampCached(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return SCENARIO_CACHED_MAX;
  return Math.min(SCENARIO_CACHED_MAX, Math.max(0, Math.round(n)));
}

function parseHash(hash) {
  const params = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  const tokens = Number(params.get('tokens'));
  return {
    model: params.get('model'),
    tokensM: Number.isFinite(tokens) && tokens > 0 ? tokens : SCENARIO_DEFAULT_TOKENS_M,
    cachedPct: params.get('cached') === null ? SCENARIO_CACHED_MAX : clampCached(params.get('cached')),
  };
}

function validModel(candidate) {
  return candidate && modelOptions.some((option) => option.id === candidate)
    ? candidate
    : defaultScenarioModel(modelOptions);
}

function readStateFromHash() {
  const parsed = parseHash(location.hash);
  state = { ...parsed, model: validModel(parsed.model) };
}

function syncHash() {
  const params = new URLSearchParams();
  params.set('model', state.model);
  params.set('tokens', String(state.tokensM));
  params.set('cached', String(state.cachedPct));
  const next = `${location.pathname}${location.search}#${params.toString()}`;
  if (`${location.pathname}${location.search}${location.hash}` !== next) {
    history.replaceState(null, '', next);
  }
}

function setStatus(message) {
  const status = $('scenarioStatus');
  if (status) status.textContent = message;
}

function updateControlDisplays() {
  const mix = scenarioMix(state.cachedPct);
  const cachedValue = $('scenarioCachedValue');
  if (cachedValue) cachedValue.textContent = `${formatScenarioPct(state.cachedPct)}% cached`;
  const mixEl = $('scenarioMix');
  if (mixEl) mixEl.textContent = formatScenarioMix(mix);
  const mixNote = $('scenarioMixNote');
  if (mixNote) mixNote.textContent = formatScenarioMix(mix);
  const range = $('scenarioCached');
  if (range && Number(range.value) !== state.cachedPct) range.value = String(state.cachedPct);
  for (const button of document.querySelectorAll('[data-scenario-cached]')) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.scenarioCached) === state.cachedPct));
  }
  const calc = $('scenarioCalculatorLink');
  if (calc) calc.href = scenarioCalculatorHref(state);
}

function renderResults() {
  const summaryEl = $('scenarioSummary');
  const tableWrap = $('scenarioTableWrap');
  const note = $('scenarioResultsNote');
  if (!pricing || !summaryEl || !tableWrap) return;
  const rows = scenarioRows(pricing.models, {
    modelId: state.model,
    tokensM: state.tokensM,
    cachedPct: state.cachedPct,
    providers: pricing.providers || [],
    providersMeta: pricing.providers_meta || {},
  });
  const summary = scenarioSummary(rows);
  const modelName = modelOptions.find((option) => option.id === state.model)?.name || state.model;
  if (note) {
    note.textContent = `${modelName} · ${formatScenarioTokens(state.tokensM)}M tokens · ${rows.length} providers priced at both mixes`;
  }
  summaryEl.innerHTML = renderScenarioSummaryHtml({ summary, state });
  tableWrap.innerHTML = renderScenarioTableHtml({ rows, state });
}

function bindControlEvents() {
  const model = $('scenarioModel');
  const tokens = $('scenarioTokens');
  const range = $('scenarioCached');
  if (model) model.addEventListener('change', () => {
    state.model = validModel(model.value);
    syncHash();
    renderResults();
    setStatus('');
  });
  if (tokens) tokens.addEventListener('input', () => {
    const value = Number(tokens.value);
    if (!Number.isFinite(value) || value <= 0) {
      setStatus('Enter a token volume greater than 0.');
      return;
    }
    state.tokensM = value;
    syncHash();
    renderResults();
    setStatus('');
  });
  if (range) range.addEventListener('input', () => {
    state.cachedPct = clampCached(range.value);
    updateControlDisplays();
    syncHash();
    renderResults();
    setStatus('');
  });
  for (const button of document.querySelectorAll('[data-scenario-cached]')) {
    button.addEventListener('click', () => {
      state.cachedPct = clampCached(button.dataset.scenarioCached);
      updateControlDisplays();
      syncHash();
      renderResults();
      setStatus('');
    });
  }
  const copy = $('scenarioCopyLink');
  if (copy) copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      setStatus('Link copied.');
    } catch {
      setStatus('Copy failed. Copy the address bar URL instead.');
    }
  });
}

function renderControls() {
  const container = $('scenarioControls');
  if (!container) return;
  container.innerHTML = renderScenarioControls({ modelOptions, state });
  bindControlEvents();
  updateControlDisplays();
}

async function init() {
  try {
    const response = await fetch('/pricing.json');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    pricing = await response.json();
  } catch {
    setStatus('Could not load pricing data. Refresh to try again.');
    return;
  }
  modelOptions = scenarioModels(pricing.models);
  readStateFromHash();
  if (!state.model) {
    state.model = defaultScenarioModel(modelOptions);
    setStatus('No model with two priced providers is available.');
  }
  renderControls();
  renderResults();
  syncHash();
}

init();
