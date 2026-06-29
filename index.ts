import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	SessionManager,
	SettingsManager,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

type Suggestion = {
	prompt: string;
	reason?: string;
};

type JsonMessage = {
	role?: string;
	content?: Array<{ type?: string; text?: string }>;
	usage?: Record<string, unknown>;
};

const DEFAULT_TIMEOUT_SECONDS = 10;
const MAX_TRANSCRIPT_CHARS = 24_000;
const AUTOPROMPT_MARKER = "[pi-autoprompt]";
const SUGGESTIONS_START = "<pi-autoprompt-next>";
const SUGGESTIONS_END = "</pi-autoprompt-next>";
const PI_CACHE_RETENTION_ENV = "PI_CACHE_RETENTION";
const SETTINGS_FILE = join(getAgentDir(), "settings.json");
const SETTINGS_KEY = "piAutoprompt";
const MIN_CACHE_HIT_RATE = 0.5;
const CACHE_WARMUP_MAX_ATTEMPTS = 5;
const CACHE_WARMUP_DELAY_MS = 1200;
const CACHE_ANCHOR = Array.from({ length: 160 }, (_, i) =>
	`pi-autoprompt-cache-anchor-${String(i + 1).padStart(3, "0")}: keep this deterministic prefix stable so provider prompt cache can be reused for the follow-up suggestion request.`,
).join("\n");

type CacheHealth = {
	requests: number;
	hits: number;
	cachedInputTokens: number;
	totalInputTokens: number;
};

type SuggestionMode = "normal" | "conservative";

type HistoryItem = {
	at: string;
	prompt: string;
	selection: string;
};

type AutopromptSettings = {
	enabled?: boolean;
	loopEnabled?: boolean;
	timeoutSeconds?: number;
	mode?: SuggestionMode;
	history?: HistoryItem[];
	projects?: Record<string, AutopromptSettings>;
};

type LastDebug = {
	at: string;
	model: string;
	sessionId?: string;
	cacheKey?: string;
	attempt: number;
	cacheRead: number;
	cacheWrite: number;
	totalInputTokens: number;
	rawUsage?: unknown;
	error?: string;
};

let enabled = process.env.PI_AUTOPROMPT_ENABLED !== "0";
let timeoutSeconds = readTimeoutSeconds();
let busy = false;
let loopEnabled = true;
let runtimeEnabledOverride: boolean | undefined;
let runtimeLoopOverride: boolean | undefined;
let suggestionMode: SuggestionMode = "normal";
let skipNextAgentEnd = false;
let cancelRequested = false;
const history: HistoryItem[] = [];
const cacheHealth: CacheHealth = { requests: 0, hits: 0, cachedInputTokens: 0, totalInputTokens: 0 };
let cacheWarningShown = false;
let lastDebug: LastDebug | undefined;

function readSavedSettings(): AutopromptSettings {
	try {
		const settings = JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) as Record<string, unknown>;
		return asRecord(settings[SETTINGS_KEY]) as AutopromptSettings | undefined ?? {};
	} catch {
		return {};
	}
}

function currentSettings(): AutopromptSettings {
	return { timeoutSeconds, mode: suggestionMode, history: history.slice(-20) };
}

function applySettings(saved: AutopromptSettings): void {
	// Autoprompt and loop are intentionally default-on. Older saved settings may
	// contain enabled=false or loopEnabled=false and would otherwise prevent the
	// follow-up loop from continuing after reload.
	enabled = runtimeEnabledOverride ?? (process.env.PI_AUTOPROMPT_ENABLED !== "0");
	loopEnabled = runtimeLoopOverride ?? true;
	if (typeof saved.timeoutSeconds === "number" && Number.isFinite(saved.timeoutSeconds) && saved.timeoutSeconds > 0) timeoutSeconds = saved.timeoutSeconds;
	if (saved.mode === "normal" || saved.mode === "conservative") suggestionMode = saved.mode;
	history.splice(0, history.length, ...(Array.isArray(saved.history) ? saved.history : []).slice(-20));
}

