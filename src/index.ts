#!/usr/bin/env node
/**
 * getSnap.dev MCP server.
 *
 * Gives an agent eyes. The capture tools return the image itself as an
 * MCP image block rather than a URL, so a model can look at the page it
 * just asked for - "screenshot this and tell me what is broken" works
 * end to end, in one turn, with no fetch step in between.
 *
 * Every tool spends credits against the key in GETSNAP_API_KEY. The
 * cost is stated in each tool description, because an agent deciding
 * whether to call something should be able to see what it will cost.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const VERSION = "1.20.1";
const API_KEY = process.env.GETSNAP_API_KEY;
const BASE_URL = process.env.GETSNAP_BASE_URL ?? "https://api.getsnap.dev";

/**
 * A base64 image this large costs more context than it is worth, and
 * some clients reject it outright. Past the ceiling the capture still
 * happened and is still on the CDN, so the tool returns the link and
 * says why - a smaller answer beats a failed one.
 */
const MAX_INLINE_BYTES = 1_500_000;

const NO_KEY_MESSAGE =
  "getsnap-mcp: GETSNAP_API_KEY is not set.\n" +
  "Get a free key (100 captures a month) at https://getsnap.dev\n" +
  'Then add it to your client config, e.g. "env": { "GETSNAP_API_KEY": "sk_live_..." }';

if (!API_KEY) {
  // Warn, but keep going. Listing tools needs no credentials, and
  // directories, aggregators and sandboxes enumerate a server by
  // starting it with no environment at all - mcp.so does exactly
  // this. Exiting here meant tools/list was never answered and every
  // such listing showed no tools. The key is checked when a tool is
  // actually called instead, which still tells a person what is
  // wrong the first time they try to capture anything.
  //
  // stderr, not stdout: stdout is the JSON-RPC channel and anything
  // written there that is not a message corrupts the stream.
  console.error(NO_KEY_MESSAGE);
}

/** Throws the setup message. Called by anything that spends credits. */
function requireKey(): string {
  if (!API_KEY) throw new Error(NO_KEY_MESSAGE);
  return API_KEY;
}

type Json = Record<string, unknown>;

