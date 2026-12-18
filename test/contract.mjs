/**
 * Does what this server prints match what the API actually sends?
 *
 * Every defect this test was written for was the same mistake: the
 * server read a field the API does not have, or sent one where the API
 * does not look, and nothing failed. `??` fallbacks and zod's habit of
 * stripping unknown keys turned each of them into a silent wrong answer
 * rather than an error. Found on 2026-12-17, all four at once, by
 * running the three tools for screenshots and reading the output:
 *
 *   - similarity arrives as 0-100 and was scaled again, so an 86.64%
 *     match printed as "Similarity: 8664.00%";
 *   - the pixel count is `changed_pixels`, the server read
 *     `diff_pixels`, so it printed "?" every time;
 *   - `full_page` is a shared option on /v1/diff and was sent inside
 *     `before` and `after`, where zod dropped it, so full-page
 *     comparison never once happened;
 *   - the audit prints violation counts, while its own description
 *     promises "the elements responsible".
 *
 * So the stub below is not a mock of convenience. Its response bodies
 * are copied from the response schemas in the API repo
 * (`src/routes/diff.ts`, `src/routes/audit.ts`,
 * `src/routes/screenshot.ts`) and are the contract. Change a field name
 * there and this goes red here, which is the whole point: the two repos
 * cannot import from each other, so the only alternative is noticing by
 * hand, and nobody did for as long as these tools have existed.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createServer } from "node:http";
import { crc32 } from "node:zlib";
import assert from "node:assert/strict";

/**
 * A PNG header and nothing else. imageSize() reads bytes 16-24 and
 * stops, and no part of the server decodes pixels, so a real image
 * would only make the test slower - 20,694 rows of white is 7.8 MB.
 */
function png(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4);
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8;       // bit depth
  ihdr[17] = 6;       // RGBA
  ihdr.writeUInt32BE(crc32(ihdr.subarray(4, 21)), 21);
  const iend = Buffer.alloc(12);
  iend.write("IEND", 4);
  iend.writeUInt32BE(crc32(iend.subarray(4, 8)), 8);
  return Buffer.concat([sig, ihdr, iend]);
}

const seen = {};
let base = "";

const stub = createServer((req, res) => {
  if (req.method === "GET" && req.url.startsWith("/img/")) {
    const [w, h] = req.url.slice(5).replace(".png", "").split("x").map(Number);
    res.writeHead(200, { "content-type": "image/png" });
    res.end(png(w, h));
    return;
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    seen[req.url] = JSON.parse(body || "{}");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(reply(req.url, seen[req.url])));
  });
});

