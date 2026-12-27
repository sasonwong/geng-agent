/**
 * web_search / web_fetch — the container has no search credential, not even a search-only
 * one: it has a socket path, and the endpoint on the other side enforces the quota.
 *
 * Output is shaped like sw-deepseek-tools: the API's long summary instead of snippet,
 * page bodies and oversized results written to a temp file inside this container
 * (/tmp is the round's tmpfs, readable by read/bash until the container exits).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { tool } from "./lib/tool.ts";
import { postJsonOrError } from "./lib/uds.ts";
import { formatFetch, formatSearch, SEARCH_DEFAULT_COUNT } from "./lib/searchfmt.ts";
import type { SearchResult } from "./lib/searchfmt.ts";

const SOCKET = process.env.GENG_SEARCH_SOCKET ?? "";

type Reply = { ok: true; data: unknown; left: string } | { ok: false; text: string };

async function post(path: string, body: Record<string, unknown>): Promise<Reply> {
  if (SOCKET === "") {
    return { ok: false, text: "没有配置搜索端点：GENG_SEARCH_SOCKET 是空的。" };
  }
  const reply = await postJsonOrError(SOCKET, path, body);
  let payload: { data?: unknown; error?: string; remaining?: number };
  try {
    payload = JSON.parse(reply.body) as typeof payload;
  } catch {
    return { ok: false, text: `搜索端点答了 ${reply.status}，但不是 JSON：${reply.body.slice(0, 200)}` };
  }
  const left = typeof payload.remaining === "number" ? `（今天还剩 ${payload.remaining} 次）` : "";
  if (payload.error) return { ok: false, text: `${payload.error}${left}` };
  // JSON.stringify(undefined) is undefined, not a string: a reply with no `data` used to
  // hand pi a tool result whose text was not a string at all.
  if (payload.data === undefined) return { ok: false, text: `搜索端点没有回内容${left}` };
  return { ok: true, data: payload.data, left };
}

async function runSearch(params: { query: string; count?: number; need_content?: boolean }): Promise<string> {
  const reply = await post("/search", { ...params, count: params.count ?? SEARCH_DEFAULT_COUNT });
  if (!reply.ok) return reply.text;
  const data = reply.data as { results?: unknown } | null;
  if (!data || typeof data !== "object") return `${JSON.stringify(reply.data)}${reply.left}`;
  const results = Array.isArray(data.results) ? (data.results as SearchResult[]) : [];
  return `${await formatSearch(params.query, results, Boolean(params.need_content))}${reply.left}`;
}

async function runFetch(params: { url: string }): Promise<string> {
  const reply = await post("/fetch", { url: params.url });
  if (!reply.ok) return reply.text;
  const page = reply.data as { title?: string; content?: string } | null;
  if (!page || typeof page !== "object") return `${JSON.stringify(reply.data)}${reply.left}`;
  return `${await formatFetch(page.title ?? "", page.content ?? "", params.url)}${reply.left}`;
}

const searchTool = tool<{ query: string; count?: number; need_content?: boolean }>({
  name: "web_search",
  label: "Web Search",
  description:
    "搜网。query 写要搜的东西。返回标题、链接、完整摘要和 authority/relevance；不相关的查询也会返回结果，按 relevance 判断。" +
    "need_content 时正文写到 /tmp 的临时文件（输出给路径），不内联；结果过长也会截断摘要、把全文写到临时文件，用 read/grep 读。" +
    "搜不了会明说为什么。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "查询，1-128 字符。" },
      count: { type: "integer", minimum: 1, maximum: 50, default: 10, description: "返回条数，1-50，默认 10。" },
      need_content: {
        type: "boolean",
        description: "也取每条正文。正文写到临时文件而不是内联，大很多，不一定有。",
      },
    },
    required: ["query"],
  },
  async execute(_toolCallId, params) {
    return {
      content: [{ type: "text", text: await runSearch(params) }],
      details: undefined,
    };
  },
});

const fetchTool = tool<{ url: string }>({
  name: "web_fetch",
  label: "Web Fetch",
  description:
    "取一个网页的正文。url 写完整地址。返回标题和正文；超过 2000 行 / 50KB 会截断，并把全文写到 /tmp 的临时文件。" +
    "取不到会明说原因。",
  parameters: {
    type: "object",
    properties: { url: { type: "string", description: "http(s) URL。" } },
    required: ["url"],
  },
  async execute(_toolCallId, params) {
    return {
      content: [{ type: "text", text: await runFetch(params) }],
      details: undefined,
    };
  },
});

export default function (pi: ExtensionAPI) {
  if (SOCKET === "") return;
  pi.registerTool(searchTool);
  pi.registerTool(fetchTool);
}
