#!/usr/bin/env node
/**
 * fetch-markdown-snapshots.mjs
 *
 * Daily 24h-TTL fail-closed Markdown snapshot loaders for Fireworks, Together AI,
 * and Hyperbolic, plus the loader for human/PR-owned Bloodrunner snapshots under
 * `data/bloodrunner/*.json` (e.g. Baseten).
 *
 * Durability model (same as fetch-jarvislabs.mjs / fetch-inco.mjs):
 *   - Bot-owned snapshots (`data/fireworks-pricing.json`, `data/together-pricing.json`,
 *     `data/hyperbolic-pricing.json`) are reused without a network call when younger
 *     than 24h, and fall back to the last-good copy on fetch/parse/validation failure.
 *   - Human/PR-owned snapshots (`data/bloodrunner/*.json`) are NEVER written by CI;
 *     they are updated via fail-closed Draft PRs by the 3-day Bloodrunner sweep.
 */

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  parseFireworksMarkdown,
  validateFireworksSnapshot,
  fireworksSnapshotFresh,
  FIREWORKS_PRICING_URL,
  parseTogetherMarkdown,
  validateTogetherSnapshot,
  togetherSnapshotFresh,
  TOGETHER_MODELS_URL,
  parseHyperbolicMarkdown,
  validateHyperbolicSnapshot,
  hyperbolicSnapshotFresh,
  HYPERBOLIC_OVERVIEW_URL,
  parseBloodrunnerSnapshot,
  writeJsonAtomic,
} from './lib.mjs';

export const FIREWORKS_SNAPSHOT_PATH = 'data/fireworks-pricing.json';
export const TOGETHER_SNAPSHOT_PATH = 'data/together-pricing.json';
export const HYPERBOLIC_SNAPSHOT_PATH = 'data/hyperbolic-pricing.json';
export const BLOODRUNNER_SNAPSHOT_DIR = 'data/bloodrunner';

async function readValidatedSnapshot(path, validate) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf-8'));
    const err = validate(parsed, null);
    if (err) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function fetchMarkdownText(url, { fetchImpl = fetch, timeoutMs = 30000 } = {}) {
  const res = await fetchImpl(url, {
    headers: { Accept: 'text/markdown, text/plain;q=0.9, */*;q=0.1' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.text();
}

async function getMarkdownCatalogRows(cfg, {
  snapshotPath = cfg.snapshotPath,
  force = false,
  dryRun = false,
  nowMs = Date.now(),
  fetchImpl = fetch,
} = {}) {
  const previous = await readValidatedSnapshot(snapshotPath, cfg.validate);
  if (!force && previous && cfg.isFresh(previous, nowMs)) {
    return { rows: previous.models, source: 'snapshot', snapshot: previous };
  }
  try {
    const md = await fetchMarkdownText(cfg.url, { fetchImpl });
    const models = cfg.parse(md);
    const snapshot = {
      provider: cfg.provider,
      source_url: cfg.url,
      fetched_at: new Date(nowMs).toISOString(),
      models,
    };
    const err = cfg.validate(snapshot, previous);
    if (err) throw new Error(err);
    if (!dryRun) await writeJsonAtomic(snapshotPath, snapshot);
    return { rows: models, source: 'live', snapshot };
  } catch (err) {
    if (previous) {
      return {
        rows: previous.models,
        source: 'snapshot',
        snapshot: previous,
        warning: `${cfg.name} live refresh failed (${err.message}); using last-good snapshot`,
      };
    }
    throw err;
  }
}

export function getFireworksCatalogRows(opts = {}) {
  return getMarkdownCatalogRows({
    provider: 'fireworks',
    name: 'Fireworks',
    url: FIREWORKS_PRICING_URL,
    snapshotPath: FIREWORKS_SNAPSHOT_PATH,
    parse: parseFireworksMarkdown,
    validate: validateFireworksSnapshot,
    isFresh: fireworksSnapshotFresh,
  }, opts);
}

export function getTogetherCatalogRows(opts = {}) {
  return getMarkdownCatalogRows({
    provider: 'together',
    name: 'Together AI',
    url: TOGETHER_MODELS_URL,
    snapshotPath: TOGETHER_SNAPSHOT_PATH,
    parse: parseTogetherMarkdown,
    validate: validateTogetherSnapshot,
    isFresh: togetherSnapshotFresh,
  }, opts);
}

export function getHyperbolicCatalogRows(opts = {}) {
  return getMarkdownCatalogRows({
    provider: 'hyperbolic',
    name: 'Hyperbolic',
    url: HYPERBOLIC_OVERVIEW_URL,
    snapshotPath: HYPERBOLIC_SNAPSHOT_PATH,
    parse: parseHyperbolicMarkdown,
    validate: validateHyperbolicSnapshot,
    isFresh: hyperbolicSnapshotFresh,
  }, opts);
}

/**
 * Load all human/PR-owned Bloodrunner snapshots from `data/bloodrunner/*.json`.
 * Returns an array of `{ provider, name, rows, source_url, verified_at, error? }`.
 */
export async function loadBloodrunnerSnapshots(dir = BLOODRUNNER_SNAPSHOT_DIR) {
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const files = entries.filter((f) => f.endsWith('.json')).sort();
  const results = [];
  for (const file of files) {
    const fullPath = join(dir, file);
    try {
      const snapshot = JSON.parse(await readFile(fullPath, 'utf-8'));
      const rows = parseBloodrunnerSnapshot(snapshot);
      results.push({
        provider: rows[0]?.provider || snapshot.provider,
        name: snapshot.provider_name || snapshot.provider,
        rows,
        source_url: snapshot.source_url,
        verified_at: snapshot.verified_at || null,
      });
    } catch (err) {
      results.push({
        provider: file.replace(/-pricing\.json$|\.json$/, ''),
        name: file,
        rows: [],
        error: err.message,
      });
    }
  }
  return results;
}
