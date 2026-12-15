// models.ts — OpenRouter's own model list. pi carries a catalog snapshot taken
// when it was built and, online, overlays a pi.dev copy of that snapshot;
// neither knows about a model OpenRouter published since. So the extension asks
// OpenRouter itself, keeps the answer in <agent dir>/openrouter-models.json so a
// session starts without the network, and serves it as the provider's catalog.

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
	AnyModel,
	ClassifierModel,
	ImageModel,
	Model,
	ModelCost,
	ModelCostTier,
	OpenAICompletionsCompat,
	ThinkingLevelMap
} from '@earendil-works/pi-ai'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { isRecord } from './config.ts'

const PROVIDER = 'openrouter'
const TIMEOUT_MS = 20_000

/// OpenRouter's per-token prices, as decimal strings.
interface Pricing {
	prompt?: string
	completion?: string
	input_cache_read?: string
	input_cache_write?: string
	/// image output tokens; `completion` then prices the text of the same response
	image_output?: string
	overrides?: PricingOverride[]
}

/// A conditional price. `min_prompt_tokens` selects prompt-length pricing;
/// the `utc_*` fields select time-of-day pricing, which pi cannot express.
interface PricingOverride {
	min_prompt_tokens?: number
	utc_start?: number
	utc_end?: number
	utc_days?: string[]
	prompt?: string
	completion?: string
	input_cache_read?: string
	input_cache_write?: string
}

/// The fields of a model in GET /models or GET /models/user that pi reads.
interface ListingEntry {
	id: string
	name: string
	supported_parameters?: string[]
	architecture?: { modality?: string; input_modalities?: string[]; output_modalities?: string[] }
	reasoning?: { mandatory?: boolean; supported_efforts?: string[] }
	top_provider?: { context_length?: number | null; max_completion_tokens?: number | null }
	context_length?: number | null
	pricing?: Pricing
}

export interface CatalogCache {
	/// when the models were fetched, in ms since the epoch
	checkedAt: number
	/// OpenRouter's models as pi describes them
	models: AnyModel[]
	/// Which of those models each provider serves, as a preload or an unfold
	/// found it. The model listings do not say who serves a model, so this comes
	/// from asking OpenRouter per provider; ids it no longer lists are dropped.
	providers?: Record<string, string[]>
}

/// The separate file an earlier build kept the provider lists in.
function legacyProviderListsPath(): string {
	return join(getAgentDir(), 'openrouter-providers.json')
}

export function modelsCachePath(): string {
	return join(getAgentDir(), 'openrouter-models.json')
}

function isModel(value: unknown): value is AnyModel {
	if (!isRecord(value)) return false
	const type = value['type']
	return (
		typeof value['id'] === 'string' &&
		typeof value['api'] === 'string' &&
		value['provider'] === PROVIDER &&
		(type === undefined || type === 'chat' || type === 'image' || type === 'classifier')
	)
}

/// provider slug to the ids it serves, with only the ids the cache still lists.
function parseProviders(value: unknown, known: ReadonlySet<string>): Record<string, string[]> {
	if (!isRecord(value)) return {}
	const providers: Record<string, string[]> = {}
	for (const [slug, ids] of Object.entries(value)) {
		if (!Array.isArray(ids)) continue
		providers[slug] = ids.filter((id): id is string => typeof id === 'string' && known.has(id))
	}
	return providers
}

function writeCatalogCache(cache: CatalogCache): void {
	// write-then-rename: a crash mid-write must not leave half a file
	const path = modelsCachePath()
	const temp = `${path}.${process.pid}.tmp`
	writeFileSync(temp, `${JSON.stringify(cache)}\n`)
	renameSync(temp, path)
}

/// The provider lists an earlier build kept beside the models. They are folded
/// into the cache so the requests that fetched them are not repeated.
function adoptLegacyProviders(cache: CatalogCache, known: ReadonlySet<string>): boolean {
	const path = legacyProviderListsPath()
	if (!existsSync(path)) return false
	try {
		const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
		if (isRecord(raw)) {
			const providers = parseProviders(raw['providers'], known)
			if (Object.keys(providers).length > 0) cache.providers = providers
		}
	} catch {
		// an unreadable file only costs the requests again
	}
	rmSync(path, { force: true })
	return true
}

/// The cache, if it holds a model list. Throws when the file exists but does
/// not hold a JSON object.
export function readModelsCache(): CatalogCache | undefined {
	const path = modelsCachePath()
	if (!existsSync(path)) return undefined
	const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
	if (!isRecord(raw) || !Array.isArray(raw['models'])) return undefined
	const models = (raw['models'] as unknown[]).filter(isModel)
	if (models.length === 0) return undefined
	const checkedAt = raw['checkedAt']
	const cache: CatalogCache = {
		checkedAt: typeof checkedAt === 'number' ? checkedAt : 0,
		models,
		providers: parseProviders(raw['providers'], new Set(models.map((model) => model.id)))
	}
	if (adoptLegacyProviders(cache, new Set(models.map((model) => model.id)))) writeCatalogCache(cache)
	return cache
}