function reply(path, sent) {
  if (path === "/v1/diff") {
    // Shape and field names: diffResponseSchema in src/routes/diff.ts.
    return {
      before_url: `${base}/img/1280x720.png`,
      after_url: `${base}/img/1280x720.png`,
      diff_url: `${base}/img/1280x720.png`,
      similarity: 86.64,
      changed_pixels: 149629,
      total_pixels: 921600,
      width: 1280,
      height: 1259,
      size_changed: true,
      before_width: 1280,
      before_height: 1259,
      after_width: 1280,
      after_height: 1250,
      before_cached: false,
      after_cached: false,
      request_id: "req_contract",
      response_time_ms: 1,
      credits_charged: 2,
    };
  }
  if (path === "/v1/video") {
    // Shape: videoResponseSchema in src/routes/video.ts. integrity was
    // added there in 1.29.0 and is built by the same buildIntegrity the
    // screenshot route uses, so the shapes cannot drift apart.
    const ms = sent.duration_ms ?? 5000;
    return {
      url: `${base}/vid/out.mp4`,
      request_id: "vid_contract",
      format: sent.format ?? "mp4",
      duration_ms: ms,
      frame_count: Math.round((ms / 1000) * (sent.fps ?? 15)),
      fps: sent.fps ?? 15,
      bytes: 2_411_724,
      credits_charged: Math.max(1, Math.ceil(ms / 1000)),
      response_time_ms: 1,
      integrity: sent.url.includes("blank")
        ? { blank: true, blank_stdev: 0, page_text_len: 1840 }
        : { blank: false },
    };
  }
  if (path === "/v1/audit") {
    // Shape: auditResponseSchema in src/routes/audit.ts, nodes[].target
    // from AxeNode in src/workers/audit.ts.
    return {
      url: "https://example.com",
      page_title: "Example",
      http_status: 200,
      violations: [{
        id: "image-alt",
        impact: "critical",
        help: "Images must have alternative text",
        // Twelve, so the cut-short path is still exercised at MAX_TARGETS=10.
        nodes: Array.from({ length: 12 }, (_, i) => ({ target: [`img.n${i}`] })),
      }],
      incomplete: [],
      passes_count: 1,
      inapplicable_count: 1,
      summary: { total_violations: 1, critical: 1, serious: 0, moderate: 0, minor: 0 },
      audit_ms: 1,
      request_id: "req_contract",
      response_time_ms: 1,
      credits_charged: 1,
    };
  }
  // /v1/screenshot - screenshotResponseSchema. Tall when full_page is on,
  // which is how the real 375x20694 capture arrived.
  // Crops echo back in the order asked for, with one deliberately
  // missing: that is a result the caller has to be told about, not an
  // error.
  const res = { url: `${base}/img/${sent.full_page ? "375x20694" : "1280x720"}.png`, cached: false, request_id: "req_contract" };
  // integrity, as getsnap-api 1.27.0 sends it. The URL chooses the case
  // so one stub can serve a good capture, a blank one and a truncated one.
  if (String(sent.url).includes("blank")) {
    res.integrity = { blank: true, blank_stdev: 0, page_text_len: 1840 };
  } else if (sent.full_page) {
    res.integrity = { blank: false, blank_tail: { starts_at: 16384, rows: 4310, fraction: 0.208, height: 20694, at_least: false } };
  } else {
    res.integrity = { blank: false };
  }
  if (sent.full_page_mode === "segments") {
    // A stitched capture of the tall page, and a truncated one when
    // the caller asked for the deliberately-too-long URL.
    res.segments = String(sent.url).includes("endless")
      ? { count: 20, height: 80000, truncated: true }
      : { count: 6, height: 20850, truncated: false };
  }
  if (Array.isArray(sent.crops)) {
    res.crops = sent.crops.map((c, i) =>
      c.selector === "#nope"
        ? { name: c.name, selector: c.selector, found: false }
        : { name: c.name, selector: c.selector, found: true,
            url: `${base}/img/${300 + i}x${200 + i}.png`, width: 300 + i, height: 200 + i });
  }
  return res;
}

await new Promise((r) => stub.listen(0, "127.0.0.1", r));
base = `http://127.0.0.1:${stub.address().port}`;

const client = new Client({ name: "contract", version: "0" });
await client.connect(new StdioClientTransport({
  command: "node",
  args: ["dist/index.js"],
  env: { ...process.env, GETSNAP_API_KEY: "sk_live_contract_test_only", GETSNAP_BASE_URL: base },
}));

const text = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");

// --- compare_pages ----------------------------------------------------
const diff = text(await client.callTool({
  name: "compare_pages",
  arguments: { before_url: "https://a.example", after_url: "https://b.example", full_page: true },
}));
assert.match(diff, /Similarity: 86\.64%/, `similarity scaled wrongly:\n${diff}`);
assert.doesNotMatch(diff, /8664/, `similarity multiplied twice:\n${diff}`);
assert.match(diff, /Pixels changed: 149,629 of 921,600/, `changed_pixels not read:\n${diff}`);
assert.match(diff, /Compared at: 1280x1259/, `dimensions not reported:\n${diff}`);
assert.match(diff, /Sizes differed: before 1280x1259, after 1280x1250/, `size_changed not surfaced:\n${diff}`);

const sentDiff = seen["/v1/diff"];
assert.equal(sentDiff.full_page, true, "full_page must be sent as a shared top-level option");
assert.equal("full_page" in sentDiff.before, false, "full_page inside `before` is silently dropped by the API");
assert.equal("full_page" in sentDiff.after, false, "full_page inside `after` is silently dropped by the API");

// --- audit_accessibility ---------------------------------------------
const audit = text(await client.callTool({
  name: "audit_accessibility",
  arguments: { url: "https://example.com" },
}));
assert.match(audit, /\[CRITICAL\] image-alt/, `impact or rule id missing:\n${audit}`);
assert.match(audit, /\(12 elements\)/, `node count wrong:\n${audit}`);
assert.match(audit, /img\.n0/, `the tool promises the elements responsible and named none:\n${audit}`);
assert.match(audit, /img\.n9/, `fewer than MAX_TARGETS selectors listed:\n${audit}`);
assert.match(audit, /\.\.\. and 2 more/, `the selector list must say what it cut:\n${audit}`);

