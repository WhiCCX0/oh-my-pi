import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { appendDictionaryLicense, applyEdits, lookup, replaceExactly, transform, renderRuntimeDictionary } from "./translate";
import { rewriteViewer } from "./embed-viewer";
const dict = { Approve: "批准", Deny: "拒绝", "Use --model": "使用 --model", "Bad --model": "错误", "AI coding assistant": "AI 编程助手" };
const [extraDictionary, baseDictionary, overrides] = await Promise.all(
	["dict-extra.json", "dict.json", "overrides.json"].map(async name =>
		JSON.parse(await readFile(join(import.meta.dir, name), "utf8")) as Record<string, string>,
	),
);
const shippedDictionary = { ...extraDictionary, ...baseDictionary, ...overrides };

test("only display JSX positions change", () => {
	const source = 'const x = <item key="Approve" id="Deny" label="Approve" onAction={() => "Deny"}>{ok ? "Approve" : "Deny"}</item>; const y = id === "Approve";';
	const result = transform(source, "packages/coding-agent/src/ui/test.tsx", dict);
	expect(result.count).toBe(3);
	expect(result.source).toContain('key="Approve" id="Deny"');
	expect(result.source).toContain('onAction={() => "Deny"}');
	expect(result.source).toContain('id === "Approve"');
	expect(result.source).toContain('label={"批准"}');
	expect(transform(result.source, "packages/coding-agent/src/ui/test.tsx", dict).count).toBe(0);
});
test("only the final expression of a JSX display sequence is translated", () => {
	const source = [
		'const x = <button text={() => (rev(), model.hasFeedback && model.refine ? "Refine" : "Approve")}',
		'  actions={() => (rev(), { click: "Approve" })}>{("Approve", rev(), "Refine")}</button>;',
	].join("\n");
	const result = transform(source, "packages/coding-agent/src/ui/overlays/panels/plan-review.tsx", shippedDictionary);
	expect(result.count).toBe(3);
	expect(result.source).toContain('text={() => (rev(), model.hasFeedback && model.refine ? "细化" : "批准")}');
	expect(result.source).toContain('actions={() => (rev(), { click: "Approve" })}>{("Approve", rev(), "细化")}');
});
test("JSX text retains whitespace", () => {
	expect(transform("const x = <text> Approve </text>;", "ui.tsx", dict).source).toContain(' {"批准"} ');
});
test("only CLI descriptions change", () => {
	const source = 'const x = { description: "AI coding assistant", name: "Approve", options: ["Deny"] };';
	const result = transform(source, "packages/coding-agent/src/commands/test.ts", dict);
	expect(result.count).toBe(1);
	expect(result.source).toContain('description: "AI 编程助手"');
	expect(result.source).toContain('options: ["Deny"]');
});
test("the fixed messages help description translates and unknown wording falls back", () => {
	const source = 'const messages = { description: "Messages to send (prefix files with @)" };';
	const file = "packages/coding-agent/src/commands/launch-help.ts";
	expect(transform(source, file, shippedDictionary)).toEqual({
		source: 'const messages = { description: "要发送的消息（文件以 @ 为前缀）" };',
		count: 1,
	});
	const unknown = source.replace("prefix files with @", "prefix file paths with @");
	expect(transform(unknown, file, shippedDictionary)).toEqual({ source: unknown, count: 0 });
});
test("unknown text and missing technical tokens fall back", () => {
	expect(lookup(dict, "unknown")).toBe("unknown");
	expect(lookup(dict, "Use --model")).toBe("使用 --model");
	expect(lookup(dict, "Bad --model")).toBe("Bad --model");
});
test("critical anchors fail closed", () => {
	expect(replaceExactly("abc", "b", "B", "x")).toBe("aBc");
	expect(() => replaceExactly("aaa", "a", "b", "x")).toThrow();
	expect(() => replaceExactly("abc", "d", "b", "x")).toThrow();
});

test("the bundled license output preserves the original sections and appends the full dictionary license", async () => {
	const root = process.cwd();
	const file = join(root, "packages/coding-agent/src/cli/license.ts");
	const [source, dictionaryLicense, ...originalSections] = await Promise.all([
		readFile(file, "utf8"),
		readFile(join(import.meta.dir, "LICENSE-dictionary"), "utf8"),
		...[
			"packages/coding-agent/LICENSE",
			"packages/coding-agent/THIRD-PARTY-NOTICES.txt",
			"packages/natives/THIRD-PARTY-NOTICES.txt",
		].map(path => readFile(join(root, path), "utf8")),
	]);
	const localized = appendDictionaryLicense(source, dictionaryLicense, file);
	const bundle = await Bun.build({
		entrypoints: [file],
		target: "bun",
		files: { [file]: localized },
	});
	const encoded = Buffer.from(await bundle.outputs[0].text()).toString("base64");
	const { formatLicenseOutput } = await import("data:text/javascript;base64," + encoded);
	const original = `OMP License and Third-Party Notices\n\n${originalSections.map(text => text.trimEnd()).join("\n\n")}\n`;
	expect(formatLicenseOutput()).toBe(original + "\nChinese localization dictionary (yebuwudong/omp-zh, MIT)\n\n" + dictionaryLicense);
});