/// Replaces the cache with a freshly fetched list. The provider lists described
/// the models that were fetched with them, so they go with the old list: the
/// next preload starts by filling in everything again.
export function writeModelsCache(models: AnyModel[]): CatalogCache {
	const cache: CatalogCache = { checkedAt: Date.now(), models }
	writeCatalogCache(cache)
	return cache
}

/// Records what a preload or an unfold learned, keeping the models it belongs to.
export function writeProviders(providers: Map<string, string[]>): void {
	let cache: CatalogCache | undefined
	try {
		cache = readModelsCache()
	} catch {
		// a damaged file is not worth updating: the next fetch replaces it
	}
	if (!cache) return
	const known = new Set(cache.models.map((model) => model.id))
	const pruned = parseProviders(Object.fromEntries(providers), known)
	writeCatalogCache({
		checkedAt: cache.checkedAt,
		models: cache.models,
		...(Object.keys(pruned).length > 0 ? { providers: pruned } : {})
	})
}

/// One listing from OpenRouter; undefined when it answers with anything but
/// a list of models.
async function listing(url: string, key: string | undefined): Promise<ListingEntry[] | undefined> {
	const headers: Record<string, string> = { accept: 'application/json' }
	if (key !== undefined) headers['authorization'] = `Bearer ${key}`
	const response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
	if (!response.ok) return undefined
	const body: unknown = await response.json()
	const data = isRecord(body) ? body['data'] : undefined
	if (!Array.isArray(data)) return undefined
	return (data as unknown[]).filter(
		(entry): entry is ListingEntry =>
			isRecord(entry) && typeof entry['id'] === 'string' && typeof entry['name'] === 'string'
	)
}

function perMillion(value: string | undefined, fallback: number): number {
	const perToken = Number.parseFloat(value ?? '')
	return perToken >= 0 ? Number((perToken * 1_000_000).toFixed(6)) : fallback
}

/// OpenRouter's $/token prices as pi's $/1M tokens: missing, invalid and
/// negative ones are 0, prompt-length overrides become tiers, and rates a tier
/// does not list keep the base price.
function costOf(pricing: Pricing | undefined): ModelCost {
	const base = {
		input: perMillion(pricing?.prompt, 0),
		output: perMillion(pricing?.completion, 0),
		cacheRead: perMillion(pricing?.input_cache_read, 0),
		cacheWrite: perMillion(pricing?.input_cache_write, 0)
	}
	const tiers = (pricing?.overrides ?? []).flatMap((override): ModelCostTier[] => {
		if (
			override.min_prompt_tokens === undefined ||
			override.utc_start !== undefined ||
			override.utc_end !== undefined ||
			override.utc_days !== undefined
		) {
			return []
		}
		return [
			{
				inputTokensAbove: override.min_prompt_tokens,
				input: perMillion(override.prompt, base.input),
				output: perMillion(override.completion, base.output),
				cacheRead: perMillion(override.input_cache_read, base.cacheRead),
				cacheWrite: perMillion(override.input_cache_write, base.cacheWrite)
			}
		]
	})
	return tiers.length > 0 ? { ...base, tiers } : base
}

/// Image tokens often cost 10x the `completion` rate that the same response's
/// text costs.
function imageCostOf(pricing: Pricing | undefined): ModelCost {
	const cost = costOf(pricing)
	return pricing?.image_output === undefined
		? cost
		: { ...cost, imageOutput: perMillion(pricing.image_output, cost.output) }
}

const THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/// OpenRouter reports the efforts a model takes in pi's own names. A model that
/// takes none still hides its off switch when it always reasons.
function thinkingLevels(reasoning: ListingEntry['reasoning']): ThinkingLevelMap | undefined {
	if (!reasoning) return undefined
	const supported = new Set(reasoning.supported_efforts ?? [])
	const takesNone = supported.has('none')
	if (!THINKING_LEVELS.some((level) => supported.has(level)) && !takesNone) {
		return reasoning.mandatory === true ? { off: null } : undefined
	}
	const mandatory = reasoning.mandatory === true
	const map: ThinkingLevelMap = { off: mandatory ? null : 'none' }
	for (const level of THINKING_LEVELS) map[level] = supported.has(level) ? level : null
	return map
}

function modalities(values: string[] | undefined): ('text' | 'image')[] {
	return [...new Set((values ?? []).filter((value): value is 'text' | 'image' => value === 'text' || value === 'image'))]
}

