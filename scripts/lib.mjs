/**
 * lib.mjs — shared utilities for TokenWatch pricing pipelines.
 * Used by fetch-pricing.mjs, fetch-images.mjs, fetch-videos.mjs.
 */

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

// ── helpers ───────────────────────────────────────────────────────────────────

/** Parse a pricing value that may be a string ("0.435e-6", "$0.0000014"), number, or null. */
export function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = typeof v === 'string' ? v.replace(/[$,]/g, '').trim() : v;
  const n = typeof s === 'string' ? parseFloat(s) : s;
  return Number.isFinite(n) ? n : null;
}

/** $/token → $/M tokens */
export const perTokToPerM = (v) => { const n = num(v); return n === null ? null : n * 1e6; };
/** cents/M → $/M tokens */
export const centsToDollars = (v) => { const n = num(v); return n === null ? null : n / 100; };
export const passthrough = (v) => num(v);
/** microcents/M → $/M tokens (1 cent = 1e6 microcents) */
export const microcentsToDollars = (v) => { const n = num(v); return n === null ? null : n / 1e8; };

// ── direct provider parsers ───────────────────────────────────────────────────

/** Wafer https://pass.wafer.ai/v1/models. Wafer bills `<leg>_microcents_per_million` when
 * present, else the whole-cent field (https://docs.wafer.ai/serverless/usage#how-requests-are-billed).
 * Cache reads keep the cents fallback too: some models (Ergo) publish only cents. */
export function parseWafer(data) {
  const rate = (p, leg) =>
    microcentsToDollars(p[`${leg}_microcents_per_million`]) ?? centsToDollars(p[`${leg}_cents_per_million`]);
  return (data.data || [])
    .filter((m) => m.wafer?.pricing)
    .map((m) => {
      const p = m.wafer.pricing;
      return {
        id: m.id,
        name: m.wafer?.display_name || m.id,
        provider: 'wafer',
        quantization: null,
        discount: 0,
        context_length: m.wafer?.context_length ?? m.max_model_len ?? null,
        pricing: {
          input: rate(p, 'input'),
          output: rate(p, 'output'),
          cache_read: rate(p, 'cache_read'),
          cache_write: rate(p, 'cache_write'),
        },
      };
    });
}

/** Arilo https://api.arilo.id/v1/models → requested DeepSeek SKU (costs already USD/M). */
export function parseArilo(data) {
  const models = Array.isArray(data?.data) ? data.data : [];
  return models
    .filter((m) => m?.id === 'deepseek-v4.1-flash')
    .map((m) => ({
      id: m.id,
      name: 'DeepSeek V4.1 Flash',
      org: 'deepseek',
      provider: 'arilo',
      // Provider-confirmed SKU details not exposed in the public catalog:
      // https://github.com/thelaggingway/tokenwatch/issues/22#issuecomment-5992990470
      quantization: 'mxfp4',
      max_completion_tokens: 60000,
      discount: 0,
      context_length: m.max_context_tokens ?? null,
      pricing: {
        input: passthrough(m.cost?.input),
        output: passthrough(m.cost?.output),
        cache_read: passthrough(m.cost?.cache_read),
        cache_write: null, // No separate cache-write charge (same provider confirmation)
      },
    }));
}

/** Sference https://api.sference.com/v1/models → model records (prices already $/M). */
export function parseSference(data) {
  return (data.data || [])
    .filter((m) => m.modality === 'text_generation')
    .map((m) => ({
      id: m.id,
      name: m.display_name || m.id,
      provider: 'sference',
      quantization: null,
      discount: 0,
      context_length: m.context_tokens ?? null,
      pricing: {
        input: passthrough(m.pricing?.input_per_million_usd),
        output: passthrough(m.pricing?.output_per_million_usd),
        cache_read: passthrough(m.pricing?.cached_input_per_million_usd),
        cache_write: passthrough(
          m.pricing?.cache_write_per_million_usd
          ?? m.pricing?.cached_write_per_million_usd
          ?? m.pricing?.cache_write
        ),
      },
    }));
}
/**
 * Slug for OpenRouter's per-model /endpoints call. Variant ids such as
 * `anthropic/claude-haiku-5.5:batch` share the base model's `canonical_slug`,
 * which returns real-time endpoints — so variants must be fetched by their own
 * id to get variant (e.g. batch) pricing and providers.
 */
export function openRouterEndpointSlug(model) {
  const id = typeof model?.id === 'string' ? model.id : '';
  if (/:[a-z0-9-]+$/i.test(id)) return id;
  return model?.canonical_slug || null;
}
/** OpenRouter endpoint tag → service tier ('openai/flex' → 'flex',
 *  'google-vertex/global/flex' → 'flex', 'deepinfra/fp8' → null). */
export function openRouterServiceTier(tag) {
  const tokens = String(tag || '').toLowerCase().split('/').slice(1);
  return tokens.find((t) => SERVICE_TIERS.includes(t)) || null;
}

/**
 * Pick one OpenRouter endpoint per (provider, service tier) for a model.
 * OpenRouter lists several endpoints per provider (flex/priority/fast tiers,
 * regions, precisions) cheapest-first; keeping the first silently published
 * discounted flex prices as the standard price. Now:
 *   - standard endpoints (no tier token) → the provider's main row (base id),
 *     cheapest standard region/precision by input, then output price;
 *   - each tier → its own row with a `:<tier>` id suffix (hidden by default);
 *   - ids that already carry a delivery variant (`:batch`) are not split.
 * Returns [{ endpoint, id, tier }].
 */
export function selectOpenRouterEndpoints(endpoints, modelId) {
  const price = (v) => { const n = num(v); return n === null ? Infinity : n; };
  const variantId = deliveryVariant(modelId) !== null;
  const best = new Map();
  for (const ep of endpoints || []) {
    if (normalizeProvider(ep?.provider_name) === 'primalabs') continue;
    const tier = variantId ? null : openRouterServiceTier(ep?.tag);
    const key = `${normalizeProvider(ep?.provider_name)}|${tier || ''}`;
    const cur = best.get(key);
    const cheaper = !cur
      || price(ep?.pricing?.prompt) < price(cur.endpoint?.pricing?.prompt)
      || (price(ep?.pricing?.prompt) === price(cur.endpoint?.pricing?.prompt)
        && price(ep?.pricing?.completion) < price(cur.endpoint?.pricing?.completion));
    if (cheaper) best.set(key, { endpoint: ep, id: tier ? `${modelId}:${tier}` : modelId, tier });
  }
  // A provider with no standard endpoint (e.g. DeepInfra's only Llama 3.3 70B
  // listing is tagged `turbo`) sells that tier as its normal product: promote
  // its cheapest non-flex tier to the main row so it stays visible by default.
  // Flex-only listings stay hidden — flex is a discounted, slower variant.
  const providers = new Set([...best.keys()].map((k) => k.split('|')[0]));
  for (const provider of providers) {
    if (best.has(`${provider}|`)) continue;
    const promote = [...best.entries()]
      .filter(([k, v]) => k.startsWith(`${provider}|`) && v.tier !== 'flex' && v.tier !== 'spot')
      .sort(([, a], [, b]) => price(a.endpoint?.pricing?.prompt) - price(b.endpoint?.pricing?.prompt))[0];
    if (promote) best.set(promote[0], { ...promote[1], id: modelId, promoted: true });
  }
  return [...best.values()];
}

/** Avian https://api.avian.io/v1/models → model records (prices already $/M). */
export function parseAvian(data) {
  return (data.data || [])
    .map((m) => {
      const p = m.pricing || {};
      return {
        id: m.id,
        name: m.display_name || m.id,
        provider: 'avian',
        quantization: null,
        discount: 0,
        context_length: m.context_length ?? null,
        max_completion_tokens: m.max_output ?? null,
        pricing: {
          input: passthrough(p.input_per_million),
          output: passthrough(p.output_per_million),
          cache_read: passthrough(p.cache_read_per_million),
          cache_write: passthrough(p.cache_write_per_million),
        },
      };
    });
}

/** `boundless/` and `harness-hub/` prefixes name who modified the model, not its creator. */
function boundlessOrg(id) {
  const [prefix, bareId = ''] = id.toLowerCase().split('/');
  if (prefix !== 'boundless' && prefix !== 'harness-hub') return orgFromId(id);
  if (bareId.startsWith('inkling')) return 'thinkingmachines';
  if (bareId.startsWith('ergo')) return 'amazon';
  return orgFromBareModelId(bareId);
}

/**
 * Boundless https://inference.boundless.network/api/catalog → model records.
 * Public, no key; prices already $/M (`null` where no rate is published).
 * `access: "apply"` models answer 403 until Boundless approves the team, so
 * they carry `approval_required` (labelled in the UI, never recommended). Retention is per model:
 * only `dataRetention: "zdr"` rows are tagged, never the relayed closed models.
 */
export function parseBoundless(data) {
  if (!Array.isArray(data?.data)) throw new Error('Boundless catalog must contain a data array');
  if (data.currency !== 'USD' || data.unit !== 'per_million_tokens') {
    throw new Error(`Boundless catalog unit changed: ${data.currency} ${data.unit}`);
  }
  return data.data.flatMap((m) => {
    if (typeof m?.id !== 'string' || m.serving !== true) return [];
    const input = num(m.inputPerMillionTokens);
    const output = num(m.outputPerMillionTokens);
    if (!(input > 0) || !(output > 0)) return [];
    const supports = Array.isArray(m.supports) ? m.supports : [];
    return [{
      id: m.id,
      name: m.name || m.id,
      org: boundlessOrg(m.id),
      provider: 'boundless',
      quantization: null,
      discount: 0,
      context_length: num(m.contextTokens),
      input_modalities: ['text', ...['image', 'audio', 'video'].filter((kind) => supports.includes(`${kind} input`))],
      supports_tool_choice: supports.includes('tool-use'),
      supports_implicit_caching: supports.includes('prompt caching'),
      ...(m.dataRetention === 'zdr' ? { zdr: true } : {}),
      ...(m.access ? { approval_required: true } : {}),
      pricing: {
        input,
        output,
        cache_read: num(m.cachedInputPerMillionTokens),
        cache_write: null,
      },
    }];
  });
}
/**
 * Batchrate https://batchrate.ai/pricing.json → model records. Public, no key.
 * Batch-only (24h window), so ids carry `:batch`. Prices are micro-USD per 1M
 * tokens (÷1e6 → $/M). Non-token SKUs (Whisper, billed per audio minute) are
 * dropped. No cache tariff is published — cache fields stay null.
 */
export function parseBatchrate(data) {
  const models = Array.isArray(data?.models) ? data.models : [];
  const microToPerM = (v) => { const n = num(v); return n === null ? null : n / 1e6; };
  return models.flatMap((m) => {
    if (!m || typeof m.id !== 'string' || !m.id || m.unit !== 'tokens') return [];
    const id = `${m.id.replace(/:batch$/i, '')}:batch`;
    return [{
      id,
      name: `${m.model || m.id} (batch)`,
      org: orgFromBareModelId(m.id),
      provider: 'batchrate',
      quantization: null,
      discount: 0,
      context_length: num(m.context_tokens),
      pricing: {
        input: microToPerM(m.input_per_million_microusd),
        output: microToPerM(m.output_per_million_microusd),
        cache_read: null,
        cache_write: null,
      },
    }];
  });
}
/** Neuralwatt https://api.neuralwatt.com/v1/models → model records (prices already $/M). */
export function parseNeuralwatt(data) {
  return (data.data || [])
    .filter((m) => !m.metadata?.deprecated)
    .map((m) => {
      const p = m.metadata?.pricing || {};
      return {
        id: m.id,
        name: m.metadata?.display_name || m.id,
        provider: 'neuralwatt',
        quantization: null,
        discount: 0,
        context_length: m.metadata?.limits?.max_context_length ?? null,
        pricing: {
          input: passthrough(p.input_per_million),
          output: passthrough(p.output_per_million),
          cache_read: passthrough(p.cached_input_per_million),
          cache_write: passthrough(
            p.cache_write_per_million
            ?? p.cached_write_per_million
            ?? p.cache_write
          ),
        },
      };
    });
}

/** Merius https://api.merius.ai/v1/models → model records (prices $/token → $/M). */
export function parseMerius(data) {
  return (data.data || [])
    .filter((m) => {
      if (m.is_ready === false) return false;
      if (m.is_free === true) return false;
      const p = m.pricing?.[0] || {};
      const input = perTokToPerM(p.prompt);
      const output = perTokToPerM(p.completion);
      const cacheRead = perTokToPerM(p.input_cache_read);
      // Skip if both input and output are zero
      if (input === 0 && output === 0) return false;
      // Output modalities must be exactly ['text']
      if (!Array.isArray(m.output_modalities) || m.output_modalities.length !== 1 || m.output_modalities[0] !== 'text') return false;
      // Input modalities must include 'text' (allows text+image→text)
      if (!Array.isArray(m.input_modalities) || !m.input_modalities.includes('text')) return false;
      return true;
    })
    .map((m) => {
      const p = m.pricing?.[0] || {};
      return {
        id: m.id,
        name: m.name || m.id,
        provider: 'merius',
        quantization: null,
        discount: passthrough(m.discount_to_user) ?? 0,
        context_length: m.context_length ?? null,
        max_output_length: m.max_output_length ?? null,
        pricing: {
          input: perTokToPerM(p.prompt),
          output: perTokToPerM(p.completion),
          cache_read: perTokToPerM(p.input_cache_read),
          cache_write: perTokToPerM(p.input_cache_write ?? p.cache_write),
        },
      };
    });
}

const ASTER_ORG_BY_ID = new Map([
  ['gpt-oss-120b', 'openai'],
  ['gpt-oss-120b-fast', 'openai'],
  ['glm-5.2', 'z-ai'],
  ['kimi-k3', 'moonshot'],
]);

/** Aster Labs https://api.asterlab.ai/v1/models → text model records (prices already $/M). */
export function parseAster(data) {
  const models = Array.isArray(data?.data) ? data.data : [];
  return models.flatMap((m) => {
    if (!m || typeof m.id !== 'string' || !m.id || m.pricing?.per_search_usd != null) return [];
    const p = m.pricing || {};
    const input = passthrough(p.input_per_million_tokens_usd ?? p.input);
    const output = passthrough(p.output_per_million_tokens_usd ?? p.output);
    if (input === null && output === null) return [];
    return [{
      id: m.id,
      name: m.display_name || m.id,
      org: ASTER_ORG_BY_ID.get(m.id) || orgFromId(m.id) || null,
      provider: 'aster',
      quantization: null,
      discount: 0,
      context_length: m.context_length ?? null,
      pricing: {
        input,
        output,
        cache_read: passthrough(p.cached_input_per_million_tokens_usd),
        cache_write: passthrough(
          p.cache_write_per_million_tokens_usd
          ?? p.cached_write_per_million_tokens_usd
          ?? p.cache_write
        ),
      },
    }];
  });
}

/** Infer model-creator org from a bare (unprefixed) catalog id. */
function orgFromBareModelId(id) {
  if (!id || typeof id !== 'string') return null;
  if (id.includes('/')) return orgFromId(id);
  const s = id.toLowerCase();
  if (s.startsWith('deepseek')) return 'deepseek';
  if (s.startsWith('gpt-') || s.startsWith('chatgpt') || s.startsWith('o1-') || s.startsWith('o3-') || s.startsWith('o4-')) return 'openai';
  if (s.startsWith('kimi')) return 'moonshot';
  if (s.startsWith('glm')) return 'z-ai';
  if (s.startsWith('qwen')) return 'qwen';
  if (s.startsWith('nemotron')) return 'nvidia';
  if (s.startsWith('ornith')) return 'ornith';
  if (s.startsWith('llama')) return 'meta';
  if (s.startsWith('claude')) return 'anthropic';
  if (s.startsWith('gemini')) return 'google';
  if (s.startsWith('minimax')) return 'minimax';
  if (s.startsWith('mistral')) return 'mistral';
  if (s.startsWith('grok')) return 'xai';
  if (s.startsWith('gpt-oss')) return 'openai';
  return null;
}

// CoralBricks bills each new input token at the input price PLUS the cache write
// ("Cache writes pay input plus the listed surcharge", https://www.coralbricks.ai/pricing).
// Public `cacheWritePerM` publishes that surcharge, so the stored `cache_write` is the
// full per-token write tariff (input + add-on) and `cache_write_addon` keeps the raw value.
function coralbricksWriteTariff(input, addon) {
  if (input === null || addon === null || !(input >= 0) || !(addon >= 0)) return null;
  return Number((input + addon).toFixed(12));
}

/**
 * CoralBricks public catalog (https://www.coralbricks.ai/api/public/models), the
 * source of https://www.coralbricks.ai/models. Only current SKUs are listed;
 * `deprecatedSlugs` name retired aliases and never become rows.
 */
export function parseCoralbricks(data) {
  const models = Array.isArray(data?.models) ? data.models : [];
  const seen = new Set();
  return models.flatMap((m) => {
    const id = m?.slug;
    if (!m || typeof id !== 'string' || !id || seen.has(id)) return [];
    if (m.products?.tokenApi !== true) return [];
    const input = passthrough(m.inputPerM);
    const output = passthrough(m.outputPerM);
    if ((input ?? 0) < 0 || (output ?? 0) < 0 || !((input ?? 0) > 0 || (output ?? 0) > 0)) return [];
    const addon = passthrough(m.cacheWritePerM);
    const cacheRead = passthrough(m.cacheReadPerM);
    const context = typeof m.contextWindow === 'string'
      ? m.contextWindow.match(/^(\d+(?:\.\d+)?)([KM])?$/i)
      : null;
    seen.add(id);
    return [{
      id,
      name: m.name || id,
      org: orgFromBareModelId(id),
      provider: 'coralbricks',
      quantization: m.precision?.toLowerCase().replace(/^native\s+/, '') ?? null,
      discount: 0,
      context_length: context ? Number(context[1]) * ({ K: 1e3, M: 1e6 }[context[2]?.toUpperCase()] ?? 1) : null,
      max_completion_tokens: null,
      pricing: {
        input,
        output,
        cache_read: cacheRead !== null && cacheRead >= 0 ? cacheRead : null,
        cache_write: coralbricksWriteTariff(input, addon),
        cache_write_addon: addon !== null && addon >= 0 ? addon : null,
        input_billing: 'cache_write', // Default retention bills novel input at input + cache-write add-on
      },
    }];
  });
}

function singularityChatCapability(m) {
  const caps = Array.isArray(m.capabilities) ? m.capabilities : [];
  return caps.find((c) => c?.endpoint === '/v1/chat/completions')
    || caps.find((c) => c?.endpoint === '/v1/responses')
    || null;
}

