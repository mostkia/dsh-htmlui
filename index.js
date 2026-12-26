/**
 * @mostkia/dsh-htmlui — host half.
 *
 * The plugin lets the model author HTML/CSS/JS and hang it on the conversation:
 * inline in the transcript, docked beside or below the composer, floating over
 * the frame, or taking the whole session view. The browser half renders each
 * document in a sandboxed iframe; this half owns storage, the model tools, and
 * the HTTP carrier the document talks to.
 *
 * Carrier (all routes live under `/plugins/@mostkia/dsh-htmlui`):
 *   POST /ui/ticket      web page -> short-lived document URL (loopback origin only)
 *   POST /ui/list        session -> UI records, so a reloaded page rebuilds its layout
 *   POST /templates      the template catalogue, for the page's drawer
 *   POST /templates/render  apply one template to a session, with no model round trip
 *   GET  /ui/<id>        the composed HTML document (sandboxed iframe target, token in query)
 *   GET  /assets/bridge.js  the injected bridge script
 *   POST /rpc            document -> plugin: action / state / resize / close  (token)
 *   GET  /events         document <- plugin: SSE stream for the owning session (token)
 *
 * Zero runtime harness imports, deliberately: an external plugin's node half must
 * not depend on the harness module graph at runtime. Services are reached through
 * `ctx.inject` + `ctx.get`, and every path derives from `$DSH_HOME` or the OS home
 * directory, so nothing here is machine specific.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * SQLite, for the row layer of a slot.
 *
 * `node:sqlite` ships with Node — no dependency, no install script — and the package's engine
 * floor (`^22.19.0 || >=24.0.0`) is above the 22.13 that made it flag-free, so importing it
 * outright would be honest. It is loaded through `createRequire` anyway, so a runtime outside
 * that floor loses the row layer and keeps everything else instead of failing to activate.
 */
const nodeRequire = createRequire(import.meta.url);
let DatabaseSync;
try {
  ({ DatabaseSync } = nodeRequire('node:sqlite'));
} catch {
  DatabaseSync = undefined;
}

export const name = 'dsh-htmlui';

/** Package name doubles as the route prefix and the client module id. */
const PKG = '@mostkia/dsh-htmlui';
const ROUTE_PREFIX = `/plugins/${PKG}`;
const BRIDGE_FILE = 'bridge.js';
const PLUGIN_VERSION = '0.1.9';

/**
 * The origin a Desktop page runs on.
 *
 * The browser page names the loopback host and reaches this carrier directly; Desktop keeps its
 * own `dsh-app://app` origin in the page and in every relative URL, and only *forwards* the
 * request to the local host. A document served to that page is therefore framed by, and injects
 * its bridge from, an origin the policy has to name explicitly — `host` alone would refuse both,
 * which is a blank panel.
 */
const DESKTOP_APP_ORIGIN = 'dsh-app://app';

/**
 * The DSH WebServer admission policy for this plugin's route tree.
 *
 * DSH 0.3.0-rc.2 defaults every named route to `required`: the request must
 * carry a live Peer before the route handler runs. The shell page does carry
 * one, but a document lives in a sandboxed iframe whose bridge requests
 * deliberately omit cookies. Those requests prove themselves with the
 * plugin's capability token instead, so only the token-protected document
 * routes and the static bridge asset opt into anonymous admission here.
 * Every shell page route — tickets, lists, templates, the manager stream and
 * health — keeps the server's Peer requirement.
 */
function carrierAuth(request) {
  const path = request?.url?.pathname ?? '';
  if (!path.startsWith(ROUTE_PREFIX)) return 'required';
  const rest = path.slice(ROUTE_PREFIX.length);
  const tokenProtected =
    rest === '/rpc' ||
    rest === '/events' ||
    rest === `/assets/${BRIDGE_FILE}` ||
    rest.startsWith('/files/') ||
    rest.startsWith('/app/') ||
    (rest.startsWith('/ui/') && rest !== '/ui/ticket' && rest !== '/ui/list');
  return tokenProtected ? 'anonymous' : 'required';
}

/**
 * Placements this plugin offers.
 *
 * `dock-top`, `dock-bottom` and `panel` were removed after a live acceptance pass:
 * a surface that only squeezes the session view reads as a window parked inside the
 * conversation, and the session's right column is where that content belongs. What
 * remains is one docked form (`dock-right`), one in-flow form (`inline`), and three
 * overlays.
 */
const PLACEMENTS = [
  'inline',
  'dock-right',
  'float',
  'background',
  'fullscreen',
];

const DEFAULT_MAX_INLINE_BYTES = 16 * 1024;
const MAX_DOCUMENT_BYTES = 1024 * 1024;
const MAX_UI_PER_SESSION = 24;
const MAX_TEMPLATES = 200;
const MAX_STATE_BYTES = 64 * 1024;
/**
 * One slot *value* of the shared store, and how much it may hold.
 *
 * The value layer is the small, synchronous half of a slot: its content travels inside the
 * document (so `dshHTML.store.get` needs no round trip), which is exactly why it is capped —
 * whatever it holds is inlined into every load of that page. Bulk data belongs in the row layer
 * below, which is fetched on demand and has no such ceiling. This cap also sits under
 * `MAX_BODY_BYTES` on purpose: a full value has to fit in one request body, JSON escaping and
 * all, or the largest legal value could never be written.
 */
const MAX_SLOT_BYTES = 192 * 1024;
/**
 * The row layer of a slot: many rows addressed by key, in one SQLite file per slot.
 *
 * A row does not travel inside the document — it is fetched when it is wanted — so it is not
 * capped by what a page can inline the way a slot *value* is. The only bound left is the request
 * body that carries one write, and it is deliberately far above a note: 16 MiB for the row,
 * 20 MiB for the body that carries it.
 */
const MAX_ROW_BYTES = 16 * 1024 * 1024;
const ROWS_BODY_BYTES = 20 * 1024 * 1024;
/** Rows per page, and per search answer. A page is a list the reader scrolls, not a dump. */
const ROWS_PAGE_MAX = 500;
const ROW_SEARCH_MAX = 200;
const ROW_KEY_MAX = 200;
const ROW_TITLE_MAX = 200;
const ROW_TEXT_MAX = 200;
/** How many slots one interface may declare. */
const MAX_SLOTS_PER_UI = 8;
const SLOT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// Every carrier route shares this cap. State is the largest legitimate payload
// (MAX_STATE_BYTES); anything above this is a body nobody asked for.
const MAX_BODY_BYTES = 256 * 1024;
/**
 * What one action may hand the model. The model only ever sees the first 8000 characters of the
 * payload, so a bigger body buys nothing and costs a full `JSON.stringify` of whatever arrived
 * (the carrier reads rpc bodies up to ROWS_BODY_BYTES for the row layer's sake). Rejected before
 * the action bucket is spent, so a refused body cannot eat the allowance for a real click.
 */
const MAX_ACTION_BYTES = 256 * 1024;
const SSE_HEARTBEAT_MS = 15_000;
/**
 * Writes: a burst, then one every 1.5 s. Reads — and a project backend's own calls, which share
 * this bucket — run at 16/s with a burst of 64: frames and quotes arrive in batches, and the
 * document that needs them is not talking to the model while it does.
 */
const ACTION_BUCKET = { capacity: 8, refillMs: 1_500 };
const READ_BUCKET = { capacity: 64, refillMs: 62.5 };

/**
 * A project's own backend: server-side code that lives in the project's directory.
 *
 * A document may only reach the backend of the project it came from, and only while the reader
 * has allowed that project to run backend code on this machine — the project declares one in its
 * manifest, the reader grants it, and neither alone is enough. The backend runs in this process:
 * see `createBackends` for what that means and why it is stated plainly everywhere it appears.
 */
const APP_PREFIX = `${ROUTE_PREFIX}/app/`;
/** The file a backend is read from when the manifest only says `true`. */
const APP_DEFAULT_FILE = 'server.js';
/** How long one backend call may run before this route answers on its behalf. */
const APP_TIMEOUT_MS = 10_000;
/** What one backend call may send, and what its answer may weigh. */
const APP_MAX_BYTES = 4 * 1024 * 1024;
/** How long a project's backend stays loaded after its last call. */
const APP_IDLE_MS = 10 * 60_000;
/** The headers a backend is shown: never the document's capability token, never a cookie. */
const APP_VISIBLE_HEADERS = ['accept', 'accept-language', 'content-type', 'user-agent'];

const UI_ID_RE = /^ui-[0-9a-f]{8,32}$/;
const TEMPLATE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SESSION_ID_MAX = 200;

const DEFAULT_ACTION_PROMPT = [
  'The user just interacted with the HTML UI above.',
  'Continue from that interaction: update the interface (html_ui op=update or op=render) or answer the user.',
].join(' ');

// ---------------------------------------------------------------- small utils

function expandHome(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2));
  return value;
}

function ensureDir(path) {
  mkdirSync(path, { recursive: true });
  return path;
}

function readJson(path, fallback) {
  try {
    // A byte-order mark is what an editor on this platform writes by default, and `JSON.parse`
    // refuses it — the file then reads as "no manifest at all", so a project that was copied in
    // with Notepad simply never appeared. Stripping it is the whole difference.
    const text = readFileSync(path, 'utf8').replace(/^\uFEFF/u, '');
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** The image types a project icon may be, and the largest one worth carrying in a list answer. */
const ICON_TYPES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
]);
const ICON_MAX_BYTES = 64 * 1024;

/**
 * A project's own icon, as a data URL.
 *
 * `icon` in `meta.json` may name a file beside it: a project is the folder that gets copied
 * around, so its artwork travels with it. The catalogue answer carries the bytes, because the
 * browser half cannot read into a project folder itself. A path that leaves the folder, a file
 * that is too large, or a type that is not an image is simply not used — the dialog then draws its
 * own default, which is better than a broken image.
 *
 * A name without an extension is not a file at all: it is one of the icons the plugin ships
 * (`notepad`, `camera`, `calculator`), which the browser half resolves from its own table.
 */
function iconSourceFor(projectDir, meta) {
  const icon = meta !== null && typeof meta === 'object' ? meta.icon : undefined;
  if (typeof icon !== 'string' || icon.length === 0) return {};
  if (!/\.(png|jpe?g|gif|webp|svg)$/iu.test(icon)) return {};
  const base = resolve(projectDir);
  const resolved = resolve(base, icon);
  if (resolved !== base && !resolved.startsWith(`${base}${sep}`)) return {};
  try {
    const stat = statSync(resolved);
    if (stat.isFile() !== true || stat.size > ICON_MAX_BYTES) return {};
    const type = ICON_TYPES.get(extname(resolved).toLowerCase());
    if (type === undefined) return {};
    return { iconSrc: `data:${type};base64,${readFileSync(resolved).toString('base64')}` };
  } catch {
    return {};
  }
}

let tempCounter = 0;

/** A temp name no other writer in this process, or another process, can take. */
function tempPathFor(path) {
  tempCounter = (tempCounter + 1) % 1_000_000;
  return `${path}.${process.pid}.${Date.now()}.${tempCounter}.tmp`;
}

function writeJsonAtomic(path, value) {
  ensureDir(dirname(path));
  const tmp = tempPathFor(path);
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

function writeTextAtomic(path, text) {
  ensureDir(dirname(path));
  const tmp = tempPathFor(path);
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, path);
}

function readTextCapped(path, limit) {
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error('not a file');
  if (stat.size > limit) throw new Error(`file is larger than ${limit} bytes`);
  return readFileSync(path, 'utf8');
}

function clampInt(value, min, max, fallback) {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function byteLength(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8');
}

/**
 * Drop `undefined` members so a projection stays lossless JSON.
 * The tool registry rejects a presentation projection that carries any
 * non-serializable member, and an optional field that was not set is exactly that.
 */
function lossless(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const out = {};
  for (const [key, member] of Object.entries(value)) {
    if (member !== undefined) out[key] = member;
  }
  return out;
}

/** Resolve a caller-supplied path against the session workspace, staying generic. */
function resolveInputPath(value, cwd) {
  const raw = expandHome(String(value ?? '').trim());
  if (raw.length === 0) throw new Error('empty path');
  return isAbsolute(raw) ? resolve(raw) : resolve(cwd ?? process.cwd(), raw);
}

/**
 * A document path must name a document. The plugin only ever renders HTML, so
 * anything else is a mistake worth reporting rather than a file to copy into the
 * data root and hand to a browser.
 */
function resolveHtmlInputPath(value, cwd) {
  const path = resolveInputPath(value, cwd);
  if (!/\.(?:html?|xhtml)$/iu.test(path)) {
    throw new Error(`not an HTML document: ${path} (expected .html, .htm, or .xhtml)`);
  }
  return path;
}

/** `520x360`, `520x360+80+60`, `80%x50%` or `{w,h,x,y}` all normalize to numbers. */
function normalizeSize(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'object' && !Array.isArray(value)) {
    const out = {};
    if (value.w !== undefined || value.width !== undefined) out.w = clampInt(value.w ?? value.width, 80, 100_000, undefined);
    if (value.h !== undefined || value.height !== undefined) out.h = clampInt(value.h ?? value.height, 80, 100_000, undefined);
    if (value.x !== undefined || value.left !== undefined) out.x = clampInt(value.x ?? value.left, -100_000, 100_000, undefined);
    if (value.y !== undefined || value.top !== undefined) out.y = clampInt(value.y ?? value.top, -100_000, 100_000, undefined);
    return Object.keys(out).length === 0 ? undefined : out;
  }
  const text = String(value).trim().toLowerCase().replace(/\s+/gu, '');
  const match = /^(\d{2,6})?(?:x(\d{2,6}))?(?:\+(-?\d{1,6}))?(?:\+(-?\d{1,6}))?$/u.exec(text);
  if (match === null || match[0].length === 0) return undefined;
  const out = {};
  if (match[1] !== undefined) out.w = clampInt(match[1], 80, 100_000, undefined);
  if (match[2] !== undefined) out.h = clampInt(match[2], 80, 100_000, undefined);
  if (match[3] !== undefined) out.x = clampInt(match[3], -100_000, 100_000, undefined);
  if (match[4] !== undefined) out.y = clampInt(match[4], -100_000, 100_000, undefined);
  return Object.keys(out).length === 0 ? undefined : out;
}

function formatSize(size) {
  if (size === undefined) return '';
  const parts = [];
  if (size.w !== undefined) parts.push(String(size.w));
  if (size.h !== undefined) parts.push(`x${size.h}`);
  if (size.x !== undefined || size.y !== undefined) parts.push(`+${size.x ?? 0}+${size.y ?? 0}`);
  return parts.join('');
}

function normalizePlacement(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return PLACEMENTS.includes(text) ? text : undefined;
}

/**
 * How much a document is allowed to do.
 *
 * The default stays exactly as strict as it has always been: an opaque-origin frame
 * that can run inline script and talk to this plugin, and nothing else. A project the
 * reader imported themselves often needs more — its own `app.js`, a stylesheet, a CDN,
 * an API — and refusing all of it made complete web projects look broken. The answer is
 * a level recorded in the project's own manifest and chosen at import time, so the
 * default is never weakened and the reader decides per project, with a warning.
 *
 *   strict  exactly the historical behaviour: one document, no assets, no network
 *   local   the project's folder is served beside the document: ./app.js, ./css, images
 *   open    local, plus https/http/ws for script, style, fonts and connections
 *   unsafe  open, plus allow-same-origin — which lets the document reach the DSH page
 *           itself. Nothing else is different, and no other level implies it.
 */
const SECURITY_LEVELS = ['strict', 'local', 'open', 'unsafe'];

function normalizeSecurity(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SECURITY_LEVELS.includes(text) ? text : undefined;
}

function securityOf(meta) {
  return normalizeSecurity(meta?.security) ?? 'strict';
}

function slugify(value) {
  const text = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[-._]+|[-._]+$/gu, '')
    .slice(0, 64);
  return TEMPLATE_SLUG_RE.test(text) ? text : undefined;
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

function escapeForInlineScript(json) {
  return JSON.stringify(json).replace(/</gu, '\\u003c').replace(/\u2028|\u2029/gu, (c) =>
    c === '\u2028' ? '\\u2028' : '\\u2029',
  );
}

// --------------------------------------------------------------- document ops

/**
 * Insert head/body fragments into an authored document without restructuring it.
 * A document that is only a fragment gets the fragments prepended instead.
 */
function injectIntoDocument(doc, headHtml, bodyHtml) {
  let out = String(doc ?? '');
  const headMatch = /<head\b[^>]*>/iu.exec(out);
  if (headMatch !== null) {
    const at = headMatch.index + headMatch[0].length;
    out = `${out.slice(0, at)}${headHtml}${out.slice(at)}`;
  } else {
    const htmlMatch = /<html\b[^>]*>/iu.exec(out);
    if (htmlMatch !== null) {
      const at = htmlMatch.index + htmlMatch[0].length;
      out = `${out.slice(0, at)}<head>${headHtml}</head>${out.slice(at)}`;
    } else {
      const doctype = /^\s*<!doctype[^>]*>/iu.exec(out);
      const at = doctype === null ? 0 : doctype[0].length;
      out = `${out.slice(0, at)}${headHtml}${out.slice(at)}`;
    }
  }
  if (typeof bodyHtml === 'string' && bodyHtml.length > 0) {
    const closeBody = /<\/body\s*>/iu.exec(out);
    if (closeBody !== null) out = `${out.slice(0, closeBody.index)}${bodyHtml}${out.slice(closeBody.index)}`;
    else out = `${out}${bodyHtml}`;
  }
  return out;
}

/** Merge optional inline CSS/JS into the authored single-file document. */
function mergeInlineParts(html, css, js) {
  let out = String(html ?? '');
  if (typeof css === 'string' && css.trim().length > 0) {
    out = injectIntoDocument(out, `<style data-dsh-htmlui>\n${css}\n</style>\n`, '');
  }
  if (typeof js === 'string' && js.trim().length > 0) {
    out = injectIntoDocument(out, '', `<script data-dsh-htmlui>\n${js}\n</script>\n`);
  }
  return out;
}

/**
 * Read the placement a document declares for itself.
 *
 * A document is the best place to say where it belongs, and a template should
 * carry that with it. Two forms are accepted, the head-scoped one first:
 *
 *   <meta name="dsh-htmlui" content="placement=dock-right; size=520x360; title=Orders">
 *   <html data-dsh-htmlui-placement="float" data-dsh-htmlui-size="520x360">
 *
 * A tool argument always wins over a declaration, and an unusable value is
 * ignored rather than fatal.
 */
