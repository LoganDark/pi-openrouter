// openrouter — choose how OpenRouter serves the session's model: which
// provider (or auto, optionally sorted by price, throughput or latency), which
// service tier, and whether ZDR endpoints are required. A model's routing is
// remembered until changed; model + provider + tier can be saved as a preset.
//
//   /openrouter                              open the panel
//   /openrouter purge                        drop the cached model list, fetch it again
//   /openrouter <model> [provider] [tier]    route directly; tab completes presets
//     provider: auto, auto:price, auto:throughput, auto:latency or a slug;
//               a tier endpoint tag such as openai/fast pins only that endpoint
//     tier:     auto, default, flex, priority, ultrafast, ...
//     a model alone keeps the routing it had last
//
// The choices are written into each request for the session's model as
// provider.only / provider.sort / provider.zdr and service_tier. They are
// also kept as the settings applied last, so a session that starts with no
// history begins with them. State lives in <agent dir>/openrouter.json.
//
// The models themselves come from OpenRouter: pi's snapshot of them, taken
// when pi was built, and pi.dev's overlay of that snapshot are replaced by the
// list the extension fetched. It keeps that list, and which provider serves
// which of its models, in <agent dir>/openrouter-models.json.

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { AnyModel, Api, Model, Provider } from '@earendil-works/pi-ai'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import { Catalog } from './api.ts'
import { fetchModels, modelsCachePath, readModelsCache, writeModelsCache, writeProviders } from './models.ts'
import {
	type Config,
	configPath,
	DEFAULT_ROUTING,
	isRecord,
	type Preset,
	presetLabel,
	providerLabel,
	readConfig,
	type Routing,
	SORTS,
	samePreset,
	setRouting,
	slugOf,
	sortOf,
	updateConfig
} from './config.ts'
import { createPanel } from './panel.ts'

const PROVIDER = 'openrouter'
const BASE_URL = 'https://openrouter.ai/api/v1'

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

/// A preset as command arguments: 'openai/gpt-5 openai flex'.
function presetArgs(preset: Preset): string {
	return `${preset.model} ${preset.provider ?? 'auto'} ${preset.tier ?? 'auto'}`
}

/// Whether the session has no history yet. A continued, resumed or forked
/// session has one, and keeps the model its transcript names.
function startsFresh(ctx: ExtensionContext): boolean {
	return !ctx.sessionManager.getBranch().some((entry) => entry.type === 'message')
}

/// OpenRouter's provider as pi built it: its auth, its streaming and image and
/// classifier implementations. Only the models are replaced.
let baseProvider: Provider | undefined
function openRouterProvider(): Provider {
	baseProvider ??= builtinProviders().find((provider) => provider.id === PROVIDER)
	if (!baseProvider) throw new Error(`pi has no ${PROVIDER} provider`)
	return baseProvider
}

/// Whether pi emulates this model's tool calls in text (compat.toolCalling).
/// Models without the field call tools natively.
function emulatesTools(model: { compat?: unknown } | undefined): boolean {
	const compat = model?.compat as { toolCalling?: string } | undefined
	return compat?.toolCalling === 'text'
}