/** SingularityAPI https://api.singularityapi.dev/v1/models → text records (prices already $/M). */
export function parseSingularity(data) {
  const models = Array.isArray(data?.data) ? data.data : [];
  return models.flatMap((m) => {
    if (!m || typeof m.id !== 'string' || !m.id) return [];
    const cap = singularityChatCapability(m);
    if (!cap) return [];
    const p = cap.pricing || {};
    const input = passthrough(p.input_per_million_usd);
    const output = passthrough(p.output_per_million_usd);
    if (input === null && output === null) return [];
    return [{
      id: m.id,
      name: m.display_name || m.id,
      org: orgFromBareModelId(m.id),
      provider: 'singularity',
      quantization: null,
      discount: 0,
      context_length: cap.context_window_tokens ?? null,
      max_completion_tokens: cap.maximum_output_tokens ?? null,
      pricing: {
        input,
        output,
        cache_read: passthrough(p.cached_input_per_million_usd),
        cache_write: passthrough(
          p.cache_write_per_million_usd
          ?? p.cached_write_per_million_usd
          ?? p.cache_write
        ),
      },
    }];
  });
}

/** Prima Labs /v1/models reports USD/token, not USD/M. */
export function parsePrimalabs(data) {
  if (!Array.isArray(data?.data)) throw new Error('Prima Labs catalog must contain a data array');
  const rate = (value) => {
    if (!['string', 'number'].includes(typeof value) || String(value).trim() === '') return null;
    const n = Number(value);
    const perM = perTokToPerM(n);
    return Number.isFinite(perM) && n >= 0 ? perM : null;
  };
  const limit = (value) => Number.isInteger(value) && value > 0 ? value : null;
  return data.data.flatMap((m) => {
    if (typeof m?.id !== 'string' || !m.id.trim()) return [];
    if (Array.isArray(m.output_modalities) && (m.output_modalities.length !== 1 || m.output_modalities[0] !== 'text')) return [];
    const input = rate(m.pricing?.prompt);
    const output = rate(m.pricing?.completion);
    if (input === null || output === null || (input === 0 && output === 0)) return [];
    const bareId = m.id.replace(/^primalabs-ai\//i, '');
    return [{
      id: m.id,
      name: m.name || bareId,
      org: /^mimo-/i.test(bareId) ? 'xiaomi' : orgFromBareModelId(bareId),
      provider: 'primalabs',
      provider_display: 'Prima Labs',
      quantization: quantFromId(bareId),
      discount: 0,
      context_length: limit(m.context_length),
      max_completion_tokens: limit(m.max_output_tokens),
      supports_tool_choice: typeof m.supports_function_calling === 'boolean' ? m.supports_function_calling : null,
      supports_implicit_caching: typeof m.supports_prompt_caching === 'boolean' ? m.supports_prompt_caching : null,
      pricing: {
        input,
        output,
        cache_read: rate(m.pricing?.input_cache_read),
        cache_write: rate(m.pricing?.input_cache_write),
      },
    }];
  });
}

/** Never silently restore aggregator pricing if Prima Labs is unavailable. */
export function dropIndirectPrimalabsRows(rows, sourceOf) {
  return rows.filter((m) => normalizeProvider(m.provider) !== 'primalabs' || sourceOf(m) === 'direct');
}

/** RunInfra https://api.runinfra.ai/v1/models → text records (prices already $/M). */
export function parseRuninfra(data) {
  const models = Array.isArray(data?.data) ? data.data : [];
  return models.flatMap((m) => {
    if (!m || typeof m.id !== 'string' || !m.id) return [];
    if (m.availability === 'paused') return [];
    if (m.modality && m.modality !== 'llm') return [];
    const p = m.pricing || {};
    const input = passthrough(p.input);
    const output = passthrough(p.output);
    if (input === null && output === null) return [];
    return [{
      id: m.id,
      name: m.display_name || m.id,
      org: orgFromBareModelId(m.id),
      provider: 'runinfra',
      quantization: null,
      discount: 0,
      context_length: m.context_length ?? m.context_window ?? null,
      max_completion_tokens: m.max_output_tokens ?? null,
      pricing: {
        input,
        output,
        cache_read: passthrough(m.cached_input_price ?? m.cached_input_price_usd_per_mtok),
        cache_write: passthrough(
          p.cache_write
          ?? p.cache_write_price
          ?? p.cached_write_price
          ?? m.cache_write_price
          ?? m.cached_write_price
          ?? m.cache_write_price_usd_per_mtok
        ),
      },
    }];
  });
}

// ── OpenCode Go (docs-page scraping) ──────────────────────────────────────────
// OpenCode Zen exposes the model catalog at /zen/go/v1/models but WITHOUT
// pricing. The $/M prices live only in the docs page's pricing table
// (https://opencode.ai/docs/go/#models: "Model | Input | Output | Cached Read |
// Cached Write | Usage"). parseOpenCodeGoDocs scrapes that table. Context
// lengths stay manual (OPENCODE_GO_CONTEXT in fetch-pricing.mjs) — the docs
// page doesn't publish them.

/**
 * Parse "$X" / "-" price cell text to a $/M number or null.
 * @param {string} raw cell text like "$2.00", "-", "—"
 * @returns {number|null}
 */
function parseOpenCodePriceCell(raw) {
  const s = (raw || '').trim();
  if (!s || s === '-' || s === '—' || s === '–') return null;
  const m = s.match(/\$\s*([\d.]+)/);
  return m ? parseFloat(m[1]) : null;
}

/**
 * Display name → catalog id. Lowercase + hyphenate; tiered variants:
 * "Qwen3.7 Plus (≤ 256K tokens)" → "qwen3.7-plus" (base, lower tier)
 * "Qwen3.7 Plus (> 256K tokens)" → "qwen3.7-plus-long" (higher tier, matches
 * the legacy hardcoded ids and the canonicalId quant-suffix convention).
 * @param {string} name e.g. "GPT 5.6 Luna (≤ 272K tokens)"
 * @returns {string|null} catalog id, or null when the name carries no variant
 *   info we can map (caller decides how to treat it)
 */
/** Providers already covered by TokenWatch direct fetch or OpenRouter de-aggregation.
 *  LLM Gateway rows for these slugs are skipped — we only want differential hosts. */
export const LLMGATEWAY_SKIP_PROVIDERS = new Set([
  'alibaba', 'amazon', 'anthropic', 'atlascloud', 'aws-bedrock', 'azure',
  'azure-ai-foundry', 'azure-anthropic', 'baidu', 'cerebras', 'deepinfra',
  'deepseek', 'ember', 'embercloud', 'fireworks', 'google', 'google-ai-studio',
  'google-vertex', 'groq', 'llmgateway', 'meta', 'minimax', 'mistral', 'moonshot',
  'nebius', 'novita', 'openai', 'perplexity', 'sakana', 'together', 'together-ai',
  'vertex-anthropic', 'vertex-openai', 'xai', 'xiaomi', 'z-ai', 'zai',
  // Inference.net is an OpenRouter backend (`InferenceNet` → `inferencenet`).
  'inference.net', 'inference-net', 'inferencenet',
]);

/** Map LLM Gateway providerId → TokenWatch provider slug. */
export const LLMGATEWAY_PROVIDER_MAP = {
  'inference.net': 'inference-net',
};

/** Display names for LLM Gateway differential hosts (the API only returns slugs). */
export const LLMGATEWAY_PROVIDER_DISPLAY = {
  bytedance: 'ByteDance',
  canopywave: 'CanopyWave',
  consensusprotocol: 'Consensus Protocol',
  glacier: 'Glacier',
  gonka24: 'Gonka24',
  iceberg: 'Iceberg',
  nanogpt: 'NanoGPT',
  quartz: 'Quartz',
  ranoai: 'RanoAI',
  runware: 'Runware',
  'scx-ai': 'SCX.ai',
  'scx-ai-gp': 'SCX.ai GP',
};

/** Display name for an LLM Gateway host slug: reviewed name, else title-cased slug. */
export function llmgatewayProviderDisplay(slug) {
  const key = String(slug || '');
  if (LLMGATEWAY_PROVIDER_DISPLAY[key]) return LLMGATEWAY_PROVIDER_DISPLAY[key];
  return key.split(/[-_.\s]+/).filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1)).join(' ') || key;
}

/** Provider identity with case and punctuation removed: `InferenceNet`,
 *  `inference-net`, and `inference.net` all compact to `inferencenet`. */