function saveSettings(cwd?: string): void {
	let settings: Record<string, unknown> = {};
	try {
		settings = JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) as Record<string, unknown>;
	} catch {
		// keep defaults
	}
	const saved = (asRecord(settings[SETTINGS_KEY]) ?? {}) as AutopromptSettings;
	if (cwd) {
		saved.projects = asRecord(saved.projects) as Record<string, AutopromptSettings> | undefined ?? {};
		saved.projects[cwd] = currentSettings();
		settings[SETTINGS_KEY] = saved;
	} else settings[SETTINGS_KEY] = { ...saved, ...currentSettings() } satisfies AutopromptSettings;
	mkdirSync(dirname(SETTINGS_FILE), { recursive: true });
	writeFileSync(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`);
}

function restoreSettings(cwd?: string): void {
	const saved = readSavedSettings();
	applySettings(cwd ? ((asRecord(saved.projects)?.[cwd] as AutopromptSettings | undefined) ?? saved) : saved);
}

function readTimeoutSeconds(): number {
	const raw = process.env.PI_AUTOPROMPT_TIMEOUT_SECONDS;
	const parsed = raw ? Number(raw) : DEFAULT_TIMEOUT_SECONDS;
	return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_SECONDS;
}

function textFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			if (!part || typeof part !== "object") return "";
			const p = part as Record<string, unknown>;
			if (p.type === "text" && typeof p.text === "string") return p.text;
			if (p.type === "toolCall") return `[toolCall:${String(p.name ?? "unknown")}] ${JSON.stringify(p.arguments ?? {})}`;
			if (p.type === "thinking") return "";
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

function getLastAssistantMessage(ctx: ExtensionContext): JsonMessage | undefined {
	const entries = ctx.sessionManager.getBranch() as Array<Record<string, any>>;
	for (const entry of entries.slice().reverse()) {
		if (entry.type !== "message" || !entry.message) continue;
		const msg = entry.message as JsonMessage;
		if (msg.role === "assistant") return msg;
	}
	return undefined;
}

function compactSessionTranscript(ctx: ExtensionContext): string {
	const entries = ctx.sessionManager.getBranch() as Array<Record<string, any>>;
	const lines: string[] = [];

	for (const entry of entries) {
		if (entry.type !== "message" || !entry.message) continue;
		const msg = entry.message as Record<string, any>;
		const role = String(msg.role ?? "unknown");
		if (role === "toolResult") continue;
		const text = textFromContent(msg.content).trim();
		if (!text || text.includes(AUTOPROMPT_MARKER)) continue;
		lines.push(`## ${role}\n${text}`);
	}

	const transcript = lines.join("\n\n---\n\n");
	if (transcript.length <= MAX_TRANSCRIPT_CHARS) return transcript;
	return transcript.slice(transcript.length - MAX_TRANSCRIPT_CHARS);
}

function modeRule(): string {
	if (suggestionMode === "conservative") {
		return [
			"Mode: conservative.",
			"Suggest only blocking or explicitly required remaining work that is necessary to finish the user's explicit request.",
			"Return [] when the explicit request is complete or when the next action would be optional validation, exploration, cleanup, or improvement.",
		].join(" ");
	}
	return [
		"Mode: normal.",
		"Suggest direct goal-continuation tasks even when they are not strictly mandatory, as long as they stay within the user's current goal.",
		"Good candidates: implement an approved plan, run tests/typecheck/build after edits, fix failing checks, continue an unfinished investigation, or update docs/tests when the user requested them.",
		"Prefer 1-2 actionable options when the task is incomplete, unverified, or the assistant just produced a plan that can be implemented next.",
		"Return [] only when the user's current goal is clearly complete and no immediate coding-agent follow-up would help.",
	].join(" ");
}

export function buildAutopromptSystemPrompt(systemPrompt: string): string {
	return `${systemPrompt}\n\n${SUGGESTIONS_START}\nAt the end of every final assistant answer, add a short section titled "다음에 바로 진행할 작업" and include a machine-readable JSON array between ${SUGGESTIONS_START} and ${SUGGESTIONS_END}. Use 0 to 3 objects shaped {"prompt":"...","reason":"..."}. The array is for goal-continuation coding-agent tasks, not broad brainstorming. Do not include speculative, nice-to-have, unrelated, destructive, deployment, deletion, or already completed work. ${modeRule()}\n${SUGGESTIONS_END}`;
}

export function parseSuggestionsFromAssistant(text: string): Suggestion[] {
	const start = text.lastIndexOf(SUGGESTIONS_START);
	const end = text.lastIndexOf(SUGGESTIONS_END);
	if (start < 0 || end <= start) return [];
	return parseSuggestions(text.slice(start + SUGGESTIONS_START.length, end));
}

function buildPrompt(transcript: string): string {
	return `${CACHE_ANCHOR}\n\nYou are pi-autoprompt, a goal-continuation follow-up task selector.\n\nRules:\n- Return ONLY valid JSON, no markdown.\n- Return an array with 0 to 3 objects.\n- Each object must have: {"prompt":"...", "reason":"..."}.\n- The prompt must be a concrete next user message for a coding agent.\n- Keep each prompt under 500 Korean characters unless code/file paths are needed.\n- Stay within the user's current goal; do not invent new features or broaden scope.\n- Do not list speculative, nice-to-have, unrelated, exploratory, destructive, deployment, deletion, or already completed work.\n- ${modeRule()}\n\nCurrent session transcript follows. List direct next-work prompts that continue the current goal, or [] if none.\n\n<transcript>\n${transcript}\n</transcript>`;
}

