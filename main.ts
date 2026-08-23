import {
	App,
	ItemView,
	Menu,
	Modal,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TAbstractFile,
	TFile,
	TFolder,
	WorkspaceLeaf,
	debounce,
	setIcon,
} from "obsidian";

const VIEW_TYPE_ZENVAULT = "zenvault-reorder";

interface ZenvaultSettings {
	orderFilePath: string;
	autoReveal: boolean;
}

const DEFAULT_SETTINGS: ZenvaultSettings = {
	orderFilePath: ".zennotes/order.json",
	autoReveal: true,
};

/** order.json key of the folder containing `path` ("/" for top-level items). */
function parentKeyOfPath(path: string): string {
	const i = path.lastIndexOf("/");
	return i < 0 ? "/" : path.slice(0, i);
}

function baseNameOfPath(path: string): string {
	const i = path.lastIndexOf("/");
	return i < 0 ? path : path.slice(i + 1);
}

interface OrderFile {
	version: number;
	folders: Record<string, string[]>;
}

function emptyOrderFile(): OrderFile {
	return { version: 1, folders: {} };
}

/**
 * Case-sensitive codepoint (byte-order) comparison — matches the ZenNotes
 * readdir fallback: plain JS `<` on strings.
 */
function byteCompare(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** order.json key for a folder: "/" for the vault root, vault-relative path otherwise. */
function folderKey(folder: TFolder): string {
	return folder.isRoot() ? "/" : folder.path;
}

function parseOrderFile(raw: string): OrderFile {
	const parsed: unknown = JSON.parse(raw);
	const out = emptyOrderFile();
	if (
		parsed &&
		typeof parsed === "object" &&
		typeof (parsed as { folders?: unknown }).folders === "object" &&
		(parsed as { folders?: unknown }).folders !== null
	) {
		const folders = (parsed as { folders: Record<string, unknown> }).folders;
		for (const key of Object.keys(folders)) {
			const value = folders[key];
			if (Array.isArray(value)) {
				out.folders[key] = value.filter(
					(x): x is string => typeof x === "string"
				);
			}
		}
	}
	return out;
}

/**
 * Rename prompt for files AND folders. Prefills the folder name or the file
 * basename (extension preserved) and routes through fileManager.renameFile,
 * so links update vault-wide and the order sidecar migrates keys.
 */
class RenameModal extends Modal {
	private target: TAbstractFile;

	constructor(app: App, target: TAbstractFile) {
		super(app);
		this.target = target;
	}

	onOpen(): void {
		const { contentEl, target } = this;
		const isFile = target instanceof TFile;
		const ext = isFile && target.extension ? "." + target.extension : "";
		const current = isFile ? target.basename : target.name;

		this.setTitle(isFile ? "Rename file" : "Rename folder");
		const input = contentEl.createEl("input", {
			type: "text",
			cls: "zv-rename-input",
			value: current,
		});
		const commit = async () => {
			const name = input.value.trim();
			if (!name || name === current) {
				this.close();
				return;
			}
			if (name.includes("/") || name.includes("\\")) {
				new Notice("Zenvault: name cannot contain slashes");
				return;
			}
			const parentPath = target.parent?.path ?? "";
			const base =
				parentPath && parentPath !== "/" ? parentPath + "/" : "";
			const newPath = base + name + ext;
			if (this.app.vault.getAbstractFileByPath(newPath)) {
				new Notice(`Zenvault: "${name + ext}" already exists here`);
				return;
			}
			this.close();
			await this.app.fileManager.renameFile(target, newPath);
		};
		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				void commit();
			}
		});
		const buttons = contentEl.createDiv({ cls: "modal-button-container" });
		const save = buttons.createEl("button", {
			text: "Save",
			cls: "mod-cta",
		});
		save.addEventListener("click", () => void commit());
		const cancel = buttons.createEl("button", { text: "Cancel" });
		cancel.addEventListener("click", () => this.close());

		input.focus();
		input.select();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/**
 * Owns reading/writing the order sidecar. Lives in a dot-folder, so all IO
 * goes through app.vault.adapter (Obsidian's vault index skips dot-folders).
 */