function readDocumentDeclaration(source) {
  const text = String(source ?? '');
  const declared = {};
  const meta = /<meta\b[^>]*\bname\s*=\s*["']dsh-htmlui["'][^>]*>/iu.exec(text);
  const content = meta === null ? null : /\bcontent\s*=\s*["']([^"']*)["']/iu.exec(meta[0]);
  if (content !== null) {
    for (const part of content[1].split(';')) {
      const separator = part.indexOf('=');
      if (separator <= 0) continue;
      const key = part.slice(0, separator).trim().toLowerCase();
      const value = part.slice(separator + 1).trim();
      if (key.length > 0 && value.length > 0) declared[key] = value;
    }
  }
  for (const [key, attribute] of [
    ['placement', 'data-dsh-htmlui-placement'],
    ['size', 'data-dsh-htmlui-size'],
    ['title', 'data-dsh-htmlui-title'],
    ['store', 'data-dsh-htmlui-store'],
  ]) {
    if (declared[key] !== undefined) continue;
    const match = new RegExp(`\\b${attribute}\\s*=\\s*["']([^"']*)["']`, 'iu').exec(text);
    if (match !== null && match[1].trim().length > 0) declared[key] = match[1].trim();
  }
  return declared;
}

/**
 * The slots a document declares, normalized.
 *
 * A declaration is a comma-separated list — `store=notes,settings` — and it is the whole
 * permission model for the shared store: an interface may read and write exactly the slots it
 * named, so an imported document can neither enumerate the store nor touch somebody else's
 * data. Unusable names are dropped rather than fatal, like every other declaration.
 */
function normalizeSlotNames(value) {
  const parts = Array.isArray(value) ? value : String(value ?? '').split(',');
  const out = [];
  for (const part of parts) {
    const name = String(part ?? '').trim().toLowerCase();
    if (!SLOT_NAME_RE.test(name) || out.includes(name)) continue;
    out.push(name);
    if (out.length >= MAX_SLOTS_PER_UI) break;
  }
  return out;
}

const THEME_STYLE = [
  '<style data-dsh-htmlui-theme>',
  ':root{color-scheme:light;--dsh-htmlui-theme:light;--dsh-htmlui-bg:#ffffff;--dsh-htmlui-fg:#1a1a1a;',
  '--dsh-htmlui-muted:#6b6b6b;--dsh-htmlui-border:#e2e2e2;--dsh-htmlui-accent:#247bbf;}',
  'html[data-dsh-htmlui-theme="dark"]{color-scheme:dark;--dsh-htmlui-theme:dark;--dsh-htmlui-bg:#1b1b1e;',
  '--dsh-htmlui-fg:#f2f2f2;--dsh-htmlui-muted:#a0a0a6;--dsh-htmlui-border:#333338;--dsh-htmlui-accent:#6cb2e8;}',
  // A document that does scroll (a long one, against the frame's height cap) should
  // not announce it with a default bar: thin, translucent, no track.
  'html{scrollbar-width:thin;scrollbar-color:rgba(127,127,127,.35) transparent;}',
  '::-webkit-scrollbar{width:6px;height:6px;}',
  '::-webkit-scrollbar-track{background:transparent;}',
  '::-webkit-scrollbar-thumb{background:rgba(127,127,127,.32);border-radius:3px;}',
  '::-webkit-scrollbar-thumb:hover{background:rgba(127,127,127,.5);}',
  '::-webkit-scrollbar-corner{background:transparent;}',
  '</style>',
].join('');

/**
 * Compose the document actually served to the iframe: theme variables, the
 * runtime config, and the bridge script, ahead of anything the author wrote.
 *
 * A document that declares no doctype is served in quirks mode, where the box
 * model differs from what any modern stylesheet assumes (`width` includes
 * padding, and so on). A fragment authored as inline `html` is the common case,
 * so one is added when the author wrote none — the authored document itself is
 * never rewritten on disk.
 */
function composeDocument(source, config) {
  const script = `<script>window.__DSH_HTMLUI__=${escapeForInlineScript(config)};</script>`;
  const bridge = `<script src="${ROUTE_PREFIX}/assets/${BRIDGE_FILE}"></script>`;
  const text = String(source ?? '');
  const composed = injectIntoDocument(text, `${THEME_STYLE}\n${script}\n${bridge}\n`, '');
  return /^\s*<!doctype\b/iu.test(composed) ? composed : `<!doctype html>\n${composed}`;
}

// --------------------------------------------------------------------- store

function createStore(root) {
  const uiRoot = join(root, 'ui');
  const templateRoot = join(root, 'templates');
  const stateRoot = join(root, 'state');
  /** The named slots documents share: one file per slot, and no session or interface in the path. */
  const storeRoot = join(root, 'store');
  /** Templates shipped with the package are readable even before anything is saved. */
  const bundledTemplateRoot = fileURLToPath(new URL('./templates/', import.meta.url));
  ensureDir(uiRoot);
  ensureDir(templateRoot);
  ensureDir(stateRoot);
  ensureDir(storeRoot);

  function secret() {
    const path = join(root, 'secret');
    // An existing key is never rewritten, whatever its shape: rotating it would
    // silently invalidate the capability of every open interface.
    if (existsSync(path)) {
      const existing = readFileSync(path, 'utf8').trim();
      if (existing.length > 0) return existing;
    }
    const next = randomUUID().replace(/-/gu, '') + randomUUID().replace(/-/gu, '');
    ensureDir(root);
    writeFileSync(path, next, { encoding: 'utf8', mode: 0o600 });
    return next;
  }

  function uiPath(id) {
    if (!UI_ID_RE.test(String(id ?? ''))) throw new Error(`invalid ui id: ${id}`);
    return join(uiRoot, id);
  }

  /** Where the reader keeps their own templates, if they have said so. */
  function readSettings() {
    const value = readJson(join(root, 'settings.json'), undefined);
    if (value === null || typeof value !== 'object') return {};
    return {
      templatesDir: typeof value.templatesDir === 'string' && value.templatesDir.length > 0 ? value.templatesDir : undefined,
      templatesAsked: value.templatesAsked === true,
      // The projects whose backend the reader has allowed to run here. Kept beside the template
      // directory because it is the same kind of fact: a decision about this machine, made in
      // the page, that every later activation has to honour.
      backendProjects: Array.isArray(value.backendProjects)
        ? value.backendProjects.filter((slug) => typeof slug === 'string' && TEMPLATE_SLUG_RE.test(slug))
        : [],
      // Whether a resident backend really stays loaded here, per project. A project declares what it
      // wants (`resident: true`); this is the reader's answer, and it is a map rather than a list
      // because "I said no" has to be distinguishable from "I have not said anything".
      backendResident: value.backendResident !== null && typeof value.backendResident === 'object' && Array.isArray(value.backendResident) !== true
        ? Object.fromEntries(
            Object.entries(value.backendResident).filter(([slug, on]) => TEMPLATE_SLUG_RE.test(slug) && typeof on === 'boolean'),
          )
        : {},
      // Where each project was last opened, so closing an interface does not lose the way it was
      // opened: the record is the only other place that fact lives, and it is exactly what is gone.
      placementMemory: value.placementMemory !== null && typeof value.placementMemory === 'object' && Array.isArray(value.placementMemory) !== true
        ? Object.fromEntries(
            Object.entries(value.placementMemory).filter(([slug, placement]) => TEMPLATE_SLUG_RE.test(slug) && normalizePlacement(placement) !== undefined),
          )
        : {},
    };
  }

  function writeSettings(next) {
    writeJsonAtomic(join(root, 'settings.json'), next);
    return next;
  }

  /**
   * Point the catalogue at a directory of the reader's own.
   *
   * Only an absolute path to a directory that exists is accepted: a typo would silently
   * show an empty catalogue, which looks exactly like having no templates at all. An
   * empty value clears the setting and returns to the defaults.
   */
  function setTemplatesDir(input) {
    const raw = typeof input === 'string' ? input.trim() : '';
    if (raw.length === 0) {
      const settings = readSettings();
      writeSettings(Object.assign({}, settings, { templatesDir: undefined, templatesAsked: true }));
      return { ok: true, dir: undefined, configured: false };
    }
    if (!isAbsolute(raw)) return { ok: false, error: 'an absolute path is required' };
    if (!existsSync(raw)) return { ok: false, error: `no such directory: ${raw}` };
    try {
      if (!statSync(raw).isDirectory()) return { ok: false, error: `not a directory: ${raw}` };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
    const settings = readSettings();
    writeSettings(Object.assign({}, settings, { templatesDir: raw, templatesAsked: true }));
    return { ok: true, dir: raw, configured: true };
  }

  /** Remember that the reader has been asked, so the question is put once. */
  function markTemplatesAsked() {
    const settings = readSettings();
    if (settings.templatesAsked === true) return;
    writeSettings(Object.assign({}, settings, { templatesAsked: true }));
  }

  /**
   * The reader's answer to "may this project run backend code on this machine?".
   *
   * Stored here rather than in the project's own manifest, and deliberately: the manifest travels
   * with the folder, so a project copied in from anywhere could otherwise grant itself the right
   * to run code in the host process. The declaration says what the project ships; this says what
   * the reader allowed. Granting is therefore always an explicit act in this page.
   */
  function setBackendAllowed(input, allowed) {
    const slug = typeof input === 'string' ? input.trim() : '';
    if (!TEMPLATE_SLUG_RE.test(slug)) return { ok: false, error: 'a valid project id is required' };
    const settings = readSettings();
    const current = new Set(settings.backendProjects);
    if (allowed === true) current.add(slug);
    else current.delete(slug);
    writeSettings(Object.assign({}, settings, { backendProjects: [...current] }));
    return { ok: true, slug, allowed: current.has(slug) };
  }

  /**
   * The reader's answer to "may this project keep running after its panel is gone?".
   *
   * A project that declares `resident: true` is asking to stay loaded — a watcher has to keep
   * watching while nothing is on screen. That is a heavier promise than "run while I look at it",
   * so the reader keeps the last word, and the two answers are stored separately: granting the
   * allowance is about trust, this is about lifetime.
   */
  function setBackendResident(input, resident) {
    const slug = typeof input === 'string' ? input.trim() : '';
    if (!TEMPLATE_SLUG_RE.test(slug)) return { ok: false, error: 'a valid project id is required' };
    const settings = readSettings();
    const next = Object.assign({}, settings.backendResident);
    if (typeof resident === 'boolean') next[slug] = resident;
    else delete next[slug];
    writeSettings(Object.assign({}, settings, { backendResident: next }));
    return { ok: true, slug, resident: next[slug] };
  }

  /** The placement a project was last opened with, if it has been opened at all. */
  function setTemplatePlacement(input, placement) {
    const slug = typeof input === 'string' ? input.trim() : '';
    const wanted = normalizePlacement(placement);
    if (!TEMPLATE_SLUG_RE.test(slug) || wanted === undefined) return { ok: false, error: 'a valid project id and placement are required' };
    const settings = readSettings();
    const next = Object.assign({}, settings.placementMemory);
    next[slug] = wanted;
    writeSettings(Object.assign({}, settings, { placementMemory: next }));
    return { ok: true, slug, placement: wanted };
  }

  /** The residency that is actually in force: the reader's answer if given, else the declaration. */
  function residentFor(slug, declared) {
    const override = readSettings().backendResident[slug];
    if (typeof override === 'boolean') return override;
    return declared === true;
  }

  function readUi(id) {
    const dir = uiPath(id);
    const meta = readJson(join(dir, 'meta.json'), undefined);
    if (meta === undefined) return undefined;
    const documentPath = join(dir, 'index.html');
    return {
      meta,
      documentPath,
      source: existsSync(documentPath) ? readFileSync(documentPath, 'utf8') : '',
    };
  }

  /**
   * Persist a record. `source` is optional: a metadata-only change (a resize) must
   * not rewrite the document, which can be a megabyte.
   */
  function writeUi(meta, source) {
    const dir = ensureDir(uiPath(meta.id));
    if (source !== undefined) writeTextAtomic(join(dir, 'index.html'), source);
    writeJsonAtomic(join(dir, 'meta.json'), meta);
    return meta;
  }

  function removeUi(id) {
    const dir = uiPath(id);
    if (!existsSync(dir)) return false;
    rmSync(dir, { recursive: true, force: true });
    return true;
  }

  function listUis(sessionId) {
    const out = [];
    for (const entry of readdirSync(uiRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !UI_ID_RE.test(entry.name)) continue;
      const meta = readJson(join(uiRoot, entry.name, 'meta.json'), undefined);
      if (meta === undefined) continue;
      if (sessionId !== undefined && meta.sessionId !== sessionId) continue;
      out.push(meta);
    }
    out.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    return out;
  }

  /**
   * The blank canvas: a project with nothing in it yet.
   *
   * It is built in rather than shipped as a file, because the catalogue now holds only
   * two things — this and whatever directory the reader points at — and a blank canvas
   * has to exist before any directory does.
   */
  const BLANK_DOCUMENT = [
    '<!doctype html>',
    '<html lang="zh">',
    '  <head>',
    '    <meta charset="utf-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '    <meta name="dsh-htmlui" content="placement=dock-right" />',
    '    <title>HTML 画布</title>',
    '    <style>',
    '      :root { color-scheme: light dark; }',
    '      body { margin: 0; padding: 18px 20px; background: transparent;',
    '        font: 14px/1.7 "Segoe UI", system-ui, "Microsoft YaHei", sans-serif;',
    '        color: var(--dsh-htmlui-fg, var(--dsw-alias-text-primary, #1a1a1a)); }',
    '      h1 { font-size: 15px; margin: 0 0 6px; font-weight: 600; }',
    '      p { margin: 0 0 10px; opacity: .68; font-size: 12.5px; }',
    '      .canvas { border: 1px dashed var(--dsh-htmlui-border, var(--dsw-alias-border-l2, #ccc));',
    '        border-radius: 12px; min-height: 220px; display: flex; align-items: center;',
    '        justify-content: center; text-align: center; padding: 20px; opacity: .75; }',
    '      code { background: rgba(127, 127, 127, .14); padding: 1px 5px; border-radius: 5px; font-size: 12px; }',
    '    </style>',
    '  </head>',
    '  <body>',
    '    <h1>HTML 画布</h1>',
    '    <p>这是一块空白空间。直接对模型说 <code>把这块画布改成……</code>，它会就地替换这里的内容。</p>',
    '    <div class="canvas">空白画布 · 等待内容</div>',
    '  </body>',
    '</html>',
    '',
  ].join('\n');

  /** The synthetic catalogue entry the blank canvas takes. */
  const BLANK_TEMPLATE = {
    slug: 'blank',
    name: 'blank',
    description: '空白画布：一块空区域，说一句话就能填上内容。',
    bundled: true,
    bytes: BLANK_DOCUMENT.length,
  };

  /** The reader's own directory, when they have chosen one. */
  function templatesDir() {
    const settings = readSettings();
    return settings.templatesDir;
  }

  function readTemplate(slug) {
    const name = String(slug ?? '');
    if (name === 'blank') {
      return { meta: { slug: 'blank', name: 'blank', description: BLANK_TEMPLATE.description }, documentPath: undefined, source: BLANK_DOCUMENT };
    }
    // Everything else comes from the reader's directory, and only from there: the
    // catalogue is their folder plus the blank canvas, with nothing hidden behind it.
    const root = templatesDir();
    if (root === undefined) return undefined;
    const ownDir = join(root, name);
    const ownMeta = readJson(join(ownDir, 'meta.json'), undefined);
    const ownDocument = join(ownDir, 'index.html');
    if (ownMeta !== undefined && existsSync(ownDocument)) {
      return { meta: ownMeta, documentPath: ownDocument, source: readFileSync(ownDocument, 'utf8') };
    }
    const byManifest = readTemplateByDeclaredSlug(root, slug);
    if (byManifest !== undefined) return byManifest;
    return readBareTemplate(root, slug);
  }

  /** The slug a project declares, whatever its folder is called. */
  function readDeclaredSlug(dir) {
    const meta = readJson(join(dir, 'meta.json'), undefined);
    return meta !== undefined && typeof meta.slug === 'string' ? meta.slug : undefined;
  }

  /**
   * Find a project whose folder is not named after its id.
   *
   * The adopt form lets the reader keep their folder name — `我的页面` — and choose the
   * slug themselves, so the folder has to be found by the manifest rather than by name.
   */
  function readTemplateByDeclaredSlug(root, slug) {
    const name = String(slug ?? '');
    if (!TEMPLATE_SLUG_RE.test(name)) return undefined;
    let entries = [];
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const meta = readJson(join(root, entry.name, 'meta.json'), undefined);
      if (meta === undefined || meta.slug !== name) continue;
      const documentPath = join(root, entry.name, 'index.html');
      if (!existsSync(documentPath)) continue;
      return { meta, documentPath, source: readFileSync(documentPath, 'utf8') };
    }
    return undefined;
  }

  /**
   * Read a hand-written template: an `.html` file dropped straight into the
   * templates directory. This is the whole point of "reuse it yourself later" —
   * copy a document in, address it by its file name, no manifest to write.
   */
  function readBareTemplate(root, slug) {
    if (!TEMPLATE_SLUG_RE.test(String(slug ?? ''))) return undefined;
    const documentPath = join(root, `${slug}.html`);
    if (!existsSync(documentPath)) return undefined;
    return {
      meta: { slug, name: slug, description: '', bare: true },
      documentPath,
      source: readFileSync(documentPath, 'utf8'),
    };
  }

  /**
   * Save a template into the reader's directory.
   *
   * That directory is the only catalogue there is, so without one there is nowhere to
   * put a template — and saying so is better than writing it somewhere the reader will
   * never see it.
   */
  function writeTemplate(meta, source) {
    const root = templatesDir();
    if (root === undefined) return { ok: false, error: 'no templates directory is set' };
    const dir = ensureDir(join(root, String(meta.slug)));
    writeTextAtomic(join(dir, 'index.html'), source);
    writeJsonAtomic(join(dir, 'meta.json'), meta);
    return { ok: true, meta };
  }

  function removeTemplate(slug) {
    const root = templatesDir();
    if (root === undefined) return false;
    // Remove whatever is in force for this name: the directory form first, then the
    // hand-written file it may be covering.
    const dir = join(root, String(slug));
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
      return true;
    }
    const bare = join(root, `${slug}.html`);
    if (existsSync(bare)) {
      rmSync(bare, { force: true });
      return true;
    }
    return false;
  }

  /**
   * Delete one project outright: its folder, and the settings that were keyed to its id.
   *
   * The folder *is* the project, so this is what "delete" can mean here — there is no recycle bin
   * behind it, which is why the dialog asks twice before calling. The directory is resolved the way
   * the catalogue resolves it, by the slug in the manifest, and it must stay inside the templates
   * directory: a manifest cannot point this at somewhere else on disk.
   */
  function deleteProject(slug) {
    const input = String(slug ?? '');
    if (!TEMPLATE_SLUG_RE.test(input)) return { ok: false, error: 'a valid project id is required' };
    if (input === 'blank') return { ok: false, error: 'the blank canvas is not a project on disk' };
    const root = templatesDir();
    if (root === undefined) return { ok: false, error: 'no templates directory is set' };
    const template = readTemplate(input);
    if (template === undefined || typeof template.documentPath !== 'string') return { ok: false, error: `unknown project: ${input}` };
    const base = resolve(root);
    const documentPath = resolve(template.documentPath);
    const dir = dirname(documentPath);
    const inside = dir.startsWith(`${base}${sep}`);
    if (inside) {
      rmSync(dir, { recursive: true, force: true });
    } else if (documentPath === join(base, `${input}.html`)) {
      // A loose file in the directory is a project too, and it is deleted on its own.
      rmSync(documentPath, { force: true });
    } else {
      return { ok: false, error: 'that project is outside the templates directory' };
    }
    // The settings keyed by the id go with it: a folder created again under the same id must not
    // inherit an allowance its predecessor was given.
    const settings = readSettings();
    const residents = Object.assign({}, settings.backendResident);
    delete residents[input];
    const placements = Object.assign({}, settings.placementMemory);
    delete placements[input];
    writeSettings(
      Object.assign({}, settings, {
        backendProjects: settings.backendProjects.filter((entry) => entry !== input),
        backendResident: residents,
        placementMemory: placements,
      }),
    );
    return { ok: true, slug: input };
  }

  function listTemplates() {
    const out = [];
    const seen = new Set();
    const collect = (root, bundled) => {
      if (!existsSync(root)) return;
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          // A folder is addressed by the slug in its manifest, and only falls back to its
          // own name — which is what lets a folder called `我的页面` carry the id chosen
          // for it in the adopt form.
          const meta = readJson(join(root, entry.name, 'meta.json'), undefined);
          if (meta === undefined) continue;
          const declared = typeof meta.slug === 'string' && TEMPLATE_SLUG_RE.test(meta.slug) ? meta.slug : undefined;
          const slug = declared ?? (TEMPLATE_SLUG_RE.test(entry.name) ? entry.name : undefined);
          if (slug === undefined || seen.has(slug)) continue;
          // The project's own artwork, carried in this answer: the dialog shows it, and the
          // folder is the unit a reader copies around.
          const icon = iconSourceFor(join(root, entry.name), meta);
          out.push(bundled ? { ...meta, slug, ...icon, bundled: true } : { ...meta, slug, ...icon });
          seen.add(slug);
          continue;
        }
        const match = /^([a-z0-9][a-z0-9._-]{0,63})\.html$/u.exec(entry.name);
        if (match === null || seen.has(match[1])) continue;
        out.push({
          slug: match[1],
          name: match[1],
          description: '',
          bytes: entry.isFile() ? (() => { try { return statSync(join(root, entry.name)).size; } catch { return 0; } })() : 0,
          bare: true,
          ...(bundled ? { bundled: true } : {}),
        });
        seen.add(match[1]);
      }
    };
    // The catalogue is the reader's directory plus the blank canvas, and nothing else:
    // no store of saved templates, no shipped samples to explain away.
    const root = templatesDir();
    if (root !== undefined) collect(root);
    out.sort((a, b) => String(a.slug).localeCompare(String(b.slug)));
    const withoutBlank = out.filter((template) => template.slug !== 'blank');
    return [BLANK_TEMPLATE, ...withoutBlank];
  }

  /**
   * Things in the reader's directory that are not projects yet.
   *
   * A folder is only a project once it carries a `meta.json`, and a loose file is only
   * one when its name is a lowercase slug — so a folder they filled themselves, or
   * `我的页面.html`, is silently skipped. That silence is what makes a copied-in file
   * look like it never arrived, so it is reported instead.
   */
  function listTemplateCandidates() {
    const root = templatesDir();
    if (root === undefined || !existsSync(root)) return [];
    const out = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (existsSync(join(root, entry.name, 'meta.json'))) continue;
        let files = [];
        try {
          files = readdirSync(join(root, entry.name)).filter((name) => /\.html?$/iu.test(name));
        } catch {
          files = [];
        }
        if (files.length === 0) continue;
        // A folder that ships a `server.js` is offered the backend switch when it is adopted:
        // it has no manifest yet, so the file itself is the only declaration there can be. The
        // switch writes the declaration into the manifest being created, and the reader's
        // allowance stays where every allowance lives.
        out.push({ kind: 'dir', name: entry.name, html: files.length, server: existsSync(join(root, entry.name, APP_DEFAULT_FILE)) });
        continue;
      }
      if (!/\.html?$/iu.test(entry.name)) continue;
      const stem = entry.name.replace(/\.html?$/iu, '');
      const slug = slugify(stem);
      // A file that already lists as a template needs no adoption.
      if (slug !== undefined && slug === stem) continue;
      out.push({ kind: 'file', name: entry.name, html: 1 });
    }
    return out;
  }

  /**
   * Adopt one candidate: give it the manifest that makes it a project.
   *
   * A folder keeps its files where they are and gains a `meta.json`; a loose file is
   * copied into a folder of its own, which is the layout every other project already
   * has — and the copy means nothing the reader wrote is moved or lost.
   *
   * `input` is the manifest the reader filled in, so adopting is a decision rather than
   * a side effect: the slug is what `html_ui op=render template=` addresses, the name is
   * what the dialog lists, and the placement is where it opens by default.
   */
  function adoptTemplateCandidate(raw, input) {
    const root = templatesDir();
    if (root === undefined) return { ok: false, error: 'no templates directory is set' };
    const name = typeof raw === 'string' ? raw : '';
    if (name.length === 0 || name.includes('..') || name.includes('/') || name.includes('\\')) {
      return { ok: false, error: `not a name in the templates directory: ${name}` };
    }
    // A folder name first, then the slug in a manifest: the second is how an existing
    // project is edited again, whatever its folder happens to be called.
    let target = join(root, name);
    if (!existsSync(target)) {
      const bySlug = readTemplateByDeclaredSlug(root, name);
      if (bySlug !== undefined) target = dirname(bySlug.documentPath);
    }
    if (!existsSync(target)) return { ok: false, error: `not found: ${name}` };
    const wanted = input !== null && typeof input === 'object' ? input : {};
    let slug = slugify(typeof wanted.slug === 'string' && wanted.slug.length > 0 ? wanted.slug : name.replace(/\.html?$/iu, ''));
    if (slug === undefined) slug = `project-${Date.now().toString(36)}`;
    const taken = new Set(listTemplates().map((template) => template.slug));
    // Taking a slug another project already holds gets a suffix; keeping the one this
    // project already has is not a clash, it is an edit.
    if (taken.has(slug) && slug !== name && slug !== readDeclaredSlug(target)) {
      let index = 2;
      while (taken.has(`${slug}-${index}`)) index += 1;
      slug = `${slug}-${index}`;
    }
    const displayName =
      typeof wanted.name === 'string' && wanted.name.trim().length > 0 ? wanted.name.trim().slice(0, 200) : name.replace(/\.html?$/iu, '');
    const description = typeof wanted.description === 'string' ? wanted.description.slice(0, 400) : '';
    const placement = normalizePlacement(wanted.placement);
    const security = normalizeSecurity(wanted.security) ?? 'strict';
    const info = statSync(target);
    if (info.isDirectory()) {
      const dir = target;
      const files = readdirSync(dir).filter((candidate) => /\.html?$/iu.test(candidate));
      const entry = files.includes('index.html') ? 'index.html' : files[0];
      if (entry === undefined) return { ok: false, error: `no html file in ${name}` };
      if (entry !== 'index.html') {
        // `readTemplate` looks for index.html, so a differently named file is copied to
        // it; the original stays where the reader put it.
        writeTextAtomic(join(dir, 'index.html'), readFileSync(join(dir, entry), 'utf8'));
      }
      // The switch in the form is offered for a folder that ships a `server.js`, and the file has
      // to still be there when the manifest is written — a declaration with nothing behind it
      // would only produce a 404 later.
      // The form is a partial view of a manifest, so a save **merges onto what is on disk**. Keys the
      // form does not manage — `store`, or a declaration it was never shown — survive; rewriting the
      // file from the form's own fields is how an edit quietly deleted a project's backend, leaving
      // nothing able to turn it back on.
      const existing = readJson(join(dir, 'meta.json'), undefined);
      const kept = existing !== null && typeof existing === 'object' && Array.isArray(existing) !== true ? existing : {};
      // A declaration is only rewritten when the reader actually answered about it: ticking the
      // switch on says "this one has a backend", turning it off says "no", and saying nothing leaves
      // the file's own answer alone.
      const declaration =
        wanted.backend === true
          ? existsSync(join(dir, APP_DEFAULT_FILE))
            ? { backend: APP_DEFAULT_FILE }
            : kept.backend === undefined
              ? {}
              : { backend: kept.backend }
          : wanted.backend === false
            ? { backend: false }
            : kept.backend === undefined
              ? {}
              : { backend: kept.backend };
      const source = readFileSync(join(dir, 'index.html'), 'utf8');
      writeJsonAtomic(
        join(dir, 'meta.json'),
        Object.assign({}, kept, {
          slug,
          name: displayName,
          description,
          placement,
          security,
          ...declaration,
          bytes: byteLength(source),
          updatedAt: Date.now(),
        }),
      );
      return { ok: true, name, slug, kind: 'dir' };
    }
    const dir = ensureDir(join(root, slug));
    const source = readFileSync(target, 'utf8');
    writeTextAtomic(join(dir, 'index.html'), source);
    writeJsonAtomic(join(dir, 'meta.json'), {
      slug,
      name: displayName,
      description,
      placement,
      security,
      bytes: byteLength(source),
      updatedAt: Date.now(),
    });
    return { ok: true, name, slug, kind: 'file' };
  }

  /**
   * Put an image into a project's own folder and name it in the manifest.
   *
   * A project is the folder that gets copied around, so its icon belongs inside it rather than in
   * a store of its own. The reader picks a file in the manifest form, the page hands the bytes
   * here, and what lands on disk is exactly what an `"icon"` entry is expected to point at.
   *
   * `remove: true` takes the declaration away. The image itself is only deleted when its name is
   * the one this function writes — a file the reader put there under another name is theirs.
   */
  function setProjectIcon(slug, dataUrl, options) {
    const root = templatesDir();
    if (root === undefined) return { ok: false, error: 'no templates directory is set' };
    const template = readTemplate(slug);
    if (template === undefined) return { ok: false, error: `unknown project: ${slug}` };
    const dir = dirname(template.documentPath);
    const metaPath = join(dir, 'meta.json');
    const existing = readJson(metaPath, undefined);
    const kept = existing !== null && typeof existing === 'object' && Array.isArray(existing) !== true ? existing : {};
    const optionsFor = options !== null && typeof options === 'object' ? options : {};
    if (optionsFor.remove === true) {
      const next = Object.assign({}, kept);
      delete next.icon;
      writeJsonAtomic(metaPath, next);
      const named = typeof kept.icon === 'string' ? kept.icon : '';
      if (/^icon\.(png|jpg|jpeg|gif|webp|svg)$/iu.test(named)) {
        try {
          rmSync(join(dir, named), { force: true });
        } catch {
          /* a file we cannot delete is not a reason to fail the edit */
        }
      }
      return { ok: true, icon: undefined };
    }
    const match = /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,([A-Za-z0-9+/=]+)$/u.exec(String(dataUrl ?? ''));
    if (match === null) return { ok: false, error: 'not an image' };
    const extension = match[1] === 'jpeg' ? 'jpg' : match[1] === 'svg+xml' ? 'svg' : match[1];
    const bytes = Buffer.from(match[2], 'base64');
    if (bytes.length === 0) return { ok: false, error: 'the image is empty' };
    if (bytes.length > ICON_MAX_BYTES) return { ok: false, error: `an icon must weigh at most ${Math.round(ICON_MAX_BYTES / 1024)} KiB` };
    const fileName = `icon.${extension}`;
    writeFileSync(join(dir, fileName), bytes);
    writeJsonAtomic(metaPath, Object.assign({}, kept, { icon: fileName }));
    return { ok: true, icon: fileName };
  }

  function statePath(sessionId) {
    const key = String(sessionId ?? '').replace(/[^A-Za-z0-9._-]/gu, '_').slice(0, SESSION_ID_MAX);
    if (key.length === 0) throw new Error('missing session id');
    return join(stateRoot, `${key}.json`);
  }

  function readState(sessionId) {
    const all = readJson(statePath(sessionId), {});
    return all !== null && typeof all === 'object' && !Array.isArray(all) ? all : {};
  }

  function writeState(sessionId, uiId, value) {
    const all = readState(sessionId);
    all[uiId] = value;
    writeJsonAtomic(statePath(sessionId), all);
    return value;
  }

  // ------------------------------------------------------------ the shared store
  //
  // `state` belongs to one interface of one session: closing the interface throws its key away,
  // so anything kept there is scratch. A slot belongs to its *name*, outlives every interface
  // that writes it, and is the reason a notebook can keep its pages. Nothing here deletes a slot
  // except an explicit removal or the reader deleting the file.

  function slotPath(name) {
    if (!SLOT_NAME_RE.test(String(name ?? ''))) throw new Error(`invalid slot name: ${name}`);
    return join(storeRoot, `${name}.json`);
  }

  /** One slot, or undefined when it was never written. */
  function readSlot(name) {
    const file = readJson(slotPath(name), undefined);
    if (file === null || file === undefined || typeof file !== 'object') return undefined;
    return { name: String(name), value: file.value ?? null, bytes: Number.isFinite(file.bytes) ? file.bytes : 0, updatedAt: Number.isFinite(file.updatedAt) ? file.updatedAt : 0 };
  }

  /** Write one slot, and return what was written. */
  function writeSlot(name, value) {
    const encoded = JSON.stringify(value ?? null);
    const record = { name: String(name), value: value ?? null, bytes: byteLength(encoded), updatedAt: Date.now() };
    writeJsonAtomic(slotPath(name), record);
    return record;
  }

  /** Forget one slot. @returns whether it existed. */
  function removeSlot(name) {
    const file = slotPath(name);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }

  /** Every slot the store holds, newest first, one entry per name across both layers. */
  function listSlots() {
    let entries = [];
    try {
      entries = readdirSync(storeRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const byName = new Map();
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name.endsWith('.json') ? entry.name.slice(0, -'.json'.length) : entry.name.endsWith('.db') ? entry.name.slice(0, -'.db'.length) : undefined;
      if (name === undefined || !SLOT_NAME_RE.test(name)) continue;
      const rows = entry.name.endsWith('.db');
      const slot = rows ? undefined : readSlot(name);
      // Which layers exist is decided by the files present, not by the order they were read in: a
      // slot whose value layer was deleted is a `rows` slot, not a `both` one.
      const entryFor = byName.get(name) ?? { name, hasValue: false, hasRows: false, bytes: 0, rows: undefined, updatedAt: 0 };
      if (rows) {
        entryFor.hasRows = true;
        entryFor.updatedAt = Math.max(entryFor.updatedAt, statSync(join(storeRoot, entry.name)).mtimeMs);
      } else {
        entryFor.hasValue = true;
        entryFor.valueBytes = slot === undefined ? 0 : slot.bytes;
        entryFor.updatedAt = Math.max(entryFor.updatedAt, slot === undefined ? 0 : slot.updatedAt ?? 0);
      }
      byName.set(name, entryFor);
    }
    const out = [...byName.values()];
    for (const entry of out) {
      entry.kind = entry.hasValue && entry.hasRows ? 'both' : entry.hasRows ? 'rows' : 'value';
      entry.bytes = (entry.valueBytes ?? 0) + rowsBytes(entry.name);
      delete entry.valueBytes;
      delete entry.hasValue;
      delete entry.hasRows;
      entry.rows = rowsCount(entry.name);
    }
    out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return out;
  }

  // ------------------------------------------------------------------ rows
  //
  // The bulk half of a slot: many rows in one SQLite file, addressed by key. Statements are
  // written here, never sent by a document — a document passes values and keys as bound
  // parameters, so no text it controls is ever parsed as SQL, and there is no path to ATTACH a
  // file outside the slot, which is what a raw-SQL channel would otherwise hand it.

  function rowsPath(name) {
    if (!SLOT_NAME_RE.test(String(name ?? ''))) throw new Error(`invalid slot name: ${name}`);
    return join(storeRoot, `${name}.db`);
  }

  function rowsAvailable() {
    return DatabaseSync !== undefined;
  }

  /** Open one slot's row database, creating its schema on first use. */
  function openRows(name) {
    if (!rowsAvailable()) throw new Error('this runtime has no node:sqlite, so slot rows are unavailable');
    const db = new DatabaseSync(rowsPath(name));
    try {
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA busy_timeout = 4000');
      db.exec(
        'CREATE TABLE IF NOT EXISTS rows (key TEXT PRIMARY KEY, value TEXT NOT NULL, title TEXT NOT NULL DEFAULT \'\', text TEXT NOT NULL DEFAULT \'\', bytes INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL)',
      );
      db.exec('CREATE INDEX IF NOT EXISTS rows_updated ON rows(updatedAt DESC)');
    } catch (error) {
      db.close();
      throw error;
    }
    return db;
  }

  /** Run one prepared body against a slot's database and close it again. */
  function withRows(name, body) {
    const db = openRows(name);
    try {
      return body(db);
    } finally {
      db.close();
    }
  }

  function rowRecord(row) {
    return {
      key: String(row.key),
      title: String(row.title ?? ''),
      bytes: Number(row.bytes ?? 0),
      updatedAt: Number(row.updatedAt ?? 0),
    };
  }

  /** One page of the index: newest first. The reader's list, without any row bodies. */
  function rowsKeys(name, offset, limit) {
    return withRows(name, (db) => {
      const total = Number(db.prepare('SELECT COUNT(*) AS n FROM rows').get().n ?? 0);
      const rows = db.prepare('SELECT key, title, bytes, updatedAt FROM rows ORDER BY updatedAt DESC LIMIT ? OFFSET ?').all(limit, offset);
      return { total, rows: rows.map(rowRecord) };
    });
  }

  /** One row, value included. */
  function rowsGet(name, key) {
    return withRows(name, (db) => {
      const row = db.prepare('SELECT key, value, title, bytes, updatedAt FROM rows WHERE key = ?').get(key);
      if (row === undefined) return undefined;
      let value;
      try {
        value = JSON.parse(String(row.value));
      } catch {
        value = null;
      }
      return Object.assign(rowRecord(row), { value });
    });
  }

  function rowsSet(name, key, value, title) {
    const encoded = JSON.stringify(value ?? null);
    const plain = typeof value === 'string' ? value.slice(0, 100_000) : '';
    const bytes = byteLength(encoded);
    const updatedAt = Date.now();
    withRows(name, (db) => {
      db.prepare(
        'INSERT INTO rows (key, value, title, text, bytes, updatedAt) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, title = excluded.title, text = excluded.text, bytes = excluded.bytes, updatedAt = excluded.updatedAt',
      ).run(String(key), encoded, String(title ?? '').slice(0, ROW_TITLE_MAX), plain, bytes, updatedAt);
    });
    return { key: String(key), bytes, updatedAt };
  }

  function rowsRemove(name, key) {
    return withRows(name, (db) => Number(db.prepare('DELETE FROM rows WHERE key = ?').run(String(key)).changes ?? 0) > 0);
  }

  /**
   * Substring search over keys, titles, and text.
   *
   * A `LIKE` scan rather than FTS5: the trigram tokenizer needs three characters, and a two
   * character Chinese query — the common case for this reader — simply does not match with it,
   * which was measured before this was written. A scan over one slot's rows is the honest trade:
   * correct for any script and any query length, at the cost of reading the slot's text.
   */
  function rowsSearch(name, text, limit) {
    return withRows(name, (db) => {
      const needle = `%${String(text).replace(/[%_\\]/gu, (match) => `\\${match}`)}%`;
      const rows = db
        .prepare("SELECT key, title, bytes, updatedAt FROM rows WHERE key LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR text LIKE ? ESCAPE '\\' ORDER BY updatedAt DESC LIMIT ?")
        .all(needle, needle, needle, limit);
      return { rows: rows.map(rowRecord) };
    });
  }

  /**
   * How many rows a slot holds, for the health probe.
   *
   * A slot that has no row database yet must not grow one just because somebody asked for its
   * size: only an existing file is read.
   */
  function rowsCount(name) {
    try {
      if (!existsSync(rowsPath(name))) return 0;
      return rowsKeys(name, 0, 1).total;
    } catch {
      return undefined;
    }
  }

  /** Bytes on disk for one slot's row layer, WAL included. */
  function rowsBytes(name) {
    let total = 0;
    for (const suffix of ['.db', '.db-wal', '.db-shm']) {
      try {
        total += statSync(join(storeRoot, `${name}${suffix}`)).size;
      } catch {
        /* absent */
      }
    }
    return total;
  }

  return {
    root,
    uiRoot,
    stateRoot,
    storeRoot,
    secret,
    readUi,
    writeUi,
    removeUi,
    listUis,
    readTemplate,
    writeTemplate,
    removeTemplate,
    deleteProject,
    listTemplates,
    listTemplateCandidates,
    adoptTemplateCandidate,
    setProjectIcon,
    readSettings,
    setTemplatesDir,
    markTemplatesAsked,
    setBackendAllowed,
    setBackendResident,
    setTemplatePlacement,
    residentFor,
    readSlot,
    writeSlot,
    removeSlot,
    listSlots,
    rowsAvailable,
    rowsKeys,
    rowsGet,
    rowsSet,
    rowsRemove,
    rowsSearch,
    rowsBytes,
    readState,
    writeState,
    uiPath,
  };
}

