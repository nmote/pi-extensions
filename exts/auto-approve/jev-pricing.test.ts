import assert from "node:assert/strict";
import type { Usage } from "@earendil-works/pi-ai";
import { priceJevUsage, type JevPricingModel } from "./jev-pricing.ts";

const PROMO_END = Date.parse("2027-01-01T00:00:00Z");

function makeUsage(overrides: Partial<Usage> = {}): Usage {
	return {
		input: 1_000_000,
		output: 500_000,
		cacheRead: 100_000,
		cacheWrite: 50_000,
		totalTokens: 1_650_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...overrides,
	};
}

function makeModel(overrides: Partial<JevPricingModel> = {}): JevPricingModel {
	return {
		id: "jev-1.16.0",
		baseUrl: "https://api.typesafe.ai/v1",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		...overrides,
	};
}

function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object") {
		for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
		Object.freeze(value);
	}
	return value;
}

// Provider-reported cost wins, including a reported zero, over catalog and estimates.
{
	const reported = makeUsage({ cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: true } });
	const out = priceJevUsage(makeModel({ cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 } }), "jev-1.16.0", reported, 0);
	assert.equal(out.usage, reported);
	assert.equal(out.estimateLabel, undefined);

	const billed = makeUsage({ cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03, totalFromProvider: true } });
	const out2 = priceJevUsage(makeModel(), "jev-1.16.0", billed, 0);
	assert.equal(out2.usage, billed);
	assert.equal(out2.usage.cost.total, 0.03);
	assert.equal(out2.estimateLabel, undefined);
}

// Nonzero catalog rates, in the base cost or any tier, preserve Pi's derived cost.
{
	const catalogModel = makeModel({ cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 } });
	const catalogUsage = makeUsage({ cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.042 } });
	const out = priceJevUsage(catalogModel, "jev-1.16.0", catalogUsage, 0);
	assert.equal(out.usage, catalogUsage);
	assert.equal(out.estimateLabel, undefined);

	const tieredModel = makeModel({ cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
		tiers: [{ input: 0, output: 0.1, cacheRead: 0, cacheWrite: 0 }] } });
	const out2 = priceJevUsage(tieredModel, "jev-1.16.0", makeUsage(), 0);
	assert.equal(out2.estimateLabel, undefined);
	assert.equal(out2.usage.cost.total, 0);
}

// Standard rate: jev-1.13.0 and jev-1.14.0, and jev-1.16.0 at/after the promo boundary.
for (const [version, requestStart] of [["jev-1.13.0", 0], ["jev-1.14.0", 0], ["jev-1.16.0", PROMO_END], ["jev-1.16.0", PROMO_END + 60_000]] as const) {
	const out = priceJevUsage(makeModel({ id: version }), version, makeUsage(), requestStart);
	const rate = 0.042 / 1_000_000;
	assert.equal(out.usage.cost.input, 1_000_000 * rate, version);
	assert.equal(out.usage.cost.output, 0, version);
	assert.equal(out.usage.cost.cacheRead, 100_000 * rate, version);
	assert.equal(out.usage.cost.cacheWrite, 50_000 * rate, version);
	assert.equal(out.usage.cost.total, 1_000_000 * rate + 100_000 * rate + 50_000 * rate, version);
	assert.equal(out.usage.cost.totalFromProvider, false, version);
	assert.ok(Math.abs(out.usage.cost.input - 0.042) < 1e-15, version);
	assert.ok(out.estimateLabel?.includes(version), version);
	assert.ok(!out.estimateLabel?.includes("promo"), version);
}

// Promo rate: jev-1.16.0 before 2027-01-01T00:00:00Z only.
{
	const out = priceJevUsage(makeModel(), "jev-1.16.0", makeUsage(), PROMO_END - 1);
	assert.ok(Math.abs(out.usage.cost.input - 0.021) < 1e-15);
	assert.ok(out.estimateLabel?.includes("promo before 2027-01-01T00:00:00Z"));
}

// The US host multiplies the applicable rate by 1.1.
{
	const out = priceJevUsage(makeModel({ id: "jev-1.14.0", baseUrl: "https://api.us.typesafe.ai/v1" }), "jev-1.14.0", makeUsage(), 0);
	assert.equal(out.usage.cost.input, 1_000_000 * ((0.042 * 1.1) / 1_000_000));
	assert.ok(out.estimateLabel?.includes("US host ×1.1"));

	const promo = priceJevUsage(makeModel({ baseUrl: "https://api.us.typesafe.ai" }), "jev-1.16.0", makeUsage(), PROMO_END - 1);
	assert.equal(promo.usage.cost.input, 1_000_000 * ((0.021 * 1.1) / 1_000_000));
	assert.ok(promo.estimateLabel?.includes("promo") && promo.estimateLabel.includes("US host ×1.1"));
}

