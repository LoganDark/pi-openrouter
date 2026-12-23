// panel.ts — the /openrouter screen. The outer list is /settings: label and
// value columns, a description for the selected row, the same hint line. Its
// rows open tree pickers (tree.ts) dressed like /tree: title, key help and a
// search line above a border.

import type { Api, Model } from '@earendil-works/pi-ai'
import type { Theme } from '@earendil-works/pi-coding-agent'
import {
	type Component,
	Container,
	CURSOR_MARKER,
	type Focusable,
	type Keybinding,
	type KeybindingsManager,
	type SelectItem,
	SelectList,
	type SettingItem,
	SettingsList,
	type TUI,
	truncateToWidth,
	wrapTextWithAnsi
} from '@earendil-works/pi-tui'
import { admits, type Catalog, type Endpoint, providerSlug, tiersOffered } from './api.ts'
import { modelsCachePath, readModelsCache } from './models.ts'
import {
	type Preset,
	presetLabel,
	providerLabel,
	type Routing,
	SORTS,
	samePreset,
	slugOf,
	tierLabel
} from './config.ts'
import { TreeList, type TreeNode } from './tree.ts'

/// What the panel needs from the extension.
export interface PanelHost {
	tui: TUI
	theme: Theme
	keybindings: KeybindingsManager
	catalog: Catalog
	/// the OpenRouter models pi can use, read again whenever a picker opens: a
	/// purge may have replaced them
	models: () => Model<Api>[]
	/// `model` is null while the session's model is not an OpenRouter one
	current: () => { model: string | null; routing: Routing; zdr: boolean; presets: Preset[] }
	/// switches to the model and routes it as given; false if that failed
	apply: (target: Preset) => Promise<boolean>
	setZdr: (zdr: boolean) => void
	/// drops the cached model list and fetches it again; never rejects
	refreshCatalog: () => Promise<void>
	savePreset: (preset: Preset) => void
	deletePreset: (preset: Preset) => void
	close: () => void
}

type View = 'provider' | 'model'

const PROVIDER = 'openrouter'

const SORT_HINTS: Record<(typeof SORTS)[number], string> = {
	price: 'lowest price first',
	throughput: 'highest throughput first',
	latency: 'lowest latency first'
}

// tiers to offer when a model's endpoints cannot be loaded
const KNOWN_TIERS = ['flex', 'priority', 'ultrafast']

const ARROWS: Record<string, string> = { up: '↑', down: '↓', left: '←', right: '→', pageUp: 'pgup', pageDown: 'pgdn' }