// ------------------------------------------------------------ project backends

/**
 * The backend of a project: a `server.js` beside the project's own `index.html`.
 *
 * Why it exists. A document can already talk to the host — state, slots, actions — but an action
 * goes to the model, and a slot only holds what the page itself wrote. Neither can go and fetch
 * something and hand it to the page. A backend can: the panel asks its own project, the project
 * answers, and no model turn, no tokens, and no waiting are involved.
 *
 * What it costs, stated plainly because this is the whole trust story: backend code runs *in this
 * process*, with the privileges this plugin has. It is not a sandbox and nothing here pretends it
 * is. Three things bound it instead.
 *
 *   1. Two keys, not one. The project's manifest declares a backend (`"backend": true`, or a path
 *      inside the project); the reader allows that project to run one. Both are required, and a
 *      manifest cannot grant itself the reader's half — which is why the allowance lives in the
 *      plugin's settings and not in the folder that travels between machines.
 *   2. It is reachable only from its own documents. The route is keyed by UI id and checked with
 *      that document's capability token, so a document reaches the backend of the project it came
 *      from and no other.
 *   3. It cannot hang or flood the host unnoticed: one call gets `APP_TIMEOUT_MS`, bodies and
 *      answers are capped, calls take from the same rate-limit bucket as the rest of the carrier,
 *      and every failure becomes an answer instead of an exception.
 *
 * The module stays loaded between calls, so a backend may keep state (a polling cache is the whole
 * point) and is dropped after `APP_IDLE_MS` without a call. Editing the file — or anything it
 * requires from the project directory — reloads it on the next call, because the require cache is
 * purged for that directory first. That purge is also why the entry is CommonJS: an ES module
 * graph cannot be invalidated, so only the entry file would ever reload.
 */
