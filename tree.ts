// tree.ts — a foldable, searchable tree list that looks and drives like pi's
// session tree (/tree): same cursor, connectors, fold markers, selection
// highlight and keys. Unlike it, a node can fetch its children the first time
// it is unfolded.

import type { Theme } from '@earendil-works/pi-coding-agent'
import { type Component, type KeybindingsManager, truncateToWidth } from '@earendil-works/pi-tui'

export interface TreeNode<T> {
	/// unique within the tree
	id: string
	/// plain text that search matches
	text: string
	/// styled row content
	render: () => string
	/// what selecting the row yields; a row without one folds and unfolds instead
	value?: T
	children?: TreeNode<T>[]
	/// fetches the children on first unfold
	load?: () => Promise<TreeNode<T>[]>
	/// shown under an unfolded node whose children turned out empty
	emptyText?: string
	/// starts unfolded
	open?: boolean
	/// whether the row is part of what is in effect now (the session tree's •)
	active?: () => boolean
}

type Row<T> =
	| { kind: 'node'; id: string; node: TreeNode<T>; depth: number; last: boolean; guides: boolean[]; open: boolean }
	// a line under a node that says its children are loading, failed or absent
	| { kind: 'note'; id: string; parent: TreeNode<T>; text: string; failed: boolean; depth: number; last: boolean; guides: boolean[] }

function matches<T>(node: TreeNode<T>, tokens: string[]): boolean {
	const text = node.text.toLowerCase()
	return tokens.every((token) => text.includes(token))
}

/// Whether search should show the node: it matches, or something loaded below it does.
function hits<T>(node: TreeNode<T>, tokens: string[]): boolean {
	return matches(node, tokens) || (node.children?.some((child) => hits(child, tokens)) ?? false)
}

function foldable<T>(node: TreeNode<T>): boolean {
	return node.load !== undefined || (node.children !== undefined && node.children.length > 0)
}

export class TreeList<T> implements Component {
	onSelect?: (value: T) => void
	onCancel?: () => void
	/// extra keys, tried before the tree's own; returns whether it took the key
	onKey?: (data: string, node: TreeNode<T> | undefined) => boolean
	/// confirm on a failed message
	onRetry?: () => void

	private readonly theme: Theme
	private readonly keybindings: KeybindingsManager
	private readonly maxVisible: number
	private readonly requestRender: () => void
	private roots: TreeNode<T>[] = []
	private message: { text: string; failed: boolean } | undefined
	private readonly unfolded = new Set<string>()
	private readonly loading = new Set<string>()
	private readonly failures = new Map<string, string>()
	private query = ''
	private rows: Row<T>[] = []
	private selectedIndex = 0

	constructor(theme: Theme, keybindings: KeybindingsManager, maxVisible: number, requestRender: () => void) {
		this.theme = theme
		this.keybindings = keybindings
		this.maxVisible = maxVisible
		this.requestRender = requestRender
	}

	/// Replaces the tree. `focus` names a root to unfold and put the cursor on.
	setRoots(roots: TreeNode<T>[], focus?: string): void {
		this.roots = roots
		this.message = undefined
		this.unfolded.clear()
		this.failures.clear()
		this.query = ''
		this.adopt(roots)
		const focused = roots.find((node) => node.id === focus)
		if (focused && foldable(focused)) this.unfold(focused)
		this.rebuild(focus)
	}

	/// Shows one line instead of a tree, e.g. while the roots are loading.
	setMessage(text: string, failed = false): void {
		this.roots = []
		this.rows = []
		this.message = { text, failed }
	}

	getQuery(): string {
		return this.query
	}

	invalidate(): void {}

