import { parse } from "@babel/parser";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";

type Node = { type: string; start: number; end: number; [key: string]: any };
type Dictionary = Readonly<Record<string, string>>;
type Edit = { start: number; end: number; text: string };
const attributes = new Set(["label", "title", "description", "placeholder", "text", "aria-label"]);
const headings: Dictionary = { USAGE: "用法", COMMANDS: "命令", ARGUMENTS: "参数", FLAGS: "选项", EXAMPLES: "示例" };

// Unknown text or changed technical tokens fall back to English.
const URL_PATTERN = /https?:\/\/[^\s"'`<>。，；：！？、）】》」』]*/giu;
const URL_TRAILING_PUNCTUATION = /[.,;:!?。，；：！？、）】》」』]+$/u;
const TOKEN_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
	["argument", /<[A-Za-z][A-Za-z0-9_.|:-]*(?:\.\.\.)?>/g],
	["flag", /(?<![\w-])--[A-Za-z][A-Za-z0-9-]*/g],
	["printf", /%(?:\d+\$)?[-+#0]*(?:\d+|\*)?(?:\.(?:\d+|\*))?(?:hh|h|ll|l|z|t|j|L)?[diuoxXfFeEgGaAcspnOj%]/g],
	["placeholder", /\{\{[^{}]+\}\}|\$\{[^{}]+\}|\{(?:[0-9]+|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\}/g],
];
function countCharacter(value: string, character: string): number {
	return value.split(character).length - 1;
}
function normalizeUrl(value: string): string {
	let result = value.replace(URL_TRAILING_PUNCTUATION, "");
	let changed = true;
	while (changed) {
		const stripped = result.replace(URL_TRAILING_PUNCTUATION, "");
		changed = stripped !== result;
		result = stripped;
		for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]] as const) {
			if (result.endsWith(close) && countCharacter(result, close) > countCharacter(result, open)) {
				result = result.slice(0, -1);
				changed = true;
			}
		}
	}
	return result;
}
// Compare technical tokens as a multiset while ignoring sentence punctuation around URLs.
export function tokens(value: string): string {
	const found: string[] = [];
	const orderedPrintf: string[] = [];
	const withoutUrls = value.replace(URL_PATTERN, url => {
		found.push("url:" + normalizeUrl(url));
		return " ".repeat(url.length);
	});
	for (const [kind, pattern] of TOKEN_PATTERNS) {
		for (const match of withoutUrls.matchAll(pattern)) {
			if (kind === "printf") orderedPrintf.push(match[0]);
			else found.push(kind + ":" + match[0]);
		}
	}
	return [...found.sort(), ...orderedPrintf.map(value => "printf:" + value)].join("\n");
}
export function lookup(dict: Dictionary, value: string): string {
	const result = Object.hasOwn(dict, value) ? dict[value] : undefined;
	return typeof result === "string" && result.trim() && tokens(value) === tokens(result) ? result : value;
}
function ast(source: string, file: string) {
	try {
		return parse(source, { sourceType: "module", plugins: file.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"] });
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error("Unable to parse localization target " + file + ": " + detail, { cause: error });
	}
}
function visit(node: Node, parent: Node | undefined, fn: (node: Node, parent?: Node) => boolean | void) {
	if (fn(node, parent) === false) return;
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) {
			for (const item of value) if (item?.type) visit(item, node, fn);
		} else if (value && typeof value === "object" && "type" in value) {
			visit(value as Node, node, fn);
		}
	}
}
const prop = (node: Node | undefined) => node?.type === "Identifier" ? node.name : node?.type === "StringLiteral" ? node.value : undefined;
export function applyEdits(source: string, edits: Edit[], file = "<source>") {
	const unique = new Map<string, Edit>();
	for (const edit of edits) {
		if (edit.start < 0 || edit.end < edit.start || edit.end > source.length) {
			throw new Error("Invalid localization edit range in " + file + ": " + edit.start + "-" + edit.end);
		}
		const key = String(edit.start) + ":" + String(edit.end);
		const existing = unique.get(key);
		if (existing) {
			if (existing.text !== edit.text) throw new Error("Conflicting localization edits in " + file + " at " + key);
			continue;
		}
		unique.set(key, edit);
	}
	const ordered = [...unique.values()].sort((a, b) => b.start - a.start || b.end - a.end);
	let previousStart = source.length;
	for (const edit of ordered) {
		if (edit.end > previousStart) {
			throw new Error("Overlapping localization edits in " + file + " at " + edit.start + "-" + edit.end);
		}
		source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
		previousStart = edit.start;
	}
	return source;
}
export function transform(source: string, file: string, dict: Dictionary) {
	const edits: Edit[] = [];
	const jsx = file.endsWith(".tsx");
	const commandHelp = file === "packages/coding-agent/src/cli/command-help.ts";
	const command = commandHelp || /\/(?:commands\/[^/]+|slash-commands\/builtin-[^/]+)\.ts$/.test(file);
	const cli = file === "packages/utils/src/cli.ts";
	const settingsPages = file === "packages/coding-agent/src/ui/overlays/settings/pages.ts";
	function literal(node: Node, table: Dictionary = dict) {
		const translated = lookup(table, node.value);
		if (translated !== node.value) edits.push({ start: node.start, end: node.end, text: JSON.stringify(translated) });
	}
	function expression(node?: Node) {
		if (!node) return;
		if (node.type === "StringLiteral") literal(node);
		else if (node.type === "ConditionalExpression") {
			expression(node.consequent); expression(node.alternate);
		} else if (node.type === "SequenceExpression") expression(node.expressions.at(-1));
		else if (node.type === "ArrowFunctionExpression" && node.body?.type !== "BlockStatement") expression(node.body);
	}
	visit(ast(source, file) as unknown as Node, undefined, (node, parent) => {
		if (jsx && node.type === "JSXText") {
			const original = source.slice(node.start, node.end);
			const trimmed = original.trim();
			const decoded = String(node.value);
			const display = decoded.trim();
			// Babel decodes HTML entities. Keep raw surrounding whitespace, and
			// skip ambiguous whitespace entities at the boundaries.
			const edges = (value: string) => [value.slice(0, value.length - value.trimStart().length), value.slice(value.trimEnd().length)];
			const translated = lookup(dict, display);
			if (trimmed && display && translated !== display && JSON.stringify(edges(original)) === JSON.stringify(edges(decoded))) {
				const start = node.start + original.indexOf(trimmed);
				edits.push({ start, end: start + trimmed.length, text: "{" + JSON.stringify(translated) + "}" });
			}
		}
		if (jsx && node.type === "JSXAttribute" && attributes.has(node.name?.name)) {
			if (node.value?.type === "StringLiteral") {
				const translated = lookup(dict, node.value.value);
				if (translated !== node.value.value) {
					// JS string expressions safely encode quotes, backslashes and newlines.
					edits.push({ start: node.value.start, end: node.value.end, text: "{" + JSON.stringify(translated) + "}" });
				}
			} else if (node.value?.type === "JSXExpressionContainer") expression(node.value.expression);
		}
		if (jsx && node.type === "JSXExpressionContainer" && (parent?.type === "JSXElement" || parent?.type === "JSXFragment")) {
			expression(node.expression);
		}
		if (settingsPages && node.type === "ObjectProperty" && !node.computed &&
			["label", "lead"].includes(prop(node.key) ?? "") && node.value?.type === "StringLiteral") {
			const before = edits.length;
			literal(node.value);
			if (edits.length > before) return false;
		}
		if (command && (node.type === "ObjectProperty" || node.type === "ClassProperty") &&
			!node.computed && prop(node.key) === "description" && node.value?.type === "StringLiteral") {
			const before = edits.length;
			literal(node.value);
			if (edits.length > before) return false;
		}
		if (cli && node.type === "CallExpression" && node.callee?.type === "MemberExpression" &&
			node.callee.object?.name === "lines" && node.callee.property?.name === "push" && !node.callee.computed) {
			const before = edits.length;
			for (const arg of node.arguments) if (arg.type === "StringLiteral") literal(arg, headings);
			if (edits.length > before) return false;
		}
	});
	const result = applyEdits(source, edits, file);
	if (edits.length) ast(result, file);
	return { source: result, count: edits.length };
}
export function replaceExactly(source: string, from: string, to: string, file: string) {
	if (source.split(from).length !== 2) throw new Error("Required anchor changed: " + file + " :: " + from);
	return source.replace(from, () => to);
}
export function appendDictionaryLicense(source: string, dictionaryLicense: string, file: string): string {
	const output = '`OMP License and Third-Party Notices\\n\\n${sections.join("\\n\\n")}\\n`';
	const notice = JSON.stringify("\nChinese localization dictionary (yebuwudong/omp-zh, MIT)\n\n" + dictionaryLicense);
	const result = replaceExactly(source, "return " + output + ";", "return " + output + " + " + notice + ";", file);
	ast(result, file);
	return result;
}
async function walk(root: string): Promise<string[]> {
	const out: string[] = [];
	for (const entry of await readdir(root, { withFileTypes: true })) {
		const file = join(root, entry.name);
		if (entry.isDirectory()) out.push(...await walk(file));
		else if (entry.isFile()) out.push(file);
	}
	return out;
}
// Do not evaluate native-dependent registry modules during cross compilation,
// and do not guess dynamic setting strings. The compiled projection selects
// only actual requested values from a compressed dictionary on cache misses.
export function renderRuntimeDictionary(serialized: Uint8Array): { source: string; compressedBytes: number } {
	const compressed = gzipSync(serialized, { level: 9 });
	const source = [
		'// Generated at build time. No full dictionary is allocated on import.',
		'import { gunzipSync } from "node:zlib";',
		'const encoded = ' + JSON.stringify(compressed.toString("base64")) + ';',
		'export type ZhDisplay = (value: string) => string;',
		'type DisplayEntry = { ui?: { label?: string; description?: string; warning?: string; options?: readonly { label?: string; description?: string }[] | "runtime" } };',
		'function translatorFor(selected: ReadonlyMap<string, string>): ZhDisplay { return value => selected.get(value) ?? value; }',
		'export function createZhDisplay(entries: readonly DisplayEntry[]): ZhDisplay {',
		'  const requested = new Set<string>();',
		'  const add = (value: string | undefined) => { if (typeof value === "string") requested.add(value); };',
		'  for (const { ui } of entries) {',
		'    if (!ui) continue; add(ui.label); add(ui.description); add(ui.warning);',
		'    if (Array.isArray(ui.options)) for (const option of ui.options) { add(option.label); add(option.description); }',
		'  }',
		'  if (requested.size === 0) return value => value;',
		'  const dictionary = JSON.parse(gunzipSync(Buffer.from(encoded, "base64")).toString("utf8")) as Record<string, string>;',
		'  const selected = new Map<string, string>();',
		'  for (const value of requested) if (Object.hasOwn(dictionary, value)) selected.set(value, dictionary[value]);',
		'  return translatorFor(selected);',
		'}',
		'',
	].join("\n");
	return { source, compressedBytes: compressed.length };
}
async function main() {
	const root = process.cwd();
	const dict: Dictionary = {
		...JSON.parse(await readFile(join(import.meta.dir, "dict-extra.json"), "utf8")),
		...JSON.parse(await readFile(join(import.meta.dir, "dict.json"), "utf8")),
		...JSON.parse(await readFile(join(import.meta.dir, "overrides.json"), "utf8")),
	};
	const licenseFile = join(root, "packages/coding-agent/src/cli/license.ts");
	const dictionaryLicense = await readFile(join(import.meta.dir, "LICENSE-dictionary"), "utf8");
	const licenseSource = appendDictionaryLicense(await readFile(licenseFile, "utf8"), dictionaryLicense, licenseFile);
	await writeFile(licenseFile, licenseSource);
	const paths = [
		...await walk(join(root, "packages/coding-agent/src/ui")),
		...await walk(join(root, "packages/coding-agent/src/commands")),
		...await walk(join(root, "packages/coding-agent/src/slash-commands")),
		...await walk(join(root, "packages/stats/src/client")),
		join(root, "packages/utils/src/cli.ts"),
		join(root, "packages/coding-agent/src/cli/command-help.ts"),
	];
	let count = 0; let modified = 0;
	for (const file of paths) {
		const name = relative(root, file).replaceAll("\\", "/");
		if (!name.endsWith(".tsx") && !/\/(?:commands\/[^/]+|slash-commands\/builtin-[^/]+)\.ts$/.test(name) && name !== "packages/utils/src/cli.ts" && name !== "packages/coding-agent/src/cli/command-help.ts" && name !== "packages/coding-agent/src/ui/overlays/settings/pages.ts") continue;
		const source = await readFile(file, "utf8");
		const result = transform(source, name, dict);
		if (result.count) { await writeFile(file, result.source); count += result.count; modified++; }
	}
	// Translate only the settings display projection, not persisted values.
	const settings = join(root, "packages/coding-agent/src/config/settings-defs.ts");
	let src = await readFile(settings, "utf8");
	const validEntries = Object.entries(dict).filter(([k, v]) => k !== v && lookup(dict, k) === v);
	const serialized = Buffer.from(JSON.stringify(Object.fromEntries(validEntries)));
	const generated = renderRuntimeDictionary(serialized);
	const proof = process.env.OMP_ZH_SMOKE_DICTIONARY_OUT;
	if (proof) await writeFile(proof, serialized);
	console.log(JSON.stringify({ fullDictionaryEntries: validEntries.length, compressedDictionaryBytes: generated.compressedBytes, embeddedBase64Bytes: Math.ceil(generated.compressedBytes / 3) * 4, fullDictionaryBytes: serialized.byteLength }));
	await writeFile(join(root, "packages/coding-agent/src/config/zh-display.generated.ts"), generated.source);
	src = 'import { createZhDisplay, type ZhDisplay } from "./zh-display.generated";\n' + src;
	src = replaceExactly(src, 'function resolveOptions(ui: AnyUiMetadata): OptionList | "runtime" | undefined {', 'function resolveOptions(ui: AnyUiMetadata, zhDisplay: ZhDisplay): OptionList | "runtime" | undefined {', settings);
	src = replaceExactly(src, 'function entryToSettingDef(entry: SettingsDisplayEntry): SettingDef | null {', 'function entryToSettingDef(entry: SettingsDisplayEntry, zhDisplay: ZhDisplay): SettingDef | null {', settings);
	src = replaceExactly(src, 'const options = resolveOptions(ui);', 'const options = resolveOptions(ui, zhDisplay);', settings);
	src = replaceExactly(src, 'defs = [];\n\t\tfor (const entry of entries) {\n\t\t\tconst def = entryToSettingDef(entry);', 'defs = [];\n\t\tconst zhDisplay = createZhDisplay(entries);\n\t\tfor (const entry of entries) {\n\t\t\tconst def = entryToSettingDef(entry, zhDisplay);', settings);
	for (const field of ["label", "description"]) src = replaceExactly(src, field + ": ui." + field + ",", field + ": zhDisplay(ui." + field + "),", settings);
	src = replaceExactly(src, "warning: ui.warning,", "warning: ui.warning === undefined ? undefined : zhDisplay(ui.warning),", settings);
	src = replaceExactly(src, "return ui.options;", "return ui.options.map(option => ({ ...option, label: zhDisplay(option.label), description: option.description === undefined ? undefined : zhDisplay(option.description) }));", settings);
	ast(src, settings); await writeFile(settings, src);
	// Prevent the official updater from replacing the localized binary.
	const update = join(root, "packages/coding-agent/src/cli/update-cli.ts");
	src = await readFile(update, "utf8");
	const reason = "汉化版请从 https://github.com/WhiCCX0/oh-my-pi/releases 更新。";
	src = replaceExactly(src, "export async function canSelfUpdate(): Promise<boolean> {", "export async function canSelfUpdate(): Promise<boolean> {\n\tif (process.env.PI_COMPILED === \"true\") return false;", update);
	src = replaceExactly(src, "export async function runUpdateCommand(opts: UpdateOptions): Promise<UpdateOutcome> {",
		"export async function runUpdateCommand(opts: UpdateOptions): Promise<UpdateOutcome> {\n\tif (process.env.PI_COMPILED === \"true\") { const reason = " + JSON.stringify(reason) + "; console.log(reason); return { kind: \"unsupported\", reason }; }", update);
	ast(src, update); await writeFile(update, src);
	// Compiled localized builds must not advertise the disabled official updater.
	const startup = join(root, "packages/coding-agent/src/main.ts");
	src = await readFile(startup, "utf8");
	src = replaceExactly(src, "async function checkForNewVersion(currentVersion: string): Promise<string | undefined> {",
		"async function checkForNewVersion(currentVersion: string): Promise<string | undefined> {\n\tif (process.env.PI_COMPILED === \"true\") return;", startup);
	ast(src, startup); await writeFile(startup, src);
	// Extend the existing compiled distribution smoke path; no new public command.
	const cliSource = join(root, "packages/coding-agent/src/cli.ts");
	src = await readFile(cliSource, "utf8");
	const smokeAnchor = '\tprocess.stdout.write("smoke-test: ok\\n");';
	const smokeChecks = [
		'\tconst { getTemplate } = await import("./export/html/index");',
		'\tconst template = getTemplate();',
		'\tif (!template.includes(\'window.addEventListener("DOMContentLoaded",function(){\') || template.includes(\'src="https://build.stencil.so/web/omp/\')) throw new Error("Localized inline viewer missing");',
		'\tconst { getAllSettingDefs } = await import("./config/settings-defs");',
		'\tconst defs = getAllSettingDefs([{ path: "audit.setting", type: "enum", defaultValue: "yolo", enumValues: ["yolo"], ui: { tab: "interaction", label: "Yolo", description: "Yolo", options: [{ value: "yolo", label: "Yolo" }] } }]);',
		'\tconst def = defs[0];',
		'\tif (!def || def.path !== "audit.setting" || def.defaultValue !== "yolo" || def.label !== "Yolo（全自动）" || def.description !== "Yolo（全自动）" || def.type !== "submenu" || def.options[0]?.value !== "yolo" || def.options[0]?.label !== "Yolo（全自动）") throw new Error("Localized settings projection failed");',
		'\tconst dictionaryPath = process.env.OMP_ZH_SMOKE_DICTIONARY;',
		'\tif (dictionaryPath) {',
		'\t\tconst full = await Bun.file(dictionaryPath).json();',
		'\t\tconst { orderedSettings } = await import("./config/all-settings");',
		'\t\tconst { createZhDisplay } = await import("./config/zh-display.generated");',
		'\t\tconst registered = orderedSettings(); const zhDisplay = createZhDisplay(registered);',
		'\t\tlet matched = 0; const missing = new Set<string>();',
		'\t\tconst check = (value: unknown) => { if (typeof value !== "string") return; const expected = Object.hasOwn(full, value) ? full[value] : value; if (zhDisplay(value) !== expected) missing.add(value); if (expected !== value) matched++; };',
		'\t\tfor (const { ui } of registered) { if (!ui) continue; check(ui.label); check(ui.description); check(ui.warning); if (Array.isArray(ui.options)) for (const option of ui.options) { check(option.label); check(option.description); } }',
		'\t\tif (missing.size) throw new Error("Settings dictionary mismatches (" + missing.size + "): " + JSON.stringify([...missing].slice(0, 50)));',
		'\t\tif (matched < 100) throw new Error("Insufficient runtime settings dictionary verification: " + matched);',
		'\t\tprocess.stdout.write("settings-dictionary-smoke: " + matched + " matches\\n");',
		'\t}',
		'\tprocess.stdout.write("localization-smoke: ok\\n");',
	].join("\n");
	src = replaceExactly(src, smokeAnchor, smokeChecks + "\n" + smokeAnchor, cliSource);
	ast(src, cliSource); await writeFile(cliSource, src);
	if (count < 50) throw new Error("Localization coverage unexpectedly low: " + count);
	console.log(JSON.stringify({ translatedLiterals: count, modifiedFiles: modified, dictionaryEntries: Object.keys(dict).length }));
}
if (import.meta.main) await main();
