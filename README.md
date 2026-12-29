# getsnap-mcp

[![Getsnap MCP server](https://mcprush.com/badge/getsnap-mcp/compact.svg)](https://mcprush.com/to/getsnap-mcp?ref=badge)
[![dev.getsnap/getsnap — listed on Serverdex](https://serverdex.io/brand/badge.svg)](https://serverdex.io/server/dev-getsnap-getsnap?utm_source=badge)
[![getsnap-mcp on MCP.so](https://mcp.so/api/badge/server/getsnap-mcp.svg)](https://mcp.so/servers/getsnap-mcp)

Official [MCP](https://modelcontextprotocol.io) server for
[getSnap.dev](https://getsnap.dev). Gives Claude and other agents seven
tools: capture a web page, capture several named regions of one in a
single call, render a PDF, record a page as a scrolling video, compare
two pages visually, audit one for accessibility, and check the credits
left on your key.

The capture tools return **the image itself**, not a link to it. A model
can look at the page it just asked for, so "screenshot this and tell me
what's broken" works in a single turn.

## Features

- **`capture_screenshot`** — any URL to PNG, JPEG or WebP, full page or
  viewport, with mobile and tablet emulation, returned **inline** so the
  model can look at it
- **`capture_pdf`** — any URL to a PDF, returned as a link, since a PDF
  cannot be shown to a model inline
- **`capture_regions`** — several named parts of one page, each returned as its
  own image. One credit for the request, not one per region, because it is a
  single page load.
- **`compare_pages`** — visual diff of two URLs: similarity score plus the
  overlay, inline
- **`audit_accessibility`** — axe-core in a real browser: WCAG 2.0/2.1/2.2
  A/AA/AAA, Section 508 and best-practice violations by severity
- **`capture_video`** — record a page scrolling, returned as a link. The only
  tool here whose price is not flat: **1 credit per second**, so the default
  5-second clip costs 5 and the 30-second maximum costs 30. Use it when motion
  is the point; use `capture_screenshot` when it is not.
- **`check_usage`** — credits used and remaining, costs nothing
- Cookie banner removal and ad blocking are on by default for the capture
  tools. The accessibility audit deliberately does neither — stripping
  overlays would hide from axe-core the elements a real user with a
  screen reader actually meets
- Free tier: 100 captures a month, no card

## Install

No install step. Your client runs it with `npx`.

Get a free API key at [getsnap.dev](https://getsnap.dev) — 100 captures
a month, no card.

### Claude Code

```bash
claude mcp add getsnap --env GETSNAP_API_KEY=sk_live_... -- npx -y getsnap-mcp
```

### Claude Desktop

`claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "getsnap": {
      "command": "npx",
      "args": ["-y", "getsnap-mcp"],
      "env": { "GETSNAP_API_KEY": "sk_live_..." }
    }
  }
}
```

### Cursor

The same `mcpServers` block, in `.cursor/mcp.json` in the project root,
or `~/.cursor/mcp.json` to have it in every project.

### VS Code

VS Code is different in three ways at once, and a block copied from any
other client's documentation will sit there and never load. The file is
`.vscode/mcp.json`, the top-level key is `servers` rather than
`mcpServers`, and each entry needs an explicit `"type": "stdio"`:

```json
{
  "servers": {
    "getsnap": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "getsnap-mcp"],
      "env": { "GETSNAP_API_KEY": "sk_live_..." }
    }
  }
}
```

VS Code also takes an `inputs` array, which keeps the key out of the file
altogether — it prompts once and stores the value itself, so
`.vscode/mcp.json` is safe to commit. See the
[setup guide](https://getsnap.dev/mcp.html) for that form and for any
other stdio client.

> **Do not commit the key.** `.cursor/mcp.json` and `.vscode/mcp.json`
> live inside a project, so a key pasted into one is a key in your git
> history. Use the `inputs` form above or add the file to `.gitignore`.
> If one is already committed, roll the key in your dashboard — rewriting
> history does not get it back off whatever already cloned it.

## Tools

| Tool | Credits | Returns |
|---|---|---|
| `capture_screenshot` | 1 | The image, inline |
| `capture_pdf` | 1 | A link — a PDF can't be shown to a model |
| `capture_regions` | 1 | One image per named region, inline |
| `compare_pages` | 2 | Similarity score + the diff overlay, inline |
| `audit_accessibility` | 1 | WCAG violations by severity |
| `capture_video` | **1 per second** | A link — the default 5s clip costs 5 |
| `check_usage` | 0 | Credits used and remaining |

Cookie banners and ad overlays are removed by default on captures.
Cached responses cost nothing and say so.

### Things worth knowing

**Large images are not inlined.** Past about 1.5 MB the capture still
happened and is still on the CDN, so the tool returns the link and says
why. A `full_page` capture of a long page will usually hit this — pass
`format: "jpeg"` or `full_page: false` to get it inline instead.

**A capture with nothing in it says so.** From 1.18.0 the server passes on what
the API measured about the image. If a page rendered blank - a consent wall, a
bot check, content that arrived too late - the tool says so in words, because a
model cannot tell a blank PNG from a real one and will describe it at length. It
also says when the page had text, which is what separates "the capture failed"
from "the page is empty".

**A page taller than the browser can paint.** A `full_page` capture cannot
exceed 16,384 pixels, because that is the tallest surface a browser can
composite; a longer page comes back cut off there. Pass
`full_page_mode: "segments"` and the page is scrolled and stitched instead,
with no ceiling and fixed headers shown once rather than in every strip. Same
credit, more time. If the segment limit is reached the tool says the page is
longer than the image, because a model cannot tell a short page from a cut-off
one.

**A very tall capture says so.** A full-page shot of a long page can be
20,000 px tall and 375 px wide; a client fits that to the view and the
model receives something about 47 px across, with no way to tell that it
has. From 1.16.0 the tool measures the image and warns when the shape
makes it unreadable, naming the dimensions, so the next call can ask for
the viewport instead of guessing.

**Every capture spends a credit**, so each tool description states its
cost. An agent deciding whether to call something should be able to see
what it will cost before it does.

**`compare_pages` costs 2**, because it launches a browser per URL.

## Configuration

| Variable | Required | Default |
|---|---|---|
| `GETSNAP_API_KEY` | yes | — |
| `GETSNAP_BASE_URL` | no | `https://api.getsnap.dev` |

Without a key the server still starts and still advertises its tools —
listing tools needs no credentials, and directories and sandboxes
enumerate a server by running it with no environment at all. It warns
on stderr at startup, and any tool that spends credits returns the same
message as an error, so the first capture you try tells you what is
missing and where to get it.

## Examples

Once connected, ask your agent in plain language:

- *"Screenshot stripe.com on mobile and tell me if anything overlaps."*
- *"Compare our staging site against production and show me what moved."*
- *"Audit example.com for accessibility and list the critical failures."*
- *"How many getSnap credits do I have left?"*

## Use cases

- **Catch layout breakage** — screenshot a page at mobile width and have the
  model describe what overlaps or clips
- **Review a deploy** — diff staging against production and see what moved
  before anyone else does
- **Accessibility triage** — list WCAG failures by severity ahead of a release
- **Generate documents** — turn an invoice, report or receipt URL into a PDF
- **Watch a competitor** — capture a pricing page on a schedule and compare it
  with last week's

## Links

- [API documentation](https://getsnap.dev/docs/)
- [Pricing](https://getsnap.dev/screenshot-api-pricing.html)
- [Node SDK](https://www.npmjs.com/package/getsnap) · [Python SDK](https://pypi.org/project/getsnap/)

## Versioning

This package versions independently of the getSnap REST API and the
Node and Python SDKs. It shared their number until 1.14.3, when it
moved out of the API monorepo into this repository; from here it moves
on its own schedule.

MIT licensed. Issues to support@getsnap.dev.