export function parseSuggestions(text: string): Suggestion[] {
	const cleaned = text
		.trim()
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/i, "")
		.trim();
	const parsed = JSON.parse(cleaned) as unknown;
	if (!Array.isArray(parsed)) throw new Error("autoprompt result is not an array");
	return parsed
		.map((item) => {
			if (!item || typeof item !== "object") return null;
			const obj = item as Record<string, unknown>;
			const prompt = typeof obj.prompt === "string" ? obj.prompt.trim() : "";
			const reason = typeof obj.reason === "string" ? obj.reason.trim() : undefined;
			return prompt ? { prompt, reason } : null;
		})
		.filter((v): v is Suggestion => v !== null)
		.slice(0, 3);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function getNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function getNestedNumber(record: Record<string, unknown> | undefined, key: string): number | undefined {
	return getNumber(record?.[key]);
}

function getFirstNumber(...values: unknown[]): number | undefined {
	for (const value of values) {
		const number = getNumber(value);
		if (number !== undefined) return number;
	}
	return undefined;
}

export function extractCacheRead(message: JsonMessage): number {
	const usage = asRecord(message.usage);
	if (!usage) return 0;

	// Same signals used by Pi/cache-optimizer: Pi-normalized first, then raw provider fallbacks.
	const piNormalized = getNestedNumber(usage, "cacheRead");
	if (piNormalized !== undefined) return piNormalized;

	const deepseek = getNestedNumber(usage, "prompt_cache_hit_tokens");
	if (deepseek !== undefined) return deepseek;

	const anthropic = getNestedNumber(usage, "cache_read_input_tokens") ?? getNestedNumber(usage, "cacheReadInputTokens");
	if (anthropic !== undefined) return anthropic;

	const promptDetails = asRecord(usage.prompt_tokens_details) ?? asRecord(usage.promptTokensDetails);
	const inputDetails = asRecord(usage.input_tokens_details) ?? asRecord(usage.inputTokensDetails);
	const openai =
		getNestedNumber(promptDetails, "cached_tokens") ??
		getNestedNumber(promptDetails, "cachedTokens") ??
		getNestedNumber(inputDetails, "cached_tokens") ??
		getNestedNumber(inputDetails, "cachedTokens");
	if (openai !== undefined) return openai;

	const metadata = asRecord(usage.usageMetadata) ?? asRecord(usage.usage_metadata) ?? usage;
	const gemini =
		getNestedNumber(metadata, "cachedContentTokenCount") ?? getNestedNumber(metadata, "cached_content_token_count");
	return gemini ?? 0;
}

function getMainSessionId(ctx: ExtensionContext): string | undefined {
	const sessionManager = ctx.sessionManager as { getSessionId?: () => string | undefined };
	return sessionManager.getSessionId?.()?.trim();
}

function getMainSessionCacheKey(ctx: ExtensionContext): string | undefined {
	return getMainSessionId(ctx)?.slice(0, 64);
}

function isOpenAICompatibleModel(ctx: ExtensionContext): boolean {
	const model = ctx.model as ({ api?: string; provider?: string } | undefined);
	const api = String(model?.api ?? "").toLowerCase();
	const provider = String(model?.provider ?? "").toLowerCase();
	return api.includes("openai") || provider.includes("openai");
}

function createAutopromptResourceLoader(ctx: ExtensionContext) {
	const cacheKey = isOpenAICompatibleModel(ctx) ? getMainSessionCacheKey(ctx) : undefined;
	return new DefaultResourceLoader({
		cwd: ctx.cwd,
		agentDir: getAgentDir(),
		settingsManager: SettingsManager.inMemory({
			compaction: { enabled: false },
		}),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "You generate follow-up prompts and return JSON only.",
		extensionFactories: [
			(pi) => {
				pi.on("before_provider_request", (event) => {
					const payload = asRecord(event.payload);
					if (!payload || !cacheKey) return undefined;
					// Match pi-cache-optimizer's OpenAI CH path: stable prompt_cache_key from the real session.
					return { ...payload, prompt_cache_key: cacheKey };
				});
			},
		],
	});
}

function createAutopromptSessionManager(ctx: ExtensionContext): SessionManager {
	const manager = SessionManager.inMemory(ctx.cwd);
	const sessionId = getMainSessionCacheKey(ctx);
	if (sessionId) manager.newSession({ id: sessionId });
	return manager;
}

function modelLabel(ctx: ExtensionContext): string {
	const model = ctx.model as ({ provider?: string; id?: string; api?: string } | undefined);
	return `${model?.provider ?? "unknown"}/${model?.id ?? "unknown"}${model?.api ? ` (${model.api})` : ""}`;
}

