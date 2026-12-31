/**
 * Minimal in-memory stand-in for the "obsidian" module, used by the headless
 * harness (scripts/harness.ts) to exercise the plugin's command paths against
 * a live SolScribe server without launching the Obsidian app. Only the API
 * surface the plugin actually touches is implemented.
 */
import { request as httpsRequest } from "https";
import { request as httpRequest } from "http";

export const Platform = { isDesktopApp: false };

export function normalizePath(path: string): string {
	return path.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/|\/$/g, "");
}

export class TAbstractFile {
	constructor(public path: string) {}
	get name(): string {
		const idx = this.path.lastIndexOf("/");
		return idx === -1 ? this.path : this.path.slice(idx + 1);
	}
}

export class TFile extends TAbstractFile {
	get basename(): string {
		return this.name.replace(/\.md$/, "");
	}
}

export class TFolder extends TAbstractFile {}

export class Vault {
	files = new Map<string, string>();
	folders = new Set<string>();
	/** Like Obsidian, hand out one TFile object per file for as long as it exists. */
	private handles = new Map<string, TFile>();

	private handle(path: string): TFile {
		const file = this.handles.get(path) ?? new TFile(path);
		this.handles.set(path, file);
		return file;
	}

	getAbstractFileByPath(path: string): TAbstractFile | null {
		const p = normalizePath(path);
		if (this.files.has(p)) return this.handle(p);
		if (this.folders.has(p)) return new TFolder(p);
		return null;
	}

	getMarkdownFiles(): TFile[] {
		return [...this.files.keys()]
			.filter((p) => p.endsWith(".md"))
			.map((p) => this.handle(p));
	}

	async createFolder(path: string): Promise<void> {
		this.folders.add(normalizePath(path));
	}

	async create(path: string, content: string): Promise<TFile> {
		const p = normalizePath(path);
		if (this.files.has(p)) throw new Error(`File already exists: ${p}`);
		this.files.set(p, content);
		this.handles.delete(p);
		return this.handle(p);
	}

	async modify(file: TFile, content: string): Promise<void> {
		if (!this.files.has(file.path)) throw new Error(`No such file: ${file.path}`);
		this.files.set(file.path, content);
	}

	async process(file: TFile, fn: (data: string) => string): Promise<string> {
		// Atomic, as in Obsidian: nothing can change the file between read and write.
		const current = this.files.get(file.path);
		if (current === undefined) throw new Error(`No such file: ${file.path}`);
		const content = fn(current);
		this.files.set(file.path, content);
		return content;
	}

	async read(file: TFile): Promise<string> {
		const content = this.files.get(file.path);
		if (content === undefined) throw new Error(`No such file: ${file.path}`);
		return content;
	}
}

class MetadataCache {
	constructor(private readonly vault: Vault) {}

	getFileCache(file: TFile): { frontmatter?: Record<string, unknown> } | null {
		const content = this.vault.files.get(file.path);
		if (content === undefined) return null;
		const match = /^---\n([\s\S]*?)\n---/.exec(content);
		if (!match) return {};
		const frontmatter: Record<string, unknown> = {};
		for (const line of (match[1] ?? "").split("\n")) {
			const kv = /^([\w-]+):\s*(.*)$/.exec(line);
			if (kv && kv[1] !== undefined && kv[2] !== undefined) {
				frontmatter[kv[1]] = kv[2].replace(/^"|"$/g, "");
			}
		}
		return { frontmatter };
	}
}

class Workspace {
	onLayoutReady(cb: () => void): void {
		// Harness drives ticks explicitly; don't auto-fire background work.
		void cb;
	}
	getLeaf(_new: boolean): { openFile: (f: TFile) => Promise<void> } {
		return { openFile: async () => undefined };
	}
}

export class App {
	vault = new Vault();
	metadataCache = new MetadataCache(this.vault);
	workspace = new Workspace();
}

export class Notice {
	constructor(message: string, _timeout?: number) {
		console.log(`[Notice] ${message}`);
	}
}

