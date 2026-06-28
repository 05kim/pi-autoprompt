import assert from "node:assert/strict";
import {
	extractCacheRead,
	extractCacheWrite,
	extractTotalInputTokens,
	parseSuggestions,
	isCacheHitRateLow,
	isDestructivePrompt,
	parseSuggestionsFromAssistant,
	sendAutopromptMessage,
	buildAutopromptSystemPrompt,
} from "./index.ts";

const openai = {
	usage: {
		prompt_tokens: 1200,
		prompt_tokens_details: { cached_tokens: 800 },
	},
};
assert.equal(extractCacheRead(openai), 800);
assert.equal(extractTotalInputTokens(openai), 1200);

const anthropic = {
	usage: {
		input_tokens: 100,
		cache_read_input_tokens: 700,
		cache_creation_input_tokens: 200,
	},
};
assert.equal(extractCacheRead(anthropic), 700);
assert.equal(extractCacheWrite(anthropic.usage), 200);
assert.equal(extractTotalInputTokens(anthropic), 1000);

const gemini = {
	usage: {
		usageMetadata: {
			promptTokenCount: 900,
			cachedContentTokenCount: 600,
		},
	},
};
assert.equal(extractCacheRead(gemini), 600);
assert.equal(extractTotalInputTokens(gemini), 900);

const piNormalized = {
	usage: {
		input: 123,
		cacheRead: 456,
		cacheWrite: 78,
	},
};
assert.equal(extractCacheRead(piNormalized), 456);
assert.equal(extractCacheWrite(piNormalized.usage), 78);
assert.equal(extractTotalInputTokens(piNormalized), 657);

assert.deepEqual(parseSuggestions("[]"), []);
assert.deepEqual(parseSuggestions('[{"prompt":"do it","reason":"needed"}]'), [
	{ prompt: "do it", reason: "needed" },
]);
assert.equal(
	parseSuggestions(
		JSON.stringify([
			{ prompt: "one" },
			{ prompt: "two" },
			{ prompt: "three" },
		]),
	).length,
	3,
);
assert.deepEqual(
	parseSuggestions(
		JSON.stringify([
			{ prompt: "one" },
			{ prompt: "two" },
			{ prompt: "three" },
			{ prompt: "four" },
		]),
	).map((s) => s.prompt),
	["one", "two", "three"],
);
assert.throws(() => parseSuggestions("not json"), SyntaxError);
assert.deepEqual(
	parseSuggestionsFromAssistant('done\n<pi-autoprompt-next>[{"prompt":"next","reason":"why"}]</pi-autoprompt-next>'),
	[{ prompt: "next", reason: "why" }],
);
assert.deepEqual(parseSuggestionsFromAssistant("done without suggestions"), []);
const autopromptSystemPrompt = buildAutopromptSystemPrompt("base system prompt");
assert.match(autopromptSystemPrompt, /goal-continuation coding-agent tasks/);
assert.match(autopromptSystemPrompt, /implement an approved plan/);
assert.doesNotMatch(autopromptSystemPrompt, /ONLY necessary/);
assert.equal(isCacheHitRateLow({ requests: 1, hits: 0, cachedInputTokens: 0, totalInputTokens: 1000 }), false);
assert.equal(isCacheHitRateLow({ requests: 2, hits: 0, cachedInputTokens: 0, totalInputTokens: 2000 }), true);
assert.equal(isDestructivePrompt("배포를 진행해주세요"), true);
assert.equal(isDestructivePrompt("테스트를 실행해주세요"), false);

const idleCalls: unknown[] = [];
sendAutopromptMessage(
	{ sendUserMessage: (...args: unknown[]) => idleCalls.push(args) } as any,
	{ isIdle: () => true },
	"hello",
);
assert.deepEqual(idleCalls, [["hello"]]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const busyCalls: unknown[] = [];
let busyIdle = false;
sendAutopromptMessage(
	{ sendUserMessage: (...args: unknown[]) => busyCalls.push(args) } as any,
	{ isIdle: () => busyIdle },
	"hello",
);
assert.deepEqual(busyCalls, []);
busyIdle = true;
await sleep(150);
assert.deepEqual(busyCalls, [["hello"]]);

const fallbackCalls: unknown[] = [];
sendAutopromptMessage(
	{
		sendUserMessage: (...args: unknown[]) => {
			fallbackCalls.push(args);
			if (fallbackCalls.length === 1) throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
		},
	} as any,
	{ isIdle: () => true },
	"hello",
);
await sleep(150);
assert.deepEqual(fallbackCalls, [["hello"], ["hello"]]);

console.log("cache usage tests passed");