export function extractCacheWrite(usage: Record<string, unknown>): number {
	const promptDetails = asRecord(usage.prompt_tokens_details) ?? asRecord(usage.promptTokensDetails);
	const inputDetails = asRecord(usage.input_tokens_details) ?? asRecord(usage.inputTokensDetails);
	return (
		getFirstNumber(
			usage.cacheWrite,
			usage.cache_write_tokens,
			usage.cacheWriteInputTokens,
			usage.cache_creation_input_tokens,
			usage.cacheCreationInputTokens,
			promptDetails?.cache_write_tokens,
			promptDetails?.cacheWriteTokens,
			inputDetails?.cache_write_tokens,
			inputDetails?.cacheWriteTokens,
		) ?? 0
	);
}

export function extractTotalInputTokens(message: JsonMessage): number {
	const usage = asRecord(message.usage);
	if (!usage) return 0;
	const cacheRead = extractCacheRead(message);
	const cacheWrite = extractCacheWrite(usage);
	const piInput = getNestedNumber(usage, "input");
	if (piInput !== undefined) return piInput + cacheRead + cacheWrite;

	const anthropicInput = getFirstNumber(usage.input_tokens, usage.inputTokens);
	if (
		anthropicInput !== undefined &&
		(getFirstNumber(usage.cache_read_input_tokens, usage.cacheReadInputTokens) !== undefined ||
			getFirstNumber(usage.cache_creation_input_tokens, usage.cacheCreationInputTokens) !== undefined)
	) {
		return anthropicInput + cacheRead + cacheWrite;
	}

	const metadata = asRecord(usage.usageMetadata) ?? asRecord(usage.usage_metadata) ?? usage;
	return (
		getFirstNumber(
			usage.prompt_tokens,
			usage.promptTokens,
			usage.input_tokens,
			usage.inputTokens,
			metadata.promptTokenCount,
			metadata.prompt_token_count,
			metadata.inputTokenCount,
			metadata.input_token_count,
		) ??
		cacheRead + cacheWrite
	);
}

