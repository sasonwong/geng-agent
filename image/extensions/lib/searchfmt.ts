/**
 * Output shaping for web_search / web_fetch, ported from sw-deepseek-tools.
 *
 * The raw API body carries snippet (display-only), long summary, and with need_content
 * the full page bodies for every hit; stringifying it into the context is the biggest
 * avoidable token cost in a round. Results keep the long summary, drop snippet, clip
 * summaries when the whole output exceeds a budget, and spill anything long or large
 * (page bodies, the full result text) to a temp file inside the container — /tmp is the
 * round's own tmpfs, readable by read/bash until the container exits.
 *
 * Free of pi imports so tests can exercise it without the image.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const SEARCH_DEFAULT_COUNT = 10;
export const SEARCH_MAX_BYTES = 16 * 1024;
export const SEARCH_SUMMARY_LIMIT = 300;
/** Same caps pi's read tool uses, so a fetched page behaves like a read file. */
export const MAX_LINES = 2_000;
export const MAX_BYTES = 50 * 1024;

export interface SearchResult {
  title?: string;
  url?: string;
  site_name?: string;
  date?: string;
  authority?: number | null;
  rerank_score?: number | null;
  summary?: string;
  /** Display-only in the API; never shown by the formatter. */
  snippet?: string;
  content?: string;
}

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… (${text.length - max} more chars)`;
}

export function formatResults(
  query: string,
  results: SearchResult[],
  withContent: boolean,
  options: { summary?: number } = {},
): string {
  const summary = options.summary ?? Infinity;
  if (results.length === 0) return `No results for "${query}".`;
  const blocks = results.map((result, index) => {
    const meta = [
      result.site_name,
      typeof result.date === "string" ? result.date.slice(0, 10) : undefined,
      result.authority != null && result.authority >= 0 ? `authority ${result.authority}/4` : undefined,
      result.rerank_score != null ? `relevance ${result.rerank_score.toFixed(2)}` : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
    const lines = [`${index + 1}. ${result.title ?? ""}`, `   ${result.url ?? ""}`, meta && `   ${meta}`];
    // Never snippet: the API's summary is the model-facing text, snippet is display-only.
    if (result.summary) lines.push(`   ${clip(result.summary, summary)}`);
    if (withContent) lines.push(`   content: ${result.content || "(unavailable)"}`);
    return lines.filter(Boolean).join("\n");
  });
  return `${results.length} result${results.length === 1 ? "" : "s"} for "${query}"\n\n${blocks.join("\n\n")}`;
}

async function spill(kind: string, name: string, content: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `geng-${kind}-`));
  const path = join(dir, name);
  await writeFile(path, content, "utf8");
  return path;
}

export async function formatSearch(
  query: string,
  results: SearchResult[],
  needContent: boolean,
): Promise<string> {
  const hasContent = needContent && results.some((result) => result.content);
  const inline = formatResults(query, results, false);
  const shortened = Buffer.byteLength(inline) > SEARCH_MAX_BYTES;
  if (!hasContent && !shortened) return inline;

  const path = await spill("search", "results.txt", formatResults(query, results, hasContent));
  const shown = shortened
    ? formatResults(query, results, false, { summary: SEARCH_SUMMARY_LIMIT })
    : inline;
  const note =
    hasContent && shortened
      ? `Results shortened and page content saved to: ${path}`
      : hasContent
        ? `Page content saved to: ${path}`
        : `Results shortened: full output saved to: ${path}`;
  return `${shown}\n\n[${note}]`;
}

export interface Truncation {
  content: string;
  truncated: boolean;
  totalLines: number;
  outputLines: number;
  totalBytes: number;
  outputBytes: number;
}

/**
 * Keep whole lines up to both caps. A single line longer than maxBytes still
 * yields something: callers rely on non-empty output for one-line pages.
 */
export function truncateHead(
  text: string,
  { maxLines = MAX_LINES, maxBytes = MAX_BYTES }: { maxLines?: number; maxBytes?: number } = {},
): Truncation {
  const lines = text.split("\n");
  const kept: string[] = [];
  let bytes = 0;
  let truncated = false;
  for (const line of lines) {
    const size = Buffer.byteLength(line) + 1;
    if (kept.length >= maxLines || bytes + size > maxBytes) {
      truncated = true;
      break;
    }
    kept.push(line);
    bytes += size;
  }
  const totalBytes = Buffer.byteLength(text);
  if (!truncated && kept.length === lines.length) {
    return {
      content: text,
      truncated: false,
      totalLines: lines.length,
      outputLines: lines.length,
      totalBytes,
      outputBytes: totalBytes,
    };
  }
  let content = kept.join("\n");
  if (!content) {
    // Slice by code unit first, then walk back until the byte cap holds: a
    // multibyte character must never push the fallback over maxBytes.
    content = text.slice(0, maxBytes);
    while (content && Buffer.byteLength(content) > maxBytes) content = content.slice(0, -1);
  }
  return {
    content,
    truncated: true,
    totalLines: lines.length,
    outputLines: kept.length,
    totalBytes,
    outputBytes: Buffer.byteLength(content),
  };
}

export async function formatFetch(title: string, content: string, url: string): Promise<string> {
  if (!content) return `取不到 ${url} 的正文：上游回了 200，但没有可提取的内容。`;
  const truncation = truncateHead(content);
  let body = truncation.content;
  if (truncation.truncated) {
    if (!body) body = content.slice(0, MAX_BYTES);
    const path = await spill("fetch", "page.md", content);
    body += `\n\n[Page truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${truncation.outputBytes} of ${truncation.totalBytes} bytes). Full content saved to: ${path}]`;
  }
  return `# ${title || url}\n\n${body}`;
}
