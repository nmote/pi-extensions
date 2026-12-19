/**
 * Best-effort cost estimates for direct TypeSafe Jev classifier calls whose
 * usage carries neither a provider-reported nor a catalog-derived cost.
 *
 * Estimates are labels, not a billing ledger: custom or free plans cannot be
 * inferred, gateway hosts and unknown aliases stay unpriced, and any
 * provider-reported or nonzero catalog cost is preserved unchanged. The input
 * usage is never mutated; estimates build a fresh cost object because Pi's
 * calculateCost() mutates the usage it prices.
 */

import type { Usage } from "@earendil-works/pi-ai";

/** Model fields the estimate inspects. */
export interface JevPricingModel {
	id: string;
	baseUrl: string;
	cost?: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		imageOutput?: number;
		tiers?: Array<{ input: number; output: number; cacheRead: number; cacheWrite: number }>;
	};
}

export interface PricedJevUsage {
	usage: Usage;
	/** Present only when the cost is an estimate; appended to the usage note. */
	estimateLabel?: string;
}

/** Rates are USD per million tokens, matching Pi's model.cost units. */
const STANDARD_INPUT_RATE = 0.042;
const PROMO_INPUT_RATE = 0.021;
const PROMO_END_MS = Date.parse("2027-01-01T00:00:00Z");
const US_HOST_MULTIPLIER = 1.1;

/** Explicit versions only; moving aliases are never pattern-matched. */
const EXPLICIT_VERSION_RATES: Record<string, (requestStartMs: number) => number> = {
	"jev-1.13.0": () => STANDARD_INPUT_RATE,
	"jev-1.14.0": () => STANDARD_INPUT_RATE,
	"jev-1.16.0": (requestStartMs) => (requestStartMs < PROMO_END_MS ? PROMO_INPUT_RATE : STANDARD_INPUT_RATE),
};

/** Official docs alias jev-latest to a standard-rate version (currently 1.14). */
const LATEST_ALIAS = "jev-latest";

function hasNonzeroCatalogRate(model: JevPricingModel): boolean {
	const cost = model.cost;
	if (!cost) return false;
	const rates = [cost.input, cost.output, cost.cacheRead, cost.cacheWrite, cost.imageOutput ?? 0];
	for (const tier of cost.tiers ?? []) rates.push(tier.input, tier.output, tier.cacheRead, tier.cacheWrite);
	return rates.some((rate) => rate !== 0);
}

/** Exact direct HTTPS hosts only; malformed URLs, other schemes, lookalikes, and gateways stay unpriced. */
function directHost(baseUrl: string): { us: boolean } | undefined {
	let url: URL;
	try {
		url = new URL(baseUrl);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:") return undefined;
	if (url.host === "api.typesafe.ai") return { us: false };
	if (url.host === "api.us.typesafe.ai") return { us: true };
	return undefined;
}

function formatRate(ratePerMillion: number): string {
	return String(Number(ratePerMillion.toFixed(6)));
}

export function priceJevUsage(
	model: JevPricingModel,
	responseModel: string | null | undefined,
	usage: Usage,
	requestStartMs: number,
): PricedJevUsage {
	if (usage.cost.totalFromProvider === true) return { usage };
	if (hasNonzeroCatalogRate(model)) return { usage };
	const host = directHost(model.baseUrl);
	if (!host) return { usage };

	// Known concrete response version, then pinned request version, then the documented alias.
	const candidates = [responseModel, model.id];
	let version = candidates.find((candidate): candidate is string =>
		!!candidate && Object.hasOwn(EXPLICIT_VERSION_RATES, candidate));
	let alias = false;
	if (!version) {
		const hasLatestAlias = candidates.includes(LATEST_ALIAS);
		const hasConflictingAlias = candidates.some((candidate) => !!candidate && candidate !== LATEST_ALIAS);
		if (!hasLatestAlias || hasConflictingAlias) return { usage };
		version = LATEST_ALIAS;
		alias = true;
	}
	const baseRate = alias ? STANDARD_INPUT_RATE : EXPLICIT_VERSION_RATES[version](requestStartMs);
	const ratePerMillion = baseRate * (host.us ? US_HOST_MULTIPLIER : 1);
	const rate = ratePerMillion / 1_000_000;
	// cacheWrite1h is a subset of cacheWrite and is never counted again.
	const input = usage.input * rate;
	const cacheRead = usage.cacheRead * rate;
	const cacheWrite = usage.cacheWrite * rate;
	const promo = !alias && version === "jev-1.16.0" && requestStartMs < PROMO_END_MS;
	const labelParts = [`$${formatRate(ratePerMillion)}/M input`];
	if (promo) labelParts.push("promo before 2027-01-01T00:00:00Z");
	if (host.us) labelParts.push("US host ×1.1");
	return {
		usage: {
			...usage,
			cost: {
				input,
				output: 0,
				cacheRead,
				cacheWrite,
				total: input + cacheRead + cacheWrite,
				totalFromProvider: false,
			},
		},
		estimateLabel: `cost estimated at ${version}${alias ? " (documented alias)" : ""}: ${labelParts.join(", ")}`,
	};
}