class OrderStore {
	private plugin: ZenvaultPlugin;
	private data: OrderFile = emptyOrderFile();
	private lastRaw: string | null = null;
	private requestSave: () => void;

	constructor(plugin: ZenvaultPlugin) {
		this.plugin = plugin;
		this.requestSave = debounce(() => void this.save(), 300);
	}

	get path(): string {
		return this.plugin.settings.orderFilePath;
	}

	async load(): Promise<void> {
		const adapter = this.plugin.app.vault.adapter;
		try {
			if (await adapter.exists(this.path)) {
				const raw = await adapter.read(this.path);
				this.lastRaw = raw;
				this.data = parseOrderFile(raw);
				return;
			}
		} catch (e) {
			console.error("zenvault: failed to read order file", e);
		}
		this.lastRaw = null;
		this.data = emptyOrderFile();
	}

	/** Re-read the file if its on-disk content differs from what we last saw. */
	async reloadIfChangedExternally(): Promise<boolean> {
		const adapter = this.plugin.app.vault.adapter;
		try {
			const exists = await adapter.exists(this.path);
			const raw = exists ? await adapter.read(this.path) : null;
			if (raw === this.lastRaw) return false;
			this.lastRaw = raw;
			this.data = raw === null ? emptyOrderFile() : parseOrderFile(raw);
			return true;
		} catch (e) {
			console.error("zenvault: failed to check order file", e);
			return false;
		}
	}

	getOrder(key: string): string[] | undefined {
		return this.data.folders[key];
	}

	setOrder(key: string, names: string[]): void {
		this.data.folders[key] = names;
		this.requestSave();
	}

	/**
	 * Keep order data intact across renames AND moves (Obsidian's rename
	 * event covers both). Folder keys (incl. all descendants) are rewritten;
	 * a same-folder rename keeps the item's position in the parent's order;
	 * a cross-folder move drops it from the old parent's list and appends it
	 * to the destination's list when one exists.
	 */
	handleRename(oldPath: string, newPath: string, isFolder: boolean): void {
		if (isFolder) {
			const prefix = oldPath + "/";
			const next: Record<string, string[]> = {};
			for (const [key, names] of Object.entries(this.data.folders)) {
				if (key === oldPath) next[newPath] = names;
				else if (key.startsWith(prefix))
					next[newPath + key.slice(oldPath.length)] = names;
				else next[key] = names;
			}
			this.data.folders = next;
		}
		const oldParent = parentKeyOfPath(oldPath);
		const newParent = parentKeyOfPath(newPath);
		const oldName = baseNameOfPath(oldPath);
		const newName = baseNameOfPath(newPath);
		if (oldParent === newParent) {
			const list = this.data.folders[oldParent];
			if (list) {
				const i = list.indexOf(oldName);
				if (i >= 0) list[i] = newName;
			}
		} else {
			const oldList = this.data.folders[oldParent];
			if (oldList) {
				const i = oldList.indexOf(oldName);
				if (i >= 0) oldList.splice(i, 1);
			}
			const newList = this.data.folders[newParent];
			if (newList && !newList.includes(newName)) newList.push(newName);
		}
		this.requestSave();
	}

	private async save(): Promise<void> {
		const adapter = this.plugin.app.vault.adapter;
		try {
			const slash = this.path.lastIndexOf("/");
			const dir = slash > 0 ? this.path.slice(0, slash) : "";
			if (dir && !(await adapter.exists(dir))) {
				await adapter.mkdir(dir);
			}
			const raw = JSON.stringify(this.data, null, 2);
			await adapter.write(this.path, raw);
			this.lastRaw = raw;
		} catch (e) {
			console.error("zenvault: failed to write order file", e);
			new Notice("Zenvault: failed to write order file");
		}
	}
}