export function compactProviderKey(provider) {
  return String(provider || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Enforce LLM Gateway's differential-only rule against the providers the other
 * tiers actually returned: drop any LLM Gateway row whose host is already
 * fetched under another spelling. `llmgatewayRows` is the Set of row objects
 * the LLM Gateway parser emitted; order (and so tier precedence) is preserved.
 */
export function dropCoveredLlmgatewayRows(rows, llmgatewayRows) {
  const covered = new Set(rows
    .filter((row) => !llmgatewayRows.has(row))
    .map((row) => compactProviderKey(row.provider)));
  return rows.filter((row) => !llmgatewayRows.has(row) || !covered.has(compactProviderKey(row.provider)));
}

function llmgatewayTextOutput(m) {
  const out = m?.architecture?.output_modalities;
  return Array.isArray(out) && out.length === 1 && out[0] === 'text';
}

/** LLM Gateway https://api.llmgateway.io/v1/models → differential text rows.
 *  Prices are $/token (scientific notation). Only providers not already in
 *  TokenWatch are emitted. Image/audio/video output SKUs are dropped. */
export function parseLlmgateway(data) {
  const models = Array.isArray(data?.data) ? data.data : [];
  const rows = [];
  for (const m of models) {
    if (!m || typeof m.id !== 'string' || !m.id) continue;
    if (!llmgatewayTextOutput(m)) continue;
    const providers = Array.isArray(m.providers) ? m.providers : [];
    for (const p of providers) {
      const rawId = p?.providerId;
      if (!rawId) continue;
      const mapped = LLMGATEWAY_PROVIDER_MAP[rawId] || rawId;
      if (LLMGATEWAY_SKIP_PROVIDERS.has(rawId) || LLMGATEWAY_SKIP_PROVIDERS.has(mapped)) continue;
      const pricing = p.pricing || {};
      const input = perTokToPerM(pricing.prompt);
      const output = perTokToPerM(pricing.completion);
      if (input == null && output == null) continue;
      if ((input ?? 0) <= 0 && (output ?? 0) <= 0) continue;
      const cacheRead = perTokToPerM(pricing.input_cache_read);
      const cacheWrite = perTokToPerM(pricing.input_cache_write);
      rows.push({
        id: m.id,
        name: m.display_name || m.name || m.id,
        org: orgFromBareModelId(m.id),
        provider: mapped,
        provider_display: llmgatewayProviderDisplay(mapped),
        quantization: null,
        discount: 0,
        context_length: m.context_length || null,
        max_completion_tokens: p.max_output ?? m.max_output ?? null,
        pricing: {
          input,
          output,
          cache_read: (cacheRead == null || cacheRead === 0) ? null : cacheRead,
          // LLM Gateway fills input_cache_write: "0" when the host has no write
          // tariff. Treat 0 as missing so ?cache_write=true stays honest.
          cache_write: (cacheWrite == null || cacheWrite === 0) ? null : cacheWrite,
        },
      });
    }
  }
  return rows;
}


export function openCodeGoIdFromName(name) {
  const raw = (name || '').trim();
  if (!raw) return null;
  const gt = raw.match(/\(>\s*[\d.]+K?\s*tokens?\)/i);
  const base = raw.replace(/\((≤|>)\s*[\d.]+K?\s*tokens?\)\s*$/i, '').trim();
  if (!base) return null;
  const id = base.toLowerCase().replace(/\s+/g, '-');
  return gt ? `${id}-long` : id;
}

/**
 * Scrape the OpenCode Go docs pricing table into price rows.
 * Pure function over the HTML string.
 * @param {string} html docs page HTML
 * @returns {Array<{id: string, name: string, input: number, output: number,
 *   cache_read: number|null, cache_write: number|null}>}
 */
export function parseOpenCodeGoDocs(html) {
  const rows = [];
  // Identify the pricing table by its header row (contains "Cached Read") —
  // the docs page has several other tables (request estimates etc.).
  const tables = html.match(/<table[\s\S]*?<\/table>/gi) || [];
  const tableHtml = tables.find((tb) => /<th[\s\S]*?<\/th>/i.test(tb) && /Cached\s+Read/i.test(tb));
  if (!tableHtml) return rows;

  const tbody = tableHtml.match(/<tbody[\s\S]*?<\/tbody>/i);
  if (!tbody) return rows;

  const trRe = /<tr[\s\S]*?<\/tr>/gi;
  let m;
  while ((m = trRe.exec(tbody[0]))) {
    const cells = [...m[0].matchAll(/<td[\s\S]*?<\/td>/gi)].map(
      (tm) => tm[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    );
    if (cells.length < 4) continue;
    // Column layout: Model | Input | Output | Cached Read | Cached Write | Usage
    const name = cells[0];
    if (!name) continue;
    const id = openCodeGoIdFromName(name);
    if (!id) continue;
    const input = parseOpenCodePriceCell(cells[1]);
    const output = parseOpenCodePriceCell(cells[2]);
    // Zero/negative or missing prices → skip (data-filter convention)
    if (!input || !output) continue;
    rows.push({
      id,
      name: name.replace(/\((≤|>)\s*[\d.]+K?\s*tokens?\)\s*$/i, '').trim(),
      input,
      output,
      cache_read: parseOpenCodePriceCell(cells[3]),
      cache_write: parseOpenCodePriceCell(cells[4]),
    });
  }
  return rows;
}

// ── Refuseless (Tier 3, official public pricing page) ────────────────────────
//
// Refuseless publishes per-token prices only on its server-rendered pricing
// page: one `pt-table` per lineup group (abliterated / non-abliterated). The
// public /v1/models catalog carries ids and context but no prices, and answers
// 401 without a key. Since 2026-10 the pricing page itself sits behind a
// Cloudflare browser challenge for non-browser clients (HTTP 403 to plain
// fetch/curl from CI and from a developer box alike), so REFUSELESS_MODELS is
// the normal source of prices and `fetch-pricing.mjs` reports the provider as
// `ok (fallback)` whenever the scrape does not land.
//
// Each row exposes the exact API id in its copy button and labels cells via
// `data-label`, so the parser never depends on column order or display names.
// A discounted row renders the struck-through list price beside the current
// price: the current (last) amount wins, the list amount is kept as
// `original_*`, and the fraction off is derived into `discount` — the same
// promo representation `parseZroPricingHtml()` produces.

export const REFUSELESS_PRICING_URL = 'https://refuseless.com/pricing';

/**
 * Hand-maintained mirror of https://refuseless.com/pricing, USD per 1M tokens
 * (verified 2026-10-31). Update whenever the refresh log says the scrape fell
 * back. `original_*` is the list price the page shows struck through and
 * `discount` the fraction off, so a live promotion survives a fallback.
 */
export const REFUSELESS_MODELS = [
  { id: 'glm-5.3-abliterated',             name: 'GLM 5.3 Abliterated',            input: 1.00, output: 2.00, cache_read: 0.15,  context_length: 1048576 },
  // 25% off: cached input $0.03 (list $0.04); the $0.16 input list price is what
  // the badge implies from the current $0.12. Output list price not published.
  { id: 'glm-5.3-flash-abliterated',       name: 'GLM 5.3 Flash Abliterated',      input: 0.12, output: 0.50, cache_read: 0.03,  context_length: 1048576,
    original_input: 0.16, original_cache_read: 0.04, discount: 0.25 },
  // 36% off: list $0.22 / $0.75 / $0.045.
  { id: 'deepseek-v4.1-flash-abliterated', name: 'DeepSeek V4.1 Flash Abliterated', input: 0.14, output: 0.50, cache_read: 0.035, context_length: 1048576,
    original_input: 0.22, original_output: 0.75, original_cache_read: 0.045, discount: 0.363636 },
  { id: 'deepseek-v4.1-flash-fast',        name: 'DeepSeek V4.1 Flash 1017',       input: 0.01, output: 0.08, cache_read: 0.002, context_length: 1048576 },
  { id: 'minimax-m3.1-flash',              name: 'MiniMax M3.1 Flash',             input: 0.02, output: 0.08, cache_read: 0.002, context_length: 1048576, org: 'minimax' },
];

function refuselessCellText(html) {
  return html.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

/** Every "$X" amount in a cell, in rendered order. */
function refuselessAmounts(text) {
  return [...String(text || '').matchAll(/\$\s*(\d+(?:\.\d+)?)/g)].map((m) => Number.parseFloat(m[1]));
}

/**
 * Current price from a cell, in $/M. A discounted cell renders the
 * struck-through list price first and the current price last, so the last
 * amount is authoritative; anything without a dollar amount → null.
 */
export function parseRefuselessPrice(text) {
  const prices = refuselessAmounts(text);
  return prices.length ? prices[prices.length - 1] : null;
}

/** Current price plus the struck-through list price a discounted cell renders. */
function parseRefuselessPriceCell(text) {
  const prices = refuselessAmounts(text);
  if (prices.length < 2) return { current: prices[0] ?? null, original: null };
  return { current: prices[prices.length - 1], original: prices[0] };
}

/**
 * Compare published Refuseless rows with the authenticated `/v1/models`
 * catalog, which lists ids and context but no prices. `unpriced` is what the
 * catalog offers and TokenWatch cannot price; `stale` is what TokenWatch prices
 * and the catalog no longer lists — the signal that the mirror or the scrape
 * has drifted from the live lineup.
 * @param {Array<{id: string}>} rows published or fallback rows
 * @param {Array<{id: string}>} catalog entries from `/v1/models`
 */
export function refuselessCatalogIssues(rows, catalog) {
  const catalogIds = new Set((catalog || []).map((m) => m?.id).filter(Boolean));
  const priced = new Set((rows || []).map((r) => r.id));
  return {
    unpriced: [...catalogIds].filter((id) => !priced.has(id)),
    stale: [...priced].filter((id) => !catalogIds.has(id)),
  };
}

/** "1M" → 1048576, "256K" → 262144 (binary units, matching /v1/models). */export function parseRefuselessContext(text) {
  const m = String(text || '').trim().match(/^(\d+(?:\.\d+)?)\s*([KM])?$/i);
  if (!m) return null;
  const unit = { K: 1024, M: 1024 * 1024 }[(m[2] || '').toUpperCase()] || 1;
  return Math.round(Number.parseFloat(m[1]) * unit);
}

/**
 * Scrape the Refuseless pricing tables into price rows.
 * Pure function over the HTML string.
 * @param {string} html pricing page HTML
 * @returns {Array<{id: string, name: string, input: number, output: number,
 *   cache_read: number|null, context_length: number|null,
 *   original_input: number|null, original_output: number|null,
 *   original_cache_read: number|null, discount: number}>}
 */
export function parseRefuselessPricingHtml(html) {
  if (typeof html !== 'string' || !html) return [];
  const rows = [];
  const seen = new Set();
  const trs = html.match(/<tr\b[^>]*class="[^"]*\bpt-row\b[^"]*"[\s\S]*?<\/tr>/gi) || [];
  for (const tr of trs) {
    const id = tr.match(/class="[^"]*\bpt-id\b[^"]*"[^>]*>\s*<span\b[^>]*>([^<]+)<\/span>/i)?.[1]?.trim();
    if (!id || seen.has(id)) continue;
    const cell = (label) => {
      const m = tr.match(new RegExp(`<td\\b[^>]*data-label="${label}"[^>]*>([\\s\\S]*?)<\\/td>`, 'i'));
      return m ? refuselessCellText(m[1]) : '';
    };
    const input = parseRefuselessPriceCell(cell('Input'));
    const output = parseRefuselessPriceCell(cell('Output'));
    // Zero/negative or missing prices → skip (data-filter convention)
    if (!input.current || !output.current) continue;
    seen.add(id);
    // Badges ("Best at cyber", "25% off") sit beside the name link, sometimes
    // inside it — never part of the model name.
    const nameHtml = tr.match(/class="[^"]*\bpt-name\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i)?.[1] || '';
    const name = refuselessCellText(nameHtml.replace(/<span\b[^>]*class="[^"]*\bpt-tag\b[^"]*"[^>]*>[\s\S]*?<\/span>/gi, ' ')) || id;

    // Promo: the struck-through list price is authoritative when present,
    // otherwise the row's own "25% off" badge supplies the fraction.
    const badgePct = Number.parseInt(tr.match(/(\d+)%\s*off/i)?.[1] ?? '', 10);
    let discount = 0;
    if (input.original != null && input.original > input.current && input.original > 0) {
      discount = Math.round((1 - input.current / input.original) * 1e6) / 1e6;
    } else if (Number.isFinite(badgePct) && badgePct > 0 && badgePct < 100) {
      discount = badgePct / 100;
    }

    const cacheRead = parseRefuselessPriceCell(cell('Cached'));
    rows.push({
      id,
      name,
      input: input.current,
      output: output.current,
      cache_read: cacheRead.current,
      context_length: parseRefuselessContext(cell('Context')),
      original_input: input.original,
      original_output: output.original,
      original_cache_read: cacheRead.original,
      discount,
    });
  }
  return rows;
}

// ── Zro (Tier 3, official public pricing page) ───────────────────────────────
//
// Zro publishes pay-as-you-go API pricing only on its server-rendered marketing
// page (https://zro.moonmath.ai/pricing). The page is a Next.js app: the API
// panel and its per-model rows arrive as React Flight chunks inside
// `self.__next_f.push([1,"<id>:<payload>"])` script tags, not as a <table>.
//
// The parser below reconstructs the panel from the visible markup of the "API
// pricing" group only — plan cards, usage packs, and agent-tool pricing are
// deliberately ignored. Prices are already USD per 1M tokens, so no conversion
// is applied. Struck-through list prices are preserved as `original_*` and the
// fraction off is derived into `discount` so TokenWatch's existing promo
// representation carries the promotion.

export const ZRO_PRICING_URL = 'https://zro.moonmath.ai/pricing';
/** Minimum API offerings required for a parse to be considered complete. */
export const ZRO_MIN_ROWS = 5;
/** Maximum tolerated row-count drop versus the last-good snapshot. */
export const ZRO_MAX_ROW_DROP = 0.20;
/** Reuse window for the committed last-good snapshot. */
export const ZRO_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Flatten the React Flight payload embedded in `self.__next_f.push` script tags
 * into one searchable string per chunk.
 *
 * Next.js emits each chunk as a JS string literal whose contents are escaped
 * Flight JSON. One JSON string decode therefore yields the payload text with
 * its own backslash-escaped quotes, which is what the regexes below match.
 * Plain single-escaped SSR markup (if Zro ever switches away from Flight) is
 * matched too, because the patterns below tolerate an optional leading backslash.
 */
function zroFlightChunks(html) {
  const chunks = [];
    const re = /self\.__next_f\.push\(\[1,\s*("(?:[^"\\]|\\.)*")\]\)/g;
  let m;
  while ((m = re.exec(html))) {
    let decoded;
    try {
      decoded = JSON.parse(m[1]);
    } catch {
      decoded = m[1];
    }
                chunks.push(decoded.replace(/\"/g, '"').replace(/\n/g, '\n').replace(/\u0026/gi, '&'));
  }
  return chunks;
}

/**
 * Flatten the Flight payload into one string plus a row-id → row-text map, so
 * a `"$L<hex>"` element reference can be resolved to the row that defines it.
 *
 * Rows are newline-delimited `<hex>:<json>` records; one push chunk may carry
 * several rows (or a row may be the whole chunk), so split on lines rather
 * than trusting chunk boundaries.
 */
function zroFlightPayload(html) {
  const chunks = zroFlightChunks(html);
  const payload = chunks.join('\n');
  const refs = new Map();
  for (const line of payload.split('\n')) {
    const m = line.match(/^([0-9a-f]+):(.*)$/i);
    if (m && !refs.has(m[1].toLowerCase())) refs.set(m[1].toLowerCase(), m[2]);
  }
  return { payload, refs };
}

/**
 * Return the balanced JSON array literal starting at `start` (which must point
 * at `[`), honouring string literals so brackets inside text don't count.
 * Returns null when the array is unterminated.
 */
function zroBalancedArray(text, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** True for a Flight element node: ["$", type, key, props]. */
function zroIsElement(node) {
  return Array.isArray(node) && node[0] === '$' && typeof node[1] === 'string';
}

/** Depth-first search for the first element node matching `pred`. */
function zroFindElement(node, pred) {
  if (Array.isArray(node)) {
    if (zroIsElement(node) && pred(node)) return node;
    for (const child of node) {
      const hit = zroFindElement(child, pred);
      if (hit) return hit;
    }
  } else if (node && typeof node === 'object') {
    for (const value of Object.values(node)) {
      const hit = zroFindElement(value, pred);
      if (hit) return hit;
    }
  }
  return null;
}

/** Concatenate the visible text (`children` strings) under a node. */
function zroText(node) {
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (Array.isArray(node)) {
    if (zroIsElement(node)) return zroText(node[3]?.children);
    return node.map(zroText).join('');
  }
  return '';
}

/**
 * Scrape the Zro API pricing panel into normalized price rows.
 * Pure function over the HTML string.
 * @param {string} html pricing page HTML
 * @returns {Array<{id: string, name: string, input: number, output: number,
 *   cache_read: number|null, cache_write: null, context_length: number|null,
 *   original_input: number|null, original_output: number|null,
 *   original_cache_read: number|null, discount: number, promotion: object|null}>}
 */
export function parseZroPricingHtml(html) {
  if (typeof html !== 'string' || !html) return [];
  const { payload, refs } = zroFlightPayload(html);
  if (!payload) return [];

  // Locate the API pricing group. Its \`content\` payload is the only place the
  // "Direct API access billed per token" copy and the "USD per 1M tokens"
  // column header appear; the plan cards use entirely different fields.
  const apiGroup = payload.indexOf('"id":"api"');
  // A page without the API panel (and its ordered id list) must yield no rows.
  if (apiGroup === -1 || !payload.includes('"apiModelIds"')) return [];
  const apiSlice = payload.slice(apiGroup, apiGroup + 60000);

  // Promotion banner is page-scoped: it names the discounted models and the
  // percentage. Parse it separately so a promo badge on a row can be labelled
  // even though the expiry text is informational only (Zro may end it early).
  const promoMatch = apiSlice.match(/(\d+)%\s*off/i) || payload.match(/(\d+)%\s*off/i);
  const promoPct = promoMatch ? Number.parseInt(promoMatch[1], 10) : null;

  const rows = [];
  const seen = new Set();

  // The API panel lists its ordered ids explicitly; use that as the source of
  // truth so a row whose <article> markup moved into a sibling Flight chunk is
  // still parsed. Each id also appears as an \`["$","article","<id>",{...}]\`
  // node (inline for the first row, \`$L<n>\` references for the rest).
  const idList = (() => {
    const m = apiSlice.match(/"apiModelIds":\[([^\]]*)\]/);
    if (!m) return [];
    return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  })();

  // Resolve `"$L<hex>"` element references to their parsed Flight rows,
  // recursively, so each article becomes one self-contained tree. The live
  // page keeps the first rows' <article> markup inline but streams some price
  // <dl> blocks (e.g. `"$L14"`) as separate rows — each row's prices must be
  // read from ITS OWN article subtree, never paired by chunk order.
  const parsedRefs = new Map();
  const resolveTree = (node, depth = 0, stack = new Set()) => {
    if (depth > 64) return null;
    if (typeof node === 'string') {
      const ref = node.match(/^\$L([0-9a-f]+)$/i);
      if (!ref) return node;
      const key = ref[1].toLowerCase();
      if (!refs.has(key) || stack.has(key)) return null;
      if (!parsedRefs.has(key)) {
        let parsed = null;
        try { parsed = JSON.parse(refs.get(key)); } catch { parsed = null; }
        parsedRefs.set(key, parsed);
      }
      const next = new Set(stack).add(key);
      return resolveTree(parsedRefs.get(key), depth + 1, next);
    }
    if (Array.isArray(node)) return node.map((child) => resolveTree(child, depth + 1, stack));
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) out[k] = resolveTree(v, depth + 1, stack);
      return out;
    }
    return node;
  };

  // Locate each id's own <article> node (keyed by the model id) anywhere in
  // the payload, extract exactly that balanced subtree, and resolve its refs.
  const orderedIds = idList.length
    ? idList
    : [...payload.matchAll(/\["\$","article","([^"]+)"/g)].map((m) => m[1]);
  const articles = [];
  for (const id of orderedIds) {
    const needle = `["$","article",${JSON.stringify(id)},`;
    const at = payload.indexOf(needle);
    if (at === -1) continue;
    const literal = zroBalancedArray(payload, at);
    if (!literal) continue;
    let node;
    try { node = JSON.parse(literal); } catch { continue; }
    articles.push({ id, tree: resolveTree(node) });
  }
  if (!articles.length) return [];

  for (const article of articles) {
    const id = article.id.trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    const tree = article.tree;
    const body = JSON.stringify(tree);

    const heading = zroFindElement(tree, (n) => n[1] === 'h3');
    const name = (heading ? zroText(heading).trim() : '') || id;

    // Context is rendered as ["Context ","1M tokens"].
    const ctxMatch = zroText(tree).match(/Context\s*([0-9.]+)\s*([KM]) tokens/i);
    let contextLength = null;
    if (ctxMatch) {
      const n = Number.parseFloat(ctxMatch[1]);
      if (Number.isFinite(n)) contextLength = Math.round(n * (ctxMatch[2].toUpperCase() === 'M' ? 1_000_000 : 1_000));
    }

    // Each price cell is a <div> keyed by its visible label inside this
    // article. The value is either a bare "$$1.23" string or a span pair
    // [original, current] when the model is discounted ("$$" is Flight's
    // escape for a literal "$").
    const cell = (label) => {
      const div = zroFindElement(tree, (n) => n[1] === 'div' && n[2] === label);
      if (!div) return { current: null, original: null };
      const dd = zroFindElement(div, (n) => n[1] === 'dd') || div;
      const prices = [...zroText(dd).matchAll(/\$\$?([0-9]+(?:\.[0-9]+)?)/g)].map((p) => Number.parseFloat(p[1]));
      if (!prices.length) return { current: null, original: null };
      if (prices.length >= 2) return { current: prices[prices.length - 1], original: prices[0] };
      return { current: prices[0], original: null };
    };

    const input = cell('Input');
    const output = cell('Output');
    const cacheRead = cell('Cache read');

    // Fail closed: a partial parse (missing input/output, or a non-positive
    // price) is dropped rather than published. Zero is NOT free.
    if (!Number.isFinite(input.current) || input.current <= 0) continue;
    if (!Number.isFinite(output.current) || output.current <= 0) continue;

        const hasPromoBadge = /\d+%\s*off/i.test(body);
    let discount = 0;
    if (input.original != null && input.original > input.current && input.original > 0) {
      discount = Math.round((1 - input.current / input.original) * 1e6) / 1e6;
    } else if (hasPromoBadge && promoPct != null) {
      discount = promoPct / 100;
    }

    const promotion = discount > 0
      ? {
          label: hasPromoBadge && promoPct != null ? `${promoPct}% off · limited time` : `${Math.round(discount * 100)}% off · limited time`,
          discount,
          source_url: ZRO_PRICING_URL,
          note: 'Current rendered price is authoritative; the stated end date is informational and may end early.',
        }
      : null;

    seen.add(id);
    rows.push({
      id,
      name,
      input: input.current,
      output: output.current,
      cache_read: cacheRead.current,
      cache_write: null,
      context_length: contextLength,
      original_input: input.original,
      original_output: output.original,
      original_cache_read: cacheRead.original,
      discount,
      promotion,
    });
  }

  return rows;
}

/**
 * Loose sanity check that a display name belongs to an id: the name's first
 * alphanumeric word (e.g. "kimi" from "Kimi K3") must appear in the id with
 * punctuation removed ("kimik3"). Catches cross-row mis-pairing such as
 * kimi-k3 ↔ "DeepSeek V4.1 Flash" without depending on exact marketing names.
 */
export function zroNameMatchesId(name, id) {
  const first = String(name ?? '').toLowerCase().match(/[a-z0-9]+/);
  if (!first) return true;
  const flatId = String(id ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return flatId.includes(first[0]);
}

/**
 * Validate a freshly parsed Zro snapshot before it may replace the last-good
 * copy. Fail-closed: throws instead of returning a partial slice.
 * @param {{models?: Array}} snapshot
 * @param {{previous?: {models?: Array}|null}} [options]
 */
export function validateZroSnapshot(snapshot, { previous = null } = {}) {
  const models = snapshot?.models;
  if (!Array.isArray(models)) throw new Error('zro snapshot: models must be an array');
  if (models.length < ZRO_MIN_ROWS) {
    throw new Error(`zro snapshot: ${models.length} rows is below the ${ZRO_MIN_ROWS}-row minimum floor`);
  }
  const seen = new Set();
  const names = new Map();
  for (const [index, m] of models.entries()) {
    if (!m || typeof m !== 'object') throw new Error(`zro snapshot: row ${index} is not an object`);
    const id = typeof m.id === 'string' ? m.id.trim() : '';
    if (!id) throw new Error(`zro snapshot: row ${index} has an empty/invalid id`);
    if (seen.has(id)) throw new Error(`zro snapshot: duplicate model id "${id}"`);
    seen.add(id);
    if (!Number.isFinite(m.input) || m.input <= 0) throw new Error(`zro snapshot: "${id}" has a non-positive input price`);
    if (!Number.isFinite(m.output) || m.output <= 0) throw new Error(`zro snapshot: "${id}" has a non-positive output price`);
    // Name/id pairing guards: a mis-paired row (another model's name on this
    // id) is far more likely to come from a parser regression than from Zro.
    const name = typeof m.name === 'string' ? m.name.trim() : '';
    if (name && name.toLowerCase() !== id.toLowerCase()) {
      const key = name.toLowerCase();
      if (names.has(key)) {
        throw new Error(`zro snapshot: display name "${name}" is shared by "${names.get(key)}" and "${id}"`);
      }
      names.set(key, id);
      if (!zroNameMatchesId(name, id)) {
        throw new Error(`zro snapshot: display name "${name}" does not match id "${id}"`);
      }
    }
  }
  const previousModels = previous?.models;
  if (Array.isArray(previousModels) && previousModels.length > 0) {
    const floor = previousModels.length * (1 - ZRO_MAX_ROW_DROP);
    if (models.length < floor) {
      throw new Error(
        `zro snapshot: row count dropped more than ${Math.round(ZRO_MAX_ROW_DROP * 100)}% ` +
        `(${models.length} vs ${previousModels.length} last-good)`,
      );
    }
  }
  return true;
}

/** True when a snapshot's fetched_at is within the reuse TTL of `now`. */
export function zroSnapshotFresh(snapshot, now = Date.now()) {
  const fetchedAt = snapshot?.fetched_at ? Date.parse(snapshot.fetched_at) : NaN;
  if (!Number.isFinite(fetchedAt)) return false;
  const age = now - fetchedAt;
  return age >= 0 && age < ZRO_SNAPSHOT_TTL_MS;
}

/**
 * Map a validated snapshot (or freshly parsed rows) into ordinary catalog
 * records. Zero-priced rows are dropped — never published as free.
 * @param {{models?: Array}} snapshot
 * @returns {Array<object>} catalog records with provider: 'zro'
 */
export function zroRowsFromSnapshot(snapshot) {
  const models = Array.isArray(snapshot?.models) ? snapshot.models : [];
  return models
    .filter((m) => m && typeof m.id === 'string' && m.id.trim())
    .filter((m) => Number.isFinite(m.input) && m.input > 0 && Number.isFinite(m.output) && m.output > 0)
    .map((m) => ({
      id: m.id.trim(),
      name: m.name || m.id.trim(),
      provider: 'zro',
      quantization: null,
      discount: Number.isFinite(m.discount) && m.discount > 0 ? m.discount : 0,
      context_length: m.context_length ?? null,
      pricing: {
        input: m.input,
        output: m.output,
        cache_read: Number.isFinite(m.cache_read) ? m.cache_read : null,
        cache_write: null,
      },
    }));
}

// -- Inco (public /v1/models catalog) ----------------------------------------

/**
 * https://api.inco.ai/v1/models is public and keyless. Prices are already US
 * dollars per 1M tokens (docs: "Prices are US dollars per 1M tokens"), so no
 * conversion is applied. `mode` is a service tier: `standard` is the list
 * price and `fast` ("from 2× the speed") becomes the existing `:fast` delivery
 * variant, hidden by default like every other tier row. Some catalogs spell
 * the standard tier as a `:standard` id suffix (kimi-k3.1-pro) — that suffix is
 * dropped so both spellings land on the same base id.
 */
export const INCO_MODELS_URL = 'https://api.inco.ai/v1/models';
/** Minimum priced offerings required for a parse to be considered complete. */
export const INCO_MIN_ROWS = 4;
/**
 * Maximum tolerated row-count drop versus the last-good snapshot. Looser than
 * Zro's 20% because the catalog is small (ten offerings when written): one
 * retired model plus its `:fast` twin is already 20% of it.
 */
export const INCO_MAX_ROW_DROP = 0.34;
/** Reuse window for the committed last-good snapshot. */
export const INCO_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

/** `glm-5.3-flash:fast` → `glm-5.3-flash:fast`; `kimi-k3.1-pro:standard` → `kimi-k3.1-pro`. */
export function incoRowId(id) {
  const raw = String(id || '').trim();
  const variant = /:(fast)$/i.test(raw) ? ':fast' : '';
  return `${raw.replace(/:(?:standard|fast)$/i, '')}${variant}`;
}

/**
 * Ids Inco prices an input for but publishes a $0 output for. A zero output is
 * a missing tariff, not a free one, so those rows are skipped instead of
 * published as free.
 */
export function incoZeroOutput(data) {
  const models = Array.isArray(data?.data) ? data.data : [];
  return models
    .filter((m) => m && typeof m.id === 'string' && m.id.trim())
    .filter((m) => num(m.pricing?.input) > 0 && num(m.pricing?.output) === 0)
    .map((m) => incoRowId(m.id));
}

/**
 * Inco https://api.inco.ai/v1/models → catalog records. Prices are already
 * $/M. Rows Inco gives no positive output tariff are dropped (see
 * `incoZeroOutput`); cached input maps to `cache_read`.
 * @returns {Array<object>} catalog records with provider: 'inco'
 */
export function parseInco(data) {
  const models = Array.isArray(data?.data) ? data.data : [];
  return models.flatMap((m) => {
    if (!m || typeof m.id !== 'string' || !m.id.trim()) return [];
    const outMods = Array.isArray(m.modalities?.output) ? m.modalities.output : ['text'];
    if (outMods.length !== 1 || outMods[0] !== 'text') return [];
    const input = num(m.pricing?.input);
    const output = num(m.pricing?.output);
    if (!(input > 0) || !(output > 0)) return [];
    const id = incoRowId(m.id);
    const cached = num(m.pricing?.cached_input);
    return [{
      id,
      name: m.name || m.id,
      org: orgFromBareModelId(id),
      provider: 'inco',
      quantization: null,
      discount: 0,
      context_length: num(m.context_length),
      input_modalities: Array.isArray(m.modalities?.input) ? m.modalities.input.filter(Boolean) : null,
      pricing: {
        input,
        output,
        cache_read: cached !== null && cached >= 0 ? cached : null,
        cache_write: null,
      },
    }];
  });
}

/** "GLM 5.3 Flash (Fast)" matches `glm-5.3-flash:fast`; "Kimi K3.1 Pro" matches `kimi-k3.1-pro:standard`. */
export function incoNameMatchesId(name, id) {
  const slug = String(name || '').toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const raw = String(id || '').toLowerCase();
  if (slug !== raw.replace(/:(?:standard|fast)$/, '')) return false;
  return raw.endsWith(':fast') === /\(fast\)/i.test(String(name));
}

/**
 * Fail-closed validation of an Inco snapshot: partial parses, duplicate ids,
 * non-positive prices, a sub-floor row count, mismatched names, or a large
 * row-count drop versus last-good all reject it.
 */
export function validateIncoSnapshot(snapshot, { previous = null } = {}) {
  const models = snapshot?.models;
  if (!Array.isArray(models)) throw new Error('inco snapshot: models must be an array');
  if (models.length < INCO_MIN_ROWS) {
    throw new Error(`inco snapshot: ${models.length} rows is below the ${INCO_MIN_ROWS}-row minimum floor`);
  }
  const seen = new Set();
  for (const [index, m] of models.entries()) {
    if (!m || typeof m !== 'object') throw new Error(`inco snapshot: row ${index} is not an object`);
    const id = typeof m.id === 'string' ? m.id.trim() : '';
    if (!id) throw new Error(`inco snapshot: row ${index} has an empty/invalid id`);
    if (seen.has(id)) throw new Error(`inco snapshot: duplicate model id "${id}"`);
    seen.add(id);
    if (!Number.isFinite(m.input) || m.input <= 0) throw new Error(`inco snapshot: "${id}" has a non-positive input price`);
    if (!Number.isFinite(m.output) || m.output <= 0) throw new Error(`inco snapshot: "${id}" has a non-positive output price`);
    if (m.name && !incoNameMatchesId(m.name, id)) {
      throw new Error(`inco snapshot: display name "${m.name}" does not match id "${id}"`);
    }
  }
  const previousModels = previous?.models;
  if (Array.isArray(previousModels) && previousModels.length > 0) {
    const floor = previousModels.length * (1 - INCO_MAX_ROW_DROP);
    if (models.length < floor) {
      throw new Error(
        `inco snapshot: row count dropped more than ${Math.round(INCO_MAX_ROW_DROP * 100)}% ` +
        `(${models.length} vs ${previousModels.length} last-good)`,
      );
    }
  }
  return true;
}

/** True when a snapshot's fetched_at is within the reuse TTL of `now`. */
export function incoSnapshotFresh(snapshot, now = Date.now()) {
  const fetchedAt = snapshot?.fetched_at ? Date.parse(snapshot.fetched_at) : NaN;
  if (!Number.isFinite(fetchedAt)) return false;
  const age = now - fetchedAt;
  return age >= 0 && age < INCO_SNAPSHOT_TTL_MS;
}

/** Snapshot rows → catalog records. Non-positive prices are dropped. */
export function incoRowsFromSnapshot(snapshot) {
  const models = Array.isArray(snapshot?.models) ? snapshot.models : [];
  return models
    .filter((m) => m && typeof m.id === 'string' && m.id.trim())
    .filter((m) => Number.isFinite(m.input) && m.input > 0 && Number.isFinite(m.output) && m.output > 0)
    .map((m) => ({
      id: incoRowId(m.id),
      name: m.name || m.id.trim(),
      org: orgFromBareModelId(m.id),
      provider: 'inco',
      quantization: null,
      discount: 0,
      context_length: Number.isFinite(m.context_length) ? m.context_length : null,
      input_modalities: Array.isArray(m.input_modalities) ? m.input_modalities : null,
      pricing: {
        input: m.input,
        output: m.output,
        cache_read: Number.isFinite(m.cache_read) ? m.cache_read : null,
        cache_write: null,
      },
    }));
}

// -- JarvisLabs Token Factory (public pricing page) --------------------------

/**
 * JarvisLabs publishes Token Factory prices on its product page only: the
 * OpenAI-compatible catalog at https://models.jarvislabs.net/v1 answers
 * `401 A valid bearer token is required` without a key, so there is no public
 * price endpoint to read.
 *
 * The page is a Next.js app that server-renders the same offerings TWICE — a
 * mobile card list (`lg:hidden`) and the desktop <table>. The parser therefore
 * reads only the <table> carrying the "USD per 1 million tokens" caption and
 * never pairs a card row with a table row.
 *
 * Prices are already USD per 1M tokens, with a cached-input column and no
 * cache-write fee (the page: "There is no cache-write fee and nothing to
 * configure"), so no conversion is applied. Each row states its serving
 * precision ("FP8", "BF16"), which lands in `quantization` because the schema
 * already records it — the same values `quantFromId()` extracts from an id
 * suffix.
 */
export const JARVISLABS_PRICING_URL = 'https://jarvislabs.ai/products/token-factory';
/** Minimum priced offerings required for a parse to be considered complete. */
export const JARVISLABS_MIN_ROWS = 5;
/** Maximum tolerated row-count drop versus the last-good snapshot. */
export const JARVISLABS_MAX_ROW_DROP = 0.25;
/** Reuse window for the committed last-good snapshot. */
export const JARVISLABS_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

/** Serving precisions the page prints beside a model name. */
const JARVISLABS_PRECISION_RE = /^(fp8|nvfp4|mxfp4|fp6|fp4|bf16|fp16|int8|int4)$/i;
/** One price cell: "$0.07", "$0.003", "$1.00". */
const JARVISLABS_PRICE_RE = /^\$\s*([0-9]+(?:\.[0-9]+)?)$/;

/** Visible text of an HTML fragment, entities and tags removed. */
function jarvislabsCellText(html) {
  return String(html ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#x27;|&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** "1M" / "256K" / "230K" → token count, or null when the cell is unreadable. */
function jarvislabsContext(cell) {
  const m = String(cell ?? '').match(/^([0-9]+(?:\.[0-9]+)?)\s*([KM])$/i);
  if (!m) return null;
  const n = Number.parseFloat(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * (m[2].toUpperCase() === 'M' ? 1_000_000 : 1_000));
}

/** The desktop pricing table (the one captioned "USD per 1 million tokens"). */
function jarvislabsPricingTable(html) {
  for (const m of String(html ?? '').matchAll(/<table\b[\s\S]*?<\/table>/gi)) {
    if (/USD per 1 million tokens/i.test(m[0])) return m[0];
  }
  return '';
}

/**
 * Every priced row in the table, including the ones a $0 tariff would make
 * unpublishable. Callers filter; `parseJarvislabsPricingHtml()` is the entry
 * point that applies the zero-output guard.
 * @returns {Array<{id: string, name: string, input: number|null,
 *   output: number|null, cache_read: number|null, context_length: number|null,
 *   quantization: string|null, input_modalities: string[]|null}>}
 */
function jarvislabsTableRows(html) {
  const table = jarvislabsPricingTable(html);
  if (!table) return [];
  const rows = [];
  const seen = new Set();
  for (const m of table.matchAll(/<tr\b[\s\S]*?<\/tr>/gi)) {
    const row = m[0];
    // The copy button names the exact id the API expects; the product link
    // carries the same slug and is the fallback if the button markup changes.
    const idMatch = row.match(/aria-label="Copy model ID ([^"]+)"/i)
      || row.match(/href="\/products\/token-factory\/([^"]+)"/i);
    if (!idMatch) continue;
    const id = idMatch[1].trim().toLowerCase();
    if (!id || seen.has(id)) continue;

    const link = row.match(/<a href="\/products\/token-factory\/[^"]+"[^>]*>([\s\S]*?)<\/a>/i);
    const name = link ? jarvislabsCellText(link[1]) : id;
    // Serving precision is the span immediately after the model link.
    const precision = row.match(/<a href="\/products\/token-factory\/[^"]+"[^>]*>[\s\S]*?<\/a>\s*<span[^>]*>([^<]+)<\/span>/i);
    const quantLabel = precision && JARVISLABS_PRECISION_RE.test(precision[1].trim())
      ? precision[1].trim().toLowerCase()
      : null;

    const capsBlock = row.match(/<ul aria-label="Capabilities"[\s\S]*?<\/ul>/i);
    const caps = capsBlock
      ? [...capsBlock[0].matchAll(/<span class="sr-only">([^<]+)<\/span>/gi)].map((c) => c[1].trim().toLowerCase())
      : [];
    const inputModalities = caps.includes('image input') ? ['text', 'image'] : ['text'];

    // Cells in column order: Context, Input, Cached input, Output, Playground.
    const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => jarvislabsCellText(c[1]));
    const price = (index) => {
      const cell = String(cells[index] ?? '');
      const hit = cell.match(JARVISLABS_PRICE_RE);
      return hit ? Number.parseFloat(hit[1]) : null;
    };

    seen.add(id);
    rows.push({
      id,
      name,
      input: price(1),
      output: price(3),
      cache_read: price(2),
      context_length: jarvislabsContext(cells[0]),
      quantization: quantLabel ?? quantFromId(id),
      input_modalities: inputModalities,
    });
  }
  return rows;
}

/**
 * Ids JarvisLabs prices an input for but publishes a $0 output for. A zero
 * output is a missing tariff, not a free one, so those rows are skipped
 * instead of published as free.
 * @param {string} html pricing page HTML
 * @returns {string[]}
 */
export function jarvislabsZeroOutput(html) {
  return jarvislabsTableRows(html)
    .filter((r) => Number.isFinite(r.input) && r.input > 0 && r.output === 0)
    .map((r) => r.id);
}

/**
 * Scrape the Token Factory pricing table into normalized price rows.
 * Pure function over the HTML string. Rows without a positive input AND
 * output tariff are dropped — zero is a missing price, never free.
 * @param {string} html pricing page HTML
 * @returns {Array<object>} snapshot rows
 */
export function parseJarvislabsPricingHtml(html) {
  return jarvislabsTableRows(html)
    .filter((r) => Number.isFinite(r.input) && r.input > 0)
    .filter((r) => Number.isFinite(r.output) && r.output > 0);
}

/**
 * Loose sanity check that a display name belongs to an id: the name's first
 * alphanumeric word ("gemma" from "Gemma 4 26B A4B IT") must appear in the id
 * with punctuation removed. Catches cross-row mis-pairing without depending on
 * exact marketing names.
 */
export function jarvislabsNameMatchesId(name, id) {
  const first = String(name ?? '').toLowerCase().match(/[a-z0-9]+/);
  if (!first) return true;
  const flatId = String(id ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return flatId.includes(first[0]);
}

/**
 * Fail-closed validation of a JarvisLabs snapshot: partial parses, duplicate
 * ids, non-positive prices, a sub-floor row count, mismatched names, or a large
 * row-count drop versus last-good all reject it.
 * @param {{models?: Array}} snapshot
 * @param {{previous?: {models?: Array}|null}} [options]
 */
export function validateJarvislabsSnapshot(snapshot, { previous = null } = {}) {
  const models = snapshot?.models;
  if (!Array.isArray(models)) throw new Error('jarvislabs snapshot: models must be an array');
  if (models.length < JARVISLABS_MIN_ROWS) {
    throw new Error(`jarvislabs snapshot: ${models.length} rows is below the ${JARVISLABS_MIN_ROWS}-row minimum floor`);
  }
  const seen = new Set();
  for (const [index, m] of models.entries()) {
    if (!m || typeof m !== 'object') throw new Error(`jarvislabs snapshot: row ${index} is not an object`);
    const id = typeof m.id === 'string' ? m.id.trim() : '';
    if (!id) throw new Error(`jarvislabs snapshot: row ${index} has an empty/invalid id`);
    if (seen.has(id)) throw new Error(`jarvislabs snapshot: duplicate model id "${id}"`);
    seen.add(id);
    if (!Number.isFinite(m.input) || m.input <= 0) throw new Error(`jarvislabs snapshot: "${id}" has a non-positive input price`);
    if (!Number.isFinite(m.output) || m.output <= 0) throw new Error(`jarvislabs snapshot: "${id}" has a non-positive output price`);
    if (m.name && !jarvislabsNameMatchesId(m.name, id)) {
      throw new Error(`jarvislabs snapshot: display name "${m.name}" does not match id "${id}"`);
    }
  }
  const previousModels = previous?.models;
  if (Array.isArray(previousModels) && previousModels.length > 0) {
    const floor = previousModels.length * (1 - JARVISLABS_MAX_ROW_DROP);
    if (models.length < floor) {
      throw new Error(
        `jarvislabs snapshot: row count dropped more than ${Math.round(JARVISLABS_MAX_ROW_DROP * 100)}% ` +
        `(${models.length} vs ${previousModels.length} last-good)`,
      );
    }
  }
  return true;
}

/** True when a snapshot's fetched_at is within the reuse TTL of `now`. */
export function jarvislabsSnapshotFresh(snapshot, now = Date.now()) {
  const fetchedAt = snapshot?.fetched_at ? Date.parse(snapshot.fetched_at) : NaN;
  if (!Number.isFinite(fetchedAt)) return false;
  const age = now - fetchedAt;
  return age >= 0 && age < JARVISLABS_SNAPSHOT_TTL_MS;
}

/** Snapshot rows → catalog records. Non-positive prices are dropped. */
export function jarvislabsRowsFromSnapshot(snapshot) {
  const models = Array.isArray(snapshot?.models) ? snapshot.models : [];
  return models
    .filter((m) => m && typeof m.id === 'string' && m.id.trim())
    .filter((m) => Number.isFinite(m.input) && m.input > 0 && Number.isFinite(m.output) && m.output > 0)
    .map((m) => ({
      id: m.id.trim(),
      name: m.name || m.id.trim(),
      org: orgFromBareModelId(m.id),
      provider: 'jarvislabs',
      quantization: m.quantization ?? quantFromId(m.id),
      discount: 0,
      context_length: Number.isFinite(m.context_length) ? m.context_length : null,
      input_modalities: Array.isArray(m.input_modalities) ? m.input_modalities : null,
      pricing: {
        input: m.input,
        output: m.output,
        cache_read: Number.isFinite(m.cache_read) ? m.cache_read : null,
        cache_write: null,
      },
    }));
}

/** Filter out non-text models by ID pattern. */
export const NON_TEXT_ID = /(?:^|[-/])(embed|embedding|embeddinggemma|clip|bge|tts|bark|parler|kokoro|openvoice)(?:[-/]|$)/i;
export function isTextModel(id) {
  return !NON_TEXT_ID.test(id);
}

// ── org extraction ────────────────────────────────────────────────────────────

/** Canonicalize an org prefix — normalize variants to a single key. */
export const ORG_ALIASES = {
  'deepseek-ai': 'deepseek',
  'zai-org': 'z-ai',
  'meta-llama': 'meta',
  'mistralai': 'mistral',
  'nousresearch': 'nous',
  'moonshotai': 'moonshot',
  'ibm-granite': 'ibm',
  'bytedance-seed': 'bytedance',
  'stepfun-ai': 'stepfun',
  'minimaxai': 'minimax',
  'xiaomimimo': 'xiaomi',
  // Additional orgs for image/video providers
  'black-forest-labs': 'black-forest-labs',
  'kwaivgi': 'kling',
  'sourceful': 'sourceful',
  'recraft': 'recraft',
  'x-ai': 'xai',
  'alibaba': 'alibaba',
  'merius': 'merius',
};

/** Extract org from a model ID with a slash prefix. */
export function orgFromId(id) {
  if (!id.includes('/')) return null;
  let org = id.split('/')[0].replace(/^[~]/, '').toLowerCase();
  return ORG_ALIASES[org] || org;
}

/** Extract org from model name when ID has no slash.
 *  Names like "DeepSeek: DeepSeek V4 Pro" → "deepseek" */
export function orgFromName(name) {
  if (!name) return null;
  const match = name.match(/^(?:~)?([^:]+):/);
  if (!match) return null;
  let org = match[1].trim().toLowerCase();
  return ORG_ALIASES[org] || org;
}

// canonicalId and orgLookupKey live in shared/normalize.mjs so the Cloudflare
// Pages Function can import the same source of truth without pulling in
// node:fs (which this file imports below for checkCoverageDrop).
export { canonicalId, orgLookupKey, quantFromId, normalizeDeliveryVariant, deliveryVariant } from '../shared/normalize.mjs';
import { canonicalId, orgLookupKey, quantFromId, SERVICE_TIERS, deliveryVariant, stripDeliveryVariant } from '../shared/normalize.mjs';

// models.dev reconciliation helpers live in shared/modelsdev.mjs (pure, no
// node: imports) so they could in principle be bundled into the Worker too.
// Re-exported here for fetch-modelsdev.mjs to consume.
export {
  PROVIDER_MAP, REVERSE_PROVIDER_MAP, MODELSDEV_PROVIDER_TARGETS, normalizeForMatch, findEnrichment,
  applyEnrichment, normalizeContextTiers, modelsDevPriceDrift,
} from '../shared/modelsdev.mjs';

// Benchmark matching helpers live in shared/benchmarks.mjs (pure, no node:
// imports) — same purity contract as normalize.mjs and modelsdev.mjs so they
// could be bundled into the Worker. Re-exported here for fetch-pricing.mjs.
export {
  conservativeBase,
  buildBenchmarkIndex,
  applyBenchmarkEnrichment,
  applyAAEnrichment,
  buildArenaIndex,
  applyArenaEnrichment,
} from '../shared/benchmarks.mjs';

// ── provider-name normalization ───────────────────────────────────────────────

export const PROVIDER_NAME_MAP = {
  'deepinfra': 'deepinfra',
  'embercloud': 'ember',
  'arilo': 'arilo',
  'arilo.id': 'arilo',
  'arilo-id': 'arilo',
  'wafer': 'wafer',
  'synthetic': 'synthetic',
  'lilac': 'lilac',
  'xiaomimimo': 'xiaomi',
  'fireworks': 'fireworks',
  'together': 'together',
  'together ai': 'together',
  'together-ai': 'together',
  'hyperbolic': 'hyperbolic',
  'cerebras': 'cerebras',
  'baseten': 'baseten',
  'novita': 'novita',
  'siliconflow': 'siliconflow',
  'gmicloud': 'gmicloud',
  'digitalocean': 'digitalocean',
  'parasail': 'parasail',
  'akashml': 'akashml',
  'venice': 'venice',
  'morph': 'morph',
  'dekallm': 'dekallm',
  'cohere': 'cohere',
  'groq': 'groq',
  'nebius': 'nebius',
  'sambanova': 'sambanova',
  'streamlake': 'streamlake',
  'atlascloud': 'atlascloud',
  'baidu': 'baidu',
  'alibaba': 'alibaba',
  'minimax': 'minimax',
  'mistral': 'mistral',
  'anthropic': 'anthropic',
  'openai': 'openai',
  'azure': 'azure',
  'google': 'google',
  'google ai studio': 'google',
  'amazon bedrock': 'amazon',
  'z.ai': 'z-ai',
  'xai': 'xai',
  'deepseek': 'deepseek',
  'moonshot ai': 'moonshot',
  'sakana ai': 'sakana',
  'arcee ai': 'arcee',
  'neuralwatt': 'neuralwatt',
  'aster': 'aster',
  'aster labs': 'aster',
  'avian': 'avian',
  'batchrate': 'batchrate',
  'singularity': 'singularity',
  'singularityapi': 'singularity',
  'singularity api': 'singularity',
  'runinfra': 'runinfra',
  'run infra': 'runinfra',
  'primalabs': 'primalabs',
  'prima labs': 'primalabs',
  'primalabs-ai': 'primalabs',
  'primalabs ai': 'primalabs',
  'runanywhere': 'runanywhere',
  'wally cloud': 'runanywhere',
  'wally': 'runanywhere',
  'engy': 'engy',
  'openscale': 'openscale',
  'open scale': 'openscale',
  'alchemy': 'alchemy',
  'alchemy inference': 'alchemy',
  'sarvam': 'sarvam',
  'sarvam ai': 'sarvam',
  'coralbricks': 'coralbricks',
  'coral bricks': 'coralbricks',
  'nanogpt': 'nanogpt',
  'runware': 'runware',
  'scx-ai': 'scx-ai',
  'scx-ai-gp': 'scx-ai-gp',
  'iceberg': 'iceberg',
  'glacier': 'glacier',
  'quartz': 'quartz',
  'canopywave': 'canopywave',
  'inference.net': 'inference-net',
  'inference-net': 'inference-net',
  'consensusprotocol': 'consensusprotocol',
  'gonka24': 'gonka24',
  'ranoai': 'ranoai',
  'granite': 'granite',
  'inception': 'inception',
  'infermatic': 'infermatic',
  'mara': 'mara',
  'nextbit': 'nextbit',
  'nex agi': 'nex-agi',
  'poolside': 'poolside',
  'phala': 'phala',
  'friendli': 'friendli',
  'chutes': 'chutes',
  'wandb': 'wandb',
  // Image/video providers
  'black-forest-labs': 'black-forest-labs',
  'bytedance-seed': 'bytedance',
  'bytedance': 'bytedance',
  'kwaivgi': 'kling',
  'recraft': 'recraft',
  'sourceful': 'sourceful',
  'x-ai': 'xai',
  'microsoft': 'microsoft',
  'umans': 'umans',
  'umans ai': 'umans',
};

/** Normalize a provider display name to a lowercase key. */
export function normalizeProvider(displayName) {
  const key = displayName.toLowerCase().trim();
  return PROVIDER_NAME_MAP[key] || key.replace(/[\s.]/g, '-');
}

// ── dedup ─────────────────────────────────────────────────────────────────────

/** Build a dedup key: (canonical_model, normalized_provider). */
export function dedupKey(m) {
  return `${canonicalId(m.id)}|${normalizeProvider(m.provider)}`;
}

/**
 * Report-only delivery-variant audit, run after dedup. Flags rows whose display
 * name says batch/flex/off-peak while the id is standard (a provider spelling
 * normalizeDeliveryVariant does not know yet), and standard rows priced at or
 * below their own same-provider batch/flex/off-peak variant (a mislabelled
 * discount). Never edits rows.
 */
const DISCOUNT_VARIANTS = new Set(['batch', 'flex', 'spot', 'off-peak']);
export function deliveryVariantIssues(models) {
  const issues = [];
  const standard = new Map();
  for (const m of models) {
    if (deliveryVariant(m.id) === null) standard.set(`${m.id}|${m.provider}`, m);
  }
  for (const m of models) {
    const variant = deliveryVariant(m.id);
    if (variant === null) {
      if (/\b(batch|flex|spot|off-?peak)\b/i.test(String(m.name || ''))) {
        issues.push(`${m.provider} ${m.id}: name "${m.name}" looks like a delivery variant but the id is standard`);
      }
      continue;
    }
    // Premium tiers (priority/fast/…) legitimately cost more; only discounts are checked.
    if (!DISCOUNT_VARIANTS.has(variant)) continue;
    const base = standard.get(`${stripDeliveryVariant(m.id)}|${m.provider}`);
    const p = base?.pricing, v = m.pricing;
    if (p && v && p.input != null && p.output != null && v.input != null && v.output != null
        && p.input <= v.input && p.output <= v.output && (p.input < v.input || p.output < v.output)) {
      issues.push(`${m.provider} ${base.id}: standard ${p.input}/${p.output} is cheaper than its :${variant} ${v.input}/${v.output}`);
    }
  }
  return issues;
}

// Safe operational metadata that may be backfilled from a shadowed OpenRouter
// row onto a higher-tier direct row when the direct row omits it. Never copy
// pricing, discount, zdr (endpoint ZDR is OpenRouter-route-specific), or
// uptime_30m/uptime_1d (OpenRouter route telemetry, not direct API uptime).
const SAFE_OPENROUTER_BACKFILL_FIELDS = [
  'context_length',
  'max_completion_tokens',
  'max_prompt_tokens',
  'supported_parameters',
  'supports_tool_choice',
  'supports_implicit_caching',
  'quantization',
];

/** Apply precedence: first occurrence of a key wins (insertion order = authority).
 *  When `getSource` is provided and a shadowed OpenRouter row collides with a
 *  non-OpenRouter winner, fill only missing safe operational fields. */
export function dedupModels(tieredModels, { getSource, onAliasConflict } = {}) {
  const seen = new Map();
  const directNames = new Map();
  const result = [];
  for (const m of tieredModels) {
    const source = getSource?.(m);
    // https://fireworks.ai/models/fireworks/qwen3p8-max identifies Qwen3.8-2.4T-A95B.
    // Resolve cached rows too, before global open-weight and benchmark lookups.
    if (source === 'direct' && m.provider === 'fireworks' && stripDeliveryVariant(m.id) === 'qwen3.8-max') {
      m.provider_model_id = m.id;
      m.id = m.id.replace('qwen3.8-max', 'qwen3.8-2.4t-a95b');
    }
    const key = dedupKey(m);
    let winner = seen.get(key);
    // https://app.fireworks.ai/models/fireworks/nemotron-3-ultra-nvfp4 is 550B-A55B.
    // Only shadow a matching OpenRouter tier when the direct SKU actually exists.
    if (!winner && source === 'openrouter' && normalizeProvider(m.provider) === 'fireworks'
        && stripDeliveryVariant(canonicalId(m.id)) === 'nemotron-3-ultra-550b-a55b') {
      const alias = seen.get(key.replace('nemotron-3-ultra-550b-a55b', 'nemotron-3-ultra-nvfp4'));
      if (alias && getSource(alias) === 'direct') {
        if (!m.quantization || /^(unknown|nvfp4)$/i.test(m.quantization)) winner = alias;
        else onAliasConflict?.(`Fireworks ${m.id} (${m.quantization}) differs from ${alias.id}; keeping both`);
      }
    }
    if (winner) {
      if (source === 'openrouter' && getSource(winner) !== 'openrouter') {
        for (const field of SAFE_OPENROUTER_BACKFILL_FIELDS) {
          if (winner[field] == null && m[field] != null) {
            winner[field] = Array.isArray(m[field]) ? [...m[field]] : m[field];
          }
        }
      }
      continue;
    }
    // Display names are evidence for review only, never a reason to discard a row.
    if (onAliasConflict && m.name && (source === 'direct' || source === 'openrouter')) {
      const name = m.name.replace(/^[^:]+:\s+/, '').trim().toLowerCase();
      const label = `${normalizeProvider(m.provider)}|${deliveryVariant(m.id) ?? 'standard'}|${name}`;
      if (source === 'direct') directNames.set(label, m.id);
      else if (directNames.has(label)) {
        onAliasConflict(`${m.provider} ${m.id} shares a name with ${directNames.get(label)}; keeping both`);
      }
    }
    seen.set(key, m);
    result.push(m);
  }
  return result;
}

// ── write-if-changed ───────────────────────────────────────────────────────────

/**
 * Write a JSON artifact only when its content changed (excluding `generated_at`),
 * so a refresh that produced identical data leaves the file untouched. CI's
 * commit step (refresh-pricing.yml) then sees a quiet `git diff` → no commit →
 * no bust-cache/deploy on no-change cycles. Mirrors the skip-if-unchanged
 * pattern in fetch-performance.mjs. Returns true when written, false when skipped.
 */
export async function maybeWriteJson(outputPath, out) {
  await mkdir(dirname(outputPath), { recursive: true });
  try {
    const prev = JSON.parse(await readFile(outputPath, 'utf8'));
    const { generated_at: _prevGeneratedAt, ...prevRest } = prev;
    const { generated_at: _nextGeneratedAt, ...nextRest } = out;
    const prevStr = JSON.stringify(prevRest);
    if (JSON.stringify(nextRest) === prevStr) {
      console.log(`\n→ No changes to ${outputPath} — skipping write`);
      console.log('  (CI commit step will detect no diff and skip deploy)');
      return false;
    }
  } catch {
    // No existing file or invalid JSON — treat as new data
  }
  await writeFile(outputPath, JSON.stringify(out, null, 2));
  return true;
}

/**
 * Write pretty-printed JSON (trailing newline) via a sibling `.tmp` file and
 * rename, so an interrupted write never leaves a truncated last-good cache.
 */
export async function writeJsonAtomic(path, data) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(tmp, path);
}

// ── fal.ai helpers ──
// fal's endpoint IDs are deeply nested (e.g. 'fal-ai/kling-video/v3/pro/image-to-video')
// and carry model identity in every path segment. The shared canonicalId (built for
// text models) keeps only the last segment, which would collapse all kling variants
// to 'image-to-video'. falCanonicalId preserves the model+version+tier and drops
// only pure modality suffixes (image-to-video, text-to-video, edit, upscale, etc.).

const FAL_MODALITY_SUFFIXES = ['image-to-video', 'text-to-video', 'reference-to-video', 'video-to-video', 'audio-to-video', 'edit', 'upscale', 'image', 'video'];

/**
 * Compute a canonical ID for a fal.ai endpoint, preserving model identity.
 *
 * Strips the 'fal-ai/' namespace prefix (but keeps other org prefixes like
 * 'bytedance/', 'openai/', 'xai/'). Drops trailing pure-modality segments.
 * Joins remaining segments with '-'.
 *
 * Examples:
 *   'fal-ai/kling-video/v3/pro/image-to-video' → 'kling-video-v3-pro'
 *   'fal-ai/flux-pro/v1.1-ultra'               → 'flux-pro-v1.1-ultra'
 *   'bytedance/seedance-2.0/image-to-video'    → 'bytedance-seedance-2.0'
 *   'fal-ai/nano-banana-pro/edit'              → 'nano-banana-pro'
 *   'fal-ai/wan/v2.2-a14b/image-to-video/turbo'→ 'wan-v2.2-a14b-turbo' (turbo kept)
 */
export function falCanonicalId(endpointId) {
  let id = endpointId;
  // Strip 'fal-ai/' namespace prefix only (keep bytedance/, openai/, xai/, etc.)
  if (id.startsWith('fal-ai/')) id = id.slice('fal-ai/'.length);
  // Drop pure-modality segments ANYWHERE in the path — they're routing artifacts
  // (image-to-video, text-to-video, edit, upscale, etc.), not model identity.
  // This handles both trailing ('.../image-to-video') and mid-path
  // ('.../image-to-video/turbo') cases uniformly.
  const segments = id.split('/').filter(s => !FAL_MODALITY_SUFFIXES.includes(s));
  return segments.join('-').toLowerCase();
}

/**
 * Map from fal model family (first segment after fal-ai/) to the real model org.
 * Built from the top ~20 families by endpoint count. Long-tail families fall back
 * to 'fal' as org (set in fetch-fal.mjs).
 */
export const FAL_ORG_MAP = {
  'flux': 'black-forest-labs',
  'flux-pro': 'black-forest-labs',
  'flux-2': 'black-forest-labs',
  'kling-video': 'kuaishou',
  'kling': 'kuaishou',
  'nano-banana': 'google',
  'nano-banana-2': 'google',
  'nano-banana-pro': 'google',
  'ideogram': 'ideogram',
  'pixverse': 'pixsocial',
  'minimax': 'minimax',
  'wan': 'alibaba',
  'wan-i2v': 'alibaba',
  'wan-t2v': 'alibaba',
  'ltx-video': 'lightricks',
  'ltxv': 'lightricks',
  'ltx': 'lightricks',
  'seedance': 'bytedance',
  'veo': 'google',
  'veo3': 'google',
  'veo3.1': 'google',
  'gemini': 'google',
  'recraft': 'recraft',
  'vidu': 'shengshu',
  'pika': 'pika',
  'hunyuan-video': 'tencent',
  'qwen': 'alibaba',
  'bytedance': 'bytedance',
  'luma': 'luma-labs',
  'longcat': 'anthropic',
  'z': 'z-ai',
  'hidream': 'samsung',
  'chrono': 'chrono',
  'heygen': 'heygen',
  'topaz': 'topaz-labs',
  'krea': 'krea',
  'bria': 'bria-ai',
  'fashn': 'fashn',
  'meshy': 'meshy',
  'hyper3d': 'deepmotion',
  'hunyuan3d': 'tencent',
};

// ── HTTP ──────────────────────────────────────────────────────────────────────

/** Fetch JSON with no retry (for simple endpoints). */
export async function fetchJson(url, opts = {}) {
  const headers = { Accept: 'application/json', ...(opts.headers || {}) };
  if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

/** GET JSON with bounded backoff for transport failures, timeouts, and 429/5xx. */
export async function fetchJsonWithRetry(url, retries = 2, delayMs = 2000, opts = {}) {
  const baseHeaders = { Accept: 'application/json', ...(opts.headers || {}) };
  if (opts.apiKey) baseHeaders.Authorization = `Bearer ${opts.apiKey}`;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res;
    let error;
    try {
      res = await fetch(url, {
        headers: baseHeaders,
        signal: AbortSignal.timeout(45_000),
      });
      // A socket can fail after headers arrive; consume the body inside the
      // retry boundary, but do not hide malformed JSON or explicit cancellation.
      if (res.ok) return await res.json();
    } catch (err) {
      if (err.name === 'AbortError' || err.name === 'SyntaxError') throw err;
      error = err;
    }
    if (res && !res.ok) {
      // Release the unused error response before retrying another GET.
      await res.body?.cancel().catch(() => {});
      error = new Error(`HTTP ${res.status} for ${url}`);
      if (res.status !== 429 && res.status < 500) throw error;
    }
    if (attempt === retries) throw error;
    const backoff = delayMs * 2 ** attempt;
    const reason = res && !res.ok ? `HTTP ${res.status}` : error.cause?.code || error.name;
    console.warn(`JSON GET attempt ${attempt + 1}/${retries + 1} failed (${reason}); retrying in ${backoff / 1000}s`);
    await new Promise((r) => setTimeout(r, backoff));
  }
}

// ── resilience ────────────────────────────────────────────────────────────────

/**
 * Thrown by checkCoverageDrop when model count drops beyond the threshold.
 * Image/video pipelines catch this to exit 0 (preserving last-good data)
 * without sending GitHub Actions failure emails. Text pricing (fetch-pricing.mjs)
 * keeps it fatal — a text-model coverage drop signals a serious upstream issue.
 */
export class CoverageDropError extends Error {
  constructor(message, { currentCount, prevCount, threshold }) {
    super(message);
    this.name = 'CoverageDropError';
    this.currentCount = currentCount;
    this.prevCount = prevCount;
    this.threshold = threshold;
  }
}

/**
 * Check coverage drop vs previous JSON file. Throws CoverageDropError if drop
 * exceeds threshold. Returns previous model count (null if no previous file).
 */
export async function checkCoverageDrop(outputPath, currentCount, threshold = 0.15) {
  let prevCount = null;
  try {
    const prev = JSON.parse(await readFile(outputPath, 'utf-8'));
    prevCount = prev.models?.length || 0;
    const drop = prevCount > 0 ? (prevCount - currentCount) / prevCount : 0;
    if (prevCount > 0 && drop > threshold) {
      throw new CoverageDropError(
        `Coverage drop: ${currentCount} models vs previous ${prevCount} ` +
        `(${(drop * 100).toFixed(1)}% drop) exceeds ${(threshold * 100).toFixed(0)}% threshold — aborting to preserve last-good data`,
        { currentCount, prevCount, threshold }
      );
    }
    console.log(`  Previous: ${prevCount} models | Current: ${currentCount} models`);
  } catch (err) {
    if (err.code === 'ENOENT') {
      // No previous file — first run, proceed
    } else {
      throw err; // re-throw CoverageDropError or read errors
    }
  }
  return prevCount;
}

/**
 * Parse --dry-run flag from process.argv.
 * Also supports --help / -h for usage info.
 */
export function parseArgs(usage) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(usage);
    return { dryRun: false, help: true };
  }
  return { dryRun: process.argv.includes('--dry-run'), help: false };
}

// -- Wally Cloud (RunAnywhere) / Engy / OpenScale --------------------------

/**
 * Opaque shipped aliases that are not the model's canonical id. Verified from
 * each alias's Hugging Face model card: the GLM alias is GLM-5.3-Flash (z.ai
 * blog link on the card) and the DeepSeek alias is DeepSeek-V4.1-Flash-1017
 * (card title). Resolving them keeps these offerings on the same row family
 * as the OpenRouter and manual rows. Dated snapshots keep their suffix.
 */
const ALIAS_MODEL_IDS = {
  'zai-org/GLM-5.3-Flash': 'glm-5.3-flash',
  'deepseek-ai/DeepSeek-V4.1-Flash-1017': 'deepseek-v4.1-flash-1017',
};

/** 'z-ai/glm-5.3-flash' -> 'glm-5.3-flash'; bare aliases resolved. */
function resolveCatalogId(id) {
  const full = String(id || '');
  const bare = full.includes('/') ? full.split('/').slice(-1)[0] : full;
  const dated = bare.match(/^(.*?)(-\d{2,4})$/);
  if (dated && ALIAS_MODEL_IDS[dated[1]]) return `${ALIAS_MODEL_IDS[dated[1]]}${dated[2]}`;
  return ALIAS_MODEL_IDS[bare] || bare;
}

/**
 * Strip binary-float noise from per-million prices (per-token strings like
 * "0.0000003" round-trip to 0.29999999999999993 after scaling).
 */
const cleanPerM = (v) => (v === null || v === undefined ? null : Math.round(v * 1e6) / 1e6);

/** Creator org from the raw id's slash prefix, else from the resolved id. */
function orgForOffering(rawId, resolvedId) {
  return orgFromId(rawId) || orgFromBareModelId(resolvedId);
}

/**
 * Wally Cloud / RunAnywhere https://inference.runanywhere.ai/v1/models.
 * Public, no key. OpenAI-shaped data[] with per-token string prices.
 */
export function parseRunanywhere(data) {
  const models = Array.isArray(data?.data) ? data.data : [];
  return models.flatMap((m) => {
    if (!m || typeof m.id !== 'string' || !m.id) return [];
    const outMods = Array.isArray(m.output_modalities) ? m.output_modalities : ['text'];
    if (outMods.length !== 1 || outMods[0] !== 'text') return [];
    const input = cleanPerM(perTokToPerM(m.pricing?.prompt));
    const output = cleanPerM(perTokToPerM(m.pricing?.completion));
    if (input === null && output === null) return [];
    // "(Fast)" is a service tier, not a distinct model: publish it as ':fast'.
    // The catalog id already encodes the variant (`deepseek-v4.1-flash-fast`),
    // so only add the tier suffix when the id does not carry it.
    const fast = /\(Fast\)$/i.test(m.name || '');
    const base = resolveCatalogId(m.id);
    const resolved = fast && !/(:|-)(batch|fast)$/i.test(base) ? `${base}:fast` : base;
    return [{
      id: resolved,
      name: m.name || m.id,
      org: orgForOffering(m.id, resolved),
      provider: 'runanywhere',
      quantization: m.quantization ? String(m.quantization).toLowerCase() : null,
      discount: 0,
      context_length: num(m.context_length),
      max_completion_tokens: num(m.max_output_tokens),
      input_modalities: Array.isArray(m.input_modalities) ? m.input_modalities : null,
      pricing: {
        input,
        output,
        cache_read: cleanPerM(perTokToPerM(m.pricing?.input_cache_read)),
        cache_write: null, // not sold
      },
    }];
  });
}

/**
 * engy https://api.engy.ai/v1/models. Public, no key. Same OpenAI-shaped data[]
 * as RunAnywhere. No output-token cap is published, so max_completion_tokens
 * stays null; max_model_len is the context window. Documented reasoning effort
 * tiers are priced identically, so they produce no variant rows.
 */
export function parseEngy(data) {
  const models = Array.isArray(data?.data) ? data.data : [];
  return models.flatMap((m) => {
    if (!m || typeof m.id !== 'string' || !m.id) return [];
    const outMods = Array.isArray(m.output_modalities) ? m.output_modalities : ['text'];
    if (outMods.length !== 1 || outMods[0] !== 'text') return [];
    const input = cleanPerM(perTokToPerM(m.pricing?.prompt));
    const output = cleanPerM(perTokToPerM(m.pricing?.completion));
    if (input === null && output === null) return [];
    const resolved = resolveCatalogId(m.id);
    return [{
      id: resolved,
      name: m.id,
      org: orgForOffering(m.id, resolved),
      provider: 'engy',
      quantization: m.quantization ? String(m.quantization).toLowerCase() : null,
      discount: 0,
      context_length: num(m.context_length) ?? num(m.max_model_len),
      max_completion_tokens: num(m.max_completion_tokens),
      input_modalities: Array.isArray(m.input_modalities) ? m.input_modalities : null,
      pricing: {
        input,
        output,
        cache_read: cleanPerM(perTokToPerM(m.pricing?.input_cache_read)),
        cache_write: null, // not sold
      },
    }];
  });
}

/**
 * OpenScale https://api.openscale.so/v1/models. Public, no key. Nested modality
 * arrays: input_modalities[].pricing[] and output_modalities[].pricing[], each
 * {type, unit: 'token', cost_usd}. Per-token prices; no cache-write tariff.
 * ':fast' ids already carry the delivery-variant suffix.
 */
export function parseOpenscale(data) {
  const models = Array.isArray(data?.data) ? data.data : [];
  const priceOf = (mods, type) => {
    for (const mod of Array.isArray(mods) ? mods : []) {
      for (const p of Array.isArray(mod?.pricing) ? mod.pricing : []) {
        if (p?.type === type) return cleanPerM(perTokToPerM(p.cost_usd));
      }
    }
    return null;
  };
  return models.flatMap((m) => {
    if (!m || typeof m.id !== 'string' || !m.id) return [];
    const outMods = Array.isArray(m.output_modalities) ? m.output_modalities : [];
    if (outMods.some((o) => o?.type && o.type !== 'text')) return [];
    const input = priceOf(m.input_modalities, 'prompt');
    const output = priceOf(m.output_modalities, 'completion');
    if (input === null && output === null) return [];
    const textIn = (Array.isArray(m.input_modalities) ? m.input_modalities : [])
      .find((i) => i?.supported_inputs?.max_context_length);
    const textOut = outMods.find((o) => o?.max_length);
    const resolved = resolveCatalogId(m.id);
    return [{
      id: resolved,
      name: m.name || m.id,
      org: orgForOffering(m.id, resolved),
      provider: 'openscale',
      quantization: m.quantization ? String(m.quantization).toLowerCase() : null,
      discount: 0,
      context_length: num(textIn?.supported_inputs?.max_context_length?.value),
      max_completion_tokens: num(textOut?.max_length?.value),
      input_modalities: Array.isArray(m.input_modalities)
        ? m.input_modalities.map((i) => i?.type).filter(Boolean)
        : null,
      pricing: {
        input,
        output,
        cache_read: priceOf(m.input_modalities, 'cached_prompt'),
        cache_write: null, // not sold
      },
    }];
  });
}

// ── Alchemy Inference ────────────────────────────────────────────────────────

export const ALCHEMY_MODELS_DOC_URL = 'https://inference.alchemy.com/docs/models.md';
export const ALCHEMY_MODELS_API_URL = 'https://api.inference.alchemy.com/v1/models';

/**
 * Alchemy Inference. Prices are published only in the "Serverless models"
 * table of https://inference.alchemy.com/docs/models (raw Markdown at
 * ALCHEMY_MODELS_DOC_URL), USD per 1M tokens; billing per
 * https://inference.alchemy.com/docs/pricing charges cached input at the
 * cached input price. GET /v1/models (Bearer ALCHEMY_INFERENCE_API_KEY) carries
 * no prices, only id/max_context/max_output. When that catalog is supplied it
 * decides which models are listed and their limits; models it lists that the
 * docs do not price are dropped rather than emitted unpriced.
 *
 * Throws when the table or a required column is missing so a docs redesign
 * surfaces as a parse failure, not an outage.
 */
export function parseAlchemy({ markdown, catalog = null } = {}) {
  const lines = String(markdown || '').split('\n');
  const start = lines.findIndex((l) => /^#+\s*Serverless models\s*$/i.test(l.trim()));
  if (start < 0) throw new Error('Alchemy docs: "Serverless models" section not found');
  const tableLines = [];
  for (const l of lines.slice(start + 1)) {
    if (/^#+\s/.test(l.trim())) break;
    if (l.trim().startsWith('|')) tableLines.push(l.trim());
    else if (tableLines.length) break;
  }
  const cells = (l) => l.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  if (tableLines.length < 3) throw new Error('Alchemy docs: serverless models table not found');
  const header = cells(tableLines[0]).map((h) => h.toLowerCase());
  const col = (name) => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`Alchemy docs: column "${name}" missing`);
    return i;
  };
  const iName = col('model');
  const iId = col('id');
  const iCtx = col('context');
  const iMax = col('max output');
  const iIn = col('input price');
  const iCached = col('cached input price');
  const iOut = col('output price');
  const iMods = header.indexOf('input');
  const price = (c) => {
    const m = String(c || '').replace(/\\/g, '').match(/^\$\s*([\d.]+)$/);
    return m ? cleanPerM(Number(m[1])) : null;
  };
  const int = (c) => num(String(c || '').replace(/,/g, ''));

  const apiModels = Array.isArray(catalog?.data) ? catalog.data : null;
  const apiById = apiModels ? new Map(apiModels.filter((m) => m?.id).map((m) => [m.id, m])) : null;

  return tableLines.slice(2).flatMap((l) => {
    const c = cells(l);
    const rawId = (c[iId] || '').replace(/`/g, '').trim();
    if (!rawId) return [];
    const api = apiById ? apiById.get(rawId) : null;
    if (apiById && !api) return []; // not callable per /v1/models
    const input = price(c[iIn]);
    const output = price(c[iOut]);
    if (input === null && output === null) return [];
    const resolved = resolveCatalogId(rawId);
    return [{
      id: resolved,
      name: c[iName] || rawId,
      org: orgForOffering(rawId, resolved),
      provider: 'alchemy',
      quantization: null,
      discount: 0,
      context_length: num(api?.max_context) ?? int(c[iCtx]),
      max_completion_tokens: num(api?.max_output) ?? int(c[iMax]),
      input_modalities: iMods >= 0 && c[iMods]
        ? c[iMods].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
        : null,
      pricing: {
        input,
        output,
        cache_read: price(c[iCached]),
        cache_write: null, // not sold
      },
    }];
  });
}

// ── Sarvam AI (Token Factory) ────────────────────────────────────────────────

export const SARVAM_PRICING_URL = 'https://www.sarvam.ai/api-pricing';
export const SARVAM_MODELS_URL = 'https://api.sarvam.ai/v2/models';

// Sarvam's catalog ids drop the separators other hosts use (glm5.3, gemma4,
// deepseekv4.1-flash-1017); map them onto the existing canonical rows.
const SARVAM_MODEL_IDS = {
  'sarvam-105b': { id: 'sarvam-105b', org: 'sarvam' },
  'sarvam-105b-conversations': { id: 'sarvam-105b-conversations', org: 'sarvam' },
  'glm5.3': { id: 'glm-5.3', org: 'z-ai' },
  'glm5.3-flash': { id: 'glm-5.3-flash', org: 'z-ai' },
  'gemma4': { id: 'gemma-4-31b-it', org: 'google' },
  'deepseekv4.1-flash-1017': { id: 'deepseek-v4.1-flash-1017', org: 'deepseek' },
};

/**
 * Sarvam AI Token Factory. LLM prices are published only on
 * SARVAM_PRICING_URL, as schema.org JSON-LD Offers ("LLM, <name>") in INR per
 * 1M input / cached input / output tokens. The public GET /v2/models catalog
 * (no key) has ids, display names and context but no prices; the pricing page
 * names omit the size the catalog carries ("Gemma 4" vs "Gemma 4 31B"), so a
 * trailing size token is tolerated when joining. Prices are converted to USD
 * with `usdPerInr`. Provisioned-throughput models are not pay-as-you-go and
 * are skipped.
 *
 * Throws when the JSON-LD LLM offers or the catalog are missing so a page
 * redesign surfaces as a parse failure, not an outage.
 */
export function parseSarvam({ html, catalog, usdPerInr } = {}) {
  if (!(usdPerInr > 0)) throw new Error('Sarvam: missing INR→USD rate');
  const apiModels = Array.isArray(catalog?.data) ? catalog.data : null;
  if (!apiModels) throw new Error('Sarvam: /v2/models catalog missing');

  const offers = [];
  const walk = (n) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== 'object') return;
    const service = n.itemOffered?.name;
    if (n['@type'] === 'Offer' && typeof service === 'string' && /^LLM,\s*/.test(service)) {
      offers.push({ name: service.replace(/^LLM,\s*/, '').trim(), specs: n.priceSpecification });
    }
    Object.values(n).forEach(walk);
  };
  const scripts = String(html || '').matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g);
  for (const [, body] of scripts) {
    try { walk(JSON.parse(body)); } catch { /* unrelated or malformed block */ }
  }
  if (!offers.length) throw new Error('Sarvam pricing: no "LLM" JSON-LD offers found');

  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim();
  const findModel = (name) => {
    const n = norm(name);
    return apiModels.find((m) => norm(m.display_name) === n)
      || apiModels.find((m) => {
        const d = norm(m.display_name);
        return d.startsWith(`${n} `) && /^\d+(\.\d+)?b$/.test(d.slice(n.length + 1));
      });
  };
  const usd = (specs, label) => {
    const s = (Array.isArray(specs) ? specs : []).find((p) => norm(p?.name) === label);
    if (!s) return null;
    if (s.priceCurrency !== 'INR' || num(s.referenceQuantity?.value) !== 1_000_000) {
      throw new Error(`Sarvam pricing: unexpected unit for "${label}" (${s.priceCurrency}/${s.referenceQuantity?.value})`);
    }
    const v = num(s.price);
    return v === null ? null : cleanPerM(v * usdPerInr);
  };

  return offers.flatMap(({ name, specs }) => {
    const api = findModel(name);
    if (!api || api.type !== 'chat' || api.access === 'provisioned') return [];
    const mapped = SARVAM_MODEL_IDS[api.id];
    const id = mapped?.id ?? resolveCatalogId(api.id);
    return [{
      id,
      name: api.display_name || name,
      org: mapped?.org ?? (api.owned_by === 'sarvam' ? 'sarvam' : orgForOffering(api.id, id)),
      provider: 'sarvam',
      quantization: null,
      discount: 0,
      context_length: num(api.context_length),
      max_completion_tokens: num(api.max_output_tokens),
      input_modalities: api.supports_image_input ? ['text', 'image'] : ['text'],
      pricing: {
        input: usd(specs, 'input tokens'),
        output: usd(specs, 'output tokens'),
        cache_read: usd(specs, 'cached input tokens'),
        cache_write: null, // not sold
      },
    }];
  });
}

// ── Concentrate AI (aggregator catalog) ──────────────────────────────────────
//
// https://api.concentrate.ai/v1/models/ is public and keyless. Each model lists
// per-host tariffs: one unconditional base entry, optional service-tier entries
// (`priority`/`flex`/`fast`), and long-context entries (`input_gte`). Prices are
// {price:{USD}, units}, converted to $/M here. TokenWatch never emits a row for
// a (model, host) pair another tier already prices, never for a quantized row,
// and never for a model it cannot resolve to a canonical catalog id.

export const CONCENTRATE_MODELS_URL = 'https://api.concentrate.ai/v1/models/';

/** Concentrate host slug → TokenWatch provider slug. Unknown slugs pass through. */
export const CONCENTRATE_PROVIDER_MAP = {
  bedrock: 'amazon',
  vertex: 'google',
  'ai-studio': 'google',
  zai: 'z-ai',
  'azure-fw': 'azure-fw',
  typesafe: 'typesafe',
  bluelobster: 'bluelobster',
};

/** Hosts TokenWatch has no other source for, so their rows need a display name. */
export const CONCENTRATE_PROVIDER_DISPLAY = {
  'azure-fw': 'Azure (Fireworks)',
  typesafe: 'Typesafe',
  bluelobster: 'Blue Lobster',
};

/** Concentrate's own hosted models are outside the pay-as-you-go host catalog. */
const CONCENTRATE_SKIP_PROVIDER = 'concentrate';

/** Relative price difference above which a shared pair counts as a drift. */
export const CONCENTRATE_PRICE_TOLERANCE = 0.01;

/**
 * Curated models TokenWatch does not carry, picked by Yash on 2026-11-02.
 * A slug named here is ingested from Concentrate's own model data (author,
 * display name, context) even when no other tier prices it; every unmatched
 * model NOT named here still stays out of the catalog. The allow-list does not
 * bypass a guard: an allow-listed model that matches a carried row is treated
 * exactly like any other model, and its provider entries face the stricter
 * zero-output guard in `parseConcentrate` (a $0 output tariff is a missing
 * price, not a free one).
 */
export const CONCENTRATE_CURATED_SLUGS = new Set([
  'jev-1.13.0',
  'jev-1.14.0',
  'clef',
  'clef-flash',
  'mercury-decide',
  'elephant-1',
  'mammoth-1',
  'kimi-k3-1-pro-highspeed',
  'nemotron-lightning-3.5-30b',
  'deepseek-v4-1-fast',
]);

/** `{price:{USD}, units}` → $/M. Missing or non-positive → null (never free). */
function concentratePrice(node) {
  const usd = num(node?.price?.USD);
  const units = num(node?.units);
  if (usd === null || units === null || units <= 0 || usd <= 0) return null;
  return Math.round((usd / units) * 1e6 * 1e6) / 1e6;
}

/** Token tariffs of one pricing entry. The 5-minute write matches TokenWatch's
 *  Anthropic cache-write convention; the 1-hour write is deliberately ignored. */
function concentrateTokenPrices(tokens) {
  const t = tokens || {};
  const write = t.cache?.write || {};
  const writeNode = write.cache_write_tokens ?? write.ephemeral_5m_input_tokens;
  return {
    input: concentratePrice(t.input),
    output: concentratePrice(t.output),
    cache_read: concentratePrice(t.cache?.read),
    cache_write: concentratePrice(writeNode),
  };
}

function concentrateBaseEntry(host) {
  const entries = Array.isArray(host?.pricing) ? host.pricing : [];
  return entries.find((entry) => {
    const c = entry?.condition || {};
    return c.service_tier == null && c.input_gte == null && c.date_gte == null && c.schedule == null
      && c.region == null;
  }) || null;
}

/** Base input/output of a host, for reporting duplicate-host price gaps. */
function concentrateBasePrices(host) {
  const prices = concentrateTokenPrices(concentrateBaseEntry(host)?.tokens);
  return { input: prices.input, output: prices.output };
}

/** A host that prices input but lists output at $0 has published no output
 *  tariff (Concentrate's live entries for jev, clef, mercury-decide, elephant-1
 *  and mammoth-1), so the pair cannot be priced at all. */
function concentrateZeroOutput(entry) {
  const tokens = entry?.tokens || {};
  const input = num(tokens.input?.price?.USD);
  return num(tokens.output?.price?.USD) === 0 && input !== null && input > 0;
}

function concentrateGap(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  if (a === b) return 0;
  const scale = Math.max(Math.abs(a), Math.abs(b));
  return scale === 0 ? 0 : Math.abs(a - b) / scale;
}

/** Anatomize a duplicate host spelling for the skip report. */
function concentrateHostMismatch(kept, other) {
  const k = concentrateBasePrices(kept.host);
  const o = concentrateBasePrices(other.host);
  const gaps = [concentrateGap(k.input, o.input), concentrateGap(k.output, o.output)]
    .filter((gap) => gap !== null);
  if (!gaps.length || Math.max(...gaps) <= CONCENTRATE_PRICE_TOLERANCE) return '';
  const fmt = (v) => (v === null ? '—' : `$${v}`);
  return `; base prices differ (${other.hostSlug} ${fmt(o.input)}/${fmt(o.output)} vs ${kept.hostSlug} ${fmt(k.input)}/${fmt(k.output)})`;
}

/**
 * Concentrate `/v1/models/` → one offering per (model, host, service tier).
 * Long-context entries become `context_price_tiers` on the base or matching
 * tier offering; time-boxed promos, unknown tiers and unpriced pairs are
 * reported in `skipped` instead of becoming rows.
 * @returns {{offerings: Array<object>, skipped: Array<{slug: string,
 *   provider: string|null, reason: string, detail?: string}>}}
 */
export function parseConcentrate(data) {
  const models = Array.isArray(data?.data) ? data.data : [];
  const offerings = [];
  const skipped = [];
  for (const m of models) {
    const slug = typeof m?.slug === 'string' ? m.slug.trim() : '';
    if (!slug) continue;
    const name = typeof m.name === 'string' && m.name ? m.name : slug;
    const aliases = Array.isArray(m.aliases) ? m.aliases.filter((a) => typeof a === 'string' && a) : [];
    const authorSlug = typeof m.author?.slug === 'string' ? m.author.slug : null;
    const maxPrompt = num(m.max_input_tokens) || null;
    const providers = m.providers && typeof m.providers === 'object' ? m.providers : {};

    // Two host spellings can map to one TokenWatch provider (vertex + ai-studio
    // → google). Keep ai-studio, report the other as a duplicate host.
    const grouped = new Map();
    for (const [hostSlug, host] of Object.entries(providers)) {
      if (!host || typeof host !== 'object' || hostSlug === CONCENTRATE_SKIP_PROVIDER) continue;
      const provider = CONCENTRATE_PROVIDER_MAP[hostSlug] || hostSlug;
      if (!grouped.has(provider)) grouped.set(provider, []);
      grouped.get(provider).push({ hostSlug, host });
    }

    for (const [provider, hosts] of grouped) {
      const chosen = hosts.find((h) => h.hostSlug === 'ai-studio') || hosts[0];
      for (const other of hosts) {
        if (other === chosen) continue;
        skipped.push({
          slug,
          provider,
          reason: 'duplicate-host',
          detail: `${other.hostSlug} (kept ${chosen.hostSlug})${concentrateHostMismatch(chosen, other)}`,
        });
      }
      const entries = Array.isArray(chosen.host.pricing) ? chosen.host.pricing : [];
      const baseEntry = concentrateBaseEntry(chosen.host);
      if (!baseEntry) {
        skipped.push({ slug, provider, reason: 'no-base-price' });
        continue;
      }

      const makeOffering = (entry, variant) => ({
        slug,
        aliases: aliases.slice(),
        name,
        authorSlug,
        concentrateProvider: chosen.hostSlug,
        provider,
        variant,
        pricing: concentrateTokenPrices(entry.tokens),
        context_price_tiers: null,
        context_length: num(chosen.host.context_window) || null,
        max_prompt_tokens: maxPrompt,
        max_completion_tokens: num(chosen.host.max_output_tokens) || null,
        zdr: typeof chosen.host.zdr === 'boolean' ? chosen.host.zdr : null,
      });

      const base = makeOffering(baseEntry, null);
      const priced = [{ offering: base, entry: baseEntry }];
      const tiers = new Map();
      // Concentrate lists EU/US data-residency surcharges (~10%) beside each
      // global row; TokenWatch prices the global rate, so regional rows are
      // reported once per host and never priced or bucketed as context tiers.
      const regions = [...new Set(entries.map((e) => e?.condition?.region).filter((r) => r != null))];
      if (regions.length) {
        skipped.push({ slug, provider, reason: 'regional-price', detail: regions.map(String).sort().join(', ') });
      }
      for (const entry of entries) {
        if (entry === baseEntry) continue;
        const condition = entry?.condition || {};
        if (condition.region != null) continue;
        if (condition.date_gte != null || condition.schedule != null) {
          skipped.push({
            slug,
            provider,
            reason: 'promo-condition',
            detail: condition.description || (condition.schedule ? 'scheduled rate' : 'dated rate'),
          });
          continue;
        }
        if (condition.input_gte != null) continue;
        if (!condition.service_tier) continue;
        const tier = String(condition.service_tier).toLowerCase();
        if (!SERVICE_TIERS.includes(tier)) {
          skipped.push({ slug, provider, reason: 'unknown-tier', detail: tier });
          continue;
        }
        if (tiers.has(tier)) {
          skipped.push({ slug, provider, reason: 'duplicate-tier', detail: tier });
          continue;
        }
        const offering = makeOffering(entry, tier);
        tiers.set(tier, offering);
        priced.push({ offering, entry });
      }

      const tierRows = new Map([[null, []]]);
      for (const tier of tiers.keys()) tierRows.set(tier, []);
      for (const entry of entries) {
        const condition = entry?.condition || {};
        if (condition.input_gte == null) continue;
        if (condition.region != null) continue;
        if (condition.date_gte != null || condition.schedule != null) continue;
        const variant = condition.service_tier ? String(condition.service_tier).toLowerCase() : null;
        const targetRows = variant === null ? tierRows.get(null) : tierRows.get(variant);
        if (!targetRows) {
          skipped.push({ slug, provider, reason: 'orphan-context-tier', detail: condition.service_tier });
          continue;
        }
        const prices = concentrateTokenPrices(entry.tokens);
        if (prices.input === null && prices.output === null) continue;
        const aboveTokens = Math.max(0, Math.round(num(condition.input_gte)) - 1);
        // Tiers must strictly ascend (the published data contract); keep the first.
        if (targetRows.some((row) => row.above_tokens === aboveTokens)) {
          skipped.push({ slug, provider, reason: 'duplicate-context-tier', detail: `${condition.service_tier ?? 'base'} @ ${aboveTokens + 1}` });
          continue;
        }
        targetRows.push({ above_tokens: aboveTokens, ...prices });
      }

      for (const { offering, entry } of priced) {
        const rows = tierRows.get(offering.variant).sort((a, b) => a.above_tokens - b.above_tokens);
        offering.context_price_tiers = rows.length ? rows : null;
        const variantDetail = offering.variant ? `:${offering.variant}` : '';
        if (CONCENTRATE_CURATED_SLUGS.has(slug) && concentrateZeroOutput(entry)) {
          skipped.push({
            slug,
            provider,
            reason: 'zero-output',
            detail: `output $0 against input $${offering.pricing.input}${variantDetail ? ` (${variantDetail})` : ''}`,
          });
          continue;
        }
        if ((offering.pricing.input ?? 0) <= 0 && (offering.pricing.output ?? 0) <= 0) {
          skipped.push({
            slug,
            provider,
            reason: 'no-price',
            ...(variantDetail ? { detail: variantDetail } : {}),
          });
          continue;
        }
        offerings.push(offering);
      }
    }
  }
  return { offerings, skipped };
}

/** Loose model key for cross-source matching: lowercase, '.' → '-'. */
function concentrateLooseId(value) {
  return canonicalId(String(value)).replace(/\./g, '-');
}

/** Higher is better: an id with a namespace beats a bare one, and a row of the
 *  same provider beats another host's row. */
function concentrateIdScore(entry, provider) {
  return (entry.row.id.includes('/') ? 2 : 0) + (entry.provider === provider ? 1 : 0);
}

/** The house row shape for a new Concentrate row. */
function concentrateRow(id, name, org, offering) {
  return {
    id,
    name,
    org: org || null,
    provider: offering.provider,
    ...(CONCENTRATE_PROVIDER_DISPLAY[offering.provider]
      ? { provider_display: CONCENTRATE_PROVIDER_DISPLAY[offering.provider] }
      : {}),
    quantization: null,
    discount: 0,
    context_length: offering.context_length ?? null,
    max_completion_tokens: offering.max_completion_tokens ?? null,
    max_prompt_tokens: offering.max_prompt_tokens ?? null,
    pricing: { ...offering.pricing },
    context_price_tiers: offering.context_price_tiers ?? null,
    ...(offering.zdr === true ? { zdr: true } : {}),
  };
}

/**
 * Map Concentrate offerings onto the rows the other tiers already collected.
 * Emits a row only for a (model, provider) pair no other tier prices, and only
 * when the model resolves to a quant-free canonical id with no quantized or
 * quant-suffixed sibling at that provider. A model no tier carries is still
 * ingested when its slug is on the curated allow-list (CONCENTRATE_CURATED_SLUGS),
 * built from Concentrate's own author, display name and context. Covered pairs
 * come back in `shared` for the fill-only join and drift report.
 * @returns {{rows: Array<object>, shared: Array<{row: object, offering: object}>,
 *   skipped: Array<object>, unmatchedModels: Array<object>,
 *   curated: Array<{slug: string, provider: string, id: string, pricing: object}>}}
 */
export function reconcileConcentrate(offerings, existingRows) {
  const rows = [];
  const shared = [];
  const skipped = [];
  const unmatchedModels = [];
  const curated = [];
  const existing = Array.isArray(existingRows) ? existingRows.filter((r) => r && typeof r.id === 'string') : [];
  const index = existing.map((row) => {
    const quantFree = orgLookupKey(row.id);
    return {
      row,
      canonical: canonicalId(row.id),
      quantFree,
      loose: concentrateLooseId(quantFree),
      provider: normalizeProvider(row.provider),
    };
  });
  const byDedupKey = new Map();
  for (const row of existing) {
    const key = dedupKey(row);
    if (!byDedupKey.has(key)) byDedupKey.set(key, row);
  }

  const models = new Map();
  for (const offering of Array.isArray(offerings) ? offerings : []) {
    if (!offering || typeof offering.slug !== 'string') continue;
    if (!models.has(offering.slug)) models.set(offering.slug, []);
    models.get(offering.slug).push(offering);
  }

  const emitted = new Set();
  for (const [slug, modelOfferings] of models) {
    const first = modelOfferings[0];
    const candidateCanon = new Set([slug, ...(first.aliases || [])].map((c) => canonicalId(String(c))));
    const candidateLoose = new Set([...candidateCanon].map((c) => concentrateLooseId(c)));
    const matched = index.filter((e) => candidateCanon.has(e.quantFree) || candidateLoose.has(e.loose));
    const resolved = [...new Set(matched.map((e) => e.quantFree))];
    if (resolved.length > 1) {
      skipped.push({ slug, provider: null, reason: 'ambiguous-model', detail: resolved.join(', ') });
      continue;
    }
    if (resolved.length === 0) {
      if (!CONCENTRATE_CURATED_SLUGS.has(slug)) {
        unmatchedModels.push({ slug, name: first.name, author: first.authorSlug });
        continue;
      }
      // Curated model: no carried row owns an id for it, so the id comes from
      // Concentrate's own author and slug, and the pair still faces the
      // dedup-key guards below.
      const baseId = first.authorSlug ? `${first.authorSlug}/${slug}` : slug;
      for (const offering of modelOfferings) {
        const id = offering.variant ? `${baseId}:${offering.variant}` : baseId;
        const key = dedupKey({ id, provider: offering.provider });
        const covered = byDedupKey.get(key);
        if (covered) {
          shared.push({ row: covered, offering });
          continue;
        }
        if (emitted.has(key)) {
          skipped.push({ slug, provider: offering.provider, reason: 'duplicate-row', detail: id });
          continue;
        }
        emitted.add(key);
        rows.push(concentrateRow(id, first.name, first.authorSlug, offering));
        curated.push({ slug, provider: offering.provider, id, pricing: { ...offering.pricing } });
      }
      continue;
    }
    const canonical = resolved[0];
    const plainIds = matched.filter((e) => e.canonical === canonical && deliveryVariant(e.row.id) === null);
    if (plainIds.length === 0) {
      skipped.push({
        slug,
        provider: null,
        reason: 'quant-only',
        detail: [...new Set(matched.map((e) => e.row.id))].slice(0, 5).join(', '),
      });
      continue;
    }

    for (const offering of modelOfferings) {
      const provider = normalizeProvider(offering.provider);
      const guard = index.filter((e) => e.provider === provider && e.quantFree === canonical);
      const quantRows = guard.filter((e) => (e.row.quantization != null && e.row.quantization !== 'unknown')
        || e.canonical !== canonical);
      if (quantRows.length) {
        skipped.push({
          slug,
          provider: offering.provider,
          reason: 'quant-variant',
          detail: quantRows.map((e) => `${e.row.id}${e.row.quantization && e.row.quantization !== 'unknown' ? ` (${e.row.quantization})` : ''}`).join(', '),
        });
        continue;
      }

      const source = plainIds
        .slice()
        .sort((a, b) => concentrateIdScore(b, provider) - concentrateIdScore(a, provider))[0];
      const id = offering.variant ? `${source.row.id}:${offering.variant}` : source.row.id;
      const key = dedupKey({ id, provider: offering.provider });
      const covered = byDedupKey.get(key);
      if (covered) {
        shared.push({ row: covered, offering });
        continue;
      }
      if (emitted.has(key)) {
        skipped.push({ slug, provider: offering.provider, reason: 'duplicate-row', detail: id });
        continue;
      }
      emitted.add(key);
      rows.push(concentrateRow(id, source.row.name || offering.name, source.row.org || offering.authorSlug, offering));
    }
  }
  return { rows, shared, skipped, unmatchedModels, curated };
}

/**
 * Step-summary section for the curated picks (Yash, 2026-11-02): one line per
 * pick stating the row it created, the pairs the zero-output guard held back,
 * or why it produced no row at all.
 * @param {{landed?: Array<{slug: string, provider: string, id: string, pricing: object}>,
 *   skipped?: Array<{slug: string, provider: string|null, reason: string, detail?: string}>,
 *   catalogSlugs?: Set<string>}} params
 * @returns {string[]} markdown lines (empty when no curated pick is in play)
 */
export function concentrateCuratedSection({ landed = [], skipped = [], catalogSlugs = new Set() } = {}) {
  const landedBySlug = new Map();
  for (const pick of landed) {
    if (!landedBySlug.has(pick.slug)) landedBySlug.set(pick.slug, []);
    landedBySlug.get(pick.slug).push(pick);
  }
  const skipsBySlug = new Map();
  for (const skip of skipped) {
    if (!CONCENTRATE_CURATED_SLUGS.has(skip.slug)) continue;
    if (!skipsBySlug.has(skip.slug)) skipsBySlug.set(skip.slug, []);
    skipsBySlug.get(skip.slug).push(skip);
  }
  if (!landedBySlug.size && !skipsBySlug.size) return [];
  const money = (v) => (Number.isFinite(v) ? `$${Number(v.toPrecision(4))}` : '—');
  const landedRows = landed.length;
  const lines = [
    `**Curated picks (Yash, 2026-11-02):** ${landedBySlug.size} of ${CONCENTRATE_CURATED_SLUGS.size} landed as new rows `
      + `(${landedRows} row${landedRows === 1 ? '' : 's'}).`,
    '',
  ];
  for (const slug of CONCENTRATE_CURATED_SLUGS) {
    const picks = landedBySlug.get(slug) || [];
    if (picks.length) {
      lines.push(`- \`${slug}\` → ${picks.map((p) => `\`${p.id}\` @${p.provider} (${money(p.pricing.input)} / ${money(p.pricing.output)})`).join(', ')}`);
      continue;
    }
    const held = skipsBySlug.get(slug) || [];
    if (held.length) {
      lines.push(`- \`${slug}\` — no row: ${held.map((s) => `${s.provider} (${s.reason}${s.detail ? `: ${s.detail}` : ''})`).join('; ')}`);
      continue;
    }
    lines.push(`- \`${slug}\` — ${catalogSlugs.has(slug) ? 'already priced by another tier' : 'not in the catalog'}`);
  }
  return lines;
}

/**
 * Join the shared (model, provider) pairs back onto the rows another tier owns.
 * Fills ONLY null context fields — never a price, never `zdr` — and reports the
 * price, context-length and ZDR disagreements. Rows carrying a promo discount
 * are excluded from the price comparison (counted as `promo`).
 * @returns {{filled: {context_length: number, max_prompt_tokens: number,
 *   max_completion_tokens: number}, drift: object}}
 */
export function concentrateJoin(shared) {
  const filled = { context_length: 0, max_prompt_tokens: 0, max_completion_tokens: 0 };
  const drift = {
    total: 0,
    compared: 0,
    agreeing: 0,
    mismatch: 0,
    promo: 0,
    rows: [],
    context_length: [],
    zdr: {
      twOnly: { count: 0, examples: [] },
      concentrateOnly: { count: 0, examples: [] },
    },
  };
  for (const pair of Array.isArray(shared) ? shared : []) {
    const row = pair?.row;
    const offering = pair?.offering;
    if (!row || !offering) continue;
    drift.total++;
    const twContext = row.context_length;
    for (const field of ['context_length', 'max_prompt_tokens', 'max_completion_tokens']) {
      if (row[field] == null && offering[field] != null) {
        row[field] = offering[field];
        filled[field]++;
      }
    }
    if (twContext != null && offering.context_length != null && twContext !== offering.context_length) {
      drift.context_length.push({ id: row.id, provider: row.provider, tw: twContext, concentrate: offering.context_length });
    }
    if (offering.zdr === true && row.zdr !== true) {
      drift.zdr.concentrateOnly.count++;
      drift.zdr.concentrateOnly.examples.push({ id: row.id, provider: row.provider });
    }
    if (row.zdr === true && offering.zdr === false) {
      drift.zdr.twOnly.count++;
      drift.zdr.twOnly.examples.push({ id: row.id, provider: row.provider });
    }
    if (Number.isFinite(row.discount) && row.discount > 0) {
      drift.promo++;
      continue;
    }
    const tw = row.pricing || {};
    const concentrate = offering.pricing || {};
    const fields = ['input', 'output'];
    if (Number.isFinite(tw.cache_read) && Number.isFinite(concentrate.cache_read)) fields.push('cache_read');
    const gaps = fields
      .filter((f) => Number.isFinite(tw[f]) && Number.isFinite(concentrate[f]))
      .map((f) => ({ field: f, gap: concentrateGap(tw[f], concentrate[f]) }))
      .filter((g) => g.gap !== null);
    if (!gaps.length) continue;
    drift.compared++;
    const worst = gaps.reduce((a, b) => (b.gap > a.gap ? b : a));
    if (worst.gap <= CONCENTRATE_PRICE_TOLERANCE) {
      drift.agreeing++;
      continue;
    }
    drift.mismatch++;
    drift.rows.push({
      id: row.id,
      provider: row.provider,
      field: worst.field,
      gap: worst.gap,
      tw: { input: tw.input ?? null, output: tw.output ?? null, cache_read: tw.cache_read ?? null },
      concentrate: {
        input: concentrate.input ?? null,
        output: concentrate.output ?? null,
        cache_read: concentrate.cache_read ?? null,
      },
    });
  }
  drift.rows.sort((a, b) => {
    if (a.gap !== b.gap) return a.gap > b.gap ? -1 : 1;
    return String(a.id).localeCompare(String(b.id));
  });
  return { filled, drift };
}

// ── Markdown pipe-table & fail-closed snapshot helpers (Fireworks, Together, Hyperbolic, Bloodrunner) ──

function parseMdSection(md, headingRe) {
  const lines = String(md || '').split(/\r?\n/);
  const start = lines.findIndex((l) => headingRe.test(l.trim()));
  if (start === -1) return null;
  const headingMatch = lines[start].trim().match(/^(#+)\s+/);
  const level = headingMatch ? headingMatch[1].length : 2;
  const body = [];
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].trim().match(/^(#+)\s+/);
    if (m && m[1].length <= level) break;
    body.push(lines[i]);
  }
  return body.join('\n');
}

function parseMdPipeTable(text) {
  if (!text) return [];
  const lines = String(text).split(/\r?\n/);
  const rows = [];
  let headers = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('|')) {
      if (headers) break;
      continue;
    }
    const cells = line
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((c) => c.trim().replace(/\\\$/g, '$'));
    if (!headers) {
      const next = (lines[i + 1] || '').trim();
      if (/^\|[\s:-]+(?:\|[\s:-]+)*\|?$/.test(next)) {
        headers = cells.map((h) => h.toLowerCase());
        i++; // skip separator
      }
      continue;
    }
    if (cells.length >= headers.length) {
      const obj = {};
      headers.forEach((h, idx) => { obj[h] = cells[idx] ?? ''; });
      rows.push(obj);
    }
  }
  return rows;
}

function parseDollarRate(cell) {
  const s = String(cell || '').trim();
  if (!s || /^[-—–]+$/.test(s) || /^free$/i.test(s) || /^contact/i.test(s)) return null;
  const m = s.match(/^\$?\s*([0-9]+(?:\.[0-9]+)?)$/);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) && v >= 0 ? Math.round(v * 1e6) / 1e6 : null;
}