export default async function (pi: ExtensionAPI) {
	let config: Config = { zdr: false, default: null, routing: {}, presets: [] }
	let catalog: Catalog | undefined

	/// Makes a fetched list the models pi serves for OpenRouter.
	function serve(models: AnyModel[]): void {
		const chat = models.filter((model): model is Model<Api> => (model.type ?? 'chat') === 'chat')
		pi.registerProvider({ ...openRouterProvider(), getModels: () => chat, getAllModels: () => models })
	}

	// The cache keeps startup off the network; the first run has none, so it asks
	// OpenRouter rather than falling back on pi's snapshot.
	let cached: AnyModel[] | undefined
	try {
		cached = readModelsCache()?.models
	} catch {
		// an unreadable cache is fetched over below
	}
	if (cached) {
		serve(cached)
	} else {
		try {
			serve(writeModelsCache(await fetchModels(BASE_URL, undefined)).models)
		} catch {
			// offline on the first run: pi's own OpenRouter models stand in until a purge
		}
	}

	function load(ctx: ExtensionContext): void {
		try {
			config = readConfig()
		} catch (error) {
			ctx.ui.notify(`openrouter: cannot read ${configPath()}: ${messageOf(error)}`, 'error')
		}
	}

	function update(ctx: ExtensionContext, change: (config: Config) => void): boolean {
		try {
			config = updateConfig(change)
			return true
		} catch (error) {
			ctx.ui.notify(`openrouter: cannot save ${configPath()}: ${messageOf(error)}`, 'error')
			return false
		}
	}

	/// The session's model id if OpenRouter serves it.
	function currentModel(ctx: ExtensionContext): string | null {
		return ctx.model?.provider === PROVIDER ? ctx.model.id : null
	}

	/// The OpenRouter models pi can use.
	function availableModels(ctx: ExtensionContext): Model<Api>[] {
		return ctx.modelRegistry.getAvailable().filter((model) => model.provider === PROVIDER)
	}

	/// The catalog for the session's OpenRouter endpoint, created on first use.
	/// Its provider lists live in the model cache, so a preload costs what it
	/// asks OpenRouter only once.
	function ensureCatalog(ctx: ExtensionContext): Catalog {
		catalog ??= new Catalog(
			ctx.modelRegistry.getProvider(PROVIDER)?.baseUrl ?? BASE_URL,
			() => ctx.modelRegistry.getApiKeyForProvider(PROVIDER),
			{
				read: () => {
					const cache = readModelsCache()
					return cache ? new Map(Object.entries(cache.providers ?? {})) : undefined
				},
				write: (providers) => writeProviders(providers)
			}
		)
		return catalog
	}

	function routingOf(model: string | null): Routing {
		return (model === null ? undefined : config.routing[model]) ?? DEFAULT_ROUTING
	}

	function showStatus(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return
		const model = currentModel(ctx)
		const { provider, tier } = routingOf(model)
		const parts =
			model === null
				? []
				: [
						provider === null ? null : providerLabel(provider),
						tier,
						config.zdr ? 'zdr' : null,
						emulatesTools(ctx.model) ? 'text tools' : null
					].filter((part) => part !== null)
		ctx.ui.setStatus(PROVIDER, parts.length > 0 ? ctx.ui.theme.fg('dim', `openrouter: ${parts.join(' · ')}`) : undefined)
	}

	async function apply(ctx: ExtensionContext, target: Preset): Promise<boolean> {
		const model = ctx.modelRegistry.find(PROVIDER, target.model)
		if (!model) {
			ctx.ui.notify(`openrouter: pi knows no OpenRouter model ${target.model}`, 'error')
			return false
		}
		if (currentModel(ctx) !== model.id && !(await pi.setModel(model))) {
			ctx.ui.notify('openrouter: no API key for OpenRouter; use /login openrouter', 'error')
			return false
		}
		const saved = update(ctx, (next) => {
			setRouting(next, target)
			next.default = target
		})
		showStatus(ctx)
		return saved
	}

	async function applyArgs(ctx: ExtensionContext, words: string[]): Promise<void> {
		const [model, provider, tier] = words
		if (model === undefined || words.length > 3) {
			ctx.ui.notify('usage: /openrouter [<model> [auto|auto:<sort>|<provider>] [auto|<tier>]]', 'error')
			return
		}
		const sort = sortOf(provider ?? null)
		if (sort !== null && !SORTS.some((known) => known === sort)) {
			ctx.ui.notify(`openrouter: unknown sort ${sort}; use ${SORTS.join(', ')}`, 'error')
			return
		}
		const target: Preset =
			provider === undefined
				? { model, ...routingOf(model) }
				: {
						model,
						provider: provider === 'auto' ? null : provider,
						// 'fast' is OpenRouter's other spelling of priority
						tier: tier === undefined || tier === 'auto' ? null : tier === 'fast' ? 'priority' : tier
					}
		if (await apply(ctx, target)) ctx.ui.notify(`openrouter: ${presetLabel(target)}`, 'info')
	}

	/// Drops the cached model list, asks OpenRouter for it again and serves the
	/// answer, so models published since the cache was written become selectable
	/// without a restart.
	async function refreshCatalog(ctx: ExtensionContext): Promise<void> {
		const path = modelsCachePath()
		try {
			const baseUrl = ctx.modelRegistry.getProvider(PROVIDER)?.baseUrl ?? BASE_URL
			const key = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER)
			const models = await fetchModels(baseUrl, key)
			writeModelsCache(models)
			serve(models)
			// every lookup described the old list: providers, endpoints, ZDR
			catalog?.reset()
			ctx.ui.notify(`openrouter: cached ${models.length} models in ${path}`, 'info')
		} catch (error) {
			ctx.ui.notify(`openrouter: cannot fetch ${path}: ${messageOf(error)}`, 'error')
		}
	}

	async function openPanel(ctx: ExtensionCommandContext): Promise<void> {
		const models = () => availableModels(ctx)
		if (models().length === 0) {
			ctx.ui.notify('openrouter: no OpenRouter models available; use /login openrouter', 'warning')
			return
		}
		// honors a configured base URL, such as a regional endpoint; the key goes
		// where pi's own OpenRouter requests send it
		const lookups = ensureCatalog(ctx)

		await ctx.ui.custom<void>((tui, theme, keybindings, done) =>
			createPanel({
				tui,
				theme,
				keybindings,
				catalog: lookups,
				models,
				current: () => {
					const model = currentModel(ctx)
					return { model, routing: routingOf(model), zdr: config.zdr, presets: config.presets }
				},
				apply: (target) => apply(ctx, target),
				setZdr: (zdr) => {
					update(ctx, (next) => {
						next.zdr = zdr
					})
					showStatus(ctx)
				},
				refreshCatalog: () => refreshCatalog(ctx),
				savePreset: (preset) => {
					update(ctx, (next) => {
						if (!next.presets.some((other) => samePreset(other, preset))) next.presets.push(preset)
					})
				},
				deletePreset: (preset) => {
					update(ctx, (next) => {
						next.presets = next.presets.filter((other) => !samePreset(other, preset))
					})
				},
				close: () => done()
			})
		)
		showStatus(ctx)
	}

	pi.on('session_start', async (_event, ctx) => {
		load(ctx)
		// a new session picks up where the last one left off; a continued one
		// keeps the model its transcript names
		const target = config.default
		if (target !== null && startsFresh(ctx)) await apply(ctx, target)
		showStatus(ctx)
	})

	pi.on('model_select', (_event, ctx) => {
		showStatus(ctx)
	})

	pi.on('before_provider_request', (event, ctx) => {
		// The event names no model. Only requests for the session's own model
		// are known to go to OpenRouter and to match the routing chosen for it;
		// side requests to other models pass through untouched.
		const model = currentModel(ctx)
		const payload = event.payload
		if (model === null || !isRecord(payload) || payload['model'] !== model) return

		const { provider, tier } = routingOf(model)
		const slug = slugOf(provider)
		const sort = sortOf(provider)
		if (slug === null && sort === null && tier === null && !config.zdr) return

		// keeps what pi already put there, e.g. compat.openRouterRouting
		const routing: Record<string, unknown> = isRecord(payload['provider']) ? { ...payload['provider'] } : {}
		if (slug !== null) routing['only'] = [slug]
		if (sort !== null) routing['sort'] = sort
		if (config.zdr) routing['zdr'] = true

		const next: Record<string, unknown> = { ...payload }
		if (Object.keys(routing).length > 0) next['provider'] = routing
		if (tier !== null) next['service_tier'] = tier
		return next
	})

	pi.registerCommand('openrouter', {
		description: 'OpenRouter routing: model, provider, service tier, ZDR and presets',
		getArgumentCompletions: (prefix) => {
			const wanted = prefix.toLowerCase().split(/\s+/).filter(Boolean)
			const items = config.presets
				.map((preset) => ({ value: presetArgs(preset), label: presetLabel(preset) }))
				.filter((item) => wanted.every((word) => item.value.includes(word)))
			return items.length > 0 ? items : null
		},
		handler: async (args, ctx) => {
			// another session may have saved presets or routing since
			load(ctx)
			const words = args.trim().split(/\s+/).filter(Boolean)
			if (words[0] === 'purge' && words.length === 1) {
				await refreshCatalog(ctx)
			} else if (words.length > 0) {
				await applyArgs(ctx, words)
			} else if (ctx.mode === 'tui') {
				await openPanel(ctx)
			} else {
				const model = currentModel(ctx)
				ctx.ui.notify(
					model === null
						? 'openrouter: the current model is not an OpenRouter model'
						: `openrouter: ${presetLabel({ model, ...routingOf(model) })}${config.zdr ? ' · zdr' : ''}`,
					'info'
				)
			}
			showStatus(ctx)
		}
	})
}
