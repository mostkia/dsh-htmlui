# @mostkia/dsh-htmlui

English | [中文](README.zh.md)

**An HTML UI layer for DeepSeek Harness 🎉**

dsh-htmlui inserts HTML into the conversation stream, runs it as a window, docks it in
the right column, takes it fullscreen, or mounts it behind everything (experimental).
It is deeply integrated with the agent: the model authors interactive HTML UIs
directly, and dsh-htmlui acts as the middle layer inside DSH, so long, repetitive, fixed
workflows can be automated through those panels — with none of the inefficiency or
imprecision of describing the same thing in words again.

It also uploads and keeps custom HTML templates, so any practical HTML tool can be
integrated and then handed to the agent to be improved: ordinary HTML pages become
AI-enhanced tools. Permission levels, persistence that spans sessions, and the rest of
the feature set are here to make your DSH workspace nicer and faster — one plus one,
more than two.

## What it looks like

| Inline, straight into the stream | Docked in the right column (collapsible, several at once) |
|---|---|
| ![inline](docs/images/01-inline.png) | ![right column](docs/images/02-dock-right.png) |

| Floating window (draggable, several at once, minimizable) | Fullscreen (several at once, minimizable) |
|---|---|
| ![float](docs/images/03-float.png) | ![fullscreen](docs/images/04-fullscreen.png) |

| HTML session management (several open, still manageable) | Import a project and set its permissions |
|---|---|
| ![session manager](docs/images/05-session-manager.png) | ![create a project](docs/images/06a-create-project.png)<br>![set its permissions](docs/images/06b-set-permissions.png) |

| One click from the composer | A project can carry anything — here, Live2D streaming |
|---|---|
| ![one click](docs/images/07-one-click-deploy.png) | ![live2d](docs/images/08-live2d.png) |

| A notepad app built from one sentence with an Agent — with this plugin installed, so can you 😋 |
|---|
| ![notepad app](docs/images/09-notepad-app.png) |

## Highlights

- **HTML, rendered globally.** In principle any HTML/CSS/JS — canvas, WebGL, video,
  a third-party library, a whole application.
- **Plenty of places to live.** `inline` in the conversation, `dock-right` in the
  session's column, a draggable `float`, a `fullscreen` surface, and a click-through
  `background` layer.
- **Two-way, without polling.** A document calls `dshHTML.send(...)` and the action
  reaches the model as a message; the model streams data back over SSE and the page
  updates in place, as it arrives.
- **A template library you import and export.** Point the plugin at a directory of
  HTML projects, move one in or out, keep a useful tool for the next session — and a
  template can be created **with no model round trip at all**.
- **Permissions per project.** Levels let safety and capability meet at a point you
  choose, project by project.
- **A session page, not a hidden store.** `HTML管理` lists every interface in this
  session with its placement and source project, and can hide, restore or remove it;
  records are kept host-side and bound to the session.
- **Sandboxed by construction.** Documents run in an opaque-origin iframe and are
  reached through a per-document capability token, which keeps DSH's own content
  safe. (A sandbox cannot stop you from granting unrestricted permissions — do that
  only with care.)
- **Display slots keep their session state.** Every display slot dsh-htmlui mounts
  holds its state: switching sessions, minimizing, or collapsing a window while the
  page stays open never loses what a session's HTML template was holding. (To survive
  closing the page and a DSH cold start, use a **persistence slot**.)
- **It costs no context.** What the model reads is a compact tool-result summary
  (`ui_id` / `placement` / `bytes` / revision); the template itself is loaded by the
  browser from the carrier's ticket route. Large documents go to a file and are
  referenced with `path`, so the model does not pull templates into its context.

## Five placements

| `placement` | Where it lives |
|---|---|
| `inline` | Created inside the main conversation: seamless — no chrome, no border, no background, height taken from the document itself |
| `dock-right` | Created in the session's right-hand collapsible column: the most common form, working side by side with the conversation in a left/right split |
| `float` | A draggable, resizable, minimizable window (`size: "520x360+80+60"`); show it again from the HTML manager |
| `fullscreen` | Covers the session, with a built-in switch back to chat. Surfaces stay mounted while you are elsewhere, so returning does not reload them |
| `background` | A full-frame, click-through layer at a fixed 25% opacity, so the interface underneath stays readable. It belongs to no view — close it from the session page when you are done |