// max_targets is the caller's, because no default suits both the agent
// skimming a page and the one fixing every instance. Ten named 10 of 33
// on the W3C demo and the caller said so.
const few = text(await client.callTool({
  name: "audit_accessibility",
  arguments: { url: "https://example.com", max_targets: 2 },
}));
assert.match(few, /img\.n1/, `max_targets 2 must still list two:\n${few}`);
assert.doesNotMatch(few, /img\.n2/, `max_targets 2 listed a third:\n${few}`);
assert.match(few, /\.\.\. and 10 more/, `the cut must be counted against max_targets:\n${few}`);

const all = text(await client.callTool({
  name: "audit_accessibility",
  arguments: { url: "https://example.com", max_targets: 100 },
}));
assert.match(all, /img\.n11/, `max_targets 100 must list every one of the 12:\n${all}`);
assert.doesNotMatch(all, /more/, `nothing was cut, so nothing should be reported as cut:\n${all}`);

// --- capture_screenshot ----------------------------------------------
const tall = text(await client.callTool({
  name: "capture_screenshot",
  arguments: { url: "https://tall.example", full_page: true },
}));
assert.match(tall, /375x20694/, `an unreadable capture must say its size:\n${tall}`);
assert.match(tall, /too small to read/, `no legibility warning on a 55:1 image:\n${tall}`);

// A full-page capture must scroll first, or the parts of a long page
// that load on scroll come back blank - three quarters of stripe.com
// did. The option is part of the capture cache key, so it is only sent
// when it applies.
assert.equal(seen["/v1/screenshot"].lazy_load, true, "full_page must scroll before capturing");

const normal = text(await client.callTool({
  name: "capture_screenshot",
  arguments: { url: "https://normal.example" },
}));
assert.doesNotMatch(normal, /too small to read/, `warned about an ordinary 16:9 capture:\n${normal}`);
assert.equal("lazy_load" in seen["/v1/screenshot"], false, "a viewport capture must not split the cache with lazy_load");

const asked = text(await client.callTool({
  name: "capture_screenshot",
  arguments: { url: "https://normal.example", lazy_load: true },
}));
assert.ok(asked.length > 0);
assert.equal(seen["/v1/screenshot"].lazy_load, true, "an explicit lazy_load must be honoured without full_page");

// --- integrity reaches the model --------------------------------------
// A model cannot tell a blank PNG from a real one. It will describe an
// empty image at length and with confidence, which is the failure the
// detection exists to stop - so the words have to reach it, not just
// the pixels.
const blankShot = text(await client.callTool({
  name: "capture_screenshot",
  arguments: { url: "https://blank.example" },
}));
assert.match(blankShot, /WARNING: this capture is a single flat colour/, `a blank capture must say so:\n${blankShot}`);
assert.match(blankShot, /1840 characters of text/, `the text length is what distinguishes a failure from an empty page:\n${blankShot}`);
assert.match(blankShot, /do not describe the image/, `the model needs telling what to do, not just what happened:\n${blankShot}`);

const tallShot = text(await client.callTool({
  name: "capture_screenshot",
  arguments: { url: "https://tall.example", full_page: true },
}));
assert.match(tallShot, /bottom 4310px of this capture are empty, starting at row 16384/, `a truncated capture must say where it stops:\n${tallShot}`);
assert.doesNotMatch(tallShot, /WARNING: this capture is a single flat colour/, `a truncated capture is not a blank one:\n${tallShot}`);

const fineShot = text(await client.callTool({
  name: "capture_screenshot",
  arguments: { url: "https://normal.example" },
}));
assert.doesNotMatch(fineShot, /WARNING/, `an ordinary capture must not be annotated:\n${fineShot}`);
assert.doesNotMatch(fineShot, /Note: the bottom/, `an ordinary capture has no tail:\n${fineShot}`);