export class Plugin {
	settings?: unknown;
	private data: unknown = undefined;
	constructor(
		public app: App,
		public manifest: unknown,
	) {}
	async onload(): Promise<void> {}
	addCommand(_cmd: unknown): void {}
	addSettingTab(_tab: unknown): void {}
	registerInterval(id: number): number {
		clearInterval(id);
		return id;
	}
	async loadData(): Promise<unknown> {
		return this.data;
	}
	async saveData(data: unknown): Promise<void> {
		this.data = data;
	}
}

export class PluginSettingTab {
	containerEl = { empty: () => undefined };
	app: App;
	constructor(app: App, _plugin: unknown) {
		this.app = app;
	}
	display(): void {}
}

/** Tiny moment() stand-in: supports the YYYY/MM/DD tokens the plugin uses. */
export function moment(
	input: string,
	_parseFormat: string,
): { format: (fmt: string) => string } {
	const [y = "1970", m = "01", d = "01"] = input.split("-");
	return {
		format: (fmt: string): string =>
			fmt
				.replace(/YYYY/g, y)
				.replace(/MM/g, m)
				.replace(/DD/g, d),
	};
}

export interface TextComponent {
	inputEl: { type: string };
	setPlaceholder(placeholder: string): TextComponent;
	setValue(value: string): TextComponent;
	onChange(cb: (value: string) => unknown): TextComponent;
}

export interface ToggleComponent {
	setValue(value: boolean): ToggleComponent;
	onChange(cb: (value: boolean) => unknown): ToggleComponent;
}

export interface SliderComponent {
	setLimits(min: number, max: number, step: number): SliderComponent;
	setValue(value: number): SliderComponent;
	setDynamicTooltip(): SliderComponent;
	onChange(cb: (value: number) => unknown): SliderComponent;
}

export interface ButtonComponent {
	setButtonText(text: string): ButtonComponent;
	setDisabled(disabled: boolean): ButtonComponent;
	onClick(cb: () => unknown): ButtonComponent;
}

export interface DropdownComponent {
	addOption(value: string, display: string): DropdownComponent;
	setValue(value: string): DropdownComponent;
	onChange(cb: (value: string) => unknown): DropdownComponent;
}

export class Setting {
	constructor(_el: unknown) {}
	setName(_n: string): this {
		return this;
	}
	setDesc(_d: string): this {
		return this;
	}
	setHeading(): this {
		return this;
	}
	addText(_cb: (text: TextComponent) => unknown): this {
		return this;
	}
	addToggle(_cb: (toggle: ToggleComponent) => unknown): this {
		return this;
	}
	addSlider(_cb: (slider: SliderComponent) => unknown): this {
		return this;
	}
	addButton(_cb: (button: ButtonComponent) => unknown): this {
		return this;
	}
	addDropdown(_cb: (dropdown: DropdownComponent) => unknown): this {
		return this;
	}
}

export class FuzzySuggestModal<T> {
	constructor(public app: App) {}
	setPlaceholder(_p: string): void {}
	open(): void {
		const self = this as unknown as {
			getItems: () => T[];
			onChooseItem: (item: T) => void;
		};
		const items = self.getItems();
		if (items.length > 0) {
			// Headless: "pick" the first (newest) item.
			self.onChooseItem(items[0] as T);
		}
	}
}

export interface RequestUrlParam {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	throw?: boolean;
}

export interface RequestUrlResponse {
	status: number;
	text: string;
}

let mockRequestUrl: ((param: RequestUrlParam) => Promise<RequestUrlResponse>) | undefined;

// Synthetic tests can observe the real plugin transport boundary without network access.
export function setRequestUrlMock(mock?: (param: RequestUrlParam) => Promise<RequestUrlResponse>): void {
	mockRequestUrl = mock;
}

export function requestUrl(param: RequestUrlParam): Promise<RequestUrlResponse> {
	if (mockRequestUrl) return mockRequestUrl(param);
	return new Promise((resolve, reject) => {
		const url = new URL(param.url);
		const isHttps = url.protocol === "https:";
		const fn = isHttps ? httpsRequest : httpRequest;
		const req = fn(
			url,
			{
				method: param.method ?? "GET",
				headers: param.headers ?? {},
				// Node verifies HTTPS certificates by default, like the plugin expects.
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.on("end", () => {
					resolve({
						status: res.statusCode ?? 0,
						text: Buffer.concat(chunks).toString("utf8"),
					});
				});
			},
		);
		req.on("error", reject);
		req.end();
	});
}