class ZenvaultView extends ItemView {
	private plugin: ZenvaultPlugin;
	/** Expanded folder paths for this session. Root is always expanded. */
	private expanded: Set<string> = new Set();
	private treeEl: HTMLElement | null = null;
	private drag: {
		parentKey: string;
		name: string;
		path: string;
		isFolder: boolean;
	} | null = null;
	private requestRender: () => void;

	constructor(leaf: WorkspaceLeaf, plugin: ZenvaultPlugin) {
		super(leaf);
		this.plugin = plugin;
		this.requestRender = debounce(() => this.render(), 100);
	}

	getViewType(): string {
		return VIEW_TYPE_ZENVAULT;
	}

	getDisplayText(): string {
		return "Zenvault";
	}

	getIcon(): string {
		return "list-ordered";
	}

	async onOpen(): Promise<void> {
		this.contentEl.empty();
		this.contentEl.addClass("zenvault-view");

		// Native explorer-style header: auto-reveal toggle + collapse all.
		const header = this.contentEl.createDiv({ cls: "nav-header" });
		const buttons = header.createDiv({ cls: "nav-buttons-container" });
		const revealBtn = buttons.createDiv({
			cls: "clickable-icon nav-action-button",
			attr: { "aria-label": "Auto-reveal current file" },
		});
		setIcon(revealBtn, "locate");
		revealBtn.toggleClass("is-active", this.plugin.settings.autoReveal);
		revealBtn.addEventListener("click", () => {
			const next = !this.plugin.settings.autoReveal;
			this.plugin.settings.autoReveal = next;
			void this.plugin.saveSettings();
			revealBtn.toggleClass("is-active", next);
			if (next) {
				const file = this.app.workspace.getActiveFile();
				if (file) this.revealFile(file);
			}
		});
		const collapseBtn = buttons.createDiv({
			cls: "clickable-icon nav-action-button",
			attr: { "aria-label": "Collapse all" },
		});
		setIcon(collapseBtn, "chevrons-down-up");
		collapseBtn.addEventListener("click", () => {
			this.expanded.clear();
			this.render();
		});

		this.treeEl = this.contentEl.createDiv({
			cls: "nav-files-container zv-tree",
		});

		this.registerEvent(
			this.app.vault.on("create", () => this.requestRender())
		);
		this.registerEvent(
			this.app.vault.on("delete", () => this.requestRender())
		);
		this.registerEvent(
			this.app.vault.on("rename", () => this.requestRender())
		);
		// Track the active file so the matching row stays highlighted, and
		// auto-reveal it when the toggle is on.
		this.registerEvent(
			this.app.workspace.on("file-open", (file) => {
				if (file && this.plugin.settings.autoReveal) {
					this.revealFile(file);
				} else {
					this.requestRender();
				}
			})
		);
		// Re-read order.json if it changed externally whenever this view gains focus.
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				if (leaf === this.leaf) void this.checkExternalChange();
			})
		);

		await this.plugin.orderStore.reloadIfChangedExternally();
		this.render();
	}

	async onClose(): Promise<void> {
		this.contentEl.empty();
	}

	private async checkExternalChange(): Promise<void> {
		if (await this.plugin.orderStore.reloadIfChangedExternally()) {
			this.render();
		}
	}

	/** Expand every ancestor of `file`, re-render, and scroll its row into view. */
	revealFile(file: TFile): void {
		let parent = file.parent;
		while (parent && !parent.isRoot()) {
			this.expanded.add(parent.path);
			parent = parent.parent;
		}
		this.render();
		const rowEl = this.treeEl?.querySelector(
			`[data-path="${CSS.escape(file.path)}"]`
		);
		rowEl?.scrollIntoView({ block: "nearest" });
	}

	render(): void {
		if (!this.treeEl) return;
		// Full re-render nukes the DOM, which resets the scroll position -
		// on a delete/create that made the view jump to the top. Preserve it
		// (the scroller may be the tree or the view content, so keep both).
		const treeScroll = this.treeEl.scrollTop;
		const contentScroll = this.contentEl.scrollTop;
		this.treeEl.empty();
		// Root renders expanded: its children are the top level of the tree.
		this.renderChildren(this.app.vault.getRoot(), this.treeEl, 0);
		this.treeEl.scrollTop = treeScroll;
		this.contentEl.scrollTop = contentScroll;
	}

	private renderChildren(
		folder: TFolder,
		parentEl: HTMLElement,
		depth: number
	): void {
		const children = this.plugin.sortedChildren(folder);
		const key = folderKey(folder);
		for (const child of children) {
			this.renderRow(folder, key, child, parentEl, depth);
		}
	}

	private renderRow(
		parent: TFolder,
		parentKey: string,
		child: TAbstractFile,
		parentEl: HTMLElement,
		depth: number
	): void {
		const isFolder = child instanceof TFolder;
		const isExpanded = isFolder && this.expanded.has(child.path);

		// Native file-explorer markup so themes style us like the core Files
		// view: tree-item / tree-item-self / tree-item-children.
		const item = parentEl.createDiv({
			cls: isFolder
				? "tree-item nav-folder" + (isExpanded ? "" : " is-collapsed")
				: "tree-item nav-file",
		});
		const row = item.createDiv({
			cls: isFolder
				? "tree-item-self nav-folder-title is-clickable mod-collapsible"
				: "tree-item-self nav-file-title is-clickable",
		});
		row.setAttribute("draggable", "true");
		row.setAttribute("data-path", child.path);
		row.addEventListener("contextmenu", (e: MouseEvent) => {
			e.preventDefault();
			this.showContextMenu(e, child);
		});

		if (isFolder) {
			const chevron = row.createDiv({
				cls: "tree-item-icon collapse-icon nav-folder-collapse-indicator",
			});
			setIcon(chevron, "right-triangle");
			const toggle = () => {
				if (this.expanded.has(child.path)) this.expanded.delete(child.path);
				else this.expanded.add(child.path);
				this.render();
			};
			row.addEventListener("click", toggle);
		} else {
			const activeFile = this.app.workspace.getActiveFile();
			if (activeFile && activeFile.path === child.path) {
				row.addClass("is-active");
			}
			row.addEventListener("click", () => {
				if (child instanceof TFile) {
					void this.app.workspace.getLeaf(false).openFile(child);
				}
			});
		}

		row.createDiv({
			cls: isFolder
				? "tree-item-inner nav-folder-title-content"
				: "tree-item-inner nav-file-title-content",
			// Native explorer hides the .md extension; mirror that.
			text: child instanceof TFile ? child.basename : child.name,
		});

		// Hover up/down controls — keyboard/trackpad fallback for DnD.
		const controls = row.createDiv({ cls: "zv-controls" });
		const upBtn = controls.createEl("button", {
			cls: "zv-btn",
			attr: { "aria-label": "Move up" },
		});
		setIcon(upBtn, "chevron-up");
		upBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			this.moveBy(parent, parentKey, child.name, -1);
		});
		const downBtn = controls.createEl("button", {
			cls: "zv-btn",
			attr: { "aria-label": "Move down" },
		});
		setIcon(downBtn, "chevron-down");
		downBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			this.moveBy(parent, parentKey, child.name, 1);
		});

		// HTML5 drag and drop. Between rows = position in THAT row's folder
		// (same folder = reorder, different folder = real move, up or down).
		// Onto a folder row's center band = move INTO that folder.
		row.addEventListener("dragstart", (e: DragEvent) => {
			this.drag = {
				parentKey,
				name: child.name,
				path: child.path,
				isFolder,
			};
			if (e.dataTransfer) {
				e.dataTransfer.setData("text/plain", child.name);
				e.dataTransfer.effectAllowed = "move";
			}
			row.addClass("zv-dragging");
		});
		row.addEventListener("dragend", () => {
			this.drag = null;
			row.removeClass("zv-dragging");
			this.clearDropIndicators();
		});
		const dropZone = (e: DragEvent): "into" | "before" | "after" | null => {
			if (!this.drag || this.drag.path === child.path) return null;
			// A folder can never move into itself or its own subtree.
			if (
				this.drag.isFolder &&
				child.path.startsWith(this.drag.path + "/")
			) {
				return null;
			}
			const y = e.offsetY;
			const h = row.clientHeight;
			if (isFolder && y > h * 0.25 && y < h * 0.75) return "into";
			return y < h / 2 ? "before" : "after";
		};
		row.addEventListener("dragover", (e: DragEvent) => {
			const zone = dropZone(e);
			if (!zone) return;
			e.preventDefault();
			e.stopPropagation();
			if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
			this.clearDropIndicators();
			row.addClass(
				zone === "into"
					? "zv-drop-into"
					: zone === "before"
						? "zv-drop-before"
						: "zv-drop-after"
			);
		});
		row.addEventListener("dragleave", () => {
			row.removeClass("zv-drop-before");
			row.removeClass("zv-drop-after");
			row.removeClass("zv-drop-into");
		});
		row.addEventListener("drop", (e: DragEvent) => {
			const zone = dropZone(e);
			this.clearDropIndicators();
			if (!zone || !this.drag) return;
			e.preventDefault();
			e.stopPropagation();
			const drag = this.drag;
			this.drag = null;
			if (zone === "into") {
				void this.performDrop(drag, child as TFolder, null);
			} else if (drag.parentKey === parentKey) {
				this.applyMove(
					parent,
					parentKey,
					drag.name,
					child.name,
					zone === "before"
				);
			} else {
				void this.performDrop(drag, parent, {
					targetName: child.name,
					before: zone === "before",
				});
			}
		});

		// Expanded folder: children nest inside the tree-item, native-style.
		if (isFolder && isExpanded) {
			const childrenEl = item.createDiv({
				cls: "tree-item-children nav-folder-children",
			});
			this.renderChildren(child as TFolder, childrenEl, depth + 1);
		}
	}

	/**
	 * Move the dragged item into `dest` via fileManager.renameFile (links
	 * update vault-wide; the plugin's rename handler migrates order keys).
	 * `position` places it between rows of dest; null appends at the end.
	 */
	private async performDrop(
		drag: { path: string; name: string },
		dest: TFolder,
		position: { targetName: string; before: boolean } | null
	): Promise<void> {
		const af = this.app.vault.getAbstractFileByPath(drag.path);
		if (!af) return;
		const base = dest.isRoot() ? "" : dest.path + "/";
		const newPath = base + drag.name;
		if (newPath === drag.path) return;
		if (this.app.vault.getAbstractFileByPath(newPath)) {
			new Notice(
				`Zenvault: "${drag.name}" already exists in ${dest.isRoot() ? "the vault root" : dest.path}`
			);
			return;
		}
		// Capture the destination's intended order BEFORE the move so the
		// dropped item lands exactly where it was released.
		const destKey = folderKey(dest);
		const names = this.effectiveNames(dest).filter((n) => n !== drag.name);
		if (position) {
			const i = names.indexOf(position.targetName);
			if (i >= 0) names.splice(position.before ? i : i + 1, 0, drag.name);
			else names.push(drag.name);
		} else {
			names.push(drag.name);
		}
		await this.app.fileManager.renameFile(af, newPath);
		this.plugin.orderStore.setOrder(destKey, names);
		this.expanded.add(dest.isRoot() ? "/" : dest.path);
		this.render();
	}

	/**
	 * Native-parity context menu. Standard file operations first, then the
	 * `file-menu` workspace event so every plugin that extends the core
	 * explorer's menu (templates, image tools, bookmarks, ...) appears here too.
	 */
	private showContextMenu(e: MouseEvent, af: TAbstractFile): void {
		const app = this.app;
		const menu = new Menu();

		if (af instanceof TFolder) {
			menu.addItem((i) =>
				i
					.setTitle("New note")
					.setIcon("file-plus")
					.onClick(async () => {
						const fm = app.fileManager as unknown as {
							createNewMarkdownFile?: (
								folder: TFolder,
								name: string
							) => Promise<TFile>;
						};
						const created = await fm.createNewMarkdownFile?.(
							af,
							"Untitled"
						);
						if (created) {
							await app.workspace.getLeaf(false).openFile(created);
						}
					})
			);
			menu.addItem((i) =>
				i
					.setTitle("New folder")
					.setIcon("folder-plus")
					.onClick(async () => {
						const base = af.isRoot() ? "" : af.path + "/";
						let name = "Untitled";
						let n = 1;
						while (app.vault.getAbstractFileByPath(base + name)) {
							name = `Untitled ${++n}`;
						}
						const created = await app.vault.createFolder(
							base + name
						);
						this.expanded.add(af.path);
						this.render();
						// Make the new folder impossible to lose: scroll its
						// row into view and immediately prompt for its name.
						const rowEl = this.treeEl?.querySelector(
							`[data-path="${CSS.escape(created.path)}"]`
						);
						rowEl?.scrollIntoView({ block: "nearest" });
						new RenameModal(app, created).open();
					})
			);
			menu.addSeparator();
		}

		menu.addItem((i) =>
			i
				.setTitle("Rename...")
				.setIcon("pencil")
				.onClick(() => {
					new RenameModal(app, af).open();
				})
		);
		menu.addItem((i) =>
			i
				.setTitle("Delete")
				.setIcon("trash")
				.onClick(() => {
					void app.fileManager.trashFile(af);
				})
		);
		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle("Copy path")
				.setIcon("copy")
				.onClick(() => {
					void navigator.clipboard.writeText(af.path);
				})
		);
		menu.addItem((i) =>
			i
				.setTitle("Reveal in Finder")
				.setIcon("folder-open")
				.onClick(() => {
					const shell = app as unknown as {
						showInFolder?: (path: string) => void;
					};
					shell.showInFolder?.(af.path);
				})
		);
		menu.addSeparator();

		app.workspace.trigger("file-menu", menu, af, "zenvault");
		menu.showAtMouseEvent(e);
	}

	private clearDropIndicators(): void {
		if (!this.treeEl) return;
		this.treeEl
			.querySelectorAll(".zv-drop-before, .zv-drop-after, .zv-drop-into")
			.forEach((el) => {
				el.removeClass("zv-drop-before");
				el.removeClass("zv-drop-after");
				el.removeClass("zv-drop-into");
			});
	}

	/** Current effective (rendered) order of a folder's visible children. */
	private effectiveNames(folder: TFolder): string[] {
		return this.plugin.sortedChildren(folder).map((c) => c.name);
	}

	private moveBy(
		folder: TFolder,
		key: string,
		name: string,
		delta: number
	): void {
		const names = this.effectiveNames(folder);
		const idx = names.indexOf(name);
		const target = idx + delta;
		if (idx < 0 || target < 0 || target >= names.length) return;
		names[idx] = names[target];
		names[target] = name;
		this.commitOrder(key, names);
	}

	private applyMove(
		folder: TFolder,
		key: string,
		dragName: string,
		targetName: string,
		before: boolean
	): void {
		if (dragName === targetName) return;
		const names = this.effectiveNames(folder).filter((n) => n !== dragName);
		const targetIdx = names.indexOf(targetName);
		if (targetIdx < 0) return;
		names.splice(before ? targetIdx : targetIdx + 1, 0, dragName);
		this.commitOrder(key, names);
	}

	/** Materialize the folder's complete order into order.json and re-render. */
	private commitOrder(key: string, names: string[]): void {
		this.plugin.orderStore.setOrder(key, names);
		this.render();
	}
}

