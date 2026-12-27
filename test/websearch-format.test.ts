import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  formatFetch,
  formatResults,
  formatSearch,
  SEARCH_SUMMARY_LIMIT,
} from "../image/extensions/lib/searchfmt.ts";

function spillPath(text: string, pattern: RegExp): string {
  const m = text.match(pattern);
  assert.ok(m, `expected ${pattern} in:\n${text}`);
  const path = m[1];
  assert.ok(path, `no path captured in:\n${text}`);
  return path;
}

function cleanup(path: string): void {
  rmSync(dirname(path), { recursive: true, force: true });
}

test("search results keep the long summary, drop snippet, and print metadata", () => {
  const text = formatResults(
    "rust",
    [
      {
        title: "T",
        url: "https://e",
        site_name: "docs",
        date: "2026-01-02T10:00:00Z",
        authority: 4,
        rerank_score: 1.25,
        summary: "the model-facing summary",
        snippet: "display-only duplicate",
      },
    ],
    false,
  );
  assert.match(text, /^1 result for "rust"/);
  assert.match(text, /1\. T\n   https:\/\/e\n   docs · 2026-01-02 · authority 4\/4 · relevance 1\.25/);
  assert.match(text, /the model-facing summary/);
  assert.doesNotMatch(text, /display-only duplicate/);
});

test("a small search reply stays inline and empty results say so", async () => {
  assert.equal(await formatSearch("q", [], false), 'No results for "q".');
  const text = await formatSearch("q", [{ title: "T", url: "https://e", summary: "short" }], false);
  assert.match(text, /short/);
  assert.doesNotMatch(text, /saved to:/);
});

test("need_content writes page bodies to a temp file instead of inlining them", async () => {
  const text = await formatSearch(
    "q",
    [{ title: "T", url: "https://e", summary: "sum", content: "PAGE BODY" }],
    true,
  );
  assert.doesNotMatch(text, /PAGE BODY/);
  const path = spillPath(text, /\[Page content saved to: (\S+)\]/);
  try {
    assert.ok(existsSync(path));
    assert.match(readFileSync(path, "utf8"), /content: PAGE BODY/);
  } finally {
    cleanup(path);
  }
});

test("need_content with no bodies returned writes no file and no content line", async () => {
  const text = await formatSearch(
    "q",
    [{ title: "T", url: "https://e", summary: "sum", content: "" }],
    true,
  );
  assert.doesNotMatch(text, /saved to:/);
  assert.doesNotMatch(text, /content:/);
});

test("oversized search output clips summaries inline and spills the full text", async () => {
  const summary = "m".repeat(20_000);
  const text = await formatSearch("q", [{ title: "T", url: "https://e", summary }], false);
  assert.match(text, new RegExp(`m{${SEARCH_SUMMARY_LIMIT}}… \\(${20_000 - SEARCH_SUMMARY_LIMIT} more chars\\)`));
  assert.ok(!text.includes("m".repeat(SEARCH_SUMMARY_LIMIT + 1)));
  const path = spillPath(text, /\[Results shortened: full output saved to: (\S+)\]/);
  try {
    assert.ok(readFileSync(path, "utf8").includes(summary));
  } finally {
    cleanup(path);
  }
});

test("oversized search with need_content spills summaries and bodies together", async () => {
  const summary = "m".repeat(20_000);
  const text = await formatSearch(
    "q",
    [{ title: "T", url: "https://e", summary, content: "PAGE BODY" }],
    true,
  );
  assert.doesNotMatch(text, /PAGE BODY/);
  assert.ok(!text.includes("m".repeat(SEARCH_SUMMARY_LIMIT + 1)));
  const path = spillPath(text, /\[Results shortened and page content saved to: (\S+)\]/);
  try {
    const saved = readFileSync(path, "utf8");
    assert.ok(saved.includes(summary));
    assert.match(saved, /content: PAGE BODY/);
  } finally {
    cleanup(path);
  }
});

test("fetch returns title plus Markdown and spills pages over the cap", async () => {
  const page = "line\n".repeat(3_000);
  const text = await formatFetch("Title", page, "https://e");
  assert.match(text, /^# Title\n\n/);
  assert.match(text, /\[Page truncated: showing 2000 of 3001 lines \(/);
  const path = spillPath(text, /Full content saved to: (\S+)\]/);
  try {
    assert.equal(readFileSync(path, "utf8"), page);
  } finally {
    cleanup(path);
  }
});

test("fetch with no extractable content is a sentence, not a bare file", async () => {
  const text = await formatFetch("T", "", "https://e");
  assert.match(text, /取不到 https:\/\/e 的正文/);
});

type Tool = {
  name: string;
  execute: (id: string, params: unknown) => Promise<{ content: { type: string; text: string }[] }>;
};

async function withSocketServer(
  handler: (path: string, body: Record<string, unknown>) => unknown,
  fn: (sock: string, calls: { path: string; body: Record<string, unknown> }[]) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "geng-websearch-"));
  const sock = join(dir, "search.sock");
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as Record<string, unknown>;
      calls.push({ path: req.url ?? "", body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(handler(req.url ?? "", body)));
    });
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  try {
    await fn(sock, calls);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}

async function loadTools(socketPath: string, tag: string): Promise<Tool[]> {
  const saved = process.env.GENG_SEARCH_SOCKET;
  process.env.GENG_SEARCH_SOCKET = socketPath;
  try {
    const mod = (await import(`../image/extensions/websearch.ts?case=${tag}`)) as {
      default: (pi: { registerTool: (t: Tool) => void }) => void;
    };
    const tools: Tool[] = [];
    mod.default({ registerTool: (tool) => tools.push(tool) });
    return tools;
  } finally {
    if (saved === undefined) delete process.env.GENG_SEARCH_SOCKET;
    else process.env.GENG_SEARCH_SOCKET = saved;
  }
}

test("the tool defaults count to 10, formats the answer and keeps the quota suffix", async () => {
  await withSocketServer(
    () => ({
      data: {
        results: [
          { title: "T", url: "https://e", summary: "sum", snippet: "dup", content: "BODY" },
        ],
      },
      remaining: 7,
    }),
    async (sock, calls) => {
      const tools = await loadTools(sock, "search");
      const search = tools.find((t) => t.name === "web_search");
      assert.ok(search);
      const r = await search.execute("call-1", { query: "q" });
      assert.deepEqual(calls[0], { path: "/search", body: { query: "q", count: 10 } });
      const text = r.content[0]?.text ?? "";
      assert.match(text, /1 result for "q"/);
      assert.match(text, /sum/);
      assert.match(text, /（今天还剩 7 次）$/);
    },
  );
});

test("the fetch tool returns title and Markdown body, not raw JSON", async () => {
  await withSocketServer(
    () => ({ data: { title: "Title", content: "hello body" }, remaining: 3 }),
    async (sock, calls) => {
      const tools = await loadTools(sock, "fetch");
      const fetchTool = tools.find((t) => t.name === "web_fetch");
      assert.ok(fetchTool);
      const r = await fetchTool.execute("call-1", { url: "https://e" });
      assert.deepEqual(calls[0], { path: "/fetch", body: { url: "https://e" } });
      const text = r.content[0]?.text ?? "";
      assert.match(text, /^# Title\n\nhello body（今天还剩 3 次）$/);
    },
  );
});