async function api(path: string, body: Json): Promise<Json> {
  const key = requireKey();
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Json;
  try {
    parsed = JSON.parse(text) as Json;
  } catch {
    throw new Error(`getSnap returned ${res.status} and a non-JSON body: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    // 402 is the one worth naming: it means the key works and the
    // quota does not, which is a different fix from a bad key.
    const msg = String(parsed.message ?? parsed.error ?? `HTTP ${res.status}`);
    throw new Error(res.status === 402 ? `Out of credits: ${msg}` : `getSnap ${res.status}: ${msg}`);
  }
  return parsed;
}

async function apiGet(path: string): Promise<Json> {
  const key = requireKey();
  const res = await fetch(`${BASE_URL}${path}`, { headers: { "x-api-key": key } });
  const parsed = (await res.json()) as Json;
  if (!res.ok) throw new Error(`getSnap ${res.status}: ${String(parsed.message ?? parsed.error)}`);
  return parsed;
}

type ImageBlock = { type: "image"; data: string; mimeType: string };
type Size = { width: number; height: number };

/**
 * Width and height read straight out of the file header.
 *
 * The screenshot response carries no dimensions, so this is the only
 * way the server can know what it is handing over. It matters because
 * a client fits an image to the view: a 375x20694 full-page capture
 * arrives on screen about 47px wide, which no model can read and none
 * can tell has happened. Measuring the bytes lets the tool say so.
 */
function imageSize(buf: Buffer): Size | null {
  // PNG - IHDR is always the first chunk, width at 16, height at 20.
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // JPEG - walk the segment chain to the first frame header.
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      // SOF0-SOF15 carry it, except C4 (Huffman), C8 (extension) and CC (arithmetic).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
    return null;
  }
  // WebP - lossy, lossless and extended each store it differently.
  if (buf.length > 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (chunk === "VP8L") {
      const bits = buf.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  }
  return null;
}

/** Past these, a fitted image is too small to read. */
const TALL_RATIO = 5;
const TALL_PIXELS = 8000;

/** Empty unless the image will arrive on screen illegibly thin. */
function legibilityNote(size: Size | null): string {
  if (!size) return "";
  const { width, height } = size;
  if (height < TALL_PIXELS && height < width * TALL_RATIO) return "";
  const fitted = Math.max(1, Math.round((width * 900) / height));
  return (
    `\n\nHeads up: this image is ${width}x${height}. Fitted to a normal view it is ` +
    `about ${fitted}px wide, which is usually too small to read. For a legible look, ` +
    "re-run with full_page off to get the viewport alone, or fetch the URL above and " +
    "read it in sections."
  );
}

/**
 * What the API measured about the image, said plainly.
 *
 * From getsnap-api 1.27.0 every capture carries an `integrity` object.
 * A model cannot tell a blank PNG from a real one - it will describe
 * an empty image confidently and at length - so when the server has
 * already decided the image is empty, saying so is worth more than
 * any number of pixels.
 *
 * Returns "" for a capture with nothing wrong with it, and for a
 * server too old to report, because a tool that annotates every
 * normal result teaches the reader to skip the annotation.
 */
function integrityNote(integrity: unknown): string {
  if (!integrity || typeof integrity !== "object") return "";
  const i = integrity as Record<string, unknown>;
  const parts: string[] = [];

  if (i.blank === true) {
    const textLen = typeof i.page_text_len === "number" ? i.page_text_len : -1;
    parts.push(
      "\n\nWARNING: this capture is a single flat colour - there is nothing in the image. " +
      (textLen > 0
        ? `The page itself had ${textLen} characters of text, so the capture failed rather than the page being empty. ` +
          "Something stopped it rendering: a consent wall, a bot check, or content that arrives after we stopped waiting. " +
          "Try again with a delay, or treat this as a failure - do not describe the image."
        : "The page also had no text, so it may genuinely be empty. Either way, do not describe the image."),
    );
  }

  const tail = i.blank_tail;
  if (tail && typeof tail === "object") {
    const tl = tail as Record<string, unknown>;
    const pct = typeof tl.fraction === "number" ? Math.round(tl.fraction * 100) : "?";
    parts.push(
      `\n\nNote: the bottom ${String(tl.rows)}px of this capture are empty, starting at row ` +
      `${String(tl.starts_at)} - ${String(pct)}% of the image. A browser cannot paint a surface ` +
      "taller than 16,384px, so a very long page loses its end. What is above that row is real; " +
      "what is below it is missing, not blank by design.",
    );
  }
  return parts.join("");
}

/**
 * What a stitched capture turned out to be.
 *
 * A model that asked for segments and got a short image has no way to
 * tell whether the page was short or the capture stopped early, so
 * `truncated` is the part that has to be said out loud.
 */
function segmentsNote(segments: unknown): string {
  if (!segments || typeof segments !== "object") return "";
  const s = segments as Record<string, unknown>;
  const base = `\n\nStitched from ${String(s.count)} strips, ${String(s.height)}px tall.`;
  return s.truncated === true
    ? base +
      " WARNING: the page is longer than this. The segment limit was reached, so the bottom of " +
      "the page is missing from the image - it is not that the page ends here. Raise max_segments " +
      "on the API, or capture the part you need with capture_regions."
    : base;
}

/** Fetch a rendered capture back so it can be handed to the model. */
async function inlineImage(
  url: string,
  mimeType: string,
): Promise<{ block: ImageBlock; size: Size | null } | null> {
  const res = await fetch(url);
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > MAX_INLINE_BYTES) return null;
  return {
    block: { type: "image", data: buf.toString("base64"), mimeType },
    size: imageSize(buf),
  };
}

/**
 * Default selectors printed per violation before the list is cut short.
 *
 * Was 3, which on a 33-element image-alt violation named three border
 * GIFs and summarised the other thirty - leaving the caller to guess
 * at exactly the elements it had asked for. Ten covers most violations
 * and costs little context, because selectors are short.
 *
 * Ten was still not all of them on that page, and the caller said so:
 * "the report only lists 10 of the 33". A default cannot be right for
 * both the agent skimming a page and the one fixing every instance, so
 * max_targets makes it the caller's decision and this the starting
 * point.
 */
const MAX_TARGETS = 10;

/** 149629 -> 149,629. Seven digits of pixel count are unreadable raw. */
function group(n: number): string {
  return n.toLocaleString("en-US");
}

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

const server = new McpServer({ name: "getsnap", version: VERSION });

// ---------------------------------------------------------------------
// capture_screenshot
// ---------------------------------------------------------------------
server.registerTool(
  "capture_screenshot",
  {
    title: "Capture a screenshot",
    description:
      "Render a URL in a real browser and return the image, so you can see the page. " +
      "Removes cookie banners and ad overlays by default. Costs 1 credit per call. " +
      "Use full_page for the whole scrollable page, or device to emulate a phone or tablet.",
    inputSchema: {
      url: z.string().url().describe("The page to capture"),
      format: z.enum(["png", "jpeg", "webp"]).default("png")
        .describe("jpeg is markedly smaller and usually enough to read a layout"),
      full_page: z.boolean().default(false).describe("Capture the whole scrollable page, not just the viewport"),
      full_page_mode: z.enum(["viewport", "segments"]).optional()
        .describe(
          "How a full_page capture is taken. \"viewport\" (the default) is the browser's own " +
          "full-page shot and cannot exceed 16,384 pixels tall - a longer page comes back cut off " +
          "at that height. \"segments\" scrolls the page and stitches it, so a 20,000-pixel page " +
          "arrives whole, with fixed headers shown once instead of repeated down the image. Use " +
          "segments for long pages; it costs the same and takes longer.",
        ),
      lazy_load: z.boolean().optional()
        .describe("Scroll the page before capturing so lazy-loaded images and animations render. On by default for full_page, where skipping it leaves large parts of a long page blank."),
      device: z.enum(["desktop", "mobile", "tablet"]).default("desktop"),
      viewport_width: z.number().int().min(320).max(3840).optional(),
      viewport_height: z.number().int().min(200).max(2160).optional(),
      delay: z.number().int().min(0).max(10000).optional().describe("Extra wait in ms after load, for late content"),
      return_image: z.boolean().default(true)
        .describe("false returns only the CDN URL, which keeps a large capture out of the context window"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async (args) => {
    const { return_image, format, lazy_load, full_page_mode, ...rest } = args;
    // A full-page capture that never scrolls gets whatever happened to
    // be in the viewport's reach. On stripe.com that was about three
    // quarters of the page - the rest, footer included, came back
    // blank, because the images and animations below the fold are only
    // fetched when they scroll into view. /v1/diff has always set this;
    // /v1/screenshot defaults it off, and this tool never sent it.
    //
    // Only sent when it applies: the API ignores it without full_page,
    // but it is part of the capture cache key, so sending it for a
    // viewport shot would split the cache for no benefit.
    const scroll = lazy_load ?? rest.full_page;
    const out = await api("/v1/screenshot", {
      ...rest,
      format,
      remove_popups: true,
      block_ads: true,
      ...(scroll ? { lazy_load: true } : {}),
      // Only when asked for. "viewport" is the API's default, and
      // sending it explicitly would split the capture cache between
      // requests that mean the same thing.
      ...(full_page_mode === "segments" ? { full_page_mode: "segments" } : {}),
    });
    const url = String(out.url);
    const cached = out.cached === true;
    const note = `${url}\n${cached ? "Served from cache - no credit spent." : "1 credit spent."}`;

    if (!return_image) return { content: [{ type: "text" as const, text: note }] };

    const got = await inlineImage(url, MIME[format] ?? "image/png");
    if (!got) {
      return {
        content: [{
          type: "text" as const,
          text: `${note}\n\nThe image was too large to inline (over ${Math.round(MAX_INLINE_BYTES / 1e6)}MB). ` +
            "It is at the URL above. Re-run with format \"jpeg\", a smaller viewport, or full_page off to get it inline." +
            segmentsNote(out.segments) + integrityNote(out.integrity),
        }],
      };
    }
    return {
      content: [
        got.block,
        { type: "text" as const, text: note + segmentsNote(out.segments) + legibilityNote(got.size) + integrityNote(out.integrity) },
      ],
    };
  },
);

// ---------------------------------------------------------------------
// capture_pdf
// ---------------------------------------------------------------------
server.registerTool(
  "capture_pdf",
  {
    title: "Capture a page as PDF",
    description:
      "Render a URL to PDF and return a link to it. Costs 1 credit per call. " +
      "A PDF cannot be shown to you inline - use capture_screenshot if you need to read the page yourself.",
    inputSchema: {
      url: z.string().url().describe("The page to render"),
      full_page: z.boolean().default(true),
      delay: z.number().int().min(0).max(10000).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async (args) => {
    const out = await api("/v1/screenshot", { ...args, format: "pdf", remove_popups: true, block_ads: true });
    return {
      content: [{
        type: "text" as const,
        text: `PDF: ${out.url}\n${out.cached === true ? "Served from cache - no credit spent." : "1 credit spent."}`,
      }],
    };
  },
);

// ---------------------------------------------------------------------
// capture_video
//
// The only tool here whose cost is not flat. Every other one is 1 or 2
// credits whatever you pass it; this one is a credit per second, so a
// 30-second clip costs 30 - a third of the free tier in a single call.
// An agent cannot see a price list, so the number has to be in the
// description, in the parameter, and in the answer.
// ---------------------------------------------------------------------
server.registerTool(
  "capture_video",
  {
    title: "Record a page as a scrolling video",
    description:
      "Record a URL as a smoothly scrolling video and return a link to it. " +
      "COST: 1 credit PER SECOND, minimum 1 - the default 5-second clip costs 5 credits, " +
      "and the 30-second maximum costs 30. Every other tool here costs 1 or 2 whatever you pass it; " +
      "this one does not. Ask for the shortest duration that answers the question. " +
      "The video cannot be shown to you inline - use capture_screenshot if you need to see the page yourself, " +
      "and this only when motion is the point: a scroll-through for a human to watch, an animation, a sticky header.",
    inputSchema: {
      url: z.string().url().describe("The page to record"),
      duration_ms: z.number().int().min(2000).max(30000).default(5000)
        .describe("2000-30000. Costs 1 credit per second, rounded up: 5000 here means 5 credits."),
      fps: z.number().int().min(10).max(30).default(15)
        .describe("10-30. Does not affect the price - only duration does."),
      format: z.enum(["mp4", "gif"]).default("mp4")
        .describe("mp4 is h264. gif is larger but plays anywhere."),
      device: z.enum(["desktop", "mobile", "tablet"]).optional(),
      viewport_width: z.number().int().min(320).max(3840).optional(),
      viewport_height: z.number().int().min(200).max(2160).optional(),
      dark_mode: z.boolean().optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async (args) => {
    const out = await api("/v1/video", { ...args, remove_popups: true, block_ads: true });

    const charged = typeof out.credits_charged === "number" ? out.credits_charged : null;
    const seconds = typeof out.duration_ms === "number" ? Math.round(out.duration_ms / 1000) : null;
    const frames = typeof out.frame_count === "number" ? out.frame_count : null;
    const mb = typeof out.bytes === "number" ? (out.bytes / 1024 / 1024).toFixed(1) : null;

    const lines = [`Video: ${String(out.url)}`];
    if (seconds !== null && frames !== null) {
      lines.push(`${seconds}s at ${String(out.fps)}fps, ${frames} frames${mb ? `, ${mb} MB` : ""}.`);
    }
    lines.push(charged !== null ? `${charged} credit${charged === 1 ? "" : "s"} spent.` : "");

    // A video of a page that rendered nothing is a hundred flat frames
    // that encode perfectly. The API has reported this since 1.29.0 and
    // it reaches the model in words, because a link to an mp4 tells it
    // nothing and it would otherwise report success.
    return {
      content: [{
        type: "text" as const,
        text: lines.filter(Boolean).join("\n") + integrityNote(out.integrity),
      }],
    };
  },
);

// ---------------------------------------------------------------------
// compare_pages
// ---------------------------------------------------------------------
server.registerTool(
  "compare_pages",
  {
    title: "Compare two pages visually",
    description:
      "Capture two URLs and compare them pixel by pixel. Returns a similarity score and an overlay " +
      "image marking what changed, which you can look at. Costs 2 credits - it launches a browser per URL. " +
      "Use for staging against production, or a page before and after a change.",
    inputSchema: {
      before_url: z.string().url(),
      after_url: z.string().url(),
      full_page: z.boolean().default(false),
      threshold: z.number().min(0).max(1).default(0.1)
        .describe("Per-pixel colour tolerance. Higher ignores more, e.g. antialiasing differences."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ before_url, after_url, full_page, threshold }) => {
    // full_page is a SHARED option on /v1/diff, not a per-side one. The
    // per-side schema takes wait_for_selector, extra_delay_ms and css and
    // nothing else, and zod strips what it does not recognise - so sent
    // per side it vanished without a word and every comparison was
    // viewport-only, however the caller asked for it.
    const out = await api("/v1/diff", {
      before: { url: before_url },
      after: { url: after_url },
      full_page,
      threshold,
    });
    // similarity arrives as a percentage already, 0-100. Scaling it here
    // as though it were a fraction reported 8664.00% for an 86.64% match.
    const pct = typeof out.similarity === "number" ? out.similarity.toFixed(2) : "?";
    // The field is changed_pixels. Reading diff_pixels, which the API has
    // never sent, meant the ?? fallback printed "?" every single time.
    const changed = typeof out.changed_pixels === "number" ? group(out.changed_pixels) : "?";
    const of = typeof out.total_pixels === "number" ? ` of ${group(out.total_pixels)}` : "";
    const at = typeof out.width === "number" && typeof out.height === "number"
      ? `Compared at: ${out.width}x${out.height}\n` : "";
    // Different-sized captures are compared rather than refused, so say
    // when that happened: a height change is itself the finding, and the
    // region only one side has is counted as changed.
    const sizes = out.size_changed === true
      ? `Sizes differed: before ${out.before_width}x${out.before_height}, ` +
        `after ${out.after_width}x${out.after_height} - the region only one side ` +
        "has counts as changed\n"
      : "";
    const summary =
      `Similarity: ${pct}%\n` +
      `Pixels changed: ${changed}${of}\n` +
      at + sizes +
      `Before: ${String(out.before_url ?? "?")}\nAfter: ${String(out.after_url ?? "?")}\n` +
      `Overlay: ${String(out.diff_url ?? "?")}\n2 credits spent.`;

    const overlay = typeof out.diff_url === "string" ? await inlineImage(out.diff_url, "image/png") : null;
    return overlay
      ? { content: [overlay.block, { type: "text" as const, text: summary }] }
      : { content: [{ type: "text" as const, text: summary }] };
  },
);

// ---------------------------------------------------------------------
// audit_accessibility
// ---------------------------------------------------------------------
server.registerTool(
  "audit_accessibility",
  {
    title: "Audit a page for accessibility problems",
    description:
      "Run axe-core against a URL in a real browser and return WCAG 2.0/2.1/2.2 violations by severity, " +
      "with the elements responsible. Costs 1 credit per call. " +
      "Returns structured findings rather than an image, so you can act on them directly.",
    inputSchema: {
      url: z.string().url(),
      max_violations: z.number().int().min(1).max(100).default(20)
        .describe("Cap on violations returned, so a bad page does not flood the context"),
      max_targets: z.number().int().min(1).max(100).default(MAX_TARGETS)
        .describe("Selectors listed per violation. The default keeps a bad page readable; raise it when you need every failing element rather than a sample."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ url, max_violations, max_targets }) => {
    const out = await api("/v1/audit", { url });
    const violations = Array.isArray(out.violations) ? out.violations : [];
    if (violations.length === 0) {
      return { content: [{ type: "text" as const, text: `No axe-core violations found on ${url}.\n1 credit spent.` }] };
    }
    const shown = violations.slice(0, max_violations) as Array<Record<string, unknown>>;
    const lines = shown.map((v) => {
      // The API sends nodes[].target - CSS selectors for the elements that
      // failed. Printing only the count made the caller guess which ones,
      // while the tool description promised "the elements responsible".
      const nodes = Array.isArray(v.nodes) ? (v.nodes as Array<Record<string, unknown>>) : [];
      const targets = nodes
        .map((n) => (Array.isArray(n.target) ? n.target.join(" ") : ""))
        .filter((s) => s.length > 0);
      const head =
        `[${String(v.impact ?? "unknown").toUpperCase()}] ${String(v.id)}: ${String(v.help ?? "")}` +
        ` (${nodes.length} element${nodes.length === 1 ? "" : "s"})`;
      if (targets.length === 0) return head;
      const listed = targets.slice(0, max_targets).map((s) => `    ${s}`);
      const rest = targets.length - listed.length;
      return [head, ...listed, ...(rest > 0 ? [`    ... and ${rest} more`] : [])].join("\n");
    });
    const omitted = violations.length - shown.length;
    return {
      content: [{
        type: "text" as const,
        text:
          `${violations.length} violation${violations.length === 1 ? "" : "s"} on ${url}:\n\n` +
          lines.join("\n") +
          (omitted > 0 ? `\n\n... and ${omitted} more (raise max_violations to see them).` : "") +
          "\n\n1 credit spent.",
      }],
    };
  },
);

// ---------------------------------------------------------------------
// capture_regions
// ---------------------------------------------------------------------
server.registerTool(
  "capture_regions",
  {
    title: "Capture several named parts of one page",
    description:
      "Capture several named regions of a single page - a header, a pricing table, a chart - and " +
      "return each one as its own image you can look at. Costs 1 credit for the whole request, not " +
      "one per region, because it is a single page load. Use this instead of calling " +
      "capture_screenshot several times for parts of the same page.",
    inputSchema: {
      url: z.string().url().describe("The page to capture"),
      regions: z.array(z.object({
        name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/)
          .describe("A short label you will recognise the image by: letters, digits, hyphen, underscore"),
        selector: z.string().min(1).max(500).describe("CSS selector for the element to capture"),
      })).min(1).max(20),
      full_page: z.boolean().default(false)
        .describe("Load the whole page before cropping. Needed when a region sits below the fold on a lazy-loading page."),
      viewport_width: z.number().int().min(320).max(3840).optional(),
      viewport_height: z.number().int().min(200).max(2160).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ url, regions, full_page, viewport_width, viewport_height }) => {
    const out = await api("/v1/screenshot", {
      url,
      crops: regions,
      full_page,
      ...(viewport_width ? { viewport_width } : {}),
      ...(viewport_height ? { viewport_height } : {}),
      format: "png",
      remove_popups: true,
      block_ads: true,
      ...(full_page ? { lazy_load: true } : {}),
    });

    const crops = Array.isArray(out.crops) ? (out.crops as Array<Record<string, unknown>>) : [];
    const content: Array<ImageBlock | { type: "text"; text: string }> = [];
    const missing: string[] = [];

    for (const c of crops) {
      const name = String(c.name);
      if (c.found !== true || typeof c.url !== "string") {
        missing.push(`${name} (${String(c.selector)})`);
        continue;
      }
      // Each region is labelled before its image, because an agent
      // receiving five pictures in a row has no other way to tell which
      // is which - the order is the only clue and it is a weak one.
      content.push({ type: "text" as const, text: `${name} - ${String(c.width)}x${String(c.height)}` });
      const got = await inlineImage(c.url, "image/png");
      if (got) content.push(got.block);
      else content.push({ type: "text" as const, text: `  too large to inline; it is at ${String(c.url)}` });
    }

    const summary =
      `${crops.length - missing.length} of ${crops.length} region${crops.length === 1 ? "" : "s"} captured from ${url}.` +
      (missing.length > 0
        ? `\nNot found, so nothing was captured for ${missing.length === 1 ? "it" : "them"}: ${missing.join(", ")}. ` +
          "Check the selector against the page; the others are above."
        : "") +
      `\n${out.cached === true ? "Served from cache - no credit spent." : "1 credit spent for the whole request."}`;

    content.push({ type: "text" as const, text: summary });
    return { content };
  },
);

// ---------------------------------------------------------------------
// check_usage
// ---------------------------------------------------------------------
server.registerTool(
  "check_usage",
  {
    title: "Check remaining credits",
    description: "How many credits are used and remaining on this key this period. Free - spends no credit.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async () => {
    const out = await apiGet("/v1/usage");
    const used = Number(out.used ?? 0);
    const limit = Number(out.limit ?? 0);
    return {
      content: [{
        type: "text" as const,
        text: `Plan: ${String(out.plan ?? "?")}\nUsed: ${used} of ${limit}\nRemaining: ${Math.max(0, limit - used)}\nPeriod: ${String(out.period ?? "?")}`,
      }],
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