// --- full_page_mode -----------------------------------------------
// The API gained segmented capture in 1.28.0 and this tool could not
// reach it, which a caller found by trying: "the getSnap MCP tool has
// no full_page_mode option".
const segShot = text(await client.callTool({
  name: "capture_screenshot",
  arguments: { url: "https://tall.example", full_page: true, full_page_mode: "segments" },
}));
assert.equal(seen["/v1/screenshot"].full_page_mode, "segments", "the mode must reach the API");
assert.match(segShot, /Stitched from 6 strips, 20850px tall/, `say what was stitched:\n${segShot}`);

const cutShot = text(await client.callTool({
  name: "capture_screenshot",
  arguments: { url: "https://endless.example", full_page: true, full_page_mode: "segments" },
}));
assert.match(cutShot, /WARNING: the page is longer than this/, `a truncated stitch must say so:\n${cutShot}`);
assert.match(cutShot, /not that the page ends here/, `the model cannot tell short from cut off:\n${cutShot}`);

const plainShot = text(await client.callTool({
  name: "capture_screenshot",
  arguments: { url: "https://normal.example", full_page: true },
}));
assert.equal("full_page_mode" in seen["/v1/screenshot"], false, "viewport is the API default and must not split the cache");
assert.doesNotMatch(plainShot, /Stitched from/, `an unstitched capture must not claim to be stitched:\n${plainShot}`);

// --- capture_regions --------------------------------------------------
const regions = await client.callTool({
  name: "capture_regions",
  arguments: { url: "https://example.com", regions: [
    { name: "hero", selector: "#hero" },
    { name: "pricing", selector: ".pricing" },
    { name: "ghost", selector: "#nope" },
  ] },
});
const rtext = text(regions);
const images = regions.content.filter((c) => c.type === "image").length;

assert.equal(images, 2, `two regions were found, so two images: got ${images}`);
assert.match(rtext, /hero - 300x200/, `each image must be labelled with its name and size:\n${rtext}`);
assert.match(rtext, /pricing - 301x201/, `the second region's label is wrong:\n${rtext}`);
assert.match(rtext, /2 of 3 regions captured/, `the count must say how many of how many:\n${rtext}`);
assert.match(rtext, /ghost \(#nope\)/, `a region that was not found must be named, not dropped:\n${rtext}`);
assert.match(rtext, /1 credit spent for the whole request/, `the whole point is one credit, not one each:\n${rtext}`);
assert.equal(seen["/v1/screenshot"].crops.length, 3, "all three regions must reach the API");
assert.equal(seen["/v1/screenshot"].crops[0].name, "hero", "order must be preserved");

// --- capture_video ----------------------------------------------------
// The only tool whose cost scales with its arguments. An agent cannot
// see a price list, so the number has to survive into the answer.
const vid = await client.callTool({
  name: "capture_video",
  arguments: { url: "https://example.com", duration_ms: 8000 },
});
const vtext = text(vid);

assert.equal(seen["/v1/video"].duration_ms, 8000, "duration must reach the API unchanged");
assert.match(vtext, /8s at 15fps, 120 frames/, `the answer must state what was recorded:\n${vtext}`);
assert.match(vtext, /8 credits spent/, `8 seconds is 8 credits and the model must be told:\n${vtext}`);
assert.equal(
  vid.content.filter((c) => c.type === "image").length, 0,
  "a video cannot be returned inline - it must be a link, not an image block",
);

// The cost warning belongs in the tool description, where a model reads
// it BEFORE choosing a duration. Stating it only in the reply is too
// late: the credits are already spent.
const tools = await client.listTools();
const videoTool = tools.tools.find((x) => x.name === "capture_video");
assert.ok(videoTool, "capture_video must be registered");
assert.match(
  videoTool.description,
  /PER SECOND/,
  `the per-second cost must be in the description, not just the response:\n${videoTool.description}`,
);

// A video of a page that rendered nothing encodes perfectly and comes
// back as a working capture. Without this the model gets a link and
// reports success.
const blankVid = await client.callTool({
  name: "capture_video",
  arguments: { url: "https://blank.example", duration_ms: 3000 },
});
const btext = text(blankVid);
assert.match(btext, /WARNING/, `a blank recording must warn:\n${btext}`);
assert.match(btext, /1840 characters/, `it must say the page had text, which makes it a failed capture:\n${btext}`);
assert.match(btext, /do not describe/i, `the model must be told not to describe it:\n${btext}`);

await client.close();
stub.close();
console.log("ok - 54 contract assertions against the API's documented response shapes");