export default class ZenvaultPlugin extends Plugin {
	settings: ZenvaultSettings = { ...DEFAULT_SETTINGS };
	orderStore: OrderStore = new OrderStore(this);

	async onload(): Promise<void> {
		await this.loadSettings();
		await this.orderStore.load();

		this.registerView(
			VIEW_TYPE_ZENVAULT,
			(leaf) => new ZenvaultView(leaf, this)
		);

		this.addRibbonIcon("list-ordered", "Open Zenvault reorder view", () => {
			void this.activateView();
		});

		this.addCommand({
			id: "open-reorder-view",
			name: "Open Zenvault reorder view",
			callback: () => {
				void this.activateView();
			},
		});

		// Renames AND moves (Obsidian fires "rename" for both): keep order
		// data pointing at the new paths.
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				this.orderStore.handleRename(
					oldPath,
					file.path,
					file instanceof TFolder
				);
				this.refreshViews();
			})
		);

		this.addSettingTab(new ZenvaultSettingTab(this.app, this));

		// Resident left-sidebar tab: create it once the workspace is ready if
		// it's not already there (Obsidian persists it across restarts), but
		// don't steal focus from whatever tab the user had active. Leaves that
		// persisted in the RIGHT sidebar (pre-0.2 layouts) migrate left.
		this.app.workspace.onLayoutReady(() => {
			const { workspace } = this.app;
			for (const stray of workspace.getLeavesOfType(VIEW_TYPE_ZENVAULT)) {
				if (stray.getRoot() === workspace.rightSplit) stray.detach();
			}
			void (async () => {
				let leaf: WorkspaceLeaf | null =
					workspace.getLeavesOfType(VIEW_TYPE_ZENVAULT)[0] ?? null;
				if (!leaf) {
					leaf = workspace.getLeftLeaf(false);
					if (!leaf) return;
					await leaf.setViewState({
						type: VIEW_TYPE_ZENVAULT,
						active: false,
					});
				}
				// Default left-sidebar tab: show Zenvault (not Files) on launch,
				// without moving keyboard focus out of the editor.
				await workspace.revealLeaf(leaf);
			})();
		});
	}

	onunload(): void {
		// Obsidian detaches our leaves automatically on plugin unload.
	}

	async activateView(): Promise<void> {
		const { workspace } = this.app;
		const existing = workspace.getLeavesOfType(VIEW_TYPE_ZENVAULT);
		let leaf: WorkspaceLeaf | null = existing[0] ?? null;
		if (!leaf) {
			// Live in the left sidebar, alongside the core Files explorer —
			// where Make.md's navigator used to sit.
			leaf = workspace.getLeftLeaf(false);
			if (!leaf) return;
			await leaf.setViewState({ type: VIEW_TYPE_ZENVAULT, active: true });
		}
		workspace.revealLeaf(leaf);
	}

	/**
	 * A folder's children in effective order: names listed in order.json first
	 * (existing children only, in listed order), then unlisted children in
	 * byte order. Dotfiles/dotfolders never shown.
	 */
	sortedChildren(folder: TFolder): TAbstractFile[] {
		const visible = folder.children.filter(
			(c) => !c.name.startsWith(".")
		);
		const listed = this.orderStore.getOrder(folderKey(folder)) ?? [];
		const byName = new Map<string, TAbstractFile>(
			visible.map((c) => [c.name, c])
		);
		const out: TAbstractFile[] = [];
		for (const name of listed) {
			const child = byName.get(name);
			if (child) {
				out.push(child);
				byName.delete(name);
			}
		}
		const rest = Array.from(byName.values()).sort((a, b) =>
			byteCompare(a.name, b.name)
		);
		out.push(...rest);
		return out;
	}

	refreshViews(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(
			VIEW_TYPE_ZENVAULT
		)) {
			const view = leaf.view;
			if (view instanceof ZenvaultView) view.render();
		}
	}

	async loadSettings(): Promise<void> {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			await this.loadData()
		);
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}
}

class ZenvaultSettingTab extends PluginSettingTab {
	private plugin: ZenvaultPlugin;

	constructor(app: App, plugin: ZenvaultPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("Order file path")
			.setDesc(
				"Vault-relative path of the order sidecar shared with ZenNotes."
			)
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_SETTINGS.orderFilePath)
					.setValue(this.plugin.settings.orderFilePath)
					.onChange(async (value) => {
						const next = value.trim() || DEFAULT_SETTINGS.orderFilePath;
						this.plugin.settings.orderFilePath = next;
						await this.plugin.saveSettings();
						await this.plugin.orderStore.load();
						this.plugin.refreshViews();
					})
			);
	}
}