	render(width: number): string[] {
		const { theme } = this
		if (this.message) {
			return [truncateToWidth(theme.fg(this.message.failed ? 'error' : 'muted', `  ${this.message.text}`), width)]
		}
		if (this.rows.length === 0) {
			return [theme.fg('muted', '  No entries found'), theme.fg('muted', '  (0/0)')]
		}

		const start = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(this.maxVisible / 2), this.rows.length - this.maxVisible)
		)
		const end = Math.min(start + this.maxVisible, this.rows.length)

		const lines: string[] = []
		for (let i = start; i < end; i++) {
			const row = this.rows[i]
			if (!row) continue
			const selected = i === this.selectedIndex
			const cursor = selected ? theme.fg('accent', '› ') : '  '
			let body = theme.fg('dim', this.connector(row))
			if (row.kind === 'node') {
				if (row.depth === 0 && foldable(row.node)) {
					body += row.open ? theme.fg('dim', '⊟ ') : theme.fg('accent', '⊞ ')
				}
				if (row.node.active?.()) body += theme.fg('accent', '• ')
				const content = row.node.render()
				body += selected ? theme.bold(content) : content
			} else {
				body += theme.fg(row.failed ? 'error' : 'muted', row.text)
			}
			const line = selected ? theme.bg('selectedBg', cursor) + theme.bg('selectedBg', body) : cursor + body
			lines.push(truncateToWidth(line, width, ''))
		}
		lines.push(truncateToWidth(theme.fg('muted', `  (${this.selectedIndex + 1}/${this.rows.length})`), width))
		return lines
	}

	handleInput(data: string): void {
		const kb = this.keybindings
		const row = this.rows[this.selectedIndex]
		const node = row?.kind === 'node' ? row.node : undefined
		if (this.onKey?.(data, node)) return

		const count = this.rows.length
		if (kb.matches(data, 'tui.select.up')) {
			if (count > 0) this.selectedIndex = this.selectedIndex === 0 ? count - 1 : this.selectedIndex - 1
		} else if (kb.matches(data, 'tui.select.down')) {
			if (count > 0) this.selectedIndex = this.selectedIndex === count - 1 ? 0 : this.selectedIndex + 1
		} else if (kb.matches(data, 'app.tree.foldOrUp')) {
			if (row?.kind === 'node' && row.open && this.unfolded.has(row.id)) {
				this.unfolded.delete(row.id)
				this.rebuild()
			} else if (row) {
				this.selectedIndex = this.parentIndex(row)
			}
		} else if (kb.matches(data, 'app.tree.unfoldOrDown')) {
			if (row?.kind === 'node' && !row.open && foldable(row.node)) {
				this.unfold(row.node)
				this.rebuild()
			} else if (this.selectedIndex < count - 1) {
				this.selectedIndex++
			}
		} else if (kb.matches(data, 'tui.editor.cursorLeft') || kb.matches(data, 'tui.select.pageUp')) {
			this.selectedIndex = Math.max(0, this.selectedIndex - this.maxVisible)
		} else if (kb.matches(data, 'tui.editor.cursorRight') || kb.matches(data, 'tui.select.pageDown')) {
			this.selectedIndex = Math.max(0, Math.min(count - 1, this.selectedIndex + this.maxVisible))
		} else if (kb.matches(data, 'tui.select.confirm')) {
			this.confirm(row)
		} else if (kb.matches(data, 'tui.select.cancel')) {
			if (this.query) this.search('')
			else this.onCancel?.()
		} else if (kb.matches(data, 'tui.editor.deleteCharBackward')) {
			if (this.query) this.search(this.query.slice(0, -1))
		} else {
			const hasControlChars = [...data].some((ch) => {
				const code = ch.charCodeAt(0)
				return code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f)
			})
			if (!hasControlChars && data.length > 0) this.search(this.query + data)
		}
	}

	private confirm(row: Row<T> | undefined): void {
		if (!row) {
			if (this.message?.failed) this.onRetry?.()
		} else if (row.kind === 'note') {
			if (row.failed) {
				this.fetch(row.parent)
				this.rebuild()
			}
		} else if (row.node.value !== undefined) {
			this.onSelect?.(row.node.value)
		} else if (foldable(row.node)) {
			if (row.open) this.unfolded.delete(row.id)
			else this.unfold(row.node)
			this.rebuild()
		}
	}

	private search(query: string): void {
		const selected = this.rows[this.selectedIndex]?.id
		this.query = query
		this.rebuild()
		// the row under the cursor was filtered out: start from the best match
		if (this.rows[this.selectedIndex]?.id !== selected) this.selectedIndex = 0
	}

	private parentIndex(row: Row<T>): number {
		for (let i = this.selectedIndex - 1; i >= 0; i--) {
			const above = this.rows[i]
			if (above && above.depth < row.depth) return i
		}
		return this.selectedIndex
	}

	/// Unfolds the nodes that start open, in a freshly attached subtree.
	private adopt(nodes: TreeNode<T>[]): void {
		for (const node of nodes) {
			if (node.open) this.unfold(node)
			if (node.children) this.adopt(node.children)
		}
	}

	private unfold(node: TreeNode<T>): void {
		this.unfolded.add(node.id)
		if (!node.children && !this.loading.has(node.id) && !this.failures.has(node.id)) this.fetch(node)
	}

	private fetch(node: TreeNode<T>): void {
		if (!node.load) return
		this.loading.add(node.id)
		this.failures.delete(node.id)
		node
			.load()
			.then(
				(children) => {
					node.children = children
					this.adopt(children)
				},
				(error: unknown) => {
					this.failures.set(node.id, error instanceof Error ? error.message : String(error))
				}
			)
			.then(() => {
				this.loading.delete(node.id)
				this.rebuild()
				this.requestRender()
			})
	}

	/// Recomputes the visible rows, keeping the cursor on the same row (or on `focus`).
	private rebuild(focus?: string): void {
		const keep = focus ?? this.rows[this.selectedIndex]?.id
		const rows: Row<T>[] = []
		this.walk(this.roots, 0, [], false, this.query.toLowerCase().split(/\s+/).filter(Boolean), rows)
		this.rows = rows
		const index = keep === undefined ? -1 : rows.findIndex((row) => row.id === keep)
		this.selectedIndex = index !== -1 ? index : Math.max(0, Math.min(this.selectedIndex, rows.length - 1))
	}

	/// `inherited`: an ancestor matched the search, so everything below it shows.
	private walk(
		nodes: TreeNode<T>[],
		depth: number,
		guides: boolean[],
		inherited: boolean,
		tokens: string[],
		out: Row<T>[]
	): void {
		const searching = tokens.length > 0
		const shown = !searching || inherited ? nodes : nodes.filter((node) => hits(node, tokens))
		shown.forEach((node, index) => {
			const last = index === shown.length - 1
			const own = searching && matches(node, tokens)
			// shown only because something below it matches: open it to reveal that
			const open = foldable(node) && (this.unfolded.has(node.id) || (searching && !inherited && !own))
			out.push({ kind: 'node', id: node.id, node, depth, last, guides, open })
			if (!open) return

			// roots have no connector, so their children need no guide for them
			const below = depth === 0 ? [] : [...guides, !last]
			const note = (text: string, failed: boolean) =>
				out.push({ kind: 'note', id: `${node.id}\0`, parent: node, text, failed, depth: depth + 1, last: true, guides: below })
			const failure = this.failures.get(node.id)
			if (node.children && node.children.length > 0) {
				this.walk(node.children, depth + 1, below, inherited || own, tokens, out)
			} else if (node.children) {
				note(node.emptyText ?? 'nothing here', false)
			} else if (failure !== undefined) {
				note(`${failure} (enter to retry)`, true)
			} else if (this.loading.has(node.id)) {
				note('loading…', false)
			}
		})
	}

	/// The session tree's gutter: │ under open ancestors, then ├─ or └─, with
	/// the fold state in place of the dash.
	private connector(row: Row<T>): string {
		if (row.depth === 0) return ''
		const guides = row.guides.map((on) => (on ? '│  ' : '   ')).join('')
		const mark = row.kind === 'node' && foldable(row.node) ? (row.open ? '⊟' : '⊞') : '─'
		return `${guides}${row.last ? '└' : '├'}${mark} `
	}
}