function parseIntTokens(cell) {
  const s = String(cell || '').trim().replace(/,/g, '');
  if (!s || /^[-—–]+$/.test(s)) return null;
  const m = s.match(/^([0-9]+)$/);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) && v > 0 ? v : null;
}

function validateSnapshotCommon(snapshot, previous, { name, minRows, maxRowDrop }) {
  if (!snapshot || typeof snapshot !== 'object') return `${name}: snapshot is not an object`;
  if (!Array.isArray(snapshot.models)) return `${name}: snapshot.models is not an array`;
  if (snapshot.models.length < minRows) {
    return `${name}: expected at least ${minRows} rows, got ${snapshot.models.length}`;
  }
  const seenIds = new Set();
  for (const row of snapshot.models) {
    if (!row || typeof row.id !== 'string' || !row.id.trim()) return `${name}: row with empty id`;
    if (seenIds.has(row.id)) return `${name}: duplicate id ${row.id}`;
    seenIds.add(row.id);
    const input = row.pricing ? row.pricing.input : row.input;
    const output = row.pricing ? row.pricing.output : row.output;
    if (!(typeof input === 'number' && Number.isFinite(input) && input > 0)) {
      return `${name}: non-positive input for ${row.id}`;
    }
    if (!(typeof output === 'number' && Number.isFinite(output) && output > 0)) {
      return `${name}: non-positive output for ${row.id}`;
    }
    const cacheRead = row.pricing ? row.pricing.cache_read : row.cache_read;
    if (cacheRead !== null && cacheRead !== undefined && !(typeof cacheRead === 'number' && Number.isFinite(cacheRead) && cacheRead >= 0)) {
      return `${name}: invalid cache_read for ${row.id}`;
    }
    const cacheWrite = row.pricing ? row.pricing.cache_write : row.cache_write;
    if (cacheWrite !== null && cacheWrite !== undefined && !(typeof cacheWrite === 'number' && Number.isFinite(cacheWrite) && cacheWrite >= 0)) {
      return `${name}: invalid cache_write for ${row.id}`;
    }
  }
  if (previous && Array.isArray(previous.models) && previous.models.length >= minRows) {
    const drop = (previous.models.length - snapshot.models.length) / previous.models.length;
    if (drop > maxRowDrop) {
      return `${name}: row count dropped ${Math.round(drop * 100)}% (${previous.models.length} -> ${snapshot.models.length})`;
    }
  }
  return null;
}

