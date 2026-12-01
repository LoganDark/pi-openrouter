// api.ts — read-only lookups in OpenRouter's catalog (which providers serve a
// model, at what price, tier and speed, and which endpoints are ZDR), cached
// for the session. Only the per-model endpoint lookup sends the key: without
// one OpenRouter leaves the throughput figures out.

import { isRecord } from './config.ts'

const TIMEOUT_MS = 15_000
// want(): lookups in flight at once, and how many more may wait
const PARALLEL = 4
const BACKLOG = 40

/// One provider's offer of a model.
export interface Endpoint {
	/// slug accepted by provider.only, e.g. 'deepinfra/fp8' or 'openai/flex'
	tag: string
	providerName: string
	/// service tier the endpoint serves; null for the standard tier
	tier: string | null
	quantization: string | null
	/// $ per 1M tokens
	promptPrice: number | null
	completionPrice: number | null
	/// median tokens per second over the last 30 minutes
	throughput: number | null
}

export interface ProviderInfo {
	name: string
	slug: string
}

/// ZDR-eligible endpoint tags per model id. The flag is true for endpoints
/// that only qualify when the account allows safety retention.
export type ZdrIndex = Map<string, Map<string, boolean>>

/// The provider part of an endpoint slug: 'deepinfra' for 'deepinfra/fp8'.
export function providerSlug(tag: string): string {
	const cut = tag.indexOf('/')
	return cut === -1 ? tag : tag.slice(0, cut)
}

/// Whether provider.only: [slug] lets the endpoint serve a request. A slug
/// matches every endpoint it is a prefix of; a tier endpoint answers to its
/// standard sibling's slug ('openai/flex' to 'openai') once the tier is asked
/// for. A null slug pins nothing.
export function admits(slug: string | null, endpoint: Endpoint): boolean {
	if (slug === null || endpoint.tag === slug) return true
	const cut = endpoint.tier === null ? -1 : endpoint.tag.lastIndexOf('/')
	const tag = cut === -1 ? endpoint.tag : endpoint.tag.slice(0, cut)
	return tag === slug || tag.startsWith(`${slug}/`)
}

/// The service tiers on offer among the endpoints a slug admits.
export function tiersOffered(endpoints: Endpoint[], slug: string | null): string[] {
	const tiers = new Set<string>()
	for (const endpoint of endpoints) {
		if (endpoint.tier !== null && admits(slug, endpoint)) tiers.add(endpoint.tier)
	}
	return [...tiers]
}

function perMillion(value: unknown): number | null {
	const price = typeof value === 'string' ? Number(value) * 1_000_000 : Number.NaN
	return Number.isFinite(price) && price >= 0 ? price : null
}

function parseEndpoint(value: unknown): Endpoint[] {
	if (!isRecord(value) || typeof value['tag'] !== 'string') return []
	const { provider_name: name, service_tier: tier, quantization, pricing, throughput_last_30m: speed } = value
	const prices = isRecord(pricing) ? pricing : {}
	// percentiles; p50 is the median
	const median = isRecord(speed) ? speed['p50'] : undefined
	return [
		{
			tag: value['tag'],
			providerName: typeof name === 'string' ? name : providerSlug(value['tag']),
			tier: typeof tier === 'string' ? tier : null,
			quantization: typeof quantization === 'string' && quantization !== 'unknown' ? quantization : null,
			promptPrice: perMillion(prices['prompt']),
			completionPrice: perMillion(prices['completion']),
			throughput: typeof median === 'number' && median > 0 ? median : null
		}
	]
}

function list(value: unknown): unknown[] {
	return Array.isArray(value) ? (value as unknown[]) : []
}

export class Catalog {
	/// called whenever a lookup started by want() finishes
	onLoad?: () => void

	private readonly baseUrl: string
	private readonly key: () => Promise<string | undefined>
	private readonly endpointLists = new Map<string, Promise<Endpoint[]>>()
	private readonly modelLists = new Map<string, Promise<string[]>>()
	private readonly loadedEndpoints = new Map<string, Endpoint[]>()
	private providerList: Promise<ProviderInfo[]> | undefined
	private zdrIndex: Promise<ZdrIndex> | undefined
	private loadedZdr: ZdrIndex | undefined
	// want(): models waiting their turn, how many are loading, and the ones that failed
	private readonly wanted: string[] = []
	private readonly unavailable = new Set<string>()
	private loading = 0