function createBackends({ store, logger, timeoutMs = APP_TIMEOUT_MS, idleMs = APP_IDLE_MS, residentFor, onChange }) {
  /** Tell the pages watching what changed. A page that cannot hear it polls; this only makes it fast. */
  function notice(payload) {
    if (typeof onChange !== 'function') return;
    try {
      onChange(payload);
    } catch (error) {
      logger?.warn?.(`dsh-htmlui: backend listener failed: ${error?.message ?? error}`);
    }
  }
  const require = createRequire(import.meta.url);
  /** slug -> the loaded backend: its module, its call counters, and its idle timer. */
  const loaded = new Map();

  function log(message) {
    try {
      logger?.warn?.(`dsh-htmlui: ${message}`);
    } catch {
      /* a logger that throws is not a reason to lose the answer */
    }
  }

  /**
   * The file a project declares, or `undefined` when it declares no backend at all.
   *
   * Takes either shape the plugin has of a project: the parsed manifest (`readTemplate().meta`) or
   * a catalogue row, which carries the manifest's fields flattened into itself.
   */
  function declarationOf(meta) {
    const value = meta === null || meta === undefined ? undefined : meta.backend;
    if (value === true) return APP_DEFAULT_FILE;
    if (typeof value !== 'string') return undefined;
    const wanted = value.trim().replace(/\\/gu, '/');
    return wanted.length > 0 ? wanted : undefined;
  }

  /** The project directory and the backend file inside it, resolved and kept inside. */
  function targetOf(slug) {
    if (typeof slug !== 'string' || !TEMPLATE_SLUG_RE.test(slug)) return undefined;
    const template = store.readTemplate(slug);
    if (template === undefined || typeof template.documentPath !== 'string') return undefined;
    const declared = declarationOf(template.meta);
    if (declared === undefined) return undefined;
    const dir = dirname(template.documentPath);
    const file = resolve(dir, declared);
    if (file !== dir && !file.startsWith(`${dir}${sep}`)) return undefined;
    return { slug, dir, file, relative: declared };
  }

  function allowed(slug) {
    return store.readSettings().backendProjects.includes(slug);
  }

  /** Forget the project's own modules, so an edit is picked up by the next call. */
  function purge(dir) {
    const prefix = `${dir}${sep}`;
    for (const key of Object.keys(require.cache)) {
      if (key === dir || key.startsWith(prefix)) delete require.cache[key];
    }
  }

  function stop(entry, reason) {
    if (typeof entry.stopped !== 'function') return;
    try {
      const result = entry.stopped(reason);
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        result.then(undefined, (error) => log(`backend ${entry.slug} failed while stopping: ${error?.message ?? error}`));
      }
    } catch (error) {
      log(`backend ${entry.slug} failed while stopping: ${error?.message ?? error}`);
    }
  }

  /** Drop a project's backend: its timer, its module cache, and its `stop()` hook. */
  function forget(slug, reason) {
    const entry = loaded.get(slug);
    if (entry === undefined) return false;
    loaded.delete(slug);
    if (entry.idle !== undefined) clearTimeout(entry.idle);
    purge(entry.dir);
    stop(entry, reason);
    notice({ slug, loaded: false, reason });
    return true;
  }

  function stampOf(file) {
    const stats = statSync(file);
    if (stats.isFile() !== true) throw new Error('not a file');
    return `${stats.mtimeMs}:${stats.size}`;
  }

  async function load(target, stamp) {
    purge(target.dir);
    const module = require(target.file);
    const handle = typeof module === 'function' ? module : typeof module?.handle === 'function' ? module.handle : undefined;
    if (handle === undefined) {
      throw new Error('a backend must export a function, or an object with a handle() function');
    }
    const entry = {
      slug: target.slug,
      dir: target.dir,
      file: target.file,
      stamp,
      handle,
      started: typeof module?.start === 'function' ? module.start.bind(module) : undefined,
      stopped: typeof module?.stop === 'function' ? module.stop.bind(module) : undefined,
      // What the project asks for, before the reader's answer is applied.
      declaredResident: module?.resident === true,
      resident: false,
      loadedAt: Date.now(),
      calls: 0,
      failures: 0,
      lastError: undefined,
      idle: undefined,
    };
    entry.resident = residentFor(target.slug, entry.declaredResident) === true;
    // `start()` may do the first fetch or set up a timer; awaiting it means the first request
    // already sees a warm backend instead of racing it.
    if (entry.started !== undefined) await entry.started({ slug: target.slug, dir: target.dir, pluginVersion: PLUGIN_VERSION });
    loaded.set(target.slug, entry);
    notice({ slug: target.slug, loaded: true, resident: entry.resident === true });
    return entry;
  }

  function withTimeout(promise, ms) {
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        const error = new Error(`no answer within ${ms} ms`);
        error.timeout = true;
        rejectPromise(error);
      }, ms);
      if (typeof timer.unref === 'function') timer.unref();
      Promise.resolve(promise).then(
        (value) => {
          clearTimeout(timer);
          resolvePromise(value);
        },
        (error) => {
          clearTimeout(timer);
          rejectPromise(error);
        },
      );
    });
  }

  /** What a backend may return, turned into something a route can send. */
  function normalizeAnswer(value) {
    if (value === undefined || value === null) return { status: 204, type: 'application/json', body: undefined };
    if (typeof value === 'string') return { status: 200, type: 'text/plain; charset=utf-8', body: value };
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { status: 200, type: 'application/octet-stream', body: Buffer.from(value) };
    if (typeof value === 'object' && Number.isFinite(value.status)) {
      const status = clampInt(value.status, 100, 599, 200);
      const body = value.body === undefined ? value.json : value.body;
      if (typeof body === 'string') return { status, type: 'text/plain; charset=utf-8', body };
      if (Buffer.isBuffer(body) || body instanceof Uint8Array) return { status, type: 'application/octet-stream', body: Buffer.from(body) };
      return { status, type: 'application/json', body };
    }
    return { status: 200, type: 'application/json', body: value };
  }

  /**
   * Run one call against a project's backend.
   *
   * Answers are always a `{ status, type, body }` the route can send, including for every refusal:
   * a document asking the wrong project, or one whose project was never allowed, gets a status and
   * a sentence, never a thrown error.
   */
  async function call(slug, request) {
    const target = targetOf(slug);
    if (target === undefined) return { status: 404, type: 'application/json', body: { ok: false, error: 'this interface has no project backend' } };
    if (!allowed(slug)) {
      return { status: 403, type: 'application/json', body: { ok: false, error: `the backend of ${slug} is not allowed; the reader enables it where the project is imported` } };
    }
    let stamp;
    try {
      stamp = stampOf(target.file);
    } catch {
      forget(slug, 'missing');
      return { status: 404, type: 'application/json', body: { ok: false, error: `no backend file at ${target.relative} in this project` } };
    }
    let entry = loaded.get(slug);
    if (entry !== undefined && entry.stamp !== stamp) {
      log(`backend ${slug} changed on disk; reloading it`);
      forget(slug, 'changed');
      entry = undefined;
    }
    if (entry === undefined) {
      try {
        entry = await load(target, stamp);
        log(`backend ${slug} loaded from ${target.relative}`);
      } catch (error) {
        const detail = String(error?.message ?? error);
        log(`backend ${slug} failed to load: ${detail}`);
        return { status: 500, type: 'application/json', body: { ok: false, error: 'the backend failed to load', detail } };
      }
    }
    // A resident backend is never reaped for being idle: that is the whole point of declaring
    // residency — a watcher keeps watching with nothing on screen. Anything else keeps the idle
    // rule, which remains the cheapest way to not hold a module (and its handles) forever.
    entry.resident = residentFor(slug, entry.declaredResident) === true;
    if (entry.idle !== undefined) clearTimeout(entry.idle);
    if (entry.resident === true) {
      entry.idle = undefined;
    } else {
      entry.idle = setTimeout(() => {
        log(`backend ${slug} unloaded after ${Math.round(idleMs / 60_000)} idle minutes`);
        forget(slug, 'idle');
      }, idleMs);
      if (typeof entry.idle.unref === 'function') entry.idle.unref();
    }
    entry.calls += 1;
    try {
      const answer = await withTimeout(entry.handle(request), timeoutMs);
      entry.lastError = undefined;
      return normalizeAnswer(answer);
    } catch (error) {
      const detail = String(error?.message ?? error);
      entry.failures += 1;
      entry.lastError = detail;
      log(`backend ${slug} failed: ${detail}`);
      return error?.timeout === true
        ? { status: 504, type: 'application/json', body: { ok: false, error: 'the backend did not answer in time', detail } }
        : { status: 500, type: 'application/json', body: { ok: false, error: 'the backend threw', detail } };
    }
  }

  /** What `/health` reports: which backends are loaded, and how they have behaved. */
  function status() {
    return [...loaded.values()].map((entry) => ({
      slug: entry.slug,
      file: entry.file,
      loadedAt: entry.loadedAt,
      calls: entry.calls,
      failures: entry.failures,
      lastError: entry.lastError,
      // Residency is why a loaded backend may have had no calls for a long time; without these two
      // the only way to guess at a backend's lifetime would be "was it called recently".
      resident: entry.resident === true,
      declaredResident: entry.declaredResident === true,
    }));
  }

  return { call, forget, status, declarationOf, targetOf };
}

// --------------------------------------------------------------- SSE hub

function createHub(logger) {
  const clients = new Set();

  function write(client, event, payload) {
    try {
      client.res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      return true;
    } catch (error) {
      logger?.warn?.(`dsh-htmlui: sse write failed: ${error?.message ?? error}`);
      return false;
    }
  }

  return {
    add(client) {
      clients.add(client);
      write(client, 'hello', {
        uiId: client.uiId,
        sessionId: client.sessionId,
        pluginVersion: PLUGIN_VERSION,
      });
    },
    remove(client) {
      clients.delete(client);
    },
    /** Push one event to every stream owned by the session. */
    push(sessionId, event, payload) {
      if (sessionId === undefined) return;
      for (const client of [...clients]) {
        if (client.sessionId !== sessionId) continue;
        if (!write(client, event, payload)) {
          clients.delete(client);
          try {
            client.res.end();
          } catch {
            /* already closed */
          }
        }
      }
    },
    /**
     * Push one event to every stream whose document declared a slot.
     *
     * The store is shared by name, so the audience of a slot write is not a session: it is
     * exactly the open interfaces that named this slot, wherever they are.
     */
    pushSlot(name, payload, isDeclared) {
      for (const client of [...clients]) {
        if (typeof isDeclared === 'function' && !isDeclared(client.uiId)) continue;
        if (!write(client, 'store', payload)) {
          clients.delete(client);
          try {
            client.res.end();
          } catch {
            /* already closed */
          }
        }
      }
    },
    /**
     * Push one event to the pages that are watching — the manager view — not to the documents.
     *
     * A project's process starting or stopping is not a fact about one interface: it belongs to
     * the page that lists programs, and that page is not a document.
     */
    pushShells(event, payload) {
      for (const client of [...clients]) {
        if (client.shell !== true) continue;
        if (!write(client, event, payload)) {
          clients.delete(client);
          try {
            client.res.end();
          } catch {
            /* already closed */
          }
        }
      }
    },
    closeAll() {
      for (const client of [...clients]) {
        clients.delete(client);
        try {
          client.res.end();
        } catch {
          /* already closed */
        }
      }
    },
    size() {
      return clients.size;
    },
  };
}

// ------------------------------------------------------------ HTTP utilities

function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '600',
  };
}

function sendJson(res, status, body, extra) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
    ...corsHeaders(),
    ...(extra ?? {}),
  });
  res.end(payload);
}

function sendText(res, status, text, type) {
  res.writeHead(status, {
    'content-type': type ?? 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function requestMethod(req) {
  return String(req.method ?? 'GET').toUpperCase();
}

/**
 * Browser-origin policy. The web server ships no origin policy of its own, so
 * this route owner supplies one. Only loopback hosts are trusted by default: a
 * DNS-rebound page carries its own host name, so the Host header must be loopback
 * too, and a page whose Origin is a foreign host is refused whatever its Host
 * says.
 *
 * `allowedOrigins` is the operator's explicit escape hatch for a deliberately
 * exposed deployment (`webServer.host: 0.0.0.0`, a LAN address, a reverse proxy):
 * an origin listed there is trusted whatever the Host header says, because the
 * operator made that decision. Nothing is trusted implicitly.
 *
 * `capability` is one of:
 *   true   the request already carries a valid capability token;
 *   false  no token is involved on this route;
 *   'defer' the route handler validates a token from its payload before acting.
 *
 * An opaque origin (`null`, a sandboxed iframe) is accepted only where a token
 * proves the caller owns the document.
 */
function originDecision(req, capability, allowedOrigins) {
  const origin = req.headers.origin;
  const host = String(req.headers.host ?? '');
  const hostName = host.split(':')[0];
  const loopback = (name) =>
    name === 'localhost' || name === '127.0.0.1' || name === '::1' || name === '[::1]' || name.endsWith('.localhost');
  if (origin === undefined || origin === '') return { ok: true, opaque: false };
  if (origin === 'null') {
    if (capability === true) return { ok: true, opaque: true };
    if (capability === 'defer') return { ok: true, opaque: true };
    return { ok: false, code: 403, message: 'opaque origin requires a capability token' };
  }
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return { ok: false, code: 403, message: 'unparsable origin' };
  }
  if (allowedOrigins !== undefined && allowedOrigins.size > 0 && allowedOrigins.has(parsed.origin)) {
    return { ok: true, opaque: false, explicit: true };
  }
  if (!loopback(parsed.hostname) || !loopback(hostName)) {
    return { ok: false, code: 403, message: 'origin not allowed' };
  }
  if (parsed.host !== host) return { ok: false, code: 403, message: 'origin does not match host' };
  return { ok: true, opaque: false };
}

/** Normalize configured origins to the exact strings the browser will send. */
function normalizeOrigins(value) {
  const out = new Set();
  if (!Array.isArray(value)) return out;
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0) continue;
    try {
      out.add(new URL(entry.trim()).origin);
    } catch {
      // An unusable entry is ignored rather than failing activation; the default
      // posture (loopback only) stays in force for it.
    }
  }
  return out;
}