function isSnapshotFresh(snapshot, ttlMs, nowMs = Date.now()) {
  if (!snapshot?.fetched_at) return false;
  const ts = Date.parse(snapshot.fetched_at);
  return Number.isFinite(ts) && nowMs - ts >= 0 && nowMs - ts < ttlMs;
}

// ── Cerebras (public keyless JSON: https://api.cerebras.ai/public/v1/models) ──

export function parseCerebras(data) {
  if (!Array.isArray(data?.data)) throw new Error('Cerebras public catalog must contain a data array');
  return data.data.flatMap((m) => {
    if (!m || typeof m.id !== 'string' || !m.id.trim() || m.deprecated === true) return [];
    const rawInput = perTokToPerM(m.pricing?.prompt);
    const rawOutput = perTokToPerM(m.pricing?.completion);
    const input = rawInput !== null ? Math.round(rawInput * 1e6) / 1e6 : null;
    const output = rawOutput !== null ? Math.round(rawOutput * 1e6) / 1e6 : null;
    if (!(input > 0) || !(output > 0)) return [];
    const caps = m.capabilities && typeof m.capabilities === 'object' ? m.capabilities : {};
    const paramFlags = m.supported_parameters && typeof m.supported_parameters === 'object' ? m.supported_parameters : {};
    const params = Object.entries(paramFlags).filter(([, v]) => v === true).map(([k]) => k);
    if (caps.tools || caps.function_calling) params.push('tools');
    if (caps.tool_choice) params.push('tool_choice');
    if (caps.structured_outputs) params.push('structured_outputs');
    if (caps.response_format || caps.json_mode) params.push('response_format');
    if (caps.reasoning) params.push('reasoning');
    const uniqueParams = [...new Set(params)];
    // Normalize `qwen-3.8-27b` -> `qwen/qwen3.8-27b` via hugging_face_id when it
    // preserves the exact model family so dedup aligns with OpenRouter's Cerebras rows.
    const hfId = typeof m.hugging_face_id === 'string' && m.hugging_face_id.includes('/') ? m.hugging_face_id : null;
    const org = (hfId ? orgFromId(hfId) : null) || orgFromBareModelId(m.id);
    const id = hfId ? hfId.toLowerCase() : m.id;
    return [{
      id,
      name: m.name || m.id,
      provider: 'cerebras',
      org: org || undefined,
      quantization: typeof m.quantization === 'string' && m.quantization.trim() ? m.quantization.trim() : null,
      discount: 0,
      context_length: m.limits?.max_context_length ?? m.context_length ?? null,
      max_completion_tokens: m.limits?.max_completion_tokens ?? m.max_output_length ?? null,
      supported_parameters: uniqueParams.length > 0 ? uniqueParams : null,
      supports_tool_choice: typeof caps.tool_choice === 'boolean' ? caps.tool_choice : null,
      pricing: {
        input,
        output,
        cache_read: null,
        cache_write: null,
      },
    }];
  });
}