An HTML template can declare its own placement instead of the caller naming it:

```html
<meta name="dsh-htmlui" content="placement=dock-right; size=520x360; title=Orders">
```

The tool argument wins over the declaration, the declaration wins over the
`inline` default, and an unusable value is ignored.

## Install

Straight from the repository (not published to npm yet):

```sh
dsh plugin --profile web add github:mostkia/dsh-htmlui
```

Requires DSH `^0.3.0-rc.2` (0.3.0-rc.2 and later 0.3.x releases). Version 0.1.8 no
longer claims compatibility with DSH lines before 0.3.0; use plugin 0.1.7 if you need
one of those. Hard-refresh the page after installing; when the browser half activates
it logs `[dsh-htmlui] client active (0.1.8)` to the console.

`/health` is a shell route, so on DSH 0.3.x it keeps the server's Peer requirement.
Run this from the authenticated DSH page's console to confirm which host generation
is running:

```js
await (await fetch('/plugins/@mostkia/dsh-htmlui/health')).json()
// { ok: true, plugin: "@mostkia/dsh-htmlui", version: "0.1.8", ... }
```

Changing the host half (`index.js`) does **not** take effect in a running host: the
loader keeps the module generation it activated. Restart `dsh` for the host half;
the browser half only needs a page refresh.

[docs/VERIFY.md](docs/VERIFY.md) is the on-machine acceptance checklist: which
generation is running, what each placement should look like, how the round trip
shows up in the conversation, and what to inspect for a given symptom.

## How it works

