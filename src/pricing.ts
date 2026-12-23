import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CostSource, PricingSource } from './refs.ts';
export type RateBand = {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
};
export type ContextTier = RateBand & {
    threshold: number;
};
export type ModelPrice = RateBand & {
    tiers?: ContextTier[];
};
export type PriceCatalog = {
    fetchedAt: number;
    providers: Record<string, Record<string, ModelPrice>>;
};
export type ProviderInfo = {
    provider: string;
    canonical: string | null;
    subscription: boolean;
    providerLabel: string;
};
export type TokenUsage = {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cacheWrite1h?: number;
    recordedCost?: number;
};
export type ResolvedRates = {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite5m: number;
    cacheWrite1h: number;
    source: Exclude<CostSource, 'recorded' | 'none'>;
};
export type HostModelDescriptor = {
    provider: string;
    id: string;
    cost?: {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
        tiers?: Array<{
            inputTokensAbove?: number;
            input?: number;
            output?: number;
            cacheRead?: number;
            cacheWrite?: number;
        }>;
    };
};
const MODELS_DEV_URL = 'https://models.dev/api.json';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 12000;
const SUBSCRIPTION_MAP: Record<string, string | null> = {
    'google-ai-ultra': 'google',
    'google-gemini-cli': 'google',
    'openai-codex': 'openai',
    'claude-code': 'anthropic',
    'github-copilot': null,
};
const FALLBACK_CANONICAL_PROVIDERS = ['openai', 'anthropic', 'google', 'xai', 'deepseek'] as const;
export function providerInfo(provider: string): ProviderInfo {
    const clean = provider || 'unknown';
    if (Object.hasOwn(SUBSCRIPTION_MAP, clean)) {
        return {
            provider: clean,
            canonical: SUBSCRIPTION_MAP[clean],
            subscription: true,
            providerLabel: `sub/${clean}`,
        };
    }
    return {
        provider: clean,
        canonical: clean,
        subscription: false,
        providerLabel: clean,
    };
}
const num = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
function parseBand(raw: Record<string, unknown>): RateBand | undefined {
    const input = num(raw.input);
    const output = num(raw.output);
    if (input === undefined || output === undefined)
        return undefined;
    const cacheRead = num(raw.cache_read ?? raw.cacheRead);
    const cacheWrite = num(raw.cache_write ?? raw.cacheWrite);
    return {
        input,
        output,
        ...(cacheRead === undefined ? {} : { cacheRead }),
        ...(cacheWrite === undefined ? {} : { cacheWrite }),
    };
}
export function parseModelsDevCatalog(raw: unknown, fetchedAt = Date.now()): PriceCatalog {
    const providers: Record<string, Record<string, ModelPrice>> = {};
    if (!raw || typeof raw !== 'object')
        return { fetchedAt, providers };
    for (const [providerId, providerValue] of Object.entries(raw as Record<string, unknown>)) {
        if (!providerValue || typeof providerValue !== 'object')
            continue;
        const modelsRaw = (providerValue as Record<string, unknown>).models;
        if (!modelsRaw || typeof modelsRaw !== 'object')
            continue;
        const models: Record<string, ModelPrice> = {};
        for (const [modelId, modelValue] of Object.entries(modelsRaw as Record<string, unknown>)) {
            if (!modelValue || typeof modelValue !== 'object')
                continue;
            const costRaw = (modelValue as Record<string, unknown>).cost;
            if (!costRaw || typeof costRaw !== 'object')
                continue;
            const costObj = costRaw as Record<string, unknown>;
            const base = parseBand(costObj);
            if (!base)
                continue;
            if (base.input === 0 && base.output === 0)
                continue;
            const tiers: ContextTier[] = [];
            if (Array.isArray(costObj.tiers)) {
                for (const item of costObj.tiers) {
                    if (!item || typeof item !== 'object')
                        continue;
                    const tierObj = item as Record<string, unknown>;
                    const band = parseBand(tierObj);
                    const spec = tierObj.tier && typeof tierObj.tier === 'object'
                        ? (tierObj.tier as Record<string, unknown>)
                        : undefined;
                    const threshold = spec?.type === 'context' ? num(spec.size) : num(tierObj.inputTokensAbove);
                    if (band && threshold !== undefined && threshold > 0) {
                        tiers.push({ ...band, threshold });
                    }
                }
            }
            if (tiers.length === 0 && costObj.context_over_200k && typeof costObj.context_over_200k === 'object') {
                const band = parseBand(costObj.context_over_200k as Record<string, unknown>);
                if (band)
                    tiers.push({ ...band, threshold: 200000 });
            }
            tiers.sort((a, b) => a.threshold - b.threshold);
            models[modelId] = tiers.length > 0 ? { ...base, tiers } : base;
        }
        if (Object.keys(models).length > 0)
            providers[providerId] = models;
    }
    return { fetchedAt, providers };
}
function modelIdCandidates(modelId: string): string[] {
    const seen = new Set<string>();
    const add = (id: string) => {
        if (id)
            seen.add(id);
    };
    add(modelId);
    const afterSlash = modelId.includes('/') ? modelId.slice(modelId.lastIndexOf('/') + 1) : modelId;
    add(afterSlash);
    const strippedAt = afterSlash.replace(/@.*$/, '');
    add(strippedAt);
    const afterDot = strippedAt.replace(/^(?:global|us|eu|au|jp)\./, '').replace(/^(?:anthropic|openai|google)\./, '');
    add(afterDot);
    return [...seen];
}
function lookupInCatalog(catalog: PriceCatalog | null, provider: string, modelId: string): ModelPrice | undefined {
    if (!catalog)
        return undefined;
    const info = providerInfo(provider);
    const ids = modelIdCandidates(modelId);
    const checkProvider = (prov: string) => {
        const bucket = catalog.providers[prov];
        if (!bucket)
            return undefined;
        for (const id of ids) {
            if (bucket[id])
                return bucket[id];
        }
        return undefined;
    };
    if (info.canonical) {
        const direct = checkProvider(info.canonical);
        if (direct)
            return direct;
    }
    if (info.provider !== info.canonical) {
        const exact = checkProvider(info.provider);
        if (exact)
            return exact;
    }
    for (const prov of FALLBACK_CANONICAL_PROVIDERS) {
        const hit = checkProvider(prov);
        if (hit)
            return hit;
    }
    return undefined;
}
function lookupInHostModels(hostModels: readonly HostModelDescriptor[], provider: string, modelId: string): ModelPrice | undefined {
    const info = providerInfo(provider);
    const ids = new Set(modelIdCandidates(modelId));
    const toPrice = (m: HostModelDescriptor): ModelPrice | undefined => {
        if (!m.cost)
            return undefined;
        const input = num(m.cost.input);
        const output = num(m.cost.output);
        if (input === undefined || output === undefined || (input === 0 && output === 0))
            return undefined;
        const cacheRead = num(m.cost.cacheRead);
        const cacheWrite = num(m.cost.cacheWrite);
        const tiers: ContextTier[] = [];
        for (const t of m.cost.tiers ?? []) {
            const ti = num(t.input);
            const to = num(t.output);
            const th = num(t.inputTokensAbove);
            if (ti !== undefined && to !== undefined && th !== undefined && th > 0) {
                const cr = num(t.cacheRead);
                const cw = num(t.cacheWrite);
                tiers.push({
                    input: ti,
                    output: to,
                    ...(cr === undefined ? {} : { cacheRead: cr }),
                    ...(cw === undefined ? {} : { cacheWrite: cw }),
                    threshold: th,
                });
            }
        }
        tiers.sort((a, b) => a.threshold - b.threshold);
        return {
            input,
            output,
            ...(cacheRead === undefined ? {} : { cacheRead }),
            ...(cacheWrite === undefined ? {} : { cacheWrite }),
            ...(tiers.length > 0 ? { tiers } : {}),
        };
    };
    const ranked: (HostModelDescriptor | undefined)[] = [
        info.canonical ? hostModels.find((m) => m.provider === info.canonical && ids.has(m.id) && toPrice(m)) : undefined,
        hostModels.find((m) => m.provider === info.provider && ids.has(m.id) && toPrice(m)),
        ...FALLBACK_CANONICAL_PROVIDERS.map((prov) => hostModels.find((m) => m.provider === prov && ids.has(m.id) && toPrice(m))),
        hostModels.find((m) => ids.has(m.id) && toPrice(m)),
    ];
    for (const candidate of ranked) {
        if (candidate) {
            const price = toPrice(candidate);
            if (price)
                return price;
        }
    }
    return undefined;
}
function selectBand(price: ModelPrice, promptContextTokens: number): RateBand {
    let active: RateBand = price;
    if (price.tiers) {
        for (const tier of price.tiers) {
            if (promptContextTokens > tier.threshold)
                active = tier;
        }
    }
    return active;
}
function bandToRates(band: RateBand, source: Exclude<CostSource, 'recorded' | 'none'>): ResolvedRates {
    const cw5mRate = band.cacheWrite ?? band.input * 1.25;
    const cw1hRate = band.input * 2;
    return {
        input: band.input / 1000000,
        output: band.output / 1000000,
        cacheRead: (band.cacheRead ?? 0) / 1000000,
        cacheWrite5m: cw5mRate / 1000000,
        cacheWrite1h: cw1hRate / 1000000,
        source,
    };
}
export function resolveTurnRates(provider: string, modelId: string, promptContextTokens: number, catalog: PriceCatalog | null, hostModels: readonly HostModelDescriptor[] = []): ResolvedRates | null {
    const fromModelsDev = lookupInCatalog(catalog, provider, modelId);
    if (fromModelsDev) {
        return bandToRates(selectBand(fromModelsDev, promptContextTokens), 'models.dev');
    }
    const fromHost = lookupInHostModels(hostModels, provider, modelId);
    if (fromHost) {
        return bandToRates(selectBand(fromHost, promptContextTokens), 'catalog');
    }
    return null;
}
function priceWithRates(rates: ResolvedRates, usage: TokenUsage): number {
    const cw1h = Math.min(usage.cacheWrite, Math.max(0, usage.cacheWrite1h ?? 0));
    const cw5m = Math.max(0, usage.cacheWrite - cw1h);
    return (usage.input * rates.input +
        usage.output * rates.output +
        usage.cacheRead * rates.cacheRead +
        cw5m * rates.cacheWrite5m +
        cw1h * rates.cacheWrite1h);
}
export function calculateTurnCost(provider: string, modelId: string, usage: TokenUsage, catalog: PriceCatalog | null, hostModels: readonly HostModelDescriptor[] = []): {
    cost: number;
    source: CostSource;
} {
    if (usage.recordedCost && usage.recordedCost > 0) {
        return { cost: usage.recordedCost, source: 'recorded' };
    }
    const promptContext = usage.input + usage.cacheRead + usage.cacheWrite;
    const rates = resolveTurnRates(provider, modelId, promptContext, catalog, hostModels);
    if (rates) {
        return {
            cost: priceWithRates(rates, usage),
            source: rates.source,
        };
    }
    return { cost: 0, source: 'none' };
}
export function countCatalogModels(catalog: PriceCatalog | null): number {
    if (!catalog)
        return 0;
    let total = 0;
    for (const models of Object.values(catalog.providers))
        total += Object.keys(models).length;
    return total;
}
export class PricingService {
    private catalog: PriceCatalog | null = null;
    private source: PricingSource = 'fallback';
    private inflight: Promise<void> | null = null;
    private readonly cachePath: string;
    constructor(cachePath: string) {
        this.cachePath = cachePath;
        this.loadDiskCache();
    }
    get state(): {
        catalog: PriceCatalog | null;
        source: PricingSource;
        updatedAt?: number;
    } {
        return {
            catalog: this.catalog,
            source: this.source,
            ...(this.catalog ? { updatedAt: this.catalog.fetchedAt } : {}),
        };
    }
    private loadDiskCache() {
        try {
            if (!existsSync(this.cachePath))
                return;
            const parsed = JSON.parse(readFileSync(this.cachePath, 'utf8')) as PriceCatalog;
            if (parsed && typeof parsed.fetchedAt === 'number' && parsed.providers && typeof parsed.providers === 'object') {
                this.catalog = parsed;
                this.source = 'models.dev-cache';
            }
        }
        catch {
        }
    }
    private writeDiskCache(catalog: PriceCatalog) {
        try {
            mkdirSync(dirname(this.cachePath), { recursive: true });
            const temp = `${this.cachePath}.${process.pid}.${Date.now()}.tmp`;
            writeFileSync(temp, JSON.stringify(catalog));
            renameSync(temp, this.cachePath);
        }
        catch {
        }
    }
    ensureFresh(now = Date.now()): Promise<void> | null {
        if (this.catalog && now - this.catalog.fetchedAt < CACHE_TTL_MS)
            return null;
        return this.refresh();
    }
    refresh(): Promise<void> {
        if (this.inflight)
            return this.inflight;
        this.inflight = (async () => {
            try {
                const response = await fetch(MODELS_DEV_URL, {
                    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
                    headers: { accept: 'application/json' },
                });
                if (!response.ok)
                    return;
                const raw: unknown = await response.json();
                const catalog = parseModelsDevCatalog(raw, Date.now());
                if (countCatalogModels(catalog) > 0) {
                    this.catalog = catalog;
                    this.source = 'models.dev';
                    this.writeDiskCache(catalog);
                }
            }
            catch {
            }
            finally {
                this.inflight = null;
            }
        })();
        return this.inflight;
    }
}