/// what an openai-completions model needs to talk to OpenRouter
function completionsCompat(id: string, tools: boolean): OpenAICompletionsCompat {
	return {
		thinkingFormat: 'openrouter',
		supportsStrictMode: true,
		sendSessionAffinityHeaders: true,
		// Anthropic models reach OpenRouter's cache through their own cache_control blocks
		...(/^~?anthropic\//.test(id) ? { cacheControlFormat: 'anthropic' as const } : {}),
		// DeepSeek V4 models replay their reasoning on every host
		...(id.includes('deepseek-v4') ? { requiresReasoningContentOnAssistantMessages: true } : {}),
		...(tools ? {} : { toolCalling: 'text' as const })
	}
}

/// The base URL of OpenRouter's Anthropic-style endpoint, which has no /v1.
function messagesUrl(baseUrl: string): string {
	return baseUrl.replace(/\/v1\/?$/, '')
}

/// Turns OpenRouter's listings into pi's model definitions: the chat models of
/// the main listing, the image models of the image listing, and the decision
/// models of the classifier listing. An upstream model may appear in several
/// listings; it then gets one entry per operation.
export function buildModels(
	listed: readonly ListingEntry[],
	imageListed: readonly ListingEntry[],
	decisionListed: readonly ListingEntry[],
	baseUrl: string
): AnyModel[] {
	const chat: Model<'anthropic-messages' | 'openai-completions'>[] = []
	for (const model of listed) {
		// image-only and decision models are exposed through their own listings
		const outputs = model.architecture?.output_modalities
		if (outputs !== undefined && !outputs.includes('text')) continue
		const tools = model.supported_parameters?.includes('tools') ?? false
		const input: ('text' | 'image')[] = ['text']
		if (model.architecture?.modality?.includes('image')) input.push('image')
		const thinkingLevelMap = thinkingLevels(model.reasoning)
		// the `~anthropic/...-latest` aliases take OpenRouter's Messages endpoint too
		const messages = /^~?anthropic\//.test(model.id) && !model.id.endsWith(':batch')
		const compat = messages
			? tools
				? undefined
				: { toolCalling: 'text' as const }
			: completionsCompat(model.id, tools)
		chat.push({
			type: 'chat',
			id: model.id,
			name: model.name,
			provider: PROVIDER,
			reasoning: model.supported_parameters?.includes('reasoning') ?? false,
			...(thinkingLevelMap && { thinkingLevelMap }),
			input,
			cost: costOf(model.pricing),
			contextWindow: model.top_provider?.context_length || model.context_length || 4096,
			maxTokens: model.top_provider?.max_completion_tokens || 4096,
			api: messages ? 'anthropic-messages' : 'openai-completions',
			baseUrl: messages ? messagesUrl(baseUrl) : baseUrl,
			...(compat && { compat })
		})
	}

	const images: ImageModel<'openrouter-images'>[] = []
	for (const model of imageListed) {
		if (images.some((entry) => entry.id === model.id)) continue
		const output = modalities(model.architecture?.output_modalities)
		if (!output.includes('image')) continue
		const input = modalities(model.architecture?.input_modalities)
		images.push({
			type: 'image',
			id: model.id,
			name: model.name,
			api: 'openrouter-images',
			provider: PROVIDER,
			baseUrl,
			input: input.length > 0 ? input : ['text'],
			output,
			cost: imageCostOf(model.pricing)
		})
	}

	// decision models such as TypeSafe's Jev come through OpenRouter's System One endpoint
	const classifiers: ClassifierModel<'typesafe-system-one'>[] = []
	for (const model of decisionListed) {
		if (classifiers.some((entry) => entry.id === model.id)) continue
		if (!model.architecture?.output_modalities?.includes('decisions')) continue
		const input = modalities(model.architecture.input_modalities)
		classifiers.push({
			type: 'classifier',
			id: model.id,
			name: model.name,
			api: 'typesafe-system-one',
			provider: PROVIDER,
			baseUrl,
			input: input.length > 0 ? input : ['text'],
			cost: costOf(model.pricing),
			contextWindow: model.top_provider?.context_length || model.context_length || 4096,
			// OpenRouter answers System One `assets` with 200 but drops the images
			compat: { imageInput: 'state-image-urls', sendImageOptInHeader: false }
		})
	}

	return [...chat, ...images, ...classifiers]
}

/// Asks OpenRouter for its whole model list: the models the key may use when
/// there is a key, the public listing otherwise. Decision models are not part of
/// the key's list, so they always come from the public one. Throws when the main
/// listing cannot be read; the image and decision listings only add to it.
export async function fetchModels(baseUrl: string, key: string | undefined): Promise<AnyModel[]> {
	const root = baseUrl.replace(/\/+$/, '')
	const decisions = listing(`${root}/models?output_modalities=decisions`, undefined)

	// the key's own list holds its chat and image models alike
	const personalized = key === undefined ? undefined : await listing(`${root}/models/user`, key)
	if (personalized !== undefined && personalized.length > 0) {
		return buildModels(personalized, personalized, (await decisions) ?? [], root)
	}

	// no key, or a key OpenRouter would not name models for: the public listings
	const [listed, images] = await Promise.all([
		listing(`${root}/models`, undefined),
		listing(`${root}/models?output_modalities=image`, undefined)
	])
	if (listed === undefined || listed.length === 0) throw new Error(`OpenRouter answered no models for ${root}`)
	return buildModels([...listed, ...(images ?? [])], images ?? [], (await decisions) ?? [], root)
}