- **Host half** (`index.js`, plain ESM, zero dependencies): the two tools
  (`html_ui` / `html_ui_template`), storage under `$DSH_HOME/htmlui`, and an HTTP
  carrier mounted at `/plugins/@mostkia/dsh-htmlui` — document tickets, the composed
  document, per-session listing, the template directory and its use, the POST action
  channel, the SSE event stream, and a health probe. Every route is governed by the
  policy described under [Security](#security).
- **Browser half** (`client.js`, a hand-written module, no build step): registers the
  tool card, the composer dock, the frame-wide overlay, and puts each document in an
  iframe.
- **Bridge** (`assets/bridge.js`, injected when served): exposes `window.dshHTML`
  with `send`, `state`, `store`, `store.rows`, `resize`, `close`, `on(...)` and `ready(...)`. Visible text
  in the interfaces goes through the client locale service (en/zh dictionaries
  ship with the package), falling back to English constants when it is absent.
- **Persistence slots** (`$DSH_HOME/htmlui/store/`): the one storage that is not tied
  to a session or a panel. A document declares the names it uses
  (`<meta name="dsh-htmlui" content="store=notes">`) and then reaches them through
  `dshHTML.store`. A slot has two layers: its *value* is small and travels with the
  document (synchronous reads, 192 KiB cap — settings, the active tab), while its *rows*
  live in one SQLite file per slot (`<name>.db`, via `node:sqlite`, so still no
  dependency), are fetched on demand, and are where bulk data belongs — a row may be up
  to 16 MiB, one write touches one row, and neither the number of rows nor the number of
  slots is limited. Data survives closing the panel, closing the session, and restarting
  the host, and every other document that declared the same name hears about a change
  over SSE (a value event carries the value; a row event carries the key, and the reader
  fetches the body). Nothing is removed except by an explicit `store.remove(name)` /
  `store.rows.remove(name, key)`, or by deleting the file. There is no manager yet:
  `GET /health` reports each slot's kind, row count, and bytes.

## About persistence slots

dsh-htmlui offers real persistent storage: an HTML template can call on a storage slot
whenever it needs to keep something. A slot is large and spans sessions — and because it
lives **server-side** rather than in browser cookies, it can be read from anywhere, not
just from the client. That is what makes it genuinely useful for building web apps such
as a notebook inside a panel.

## How to use it

**Declaration** — name the slots you want in the document head, and only those names
become readable and writable:

```html
<meta name="dsh-htmlui" content="placement=dock-right; store=notes">
```

A slot has two layers, and choosing between them is the whole design decision:

- **Value layer.** `dshHTML.store.get(name)` is *synchronous* — the value is inlined with
  the document, so the first frame can already paint it — and `store.set(name, value)`
  returns a promise. Small by construction: **192 KiB**, because whatever it holds travels
  inside every load of that page. Settings, the active tab, the last choice made.
- **Row layer.** `dshHTML.store.rows` holds many records addressed by a key, in one SQLite
  file per slot (`<name>.db`, through Node's built-in `node:sqlite`, so still no
  dependency). `keys(name, { offset, limit })` answers with metadata only (key, title,
  size, time), so a list is drawn without fetching a single body; `get` / `set` / `remove`
  move one record at a time, so a large collection never rewrites itself; `search(name,
  text)` scans keys, titles, and text — a `LIKE` scan rather than FTS5, because the
  trigram tokenizer cannot answer a two-character Chinese query, which is the common case.

| | Value layer | Row layer |
|---|---|---|
| Read | synchronous, inlined | promise, one fetch |
| One entry | 192 KiB | 16 MiB |
| Entries per slot | 1 | unlimited |
| Slots per document | 8 declared names | — |
| Slots in total | unlimited | — |
| On disk | `$DSH_HOME/htmlui/store/<name>.json` | `…/store/<name>.db` |

A `value` is any JSON value, so one row can be a whole configuration object — or one row
per variable, with `title` as the human-readable label a list shows and search matches.

Nothing is removed except by `store.remove(name)` / `store.rows.remove(name, key),` or by
deleting the file: closing the panel, closing the session, restarting dsh, and switching
browsers all leave it in place — the data is on the host's disk, not in the panel and not
in browser storage. Two panels that declared the same name hear about each other's writes
over SSE: a value event carries the new value, a row event carries the key (the reader
fetches the body it wants).

The row layer is secured by construction: **no SQL text crosses the bridge**. Keys and
values are bound parameters, the SQL itself is fixed on the host, so an HTML template
can only reach its own slot; `ATTACH` — which would reach any file the process can read —
is not offered at all.

`GET /plugins/@mostkia/dsh-htmlui/health` reports what the store holds (`counts.slots`,
`counts.slotBytes`, and per slot `kind` / `rows` / `bytes`), and whether this runtime has
the row layer at all (`rows`).

## Security

Documents run in an iframe with
`sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock"`
and **without** `allow-same-origin`: an opaque origin, no cookies, no local storage,
no access to the host page. Each document carries a capability token derived from it
(an HMAC over the plugin's local secret), and the document, action, state and SSE
routes are all gated by it. That token appears in exactly one place — the iframe URL
handed out by the ticket route — so tool results, session logs, list responses and
event-stream frames never contain it, and an address without it cannot load at all.

A strict CSP travels with every document. Note that a sandboxed frame without
`allow-same-origin` is an **opaque origin**, and an opaque origin matches no URL, so
**every same-origin allowance names this machine's own origin explicitly rather than
`'self'`** — `script-src` being the one that lets the injected bridge load.

The carrier's own policy: only loopback Host/Origin pairs are trusted; an
opaque-origin frame must present a valid token; cross-site ticket requests are
refused outright; writes are POST only; and each document gets a small token bucket
so a script cannot flood the model. Nothing secret belongs in a document, and the
plugin never asks for one.

**What this boundary covers, and what it does not.** Loopback *is* the trust boundary,
and it is worth saying plainly: a request with **no `Origin` header at all** (curl, a
script, another local process) is treated as trusted — a local process already has
everything the user has. The carrier cannot tell the DSH page apart from such a
caller, so it chooses to **narrow the blast radius** instead of pretending to
authenticate: the page-facing listing route must name its session explicitly, ticket
issuance is rate-limited per document, and a document's capability token dies the
moment its interface is closed or superseded. Against a **browser** attacker it is a
different matter, and there it refuses everything: other origins are rejected, a
sandboxed frame in someone else's page has no token, and a Host name obtained by DNS
rebinding fails the loopback check. If you intend to serve this beyond loopback, read
the `allowedOrigins` section below — that is the switch that moves the trust boundary.

If DSH is deliberately exposed beyond loopback (`webServer.host: 0.0.0.0`, a LAN
address, a reverse proxy), the browser origin is one the default policy refuses and
the whole plugin answers 403. Naming that origin in `allowedOrigins` trusts it — that
one origin, and nothing else:

```yaml
      config:
        allowedOrigins:
          - http://dsh.lan:3080
```

`/health` reports `trust.loopbackOnly` and how many origins are listed, so the
current posture never has to be guessed.

## Configuration

All row configuration is optional, and none of it needs a machine path:

```yaml
- insert:
    - id: dsh-htmlui
      name: '@mostkia/dsh-htmlui'
      config:
        root: ''              # storage root, defaults to $DSH_HOME/htmlui
        maxInlineBytes: 16384 # cap on one inline html/css/js fragment
        actionPrompt: ''      # sentence appended to an [html-ui:action] message
        allowedOrigins: []    # extra trusted browser origins (see Security)
```

Runtime data lives under `$DSH_HOME/htmlui`: `ui/<id>/index.html` (the document as
authored — clean and portable on disk, with nothing injected into it),
`templates/<name>/` (hosted templates) or `templates/<name>.html` (hand-written ones),
`state/<session>.json` (per-panel scratch), `store/<name>.json` (the shared slots),
and `secret`, which backs the capability tokens. Deleting a
`ui/<id>/` directory by hand is always safe: the record goes with it and the interface
disappears from the session. (Records whose session no longer exists are kept rather
than collected, so an interface never vanishes just because its session was archived.)

## Templates

```
html_ui_template { "op": "save", "name": "orders-dashboard", "ui_id": "ui-1a2b3c4d" }
html_ui { "op": "render", "template": "orders-dashboard", "variables": { "title": "Orders this week" } }
```

`{{token}}` placeholders are replaced from `variables`. Templates outlive a session.

**Hand-written documents are templates too**: drop `my-panel.html` into
`<root>/templates/` and call it with `template: "my-panel"` — no manifest to write. A
hosted template of the same name wins, and removing it uncovers the hand-written file
again.

Beside the composer is the way in: **`⟨+⟩ New HTML`** opens the create dialog, which
lists the projects in your templates directory, lets you **apply one to this session
with no model round trip at all**, and offers the create flow for a blank canvas, a
project, or a folder you just copied in. What it creates is an ordinary record: the
model sees it in `html_ui op=list`, and can update or close it.

**The entry waits for a session that has a message.** 「新建会话」 opens a Session
immediately, but until the first message is sent it has no conversation — and the HTML
manager is a view of that conversation, so an interface created there cannot be found
again (a minimized float has no list to restore it from). Until then the entry is greyed
out, and **hovering or tapping it opens a small card** saying to send one message first —
a card rather than a tooltip, because a phone has no hover and a disabled button shows no
tooltip of its own. The card sits above the control (below it when there is no room),
never leaves the viewport, and goes away on a tap, Escape, or a scroll. The create dialog,
the drawer's apply/blank controls and the render path itself refuse the same thing. The
first message turns all of it back on without a reload.

## Development

```sh
npm test        # 169 assertions: package integrity 13 + doc contract 10 + host 45 + browser 42 + bridge 13 + shallow render 29 + adversarial input 10 + packed artefact 2 + harness schema 5
npm run check   # syntax-checks the three shipped scripts, then runs the tests
```

Neither half has a build step: the host half is plain ESM, and the browser half is the
module the loader materializes directly. Both are plain JavaScript, neither depends on
the harness module graph at runtime, and the plugin itself has zero dependencies. CI
runs the same suites on Ubuntu and Windows across Node 22 and 24
(`.github/workflows/ci.yml`). Release steps and the prepared awesome-dsh-plugin entry
are in [docs/PUBLISHING.md](docs/PUBLISHING.md).

## License

MIT