test("dictionary license conversion fails when the output anchor is missing", () => {
	const file = "packages/coding-agent/src/cli/license.ts";
	const source = 'export function formatLicenseOutput(): string { return "notices"; }';
	expect(() => appendDictionaryLicense(source, "MIT License\n", file)).toThrow("Required anchor changed: " + file);
});

test("JSX safely encodes quotes, backslashes, newlines and markup", () => {
	const special = {
		"Title marker": '他说："C:\\temp"\n继续',
		"Text marker": "显示 <标签> {}",
	};
	const result = transform('<item title="Title marker">Text marker</item>;', "packages/coding-agent/src/ui/test.tsx", special);
	expect(result.count).toBe(2);
	expect(result.source).toContain("title={" + JSON.stringify(special["Title marker"]) + "}");
	expect(result.source).toContain("{" + JSON.stringify(special["Text marker"]) + "}");
});

test("URL sentence punctuation and balanced delimiters are normalized", () => {
	const source = "Open https://example.com/docs_(v1).";
	const translated = "打开 https://example.com/docs_(v1)。";
	expect(lookup({ [source]: translated }, source)).toBe(translated);
	const fullwidth = "Read https://example.com/path";
	expect(lookup({ [fullwidth]: "阅读 https://example.com/path）。" }, fullwidth)).toBe("阅读 https://example.com/path）。");
	expect(lookup({ "[Must start with http:// or https://]": "[必须以 http:// 或 https:// 开头]" }, "[Must start with http:// or https://]")).toBe("[必须以 http:// 或 https:// 开头]");
	const cdp = "Default HTTP CDP discovery endpoint (for example http://127.0.0.1:9222) to attach to instead of launching a browser.";
	const cdpZh = "默认 HTTP CDP 发现端点（例如 http://127.0.0.1:9222），用于连接现有浏览器而不是启动新浏览器。";
	expect(lookup({ [cdp]: cdpZh }, cdp)).toBe(cdpZh);
});

test("printf directives, flags and named placeholders are protected", () => {
	expect(lookup({ "Progress %s for {name}": "进度 %s：{name}" }, "Progress %s for {name}")).toBe("进度 %s：{name}");
	expect(lookup({ "Progress %s": "进度 %d" }, "Progress %s")).toBe("Progress %s");
	expect(lookup({ "100% used": "100% 已用" }, "100% used")).toBe("100% 已用");
	expect(lookup({ "20% of quota": "配额的 20%" }, "20% of quota")).toBe("配额的 20%");
	expect(lookup({ "Use --Model": "使用 --Model" }, "Use --Model")).toBe("使用 --Model");
	expect(lookup({ "Use --Model": "使用 --model" }, "Use --Model")).toBe("Use --Model");
	expect(lookup({ "Open {{path}}": "打开 {{file}}" }, "Open {{path}}")).toBe("Open {{path}}");
	expect(lookup({ "Open ${path}": "打开 ${file}" }, "Open ${path}")).toBe("Open ${path}");
});

test("identical edits are deduplicated and conflicting overlaps fail with context", () => {
	expect(applyEdits("abc", [
		{ start: 1, end: 2, text: "x" },
		{ start: 1, end: 2, text: "x" },
	])).toBe("axc");
	expect(() => applyEdits("abcdef", [
		{ start: 1, end: 4, text: "x" },
		{ start: 2, end: 3, text: "y" },
	], "overlap.ts")).toThrow("overlap.ts");
	expect(() => applyEdits("abc", [{ start: -1, end: 1, text: "x" }], "range.ts")).toThrow("range.ts");
});

test("parse failures include the source path", () => {
	expect(() => transform("const = ;", "broken.ts", {})).toThrow("broken.ts");
});

test("shipped dictionary layers are disjoint", () => {
	expect(Object.keys(extraDictionary).filter(key => Object.hasOwn(baseDictionary, key))).toEqual([]);
	expect(Object.keys(overrides).filter(key => Object.hasOwn(extraDictionary, key) || Object.hasOwn(baseDictionary, key))).toEqual([]);
});

