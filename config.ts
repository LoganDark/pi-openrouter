// config.ts — the settings applied last, the routing chosen per model and the
// saved presets, kept in <agent dir>/openrouter.json so they outlive the
// session. Every change re-reads the file first: several pi sessions share it.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'

export const SORTS = ['price', 'throughput', 'latency'] as const

/// How requests for one model are routed.
export interface Routing {
	/// null: OpenRouter's default routing. 'auto:<sort>': any provider, tried
	/// in that order. Otherwise an endpoint tag for provider.only, such as
	/// 'openai', 'deepinfra/fp8' or a tier endpoint like 'openai/fast'.
	provider: string | null
	/// service_tier to request; null sends none
	tier: string | null
}

/// A saved routing, identified by model, provider and tier together.
export interface Preset extends Routing {
	model: string
}

export interface Config {
	/// require Zero Data Retention endpoints
	zdr: boolean
	/// the settings applied last, kept as settings rather than as a reference
	/// to a preset so an unsaved configuration is remembered too; a session
	/// that starts with no history begins with them
	default: Preset | null
	/// last routing chosen per model id; models routed by default have no entry
	routing: Record<string, Routing>
	presets: Preset[]
}

export const DEFAULT_ROUTING: Routing = { provider: null, tier: null }

export function configPath(): string {
	return join(getAgentDir(), 'openrouter.json')
}

/// The provider.sort a provider choice stands for, if it is an 'auto:<sort>'.
export function sortOf(provider: string | null): string | null {
	return provider !== null && provider.startsWith('auto:') ? provider.slice(5) : null
}

/// The provider.only slug a provider choice stands for, if it pins one.
export function slugOf(provider: string | null): string | null {
	return provider === null || provider.startsWith('auto:') ? null : provider
}

export function providerLabel(provider: string | null): string {
	const sort = sortOf(provider)
	return sort !== null ? `auto (${sort})` : (provider ?? 'auto')
}

export function tierLabel(tier: string | null): string {
	return tier ?? 'auto'
}

export function presetLabel(preset: Preset): string {
	return `${preset.model} · ${providerLabel(preset.provider)} · ${tierLabel(preset.tier)}`
}

export function samePreset(a: Preset, b: Preset): boolean {
	return a.model === b.model && a.provider === b.provider && a.tier === b.tier
}

export function setRouting(config: Config, target: Preset): void {
	if (target.provider === null && target.tier === null) {
		delete config.routing[target.model]
	} else {
		config.routing[target.model] = { provider: target.provider, tier: target.tier }
	}
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseRouting(value: Record<string, unknown>): Routing {
	const { provider, tier } = value
	return {
		provider: typeof provider === 'string' && provider !== '' ? provider : null,
		tier: typeof tier === 'string' && tier !== '' ? tier : null
	}
}

/// Throws when the file exists but does not hold a JSON object, so that a
/// damaged file is reported instead of overwritten.
export function readConfig(): Config {
	const config: Config = { zdr: false, default: null, routing: {}, presets: [] }
	const path = configPath()
	if (!existsSync(path)) return config

	const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
	if (!isRecord(raw)) throw new Error('expected a JSON object')

	config.zdr = raw['zdr'] === true
	const applied = raw['default']
	if (isRecord(applied) && typeof applied['model'] === 'string') {
		config.default = { model: applied['model'], ...parseRouting(applied) }
	}
	if (isRecord(raw['routing'])) {
		for (const [model, value] of Object.entries(raw['routing'])) {
			if (isRecord(value)) setRouting(config, { model, ...parseRouting(value) })
		}
	}
	if (Array.isArray(raw['presets'])) {
		for (const value of raw['presets'] as unknown[]) {
			if (!isRecord(value) || typeof value['model'] !== 'string') continue
			const preset: Preset = { model: value['model'], ...parseRouting(value) }
			if (!config.presets.some((other) => samePreset(other, preset))) config.presets.push(preset)
		}
	}
	return config
}

/// Applies a change to the file's current contents and returns the result.
export function updateConfig(change: (config: Config) => void): Config {
	const config = readConfig()
	change(config)

	// write-then-rename: a crash mid-write must not leave half a file
	const path = configPath()
	const temp = `${path}.${process.pid}.tmp`
	writeFileSync(temp, `${JSON.stringify(config, null, '\t')}\n`)
	renameSync(temp, path)
	return config
}