	/// `key` resolves the OpenRouter API key, if there is one.
	constructor(baseUrl: string, key: () => Promise<string | undefined>) {
		this.baseUrl = baseUrl.replace(/\/+$/, '')
		this.key = key
	}

	/// Every provider OpenRouter routes to, by slug.
	providers(): Promise<ProviderInfo[]> {
		if (!this.providerList) {
			this.providerList = this.get('/providers').then((data) =>
				list(data)
					.flatMap((value) =>
						isRecord(value) && typeof value['name'] === 'string' && typeof value['slug'] === 'string'
							? [{ name: value['name'], slug: value['slug'] }]
							: []
					)
					.sort((a, b) => a.slug.localeCompare(b.slug))
			)
			this.providerList.catch(() => {
				this.providerList = undefined
			})
		}
		return this.providerList
	}

	/// The endpoints serving a model, in OpenRouter's order.
	endpoints(model: string): Promise<Endpoint[]> {
		return cached(this.endpointLists, model, async () => {
			const path = model.split('/').map(encodeURIComponent).join('/')
			const key = await this.key().catch(() => undefined)
			const data = await this.get(`/models/${path}/endpoints`, key ? { Authorization: `Bearer ${key}` } : {})
			const endpoints = list(isRecord(data) ? data['endpoints'] : undefined).flatMap(parseEndpoint)
			this.loadedEndpoints.set(model, endpoints)
			return endpoints
		})
	}

	/// Starts endpoints() for a row that shows figures from it, without making
	/// the caller wait: a few lookups run at a time, the latest ask first, so
	/// scrolling a long list loads what is on screen and drops what went by.
	want(model: string): void {
		const known = this.loadedEndpoints.has(model) || this.endpointLists.has(model) || this.unavailable.has(model)
		if (known || this.wanted.includes(model)) return
		this.wanted.push(model)
		if (this.wanted.length > BACKLOG) this.wanted.shift()
		this.pump()
	}

	private pump(): void {
		while (this.loading < PARALLEL) {
			const model = this.wanted.pop()
			if (model === undefined) return
			this.loading++
			this.endpoints(model)
				.catch(() => {
					// not retried here: a row asks again on every render
					this.unavailable.add(model)
				})
				.then(() => {
					this.loading--
					this.onLoad?.()
					this.pump()
				})
		}
	}

	/// The ids of the models a provider serves. The filter takes the
	/// provider's display name; OpenRouter does not match slugs here.
	modelsOf(provider: ProviderInfo): Promise<string[]> {
		return cached(this.modelLists, provider.slug, async () => {
			const data = await this.get(`/models?providers=${encodeURIComponent(provider.name)}`)
			return list(data).flatMap((value) => (isRecord(value) && typeof value['id'] === 'string' ? [value['id']] : []))
		})
	}

	/// Which endpoints may serve requests that require ZDR. About 1 MB.
	zdr(): Promise<ZdrIndex> {
		if (!this.zdrIndex) {
			this.zdrIndex = this.get('/endpoints/zdr').then((data) => {
				const index: ZdrIndex = new Map()
				for (const value of list(data)) {
					if (!isRecord(value) || typeof value['model_id'] !== 'string' || typeof value['tag'] !== 'string') continue
					let tags = index.get(value['model_id'])
					if (!tags) index.set(value['model_id'], (tags = new Map()))
					tags.set(value['tag'], value['safety_retention'] === true)
				}
				this.loadedZdr = index
				return index
			})
			this.zdrIndex.catch(() => {
				this.zdrIndex = undefined
			})
		}
		return this.zdrIndex
	}

	/// endpoints() if it already resolved; for render paths, which cannot wait
	peekEndpoints(model: string): Endpoint[] | undefined {
		return this.loadedEndpoints.get(model)
	}

	peekZdr(): ZdrIndex | undefined {
		return this.loadedZdr
	}

	private async get(path: string, headers: Record<string, string> = {}): Promise<unknown> {
		const response = await fetch(`${this.baseUrl}${path}`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
		if (!response.ok) throw new Error(`OpenRouter answered ${response.status} for ${path}`)
		const body: unknown = await response.json()
		if (!isRecord(body)) throw new Error(`OpenRouter sent no object for ${path}`)
		return body['data']
	}
}

/// Failed lookups are forgotten, so the next call tries again.
function cached<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
	let entry = cache.get(key)
	if (!entry) {
		entry = load()
		cache.set(key, entry)
		entry.catch(() => cache.delete(key))
	}
	return entry
}