// ── Fireworks (official Markdown docs: https://docs.fireworks.ai/serverless/pricing.md) ──

export const FIREWORKS_PRICING_URL = 'https://docs.fireworks.ai/serverless/pricing.md';
export const FIREWORKS_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
const FIREWORKS_MIN_ROWS = 20;
const FIREWORKS_MAX_ROW_DROP = 0.25;

function parseFireworksTriple(cell) {
  const s = String(cell || '').trim();
  if (!s || /^[-—–]+$/.test(s)) return null;
  const parts = s.split('/').map((p) => p.trim());
  if (parts.length !== 3) return null;
  const input = parseDollarRate(parts[0]);
  const cacheRead = parseDollarRate(parts[1]);
  const output = parseDollarRate(parts[2]);
  if (!(input > 0) || !(output > 0)) return null;
  return { input, cache_read: cacheRead, output };
}

// Fireworks doc slugs that spell the same checkpoint differently from OpenRouter.
const FIREWORKS_SLUG_ALIASES = {
  'nemotron-lightning-3.5-30b-a3b': 'nemotron-3.5-lightning',
};

function normalizeFireworksSlug(slug) {
  // Fireworks slugs encode decimals with `p`: deepseek-v4p1-flash -> deepseek-v4.1-flash,
  // kimi-k3p1-pro -> kimi-k3.1-pro, glm-5p3 -> glm-5.3, qwen3p8-max -> qwen3.8-max.
  const norm = String(slug || '').trim().toLowerCase().replace(/(\d)p(\d)/g, '$1.$2');
  return FIREWORKS_SLUG_ALIASES[norm] || norm;
}