async function runSdkPrompt(prompt: string, ctx: ExtensionContext, attempt: number): Promise<{ text: string; cacheRead: number; totalInput: number }> {
	const resourceLoader = createAutopromptResourceLoader(ctx);
	await resourceLoader.reload();

	const { session } = await createAgentSession({
		cwd: ctx.cwd,
		model: ctx.model,
		modelRegistry: ctx.modelRegistry,
		resourceLoader,
		noTools: "all",
		sessionManager: createAutopromptSessionManager(ctx),
		settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
	});

	let assistantText = "";
	let cacheRead = 0;
	let totalInput = 0;
	let cacheWrite = 0;
	const unsubscribe = session.subscribe((event) => {
		if (event.type !== "message_end") return;
		const message = event.message as JsonMessage;
		if (message.role !== "assistant") return;
		const usage = asRecord(message.usage);
		cacheRead += extractCacheRead(message);
		cacheWrite += usage ? extractCacheWrite(usage) : 0;
		totalInput += extractTotalInputTokens(message);
		lastDebug = {
			at: new Date().toISOString(),
			model: modelLabel(ctx),
			sessionId: getMainSessionId(ctx),
			cacheKey: getMainSessionCacheKey(ctx),
			attempt,
			cacheRead,
			cacheWrite,
			totalInputTokens: totalInput,
			rawUsage: message.usage,
		};
		assistantText = (message.content ?? [])
			.filter((part) => part.type === "text" && typeof part.text === "string")
			.map((part) => part.text)
			.join("\n");
	});

	try {
		await session.prompt(prompt, { expandPromptTemplates: false, source: "extension" });
		return { text: assistantText, cacheRead, totalInput };
	} finally {
		unsubscribe();
		session.dispose();
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function recordCacheRequest(result: { cacheRead: number; totalInput?: number }): void {
	cacheHealth.requests++;
	if (result.cacheRead > 0) cacheHealth.hits++;
	cacheHealth.cachedInputTokens += result.cacheRead;
	cacheHealth.totalInputTokens += result.totalInput ?? result.cacheRead;
}

function cacheHitRate(health: CacheHealth = cacheHealth): number | undefined {
	if (health.totalInputTokens <= 0) return undefined;
	return health.cachedInputTokens / health.totalInputTokens;
}

export function isCacheHitRateLow(health: CacheHealth = cacheHealth): boolean {
	const rate = cacheHitRate(health);
	return health.requests > 1 && (health.hits === 0 || (rate !== undefined && rate < MIN_CACHE_HIT_RATE));
}

function formatCacheHitRate(): string {
	const rate = cacheHitRate();
	if (rate === undefined) return "N/A";
	return `${Math.round(rate * 100)}% (${cacheHealth.cachedInputTokens}/${cacheHealth.totalInputTokens} tok, ${cacheHealth.hits}/${cacheHealth.requests} req)`;
}

function warnIfCacheHitRateIsLow(ctx: ExtensionContext): void {
	if (!isCacheHitRateLow() || cacheWarningShown) return;
	cacheWarningShown = true;
	ctx.ui.notify(
		`pi-autoprompt: prompt cache 적중률이 ${formatCacheHitRate()}로 50% 미만이거나 cacheRead가 없습니다. 비용에 주의하세요. 자동 루프는 계속 진행합니다.`,
		"warning",
	);
}

async function generateCachedSuggestions(prompt: string, ctx: ExtensionContext): Promise<Suggestion[]> {
	let lastResult: { text: string; cacheRead: number; totalInput?: number } | undefined;
	for (let attempt = 1; attempt <= CACHE_WARMUP_MAX_ATTEMPTS; attempt++) {
		lastResult = await runSdkPrompt(prompt, ctx, attempt);
		if (lastResult.cacheRead > 0) {
			recordCacheRequest(lastResult);
			return parseSuggestions(lastResult.text);
		}

		// Cache warm-up attempts are intentionally not counted as user-visible hit-rate failures.
		// Only the final inability to get a cached generation is recorded as a miss.
		if (attempt < CACHE_WARMUP_MAX_ATTEMPTS) await sleep(CACHE_WARMUP_DELAY_MS);
	}

	recordCacheRequest(lastResult ?? { cacheRead: 0, totalInput: 0 });
	lastDebug = {
		...(lastDebug ?? {
			at: new Date().toISOString(),
			model: modelLabel(ctx),
			sessionId: getMainSessionId(ctx),
			cacheKey: getMainSessionCacheKey(ctx),
			attempt: CACHE_WARMUP_MAX_ATTEMPTS,
			cacheRead: 0,
			cacheWrite: 0,
			totalInputTokens: 0,
		}),
		error: "cacheRead was not reported after warmup retries",
	};
	throw new Error(
		`프롬프트 생성 LLM 요청에서 cacheRead가 확인되지 않아 자동 프롬프트를 중단했습니다. 동일 요청을 ${CACHE_WARMUP_MAX_ATTEMPTS}회 재시도했지만 provider가 cacheRead를 보고하지 않았습니다.`,
	);
}

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[PX^_][\s\S]*?\x1b\\|[@-Z\\-_])/g;

function charDisplayWidth(char: string): number {
	const code = char.codePointAt(0) ?? 0;
	if (code === 0) return 0;
	if (code < 32 || (code >= 0x7f && code < 0xa0)) return 0;
	if (
		(code >= 0x0300 && code <= 0x036f) ||
		(code >= 0x1ab0 && code <= 0x1aff) ||
		(code >= 0x1dc0 && code <= 0x1dff) ||
		(code >= 0x20d0 && code <= 0x20ff) ||
		(code >= 0xfe00 && code <= 0xfe0f)
	) return 0;
	if (
		(code >= 0x1100 && code <= 0x115f) ||
		(code >= 0x2329 && code <= 0x232a) ||
		(code >= 0x2e80 && code <= 0xa4cf) ||
		(code >= 0xac00 && code <= 0xd7a3) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0xfe10 && code <= 0xfe19) ||
		(code >= 0xfe30 && code <= 0xfe6f) ||
		(code >= 0xff00 && code <= 0xff60) ||
		(code >= 0xffe0 && code <= 0xffe6) ||
		(code >= 0x1f300 && code <= 0x1faff) ||
		(code >= 0x20000 && code <= 0x3fffd)
	) return 2;
	return 1;
}

function visibleWidth(text: string): number {
	return Array.from(text.replace(ANSI_ESCAPE_RE, "")).reduce((width, char) => width + charDisplayWidth(char), 0);
}

function truncateToWidth(text: string, width: number): string {
	if (width <= 0) return "";
	let used = 0;
	let out = "";
	for (const char of Array.from(text)) {
		const next = used + charDisplayWidth(char);
		if (next > width) break;
		out += char;
		used = next;
	}
	return out;
}

function optionLabel(s: Suggestion, index: number): string {
	const reason = s.reason ? ` — ${s.reason}` : "";
	return `${index + 1}. ${s.prompt}${reason}`;
}

export function isDestructivePrompt(prompt: string): boolean {
	return /\b(rm\s+-rf|git\s+reset|git\s+clean|drop\s+table|delete\s+from|truncate\b|deploy\b|migration\b|migrate\b)|삭제|초기화|배포|마이그레이션/i.test(prompt);
}

