# Changelog

All notable changes to this package. Versions follow [Semantic Versioning](https://semver.org/).

## 0.1.9

### Changed

- The first-run HTML interface sheet now shows a green onboarding notice and points at the folder icon while no project directory is configured, instead of surfacing a raw catalogue error such as `Cannot read properties of undefined (reading 'blank')`.

## 0.1.8

### Changed

- Compatibility is now declared for DSH `^0.3.0-rc.2` only. The package declares `engines.dsh` and its DSH peers on the same line; 0.1.7 remains the last release for DSH lines before 0.3.0.
- The HTTP carrier now declares its WebServer admission policy. Routes reached by a sandboxed document with its capability token — documents, project files and backends, `/rpc`, `/events` and the bridge asset — are admitted anonymously and keep the plugin's token and origin checks. Routes the shell page uses for management still require a live DSH Peer. This restores interactions and live streams on DSH 0.3.0-rc.2, where named WebServer routes default to `required`.
- Plugin display metadata uses the current `meta` object shape in the English and Chinese locale files, so current Plugin Manager and Settings readers show the localized title and description.
- The React peer now accepts React 19 as well as 18, matching the current client runtime.

## 0.1.7

### Changed

- The HTML manager has a third card, `全部任务 (n)`, and it opens the page. It is the union of the
  other two cards — every program of the session once, plain front-end pages and backend programs
  side by side — so one list is enough to find, restart or end anything, and the two halves keep
  their own cards for when the reader wants one kind only. Each row already wears its own chips
  (`带后台` / `已授权` / `常驻` / `已加载`), which is what tells the kinds apart; a program is never
  listed twice, because `全部任务` is exactly the union of the two halves.
- On a phone the three cards stay in **one row**, a third of the width each. Three full titles and
  three explanations at that width would each wrap into a paragraph, so the narrow card keeps the
  mark and the count, takes the two-word title (`全部` / `纯前端` / `带后台`), draws a smaller type
  and drops the detail line entirely. The tap target stays 34px high and nothing is clipped. A wide
  screen is unchanged: the full title and the explanation are drawn as before, capped at 320px.
- The status word in a manager row is now that program's foreground/background switch. A press puts
  every interface of the program away, the next brings them back at the placements they had; a
  program whose interface is already gone (a running backend that outlived its panel) is started
  again at the placement the reader last used. The two states stay exclusive, so the word itself
  changes colour and text with each press. It keeps its plain-text look on purpose — no fill, no
  border — and is only a button in behaviour (keyboard-focusable, with a tooltip saying which way a
  press goes). An inline page lives in the conversation, a background layer is always shown and a
  right-column tab whose column cannot open has no hidden state either: those rows wear exactly what
  the window menu's dimmed `最小化` wears — the not-allowed pointer, that control's tooltip and the
  same sentence (`这个形态不能最小化`) under the page title on a press — instead of half-hiding a
  mixed program and leaving the row still reading `前台运行`.

## 0.1.6

### Fixed

- Nothing can be created in a Session that has no messages yet. 「新建会话」 opens a real Session
  immediately, and the shell catalogs it as `blank` until the first message; the composer entry was
  drawn for it, so a page created there looked fine — but the HTML manager is a view of the
  conversation, and a Session with no conversation has no manager. A minimized float stayed hidden
  with no list to bring it back: the interface was, in the reader's words, lost. The composer entry
  is now greyed out in that state. Its explanation is a **card**, not a tooltip: a disabled button
  shows no tooltip of its own, and a phone has no hover at all — so the card opens on hover for a
  pointer, on tap for a thumb and on focus for a keyboard, is placed above the control (or below it
  when there is no room) and clamped inside the viewport, and is portalled to the document root so
  the composer's clipped row and the shell's chrome cannot hide it. A tap on the card, on anything
  else, Escape, or any scroll puts it away. The create sheet explains the same thing beside a
  disabled **Create**, the drawer's 套用/空白画布 controls carry the same card, and the render path
  itself refuses — so a caller added later cannot reintroduce it. Sending the first message turns
  everything back on in the same page: the shell's Session catalogue is followed, not polled.
- A fullscreen interface follows the sidebar now. The layer covers the conversation column and never
  the user's sidebar, and its edges are measured from a seat inside that column — but only a window
  resize used to re-measure them. Collapsing the sidebar hands the column its width back without
  resizing anything, so the layer kept its old left edge and left the space the sidebar gave up
  showing the page underneath (measured: sidebar 56, layer still at 280 — a 224px strip); expanding
  it again hung the layer over the sidebar instead. The seat's own box is watched now, so the layer
  follows the layout in both directions, and a right column opening or closing moves it the same
  way.
- The HTML manager shows an interface as soon as it is created. The row list is the page's own
  record store, and that store only hears about records from a tool card rendered in the
  transcript, from `/ui/list` when a seat mounts, or from a ticket — there is no push channel.
  The manager replaces the transcript (the shell renders one `conversation.view` at a time), so a
  card the model had just written was never rendered there and could not publish itself: the page
  kept saying 「本会话没有开着的界面」 until the reader switched to another view or session and
  came back (measured: a record created while the manager was open was still missing after 7 s; the
  page showed it the moment the view was re-entered). The manager now re-reads its session's records
  every 2.5 s while it is on screen, and a hidden tab asks for nothing — the same reason its project
  catalogue was already polled every 5 s. Additions and removals both land without leaving the view.

### Changed

- The manager page listens to the host instead of only asking it. A new page-scoped stream —
  `GET …/watch?sessionId=…`, the shell's counterpart of the document's `/events` — carries a record
  opening, changing or closing, and a project's process starting or stopping. The page applies each
  event as it arrives, so a program built from another tab, or reaped by the host after ten idle
  minutes, is reflected at once; the 2.5 s record poll and the 5 s catalogue poll stay as the
  fallback for a page whose stream cannot connect.
- The HTML manager is the design's **Web task manager**. The page is a title, two cards that are also
  its tabs — `本会话的界面 (n)` (plain front-end pages) and `带后台 (n)` (programs whose process lives
  in the host) — and one table under them headed `程序名(AID)` / `程序状态`. A row carries the
  project's tile, its `名称（slug）` and chips, a single status — `前台运行` (green) while an interface
  is on screen, `后台运行` (blue) once it is away or gone — and exactly two controls: a gear and a dark
  `关闭` pill. The gear opens `重新设置视窗`: the four positions the create dialog offers (the one
  it is drawn in marked), with `最小化`/`恢复显示` in that panel's title bar for the forms that can
  hide; that control is always drawn — dimmed with a reason on hover and on press when the form has
  no minimized state — because a button that quietly disappears reads as a change that never landed.
  Pressing the gear a second time closes the panel. That replaces the row's four buttons
  (minimize/maximize, close UI, restart UI, close backend task, close session), and `关闭` now means
  one thing — the program ends, its interfaces close and its process stops — after a second press,
  instead of asking the reader to tell two destructive actions apart. The two cards are capped at
  320px rather than each taking half of a wide column. On a phone the cards keep the two-across
  layout (half the width each, with shorter hints and a smaller type rather than a clipped one),
  the table heading is dropped, the status joins the chips under the name and the tap targets grow.
  The close pill's confirmation reads `确认？` — it is the same button, and the long sentence lives
  in its tooltip.

### Fixed

- A closed program's row ends when its process is gone. Closing a backend program's panel keeps its
  row (that is the state the row exists for), but the bookmark that kept it had no end: once the
  host reaped the process — ten idle minutes, or a stop from anywhere — the manager still listed the
  program as `后台运行` until the page was reloaded, and the page had no third word to say it was
  not running. A catalogue reading *asked for after* the close now retires the bookmark when it
  reports the process gone; a reading asked for before the close cannot judge it, which is exactly
  the stale answer the bookmark exists to survive.
- Closing a backend program's panel — its own ✕, a closed right-column tab, any way that is not the
  manager's `关闭` — keeps its row on the manager page. The row used to survive only because the host
  happened to report the process as loaded, and that reading is up to five seconds old, so a program
  whose panel was closed right after it was built was missing from the page until the next reading:
  an empty `带后台` list, then the program appeared by itself. Every close path now remembers the
  project as "interface closed, process may still be up", and the manager's own `关闭` clears it
  again because that ends the process too.
- The manager page asks the host for the current list instead of sharing a seat's two-second-old
  copy, which could predate the program the reader had just closed or built. A list answer that was
  asked for *before* a program existed can no longer retire it either: the answer is authoritative
  about what it was asked, and a record published after that moment is left alone until the next
  poll.
- A program that declares a backend sits under `带后台` from its first frame. The card was chosen by
  whether the host currently reported the process as loaded, so a webapp created a moment ago sat
  under `本会话的界面` — while its own row already wore the 带后台 chips — until the next catalogue
  reading (up to five seconds) caught up, and switching tabs in between looked like the cure. A
  project with a backend is a 带后台 program by its own declaration; the group no longer waits for
  the process to report, and does not change when it does.
- A pure front-end program keeps its own tile and name in the manager. The catalogue entry a row
  reads its icon (and remembered position) from was attached only to projects that declare a
  backend, so every interface of a plain page fell through to the "no project" placeholder — a 📄
  where the project's picture belongs — while backend programs looked right. The gate that skips a
  project with no interface is about *creating* a row, not about reading the one that exists.
  A project that declares no backend also no longer wears the process chips (`跟随面板` /
  `未加载`), which it only started to once its entry was attached.

## 0.1.5

### Added

- A project can be deleted from the list, beside its pencil. Deleting a project deletes its folder —
  there is no recycle bin behind it — so the control asks twice, and answering "yes" is deliberately
  hard: after the first press it turns red, says `Confirm?` and counts three seconds down, during
  which it cannot be pressed at all. A double click therefore deletes nothing. If the question is
  answered by moving — choosing another project, closing the panel — or by ten seconds of silence,
  the control puts itself back to a plain bin. The delete itself removes the folder and the settings
  keyed to that id (the backend allowance, whether it stayed resident, where it was last opened), so
  a project created again under the same id starts from nothing. The blank canvas has no such
  control: it is not on disk.

### Changed

- On a phone, a floating window can be dragged to the top of the screen. It is a child of the shell's
  overlay layer, and the shell draws its own mobile header *above* that layer, so the window could
  never pass it however far it was dragged. A phone now portals the window like the other modal
  surfaces, and it starts at a page-level index: above the chrome, below the dialogs this plugin
  draws.
- On a phone, a fullscreen interface keeps its own chrome. The layer is portalled out of the shell's
  overlay layer, and its z-index therefore belongs to the page instead of to that layer — but it kept
  the number it had inside the layer (5). The shell's mobile header raises itself to `z-index: 30`
  above the flow, so the interface's close and minimize buttons ended up underneath the top bar:
  a fullscreen surface that could not be left, and a manager that stayed visible over it. A portalled
  layer now carries the same number a modal does.
- A modal is drawn at the document root now (`react-dom`'s `createPortal`). The shell mounts plugin
  surfaces in its overlay layer, and that layer sits below chrome that other plugins may draw above
  it — DSH's own mobile navigation is one example, at `z-index: 21` over a layer at `20`. A scrim
  inside the layer therefore dimmed the page but not that chrome, and no z-index of ours could
  escape the layer's stacking context. A modal belongs in the same stacking context as the shell, so
  the create sheet is portalled, and so is the phone's fullscreen layer. A host without `react-dom`
  falls back to the old inline behaviour instead of failing.
- A page-level stylesheet that caps `[aria-modal="true"]` boxes is not answered from inside the
  dialog: the plugin declares a modal as the viewport and stops there. If such a rule is present
  (dsh-web-mobile's `max-width: calc(100vw - 32px)` is the one that was hit here), the correction
  belongs in a stylesheet layer that can see the whole page, not in every dialog defending itself
  against rules it cannot see.
- A project's title and id now stay on one line at every width: the name is clipped with an ellipsis
  (it is still recognisable from its beginning) and the id scrolls as a marquee while its row is
  selected. A wrapped id pushed the state chips down and made neighbouring rows look like different
  kinds of thing.
- A project that declares no backend now reads **No backend** in amber, not "Not running" in grey.
  A page with nothing behind it has no process that could ever start, so the old label described a
  state that project can never leave — the one thing the list must not do is imply something is
  broken when there is nothing there. The same correction applies to the session manager's rows.
- The create dialog is drawn in the frame it was designed from: a ruled panel, the folder standing
  on its top rule with a badge for what the directory holds but does not describe yet, one row per
  project carrying its icon, its process id, its process state and the pencil, and the four ways in
  as a 2×2 of glyphs. The blank canvas keeps its row, because a folder with nothing in it still
  has to be a way to start one.
- A project may name its icon in `meta.json`: a file beside the manifest (`"icon": "icon.png"` — a
  project is the folder that gets copied around, so its artwork travels with it), one of the
  shipped names (`notepad`, `camera`, `calculator`), or a character such as an emoji. A file is
  read by the host and carried in the catalogue answer as a data URL, up to 64 KiB and only from
  inside the project folder. A project without one is drawn with a page. The artwork the dialog
  itself draws with travels inside the browser half, so the panel looks the same on a host that
  predates this version.
- The manifest form can set a project's icon: pick an image, and the browser half sends the bytes
  to a route that writes them into the project's own folder as `icon.<ext>` and names the file in
  the manifest. *Remove* takes the declaration away, and takes the image with it when its name is
  the one that route writes. Bounded to 64 KiB and to the types the list can draw; a refusal leaves
  the project exactly as it was.
- The add list is now the only way in: the folder's badge opens it even when a single thing is
  waiting, because choosing one thing is still a choice, and the list is where "this is in the
  folder but is not a project yet" is put into words.
- Opening the menu while the folder holds something unadopted opens the add list with it, once per
  opening. The badge is a small target on a corner, and a reader who never pressed it would believe
  this menu had no way to add a project at all.
- The placement tiles read the chosen project's own `placement`, which until now was written down
  and never read at creation — so a default chosen in the manifest form finally decides where that
  project opens. Once per opening: a place the reader picks by hand is not undone by the list
  refreshing itself.
- The blank canvas's plus is centred in its dashed square. The reader tuned the two declarations
  that do it — `border-box` plus a small padding at the bottom — because a character sits on its
  baseline and centring the line box is not centring the glyph.
- A `meta.json` written with a byte-order mark — what an editor on this platform writes by
  default — parsed as no manifest at all, so a project copied in and edited with Notepad appeared
  neither as a project nor as a candidate. The reader strips the mark.

### Removed

- `background` is no longer offered as a creation target in the dialog. It remains a placement the
  tool accepts and a record still carries — the layer itself is unfinished, and what was wrong was
  offering it in a menu that promises a usable interface. Recorded here on purpose: the next
  reader of this file should know the placement exists, and why it has no button.

## 0.1.4

### Changed

- A project backend gets more room and more calls. One request, and one answer, may now weigh
  4 MiB (was 1 MiB), and the bucket that guards backend calls — shared with rpc reads — runs at
  16 calls a second with a burst of 64 (was 10 a second, burst 40). Two changes of the same
  constant: `APP_MAX_BYTES` covers both ends of a backend call, so raising it raises both.

  The arithmetic this fixes: a document that polls frames through `/app/` was capped at ten
  responses a second, so 1080p at source quality (~82 KiB a frame) could only ever draw ten
  frames a second. At 16 a second with 4 MiB in hand, the same channel carries five to ten
  frames per answer — 80 to 160 frames a second of headroom, which is 30 fps at 1080p with
  room to spare.

### Added

- An action body over 256 KiB is refused with 413 before it spends the action bucket. The model
  only ever sees the first 8000 characters of a payload, so a bigger body bought nothing but a
  `JSON.stringify` of whatever a page chose to send — the carrier reads rpc bodies up to
  `ROWS_BODY_BYTES` for the row layer's sake, and the action op was inheriting that ceiling.

### Fixed

- The refill advanced the bucket's clock all the way to `now`, dropping the part of an interval that
  had not elapsed. Traffic arriving faster than one refill per interval therefore never accrued:
  the bucket stated 16 a second and delivered about ten. It now carries the remainder
  (`at += refill * refillMs`), and a test holds it to that: twenty polls fifty milliseconds apart
  have to earn the sixteen refills a second the bucket advertises (the old code managed twelve).
- A backend answer was measured by decoding a `Buffer` to a UTF-8 string first: bytes that are not
  valid UTF-8 came back as U+FFFD and inflated the count (random binary measured about 1.8×, so
  the real ceiling sat near 2.2 MiB rather than 4), and it copied up to 4 MiB per answer for
  nothing. The measurement is now the byte count itself — `payload.length` for a Buffer, no copy —
  so binary answers get the whole 4 MiB.

### Unchanged on purpose

- `MAX_BODY_BYTES` stays 256 KiB, the model-facing allowance stays 8 actions per 1.5 s, and the
  ticket mint stays on that same bucket: this release only widens what a document may exchange
  with its own backend, never what it may ask of the model.

## 0.1.3

### Added

- A project can ship its own backend: a `server.js` beside the project's `index.html`, run by this
  plugin in the DSH process and called from that project's own documents with `dshHTML.app(path,
  init)` — no model turn, no tokens, no waiting for the assistant. A panel that polls an API, reads
  a file, or keeps a cache in memory no longer has to ask the model for it, and the answer comes
  back as data the page can render directly (`{ ok, status, body, text(), json() }`;
  `dshHTML.appUrl(path, query)` is the same address for a resource the page loads itself). The
  declaration lives in the project's `meta.json` (`"backend": true`, or a path inside the project),
  and the module is kept between calls so a cache or a counter survives; it is dropped after ten
  idle minutes, and editing the file — or anything it requires from the project folder — reloads it
  on the next call, with no cold start and no page refresh. `server.js` is CommonJS for that reason:
  an ES module graph cannot be invalidated, so an `.mjs` backend would only ever reload its entry.
- The reader decides, and only the reader. A declaration is not permission: until **Run this
  project's backend** is ticked where the project is imported or edited, every call answers `403`.
  The allowance is kept in the plugin's settings rather than in the project, so a folder copied from
  anywhere cannot grant itself the right to run code on this machine, and un-ticking the switch
  unloads the backend on the next call instead of on the next restart. Backend code runs in this
  process with this plugin's privileges — it is not a sandbox, and the skills, the manifest form and
  the docs say so where the choice is made.
- The call is bounded in the ways the rest of the carrier is: the route is keyed by the calling
  document's own UI id and checked with its capability token, so a document reaches the backend of
  the project it came from and no other; one call gets `appTimeoutMs` (ten seconds by default, now a
  config value because "too slow" is a property of the panel and not of the plugin); request bodies
  and answers are capped; calls take from the same rate-limit bucket as everything else; and a
  handler that throws or never answers becomes a `500`/`504` answer carrying the reason rather than
  a stalled request. `/health` reports every loaded backend with its call and failure counts, since
  a loaded backend is otherwise invisible.
- A project's backend may declare that it wants to stay loaded: `resident: true` on the module
  export. Without it nothing changes — an idle backend is still dropped after ten minutes — but a
  resident one is never dropped for being idle, which is the difference between "runs while you look
  at it" and "keeps running": a watcher keeps watching, and sending its alert, with the panel closed.
  Because such a backend is by definition one that nothing calls, wanting to stop it can no longer be
  expressed as "the next call will notice", so stopping becomes its own act: `POST
  /templates/backend/stop { slug }` unloads the module (calling its `stop()` hook) **without**
  touching the reader's allowance, and opening the project again loads it again. Turning the
  allowance off, or turning residency off, unloads immediately for the same reason.
- The reader keeps the last word about lifetime, separately from trust: `POST /templates/backend`
  takes a `resident` flag beside `allowed`, stored per project in the plugin's settings
  (`backendResident`), so a declaration is a request and not a decision — the same shape as the
  allowance itself, and for the same reason. Both answers, and whether the module is loaded right
  now, are reported in the catalogue (`backend: { declared, allowed, resident, loaded }`) and in
  `/health` (`resident`, `declaredResident`), because "was it called recently" no longer describes
  the lifetime of a resident backend.

### Changed

- The idle-unload delay is the `backendIdleMs` setting (default ten minutes, clamped to between one
  second and one hour). It is the same rule as before, made visible: how long an idle backend is
  worth holding is a property of the machine, not of the plugin.
- The session's right column is called the right column. It had been described as "a real left/right
  split" and "the widest surface" — in the placement label the create dialog shows and in the places
  the model reads (the `html_ui` tool description, the prompt contract, and `SKILL.md`) — which
  describes an implementation rather than what the reader gets.
- **A fullscreen surface's way out is the float's minimize.** The layer had two controls of its own:
  a worded dismiss and a labelled close, so the same two acts wore a different shape on the one
  surface that covers the whole session view. Both now come from the two style factories every
  window uses (`windowMinimizeButton` / `windowCloseButton`) — the same 22 px size, the same radius,
  the same '—' and '✕', the same words. Only the buttons are shared; the row's own node structure is
  unchanged, because a shared node here once cost the layer its coverage.
- **The manager is one row per program, in two groups.** The conversation's `HTML manager` page lists
  what is alive: backend programs first — their process runs in the host and belongs to no session,
  which is why a program this session never opened can appear — then this session's interfaces, with
  no program in both. The row *is* the program: minimize or maximize its interface, close that
  interface (the button becomes `Restart UI` while the process is still loaded, and asks where to put
  the new one) or `Close session` when there is no process at all, and `Close backend task` to end
  the process itself. The old `Remove` / `Remove all` vocabulary and the separate "backend processes"
  section are gone.
- Every close control asks once, in place. All three ✕ — the right column's, the float's and the
  fullscreen bar's — put their question on the button itself and revert after about three seconds.
  The plain hides keep no confirmation: the fullscreen layer's minimize, a float's minimize and a
  right-column collapse all preserve everything, and friction on a reversible act teaches nothing.
- The drawer no longer ends a backend. That control lives on the manager's row, next to the interface
  the process serves, in one place instead of two; the drawer keeps the pill, the marks and the
  pencil, and says nothing about a control it no longer has.
- The manager rows and the drawer's project rows are laid out for a narrow screen: the manager row is
  three lines (what it is; the process — where the interface is, or `—` when none is open — with its
  backend's marks pushed to the right; then the controls), and a drawer row is two (the choice and
  its pencil, then the running/not-running pill and the marks, right-aligned). What residency means
  lives in a tooltip rather than in a line of small print, which is what had been wrapping rows onto
  a second line.

### Fixed

- **A session can no longer reopen an empty panel by itself.** The column keeps its own layout per
  session — in the reader's browser, not on the server — and that layout remembered this plugin's tab
  after the records that opened it were gone, with `expanded: true` beside it: the session came back
  with the column open on an empty `HTML UI` tab on every load, and neither a restart nor a cleared
  browser cache touched it. Unregistering the tab *type* cannot take such a tab away, and closing it
  once is not enough either: the shell loads a session's saved layout *after* plugins are injected and
  puts the tab straight back, and `tabsIn` is documented to be **empty before that adoption** — which
  is why the first two attempts at this did nothing visible. The tab is now removed through the
  column's own API and re-checked whenever the column's view changes: `openTabs` (published, and
  populated for saved layouts too) and `mounted` are subscribed, `tabsIn`/`openTabs` are read to see
  whether the layout still holds it, and `close(tabId)` takes it out — all feature detected, so a
  column without them keeps its behaviour instead of having its internals guessed at.
- **An expanded column with nothing in it is collapsed.** Removing the stale tab was only half of the
  same report: `expanded` is persisted per session too, and the shell collapses the column only when
  it *cannot* close the tab it is asked to close — so after the tab went, the column still opened by
  itself, empty. When the mounted session's layout holds no tab at all (nobody's, not just ours), and
  `isExpanded()` says the column is standing open, the plugin asks it to collapse
  (`toggleExpanded`, feature detected) instead of leaving the reader with an empty column that keeps
  coming back. A column holding another plugin's tab is left exactly as it is.
- **Revealing a right-column interface is scoped to its own session.** `openTab` acts on the session
  the column is mounted for, so revealing a record that belongs to a *different* session threw
  "no tab type is registered" and could open a column nobody asked for. The reveal is skipped unless
  the record's session is the mounted one.
- **Closing the tab retires the interfaces it held.** The column tells plugins before it removes a
  tab (`registerCloseHandler`), which replaces the guess this plugin used to make from a body
  unmount — the same guess that let a record outlive the tab that held it.
- **Collapsing a right-column interface no longer destroys its document.** The collapsed branch
  returned the control row *instead of* the body, so the `<iframe>` left React's tree, the browser
  dropped the document, and expanding mounted an empty frame that fetched a fresh ticket — every
  character typed into the interface, its scroll position and its whole runtime state gone. The body
  is now always rendered and merely hidden, exactly the way a minimized float and an inactive
  fullscreen layer were already kept.
- **Restarting an interface into the right column actually opens the column.** Rendering and
  revealing were two acts and the restart path only performed the first, so an interface that really
  existed looked like nothing happening. Both now go through `applyTemplateInto`, which renders *and*
  asks the column's tab service to show the result — with retries, because the tab type registers
  asynchronously and the first ask can arrive too early.
- **Editing a project no longer deletes the parts of its manifest the form does not manage.** The
  form is a partial view of `meta.json` — it knows the name, the placement and whether the project's
  backend may run — and saving it rewrote the file from those fields alone. An ordinary edit
  therefore deleted a project's `backend` declaration (leaving a folder whose `server.js` nothing
  ran, with no switch anywhere to turn it back on) and any `store` declaration it had. A save now
  merges onto what is on disk: keys the form never showed survive, and a declaration is only
  rewritten when the reader actually answered about it.
- A floating window no longer opens larger than the screen it is drawn in. The 520×360 default — or
  a `size` the model chose while looking at a desktop — opened wider than a phone's viewport, which
  put the window's own resize handle off the edge: the one control that could have made it smaller
  was the one that could not be touched, and the surface stayed stuck. Geometry is now fitted
  wherever it is set (at creation, on a `resize` message, while dragging, and while resizing), so a
  window can still be moved and resized freely but can never end up bigger than the view it lives
  in. A geometry that already fits comes back untouched, which is every desktop case.
- The manifest form follows the project the reader picks. Opening one project's details with its
  pencil and then choosing a different project left the form on the first one — the selection said
  one thing and the form said another, and the save went to the project the form still held rather
  than the one on screen. Picking a project now moves an open edit form with it; a half-filled
  *adopt* form is deliberately left alone, since that one is about a folder rather than a catalogue
  entry.
- A fullscreen surface covers the whole screen on a phone. It is positioned over the conversation
  column, which is right on a desktop — the sidebar belongs to the reader — but on a narrow viewport
  that measurement pointed at a column inside the shell, and the surface came up 32px short. Narrow
  viewports now cover the viewport itself, in viewport units and with `flexShrink: 0` and a matching
  `minWidth`, because a width alone is only a request while the layer is a flex item in the host's
  layout. The desktop measurement is untouched.

## 0.1.2

### Added

- The plugin's own surfaces have a phone layout. Below `max-width: 640px` the create dialog becomes a
  bottom sheet — scrim, top-only radius, a close control in its header, a footer whose two buttons
  stand a thumb tall — and the composer entry collapses to its mark. Every value that makes a phone
  behave differently now lives in one `MOBILE` object at the top of `client.js`, under a map of the
  places a mobile change can reach (the breakpoint, the entry, the sheet, the three shared row
  buttons, and the two injected stylesheets), so "change the phone layout" is one edit rather than a
  search for literals. Desktop branches keep the value they always had, item by item.
- A phone can scroll a document that does not scroll itself. When a one-finger vertical drag starts
  inside a hosted document, the bridge decides **once** who owns the gesture: the document keeps it if
  it can scroll, and the gesture stops at the document's edge instead of handing the remainder to the
  conversation — one owner for the whole drag, which is what removed the press-instant jitter that
  deciding per event caused. Y only, one dispatch per animation frame, and sampled from screen
  coordinates so a seat that moves under the finger cannot pollute the measurement.
- The frame-wide layer lifts the shell's chrome above an inline document on a phone: the
  scroll-to-bottom button, the sidebar, the right column and the drawer backdrop get a stacking level
  of their own, scoped to the shell's own mobile gate (`max-width: 1023px` **and** a coarse pointer)
  so a desktop layout is untouched.

### Fixed

- The inline height cap is **640px**. It was 560, which made a document taller than a phone screen
  start scrolling inside itself earlier than it needed to; the seat in the transcript and the frame
  that draws the document still ask one function for the number, so they cannot disagree.
- The create sheet's controls keep the size this plugin gives them. A mobile-polish plugin installed
  alongside (`dsh-web-mobile`) holds every text field on the page at 16px with `!important` on iOS so
  Safari cannot focus-zoom, and leaves `select` out on purpose — which left this dialog with 16px
  text inputs beside 12px selects. An inline style cannot win against `!important`, so the sheet's two
  sizes are restated from a second injected stylesheet, scoped to the dialog's own id: between two
  `!important` declarations specificity decides, and an id beats any number of attribute selectors.
  Nothing outside the dialog is touched.
- The manifest form's Cancel is a phone control too. It kept the 22px desktop button beside a 34px
  confirm in the same footer row; both now come from `MOBILE`, as does the gap between them.

## 0.1.1

### Added

- Slot rows: the bulk half of a slot. A slot *value* is inlined into the document, which is what
  makes `dshHTML.store.get` synchronous — and also why it has to stay small (192 KiB), so a
  notebook ran out of room. `dshHTML.store.rows` adds records addressed by key, kept in one
  SQLite file per slot (`$DSH_HOME/htmlui/store/<name>.db`, through `node:sqlite`, which ships
  with Node — still no dependency, and the package's engine floor already guarantees it):
  `keys()` pages metadata (key, title, size, time) so a list is drawn without fetching any body,
  `get()` / `set()` / `remove()` move one record at a time so a large collection never rewrites
  itself, and `search()` scans keys, titles, and text — a `LIKE` scan rather than FTS5, because
  the trigram tokenizer cannot answer a two-character Chinese query, which was measured before it
  was written. A row may be 16 MiB, and the number of rows and of slots is no longer limited. No
  SQL text crosses the bridge: keys and values are bound parameters against host-written
  statements, so a document cannot reach anything outside its own slot (a raw-SQL channel would
  have had to block `ATTACH`, which `node:sqlite` does not expose a lever for). Row change events
  carry the key rather than the body, and row reads have their own, wider rate limit. `/health`
  now reports each slot's kind, row count, and bytes.
- The shared store: named slots a document can keep data in when the data has to outlive the
  panel. `dshHTML.state` is keyed by the interface — closing the panel makes its value
  unreachable — and the sandbox has no `localStorage`, so a notebook had no honest place to put
  its pages. A document declares the names it uses
  (`<meta name="dsh-htmlui" content="store=notes">`), reads them synchronously (the values are
  inlined with the document, so the first frame can already paint them), writes them with
  `dshHTML.store.set(...)`, and hears about another panel's write over the existing SSE stream
  (`dshHTML.store.on(...)`, which carries the new value so no second request is needed). The
  declaration is also the permission model: an interface may touch exactly the slots it named.
  A slot value lives in `$DSH_HOME/htmlui/store/<name>.json`, eight names per document, and
  nothing but an explicit `store.remove(name)` — or deleting the file by hand — ever removes it.

### Fixed

- `/health` reports a slot's kind from the files that exist. The layers were merged into one entry
  in directory-read order, so a slot whose value layer had been deleted still called itself `both`
  instead of `rows`; the probe now decides from presence, not order.
- `css` and `js` are merged whatever the source, and a dropped argument is reported. Both were
  only merged for `html` and `path`, so a `template` render silently ignored them: the caller saw
  `status=ok`, assumed its script was in the document, and spent turns on why nothing ran. The
  merge is uniform now, and the result names what happened — `merged=css,js`, and `ignored=…` plus
  a hint when a call passed more than one source (`template` > `path` > `html`) or `variables`
  without a template. A file- or template-backed document keeps its old latitude for inline
  supplements: only the composed-document cap applies, not the inline-fragment cap.

## 0.1.0

### Added

- A template drawer in the composer (`⟨/⟩ 模板`): it lists the catalogue, applies
  a template straight into the session with no model round trip, and offers to
  hand the instruction to the model instead. Two page-facing routes back it
  (`POST /templates`, `POST /templates/render`), guarded by the same loopback
  origin policy as the rest of the carrier, and a surface created that way is an
  ordinary record the model can list, update, and close.
- `test/schema.test.mjs`: the declared schemas are checked with the harness's own
  validators (`assertObjectJsonSchema`, `validateJsonSchemaValue`) whenever a
  harness package is reachable, so a keyword outside the supported subset — which
  fails activation in a way a fake-context test cannot see — is caught here. It
  also asserts that a real tool result satisfies the declared output schema, and
  that the schema is not vacuous.
- `html_ui op=list` reports every interface of a session instead of the first
  twelve, so each id stays reachable for a follow-up `close`; a truncated list
  says so. Retiring a surface now drops its collapsed flag too.
- `test/packed.test.mjs`: the published artifact is now tested as an artifact.
  The suite runs `npm pack`, extracts the tarball, and activates the host half
  from that extraction — the bridge asset, the starter template, `/health`, and
  both tools all have to work from the shipped files. This is the failure a
  missing `files` entry causes: the repository works and the published package
  does not. It skips, loudly, where the environment cannot pack or extract.
- A document can declare its own placement, size, and title, which is what makes
  a template carry its home with it:
  `<meta name="dsh-htmlui" content="placement=dock-top; size=520x360; title=Orders">`
  or `data-dsh-htmlui-placement` / `-size` / `-title` on the root element. The
  tool argument wins over the declaration, the declaration wins over the `inline`
  default, an unusable value is ignored, and an update whose document declares
  nothing keeps the placement the record already has. The shipped template
  demonstrates it.
- `test/robustness.test.mjs` plus `test/harness.mjs`: the host half is now fed
  what a broken document, a hostile page, or a clumsy model would send —
  malformed bodies, object ids, traversal-shaped names and paths, over-cap
  payloads, prototype-polluting keys, nonsense sizes, and a socket that stops
  accepting writes. The contract is asserted rather than assumed: a status
  instead of a throw, `ok: false` instead of a throw, a dead stream released,
  and nothing written outside the data root.
- Every carrier request now runs inside one containment boundary, so a bug in
  this route owner cannot throw into the web server or leave a request
  unanswered; `readOwnedUi` reports an unusable id as unknown instead of letting
  the store's validation steer control flow through an exception.
- `docs/COMPATIBILITY.md`, and the peer range widened to admit the 0.2
  pre-release lines. Each pre-release line needs its own branch because semver
  only admits a pre-release when a comparator names that same
  major.minor.patch, so `>=0.1.7-0` alone silently refused `0.2.0-rc.*`. The
  contracts this plugin uses were checked against `0.2.0-rc.2` by reading its
  published declarations; `@deepseek-ai/dsh-client-ui-sidebar-right`, which the
  code already registered into, is now declared as a peer too.
- A `reasoning` stream event. The host maps the model's stream by chunk tag
  instead of by "has a text field", so thinking no longer rides the `assistant`
  event, and a tool call in flight arrives as `{ type: 'tool', name }`.
- `docs/VERIFY.md`: the live acceptance checklist — which generation is running,
  what each of the eight placements should look like, how the round trip to the
  model shows up, and a triage table from symptom to check. The documentation
  contract asserts that it covers every placement, and the release guide points
  at it as a precondition.
- `docs/marketplace-pr.md`: the prepared pull request body, stating what the
  plugin adds, what it deliberately does not do (no install scripts, no
  dependencies, no third-party egress), and the security posture a reviewer
  should check.
- Host half: the `html_ui` tool (`render` / `update` / `close` / `list`) and the
  `html_ui_template` tool (`save` / `list` / `show` / `remove`), storage under
  `$DSH_HOME/htmlui`, and an HTTP carrier with document tickets, composed
  documents, a POST action channel, and an SSE event stream.
- Browser half: sandboxed iframes rendered inline in the transcript, docked above
  and below the composer, floating, as a click-through background layer, in
  fullscreen with a switch back to chat, and as a resident panel.
- Bridge: `window.dshHTML` with `send`, `state`, `resize`, `close`, and
  `on('assistant' | 'session' | 'action' | 'ui' | 'theme' | 'ready')`.
- Capability tokens per document, a loopback-only origin policy, POST-only
  mutating routes, a per-document rate limit, and a document CSP.
- Model-facing `SKILL.md`, a shipped `starter` template, bilingual READMEs, and
  the host-half assertions.

### Fixed

- Reasoning no longer arrives as assistant text. `StreamChunk` is a tagged union
  in which `text-delta` and `reasoning-delta` both carry `text`, so the previous
  mapping leaked the model's thinking into the answer an interface displayed; the
  chunk tag decides the event now.
- A fragment is served in standards mode. A document authored as inline `html`
  declares no doctype, and a document without one is parsed in quirks mode, where
  the box model differs from what any modern stylesheet assumes. The composed
  document adds one when the author wrote none, and never rewrites what is stored.
- The wheel still reaches the conversation through a hosted `inline` document. Hosting moved the
  frame out of the transcript, so the browser's own scroll chaining — which used to carry a wheel
  the document could not use up to the conversation — had nowhere to go, and a wheel over a
  document with nothing to scroll did nothing. The bridge now forwards exactly what the document
  could not use: the decision is made synchronously on a passive listener (a scrollable ancestor
  of the pointer with room in that direction keeps the wheel), the host scrolls the transcript by
  the same delta, and past the end of the transcript the delta carries on to the page. Line- and
  page-mode deltas are converted to pixels, and a pinch gesture is left alone.
- A hosted `inline` document can no longer paint over the input box. The composer is drawn
  *over* the transcript, so the scroll container's own rectangle reaches under it, and clipping a
  document to that rectangle let it cover the input box once the conversation was scrolled down.
  The band a hosted document is clipped to now ends where the composer begins, measured from the
  plugin's own seat inside that block (the column's edges were already measured the same way).
- An `inline` interface now survives a Session switch, and a turn scrolling out of the
  virtualized transcript, the way the other forms do. Its document is *hosted* by the
  frame-wide overlay — clipped to the transcript's own viewport and placed over a seat the
  transcript keeps at exactly the document's height — instead of being a child of the turn
  that attached it. A child frame is destroyed the moment the product rebuilds the
  transcript (a Session switch, or the virtualized window moving past its turn), which is
  why the interface came back empty; a hosted frame is hidden in those moments and never
  unmounted, so its runtime state is still there on the way back. Hosting starts when the
  seat is first on screen, so a page load still builds only the documents of the turns
  actually rendered, and the seat reserves the height the document reports, so the
  conversation around it does not move when it loads.
- A `float`, `background` or `fullscreen` interface survives a Session switch. The overlay
  seat rendered the viewed Session's records alone, so switching away unmounted that
  session's windows and switching back reloaded every document from scratch — the same loss
  the minimize/restore path had already been fixed for, one level up. The seat now keeps
  every session's overlay surfaces mounted and merely hides the groups that are not on
  screen (`display: none`), so a window comes back exactly as it was left.
- An `inline` interface stays where it was put. The turn tail elected a "newest
  tail" while rendering, so every tail adopted whatever the session held and drew
  another copy of it at the bottom of the conversation: a template applied from
  the drawer was rebuilt — and its document reloaded — at the instant every later
  answer ended. A tail now draws exactly what belongs to its own turn: the
  interfaces a render call *in that turn* made, read from the tool result's
  presentation meta on the `tool-call` node's `tool-result` block (the result
  text is the human-readable ack, and a `list`/`update`/`close` that merely names
  an id must not claim it), plus the ones the reader applied while the
  conversation stood there, for a template that no call made. Nothing is elected
  while rendering, so one interface is drawn by one tail and it scrolls up with
  the transcript like anything else in it.
- A `dock-right` interface always has a seat. The tab *type* registering was
  treated as "the column works", but opening the tab needs the controller too, and
  the composer dock stopped claiming `dock-right` as soon as the type registered —
  so between those two moments the interface rendered nowhere. Readiness now needs
  both halves, the reveal effect retries when the controller binds, and the
  fallback holds until then.
- A theme switch no longer reloads every open document. The ticket URL carried the
  theme, so changing it changed `src`, which reloaded the frame and discarded
  everything the interface held in memory (form input, scroll, a chart's own
  state); the theme already travels over the init and theme messages. A failed
  ticket is also recoverable now, instead of leaving the surface broken until a
  page reload.
- The dock resize handle resizes. The wrapper was constrained with `maxHeight`
  while the frame asked for `height: 100%`, and a percentage against an indefinite
  height resolves to `auto`, so dragging only clipped. It sets a concrete height,
  responds to the arrow keys, and is a labelled `separator` for assistive tech,
  as are the glyph-only buttons; the fullscreen layer is `aria-modal` and Escape
  leaves it. (A hook placed after an early return was moved back above it.)
- The peer range caps every branch. `>=0.1.7-0` had no upper comparator, so a
  future `0.3.0` or `1.0.0` satisfied it — the opposite of what
  `docs/COMPATIBILITY.md` describes. Each line now carries its own ceiling, and
  the package test fails if one loses it.
- A resize no longer rewrites the document. `op=resize` persisted through the
  whole-document write, so a frame could re-serialize a megabyte document per
  request; it now skips an unchanged size entirely, spends the same bucket as an
  action, and writes metadata only. The shared body cap came down from 2 MiB to
  256 KiB, above the largest legitimate payload.
- The document cap applies to what is stored, not only to what was read:
  `path` at the limit plus a large inline `css`/`js` used to exceed it silently.
- An existing `secret` is never rewritten. Treating an unexpected shape as
  "missing" rotated the key and silently invalidated the capability of every open
  interface.
- Atomic writes use a unique temp suffix, so two writers can no longer collide on
  the same temporary path.
- The page-facing list route requires a session. A caller supplying none received
  every session's records; the model's cross-session view is its own tool. Ticket
  minting is rate limited per document.
- The README states what the loopback boundary does and does not cover, including
  that a local process without an `Origin` is trusted by construction — the
  carrier bounds it instead of pretending to authenticate it.
- Document text routes through the Client locale service (`ctx.get("locale")`,
  the documented optional access) with English literals as the fallback, so the
  surfaces are bilingual instead of hardcoded, and a deployment without the
  service still reads correctly. The bridge applies the theme from the URL at
  startup, so a missed init handshake no longer leaves a frame in the wrong theme.
- The document CSP lets the injected bridge load. A sandboxed frame without
  `allow-same-origin` has an opaque origin, and an opaque origin matches no URL,
  so `script-src` without this host blocked `assets/bridge.js` outright:
  `window.dshHTML` would not have existed in any document, so every interface
  would have failed on its first use while still rendering normally. Every
  same-origin allowance now names this request's host — including
  `frame-ancestors`, where `'self'` could make the frame refuse to display.
- The READMEs no longer claim the browser receives a document through the tool
  result's presentation projection. It carries the record only; the document
  itself is loaded from the carrier's ticket route.
- A capability token no longer appears in any durable projection. The tool
  result, its presentation projection, the `/ui/list` response, and the record on
  disk all carry a token-free address now; the ticket route is the single place
  the token is handed out, and a token-free address cannot be loaded at all.
- `window.dshHTML.send()` now includes the `op` the host dispatches on. Without
  it every interaction an interface sent was refused as an unsupported
  operation — the model round trip was broken end to end, and only a test of the
  bridge itself could see it.
- `dshHTML.on('ready', …)` fires for a listener registered after the bridge ran,
  which is every listener: the document's own script always loads after it.
- `html_ui op=update` actually refreshes the interface. The document URL now
  carries the revision, so the frame's `src` changes and the browser reloads it;
  before, React kept the same `src` and the surface showed the previous document
  until a manual refresh — which defeated "update in place".
- A tool card whose revision has been superseded stops rendering the document and
  shows a compact line instead, so an update no longer leaves two live copies of
  one interface in the transcript.
- A background surface passes its dismiss handler, so a document that closes
  itself is removed from the page too.
- "Switch back to chat" in fullscreen mode actually switches back. The layer
  re-selected the same record on the next render, so the button appeared to do
  nothing; a dismissal is now remembered, while a newly attached interface still
  opens by itself.
- Republishing an identical record no longer notifies subscribers. A component
  effect that republishes its own projection could otherwise re-render itself
  forever.
- The dock's height handle captures the pointer, so the drag keeps tracking once
  the cursor leaves the six-pixel strip.
- A background placement no longer draws the host chrome row: the layer is
  click-through, so a header there was decorative and misleading.
- A session converges on the host's answer: an interface closed from another page
  or by the model disappears here instead of being rendered until a reload.
- `dock-bottom` really sits below the composer card. Both vertical placements
  used to render in the same seat above the input, which made the documented
  split untrue; the bottom placement now uses the seat under the composer, and a
  test asserts the two seats never claim the same record.
- The tool-result presentation projection now always returns lossless JSON. A
  projection that carried an unset optional field, or that returned `undefined`
  for `list` and `close`, was rejected by the tool registry
  (`output.presentationMeta returned non-lossless JSON`), which failed the whole
  tool call even though the document had already been stored.

### Added

- `test/doc-contract.test.mjs`: the three audiences of this plugin's interface —
  the model (SKILL.md and the prompt contract), the user (both READMEs), and
  every authored document (the bridge API) — are checked against the code, so a
  placement, an operation, or a bridge member can no longer drift out of the
  documentation that teaches it.
- The template shipped with the package is covered: it lists, reports its real
  size, renders with substituted variables, and arrives with the bridge injected
  and no placeholder left behind.
- `test/package.test.mjs`: the release checks are now automated — the manifest
  the loader and the marketplace read, the files the package promises, the
  entries the loader resolves by itself, the two import rules, the version stated
  in four places, the skill's frontmatter, the prepared marketplace entry, and a
  scan that refuses any machine-specific path or address in the repository.
- `test/render-smoke.test.mjs`: every browser-half component is executed for
  each of its branches against a stub hook runtime and its element tree is
  walked, so the render path has executable coverage for the first time. It is a
  shallow render — branches, copy, and structure, not React scheduling or layout.
- `test/bridge.test.mjs`: the injected document bridge now has executable tests
  (surface, action posting, state, resize/close, ready replay, streaming, theme
  handshake, unconfigured failure), run by `npm test` and CI.
- `allowedOrigins` row config: a deliberately exposed deployment (a LAN address,
  `webServer.host: 0.0.0.0`, a reverse proxy) can trust its own browser origin
  instead of being refused wholesale by the loopback-only default. The default
  posture is unchanged, an unusable entry is ignored, and `/health` reports the
  active trust posture.
- A hand-written `templates/<name>.html` file in the data root is a usable
  template: no manifest, no subdirectory, addressable as `template: "<name>"`.
  A managed template of the same name takes precedence, and removing it uncovers
  the file. This is the "reuse your own document later" path that needs no model
  round trip to set up.
- The SSE carrier is covered end to end: a stream's hello frame, forwarded model
  text, session events, interface lifecycle frames, per-session isolation, and
  the hub releasing a closed stream.
- Mutating tool paths are scoped to the calling session: another session can no
  longer rewrite, remove, or freeze an interface by guessing its id.
- Attaching or freezing a document by path accepts only `.html`, `.htm`, or
  `.xhtml` files.
- `docs/PUBLISHING.md` and `docs/awesome-dsh-plugin.yml` prepare the release and
  the marketplace submission.
- `dock-right` now uses the session's right column: the plugin registers a
  `dsh-htmlui-panel` tab type, reveals it when a right-placed interface appears,
  and drops back to the composer dock when that column exposes no tab service.
- `GET /plugins/@mostkia/dsh-htmlui/health` reports the running plugin version,
  the supported placements, and interface/template/stream counts, so an operator
  can confirm which generation a live host is running without reading logs. It
  never discloses the storage path.
- The browser half prints `[dsh-htmlui] client active (<version>)`, so the loaded
  module generation is visible in the page console.
- `test/client-half.test.mjs`: the browser half now has executable tests (module
  contract, slot registrations, frame sandbox, placement parsing, record store,
  viewed-session resolution).
- GitHub Actions CI runs both suites on Ubuntu and Windows across Node 22 and 24.