/// The first key of each binding, printed as the session tree's help does:
/// '↑/↓', 'option+←/→'.
function keyLabel(keybindings: KeybindingsManager, ...ids: Keybinding[]): string {
	const keys = ids.flatMap((id) => keybindings.getKeys(id).slice(0, 1)).map((key) => {
		const cut = key.lastIndexOf('+') + 1
		return { modifiers: key.slice(0, cut), name: ARROWS[key.slice(cut)] ?? key.slice(cut) }
	})
	const modifiers = keys[0]?.modifiers ?? ''
	const label = keys.every((key) => key.modifiers === modifiers)
		? modifiers + keys.map((key) => key.name).join('/')
		: keys.map((key) => key.modifiers + key.name).join('/')
	return process.platform === 'darwin' ? label.replace(/\balt\+/g, 'option+') : label
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

/// 'just now', '12m ago', '3h ago', '2d ago'.
function elapsed(ms: number): string {
	const minutes = Math.floor(ms / 60_000)
	if (minutes < 1) return 'just now'
	if (minutes < 60) return `${minutes}m ago`
	const hours = Math.floor(minutes / 60)
	return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`
}

function dollars(price: number): string {
	if (price === 0) return '$0'
	// three decimals below a dollar, without a padding zero: $0.25, $0.125
	return `$${price < 1 ? price.toFixed(3).replace(/(\.\d\d)0$/, '$1') : price.toFixed(2)}`
}

/// 'low–high', or the one figure when both ends print alike.
function span(values: number[], print: (value: number) => string): string {
	const low = print(Math.min(...values))
	const high = print(Math.max(...values))
	return low === high ? low : `${low}–${high}`
}

/// '$0.125–$0.25/$1.00–$2.00': what the endpoints charge per 1M tokens of
/// input and output. One endpoint, or several that agree, give '$0.25/$2.00'.
function prices(endpoints: Endpoint[]): string {
	const input = endpoints.flatMap((endpoint) => endpoint.promptPrice ?? [])
	const output = endpoints.flatMap((endpoint) => endpoint.completionPrice ?? [])
	if (input.length === 0 || output.length === 0) return ''
	if (Math.max(...input, ...output) === 0) return 'free'
	return `${span(input, dollars)}/${span(output, dollars)}`
}

/// The endpoints a routing would be served by: those its provider admits, of
/// the tier it asks for. A tier the provider does not sell falls to the
/// standard endpoints, as OpenRouter does.
function serving(endpoints: Endpoint[], routing: Routing): Endpoint[] {
	const admitted = endpoints.filter((endpoint) => admits(slugOf(routing.provider), endpoint))
	const tier = routing.tier === 'default' ? null : routing.tier
	const asked = admitted.filter((endpoint) => endpoint.tier === tier)
	if (asked.length > 0) return asked
	const standard = admitted.filter((endpoint) => endpoint.tier === null)
	// a provider pinned by its tier slug ('openai/flex') admits no standard endpoint
	return standard.length > 0 ? standard : admitted
}

/// '68–204 t/s': the endpoints' median tokens per second. Empty when
/// OpenRouter reports none, as it does without a key or recent traffic.
function speeds(endpoints: Endpoint[]): string {
	const measured = endpoints.flatMap((endpoint) => endpoint.throughput ?? [])
	return measured.length === 0 ? '' : `${span(measured, (speed) => String(Math.round(speed)))} t/s`
}

/// Whether a provider's display name says more than its slug does.
function distinct(name: string, slug: string): boolean {
	const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '')
	return plain(name) !== plain(slug)
}

function pad(label: string, width: number): string {
	return label + ' '.repeat(Math.max(0, width - label.length))
}

// width of the tree's active mark ('• '), which shifts a row's columns
const MARK = 2

function columnWidth(labels: string[]): number {
	return Math.min(28, Math.max(0, ...labels.map((label) => label.length)))
}

/// The session tree's chrome around a TreeList: bold title, key help, search
/// line, border.
class TreeView<T> implements Component, Focusable {
	focused = false
	private readonly theme: Theme
	private readonly tree: TreeList<T>
	private readonly title: () => string
	private readonly help: () => string[]

	constructor(theme: Theme, tree: TreeList<T>, title: () => string, help: () => string[]) {
		this.theme = theme
		this.tree = tree
		this.title = title
		this.help = help
	}

	invalidate(): void {}

	render(width: number): string[] {
		const { theme } = this
		const search = `  ${theme.fg('muted', 'Type to search:')} ${theme.fg('accent', this.tree.getQuery())}`
		return [
			truncateToWidth(theme.bold(`   ${this.title()}`), width),
			...wrapTextWithAnsi(`  ${this.help().join(' · ')}`, Math.max(1, width)).map((line) => theme.fg('muted', line)),
			this.focused
				? `${truncateToWidth(search, Math.max(0, width - 1))}${CURSOR_MARKER}\x1b[7m \x1b[27m`
				: truncateToWidth(search, width),
			theme.fg('border', '─'.repeat(Math.max(1, width))),
			'',
			...this.tree.render(width),
			''
		]
	}

	handleInput(data: string): void {
		this.tree.handleInput(data)
	}
}

/// A titled select list, as /settings shows for its enumerated settings.
class Menu implements Component {
	onSelect?: (value: string) => void
	onCancel?: () => void
	private readonly theme: Theme
	private readonly keybindings: KeybindingsManager
	private readonly title: string
	private readonly description: string
	private list: SelectList | undefined

	constructor(theme: Theme, keybindings: KeybindingsManager, title: string, description: string) {
		this.theme = theme
		this.keybindings = keybindings
		this.title = title
		this.description = description
	}

	setItems(items: SelectItem[], current: string): void {
		const { theme } = this
		const list = new SelectList(
			items,
			Math.min(items.length, 10),
			{
				selectedPrefix: (text) => theme.fg('accent', text),
				selectedText: (text) => theme.fg('accent', text),
				description: (text) => theme.fg('muted', text),
				scrollInfo: (text) => theme.fg('muted', text),
				noMatch: (text) => theme.fg('muted', text)
			},
			{ minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 32 }
		)
		const index = items.findIndex((item) => item.value === current)
		if (index !== -1) list.setSelectedIndex(index)
		list.onSelect = (item) => this.onSelect?.(item.value)
		list.onCancel = () => this.onCancel?.()
		this.list = list
	}

	invalidate(): void {}

	render(width: number): string[] {
		const { theme, keybindings } = this
		const confirm = keybindings.getKeys('tui.select.confirm').join('/')
		const cancel = keybindings.getKeys('tui.select.cancel').join('/')
		return [
			truncateToWidth(theme.bold(theme.fg('accent', this.title)), width),
			'',
			truncateToWidth(theme.fg('muted', this.description), width),
			'',
			...(this.list?.render(width) ?? []),
			'',
			truncateToWidth(theme.fg('dim', `  ${confirm} to select · ${cancel} to go back`), width)
		]
	}

	handleInput(data: string): void {
		this.list?.handleInput(data)
	}
}

class Panel extends Container implements Focusable {
	readonly capturesViewportInput = true
	private readonly host: PanelHost
	private readonly list: SettingsList
	private readonly saveItem: SettingItem
	/// the picker a row opened, while it is open
	private picker: (Component & Partial<Focusable>) | undefined
	/// an apply() is in flight; further choices wait for it
	private busy = false
	/// the cache is being fetched or preloaded; neither runs twice
	private fetching = false
	private preloading = false
	/// why the last preload failed, until the next one starts
	private preloadFailure: string | undefined
	/// what to say after a preload that found nothing left to fetch
	private preloadHint: string | undefined
	private hasFocus = false

	constructor(host: PanelHost) {
		super()
		this.host = host
		const { theme } = host

		this.saveItem = {
			id: 'save',
			label: 'Save preset',
			description: 'Save the current model, provider and service tier as a preset',
			currentValue: '',
			values: []
		}
		const items: SettingItem[] = [
			{
				id: 'model',
				label: 'Model',
				description: 'Browse the providers and pick a model from the ones each serves',
				currentValue: '',
				submenu: (_value, done) => this.openTree('provider', done)
			},
			{
				id: 'provider',
				label: 'Provider',
				description: 'Browse the models and pick who serves one: auto, auto with a sort, or a provider',
				currentValue: '',
				submenu: (_value, done) => this.openTree('model', done)
			},
			{
				id: 'tier',
				label: 'Service tier',
				description: 'Capacity tier to request (service_tier), from the tiers the provider sells for this model',
				currentValue: '',
				submenu: (_value, done) => this.openTiers(done)
			},
			{
				id: 'zdr',
				label: 'Require ZDR',
				description: 'Route only to Zero Data Retention endpoints (provider.zdr), whatever the model',
				currentValue: '',
				values: ['true', 'false']
			},
			{
				id: 'presets',
				label: 'Presets',
				description: 'Recall or delete a saved model, provider and service tier',
				currentValue: '',
				submenu: (_value, done) => this.openPresets(done)
			},
			this.saveItem,
			{
				id: 'preload',
				label: 'Preload',
				description:
					'Load the models of every provider now, so the by-provider picker finds models under providers you have not unfolded. The first press fetches the providers that are missing; press it again to fetch every provider again',
				currentValue: '',
				values: ['preload']
			},
			{
				id: 'cache',
				label: 'Purge cache',
				description: `Delete the OpenRouter model list cached in ${modelsCachePath()} and fetch it again`,
				currentValue: '',
				values: ['purge']
			}
		]

		this.list = new SettingsList(
			items,
			items.length,
			{
				label: (text, selected) => (selected ? theme.fg('accent', text) : text),
				value: (text, selected) => (selected ? theme.fg('accent', text) : theme.fg('muted', text)),
				description: (text) => theme.fg('dim', text),
				cursor: theme.fg('accent', '→ '),
				hint: (text) => theme.fg('dim', text)
			},
			(id, value) => this.changed(id, value),
			() => host.close()
		)

		const border: Component = {
			invalidate() {},
			render: (width) => [theme.fg('border', '─'.repeat(Math.max(1, width)))]
		}
		this.addChild(border)
		this.addChild({ invalidate() {}, render: (width) => this.header(width) })
		this.addChild(this.list)
		this.addChild(border)
		// rows ask the catalog for figures as they come on screen
		host.catalog.onLoad = () => host.tui.requestRender()
		this.refresh()
	}

	// the open picker's search line carries the text cursor (IME position)
	get focused(): boolean {
		return this.hasFocus
	}

	set focused(value: boolean) {
		this.hasFocus = value
		if (this.picker && 'focused' in this.picker) this.picker.focused = value
	}

	handleInput(data: string): void {
		this.list.handleInput(data)
		this.host.tui.requestRender()
	}

	/// Title and warnings above the list; pickers bring their own title.
	private header(width: number): string[] {
		if (this.picker) return []
		const { theme } = this.host
		const lines = [theme.bold(theme.fg('accent', 'OpenRouter'))]
		if (this.host.current().model === null) {
			lines.push(theme.fg('muted', 'The current model is not an OpenRouter model. Pick one under Model or Provider.'))
		}
		for (const warning of this.warnings()) {
			lines.push(...wrapTextWithAnsi(`Warning: ${warning}`, Math.max(1, width)).map((line) => theme.fg('warning', line)))
		}
		return [...lines.map((line) => truncateToWidth(line, width)), '']
	}

	/// What OpenRouter will do with the current choices that the user may not
	/// expect, as far as the loaded catalog data tells.
	private warnings(): string[] {
		const { catalog } = this.host
		const { model, routing, zdr } = this.host.current()
		const endpoints = model === null ? undefined : catalog.peekEndpoints(model)
		// aliases and variants (~openai/gpt-mini-latest, :batch) list no endpoints: nothing to check against
		if (model === null || !endpoints || endpoints.length === 0) return []

		const via = providerLabel(routing.provider)
		const admitted = endpoints.filter((endpoint) => admits(slugOf(routing.provider), endpoint))
		if (admitted.length === 0) return [`no ${model} endpoint matches provider ${via}; requests will fail.`]

		const warnings: string[] = []
		if (routing.tier !== null && routing.tier !== 'default' && !admitted.some((ep) => ep.tier === routing.tier)) {
			warnings.push(`${via} sells no ${routing.tier} tier for ${model}; OpenRouter will serve another tier.`)
		}
		const eligible = catalog.peekZdr()?.get(model)
		if (zdr && catalog.peekZdr() && !admitted.some((endpoint) => eligible?.has(endpoint.tag))) {
			warnings.push(`no ZDR endpoint for ${model} via ${via}; requests will fail while ZDR is required.`)
		}
		return warnings
	}

	/// Brings the list's values up to date and loads what the warnings need.
	private refresh(): void {
		const { catalog, tui } = this.host
		const { model, routing, zdr, presets } = this.host.current()
		this.list.updateValue('model', model ?? 'none')
		this.list.updateValue('provider', providerLabel(routing.provider))
		this.list.updateValue('tier', tierLabel(routing.tier))
		this.list.updateValue('zdr', String(zdr))
		this.list.updateValue('presets', presets.length === 0 ? 'none' : `${presets.length} saved`)
		this.list.updateValue('preload', this.preloadLabel())
		this.list.updateValue('cache', this.cacheLabel())

		// one value: enter saves instead of cycling, as Apply does in /settings' theme menu
		const preset = model === null ? undefined : { model, ...routing }
		const saved = preset !== undefined && presets.some((other) => samePreset(other, preset))
		const value = preset === undefined ? 'pick a model first' : `${presetLabel(preset)}${saved ? ' (saved)' : ''}`
		this.saveItem.values = [value]
		this.saveItem.currentValue = value

		const rerender = () => tui.requestRender()
		if (model !== null) catalog.endpoints(model).then(rerender, () => {})
		if (zdr) catalog.zdr().then(rerender, () => {})
	}

	private changed(id: string, value: string): void {
		const { model, routing, presets } = this.host.current()
		if (id === 'zdr') {
			this.host.setZdr(value === 'true')
		} else if (id === 'save' && model !== null) {
			const preset = { model, ...routing }
			if (!presets.some((other) => samePreset(other, preset))) this.host.savePreset(preset)
		} else if (id === 'preload') {
			// the rows show either button's progress until it settles
			void this.preload()
			return
		} else if (id === 'cache') {
			void this.refreshCatalog()
			return
		}
		this.refresh()
	}

	/// What the cached model list holds, as the row shows it.
	private cacheLabel(): string {
		try {
			const cached = readModelsCache()
			if (!cached) return 'none'
			const models = `${cached.models.length} model${cached.models.length === 1 ? '' : 's'}`
			return `${models} · ${elapsed(Date.now() - cached.checkedAt)}`
		} catch {
			return 'unreadable'
		}
	}

	private preloadLabel(): string {
		if (this.preloading) return 'loading…'
		if (this.preloadFailure) return this.preloadFailure
		let lists: Record<string, string[]>
		try {
			lists = readModelsCache()?.providers ?? {}
		} catch {
			return 'unreadable'
		}
		const providers = Object.keys(lists).length
		if (providers === 0) return 'nothing loaded'
		const models = Object.values(lists).reduce((total, ids) => total + ids.length, 0)
		const summary = `${providers} providers · ${models} models`
		return this.preloadHint ? `${summary} · ${this.preloadHint}` : summary
	}

	private async preload(): Promise<void> {
		if (this.preloading) return
		this.preloading = true
		this.preloadFailure = undefined
		this.preloadHint = undefined
		this.list.updateValue('preload', 'loading…')
		this.host.tui.requestRender()
		try {
			const fetched = await this.host.catalog.preload((done, total) => {
				this.list.updateValue('preload', `loading ${done}/${total}…`)
				this.host.tui.requestRender()
			})
			// nothing was missing: the next press is the one that asks again
			if (fetched === 0) this.preloadHint = 'press again to fetch them all'
		} catch (error) {
			// the row says what went wrong until the next attempt
			this.preloadFailure = messageOf(error)
		} finally {
			this.preloading = false
		}
		this.refresh()
		this.host.tui.requestRender()
	}

	private async refreshCatalog(): Promise<void> {
		if (this.fetching) return
		this.fetching = true
		this.list.updateValue('cache', 'fetching…')
		this.host.tui.requestRender()
		try {
			await this.host.refreshCatalog()
		} catch {
			// the extension reports the failure itself, with the path it tried
		} finally {
			this.fetching = false
		}
		this.refresh()
		this.host.tui.requestRender()
	}

	private show<C extends Component & Partial<Focusable>>(picker: C): C {
		this.picker = picker
		if ('focused' in picker) picker.focused = this.hasFocus
		return picker
	}

	private leave(done: () => void): void {
		this.picker = undefined
		this.refresh()
		done()
	}

	/// Applies a pick and returns to the list. With `carryTier`, a pick that
	/// names no tier keeps the model's current one where the new provider
	/// still sells it.
	private async choose(target: Preset, carryTier: boolean, done: () => void): Promise<void> {
		if (this.busy) return
		const { model, routing } = this.host.current()
		let tier = target.tier
		if (carryTier && tier === null && model === target.model && routing.tier !== null) {
			const endpoints = this.host.catalog.peekEndpoints(model)
			const sold = endpoints ? tiersOffered(endpoints, slugOf(target.provider)) : []
			if (routing.tier === 'default' || sold.includes(routing.tier)) tier = routing.tier
		}

		this.busy = true
		const applied = await this.host.apply({ ...target, tier }).finally(() => {
			this.busy = false
		})
		if (applied) this.leave(done)
		this.host.tui.requestRender()
	}

	/// Price and speed across the endpoints of a model that `pick` keeps: a
	/// range where they differ. Empty until the model's endpoints have loaded,
	/// which asking starts.
	private figures(model: string, pick: (endpoints: Endpoint[]) => Endpoint[]): string {
		const { theme, catalog } = this.host
		const endpoints = catalog.peekEndpoints(model)
		if (!endpoints) {
			catalog.want(model)
			return ''
		}
		const picked = pick(endpoints)
		const parts = [prices(picked), speeds(picked)].filter(Boolean)
		return parts.length === 0 ? '' : `  ${theme.fg('muted', parts.join('  '))}`
	}

	private newTree(): TreeList<Preset> {
		const { theme, keybindings, tui } = this.host
		const maxVisible = Math.max(5, Math.floor(tui.terminal.rows / 2) - 2)
		return new TreeList<Preset>(theme, keybindings, maxVisible, () => tui.requestRender())
	}

	/// The model and provider picker. Tab flips between its two groupings.
	private openTree(initial: View, done: () => void): Component {
		const { theme, keybindings, catalog, tui } = this.host
		let view = initial
		const tree = this.newTree()
		const fill = () => (view === 'provider' ? this.fillProviders(tree) : this.fillModels(tree))
		tree.onSelect = (target) => void this.choose(target, true, done)
		tree.onCancel = () => this.leave(done)
		tree.onRetry = fill
		tree.onKey = (data) => {
			if (!keybindings.matches(data, 'tui.input.tab')) return false
			view = view === 'provider' ? 'model' : 'provider'
			fill()
			return true
		}
		fill()
		// for the zdr marks on provider rows
		catalog.zdr().then(
			() => tui.requestRender(),
			() => {}
		)

		return this.show(
			new TreeView(
				theme,
				tree,
				() => (view === 'provider' ? 'Select Model by Provider' : 'Select Provider by Model'),
				() => [
					`${keyLabel(keybindings, 'tui.select.up', 'tui.select.down')} move`,
					`${keyLabel(keybindings, 'tui.editor.cursorLeft', 'tui.editor.cursorRight')} page`,
					`${keyLabel(keybindings, 'app.tree.foldOrUp', 'app.tree.unfoldOrDown')} fold`,
					`${keyLabel(keybindings, 'tui.select.confirm')} open/select`,
					`${keyLabel(keybindings, 'tui.input.tab')} ${view === 'provider' ? 'by model' : 'by provider'}`
				]
			)
		)
	}

	/// By model: every model pi can use, each unfolding into who can serve it.
	private fillModels(tree: TreeList<Preset>): void {
		const { theme, catalog } = this.host
		const current = this.host.current().model
		const models = [...this.host.models()].sort(
			(a, b) => Number(b.id === current) - Number(a.id === current) || a.id.localeCompare(b.id)
		)
		tree.setRoots(
			models.map((model) => ({
				id: `m:${model.id}`,
				text: `${model.id} ${model.name}`,
				render: () =>
					`${model.id}${model.name === model.id ? '' : theme.fg('dim', ` (${model.name})`)}${this.figures(model.id, (all) => all)}`,
				active: () => this.host.current().model === model.id,
				load: async () => this.providerRows(model.id, await catalog.endpoints(model.id)),
				emptyText: 'no provider serves this model'
			})),
			current === null ? undefined : `m:${current}`
		)
	}

	/// The choices under a model: auto, auto with each sort, then its providers.
	private providerRows(model: string, endpoints: Endpoint[]): TreeNode<Preset>[] {
		const { theme, catalog } = this.host
		const muted = (text: string) => theme.fg('muted', text)
		const active = (provider: string | null) => () => {
			const { model: current, routing } = this.host.current()
			return current === model && routing.provider === provider
		}
		// a label padded to its column, wherever the active mark sits
		const cell = (label: string, width: number, provider: string | null) =>
			pad(label, width - (active(provider)() ? MARK : 0))

		// what a slug admits, as shown after its name: price and speed across
		// its service tiers, the tiers, ZDR
		const details = (slug: string, lead: string[]) => () => {
			const admitted = endpoints.filter((endpoint) => admits(slug, endpoint))
			const parts = [...lead, prices(admitted), speeds(admitted)].filter(Boolean).map(muted)
			const tiers = tiersOffered(endpoints, slug)
			if (tiers.length > 0) {
				const only = admitted.length > 0 && admitted.every((endpoint) => endpoint.tier !== null)
				parts.push(theme.fg('warning', `${tiers.join(' ')}${only ? ' only' : ''}`))
			}
			const eligible = catalog.peekZdr()?.get(model)
			const retention = admitted.flatMap((endpoint) => eligible?.get(endpoint.tag) ?? [])
			if (retention.includes(false)) parts.push(theme.fg('success', 'zdr'))
			else if (retention.length > 0) parts.push(muted('zdr with safety retention'))
			else if (catalog.peekZdr() && this.host.current().zdr) parts.push(theme.fg('error', 'not zdr'))
			return parts.join('  ')
		}

		const groups = new Map<string, { standard: Endpoint[]; tiered: Endpoint[] }>()
		for (const endpoint of endpoints) {
			const slug = providerSlug(endpoint.tag)
			const group = groups.get(slug) ?? { standard: [], tiered: [] }
			groups.set(slug, group)
			const bucket = endpoint.tier === null ? group.standard : group.tiered
			bucket.push(endpoint)
		}

		const autos: TreeNode<Preset>[] = [null, ...SORTS.map((sort) => `auto:${sort}`)].map((provider) => ({
			id: `m:${model}/${provider ?? 'auto'}`,
			text: providerLabel(provider),
			render: () => providerLabel(provider),
			value: { model, provider, tier: null },
			active: active(provider)
		}))
		const hints = ["OpenRouter's default routing", ...SORTS.map((sort) => `any provider, ${SORT_HINTS[sort]}`)]
		const width = columnWidth([...autos.map((node) => node.text), ...groups.keys()])
		autos.forEach((node, index) => {
			node.render = () => `${cell(node.text, width, node.value?.provider ?? null)}  ${muted(hints[index] ?? '')}`
		})

		const providers = [...groups].map(([slug, group]): TreeNode<Preset> => {
			const offer = group.standard[0] ?? group.tiered[0]
			const name = offer?.providerName ?? slug
			const lead = [distinct(name, slug) ? name : '']
			const node: TreeNode<Preset> = {
				id: `m:${model}/${slug}`,
				text: `${slug} ${name}`,
				render: () => slug,
				// a provider with tier endpoints only serves nothing unless a tier is asked for
				value: { model, provider: slug, tier: group.standard.length === 0 ? (offer?.tier ?? null) : null },
				active: active(slug)
			}
			const pinned = [...group.standard, ...group.tiered]
			if (pinned.length <= 1) {
				const describe = details(slug, [...lead, offer?.quantization ?? ''])
				node.render = () => `${cell(slug, width, slug)}  ${describe()}`
				return node
			}

			// several variants, regions or service tiers: the provider row admits them
			// all, its children pin one endpoint (which keeps OpenRouter from falling
			// back off a pinned service-tier endpoint)
			const describe = details(slug, [...lead, `${pinned.length} endpoints`])
			const tags = columnWidth(pinned.map((endpoint) => endpoint.tag))
			node.render = () => `${cell(slug, width, slug)}  ${describe()}`
			node.open = true
			node.children = pinned.map((endpoint) => {
				const one = details(endpoint.tag, [endpoint.quantization ?? ''])
				return {
					id: `m:${model}/${slug}/${endpoint.tag}`,
					text: `${endpoint.tag} ${name}`,
					render: () => `${cell(endpoint.tag, tags, endpoint.tag)}  ${one()}`,
					value: { model, provider: endpoint.tag, tier: endpoint.tier },
					active: active(endpoint.tag)
				}
			})
			return node
		})
		return [...autos, ...providers]
	}

	/// By provider: every provider, each unfolding into the models it serves.
	private fillProviders(tree: TreeList<Preset>): void {
		const { theme, catalog, tui } = this.host
		const known = new Map(this.host.models().map((model) => [model.id, model]))
		const pinned = () => {
			const { model, routing } = this.host.current()
			const slug = slugOf(routing.provider)
			return { model, provider: slug === null ? null : providerSlug(slug) }
		}

		// the models of a provider that preload or an earlier unfold already
		// loaded, so search reaches them without unfolding every provider
		const rowsOf = (slug: string, ids: string[]): TreeNode<Preset>[] =>
			ids.flatMap((id): TreeNode<Preset>[] => {
				const model = known.get(id)
				if (!model) return []
				return [
					{
						id: `p:${slug}/${id}`,
						text: `${id} ${model.name}`,
						// every service tier this provider sells for the model
						render: () =>
							`${id}${model.name === id ? '' : theme.fg('dim', ` (${model.name})`)}${this.figures(id, (all) =>
								all.filter((endpoint) => admits(slug, endpoint))
							)}`,
						value: { model: id, provider: slug, tier: null },
						active: () => pinned().model === id && pinned().provider === slug
					}
				]
			})

		tree.setMessage('Loading providers…')
		catalog.providers().then(
			(providers) => {
				const focus = pinned().provider
				const nodes: TreeNode<Preset>[] = providers.map((provider) => {
					const loaded = catalog.peekModelsOf(provider)
					const rows = loaded === undefined ? undefined : rowsOf(provider.slug, loaded)
					return {
						id: `p:${provider.slug}`,
						text: `${provider.slug} ${provider.name}`,
						render: () =>
							`${provider.slug}${distinct(provider.name, provider.slug) ? theme.fg('muted', ` (${provider.name})`) : ''}`,
						active: () => pinned().provider === provider.slug,
						emptyText: 'serves no model you can use',
						load: async () => rows ?? rowsOf(provider.slug, await catalog.modelsOf(provider)),
						...(rows && rows.length > 0 ? { children: rows } : {})
					}
				})
				tree.setRoots(nodes, focus === null ? undefined : `p:${focus}`)
				tui.requestRender()
			},
			(error: unknown) => {
				tree.setMessage(`${error instanceof Error ? error.message : String(error)} (enter to retry)`, true)
				tui.requestRender()
			}
		)
	}

	/// The tiers the current provider sells for the current model.
	private openTiers(done: () => void): Component {
		const { theme, keybindings, catalog, tui } = this.host
		const { model, routing } = this.host.current()
		// a tier belongs to a model: without one, pick that first
		if (model === null) return this.openTree('model', done)

		const slug = slugOf(routing.provider)
		const current = tierLabel(routing.tier)
		const menu = new Menu(
			theme,
			keybindings,
			'Service Tier',
			`${model} via ${providerLabel(routing.provider)} · service_tier falls back to standard; pick an endpoint tag under Provider to forbid fallback`
		)
		const item = (value: string, description: string): SelectItem => ({
			value,
			label: `${value === current ? '✓ ' : '  '}${value}`,
			description
		})
		// a tier of a pinned provider is one endpoint: its tag and exact figures.
		// With provider auto a tier spans several, which shows as a range.
		const figures = (offers: Endpoint[]) =>
			[offers.length === 1 ? (offers[0]?.tag ?? '') : `${offers.length} endpoints`, prices(offers), speeds(offers)]
				.filter(Boolean)
				.join('  ')
		// `endpoints` undefined: not loaded; `unknown` then stands in for the tiers on sale
		const fill = (endpoints: Endpoint[] | undefined, unknown: SelectItem[]) => {
			const serving = (tier: string | null) =>
				(endpoints ?? []).filter((endpoint) => endpoint.tier === tier && admits(slug, endpoint))
			const standard = serving(null)
			// a slug that names one service-tier endpoint offers only that tier
			const pinned = endpoints?.find((endpoint) => endpoint.tag === slug)?.tier ?? null
			const items = [
				...(pinned === null
					? [
							item('auto', 'send no service_tier; OpenRouter routes as usual'),
							item(
								'default',
								standard.length > 0 ? `standard tier  ${figures(standard)}` : 'pin the standard tier'
							)
						]
					: []),
				...(endpoints
					? tiersOffered(endpoints, slug)
							.filter((tier) => pinned === null || tier === pinned)
							.map((tier) => item(tier, `${figures(serving(tier))}${pinned === null ? '' : '  only'}`))
					: unknown)
			]
			if (!items.some((other) => other.value === current)) {
				const why =
					pinned === null
						? 'not sold by this provider for this model'
						: `the pinned endpoint serves only ${pinned}`
				items.push(item(current, why))
			}
			menu.setItems(items, current)
		}

		const loaded = catalog.peekEndpoints(model)
		fill(loaded, [])
		if (!loaded) {
			catalog.endpoints(model).then(
				(endpoints) => fill(endpoints, []),
				() =>
					fill(
						undefined,
						KNOWN_TIERS.map((tier) => item(tier, 'availability unknown: the endpoint list did not load'))
					)
			).then(() => tui.requestRender())
		}

		menu.onSelect = (value) =>
			void this.choose({ model, provider: routing.provider, tier: value === 'auto' ? null : value }, false, done)
		menu.onCancel = () => this.leave(done)
		return this.show(menu)
	}

	/// Saved presets as a tree: model, then provider and tier.
	private openPresets(done: () => void): Component {
		const { theme, keybindings } = this.host
		const tree = this.newTree()
		const key = (preset: Preset) => `${preset.model}\n${preset.provider ?? ''}\n${preset.tier ?? ''}`
		const fill = () => {
			const { model: current, routing, presets } = this.host.current()
			if (presets.length === 0) {
				tree.setMessage('No presets yet. "Save preset" adds the current model, provider and service tier.')
				return
			}
			const models = [...new Set(presets.map((preset) => preset.model))].sort()
			const label = (preset: Preset) => `${providerLabel(preset.provider)} · ${tierLabel(preset.tier)}`
			tree.setRoots(
				models.map((model) => {
					const saved = presets.filter((preset) => preset.model === model)
					const width = columnWidth(saved.map(label))
					return {
						id: model,
						text: model,
						render: () => model,
						open: true,
						active: () => this.host.current().model === model,
						children: saved.map((preset) => {
							const active = () => {
								const { model: now, routing: route } = this.host.current()
								return now !== null && samePreset(preset, { model: now, ...route })
							}
							return {
								id: key(preset),
								text: label(preset),
								// what the preset would be served by: exact for a pinned provider, a range for auto
								render: () =>
									`${pad(label(preset), width - (active() ? MARK : 0))}${this.figures(model, (all) => serving(all, preset))}`,
								value: preset,
								active
							}
						})
					}
				}),
				current === null ? undefined : key({ model: current, ...routing })
			)
		}
		tree.onSelect = (preset) => void this.choose(preset, false, done)
		tree.onCancel = () => this.leave(done)
		tree.onKey = (data, node) => {
			if (!keybindings.matches(data, 'app.session.delete') || node?.value === undefined) return false
			this.host.deletePreset(node.value)
			fill()
			return true
		}
		fill()

		return this.show(
			new TreeView(
				theme,
				tree,
				() => 'Presets',
				() => [
					`${keyLabel(keybindings, 'tui.select.up', 'tui.select.down')} move`,
					`${keyLabel(keybindings, 'app.tree.foldOrUp', 'app.tree.unfoldOrDown')} fold`,
					`${keyLabel(keybindings, 'tui.select.confirm')} recall`,
					`${keyLabel(keybindings, 'app.session.delete')} delete`
				]
			)
		)
	}
}

export function createPanel(host: PanelHost): Component {
	return new Panel(host)
}