function rememberHistory(prompt: string, selection: string): void {
	history.push({ at: new Date().toISOString(), prompt, selection });
	history.splice(0, Math.max(0, history.length - 20));
}

function helpText(): string {
	return `pi-autoprompt commands\n\n/autoprompt on|off\n/autoprompt loop on|off\n/autoprompt timeout <seconds>\n/autoprompt mode normal|conservative\n/autoprompt cancel\n/autoprompt history\n/autoprompt now\n/autoprompt status\n/autoprompt reset-stats\n/autoprompt doctor\n/autoprompt help`;
}

function zeroCacheReasons(ctx: ExtensionContext): string[] {
	if (lastDebug?.cacheRead) return [];
	return [
		cacheHealth.requests <= 1 ? "첫 시도/워밍업 단계라 cacheRead 0은 정상일 수 있음" : "반복 요청에서도 cacheRead가 0이면 TTL 만료 또는 provider 캐시 미지원 가능성",
		lastDebug?.rawUsage ? "usage는 왔지만 cacheRead 필드가 없음: 모델/proxy가 캐시 읽기 토큰을 보고하지 않을 수 있음" : "usage 자체가 없거나 provider가 토큰 사용량을 숨김",
		isOpenAICompatibleModel(ctx) && !getMainSessionCacheKey(ctx)
			? "OpenAI 호환 모델인데 sessionId 기반 prompt_cache_key가 비어 있음"
			: "프롬프트 prefix가 provider 캐시 최소 길이/TTL 조건을 못 맞췄을 수 있음",
	];
}

function buildDoctorReport(ctx: ExtensionContext): Record<string, unknown> {
	const sessionId = getMainSessionId(ctx);
	return {
		enabled,
		loop: { enabled: loopEnabled },
		timeoutSeconds,
		mode: suggestionMode,
		projectSettingsKey: ctx.cwd,
		currentModel: modelLabel(ctx),
		cacheDecision: {
			currentCacheKey: getMainSessionCacheKey(ctx),
			sessionId,
			cacheHitRate: formatCacheHitRate(),
			lastExtracted: lastDebug
				? {
						cacheRead: lastDebug.cacheRead,
						cacheWrite: lastDebug.cacheWrite,
						totalInputTokens: lastDebug.totalInputTokens,
					}
				: undefined,
			lastRawUsage: lastDebug?.rawUsage,
			zeroCacheReadHints: zeroCacheReasons(ctx),
		},
		lastDebug,
		recentHistory: history.slice(-10),
	};
}

const AUTOPROMPT_SEND_RETRY_MS = 100;
const AUTOPROMPT_SEND_MAX_ATTEMPTS = 300;

function isAgentAlreadyProcessingError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return message.includes("Agent is already processing") || message.includes("streamingBehavior") || message.includes("deliverAs");
}

export function sendAutopromptMessage(pi: Pick<ExtensionAPI, "sendUserMessage">, ctx: Pick<ExtensionContext, "isIdle">, message: string, attempt = 0): void {
	if (!ctx.isIdle()) {
		if (attempt >= AUTOPROMPT_SEND_MAX_ATTEMPTS) return;
		setTimeout(() => sendAutopromptMessage(pi, ctx, message, attempt + 1), AUTOPROMPT_SEND_RETRY_MS);
		return;
	}
	try {
		pi.sendUserMessage(message);
	} catch (error) {
		if (!isAgentAlreadyProcessingError(error) || attempt >= AUTOPROMPT_SEND_MAX_ATTEMPTS) throw error;
		setTimeout(() => sendAutopromptMessage(pi, ctx, message, attempt + 1), AUTOPROMPT_SEND_RETRY_MS);
	}
}