test("every shipped dictionary entry preserves technical tokens", () => {
	const countBackticks = (value: string) => (value.match(/\x60/g) ?? []).length;
	const mismatches = Object.entries(shippedDictionary)
		.filter(([source, translation]) => lookup(shippedDictionary, source) !== translation || countBackticks(source) !== countBackticks(translation));
	if (mismatches.length > 0) {
		throw new Error("Dictionary token mismatches: " + JSON.stringify(mismatches.slice(0, 10)));
	}
	expect(Object.keys(shippedDictionary).length).toBeGreaterThan(6000);
});

test("shared command-help descriptions, nested JSX and fragments", () => {
	const help = transform('export const x = {description: "Approve", name: "Deny"};', "packages/coding-agent/src/cli/command-help.ts", dict);
	expect(help.source).toContain('description: "批准"');
	expect(help.source).toContain('name: "Deny"');
	const jsx = transform('const x = <item title={ok ? <span>Approve</span> : "Deny"}>{<>{"Approve"}</>}</item>;', "ui.tsx", dict);
	expect(jsx.count).toBe(3);
	expect(jsx.source).toContain('<span>{"批准"}</span>');
	expect(jsx.source).toContain('<>{"批准"}</>');
});
test("ordered printf and numeric/dotted placeholders", () => {
	const source = "Move %s to %d";
	expect(lookup({[source]: "将 %d 移至 %s"}, source)).toBe(source);
	expect(lookup({"Read {0} {user.name}": "读取 {1} {user.name}"}, "Read {0} {user.name}")).toBe("Read {0} {user.name}");
	const url = "(see https://example.com.)";
	expect(lookup({[url]: "参见 https://example.com"}, url)).toBe("参见 https://example.com");
});

test("CLI angle-bracket arguments retain their exact spelling", () => {
	const source = "Use /rename <title>";
	expect(lookup({[source]: "使用 /rename <标题>"}, source)).toBe(source);
	expect(lookup({[source]: "使用 /rename <title>"}, source)).toBe("使用 /rename <title>");
});

test("decoded JSX entities translate without changing boundary whitespace", () => {
	const d = {"Approve & continue": "批准并继续"};
	expect(transform("<text> Approve &amp; continue </text>;", "ui.tsx", d).source).toContain(' {"批准并继续"} ');
	expect(transform("<text>&nbsp;Approve &amp; continue</text>;", "ui.tsx", d).count).toBe(0);
});

test("compressed dictionary projects real dynamic metadata without retaining unrelated translations", async () => {
	const root = await mkdtemp(join(tmpdir(), "zh-dict-test-"));
	try {
		const translations = { Yolo: "全自动", "Dynamic label": "动态标签", Risk: "风险", Option: "选项", Detail: "详情", Unrelated: "无关" };
		const generated = renderRuntimeDictionary(Buffer.from(JSON.stringify(translations)));
		expect(generated.compressedBytes).toBeGreaterThan(0);
		const file = join(root, "display.ts");
		await writeFile(file, generated.source);
		const { createZhDisplay } = await import(pathToFileURL(file).href);
		const dynamic = "Dynamic" + " label";
		const zh = createZhDisplay([{ ui: { label: dynamic, warning: "Risk", options: [{ label: "Option", description: "Detail", value: "Unrelated" }] } }, { ui: { label: "Yolo", options: "runtime" } }]);
		expect(zh(dynamic)).toBe("动态标签");
		expect(zh("Yolo")).toBe("全自动");
		expect(zh("Risk")).toBe("风险");
		expect(zh("Option")).toBe("选项");
		expect(zh("Detail")).toBe("详情");
		expect(zh("Unrelated")).toBe("Unrelated");
		expect(zh("Missing")).toBe("Missing");
		expect(createZhDisplay([])("Yolo")).toBe("Yolo");
	} finally { await rm(root, { recursive: true, force: true }); }
});

test("viewer rewrite preserves CRLF and accepts comments between checked anchors", () => {
	const fixture = [
		'import viewerAsset from "./viewer.generated.json" with { type: "json" };',
		'let viewerScript: string; declare const viewer: string; declare const sourceCheckout: boolean;',
		'if (sourceCheckout) {',
		'  const escaped = viewer.replace(/x/g, "y");',
		'  viewerScript = `<script>window.addEventListener("DOMContentLoaded",function(){${escaped}});</script>`;',
		'} else {',
		'  const viewerUrl = "https://build.stencil.so/web/omp/fixture";',
		'  // retained layout comment',
		'  viewerScript = `<script src="${viewerUrl}"></script>`;',
		'}',
	].join("\r\n");
	const result = rewriteViewer(fixture, "fixture.ts");
	expect(result).toContain("zhViewer.replace(");
	expect(result).toContain("// retained layout comment");
	expect(result).not.toContain("https://build.stencil.so/web/omp/");
	expect(result.replaceAll("\r\n", "")).not.toContain("\n");
	expect(() => rewriteViewer(fixture.replace("viewerUrl =", "unexpected ="), "fixture.ts")).toThrow();
});
