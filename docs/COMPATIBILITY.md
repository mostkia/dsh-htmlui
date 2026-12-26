# Compatibility

What this plugin depends on, which harness versions were checked, and how the
peer range is maintained.

## The surface it uses

The plugin calls documented services and registers into documented slots. It
imports no harness package at runtime, so every dependency below is a *contract*
dependency, checked at build-and-review time rather than linked at load time.

| Direction | Dependency | Used for |
|---|---|---|
| Host | `dsh-host-webserver` | `ctx.webServer.register({ kind, path, handler, auth })` — the HTTP carrier; the `auth` selector keeps shell routes Peer-required |
| Host | `dsh-tools` | `ctx.tools.register(definition)`, `output.presentationMeta` |
| Host | `dsh-api-session-controller` | `ctx.sessionController.prompt({ requestId, sessionId, mode, content })` |
| Host | `dsh-system-prompt` | `ctx.systemPrompt.section({ name, order, text })` |
| Host | `dsh-agent` | the `agent/assistant-stream` event |
| Host | `dsh-session` | the `session/event` event |
| Client | `dsh-client-ui-tool` | the `tool.call.toolview` slot, keyed by tool name |
| Client | `dsh-client-ui-conversation` | `conversation.input.dock`, `conversation.input.right` |
| Client | `dsh-client-ui-layout` | `shell.overlay` |
| Client | `dsh-client-ui-sidebar-right` | `sidebar.right.pane.tab`, and the `sidebarRightTabs` / `sidebarRight` services |
| Client | react | the component runtime the loader provides |

## Verified against 0.3.0-rc.2

Checked against the installed 0.3.0-rc.2 packages and the live Client Slot and
service inspection:

- `tool.call.toolview`, `conversation.input.dock`, `conversation.input.right`,
  `shell.overlay`, `conversation.view`, `conversation.chat.turnTail`, and
  `sidebar.right.pane.tab` all exist, with the kinds, scopes, and registration
  fields this plugin uses.
- `ctx.sidebarRightTabs.register({ id, kind, multiple?, title, … })` is still
  present, including `multiple`, `keepMounted`, and the close-handler API; the
  two services are still provided as `sidebarRightTabs` and `sidebarRight`.
- `WebRoute` still accepts `kind`, `path`, and `handler`, and now also has
  `auth: WebAuthenticationRule`, defaulting to `required`. The plugin supplies
  a selector: capability-token routes are `anonymous` and protected by the
  plugin's own token check; shell management routes stay `required`.
- `output.presentationMeta?(args, value): JsonValue` is unchanged. Both tool
  parameter schemas and output schemas validate against the installed
  `@deepseek-ai/dsh-tools` 0.3.0-rc.2 validators.
- `sessionController.prompt(request, signal)` is still
  `{ requestId, sessionId, mode: 'queue' | 'steer', content, clientTimeZone? }`,
  which is the exact shape this plugin sends.
- `systemPrompt.section(section: PromptSection)` (with `section` order
  `STRUCTURED_OUTPUT` still available) and the `agent/assistant-stream` /
  `session/event` event signatures are still present.
- `AssistantStreamFrame` still carries `{ type: 'chunk', chunk: StreamChunk }`,
  and `StreamChunk` is still the tagged union that this plugin maps from
  (`text-delta`, `reasoning-delta`, `tool-call-delta`, …).

The current DSH client runtime is React 19. The plugin's browser half uses the
ordinary `React.createElement` and hook APIs it already used under React 18,
and `react-dom` is still a shared baseline module.

**What this does not prove:** the checks above are declaration, schema, and
source-level checks, not a live browser run. Walk [VERIFY.md](VERIFY.md) on the
target DSH build before treating a particular deployment as accepted.

## Supported DSH line

Starting with 0.1.8, the plugin is declared for DSH `^0.3.0-rc.2`: 0.3.0-rc.2
and later 0.3.x releases. It no longer claims compatibility with DSH lines
before 0.3.0; release 0.1.7 is the last one that does.

The manifest states the line in `engines.dsh`:

```json
"engines": { "dsh": "^0.3.0-rc.2" }
```

When `engines.dsh` is present it alone decides compatibility. The DSH
`peerDependencies` mirror the same range so a reader of the manifest sees one
answer. The exact pre-release lower bound is deliberate: npm's semver rule only
admits a pre-release when a comparator names the same major.minor.patch with a
pre-release tag, so `^0.3.0` would refuse the current `0.3.0-rc.2`.

Maintenance, when a new pre-release line appears upstream:

1. Fetch the installed packages and re-run the checks above.
2. Update `engines.dsh` and the DSH peer ranges together.
3. `node test/package.test.mjs` fails when the range and the manifest drift
   apart, so this cannot rot silently.

## Re-running the check

```sh
cache=$(mktemp -d)
for p in dsh-host-webserver dsh-tools dsh-api-session-controller \
         dsh-system-prompt dsh-agent dsh-session dsh-llm \
         dsh-client-ui-tool dsh-client-ui-conversation dsh-client-ui-layout \
         dsh-client-ui-sidebar-right; do
  npm pack "@deepseek-ai/$p@0.3.0-rc.2" --pack-destination "$cache"
done
# then grep the extracted lib/types trees for the names in the table above
```
