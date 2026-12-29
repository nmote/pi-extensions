import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { backlogGraph, htmlWrapper, MAX_GRAPH_NODES, openBacklogGraph, renderGraph, THEMES, type GraphFormat } from "./graph.ts";
import { BacklogStore, formatItem, type BacklogItem, type StoreSnapshot } from "./store.ts";

let failures = 0;
function check(name: string, condition: boolean): void {
	if (condition) console.log(`  ok  ${name}`);
	else {
		failures++;
		console.error(`FAIL  ${name}`);
	}
}

function item(id: string, fields: Partial<BacklogItem> = {}): BacklogItem {
	return {
		id,
		title: id,
		status: "open",
		repos: ["~/one"],
		created: "2026-01-01T00:00:00Z",
		updated: "2026-01-01T00:00:00Z",
		body: "",
		...fields,
	};
}

function snapshot(items: BacklogItem[], errors: [string, string][] = []): StoreSnapshot {
	return {
		items: new Map(items.map((entry) => [entry.id, { item: entry, revision: "test" }])),
		errors: new Map(errors),
	};
}

function errorOf(fn: () => unknown): string {
	try {
		fn();
		return "";
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

const connected = snapshot(
	[
		item("aa0001", { dependsOn: ["bb0002"] }),
		item("bb0002", { parent: "aa0001", status: "open", dependsOn: ["cc0003", "gg0007"] }),
		item("cc0003", { title: 'Quote "hello" \\N <x>', status: "done", repos: ["~/two"] }),
		item("dd0004", { dependsOn: ["bb0002", "jj0009"], status: "in_progress", repos: ["~/one", "~/two"] }),
		item("ee0005", { dependsOn: ["cc0003"], status: "dropped" }),
		item("hh0008"),
	],
	[["jj0009", "bad frontmatter"]],
);
// Default theme is light (white background)
const graph = backlogGraph(connected, "aa0001");
check(
	"selects the whole component through reverse links across statuses and repositories",
	graph.count === 7 && !graph.dot.includes("hh0008") && graph.dot.includes("ee0005") && graph.dot.includes("cc0003"),
);
check(
	"uses containment and omits ancestor dependencies without changing selection",
	graph.dot.includes('subgraph "cluster_aa0001" {') &&
		!graph.dot.includes('"aa0001" -> "bb0002"') &&
		!graph.dot.includes("style=solid") &&
		!graph.dot.includes('"bb0002" -> "aa0001"') &&
		!graph.dot.includes("Dots:") &&
		graph.dot.includes('"cc0003" -> "ee0005" [style=dashed]'),
);
check(
	"quotes title text instead of accepting DOT syntax or Graphviz escapes",
	graph.dot.includes('label="cc0003 [done]\\nQuote \\"hello\\" \\\\N <x>\\nRepos: ~/two"') &&
		graph.dot.includes('fillcolor="#e8e8e8"'),
);
check(
	"default theme is light (white background, black text)",
	graph.dot.includes('bgcolor="white"') && graph.dot.includes('fontcolor="black"') && graph.dot.includes('color="#888888"'),
);
const darkGraph = backlogGraph(connected, "aa0001", "dark");
check(
	"dark theme uses black background and light text",
	darkGraph.dot.includes('bgcolor="black"') && darkGraph.dot.includes('fontcolor="#e8e8e8"') && darkGraph.dot.includes('color="#aaaaaa"') && darkGraph.dot.includes('fillcolor="#333333"'),
);
check(
	"shows every repository associated with each item",
	graph.dot.includes('label="aa0001 [open]\\naa0001\\nRepos: ~/one"') &&
		graph.dot.includes('label="dd0004 [in_progress]\\ndd0004\\nRepos: ~/one, ~/two"'),
);
check(
	"shows missing and malformed linked nodes without inventing details",
	graph.unreadable.join() === "gg0007,jj0009" &&
		graph.dot.includes('label="gg0007\\n(missing)"') &&
		graph.dot.includes('label="jj0009\\n(malformed)"'),
);
check(
	"dark theme uses dark missing color",
	darkGraph.dot.includes('fillcolor="#5c2a2a"') && !darkGraph.dot.includes('fillcolor="#ffcccc"'),
);
check(
	"light theme uses light missing color",
	graph.dot.includes('fillcolor="#ffcccc"') && !graph.dot.includes('fillcolor="#5c2a2a"'),
);
check(
	"rejects absent or malformed roots",
	/not found/.test(errorOf(() => backlogGraph(connected, "zz0000"))) &&
		/malformed: bad frontmatter/.test(errorOf(() => backlogGraph(connected, "jj0009"))),
);
const longChain = Array.from({ length: MAX_GRAPH_NODES + 1 }, (_, index) =>
	item(String(index + 1).padStart(6, "0"), index ? { parent: String(index).padStart(6, "0") } : {}),
);
check(
	"refuses an oversized component instead of silently truncating it",
	/exceeds 200 items/.test(errorOf(() => backlogGraph(snapshot(longChain), "000001"))),
);

for (const theme of ["light", "dark"] as const) {
	const expected = THEMES[theme].statuses;
	for (const status of Object.keys(expected) as (keyof typeof expected)[]) {
		const { leaf, parents: [dark, light] } = expected[status];
		const shaded = backlogGraph(snapshot([
			item("aa0001", { status }),
			item("bb0002", { status, parent: "aa0001" }),
			item("cc0003", { status, parent: "bb0002" }),
			item("dd0004", { status, parent: "cc0003" }),
		]), "dd0004", theme);
		const fills = [...shaded.dot.matchAll(/fillcolor="(#[a-f0-9]+)"/g)].map((match) => match[1]);
		check(
			`${theme} ${status} alternates parent shades by depth and preserves the leaf color`,
			fills.join() === [dark, light, dark, leaf].join(),
		);
	}
}

const hierarchy = [
	item("aa0001", { title: 'Parent "title"', status: "open", repos: ["~/one", "~/two"], dependsOn: ["dd0004"] }),
	item("bb0002", { parent: "aa0001", dependsOn: ["aa0001", "ee0005"] }),
	item("cc0003", { parent: "bb0002", dependsOn: ["bb0002"] }),
	item("dd0004", { dependsOn: ["bb0002"] }),
	item("ee0005", { parent: "dd0004", dependsOn: ["cc0003"] }),
];
const nested = backlogGraph(snapshot(hierarchy), "cc0003");
check(
	"nests parent boxes with complete metadata and emits each item once",
	nested.dot.includes('    subgraph "cluster_bb0002" {') &&
		nested.dot.includes('      "cc0003" [label=') &&
		nested.dot.includes('label="aa0001 [open]\\nParent \\"title\\"\\nRepos: ~/one, ~/two"') &&
		(nested.dot.match(/label="aa0001/g) ?? []).length === 1 &&
		nested.count === 5,
);
check(
	"clips external parent dependencies and omits ancestor dependencies",
	nested.dot.includes('"dd0004" -> "aa0001" [style=dashed, ltail="cluster_dd0004", lhead="cluster_aa0001"]') &&
		nested.dot.includes('"bb0002" -> "dd0004" [style=dashed, ltail="cluster_bb0002", lhead="cluster_dd0004"]') &&
		nested.dot.includes('"ee0005" -> "bb0002" [style=dashed, lhead="cluster_bb0002"]') &&
		!nested.dot.includes('"aa0001" -> "bb0002"') &&
		!nested.dot.includes('"bb0002" -> "cc0003"') &&
		nested.dot.includes('"cc0003" -> "ee0005" [style=dashed]') &&
		nested.dot.includes('"aa0001" [label="", shape=point, width=0.08, style=invis]') &&
		nested.dot.includes('"dd0004" [label="", shape=point, width=0.08, style=invis]') &&
		(nested.dot.match(/ -> /g) ?? []).length === 4,
);
check(
	"generates deterministic DOT regardless of snapshot order or selected root",
	nested.dot === backlogGraph(snapshot([...hierarchy].reverse()), "dd0004").dot,
);
const unreadableParents = backlogGraph(snapshot([
	item("aa0001", { parent: "bb0002", dependsOn: ["cc0003"] }),
	item("dd0004", { parent: "cc0003" }),
], [["cc0003", "bad frontmatter"]]), "aa0001");
check(
	"encloses children of missing and malformed parents without inventing metadata",
	unreadableParents.unreadable.join() === "bb0002,cc0003" &&
		unreadableParents.dot.includes('subgraph "cluster_bb0002" {\n    graph [label="bb0002\\n(missing)"') &&
		unreadableParents.dot.includes('subgraph "cluster_cc0003" {\n    graph [label="cc0003\\n(malformed)"'),
);
check(
	"rejects parent cycles in hand-edited snapshots",
	/parent cycle/.test(errorOf(() => backlogGraph(snapshot([
		item("aa0001", { parent: "bb0002" }), item("bb0002", { parent: "aa0001" }),
	]), "aa0001"))) &&
		/parent cycle/.test(errorOf(() => backlogGraph(snapshot([item("aa0001", { parent: "aa0001" })]), "aa0001"))),
);

const scoped = snapshot([
	item("aa0001"),
	item("bb0002", { parent: "aa0001" }),
	item("cc0003", { parent: "bb0002", dependsOn: ["dd0004", "ee0005"] }),
	item("dd0004", { parent: "bb0002", dependsOn: ["cc0003"] }),
	item("ee0005", { dependsOn: ["cc0003"] }),
]);
const only = backlogGraph(scoped, "bb0002", "light", { only: true });
check(
	"subtree selection excludes ancestors and external dependencies but renders its parented root",
	only.count === 3 && only.dot.includes('subgraph "cluster_bb0002"') &&
		!only.dot.includes("aa0001") && !only.dot.includes("ee0005") &&
		only.dot.includes('"cc0003" -> "dd0004"') && only.dot.includes('"dd0004" -> "cc0003"'),
);
const componentDepth = backlogGraph(scoped, "cc0003", "light", { depth: 1 });
check(
	"component depth starts at every hierarchy root and preserves promoted dependency cycles",
	componentDepth.count === 2 && !componentDepth.dot.includes("bb0002") &&
		componentDepth.dot.includes('"aa0001" -> "ee0005"') && componentDepth.dot.includes('"ee0005" -> "aa0001"') &&
		!componentDepth.dot.includes('"aa0001" -> "aa0001"'),
);
const subtreeDepth = backlogGraph(scoped, "bb0002", "light", { only: true, depth: 1 });
check(
	"subtree depth starts at the requested item and omits collapsed self-loops",
	subtreeDepth.count === 1 && subtreeDepth.dot.includes('"bb0002" [label=') && !subtreeDepth.dot.includes(" -> "),
);
check(
	"depth two includes direct children relative to the selected scope",
	backlogGraph(scoped, "cc0003", "light", { depth: 2 }).count === 3 &&
		backlogGraph(scoped, "bb0002", "light", { only: true, depth: 2 }).dot === only.dot,
);
const collapsed = snapshot([
	item("aa0001"),
	item("bb0002", { parent: "aa0001" }),
	item("cc0003", { parent: "aa0001" }),
	item("dd0004", { dependsOn: ["aa0001", "bb0002", "cc0003"] }),
	item("ee0005", { parent: "dd0004", dependsOn: ["bb0002", "cc0003"] }),
]);
const deduped = backlogGraph(collapsed, "bb0002", "light", { depth: 1 });
check(
	"deduplicates promoted and original dependencies by directed displayed endpoints",
	(deduped.dot.match(/ -> /g) ?? []).length === 1 && deduped.dot.includes('"aa0001" -> "dd0004"'),
);
const partialDepth = backlogGraph(collapsed, "bb0002", "light", { depth: 2 });
check(
	"retains original endpoints when the depth includes the whole hierarchy",
	partialDepth.dot === backlogGraph(collapsed, "bb0002").dot,
);
check(
	"enforces size limits after filtering, including subtree-only filtering",
	backlogGraph(snapshot(longChain), "000001", "light", { depth: 1 }).count === 1 &&
		backlogGraph(snapshot(longChain), "000201", "light", { only: true }).count === 1 &&
		/exceeds 200/.test(errorOf(() => backlogGraph(snapshot(longChain), "000001", "light", { only: true }))),
);
check(
	"rejects invalid depth and detects parent cycles even below the depth cutoff",
	/positive/.test(errorOf(() => backlogGraph(scoped, "bb0002", "light", { depth: 0 }))) &&
		/parent cycle/.test(errorOf(() => backlogGraph(snapshot([
			item("aa0001", { parent: "bb0002" }), item("bb0002", { parent: "aa0001" }),
		]), "aa0001", "light", { only: true, depth: 1 }))),
);
const filteredUnreadable = backlogGraph(snapshot([
	item("aa0001", { parent: "bb0002" }),
	item("cc0003", { parent: "aa0001", dependsOn: ["dd0004"] }),
], [["bb0002", "bad frontmatter"], ["dd0004", "bad frontmatter"]]), "aa0001", "light", { only: true, depth: 1 });
check(
	"omitted malformed ancestors and external dependencies do not leak into subtree output",
	filteredUnreadable.count === 1 && filteredUnreadable.unreadable.length === 0 && filteredUnreadable.dot.includes('"aa0001" [label='),
);

const longTitle = 'Review workflow approval permissions and safely escape "quoted" \\N <labels>';
const longRepo = `~/repos/${"x".repeat(60)}`;
const labels = backlogGraph(snapshot([
	item("aa0001", { title: longTitle, repos: ["~/repos/first-long-repository-name", "~/repos/second-long-repository-name", longRepo] }),
	item("bb0002", { title: longTitle, parent: "aa0001" }),
	item("cc0003", { title: longTitle, parent: "bb0002" }),
]), "cc0003");
check(
	"wraps leaf and nested parent titles at word boundaries with safe DOT escaping",
	(labels.dot.match(/Review workflow approval permissions and safely\\n/g) ?? []).length === 3 &&
		(labels.dot.match(/escape \\"quoted\\" \\\\N <labels>/g) ?? []).length === 3,
);
check(
	"wraps repository lists without splitting long paths or losing metadata",
	labels.dot.includes(`Repos: ~/repos/first-long-repository-name,\\n~/repos/second-long-repository-name,\\n${longRepo}`) &&
		labels.dot.includes('margin="0.25,0.12"'),
);

const dir = mkdtempSync(join(tmpdir(), "backlog-graph-test-"));
try {
	const store = new BacklogStore(dir);
	const original = formatItem(item("aa0001"));
	await store.commit(new Map([["aa0001", original]]), []);
	let rendered = "";
	const result = await openBacklogGraph(
		store,
		"aa0001",
		undefined,
		"light",
		{},
		async (dot, format) => {
			assert.equal(format, "html");
			rendered = dot;
			return "/tmp/example.html";
		},
		async () => { throw new Error("no graphical viewer"); },
	);
	check(
		"renders a read-only snapshot and retains the output path if opening fails",
		result.path === "/tmp/example.html" &&
			result.count === 1 &&
			result.openError === "no graphical viewer" &&
			rendered.includes("aa0001") &&
			formatItem((await store.load()).items.get("aa0001")!.item) === original,
	);
	await store.commit(new Map([["bb0002", formatItem(item("bb0002", { parent: "aa0001" }))]]), []);
	const png = await openBacklogGraph(store, "aa0001", "png", "light", { only: true, depth: 1 }, async (dot, format) => {
		assert.equal(format, "png");
		assert.ok(!dot.includes("bb0002"));
		return "/tmp/example.png";
	}, async (path) => { assert.equal(path, "/tmp/example.png"); });
	assert.equal(png.path, "/tmp/example.png");
	assert.equal(png.openError, undefined);
	// dark theme via explicit param
	const darkResult = await openBacklogGraph(store, "aa0001", "svg", "dark", {}, async (dot) => {
		assert.ok(dot.includes('bgcolor="black"'));
		return "/tmp/dark.svg";
	}, async () => {});
	assert.equal(darkResult.path, "/tmp/dark.svg");
} finally {
	rmSync(dir, { recursive: true, force: true });
}

const fixture = mkdtempSync(join(tmpdir(), "backlog-render-test-"));
const previousPath = process.env.PATH;
const previousLog = process.env.PI_GRAPH_TEST_LOG;
try {
	const log = join(fixture, "args");
	process.env.PI_GRAPH_TEST_LOG = log;
	process.env.PATH = `${fixture}:${previousPath ?? ""}`;
	writeFileSync(join(fixture, "dot"), `#!/bin/sh
printf '%s\\n' "$@" > "$PI_GRAPH_TEST_LOG"
if grep -q 'fail-render' "$4"; then exit 1; fi
if [ "$1" = "-Tsvg" ]; then
  printf '%s' '<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg width="100pt" height="50pt" viewBox="0 0 100 50" xmlns="http://www.w3.org/2000/svg"><text>test</text></svg>' > "$3"
else
  cp "$4" "$3"
fi
`, { mode: 0o700 });
	for (const format of ["svg", "png"] as GraphFormat[]) {
		const dot = "digraph { a -> b }";
		const output = await renderGraph(dot, format);
		try {
			assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
				`-T${format}`, "-o", output, join(dirname(output), "graph.dot"),
			]);
			assert.equal(output, join(dirname(output), `graph.${format}`));
			if (format === "png") assert.equal(readFileSync(output, "utf8"), dot);
			else assert.ok(readFileSync(output, "utf8").includes("<svg"));
			assert.equal(statSync(output).mode & 0o777, 0o600);
			assert.equal(statSync(join(dirname(output), "graph.dot")).mode & 0o777, 0o600);
			assert.equal(statSync(dirname(output)).mode & 0o777, 0o700);
		} finally {
			rmSync(dirname(output), { recursive: true, force: true });
		}
	}
	await assert.rejects(renderGraph("fail-render", "png"));
	const failedOutput = readFileSync(log, "utf8").trim().split("\n")[2];
	assert.equal(existsSync(dirname(failedOutput)), false);
	// HTML wrapper tests reuse same fake dot (no real Graphviz required)
	{
		const dotLight = backlogGraph(snapshot([item("aa0001")]), "aa0001", "light").dot;
		const dotDark = backlogGraph(snapshot([item("aa0001")]), "aa0001", "dark").dot;
		const htmlLight = await renderGraph(dotLight, "html");
		try {
			assert.ok(htmlLight.endsWith("index.html"));
			const content = readFileSync(htmlLight, "utf8");
			assert.ok(content.includes('background:white'));
			assert.ok(content.includes('<svg'));
			assert.ok(content.includes('width="100pt"'));
			assert.ok(!content.includes('<img'));
			assert.ok(!content.includes('<?xml'));
			assert.equal(statSync(htmlLight).mode & 0o777, 0o600);
			assert.ok(existsSync(join(dirname(htmlLight), "graph.svg")));
		} finally { rmSync(dirname(htmlLight), { recursive: true, force: true }); }
		const htmlDark = await renderGraph(dotDark, "html");
		try {
			const content = readFileSync(htmlDark, "utf8");
			assert.ok(content.includes('background:black'));
			assert.ok(content.includes('<svg'));
		} finally { rmSync(dirname(htmlDark), { recursive: true, force: true }); }
	}
	check("default renderGraph format is html", (await (async () => {
		const out = await renderGraph("digraph { a -> b }");
		const ok = out.endsWith("index.html");
		rmSync(dirname(out), { recursive: true, force: true });
		return ok;
	})()));
} finally {
	if (previousPath === undefined) delete process.env.PATH;
	else process.env.PATH = previousPath;
	if (previousLog === undefined) delete process.env.PI_GRAPH_TEST_LOG;
	else process.env.PI_GRAPH_TEST_LOG = previousLog;
	rmSync(fixture, { recursive: true, force: true });
}

// HTML wrapper uses themed background, natural width, and inline SVG for selectable text
const sampleSvg = '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg width="2143pt" height="579pt" viewBox="0 0 2143 579" xmlns="http://www.w3.org/2000/svg"><text>aa0001</text></svg>';
check("htmlWrapper uses themed background color", htmlWrapper(sampleSvg, "black").includes("background:black") && htmlWrapper(sampleSvg, "white").includes("background:white"));
check("htmlWrapper preserves natural width for large graphs", htmlWrapper(sampleSvg, "black").includes("max-width:none") && htmlWrapper(sampleSvg, "black").includes("overflow:auto"));
check("htmlWrapper inlines SVG for selectable text", htmlWrapper(sampleSvg, "black").includes("<svg") && htmlWrapper(sampleSvg, "black").includes("aa0001") && !htmlWrapper(sampleSvg, "black").includes('<img') && !htmlWrapper(sampleSvg, "black").includes('<?xml') && !htmlWrapper(sampleSvg, "black").includes('<!DOCTYPE'));
check("htmlWrapper preserves SVG dimensions", htmlWrapper(sampleSvg, "black").includes('width="2143pt"') && htmlWrapper(sampleSvg, "black").includes('viewBox="0 0 2143 579"'));
check("openBacklogGraph defaults to html", await (async () => {
	const d = mkdtempSync(join(tmpdir(), "backlog-html-default-"));
	try {
		const s = new BacklogStore(d);
		await s.commit(new Map([["aa0001", formatItem(item("aa0001"))]]), []);
		const r = await openBacklogGraph(s, "aa0001", undefined as unknown as GraphFormat, "light", {}, async (_dot, fmt) => { assert.equal(fmt, "html"); return "/tmp/fake.html"; }, async () => {});
		return r.path === "/tmp/fake.html";
	} finally { rmSync(d, { recursive: true, force: true }); }
})());

if (failures) {
	console.error(`\n${failures} check(s) failed`);
	process.exit(1);
}
console.log("\nall checks passed");