function fireworksInlineVariant(label) {
  const s = String(label || '');
  if (/\bultra-?fast\b/i.test(s)) return 'ultrafast';
  if (/\bfast\b/i.test(s)) return 'fast';
  if (/\bflex\b/i.test(s)) return 'flex';
  if (/\bspot\b/i.test(s)) return 'spot';
  return null;
}

export function parseFireworksMarkdown(md) {
  const section = parseMdSection(md, /^##\s+Text and vision models\b/i);
  if (!section) throw new Error('Fireworks pricing markdown missing "Text and vision models" section');
  const tableRows = parseMdPipeTable(section);
  const out = [];
  const seen = new Set();
  const pushRow = (id, name, triple) => {
    if (!triple || seen.has(id)) return;
    seen.add(id);
    const bareBase = stripDeliveryVariant(id);
    const org = orgFromBareModelId(bareBase) || (/^ember-/i.test(bareBase) ? 'fireworks' : null);
    out.push({
      id,
      name,
      provider: 'fireworks',
      org: org || undefined,
      quantization: quantFromId(bareBase),
      discount: 0,
      context_length: null,
      max_completion_tokens: null,
      pricing: {
        input: triple.input,
        output: triple.output,
        cache_read: triple.cache_read,
        cache_write: null,
      },
    });
  };

  for (const row of tableRows) {
    const modelCell = row.model || '';
    const linkMatch = modelCell.match(/^\[([^\]]+)\]\(([^)]+)\)/);
    if (!linkMatch) continue;
    const label = linkMatch[1].trim();
    const url = linkMatch[2].trim();
    // Skip US-only regional premium rows.
    if (/\(US(?:-only)?\)/i.test(label)) continue;
    const slugMatch = url.match(/\/models\/fireworks\/([^/?#]+)/i);
    if (!slugMatch) continue;
    const baseSlug = normalizeFireworksSlug(slugMatch[1]);
    const inlineTier = fireworksInlineVariant(label);
    const std = parseFireworksTriple(row.standard);
    const prio = parseFireworksTriple(row.priority);
    const spot = parseFireworksTriple(row.spot);

    if (inlineTier) {
      if (std) pushRow(`${baseSlug}:${inlineTier}`, label, std);
    } else {
      if (std) pushRow(baseSlug, label, std);
      if (prio) pushRow(`${baseSlug}:priority`, `${label} (Priority)`, prio);
      if (spot) pushRow(`${baseSlug}:spot`, `${label} (Spot)`, spot);
    }
  }
  return out;
}

export function validateFireworksSnapshot(snapshot, previous = null) {
  return validateSnapshotCommon(snapshot, previous, {
    name: 'Fireworks',
    minRows: FIREWORKS_MIN_ROWS,
    maxRowDrop: FIREWORKS_MAX_ROW_DROP,
  });
}

export function fireworksSnapshotFresh(snapshot, nowMs = Date.now()) {
  return isSnapshotFresh(snapshot, FIREWORKS_SNAPSHOT_TTL_MS, nowMs);
}

// ── Together AI (official Markdown docs: https://docs.together.ai/docs/serverless/models.md) ──

export const TOGETHER_MODELS_URL = 'https://docs.together.ai/docs/serverless/models.md';
export const TOGETHER_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
const TOGETHER_MIN_ROWS = 15;
const TOGETHER_MAX_ROW_DROP = 0.25;

// Together API strings that spell the same model differently from OpenRouter.
const TOGETHER_ID_ALIASES = {
  'meta-models/muse-spark-open-816b-a42b': 'meta/muse-spark-open',
  'elorian-labs/glimpse-1.0': 'elorian/glimpse',
  'nvidia/nvidia-nemotron-3.5-super-vl': 'nvidia/nemotron-3.5-super-vl',
  'ricursive-ai/ripple-65b-preview': 'ricursiveai/ripple-65b-preview',
};

export function parseTogetherMarkdown(md) {
  const chatSec = parseMdSection(md, /^##\s+Chat models\b/i);
  if (!chatSec) throw new Error('Together models markdown missing "Chat models" section');
  const visionSec = parseMdSection(md, /^##\s+Vision models\b/i);
  const rawRows = [
    ...parseMdPipeTable(chatSec),
    ...(visionSec ? parseMdPipeTable(visionSec) : []),
  ];
  const out = [];
  const seen = new Set();
  for (const row of rawRows) {
    const rawId = String(row['api model string'] || '').trim();
    if (!rawId) continue;
    const input = parseDollarRate(row['input pricing (per 1m tokens)']);
    const output = parseDollarRate(row['output pricing (per 1m tokens)']);
    if (!(input > 0) || !(output > 0)) continue;
    const cacheRead = parseDollarRate(row['cached input pricing (per 1m tokens)']);
    // Normalize Together's `-fast` / `-spot` delivery suffixes into canonical `:fast` / `:spot`,
    // and align known spelling variants with OpenRouter so dedup produces zero duplicates.
    const aliased = TOGETHER_ID_ALIASES[rawId.toLowerCase()] || rawId;
    const id = aliased
      .replace(/-fast$/i, ':fast')
      .replace(/-spot$/i, ':spot');
    if (seen.has(id)) continue;
    seen.add(id);
    const quantRaw = String(row.quantization || '').trim();
    const quantization = quantRaw && !/^[-—–]+$/.test(quantRaw) ? quantRaw.toLowerCase() : quantFromId(stripDeliveryVariant(id));
    const params = [];
    if (/^yes$/i.test(String(row['function calling'] || '').trim())) params.push('tools');
    if (/^yes$/i.test(String(row['structured outputs'] || '').trim())) params.push('structured_outputs');
    const org = orgFromId(id) || orgFromBareModelId(stripDeliveryVariant(id));
    out.push({
      id,
      name: String(row['model name'] || rawId).trim(),
      provider: 'together',
      org: org || undefined,
      quantization: quantization || null,
      discount: 0,
      context_length: parseIntTokens(row['context length']),
      max_completion_tokens: null,
      supported_parameters: params.length > 0 ? params : null,
      pricing: {
        input,
        output,
        cache_read: cacheRead,
        cache_write: null,
      },
    });
  }
  return out;
}

export function validateTogetherSnapshot(snapshot, previous = null) {
  return validateSnapshotCommon(snapshot, previous, {
    name: 'Together',
    minRows: TOGETHER_MIN_ROWS,
    maxRowDrop: TOGETHER_MAX_ROW_DROP,
  });
}

export function togetherSnapshotFresh(snapshot, nowMs = Date.now()) {
  return isSnapshotFresh(snapshot, TOGETHER_SNAPSHOT_TTL_MS, nowMs);
}

// ── Hyperbolic (official Markdown docs: https://www.hyperbolic.ai/docs/inference/overview.md) ──

export const HYPERBOLIC_OVERVIEW_URL = 'https://www.hyperbolic.ai/docs/inference/overview.md';
export const HYPERBOLIC_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
const HYPERBOLIC_MIN_ROWS = 5;
const HYPERBOLIC_MAX_ROW_DROP = 0.30;

export function parseHyperbolicMarkdown(md) {
  const availSec = parseMdSection(md, /^##\s+Available models\b/i);
  if (!availSec) throw new Error('Hyperbolic overview markdown missing "Available models" section');
  const priceRows = parseMdPipeTable(availSec);
  const limitsSec = parseMdSection(md, /^###\s+Context and output limits\b/i);
  const limitsMap = new Map();
  if (limitsSec) {
    for (const r of parseMdPipeTable(limitsSec)) {
      const mid = String(r['model id'] || '').replace(/`/g, '').trim();
      if (!mid) continue;
      limitsMap.set(mid, {
        context_length: parseIntTokens(r['context window']),
        max_completion_tokens: parseIntTokens(r['max output']),
      });
    }
  }
  const out = [];
  const seen = new Set();
  for (const row of priceRows) {
    const id = String(row['model id'] || '').replace(/`/g, '').trim();
    if (!id || seen.has(id)) continue;
    const input = parseDollarRate(row.input);
    const output = parseDollarRate(row.output);
    if (!(input > 0) || !(output > 0)) continue;
    seen.add(id);
    const lim = limitsMap.get(id) || {};
    const org = orgFromBareModelId(id);
    out.push({
      id,
      name: id,
      provider: 'hyperbolic',
      org: org || undefined,
      quantization: quantFromId(id),
      discount: 0,
      context_length: lim.context_length ?? null,
      max_completion_tokens: lim.max_completion_tokens ?? null,
      pricing: {
        input,
        output,
        cache_read: parseDollarRate(row['cached input']),
        cache_write: null,
      },
    });
  }
  return out;
}

export function validateHyperbolicSnapshot(snapshot, previous = null) {
  return validateSnapshotCommon(snapshot, previous, {
    name: 'Hyperbolic',
    minRows: HYPERBOLIC_MIN_ROWS,
    maxRowDrop: HYPERBOLIC_MAX_ROW_DROP,
  });
}

export function hyperbolicSnapshotFresh(snapshot, nowMs = Date.now()) {
  return isSnapshotFresh(snapshot, HYPERBOLIC_SNAPSHOT_TTL_MS, nowMs);
}

// ── Bloodrunner human/PR-owned snapshots (data/bloodrunner/*.json, e.g. Baseten) ──

export function validateBloodrunnerSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return 'Bloodrunner snapshot is not an object';
  if (typeof snapshot.provider !== 'string' || !snapshot.provider.trim()) {
    return 'Bloodrunner snapshot missing provider';
  }
  if (typeof snapshot.source_url !== 'string' || !/^https?:\/\//.test(snapshot.source_url)) {
    return `Bloodrunner (${snapshot.provider}): missing valid source_url`;
  }
  return validateSnapshotCommon(snapshot, null, {
    name: `Bloodrunner (${snapshot.provider})`,
    minRows: 1,
    maxRowDrop: 1,
  });
}

export function parseBloodrunnerSnapshot(snapshot) {
  const err = validateBloodrunnerSnapshot(snapshot);
  if (err) throw new Error(err);
  const provider = normalizeProvider(snapshot.provider);
  return snapshot.models.map((m) => {
    const bare = stripDeliveryVariant(m.id);
    const org = m.org || orgFromId(m.id) || orgFromBareModelId(bare);
    return {
      id: m.id,
      name: m.name || m.id,
      provider,
      org: org || undefined,
      quantization: m.quantization ?? quantFromId(bare),
      discount: 0,
      context_length: m.context_length ?? null,
      max_completion_tokens: m.max_completion_tokens ?? null,
      pricing: {
        input: m.input,
        output: m.output,
        cache_read: m.cache_read ?? null,
        cache_write: m.cache_write ?? null,
      },
    };
  });
}