function readBody(req, limit) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        rejectPromise(new Error(`request body larger than ${limit} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolvePromise(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    });
  });
}

/**
 * Read one JSON object body.
 *
 * `onRaw` is told how many bytes actually arrived, before parsing: the rpc route has to read up to
 * ROWS_BODY_BYTES for the row layer, and the action op needs to know whether what it got is a
 * normal click payload or something that only costs a stringify (see MAX_ACTION_BYTES).
 */
async function readJsonBody(req, limit, onRaw) {
  const text = await readBody(req, limit);
  if (typeof onRaw === 'function') onRaw(byteLength(text));
  if (text.trim().length === 0) return {};
  const value = JSON.parse(text);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('body must be a JSON object');
  }
  return value;
}

// ------------------------------------------------------------------- plugin

/**
 * @param {object} ctx - Cordis context of the plugin row.
 * @param {object} [config] - optional row config (`root`, `maxInlineBytes`, `actionPrompt`).
 */
export function apply(ctx, config) {
  const settings = config !== null && typeof config === 'object' ? config : {};
  const root = (() => {
    const configured = expandHome(settings.root);
    if (typeof configured === 'string' && configured.trim().length > 0) return resolve(configured.trim());
    const fromEnv = expandHome(process.env.DSH_HTMLUI_ROOT);
    if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) return resolve(fromEnv.trim());
    const home = expandHome(process.env.DSH_HOME);
    const base = typeof home === 'string' && home.trim().length > 0 ? resolve(home.trim()) : join(homedir(), '.dsh');
    return join(base, 'htmlui');
  })();
  const maxInlineBytes = clampInt(settings.maxInlineBytes, 1024, MAX_DOCUMENT_BYTES, DEFAULT_MAX_INLINE_BYTES);
  // How long one backend call may take. Configurable because "how slow is too slow" is a property
  // of the panel, not of the plugin: a backend that talks to a slow API needs a longer leash than
  // one that reads a file, and the default has to be short enough that a hung one cannot look like
  // a frozen page.
  const appTimeoutMs = clampInt(settings.appTimeoutMs, 100, 120_000, APP_TIMEOUT_MS);
  // How long a non-resident backend is kept after its last call. Configurable because "how long is
  // an idle backend worth holding" is a property of the machine, and because the tests have to
  // watch an unload happen without waiting ten minutes for it.
  const backendIdleMs = clampInt(settings.backendIdleMs, 1_000, 3_600_000, APP_IDLE_MS);
  const allowedOrigins = normalizeOrigins(settings.allowedOrigins);
  const actionPrompt =
    typeof settings.actionPrompt === 'string' && settings.actionPrompt.trim().length > 0
      ? settings.actionPrompt.trim()
      : DEFAULT_ACTION_PROMPT;

  const store = createStore(root);
  const hub = createHub(ctx.logger);
  const logger = ctx.logger;
  /** The project backends this activation has loaded; see `createBackends`. */
  const backends = createBackends({
    store,
    logger,
    timeoutMs: appTimeoutMs,
    idleMs: backendIdleMs,
    residentFor: store.residentFor,
    // A process starting or stopping is the one fact the page cannot see by itself: `/templates`
    // reports it, but only when asked. Push it to the pages watching so the manager's list is the
    // host's truth rather than the last reading's.
    onChange: (payload) => hub.pushShells('backend', payload),
  });
  /** The slugs whose backend module is loaded right now (the map is small; this stays cheap). */
  function loadedSlugs() {
    return new Set(backends.status().map((entry) => entry.slug));
  }

  /**
   * Per-UI token buckets keep a runaway document from flooding the model.
   *
   * Writes take from the narrow bucket; reads (a list page, one row, a search) from the wide one,
   * because paging and search-as-you-type are ordinary behaviour, not abuse.
   */
  const buckets = new Map();
  function takeToken(uiId, spec = ACTION_BUCKET) {
    const key = `${uiId}|${spec === READ_BUCKET ? 'read' : 'write'}`;
    const now = Date.now();
    const bucket = buckets.get(key) ?? { tokens: spec.capacity, at: now };
    const refill = Math.floor((now - bucket.at) / spec.refillMs);
    if (refill > 0) {
      bucket.tokens = Math.min(spec.capacity, bucket.tokens + refill);
      // Carry the remainder. Advancing to `now` would throw away whatever part of an interval had
      // not elapsed yet, so a document calling faster than one refill per interval would never
      // accrue at all: the bucket stated 16 a second and delivered about ten.
      bucket.at += refill * spec.refillMs;
    }
    if (bucket.tokens <= 0) {
      buckets.set(key, bucket);
      return false;
    }
    bucket.tokens -= 1;
    buckets.set(key, bucket);
    return true;
  }

  function tokenFor(uiId) {
    return createHmac('sha256', store.secret()).update(`ui:${uiId}`).digest('base64url').slice(0, 32);
  }

  function tokenMatches(uiId, token) {
    if (!UI_ID_RE.test(String(uiId ?? ''))) return false;
    return safeEqual(tokenFor(uiId), token);
  }

  /**
   * The document URL carries the revision, so an `op=update` produces a different
   * URL and the browser actually reloads the frame. Without it React keeps the
   * same `src` and the interface would show the previous document until a manual
   * refresh — which is the whole point of updating it in place.
   */
  function documentUrl(uiId, theme, revision, security) {
    const suffix = theme === 'dark' || theme === 'light' ? `&theme=${theme}` : '';
    const rev = Number.isFinite(revision) ? `&r=${revision}` : '';
    // A project that may serve its own files gets a directory-shaped URL, so every
    // relative reference in the document (`./app.js`, `./img/logo.png`, `css/style.css`)
    // resolves beside it instead of landing under the plugin's own route and 404-ing.
    //
    // The capability token rides in the *path*, not the query, because a relative
    // subresource request carries no query string of its own: with the token in the
    // query, every stylesheet and script the project references arrived unauthorised and
    // was answered 403. In the path, each of those URLs is generated from this one and
    // therefore carries the token automatically, and the capability check is unchanged.
    if (security === undefined || security === 'strict') {
      return `${ROUTE_PREFIX}/ui/${uiId}?t=${tokenFor(uiId)}${rev}${suffix}`;
    }
    return `${ROUTE_PREFIX}/files/${uiId}/${tokenFor(uiId)}/index.html?${rev}${suffix}`.replace('?&', '?').replace(/\?$/u, '');
  }

  function recordSummary(meta) {
    const size = formatSize(meta.size);
    return `${meta.id} ${meta.placement ?? 'inline'}${size.length > 0 ? ` ${size}` : ''} ${meta.title ?? ''}`.trim();
  }

  /**
   * Token-free address of a document, safe for anything durable. The capability
   * token is minted per request by {@link documentUrl} and handed out only by the
   * ticket route, so it never reaches a tool result, a session log, a list
   * response, or a stream frame.
   */
  function recordPath(meta) {
    return `${ROUTE_PREFIX}/ui/${meta.id}?r=${meta.revision ?? 1}`;
  }

  /**
   * The level an interface actually runs at: its own, or its project's, whichever is
   * higher.
   *
   * A record snapshots the level at creation time, which is right for a sandbox attribute
   * but wrong as a ceiling: raising a project's level — which is what the pencil in the
   * import form does — left every interface built from it stuck at the old level, and its
   * own `css/style.css` answered 404 for reasons nothing on screen explained. The reader
   * raised the *project*; the interfaces follow it. Lowering the project's level does not
   * lower an interface's own, because a record that was deliberately given a level keeps
   * it.
   */
  function effectiveSecurity(meta) {
    const own = securityOf(meta);
    const name = typeof meta?.template === 'string' && meta.template.length > 0 ? meta.template : undefined;
    if (name === undefined) return own;
    const template = store.readTemplate(name);
    const project = securityOf(template?.meta);
    return SECURITY_LEVELS.indexOf(project) > SECURITY_LEVELS.indexOf(own) ? project : own;
  }

  /** Public (browser-facing) projection of one UI record. */
  function publicRecord(meta) {
    return {
      uiId: meta.id,
      sessionId: meta.sessionId,
      title: meta.title ?? '',
      placement: meta.placement ?? 'inline',
      size: meta.size,
      sizeText: formatSize(meta.size),
      path: meta.path ?? `${ROUTE_PREFIX}/ui/${meta.id}`,
      url: recordPath(meta),
      revision: meta.revision ?? 1,
      bytes: meta.bytes ?? 0,
      origin: meta.origin ?? 'inline',
      template: meta.template,
      // The page needs this to build the frame: the sandbox attribute is per document,
      // and an interface that may serve its own files must say so to the browser too.
      security: effectiveSecurity(meta),
      createdAt: meta.createdAt ?? 0,
      updatedAt: meta.updatedAt ?? 0,
    };
  }

  function createUi(input) {
    const id = `ui-${randomUUID().replace(/-/gu, '').slice(0, 8)}`;
    const now = Date.now();
    const meta = {
      id,
      sessionId: input.sessionId,
      title: input.title ?? '',
      placement: input.placement ?? 'inline',
      size: input.size,
      path: `${ROUTE_PREFIX}/ui/${id}`,
      origin: input.origin ?? 'inline',
      template: input.template,
      // Recorded on the record, not read live from the project: an interface keeps the
      // level it was created with even if the project is edited later.
      security: normalizeSecurity(input.security) ?? 'strict',
      // The shared-store slots this interface may read and write. Recorded on the record for the
      // same reason as the level: the declaration belongs to the revision that was served, and an
      // edit to the document must not silently widen what an already-open page may touch.
      storeSlots: normalizeSlotNames(input.storeSlots),
      sourcePath: input.sourcePath,
      revision: 1,
      bytes: byteLength(input.source),
      createdAt: now,
      updatedAt: now,
    };
    store.writeUi(meta, input.source);
    hub.push(meta.sessionId, 'ui', { action: 'open', ui: publicRecord(meta) });
    return meta;
  }

  function updateUi(id, input) {
    const current = store.readUi(id);
    if (current === undefined) throw new Error(`unknown ui id: ${id}`);
    const meta = {
      ...current.meta,
      title: input.title ?? current.meta.title,
      placement: input.placement ?? current.meta.placement,
      size: input.size ?? current.meta.size,
      template: input.template ?? current.meta.template,
      sourcePath: input.sourcePath ?? current.meta.sourcePath,
      // A document that declares slots replaces the list; one that declares none keeps them, so
      // an update that only changes the markup does not quietly cut the document off its data.
      storeSlots: input.storeSlots === undefined ? current.meta.storeSlots : normalizeSlotNames(input.storeSlots),
      revision: (current.meta.revision ?? 1) + 1,
      bytes: byteLength(input.source),
      updatedAt: Date.now(),
    };
    store.writeUi(meta, input.source);
    hub.push(meta.sessionId, 'ui', { action: 'update', ui: publicRecord(meta) });
    return meta;
  }

  function closeUi(id) {
    const current = store.readUi(id);
    if (current === undefined) return undefined;
    store.removeUi(id);
    hub.push(current.meta.sessionId, 'ui', { action: 'close', ui: publicRecord(current.meta) });
    return current.meta;
  }

  /**
   * Whether one interface declared a slot.
   *
   * Read from the record rather than remembered per stream, so an interface that gains a slot in
   * an update starts receiving its changes without waiting for a reload.
   */
  function slotIsDeclared(name, uiId) {
    const current = store.readUi(uiId);
    return current !== undefined && normalizeSlotNames(current.meta.storeSlots).includes(name);
  }

  /**
   * Resolve an interface the calling session owns. A model that guesses another
   * session's id must not be able to rewrite or remove that session's surfaces,
   * so ownership is checked on every mutating tool path.
   */
  function readOwnedUi(id, sessionId) {
    const key = String(id ?? '');
    let current;
    try {
      current = key.length > 0 ? store.readUi(key) : undefined;
    } catch {
      // An id that is not an id is simply not a record: caller-supplied input must
      // not steer control flow through an exception.
      current = undefined;
    }
    if (current === undefined) return { error: `unknown ui id: ${key}`, hint: 'call html_ui op=list' };
    if (sessionId === undefined) return { error: 'no session in tool context', hint: 'this tool must run inside a session' };
    if (current.meta.sessionId !== sessionId) {
      return { error: 'that interface belongs to another session', hint: 'call html_ui op=list for this session' };
    }
    return { record: current };
  }

  function resolveSessionId(explicit, exec) {
    const fromArg = typeof explicit === 'string' && explicit.trim().length > 0 ? explicit.trim() : undefined;
    if (fromArg !== undefined) return fromArg;
    const agent = exec?.agent;
    const id = agent?.session?.id;
    return id === undefined || id === null ? undefined : String(id);
  }

  /**
   * Which inline parts were actually merged, and which arguments were passed but not used.
   *
   * A tool call that quietly drops an argument is a trap: the caller sees `status=ok`, assumes the
   * script it sent is in the document, and spends turns wondering why nothing happened. The merge
   * itself is now uniform (css and js apply to every source), so `ignored` is down to the source
   * keys themselves — `html` beside `template`, `path` beside `html`, `variables` without a
   * template — and it is reported rather than swallowed.
   */
  function inlineParts(args) {
    return ['css', 'js'].filter((key) => typeof args[key] === 'string' && args[key].trim().length > 0);
  }

  function unusedParts(args, chosen) {
    const unused = [];
    for (const key of ['html', 'path', 'template']) {
      if (key === chosen) continue;
      if (typeof args[key] === 'string' && args[key].trim().length > 0) unused.push(key);
    }
    if (chosen !== 'template' && args.variables !== null && typeof args.variables === 'object' && Object.keys(args.variables ?? {}).length > 0) unused.push('variables');
    return unused;
  }

  /**
   * Inline css/js passed *beside inline html* are part of an inline document, so they share the
   * inline budget. A file- or template-backed document is not subject to that: its supplements are
   * bounded by the composed-document cap instead, which the caller checks after composing.
   */
  function assertInlinePartsFit(args) {
    for (const part of [args.css, args.js]) {
      if (typeof part === 'string' && byteLength(part) > maxInlineBytes) {
        throw new Error(`inline css/js exceeds maxInlineBytes (${maxInlineBytes}); write it to a file and pass path`);
      }
    }
  }

  function readSourceInput(args, cwd) {
    const templateName = typeof args.template === 'string' ? slugify(args.template) : undefined;
    if (args.template !== undefined && templateName === undefined) throw new Error('invalid template name');
    if (templateName !== undefined) {
      const template = store.readTemplate(templateName);
      if (template === undefined) throw new Error(`unknown template: ${templateName}`);
      const variables =
        args.variables !== null && typeof args.variables === 'object' && !Array.isArray(args.variables)
          ? args.variables
          : {};
      let source = template.source;
      for (const [key, value] of Object.entries(variables)) {
        source = source.split(`{{${key}}}`).join(String(value));
      }
      return {
        // css/js are merged here too: a template is a document like any other, and "the argument
        // was ignored because you picked the other source" is not a rule anybody should have to
        // remember.
        source: mergeInlineParts(source, args.css, args.js),
        origin: 'template',
        template: templateName,
        templatePlacement: template.meta?.placement,
        templateSecurity: template.meta?.security,
        templateSlots: template.meta?.store ?? template.meta?.storeSlots,
        merged: inlineParts(args),
        ignored: unusedParts(args, 'template'),
      };
    }
    if (typeof args.path === 'string' && args.path.trim().length > 0) {
      const path = resolveHtmlInputPath(args.path, cwd);
      const source = readTextCapped(path, MAX_DOCUMENT_BYTES);
      return { source: mergeInlineParts(source, args.css, args.js), origin: 'file', sourcePath: path, merged: inlineParts(args), ignored: unusedParts(args, 'path') };
    }
    if (typeof args.html === 'string' && args.html.trim().length > 0) {
      if (byteLength(args.html) > maxInlineBytes) {
        throw new Error(`inline html exceeds maxInlineBytes (${maxInlineBytes}); write it to a file and pass path`);
      }
      assertInlinePartsFit(args);
      return { source: mergeInlineParts(args.html, args.css, args.js), origin: 'inline', merged: inlineParts(args), ignored: unusedParts(args, 'html') };
    }
    return undefined;
  }

  // ---------------------------------------------------------------- tool defs

  const uiOutputSchema = {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      op: { type: 'string' },
      uiId: { type: 'string' },
      title: { type: 'string' },
      placement: { type: 'string' },
      // How much the document may do. Absent means the strict default; a project's own
      // level is chosen when the project is imported.
      security: { type: 'string', enum: SECURITY_LEVELS },
      template: { type: 'string' },
      // The shared slots this interface declared, comma-separated. The model can read them back
      // so it knows which named data an interface it just rendered is wired to.
      store: { type: 'string' },
      // Which inline parts were merged into the document, and which arguments this call did not
      // use. Reported so a caller can never be surprised by an argument that went nowhere.
      merged: { type: 'string' },
      ignored: { type: 'string' },
      size: { type: 'string' },
      sessionId: { type: 'string' },
      url: { type: 'string' },
      bytes: { type: 'number' },
      revision: { type: 'number' },
      count: { type: 'number' },
      summary: { type: 'string' },
      error: { type: 'string' },
      hint: { type: 'string' },
    },
    required: ['ok', 'op'],
    additionalProperties: false,
  };

  function renderTemplateAck(value) {
    if (value.ok !== true) {
      return ['[html-ui-template]', 'status=failed', `op=${value.op}`, `error=${value.error ?? 'unknown'}`, value.hint ?? '']
        .filter((line) => line.length > 0)
        .join('\n');
    }
    const lines = ['[html-ui-template]', 'status=ok', `op=${value.op}`];
    if (value.name !== undefined) lines.push(`name=${value.name}`);
    if (value.bytes !== undefined) lines.push(`bytes=${value.bytes}`);
    if (value.count !== undefined) lines.push(`count=${value.count}`);
    if (value.summary !== undefined) lines.push(`list=${value.summary}`);
    lines.push('next=html_ui op=render template=<name>');
    return lines.join('\n');
  }

  function renderAck(value) {
    if (value.ok !== true) {
      return [`[html-ui]`, `status=failed`, `op=${value.op}`, `error=${value.error ?? 'unknown'}`, value.hint ?? '']
        .filter((line) => line.length > 0)
        .join('\n');
    }
    const lines = ['[html-ui]', 'status=ok', `op=${value.op}`];
    if (value.uiId !== undefined) lines.push(`ui_id=${value.uiId}`);
    if (value.title !== undefined && value.title.length > 0) lines.push(`title=${JSON.stringify(value.title)}`);
    if (value.placement !== undefined) lines.push(`placement=${value.placement}`);
    if (value.size !== undefined && value.size.length > 0) lines.push(`size=${value.size}`);
    if (value.bytes !== undefined) lines.push(`bytes=${value.bytes}`);
    if (value.revision !== undefined) lines.push(`revision=${value.revision}`);
    if (value.count !== undefined) lines.push(`count=${value.count}`);
    if (value.summary !== undefined && value.summary.length > 0) lines.push(`list=${value.summary}`);
    if (value.store !== undefined && value.store.length > 0) lines.push(`store=${value.store}`);
    if (value.merged !== undefined && value.merged.length > 0) lines.push(`merged=${value.merged}`);
    if (value.ignored !== undefined && value.ignored.length > 0) lines.push(`ignored=${value.ignored}`);
    if (value.hint !== undefined && value.op !== 'close' && value.count === undefined) lines.push(`hint=${value.hint}`);
    if (value.op === 'close') lines.push('next=the interface was removed from the conversation');
    else if (value.op === 'list') lines.push('next=use html_ui op=update with an existing ui_id, or op=render for a new one');
    else lines.push(`next=update it later with html_ui op=update id=${value.uiId ?? '<id>'}`);
    lines.push('notes=interactions inside the document reach you as a user message; local-only interactions need no round trip');
    return lines.join('\n');
  }

  /**
   * Browser-facing projection of one tool result. It must always be lossless
   * JSON — including for `list` and `close`, which carry no document — because
   * the registry rejects both a non-serializable member and a bare `undefined`.
   */
  const uiMeta = (value) =>
    lossless({
      htmlui: value.ok === true,
      op: value.op,
      uiId: value.uiId,
      sessionId: value.sessionId,
      title: value.title ?? '',
      placement: value.placement ?? 'inline',
      // The project an interface was created from: the session page shows it beside the
      // title, so a reader can tell two interfaces of the same project apart.
      template: value.template ?? '',
      security: value.security ?? '',
      size: value.size ?? '',
      url: value.url,
      revision: value.revision ?? 1,
      bytes: value.bytes ?? 0,
      summary: value.summary,
      count: value.count,
    });

  const htmlUiTool = {
    name: 'html_ui',
    description:
      'Render, update, or close an HTML interface attached to this conversation. The HTML is authored by you and runs in a sandboxed iframe: it can call DSH through the injected window.dshHTML bridge (actions, state, events). Placement decides where it lives: inline (in the transcript), dock-right (the session\'s right column), float (draggable window), background (click-through layer), fullscreen (takes the session view; its own two controls minimize it, or close it after a confirmation). A document that has to keep data beyond its own panel declares named slots in its head — <meta name="dsh-htmlui" content="store=notes"> — and then uses dshHTML.store: the value layer (small, synchronous, inlined) for settings, and dshHTML.store.rows (keys/get/set/remove/search over SQLite, up to 16 MiB a row) for bulk data; both outlive the panel, the session, and a host restart. Prefer writing large documents to a file and passing path; inline html is capped.',
    parameters: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['render', 'update', 'close', 'list'],
          description: 'render creates a new interface, update replaces an existing one, close removes it, list reports the session interfaces.',
        },
        id: { type: 'string', description: 'Existing ui id, required by update and close.' },
        title: { type: 'string', description: 'Short human title shown by the host chrome and used by the model loop.' },
        html: { type: 'string', description: 'Inline HTML document or fragment. Keep it small; large documents belong in a file.' },
        path: { type: 'string', description: 'Path to an HTML document (.html, .htm, or .xhtml; workspace relative or absolute). Preferred for real interfaces.' },
        css: { type: 'string', description: 'Extra CSS always merged into the document, whatever the source (html, path, or template).' },
        js: { type: 'string', description: 'Extra script always merged into the document, whatever the source (html, path, or template).' },
        placement: {
          type: 'string',
          enum: PLACEMENTS,
          description:
            'Where the interface lives. Defaults to what the document declares for itself (a dsh-htmlui meta tag or data-dsh-htmlui-placement attribute), otherwise inline.',
        },
        size: { type: 'string', description: 'Optional geometry, e.g. "520x360" or "520x360+80+60" for a float window.' },
        template: { type: 'string', description: 'Template name to instantiate instead of html/path. When several sources are passed, template wins and the others are reported as ignored.' },
        variables: {
          type: 'object',
          additionalProperties: true,
          description: 'Placeholder values for {{name}} tokens when rendering from a template.',
        },
      },
      required: ['op'],
      additionalProperties: false,
    },
    output: {
      schema: uiOutputSchema,
      render: (_args, value) => [{ type: 'text', text: renderAck(value) }],
      presentationMeta: (_args, value) => uiMeta(value),
    },
    async execute(args, exec) {
      const op = String(args?.op ?? '');
      const cwd = exec?.agent?.session?.header?.cwd;
      try {
        if (op === 'list') {
          const sessionId = resolveSessionId(undefined, exec);
          const all = sessionId === undefined ? store.listUis() : store.listUis(sessionId);
          // A session holds at most MAX_UI_PER_SESSION, and the model needs every id
          // to be able to close one; truncation is stated rather than silent.
          const shown = all.slice(0, MAX_UI_PER_SESSION);
          const summary = `${shown.map(recordSummary).join(' | ')}${
            all.length > shown.length ? ` …(+${all.length - shown.length} more)` : ''
          }`;
          return { ok: true, op, count: all.length, summary, sessionId: sessionId ?? '' };
        }
        if (op === 'close') {
          const id = String(args?.id ?? '');
          if (id.length === 0) return { ok: false, op, error: 'id is required', hint: 'call html_ui op=list' };
          const sessionId = resolveSessionId(undefined, exec);
          const owned = readOwnedUi(id, sessionId);
          if (owned.error !== undefined) return { ok: false, op, error: owned.error, hint: owned.hint };
          const closed = closeUi(id);
          if (closed === undefined) return { ok: false, op, error: `unknown ui id: ${id}`, hint: 'call html_ui op=list' };
          return { ok: true, op, uiId: id, title: closed.title ?? '', placement: closed.placement ?? '' };
        }
        if (op !== 'render' && op !== 'update') {
          return { ok: false, op: op.length > 0 ? op : 'unknown', error: 'unsupported op', hint: 'use render, update, close, or list' };
        }
        const sessionId = resolveSessionId(undefined, exec);
        if (sessionId === undefined) {
          return { ok: false, op, error: 'no session in tool context', hint: 'this tool must run inside a session' };
        }
        let own = sessionId;
        if (op === 'update') {
          const owned = readOwnedUi(String(args?.id ?? ''), sessionId);
          if (owned.error !== undefined) return { ok: false, op, error: owned.error, hint: owned.hint };
          own = owned.record.meta.sessionId;
        }
        const count = store.listUis(own).length;
        if (op === 'render' && count >= MAX_UI_PER_SESSION) {
          return {
            ok: false,
            op,
            error: `this session already holds ${count} interfaces`,
            hint: 'close one with html_ui op=close, or update an existing ui id',
          };
        }
        const source = readSourceInput(args ?? {}, cwd);
        if (source === undefined) {
          return { ok: false, op, error: 'nothing to render', hint: 'pass html, path, or template' };
        }
        // The cap applies to what gets stored, not only to what was read: a file at
        // the limit plus a large inline css and js would otherwise exceed it.
        if (byteLength(source.source) > MAX_DOCUMENT_BYTES) {
          return {
            ok: false,
            op,
            error: `composed document is larger than ${MAX_DOCUMENT_BYTES} bytes`,
            hint: 'trim the inline css/js, or keep the document in the file you pass as path',
          };
        }
        // A document may declare its own placement, size, and title; an explicit
        // tool argument always wins, and an unusable value falls back to the
        // default rather than failing the call.
        const declared = readDocumentDeclaration(source.source);
        const input = {
          sessionId: own,
          title:
            typeof args?.title === 'string' && args.title.length > 0
              ? args.title.slice(0, 200)
              : typeof declared.title === 'string'
                ? declared.title.slice(0, 200)
                : undefined,
          // The request wins, then what the document declares, then the project's own
          // manifest — which is where the reader's answer in the adopt form lands.
          placement:
            normalizePlacement(args?.placement) ?? normalizePlacement(declared.placement) ?? normalizePlacement(source.templatePlacement),
          size: normalizeSize(args?.size) ?? normalizeSize(declared.size),
          security: normalizeSecurity(args?.security) ?? normalizeSecurity(declared.security) ?? normalizeSecurity(source.templateSecurity) ?? 'strict',
          // The slots the document declares, or the project's own list when the document names
          // none — the same precedence the other declarations follow.
          storeSlots: declared.store !== undefined ? normalizeSlotNames(declared.store) : normalizeSlotNames(source.templateSlots),
          origin: source.origin,
          template: source.template,
          sourcePath: source.sourcePath,
          source: source.source,
        };
        const meta = op === 'update' ? updateUi(String(args.id), input) : createUi(input);
        return {
          ok: true,
          op,
          uiId: meta.id,
          title: meta.title ?? '',
          placement: meta.placement ?? 'inline',
          size: formatSize(meta.size),
          sessionId: meta.sessionId,
          url: publicRecord(meta).url,
          bytes: meta.bytes,
          revision: meta.revision,
          // Reported so a caller can see which level an interface is running at — the
          // effective one, projects included, because that is what will be enforced.
          security: effectiveSecurity(meta),
          template: meta.template ?? '',
          // Named so the model can see which shared slots this interface reads and writes.
          store: (meta.storeSlots ?? []).join(','),
          // Named so the model can see what its arguments actually did: which inline parts were
          // merged, and which arguments this call did not use (a source key loses to the one that
          // won, `variables` only mean something with a template).
          merged: (source.merged ?? []).join(','),
          ignored: (source.ignored ?? []).join(','),
          // A hint only when there is something to say: an empty member is noise in every result.
          ...(source.ignored === undefined || source.ignored.length === 0
            ? {}
            : {
                hint: `ignored ${source.ignored.join(', ')}: the ${source.origin === 'inline' ? 'html' : source.origin === 'file' ? 'path' : 'template'} source wins — pass one source per call`,
              }),
        };
      } catch (error) {
        const message = String(error?.message ?? error);
        return {
          ok: false,
          op: op.length > 0 ? op : 'unknown',
          error: message,
          hint: /maxInlineBytes/u.test(message) ? 'write the document to a file and call html_ui with path' : undefined,
        };
      }
    },
  };

  const templateTool = {
    name: 'html_ui_template',
    description:
      'Save, list, remove, or reuse reusable HTML UI templates. A template is a full HTML document stored under the plugin data root, so it survives sessions and can be instantiated later with html_ui op=render template=<name>. Use save with ui_id to freeze a working interface.',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['save', 'list', 'show', 'remove'] },
        name: { type: 'string', description: 'Template name (lowercase letters, digits, dot, dash, underscore).' },
        ui_id: { type: 'string', description: 'Existing interface to freeze when saving. Accepted as `id` too, since the html_ui tool names it that way.' },
        html: { type: 'string', description: 'Inline HTML to save when no ui_id is given.' },
        path: { type: 'string', description: 'HTML document to save when no ui_id is given (.html, .htm, or .xhtml).' },
        description: { type: 'string', description: 'Optional note describing the template.' },
      },
      required: ['op'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          op: { type: 'string' },
          name: { type: 'string' },
          count: { type: 'number' },
          summary: { type: 'string' },
          bytes: { type: 'number' },
          error: { type: 'string' },
          hint: { type: 'string' },
        },
        required: ['ok', 'op'],
        additionalProperties: false,
      },
      // The harness uses this return value as the result's content blocks, so it must
      // be an array of blocks — not a string. Returning a string made every call to
      // this tool fail with "content.some is not a function", which no test caught
      // because they call `execute` and never `render`.
      render: (_args, value) => [{ type: 'text', text: renderTemplateAck(value) }],
      presentationMeta: (_args, value) =>
        lossless({
          htmlui: value.ok === true,
          op: `template-${value.op}`,
          template: value.name,
          count: value.count,
          bytes: value.bytes,
        }),
    },
    async execute(args, exec) {
      const op = String(args?.op ?? '');
      const cwd = exec?.agent?.session?.header?.cwd;
      try {
        if (op === 'list') {
          const all = store.listTemplates();
          const shown = all.slice(0, 40);
          const names = shown.map((t) => `${t.slug}${t.description !== undefined && t.description !== '' ? `(${t.description})` : ''}`);
          return {
            ok: true,
            op,
            count: all.length,
            summary: `${names.join(' | ')}${all.length > shown.length ? ` …(+${all.length - shown.length} more)` : ''}`,
          };
        }
        if (op === 'show') {
          const slug = slugify(args?.name);
          if (slug === undefined) return { ok: false, op, error: 'invalid template name' };
          const template = store.readTemplate(slug);
          if (template === undefined) return { ok: false, op, error: `unknown template: ${slug}`, hint: 'call op=list' };
          return {
            ok: true,
            op,
            name: slug,
            // The file is the truth; a stored byte count is only a cache.
            bytes: byteLength(template.source),
            summary: String(template.meta.description ?? '').slice(0, 400),
          };
        }
        if (op === 'remove') {
          const slug = slugify(args?.name);
          if (slug === undefined) return { ok: false, op, error: 'invalid template name' };
          const removed = store.removeTemplate(slug);
          if (!removed) return { ok: false, op, error: `unknown template: ${slug}` };
          return { ok: true, op, name: slug };
        }
        if (op !== 'save') {
          return { ok: false, op: op.length > 0 ? op : 'unknown', error: 'unsupported op', hint: 'use save, list, show, or remove' };
        }
        const slug = slugify(args?.name);
        if (slug === undefined) {
          return { ok: false, op, error: 'a valid name is required', hint: 'lowercase letters, digits, dot, dash, underscore' };
        }
        if (store.listTemplates().length >= MAX_TEMPLATES && store.readTemplate(slug) === undefined) {
          return { ok: false, op, error: `template store holds ${MAX_TEMPLATES} entries`, hint: 'remove one first' };
        }
        let source;
        // `id` is accepted as well: the html_ui tool names this field that way, and
        // a model carrying the name across is not making a mistake worth failing.
        const sourceUiId = typeof args?.ui_id === 'string' && args.ui_id.length > 0
          ? args.ui_id
          : typeof args?.id === 'string' && args.id.length > 0
            ? args.id
            : undefined;
        if (sourceUiId !== undefined) {
          const owned = readOwnedUi(sourceUiId, resolveSessionId(undefined, exec));
          if (owned.error !== undefined) return { ok: false, op, error: owned.error, hint: owned.hint };
          source = owned.record.source;
        } else if (typeof args?.path === 'string' && args.path.trim().length > 0) {
          source = readTextCapped(resolveHtmlInputPath(args.path, cwd), MAX_DOCUMENT_BYTES);
        } else if (typeof args?.html === 'string' && args.html.trim().length > 0) {
          if (byteLength(args.html) > maxInlineBytes) {
            return { ok: false, op, error: `inline html exceeds maxInlineBytes (${maxInlineBytes})`, hint: 'write the file and pass path' };
          }
          source = args.html;
        } else {
          return { ok: false, op, error: 'nothing to save', hint: 'pass ui_id, html, or path' };
        }
        const saved = store.writeTemplate(
          {
            slug,
            name: slug,
            description: typeof args?.description === 'string' ? args.description.slice(0, 400) : '',
            bytes: byteLength(source),
            updatedAt: Date.now(),
          },
          source,
        );
        if (saved.ok !== true) {
          return {
            ok: false,
            op,
            error: saved.error ?? 'could not save the template',
            hint: 'the templates directory is set from the new-project dialog (⟨+⟩ New HTML)',
          };
        }
        return { ok: true, op, name: slug, bytes: byteLength(source) };
      } catch (error) {
        return { ok: false, op: op.length > 0 ? op : 'unknown', error: String(error?.message ?? error) };
      }
    },
  };

  // ------------------------------------------------------------------ routes

  function handleTicket(req, res) {
    const fetchSite = req.headers['sec-fetch-site'];
    if (typeof fetchSite === 'string' && fetchSite === 'cross-site') {
      sendJson(res, 403, { ok: false, error: 'cross-site ticket request' });
      return;
    }
    readJsonBody(req, MAX_BODY_BYTES)
      .then((body) => {
        const uiId = String(body.uiId ?? '');
        const current = UI_ID_RE.test(uiId) ? store.readUi(uiId) : undefined;
        if (current === undefined) {
          sendJson(res, 404, { ok: false, error: `unknown ui id: ${uiId}` });
          return;
        }
        // Minting is rate limited per document. The carrier trusts the loopback
        // boundary (see Security in the README): it cannot tell the page from any
        // other local caller, so it bounds what one caller can do instead.
        if (!takeToken(uiId)) {
          sendJson(res, 429, { ok: false, error: 'rate limited', hint: 'too many ticket requests for this interface' });
          return;
        }
        const theme = body.theme === 'dark' ? 'dark' : body.theme === 'light' ? 'light' : undefined;
        sendJson(res, 200, { ok: true, ui: publicRecord(current.meta), url: documentUrl(uiId, theme, current.meta.revision, effectiveSecurity(current.meta)) });
      })
      .catch((error) => sendJson(res, 400, { ok: false, error: String(error?.message ?? error) }));
  }

  function handleList(req, res) {
    readJsonBody(req, MAX_BODY_BYTES)
      .then((body) => {
        // The page always knows which session it is showing; an unscoped list would
        // hand one caller every session's records. The model's own cross-session
        // view is the html_ui op=list tool, not this route.
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        if (sessionId.length === 0) {
          sendJson(res, 400, { ok: false, error: 'a sessionId is required' });
          return;
        }
        const all = store.listUis(sessionId).slice(0, MAX_UI_PER_SESSION);
        sendJson(res, 200, { ok: true, count: all.length, uis: all.map(publicRecord) });
      })
      .catch((error) => sendJson(res, 400, { ok: false, error: String(error?.message ?? error) }));
  }

  /**
   * The template catalogue, for the page rather than the model: the drawer in the
   * composer lists these, and applying one creates an interface with no model
   * round trip at all.
   */
  function handleTemplates(req, res) {
    readJsonBody(req, MAX_BODY_BYTES)
      .then(() => {
        const all = store.listTemplates();
        const settings = store.readSettings();
        const allowedBackends = new Set(settings.backendProjects);
        const placementMemory = settings.placementMemory;
        sendJson(res, 200, {
          ok: true,
          // The catalogue is read from disk on every open, and the directory it reads is
          // reported with it: the page shows the reader where their templates come from
          // instead of leaving it to a document.
          dir: settings.templatesDir,
          configured: settings.templatesDir !== undefined,
          asked: settings.templatesAsked === true,
          // Files the reader copied in that are not projects yet. Reporting them is what
          // turns "my file did nothing" into a question with a button on it.
          candidates: store.listTemplateCandidates(),
          count: all.length,
          templates: all.map((template) => ({
            slug: String(template.slug ?? ''),
            name: String(template.name ?? template.slug ?? ''),
            description: String(template.description ?? ''),
            // The edit form opens with these filled in, so the page needs them too.
            placement: normalizePlacement(template.placement),
            // The way this project was last opened, so a restore can use it: a record's placement is
            // the reader's choice at that moment, and the manifest's is only the default.
            placementLast: placementMemory[String(template.slug ?? '')],
            security: securityOf(template),
            bundled: template.bundled === true,
            // The project's icon: the name a manifest declared, and the file it named, already
            // read into a data URL. A manifest may name one of the shipped icons instead, which
            // the page resolves itself, so the name travels either way.
            icon: typeof template.icon === 'string' ? template.icon : undefined,
            iconSrc: typeof template.iconSrc === 'string' ? template.iconSrc : undefined,
            bytes: Number.isFinite(template.bytes) ? template.bytes : 0,
            // A backend is more than one fact, and the page shows them all: whether the project
            // ships one, whether the reader allowed it to run here, whether it stays loaded after
            // its panel is gone, and whether it is loaded at this moment.
            backend: {
              declared: backends.declarationOf(template) !== undefined,
              allowed: allowedBackends.has(String(template.slug ?? '')),
              resident: store.residentFor(String(template.slug ?? ''), backends.declarationOf(template) !== undefined),
              loaded: loadedSlugs().has(String(template.slug ?? '')),
            },
          })),
        });
      })
      .catch((error) => sendJson(res, 400, { ok: false, error: String(error?.message ?? error) }));
  }

  /** Point the catalogue at the reader's own directory, or clear it. */
  function handleTemplatesDir(req, res) {
    readJsonBody(req, MAX_BODY_BYTES)
      .then((body) => {
        if (body.asked === true) {
          store.markTemplatesAsked();
          const settings = store.readSettings();
          sendJson(res, 200, { ok: true, dir: settings.templatesDir, configured: settings.templatesDir !== undefined });
          return;
        }
        const result = store.setTemplatesDir(typeof body.dir === 'string' ? body.dir : '');
        if (result.ok !== true) {
          sendJson(res, 400, { ok: false, error: result.error });
          return;
        }
        sendJson(res, 200, { ok: true, dir: result.dir, configured: result.configured, count: store.listTemplates().length });
      })
      .catch((error) => sendJson(res, 400, { ok: false, error: String(error?.message ?? error) }));
  }

  /** Adopt a folder or a loose file the reader copied in as a project. */
  function handleTemplatesAdopt(req, res) {
    readJsonBody(req, MAX_BODY_BYTES)
      .then((body) => {
        const result = store.adoptTemplateCandidate(typeof body.name === 'string' ? body.name : '', body.meta);
        if (result.ok !== true) {
          sendJson(res, 400, { ok: false, error: result.error });
          return;
        }
        sendJson(res, 200, { ok: true, name: result.name, slug: result.slug, kind: result.kind, count: store.listTemplates().length });
      })
      .catch((error) => sendJson(res, 400, { ok: false, error: String(error?.message ?? error) }));
  }

  /** Delete one project, folder and all. The dialog asks twice before it calls this. */
  function handleTemplateRemove(req, res) {
    readJsonBody(req, MAX_BODY_BYTES)
      .then((body) => {
        const result = store.deleteProject(body.slug);
        if (result.ok !== true) {
          sendJson(res, 400, { ok: false, error: result.error });
          return;
        }
        sendJson(res, 200, { ok: true, slug: result.slug, count: store.listTemplates().length });
      })
      .catch((error) => sendJson(res, 400, { ok: false, error: String(error?.message ?? error) }));
  }

  /** Give a project an icon of the reader's choosing, or take its icon away. */
  function handleTemplateIcon(req, res) {
    readJsonBody(req, MAX_BODY_BYTES)
      .then((body) => {
        const slug = slugify(body.slug);
        if (slug === undefined) {
          sendJson(res, 400, { ok: false, error: 'a project id is required' });
          return;
        }
        const result = store.setProjectIcon(slug, body.dataUrl, { remove: body.remove === true });
        if (result.ok !== true) {
          sendJson(res, 400, { ok: false, error: result.error });
          return;
        }
        sendJson(res, 200, { ok: true, slug, icon: result.icon });
      })
      .catch((error) => sendJson(res, 400, { ok: false, error: String(error?.message ?? error) }));
  }

  /** Apply one template to a session straight from the page. */
  function handleTemplateRender(req, res) {
    readJsonBody(req, MAX_BODY_BYTES)
      .then((body) => {
        const slug = slugify(body.template);
        const sessionId = typeof body.sessionId === 'string' && body.sessionId.length > 0 ? body.sessionId : undefined;
        if (slug === undefined) {
          sendJson(res, 400, { ok: false, error: 'a valid template name is required' });
          return;
        }
        if (sessionId === undefined) {
          sendJson(res, 400, { ok: false, error: 'a sessionId is required' });
          return;
        }
        if (store.listUis(sessionId).length >= MAX_UI_PER_SESSION) {
          sendJson(res, 409, { ok: false, error: `this session already holds ${MAX_UI_PER_SESSION} interfaces` });
          return;
        }
        const template = store.readTemplate(slug);
        if (template === undefined) {
          sendJson(res, 404, { ok: false, error: `unknown template: ${slug}` });
          return;
        }
        const variables = body.variables !== null && typeof body.variables === 'object' && !Array.isArray(body.variables) ? body.variables : {};
        let source = template.source;
        for (const [key, value] of Object.entries(variables)) {
          source = source.split(`{{${key}}}`).join(String(value));
        }
        const declared = readDocumentDeclaration(source);
        // The request wins, then what the document declares, then the project's own manifest —
        // which is where the reader's answer in the adopt form lands.
        const placement =
          normalizePlacement(body.placement) ?? normalizePlacement(declared.placement) ?? normalizePlacement(template.meta.placement);
        // Remember where it was opened: the record knows this too, but the record is exactly what a
        // reader can close, and reopening "the way it was" then has nothing left to ask.
        if (placement !== undefined) store.setTemplatePlacement(slug, placement);
        const meta = createUi({
          sessionId,
          title:
            typeof body.title === 'string' && body.title.length > 0
              ? body.title.slice(0, 200)
              : typeof declared.title === 'string'
                ? declared.title.slice(0, 200)
                : String(template.meta.name ?? slug),
          // The request wins, then what the document declares, then the project's own
          // manifest — which is where the reader's answer in the adopt form lands.
          placement,
          size: normalizeSize(body.size) ?? normalizeSize(declared.size),
          // Request, then the document, then the project's own level — the same ladder
          // the placement takes, so a project can carry its own security level.
          security: normalizeSecurity(body.security) ?? normalizeSecurity(declared.security) ?? normalizeSecurity(template.meta.security) ?? 'strict',
          // The document's own list wins, then the project's manifest — the same order as the
          // other declarations, so a project can carry its slots with it.
          storeSlots: declared.store !== undefined ? normalizeSlotNames(declared.store) : normalizeSlotNames(template.meta.store ?? template.meta.storeSlots),
          origin: 'template',
          template: slug,
          source,
        });
        sendJson(res, 200, { ok: true, ui: publicRecord(meta) });
      })
      .catch((error) => sendJson(res, 400, { ok: false, error: String(error?.message ?? error) }));
  }

  /**
   * The policy for one document, at its own security level.
   *
   * A sandboxed frame without `allow-same-origin` has an *opaque* origin, and an opaque
   * origin matches no URL: `'self'` would allow nothing, which would block the injected
   * bridge script (`window.dshHTML` would simply not exist) and could make the frame
   * refuse to display at all. Every same-origin allowance therefore names this request's
   * own host explicitly.
   *
   * Higher levels widen this deliberately and only where a real project needs it: the
   * plugin's own host is always allowed, and `open`/`unsafe` add the wider web.
   */
  function contentSecurityPolicy(req, security) {
    const host = String(req.headers.host ?? '');
    // Two carriers, one policy: a browser page reaches this route under the loopback host, while
    // Desktop forwards the same request from a page that keeps `dsh-app://app` as its origin. Both
    // must be named, or the Desktop frame is refused by `frame-ancestors` and its bridge by
    // `script-src` — a white panel with a CSP error in the console.
    const selfOrigin = [
      host.length > 0 ? `http://${host}` : '',
      host.length > 0 ? `https://${host}` : '',
      DESKTOP_APP_ORIGIN,
    ]
      .filter((entry) => entry.length > 0)
      .join(' ');
    const wide = security === 'open' || security === 'unsafe';
    const web = wide ? 'https: http:' : '';
    const sockets = wide ? 'ws: wss:' : '';
    return [
      "default-src 'none'",
      `script-src 'unsafe-inline' 'unsafe-eval' blob: ${selfOrigin} ${web}`.trim(),
      `style-src 'unsafe-inline' ${selfOrigin} ${web}`.trim(),
      `img-src ${selfOrigin} data: blob: https: http:`.trim(),
      `media-src ${selfOrigin} data: blob: https: http:`.trim(),
      `font-src ${selfOrigin} data: ${web}`.trim(),
      `connect-src ${selfOrigin} ${web} ${sockets}`.trim(),
      // A project's own page may embed another page of its own — a weather widget beside
      // a wallpaper, say. Without this, `default-src 'none'` blocks every nested frame and
      // the missing file looks like a server problem. Frames of the project's own origin
      // are allowed from `local` up; the wider web only from `open`/`unsafe`.
      `frame-src ${selfOrigin} ${web}`.trim(),
      `child-src ${selfOrigin} ${web} ${wide ? 'blob:' : ''}`.trim(),
      `frame-ancestors ${selfOrigin}`.trim(),
      "base-uri 'none'",
      "form-action 'none'",
    ].join('; ');
  }

  function handleDocument(req, res, url) {
    const pathname = url.pathname.slice(`${ROUTE_PREFIX}/ui/`.length);
    const uiId = pathname.split('/')[0];
    const token = url.searchParams.get('t') ?? '';
    if (!tokenMatches(uiId, token)) {
      sendText(res, 403, 'forbidden');
      return;
    }
    const current = store.readUi(uiId);
    if (current === undefined) {
      sendText(res, 404, 'not found');
      return;
    }
    return serveDocument(req, res, url, current, uiId, token);
  }

  /** Content types for the handful of files a project serves beside its document. */
  const FILE_TYPES = {
    html: 'text/html; charset=utf-8',
    htm: 'text/html; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    mjs: 'text/javascript; charset=utf-8',
    css: 'text/css; charset=utf-8',
    json: 'application/json; charset=utf-8',
    map: 'application/json; charset=utf-8',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    ico: 'image/x-icon',
    woff: 'font/woff',
    woff2: 'font/woff2',
    ttf: 'font/ttf',
    otf: 'font/otf',
    wasm: 'application/wasm',
    txt: 'text/plain; charset=utf-8',
    md: 'text/plain; charset=utf-8',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    pdf: 'application/pdf',
  };

  function fileTypeFor(name) {
    const match = /\.([a-z0-9]+)$/iu.exec(name);
    return match === null ? 'application/octet-stream' : (FILE_TYPES[match[1].toLowerCase()] ?? 'application/octet-stream');
  }

  /**
   * Serve one project's own files beside its document.
   *
   * `local` and above exist for exactly this: a project the reader imported brings its
   * own `app.js`, stylesheet, fonts and images, and a single-document route made every
   * one of those a 404 — which reads as "my project does not run". The document itself is
   * served at `.../index.html` so every relative reference in it resolves here.
   *
   * The path is resolved inside the project folder and refused if it escapes, and a
   * `strict` project serves nothing at all.
   */
  /**
   * The reader's answer about one project's backend.
   *
   * Refusing is also the way a running backend is stopped: the allowance is read on every call, so
   * taking it away takes effect on the next one, and the loaded module is dropped here so nothing
   * keeps running behind a decision that was reversed.
   */
  function handleTemplateBackend(req, res) {
    readJsonBody(req, MAX_BODY_BYTES)
      .then((body) => {
        const slug = typeof body.slug === 'string' ? body.slug.trim() : '';
        if (!TEMPLATE_SLUG_RE.test(slug)) {
          sendJson(res, 400, { ok: false, error: 'a valid project id is required' });
          return;
        }
        const template = store.readTemplate(slug);
        if (template === undefined) {
          sendJson(res, 404, { ok: false, error: `no such project: ${slug}` });
          return;
        }
        const declared = backends.declarationOf(template.meta) !== undefined;
        if (body.allowed !== undefined) {
          const result = store.setBackendAllowed(slug, body.allowed === true);
          if (result.ok !== true) {
            sendJson(res, 400, { ok: false, error: result.error });
            return;
          }
        }
        if (body.resident !== undefined) {
          const result = store.setBackendResident(slug, body.resident === true);
          if (result.ok !== true) {
            sendJson(res, 400, { ok: false, error: result.error });
            return;
          }
        }
        // Both answers are about lifetime as well as permission, so a reversed answer drops the
        // module right here. Leaving it to "the next call" is the same as never for a backend that
        // is resident precisely because nothing calls it.
        const allowed = store.readSettings().backendProjects.includes(slug);
        const resident = store.residentFor(slug, declared);
        if (allowed !== true) backends.forget(slug, 'revoked');
        else if (resident !== true) backends.forget(slug, 'residency off');
        sendJson(res, 200, { ok: true, slug, declared, allowed, resident, loaded: loadedSlugs().has(slug) });
      })
      .catch((error) => sendJson(res, 400, { ok: false, error: String(error?.message ?? error) }));
  }

  /**
   * Stop a project's backend without touching the reader's answer about it.
   *
   * This is the brake that residency makes necessary: a resident backend is, by definition, one
   * that nothing calls, so "the next call will notice" can never stop it. Stopping is therefore its
   * own act, separate from revoking the allowance — the reader may well want the project to keep
   * its permission while this particular run ends. Opening the panel again loads it again.
   */
  function handleBackendStop(req, res) {
    readJsonBody(req, MAX_BODY_BYTES)
      .then((body) => {
        const slug = typeof body.slug === 'string' ? body.slug.trim() : '';
        if (!TEMPLATE_SLUG_RE.test(slug)) {
          sendJson(res, 400, { ok: false, error: 'a valid project id is required' });
          return;
        }
        const template = store.readTemplate(slug);
        const declared = template !== undefined && backends.declarationOf(template.meta) !== undefined;
        const stopped = backends.forget(slug, 'stopped by the reader');
        const settings = store.readSettings();
        sendJson(res, 200, {
          ok: true,
          slug,
          stopped,
          declared,
          allowed: settings.backendProjects.includes(slug),
          resident: store.residentFor(slug, declared),
        });
      })
      .catch((error) => sendJson(res, 400, { ok: false, error: String(error?.message ?? error) }));
  }

  /**
   * One call into a project's backend, from one of that project's own documents.
   *
   * The document is identified by its UI id plus its capability token, exactly as the document and
   * project-file routes are; the project is then read from that record rather than from anything
   * the caller sent. A document can therefore only ever reach its own project's backend.
   */
  async function handleApp(req, res, url, method) {
    try {
      const rest = url.pathname.slice(APP_PREFIX.length);
      const parts = rest.split('/').filter((part) => part.length > 0);
      const uiId = parts.shift();
      const wanted = parts.join('/');
      const token = url.searchParams.get('t') ?? '';
      if (uiId === undefined || uiId.length === 0 || !tokenMatches(uiId, token)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      const current = store.readUi(uiId);
      if (current === undefined) {
        sendJson(res, 404, { ok: false, error: 'not found' });
        return;
      }
      const slug = typeof current.meta.template === 'string' ? current.meta.template : undefined;
      if (slug === undefined) {
        sendJson(res, 404, { ok: false, error: 'this interface has no project backend' });
        return;
      }
      if (!takeToken(uiId, READ_BUCKET)) {
        sendJson(res, 429, { ok: false, error: 'too many backend calls' });
        return;
      }
      let body = '';
      if (method === 'POST') {
        try {
          body = await readBody(req, APP_MAX_BYTES);
        } catch (error) {
          sendJson(res, 413, { ok: false, error: String(error?.message ?? error) });
          return;
        }
      }
      const headers = {};
      for (const name of APP_VISIBLE_HEADERS) {
        const value = req.headers[name];
        if (typeof value === 'string') headers[name] = value;
      }
      const query = {};
      for (const [key, value] of url.searchParams) {
        if (key !== 't') query[key] = value;
      }
      const answer = await backends.call(slug, {
        method,
        // The path *within* the backend, so `app('status')` arrives as `status` — the project
        // decides what its own routes are, and a leading slash is not a difference worth keeping.
        path: wanted,
        query,
        headers,
        body,
        uiId,
        sessionId: current.meta.sessionId ?? '',
        slug,
        pluginVersion: PLUGIN_VERSION,
        json: () => {
          try {
            return body.trim().length === 0 ? null : JSON.parse(body);
          } catch {
            return undefined;
          }
        },
      });
      sendBackendAnswer(res, answer);
    } catch (error) {
      logger?.warn?.(`dsh-htmlui: backend call failed: ${error?.message ?? error}`);
      try {
        sendJson(res, 500, { ok: false, error: 'internal error' });
      } catch {
        /* the socket is already gone */
      }
    }
  }

  /** Send what a backend returned, holding it to the same size cap as everything else here. */
  function sendBackendAnswer(res, answer) {
    if (answer.status === 204) {
      res.writeHead(204, { 'cache-control': 'no-store' });
      res.end();
      return;
    }
    const payload = answer.type === 'application/json' ? JSON.stringify(answer.body) : answer.body;
    if (typeof payload !== 'string' && Buffer.isBuffer(payload) !== true) {
      sendJson(res, 500, { ok: false, error: 'the backend answered with something this route cannot send' });
      return;
    }
    // Measured on what will actually be sent. A Buffer is binary: decoding it to a string just to
    // count it both mangles the measurement (bytes that are not valid UTF-8 come back as U+FFFD and
    // inflate it) and copies up to 4 MiB for nothing. `payload.length` is the byte count, exactly.
    const answerBytes = typeof payload === 'string' ? byteLength(payload) : payload.length;
    if (answerBytes > APP_MAX_BYTES) {
      sendJson(res, 502, { ok: false, error: `the backend answered with more than ${APP_MAX_BYTES} bytes` });
      return;
    }
    if (answer.type === 'application/json') {
      sendJson(res, answer.status, answer.body);
      return;
    }
    res.writeHead(answer.status, {
      'content-type': answer.type,
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(payload),
      'x-content-type-options': 'nosniff',
      'access-control-allow-origin': '*',
    });
    res.end(payload);
  }

  function handleFiles(req, res, url) {
    const rest = url.pathname.slice(`${ROUTE_PREFIX}/files/`.length);
    const parts = rest.split('/').filter((part) => part.length > 0);
    const uiId = parts.shift();
    // The capability arrives as the first path segment — that is how a relative
    // subresource reference carries it, because such a request has no query string of its
    // own — or as the query, when the frame itself was opened. Both are checked the same.
    const pathToken = parts.length > 0 && tokenMatches(uiId, parts[0]) ? parts.shift() : undefined;
    const capability = pathToken ?? url.searchParams.get('t') ?? '';
    const wanted = parts.length === 0 ? 'index.html' : parts.join('/');
    if (uiId === undefined || uiId.length === 0 || !tokenMatches(uiId, capability)) {
      sendText(res, 403, 'forbidden');
      return;
    }
    const current = store.readUi(uiId);
    if (current === undefined) {
      sendText(res, 404, 'not found');
      return;
    }
    const security = effectiveSecurity(current.meta);
    if (security === 'strict') {
      sendText(res, 404, 'not found');
      return;
    }
    // The document itself, composed exactly as the plain route composes it: same bridge,
    // same handshake, same policy for its level.
    if (wanted === 'index.html' || wanted === '') {
      return serveDocument(req, res, url, current, uiId, capability);
    }
    const template = typeof current.meta.template === 'string' ? store.readTemplate(current.meta.template) : undefined;
    if (template === undefined) {
      sendText(res, 404, 'not found');
      return;
    }
    const root = dirname(template.documentPath);
    const resolved = resolve(root, wanted.replace(/\\/gu, '/'));
    if (resolved !== root && !resolved.startsWith(`${root}${sep}`)) {
      sendText(res, 403, 'forbidden');
      return;
    }
    let data;
    try {
      data = readFileSync(resolved);
    } catch {
      sendText(res, 404, 'not found');
      return;
    }
    res.writeHead(200, {
      'content-type': fileTypeFor(resolved),
      // The document is always read fresh, so an edit shows up on the next load. Everything
      // else — a wallpaper's 5 MB image, a 75 MB video — is cached, because a project's
      // layer is remounted on every view switch and re-downloading all of that each time is
      // what "the page keeps loading it" was.
      'cache-control': /\.html?$/iu.test(resolved) ? 'no-store' : 'private, max-age=300',
      'content-length': data.length,
      'access-control-allow-origin': '*',
    });
    res.end(data);
  }

  function serveDocument(req, res, url, current, uiId, token) {
    const state = store.readState(current.meta.sessionId ?? '');
    // The slots this document declared, read at compose time: a synchronous read on the page is
    // what lets a notebook paint its pages in the first frame instead of flashing empty. A slot
    // that was never written is `null`, so "declared but empty" is distinguishable from
    // "not declared" (which is not in the object at all).
    const slots = {};
    for (const name of normalizeSlotNames(current.meta.storeSlots)) {
      const slot = store.readSlot(name);
      slots[name] = slot === undefined ? { value: null, bytes: 0, updatedAt: null } : { value: slot.value, bytes: slot.bytes, updatedAt: slot.updatedAt };
    }
    const config = {
      pluginVersion: PLUGIN_VERSION,
      uiId,
      sessionId: current.meta.sessionId ?? '',
      title: current.meta.title ?? '',
      placement: current.meta.placement ?? 'inline',
      size: formatSize(current.meta.size),
      token,
      routeBase: ROUTE_PREFIX,
      initialTheme: url.searchParams.get('theme') === 'dark' ? 'dark' : 'light',
      state: state[uiId] ?? null,
      store: slots,
    };
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': contentSecurityPolicy(req, effectiveSecurity(current.meta)),
      'x-content-type-options': 'nosniff',
    });
    res.end(composeDocument(current.source, config));
  }

  function handleAsset(req, res, url) {
    const file = url.pathname.slice(`${ROUTE_PREFIX}/assets/`.length);
    if (file !== BRIDGE_FILE) {
      sendText(res, 404, 'not found');
      return;
    }
    let source;
    try {
      source = readFileSync(fileURLToPath(new URL(`./assets/${BRIDGE_FILE}`, import.meta.url)), 'utf8');
    } catch (error) {
      logger?.warn?.(`dsh-htmlui: bridge asset unavailable: ${error?.message ?? error}`);
      sendText(res, 500, 'bridge unavailable');
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'no-cache',
      'content-length': Buffer.byteLength(source),
      'access-control-allow-origin': '*',
    });
    res.end(source);
  }

  /**
   * The page's own event stream: what the manager listens to.
   *
   * `/events` belongs to one document and is authenticated by its capability token; the manager is
   * not a document, it is the shell, so this stream is a plain GET like `/ui/list` and the page's
   * origin is the whole guard. What it carries is no more than the list already returns — which
   * record opened, changed or closed in *this* session, and which project's process started or
   * stopped — so a manager that stays open is never showing a reading it has outgrown.
   */
  function handleWatch(req, res, url) {
    const sessionId = url.searchParams.get('sessionId') ?? '';
    if (sessionId.length === 0) {
      sendText(res, 400, 'sessionId is required');
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...corsHeaders(),
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    const client = { res, uiId: undefined, sessionId, shell: true, timer: undefined };
    client.timer = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        hub.remove(client);
        clearInterval(client.timer);
      }
    }, SSE_HEARTBEAT_MS);
    if (typeof client.timer.unref === 'function') client.timer.unref();
    const cleanup = () => {
      clearInterval(client.timer);
      hub.remove(client);
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('close', cleanup);
    hub.add(client);
  }

  function handleEvents(req, res, url) {
    const uiId = url.searchParams.get('uiId') ?? '';
    const token = url.searchParams.get('t') ?? '';
    if (!tokenMatches(uiId, token)) {
      sendText(res, 403, 'forbidden');
      return;
    }
    const current = store.readUi(uiId);
    if (current === undefined) {
      sendText(res, 404, 'not found');
      return;
    }
    const sessionId = current.meta.sessionId ?? '';
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...corsHeaders(),
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    const client = { res, uiId, sessionId, timer: undefined };
    client.timer = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        hub.remove(client);
        clearInterval(client.timer);
      }
    }, SSE_HEARTBEAT_MS);
    if (typeof client.timer.unref === 'function') client.timer.unref();
    const cleanup = () => {
      clearInterval(client.timer);
      hub.remove(client);
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('close', cleanup);
    hub.add(client);
  }

  function handleRpc(req, res) {
    // The widest body any rpc op may carry: a slot row of MAX_ROW_BYTES plus its JSON envelope.
    // Every other route keeps MAX_BODY_BYTES; per-op checks below still hold the narrow limits
    // (a slot value, the per-interface state) for the ops that have them.
    let rawBytes = 0;
    readJsonBody(req, ROWS_BODY_BYTES, (bytes) => {
      rawBytes = bytes;
    })
      .then(async (body) => {
        const uiId = String(body.uiId ?? '');
        const token = typeof body.t === 'string' ? body.t : '';
        if (!tokenMatches(uiId, token)) {
          sendJson(res, 403, { ok: false, error: 'invalid capability token' });
          return;
        }
        const current = store.readUi(uiId);
        if (current === undefined) {
          sendJson(res, 404, { ok: false, error: `unknown ui id: ${uiId}` });
          return;
        }
        const sessionId = current.meta.sessionId ?? '';
        const op = String(body.op ?? '');
        if (op === 'store') {
          // The shared store. A document may only touch the slots it declared — that is the whole
          // permission model — so a name that is not in this record's list is refused rather than
          // silently created. A slot has two layers: one small value that travels with the
          // document, and rows that are fetched when they are wanted.
          const name = String(body.name ?? '').trim().toLowerCase();
          const action = String(body.store ?? 'set');
          const declared = normalizeSlotNames(current.meta.storeSlots);
          const declares = (owner) => slotIsDeclared(name, owner);
          if (!SLOT_NAME_RE.test(name) || !declared.includes(name)) {
            sendJson(res, 403, {
              ok: false,
              error: `this interface did not declare the slot ${name.length > 0 ? name : '(unnamed)'}`,
              hint: 'declare it in the document: <meta name="dsh-htmlui" content="store=notes">',
            });
            return;
          }
          if (action === 'rows') {
            const sub = String(body.rows ?? '');
            if (!store.rowsAvailable()) {
              sendJson(res, 501, { ok: false, error: 'this runtime has no node:sqlite, so slot rows are unavailable', hint: 'use the slot value layer instead: dshHTML.store.set(name, value)' });
              return;
            }
            const key = typeof body.key === 'string' ? body.key : '';
            // Reads first: listing, searching, and fetching a row are ordinary work.
            if (sub === 'keys' || sub === 'search' || sub === 'get') {
              if (!takeToken(uiId, READ_BUCKET)) {
                sendJson(res, 429, { ok: false, error: 'rate limited', hint: 'this document is reading too quickly' });
                return;
              }
              if (sub === 'keys') {
                const offset = clampInt(body.offset, 0, 1_000_000, 0);
                const limit = clampInt(body.limit, 1, ROWS_PAGE_MAX, 200);
                sendJson(res, 200, Object.assign({ ok: true, op, store: 'rows', rows: 'keys', name }, store.rowsKeys(name, offset, limit)));
                return;
              }
              if (sub === 'search') {
                const text = typeof body.text === 'string' ? body.text.trim().slice(0, ROW_TEXT_MAX) : '';
                const limit = clampInt(body.limit, 1, ROW_SEARCH_MAX, 50);
                if (text.length === 0) {
                  sendJson(res, 200, { ok: true, op, store: 'rows', rows: 'search', name, rows: [] });
                  return;
                }
                sendJson(res, 200, Object.assign({ ok: true, op, store: 'rows', rows: 'search', name }, store.rowsSearch(name, text, limit)));
                return;
              }
              if (key.length === 0 || key.length > ROW_KEY_MAX) {
                sendJson(res, 400, { ok: false, error: `a row key must be 1..${ROW_KEY_MAX} characters` });
                return;
              }
              sendJson(res, 200, { ok: true, op, store: 'rows', rows: 'get', name, key, row: store.rowsGet(name, key) ?? null });
              return;
            }
            if (sub === 'set' || sub === 'remove') {
              if (key.length === 0 || key.length > ROW_KEY_MAX) {
                sendJson(res, 400, { ok: false, error: `a row key must be 1..${ROW_KEY_MAX} characters` });
                return;
              }
              if (!takeToken(uiId)) {
                sendJson(res, 429, { ok: false, error: 'rate limited', hint: 'this document is writing too quickly' });
                return;
              }
              if (sub === 'remove') {
                const removed = store.rowsRemove(name, key);
                hub.pushSlot(name, { slot: name, layer: 'rows', uiId, key, removed: true }, declares);
                sendJson(res, 200, { ok: true, op, store: 'rows', rows: 'remove', name, key, removed });
                return;
              }
              const value = body.value ?? null;
              const bytes = Buffer.byteLength(JSON.stringify(value ?? null), 'utf8');
              if (bytes > MAX_ROW_BYTES) {
                sendJson(res, 413, { ok: false, error: `row larger than ${MAX_ROW_BYTES} bytes`, hint: 'one row is one note, one record, one message' });
                return;
              }
              const title = typeof body.title === 'string' ? body.title.slice(0, ROW_TITLE_MAX) : '';
              const written = store.rowsSet(name, key, value, title);
              // Metadata only: a row's body can be megabytes, so the event carries the key and the
              // reader fetches what it wants. (The value layer is the opposite, and pushes its
              // value, because a value is small and has no other way to be read.)
              hub.pushSlot(name, { slot: name, layer: 'rows', uiId, key, bytes: written.bytes, updatedAt: written.updatedAt, removed: false }, declares);
              sendJson(res, 200, { ok: true, op, store: 'rows', rows: 'set', name, key, bytes: written.bytes, updatedAt: written.updatedAt });
              return;
            }
            sendJson(res, 400, { ok: false, error: `unsupported rows action: ${sub}`, hint: 'use keys, get, set, remove, or search' });
            return;
          }
          if (action === 'remove') {
            const existed = store.removeSlot(name);
            hub.pushSlot(name, { slot: name, layer: 'value', uiId, removed: true }, declares);
            sendJson(res, 200, { ok: true, op, store: action, name, removed: existed });
            return;
          }
          if (action !== 'set') {
            sendJson(res, 400, { ok: false, error: `unsupported store action: ${action}`, hint: 'use set, remove, or rows' });
            return;
          }
          const value = body.value ?? null;
          if (Buffer.byteLength(JSON.stringify(value ?? null), 'utf8') > MAX_SLOT_BYTES) {
            sendJson(res, 413, {
              ok: false,
              error: `slot value larger than ${MAX_SLOT_BYTES} bytes`,
              hint: 'a value travels inside the document, so it stays small: keep bulk data in slot rows (dshHTML.store.rows)',
            });
            return;
          }
          if (!takeToken(uiId)) {
            sendJson(res, 429, { ok: false, error: 'rate limited', hint: 'this document is writing too quickly' });
            return;
          }
          const written = store.writeSlot(name, value);
          // Every live document that declared the slot hears about it, in every session: two
          // panels showing the same notebook stay in step without either of them polling. The
          // value travels with the event, because a read only happens when a document is
          // composed — there is no second request that could fetch it.
          hub.pushSlot(name, { slot: name, layer: 'value', uiId, value: written.value, bytes: written.bytes, updatedAt: written.updatedAt, removed: false }, declares);
          sendJson(res, 200, { ok: true, op, store: action, name, bytes: written.bytes, updatedAt: written.updatedAt });
          return;
        }
        if (op === 'state') {
          const value = body.value ?? null;
          const encoded = JSON.stringify(value ?? null);
          if (Buffer.byteLength(encoded, 'utf8') > MAX_STATE_BYTES) {
            sendJson(res, 413, { ok: false, error: `state larger than ${MAX_STATE_BYTES} bytes` });
            return;
          }
          store.writeState(sessionId, uiId, value);
          sendJson(res, 200, { ok: true, op });
          return;
        }
        if (op === 'resize') {
          const size = normalizeSize(body.size);
          // A no-op resize must cost nothing: no write, no broadcast, no bucket.
          const unchanged = size === undefined || formatSize(size) === formatSize(current.meta.size);
          if (!unchanged) {
            if (!takeToken(uiId)) {
              sendJson(res, 429, { ok: false, error: 'rate limited', hint: 'this document is resizing too quickly' });
              return;
            }
            const meta = { ...current.meta, size, updatedAt: Date.now() };
            // Metadata only: resizing must never rewrite the document.
            store.writeUi(meta, undefined);
            hub.push(sessionId, 'ui', { action: 'update', ui: publicRecord(meta) });
          }
          sendJson(res, 200, { ok: true, op, size: formatSize(size) });
          return;
        }
        if (op === 'close') {
          closeUi(uiId);
          sendJson(res, 200, { ok: true, op });
          return;
        }
        if (op !== 'action') {
          sendJson(res, 400, { ok: false, error: `unsupported op: ${op}` });
          return;
        }
        const action = typeof body.action === 'string' && body.action.trim().length > 0 ? body.action.trim().slice(0, 200) : 'action';
        // The model sees at most 8000 characters of this payload, so an oversized action is refused
        // here — before the bucket is spent — instead of paying to stringify a body nobody reads.
        if (rawBytes > MAX_ACTION_BYTES) {
          sendJson(res, 413, {
            ok: false,
            error: `action body larger than ${MAX_ACTION_BYTES} bytes`,
            hint: 'send only what the model needs; it never sees more than the first 8000 characters',
          });
          return;
        }
        if (!takeToken(uiId)) {
          sendJson(res, 429, { ok: false, error: 'rate limited', hint: 'this document is sending actions too quickly' });
          return;
        }
        const data = body.data ?? null;
        let payloadText = '';
        try {
          payloadText = JSON.stringify(data ?? null) ?? 'null';
        } catch {
          payloadText = '"<unserializable>"';
        }
        if (payloadText.length > 8_000) payloadText = `${payloadText.slice(0, 8_000)}…`;
        const header = [
          `[html-ui:action] ui=${uiId} action=${JSON.stringify(action)}`,
          current.meta.title !== undefined && current.meta.title !== '' ? `title=${JSON.stringify(current.meta.title)}` : '',
          `placement=${current.meta.placement ?? 'inline'}`,
          `payload=${payloadText}`,
        ]
          .filter((line) => line.length > 0)
          .join('\n');
        const text = `${header}\n${actionPrompt}`;
        const actionId = randomUUID();
        const sessionController = ctx.get('sessionController');
        if (sessionController === undefined || typeof sessionController.prompt !== 'function') {
          sendJson(res, 503, { ok: false, error: 'session service unavailable', hint: 'the host exposes no session prompt API' });
          return;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15_000);
        if (typeof timer.unref === 'function') timer.unref();
        try {
          await sessionController.prompt(
            {
              requestId: actionId,
              sessionId,
              mode: body.steer === true ? 'steer' : 'queue',
              content: [{ type: 'text', text }],
            },
            controller.signal,
          );
        } catch (error) {
          sendJson(res, 502, { ok: false, error: String(error?.message ?? error) });
          return;
        } finally {
          clearTimeout(timer);
        }
        hub.push(sessionId, 'action', { uiId, action, actionId, data: body.data ?? null });
        sendJson(res, 200, { ok: true, op: 'action', actionId, sessionId });
      })
      .catch((error) => sendJson(res, 400, { ok: false, error: String(error?.message ?? error) }));
  }

  /**
   * Route every carrier request through one containment boundary: a route owner
   * shares the web server with the rest of the application, so a bug here must
   * not throw into the carrier or leave a request unanswered.
   */
  function createHandler() {
    return function handler(req, res) {
      try {
        dispatch(req, res);
      } catch (error) {
        logger?.warn?.(`dsh-htmlui: carrier request failed: ${error?.message ?? error}`);
        try {
          if (res.headersSent === true) res.end();
          else sendJson(res, 500, { ok: false, error: 'internal error' });
        } catch {
          /* the socket is already gone */
        }
      }
    };
  }

  function dispatch(req, res) {
    {
      const method = requestMethod(req);
      if (method === 'OPTIONS') {
        res.writeHead(204, corsHeaders());
        res.end();
        return;
      }
      let url;
      try {
        url = new URL(String(req.url ?? '/'), 'http://localhost');
      } catch {
        sendText(res, 400, 'bad request');
        return;
      }
      const path = url.pathname;
      if (path === ROUTE_PREFIX || path === `${ROUTE_PREFIX}/`) {
        sendJson(res, 200, { ok: true, plugin: PKG, version: PLUGIN_VERSION, placements: PLACEMENTS });
        return;
      }
      const isDocument = path.startsWith(`${ROUTE_PREFIX}/ui/`) && path !== `${ROUTE_PREFIX}/ui/ticket` && path !== `${ROUTE_PREFIX}/ui/list`;
      // A project that serves its own files: the document is requested at
      // `.../files/<id>/index.html` there, so relative references land beside it.
      const isProjectFile = path.startsWith(`${ROUTE_PREFIX}/files/`);
      // A project's own backend. The UI id is in the path and the capability is in the query —
      // the token identifies the document, and the document's record identifies the project, so
      // the caller never gets to name which project it is talking to.
      const isApp = path.startsWith(APP_PREFIX);
      const token = isDocument || isProjectFile || isApp ? url.searchParams.get('t') ?? '' : '';
      const uiIdFromPath = isDocument
        ? path.slice(`${ROUTE_PREFIX}/ui/`.length).split('/')[0]
        : isProjectFile
          ? path.slice(`${ROUTE_PREFIX}/files/`.length).split('/')[0]
          : isApp
            ? path.slice(APP_PREFIX.length).split('/')[0]
            : '';
      const carrierDefers = path === `${ROUTE_PREFIX}/rpc` || path === `${ROUTE_PREFIX}/events`;
      const capability = isDocument || isProjectFile || isApp ? tokenMatches(uiIdFromPath, token) : carrierDefers ? 'defer' : false;
      const decision = originDecision(req, capability, allowedOrigins);
      if (!decision.ok) {
        sendJson(res, decision.code, { ok: false, error: decision.message });
        return;
      }
      if (path === `${ROUTE_PREFIX}/health`) {
        if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        // The one route an operator can curl to confirm which generation is live, and what the
        // shared store currently holds: a slot is invisible otherwise, since there is no manager.
        const slots = store.listSlots();
        sendJson(res, 200, {
          ok: true,
          plugin: PKG,
          version: PLUGIN_VERSION,
          placements: PLACEMENTS,
          storage: { configured: typeof settings.root === 'string' && settings.root.trim().length > 0 },
          trust: { allowedOrigins: allowedOrigins.size, loopbackOnly: allowedOrigins.size === 0 },
          rows: store.rowsAvailable(),
          counts: {
            uis: store.listUis().length,
            templates: store.listTemplates().length,
            slots: slots.length,
            slotBytes: slots.reduce((total, slot) => total + (slot.bytes ?? 0), 0),
            sseClients: hub.size(),
          },
          slots: slots.map((slot) => ({ name: slot.name, kind: slot.kind, rows: slot.rows ?? 0, bytes: slot.bytes ?? 0 })),
          // Project backends that are loaded right now, with what they have been asked to do.
          // A loaded backend is otherwise invisible — there is no manager for them either.
          backends: backends.status(),
        });
        return;
      }
      if (path === `${ROUTE_PREFIX}/templates`) {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleTemplates(req, res);
      }
      if (path === `${ROUTE_PREFIX}/templates/render`) {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleTemplateRender(req, res);
      }
      if (path === `${ROUTE_PREFIX}/templates/dir`) {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleTemplatesDir(req, res);
      }
      if (path === `${ROUTE_PREFIX}/templates/adopt`) {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleTemplatesAdopt(req, res);
      }
      if (path === `${ROUTE_PREFIX}/templates/icon`) {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleTemplateIcon(req, res);
      }
      if (path === `${ROUTE_PREFIX}/templates/remove`) {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleTemplateRemove(req, res);
      }
      if (path === `${ROUTE_PREFIX}/templates/backend`) {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleTemplateBackend(req, res);
      }
      if (path === `${ROUTE_PREFIX}/templates/backend/stop`) {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleBackendStop(req, res);
      }
      if (path === `${ROUTE_PREFIX}/ui/ticket`) {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleTicket(req, res);
      }
      if (path === `${ROUTE_PREFIX}/ui/list`) {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleList(req, res);
      }
      if (isDocument) {
        if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleDocument(req, res, url);
      }
      if (isProjectFile) {
        if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleFiles(req, res, url);
      }
      if (isApp) {
        if (method !== 'GET' && method !== 'POST' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        // Asynchronous, and it answers every outcome itself: dispatch stays a synchronous router
        // that never leaves a request unanswered, so the promise is deliberately not awaited.
        handleApp(req, res, url, method);
        return;
      }
      if (path === `${ROUTE_PREFIX}/assets/${BRIDGE_FILE}`) {
        if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleAsset(req, res, url);
      }
      if (path === `${ROUTE_PREFIX}/watch`) {
        if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleWatch(req, res, url);
      }
      if (path === `${ROUTE_PREFIX}/events`) {
        if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleEvents(req, res, url);
      }
      if (path === `${ROUTE_PREFIX}/rpc`) {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return handleRpc(req, res);
      }
      sendJson(res, 404, { ok: false, error: 'not found' });
    }
  }

  // ---------------------------------------------------------------- wiring

  ctx.inject(['webServer'], (scope) => {
    const webServer = scope.reflect?.get?.('webServer') ?? scope.get?.('webServer');
    if (webServer === undefined || typeof webServer.register !== 'function') return;
    scope.effect(
      () =>
        webServer.register({
          kind: 'prefix',
          path: ROUTE_PREFIX,
          handler: createHandler(),
          auth: carrierAuth,
        }),
      'dsh-htmlui: http carrier',
    );
    logger?.info?.(`dsh-htmlui: http carrier at ${ROUTE_PREFIX} (data root: ${root})`);
  });

  ctx.inject(['tools'], (scope) => {
    scope.effect(function* registerTools() {
      yield scope.tools.register(htmlUiTool);
      yield scope.tools.register(templateTool);
    }, 'dsh-htmlui: model tools');
  });

  ctx.inject(['systemPrompt'], (scope) => {
    scope.effect(
      () =>
        scope.systemPrompt.section({
          name: 'htmlui:contract',
          order: scope.systemPrompt.getSectionOrder('STRUCTURED_OUTPUT'),
          text: [
            '## HTML UI (`html_ui`)',
            'When a request needs a real interactive surface — a dashboard, a form, a tool with its own layout, an app-like flow — author HTML/CSS/JS and attach it with the `html_ui` tool instead of describing it in prose.',
            'Rules:',
            '- Prefer `path`: write the document with the file tools, then attach it with `html_ui op=render path=...`. Inline `html` is capped and stays in the conversation context.',
            '- Pick placement deliberately: `inline` (part of the transcript, seamless and content-sized), `dock-right` (the session\'s right column), `float` (draggable window; give `size`), `fullscreen` (the interface takes the session view; its own minimize hides it and its close asks first), `background` (click-through layer).',
            '- Inside the document, `window.dshHTML` is available: `send(action, data)`, `state.get()/set(value)`, `close()`, `on("assistant"|"session"|"action"|"theme", handler)`. Only interactions that truly need the model should call `send`; keep selection, validation, filtering, and scoring local.',
            '- Re-read `html_ui` results: `ui_id` identifies the interface, and `html_ui op=update id=<ui_id>` replaces it in place. Each `send` arrives as a user message carrying `[html-ui:action]`.',
            '- Never ask for passwords, API keys, tokens, or recovery codes inside an interface, and never render secrets into it.',
            'Reusable documents can be frozen with `html_ui_template op=save` and instantiated later with `html_ui op=render template=<name>`.',
            'Reference: the `dsh-htmlui` SKILL.md shipped with this plugin.',
          ].join('\n'),
        }),
      'dsh-htmlui: prompt contract',
    );
  });

  ctx.on('agent/assistant-stream', (payload) => {
    const sessionId = payload?.agent?.session?.id;
    if (sessionId === undefined) return;
    const frame = payload?.frame;
    if (frame === undefined || frame === null) return;
    if (frame.type === 'chunk') {
      const chunk = frame.chunk ?? {};
      // StreamChunk is a tagged union: `text` exists on text deltas AND on
      // reasoning deltas, so the tag decides what an interface receives.
      if (typeof chunk.text === 'string' && chunk.text.length > 0) {
        if (chunk.type === 'reasoning-delta') {
          hub.push(String(sessionId), 'reasoning', { text: chunk.text.slice(0, 8_000) });
          return;
        }
        if (chunk.type === 'text-delta') {
          hub.push(String(sessionId), 'assistant', { type: 'text', text: chunk.text.slice(0, 8_000) });
          return;
        }
      }
      if (chunk.type === 'tool-call-delta') {
        hub.push(String(sessionId), 'assistant', {
          type: 'tool',
          id: typeof chunk.id === 'string' ? chunk.id : undefined,
          name: typeof chunk.name === 'string' ? chunk.name : undefined,
        });
      }
      return;
    }
    hub.push(String(sessionId), 'assistant', { type: frame.type, turn: frame.turn, step: frame.step });
  });

  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id;
    if (sessionId === undefined || event === undefined) return;
    hub.push(String(sessionId), 'session', {
      seq: typeof event.seq === 'number' ? event.seq : undefined,
      kind: typeof event.kind === 'string' ? event.kind : typeof event.type === 'string' ? event.type : 'event',
    });
  });

  ctx.effect(() => () => hub.closeAll(), 'dsh-htmlui: sse cleanup');

  logger?.info?.(`dsh-htmlui ${PLUGIN_VERSION}: ready (root: ${root}, max inline: ${maxInlineBytes} bytes)`);

  return () => hub.closeAll();
}