async function selectAutopromptChoice(ctx: ExtensionContext, title: string, options: string[]): Promise<string | undefined> {
	const mode = (ctx as ExtensionContext & { mode?: string }).mode;
	if (mode !== "tui") {
		return ctx.ui.select(title, options, { timeout: timeoutSeconds * 1000 });
	}

	const baseTitle = title.replace(/\s*\(\d+s 후 1번 자동 실행\)$/, "");
	const result = await ctx.ui.custom<{ choice?: string; timedOut: boolean }>((tui, theme, keybindings, done) => {
		let selectedIndex = 0;
		let remainingSeconds = Math.ceil(timeoutSeconds);
		let countdownActive = true;
		let cachedLines: string[] | undefined;
		let cachedWidth: number | undefined;
		let completed = false;

		const finish = (choice: string | undefined, timedOut = false) => {
			if (completed) return;
			completed = true;
			done({ choice, timedOut });
		};

		const refresh = () => {
			cachedLines = undefined;
			cachedWidth = undefined;
			tui.requestRender();
		};

		const stopCountdownForUserInput = () => {
			if (!countdownActive) return;
			countdownActive = false;
			refresh();
		};

		const intervalId = setInterval(() => {
			if (!countdownActive) return;
			remainingSeconds--;
			refresh();
			if (remainingSeconds <= 0) finish(options[0], true);
		}, 1000);

		function handleInput(data: string) {
			if (keybindings.matches(data, "tui.select.up") || data === "k") {
				stopCountdownForUserInput();
				selectedIndex = Math.max(0, selectedIndex - 1);
				refresh();
				return;
			}
			if (keybindings.matches(data, "tui.select.down") || data === "j") {
				stopCountdownForUserInput();
				selectedIndex = Math.min(options.length - 1, selectedIndex + 1);
				refresh();
				return;
			}
			if (keybindings.matches(data, "tui.select.confirm") || data === "\n" || data === "\r") {
				finish(options[selectedIndex]);
				return;
			}
			if (keybindings.matches(data, "tui.select.cancel")) {
				finish(undefined);
			}
		}

		function render(width = 80): string[] {
			const renderWidth = Math.max(1, width);
			if (cachedLines && cachedWidth === renderWidth) return cachedLines;
			const renderedTitle = countdownActive ? `${baseTitle} (${remainingSeconds}s 후 1번 자동 실행)` : `${baseTitle} (자동 실행 일시 중지)`;
			const lines = [theme.fg("accent", truncateToWidth(renderedTitle, renderWidth)), ""];
			for (let i = 0; i < options.length; i++) {
				const selected = i === selectedIndex;
				const prefix = selected ? "→ " : "  ";
				const optionWidth = Math.max(0, renderWidth - visibleWidth(prefix));
				const option = truncateToWidth(options[i], optionWidth);
				lines.push(selected ? `${theme.fg("accent", prefix)}${theme.fg("accent", option)}` : `${prefix}${theme.fg("text", option)}`);
			}
			lines.push("", theme.fg("dim", truncateToWidth("↑↓ navigate (stops auto-run) • Enter select • Esc cancel", renderWidth)));
			cachedWidth = renderWidth;
			cachedLines = lines;
			return lines;
		}

		return {
			render,
			handleInput,
			invalidate: () => {
				cachedLines = undefined;
				cachedWidth = undefined;
			},
			dispose: () => clearInterval(intervalId),
		};
	});

	return result.timedOut ? options[0] : result.choice;
}

export default function (pi: ExtensionAPI) {
	process.env[PI_CACHE_RETENTION_ENV] = "long";
	restoreSettings();

	pi.on("before_agent_start", (event) => {
		restoreSettings(process.cwd());
		if (!enabled) return undefined;
		return { systemPrompt: buildAutopromptSystemPrompt(event.systemPrompt) };
	});

	pi.registerCommand("autoprompt", {
		description: "Configure pi-autoprompt: help|on|off|loop on|off|timeout <seconds>|mode normal|conservative|cancel|history|now|status|reset-stats|doctor",
		handler: async (args, ctx) => {
			restoreSettings(ctx.cwd);
			const [cmd, value] = args.trim().split(/\s+/, 2);
			if (cmd === "on") {
				enabled = true;
				loopEnabled = true;
				runtimeEnabledOverride = true;
				runtimeLoopOverride = true;
				cacheHealth.requests = 0;
				cacheHealth.hits = 0;
				cacheHealth.cachedInputTokens = 0;
				cacheHealth.totalInputTokens = 0;
				cacheWarningShown = false;
			} else if (cmd === "off") {
				enabled = false;
				loopEnabled = false;
				runtimeEnabledOverride = false;
				runtimeLoopOverride = false;
			}
			else if (cmd === "loop") {
				if (value === "on") {
					loopEnabled = true;
					runtimeLoopOverride = true;
				} else if (value === "off") {
					loopEnabled = false;
					runtimeLoopOverride = false;
				}
				else {
					ctx.ui.notify("Usage: /autoprompt loop on|off", "warning");
					return;
				}
			} else if (cmd === "reset-stats") {
				cacheHealth.requests = 0;
				cacheHealth.hits = 0;
				cacheHealth.cachedInputTokens = 0;
				cacheHealth.totalInputTokens = 0;
				cacheWarningShown = false;
			} else if (cmd === "timeout") {
				const next = Number(value);
				if (!Number.isFinite(next) || next <= 0) {
					ctx.ui.notify("Usage: /autoprompt timeout <seconds>", "warning");
					return;
				}
				timeoutSeconds = next;
			} else if (cmd === "mode") {
				if (value !== "normal" && value !== "conservative") {
					ctx.ui.notify("Usage: /autoprompt mode normal|conservative", "warning");
					return;
				}
				suggestionMode = value;
			} else if (cmd === "cancel") {
				cancelRequested = true;
				ctx.ui.notify("pi-autoprompt: 다음 자동 실행을 취소합니다.", "info");
				return;
			} else if (cmd === "history") {
				await ctx.ui.editor("pi-autoprompt history", history.length ? history.map((h) => `${h.at} [${h.selection}] ${h.prompt}`).join("\n") : "no history");
				return;
			} else if (cmd === "help" || !cmd) {
				await ctx.ui.editor("pi-autoprompt help", helpText());
				return;
			} else if (cmd === "now") {
				await handleAutoprompt(pi, ctx);
				return;
			} else if (cmd === "doctor") {
				const report = JSON.stringify(buildDoctorReport(ctx), null, 2);
				await ctx.ui.editor("pi-autoprompt doctor", report);
				return;
			} else if (cmd && cmd !== "status") {
				ctx.ui.notify("Usage: /autoprompt help", "warning");
				return;
			}
			saveSettings(ctx.cwd);
			ctx.ui.notify(
				`pi-autoprompt: ${enabled ? "on" : "off"}, loop=${loopEnabled ? "on" : "off"}, timeout=${timeoutSeconds}s, mode=${suggestionMode}, cache-hit-rate=${formatCacheHitRate()}`,
				"info",
			);
		},
	});

	pi.on("agent_end", async (_event, ctx) => {
		restoreSettings(ctx.cwd);
		if (!enabled || busy) return;
		if (skipNextAgentEnd && !loopEnabled) {
			skipNextAgentEnd = false;
			return;
		}
		skipNextAgentEnd = false;
		await handleAutoprompt(pi, ctx);
	});
}