// Version selection: concrete response version, then pinned request version, then the labeled alias.
{
	const responseWins = priceJevUsage(makeModel({ id: "jev-1.13.0" }), "jev-1.16.0", makeUsage(), PROMO_END - 1);
	assert.ok(Math.abs(responseWins.usage.cost.input - 0.021) < 1e-15);
	assert.ok(responseWins.estimateLabel?.includes("jev-1.16.0"));

	const requestFallback = priceJevUsage(makeModel({ id: "jev-1.14.0" }), "jev-preview", makeUsage(), 0);
	assert.ok(requestFallback.estimateLabel?.includes("jev-1.14.0"));

	const pinnedBeatsAlias = priceJevUsage(makeModel({ id: "jev-1.16.0" }), "jev-latest", makeUsage(), PROMO_END - 1);
	assert.ok(Math.abs(pinnedBeatsAlias.usage.cost.input - 0.021) < 1e-15);

	const alias = priceJevUsage(makeModel({ id: "jev-latest" }), "jev-latest", makeUsage(), 0);
	assert.ok(Math.abs(alias.usage.cost.input - 0.042) < 1e-15);
	assert.ok(alias.estimateLabel?.includes("jev-latest") && alias.estimateLabel.includes("documented alias"));

	const unknown = priceJevUsage(makeModel({ id: "jev-preview" }), "jev-preview", makeUsage(), 0);
	assert.equal(unknown.estimateLabel, undefined);
	assert.equal(unknown.usage.cost.total, 0);

	for (const [requestId, responseId] of [["jev-latest", "jev-preview"], ["jev-preview", "jev-latest"]] as const) {
		const conflicting = priceJevUsage(makeModel({ id: requestId }), responseId, makeUsage(), 0);
		assert.equal(conflicting.estimateLabel, undefined, `${requestId} vs ${responseId}`);
		assert.equal(conflicting.usage.cost.total, 0, `${requestId} vs ${responseId}`);
	}
	const missingResponse = priceJevUsage(makeModel({ id: "jev-latest" }), undefined, makeUsage(), 0);
	assert.ok(missingResponse.estimateLabel?.includes("documented alias"));
}

// Malformed URLs, wrong schemes, lookalike hosts, ports, and gateways stay unpriced.
for (const baseUrl of [
	"not a url",
	"http://api.typesafe.ai/v1",
	"https://api.typesafe.ai.evil.com/v1",
	"https://evil.com/api.typesafe.ai",
	"https://api.typesafe.ai:8443/v1",
	"https://gateway.ai.cloudflare.com/v1/account/gateway/typesafe",
	undefined,
]) {
	const out = priceJevUsage(makeModel({ baseUrl: baseUrl as string }), "jev-1.16.0", makeUsage(), 0);
	assert.equal(out.estimateLabel, undefined, String(baseUrl));
	assert.equal(out.usage.cost.total, 0, String(baseUrl));
}

// Workers AI keeps nonzero catalog cost; zero-priced custom models stay unpriced off direct hosts.
{
	const workersModel = makeModel({ id: "typesafe/jev", baseUrl: "https://api.cloudflare.com/client/v4/accounts/a/ai/gateway",
		cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 } });
	const workersUsage = makeUsage({ cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.042 } });
	const out = priceJevUsage(workersModel, "typesafe/jev", workersUsage, 0);
	assert.equal(out.usage, workersUsage);
	assert.equal(out.estimateLabel, undefined);

	const custom = priceJevUsage(makeModel({ id: "typesafe/jev", baseUrl: "https://api.cloudflare.com/client/v4/accounts/a/ai/gateway" }),
		"typesafe/jev", makeUsage(), 0);
	assert.equal(custom.estimateLabel, undefined);
	assert.equal(custom.usage.cost.total, 0);
}

// Estimates never mutate the input: frozen input, fresh cost object, splits preserved, cacheWrite1h not re-counted.
{
	const input = deepFreeze(makeUsage({ cacheWrite1h: 20_000, reasoning: 5, imageOutput: 3 }));
	const before = JSON.stringify(input);
	const out = priceJevUsage(makeModel(), "jev-1.16.0", input, PROMO_END - 1);
	assert.equal(JSON.stringify(input), before);
	assert.notEqual(out.usage, input);
	assert.notEqual(out.usage.cost, input.cost);
	assert.equal(out.usage.input, input.input);
	assert.equal(out.usage.output, input.output);
	assert.equal(out.usage.cacheWrite1h, 20_000);
	assert.equal(out.usage.reasoning, 5);
	assert.equal(out.usage.imageOutput, 3);
	const rate = 0.021 / 1_000_000;
	assert.equal(out.usage.cost.cacheWrite, input.cacheWrite * rate);
	assert.equal(out.usage.cost.total, input.input * rate + input.cacheRead * rate + input.cacheWrite * rate);
}

// A reported zero usage on a known direct version is a labeled zero estimate, not an unpriced skip.
{
	const zero = makeUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 });
	const out = priceJevUsage(makeModel(), "jev-1.16.0", zero, 0);
	assert.equal(out.usage.cost.total, 0);
	assert.equal(out.usage.cost.totalFromProvider, false);
	assert.ok(out.estimateLabel?.includes("jev-1.16.0"));
}

console.log("jev pricing checks passed");