async function handleAutoprompt(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	if (busy) return;
	restoreSettings(ctx.cwd);
	busy = true;
	cancelRequested = false;
	try {
		const lastAssistant = getLastAssistantMessage(ctx);
		if (lastAssistant) {
			const beforeRequests = cacheHealth.requests;
			recordCacheRequest({ cacheRead: extractCacheRead(lastAssistant), totalInput: extractTotalInputTokens(lastAssistant) });
			if (beforeRequests === 0 && cacheHealth.hits === 0) ctx.ui.notify("pi-autoprompt: 첫 시도라 cacheRead 0은 정상입니다. 다음 작업은 계속 진행합니다.", "info");
			warnIfCacheHitRateIsLow(ctx);
		}

		const suggestions = parseSuggestionsFromAssistant(lastAssistant ? textFromContent(lastAssistant.content).trim() : "");
		if (suggestions.length === 0) {
			ctx.ui.notify("pi-autoprompt: 꼭 해야 할 다음 작업이 없어 현재 루프를 종료합니다.", "info");
			return;
		}
		const customOption = "직접 입력...";
		const stopOption = "중지";
		const options = [...suggestions.map(optionLabel), customOption, stopOption];
		const choice = await selectAutopromptChoice(ctx, `pi-autoprompt: 다음 작업 선택 (${timeoutSeconds}s 후 1번 자동 실행)`, options);

		let promptToSend: string | undefined;
		if (choice === stopOption) {
			ctx.ui.notify("pi-autoprompt: 현재 루프를 중지합니다.", "info");
			return;
		} else if (choice === customOption) {
			const customPrompt = await ctx.ui.input("pi-autoprompt: 직접 실행할 다음 작업 프롬프트를 입력하세요", "다음 작업...");
			promptToSend = customPrompt?.trim();
		} else {
			const selectedIndex = choice ? options.indexOf(choice) : 0;
			const selected = suggestions[selectedIndex >= 0 && selectedIndex < suggestions.length ? selectedIndex : 0];
			promptToSend = selected?.prompt;
		}
		if (!promptToSend) return;
		if (cancelRequested) {
			ctx.ui.notify("pi-autoprompt: 취소되었습니다.", "info");
			return;
		}
		if (isDestructivePrompt(promptToSend)) {
			const confirmed = await ctx.ui.confirm("pi-autoprompt", "삭제/배포/마이그레이션 등 위험 작업으로 보입니다. 실행할까요?");
			if (!confirmed) return;
		}

		warnIfCacheHitRateIsLow(ctx);

		skipNextAgentEnd = !loopEnabled;
		const message = `${AUTOPROMPT_MARKER}\n${promptToSend}`;
		rememberHistory(promptToSend, choice === customOption ? "custom" : "auto/select");
		saveSettings(ctx.cwd);
		sendAutopromptMessage(pi, ctx, message);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(`pi-autoprompt error: ${message}`, "warning");
	} finally {
		busy = false;
	}
}
