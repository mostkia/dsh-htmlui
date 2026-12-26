/**
 * Browser-half regression tests for @mostkia/dsh-htmlui.
 *
 * The browser half normally runs only inside a live DSH page, so these tests load
 * it the same way the harness does — through `window.__ModuleLoader__.load` — with
 * a stub `react` and a fake client context. That exercises the module contract,
 * the slot registrations, the placement parser, and the record store without a
 * browser, a profile, or a harness.
 *
 * Run: node test/client-half.test.mjs
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

// ------------------------------------------------------------------ fake React

/** Only what the module touches at load time and during wiring; no rendering. */
function stubReact() {
  return {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useRef: (initial) => ({ current: initial }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useSyncExternalStore: () => 0,
  };
}

// ------------------------------------------------------------- module loading

const loaded = [];
globalThis.window = {
  __ModuleLoader__: {
    load(module) {
      loaded.push(module);
    },
  },
  addEventListener() {},
  removeEventListener() {},
  parent: undefined,
};

await import('../client.js');

assert.equal(loaded.length, 1, 'the module body registers exactly one factory');
const module_ = loaded[0];
assert.equal(module_.id, '@mostkia/dsh-htmlui');
assert.equal(typeof module_.factory, 'function');

const react = stubReact();
const exported = module_.factory((id) => {
  if (id === 'react') return react;
  throw new Error(`unexpected require(${id})`);
});

const { apply, inject, __internals } = exported;
const store = __internals.state;

// -------------------------------------------------------------- fake context

/** A session that has had its host answer, which is what a card now waits for. */
function hostAnswer(sessionId, records = []) {
  __internals.convergeSession(sessionId, records);
}

function createClientContext(options = {}) {
  const registrations = [];
  const injections = [];
  const logs = [];
  const effects = [];
  const services = {};
  const deferred = [];
  if (options.tabs !== undefined) services.sidebarRightTabs = options.tabs;
  if (options.controller !== undefined) services.sidebarRight = options.controller;
  if (options.locale !== undefined) services.locale = options.locale;
  if (options.uiWorkspace !== undefined) services.uiWorkspace = options.uiWorkspace;
  if (options.sessions !== undefined) services.sessions = options.sessions;
  const context = {
    registrations,
    injections,
    logs,
    effects,
    /** Run the injections that were held back, as a late-resolving slot would. */
    flushInjections() {
      const pending = deferred.splice(0, deferred.length);
      for (const entry of pending) entry.callback();
    },
    // The documented optional-service access for a dynamic Client half.
    get: (key) => services[key],
    logger: {
      info: (message) => logs.push(message),
      warn: (message) => logs.push(message),
    },
    slots: {
      inject(key, callback) {
        injections.push(key);
        if (options.deferInject === true) {
          // The real slot injection resolves asynchronously: the callback runs when the
          // slot becomes available, which can be after a release has already happened.
          deferred.push({ key, callback });
          return () => {};
        }
        const dispose = callback();
        return typeof dispose === 'function' ? dispose : () => {};
      },
      register(options_, component) {
        const entry = { options: options_, component };
        registrations.push(entry);
        // The real registry drops the entry when its disposer runs; the fake has to do
        // the same, because "the tab leaves the column" is asserted through it.
        return () => {
          const at = registrations.indexOf(entry);
          if (at >= 0) registrations.splice(at, 1);
        };
      },
    },
    inject(keys, callback) {
      const scope = {
        effect(factory) {
          const result = typeof factory === 'function' ? factory() : undefined;
          effects.push(typeof result === 'function' ? result : () => {});
          return result;
        },
      };
      for (const key of keys) {
        if (services[key] !== undefined) scope[key] = services[key];
      }
      callback(scope);
    },
    sessions: services.sessions ?? {
      list: {
        getSnapshot: () => ({ current: 'session-1', byId: {} }),
        subscribe: () => () => {},
      },
    },
  };
  return context;
}

// --------------------------------------------------------------------- tests

/** Drain every pending microtask, however long the promise chain is. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('exposes the harness client contract', () => {
  assert.deepEqual(inject, ['slots', 'sessions']);
  assert.equal(typeof apply, 'function');
});

test('registers the tool card, the fallback dock, the drawer, the overlay and the turn tail — and no column tab yet', () => {
  const context = createClientContext();
  const dispose = apply(context);
  assert.deepEqual(context.injections, [
    'tool.call.toolview',
    'conversation.input.dock',
    'shell.overlay',
    'conversation.view',
    'conversation.chat.turnTail',
    'conversation.input.right',
    'conversation.input.dock',
  ]);
  const byId = () => context.registrations.map((entry) => `${entry.options.name}#${entry.options.key ?? entry.options.id}`);
  assert.deepEqual(byId(), [
    'tool.call.toolview#html_ui',
    'conversation.input.dock#htmlui-dock',
    'shell.overlay#htmlui-overlay',
    'conversation.view#htmlui-view',
    'conversation.chat.turnTail#htmlui-inline',
    'conversation.input.right#htmlui-templates',
    'conversation.input.dock#htmlui-templates-dock',
  ]);
  // The column's tab is not registered until something needs it: an "HTML UI" page in
  // every session's column, holding nothing, costs width for no content.
  assert.equal(
    context.registrations.some((entry) => entry.options.name === 'sidebar.right.pane.tab'),
    false,
    'no column tab at boot',
  );

  // A right-column record brings the tab into being, and its removal takes it away.
  __internals.state.byId.clear();
  __internals.state.bySession.clear();
  hostAnswer('session-lazy', [
    { uiId: 'ui-aa770000', sessionId: 'session-lazy', title: 'lazy', placement: 'dock-right', revision: 1, bytes: 5, sizeText: '', createdAt: 5 },
  ]);
  __internals.publish(
    __internals.recordFromMeta(
      { htmlui: true, op: 'render', uiId: 'ui-aa770000', sessionId: 'session-lazy', placement: 'dock-right', revision: 1 },
      undefined,
    ),
  );
  assert.ok(context.injections.includes('sidebar.right.pane.tab'), 'the tab is registered on demand');
  assert.ok(byId().includes(`sidebar.right.pane.tab#${__internals.TAB_ID}`));
  __internals.retire('ui-aa770000', 'session-lazy');
  // The registration is gone from the registry, which is what keeps an empty session's
  // column free of an HTML UI tab.
  assert.equal(
    context.registrations.some((entry) => entry.options.name === 'sidebar.right.pane.tab'),
    false,
    'and it leaves the column with the last record',
  );
  assert.equal(__internals.state.rightPane.available, false, 'with its flag cleared');
  assert.equal(typeof dispose, 'function');
});

test('the drawer loads the catalogue and applies a template without the model', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const body = init === undefined ? undefined : JSON.parse(init.body);
    calls.push({ url, body });
    if (url.endsWith('/templates')) {
      return Promise.resolve({
        json: () => Promise.resolve({ ok: true, count: 1, templates: [{ slug: 'starter', name: 'starter', description: 'demo', bundled: true, bytes: 10 }] }),
      });
    }
    if (url.endsWith('/templates/render')) {
      return Promise.resolve({
        json: () =>
          Promise.resolve({
            ok: true,
            ui: { uiId: 'ui-99990000', sessionId: body.sessionId, title: 'auto', placement: 'dock-top', sizeText: '', revision: 1, bytes: 4 },
          }),
      });
    }
    return Promise.resolve({ json: () => Promise.resolve({ ok: false, error: 'unexpected' }) });
  };
  try {
    __internals.state.byId.clear();
    __internals.state.bySession.clear();
    __internals.state.templates.open = false;
    __internals.state.templates.loaded = false;
    __internals.state.templates.items = [];

    // Opening the drawer is what loads the catalogue, and it loads it once.
    assert.equal(__internals.toggleTemplates(), true);
    await settle();
    assert.equal(__internals.state.templates.items.length, 1);
    assert.equal(calls.filter((call) => call.url.endsWith('/templates')).length, 1);
    __internals.toggleTemplates();
    __internals.toggleTemplates();
    await settle();
    assert.equal(calls.filter((call) => call.url.endsWith('/templates')).length, 1, 'the catalogue is loaded once');
    assert.equal(__internals.state.templates.open, true);

    // Applying one publishes the record the host created, so every surface shows it.
    assert.equal(await __internals.applyTemplate('starter', 'session-drawer'), true);
    assert.equal(__internals.state.byId.get('ui-99990000').placement, 'dock-top');
    assert.equal(__internals.recordsFor('session-drawer').length, 1);
    const rendered = calls.find((call) => call.url.endsWith('/templates/render'));
    assert.equal(rendered.body.template, 'starter');
    assert.equal(rendered.body.sessionId, 'session-drawer');

    // Nothing to apply is a refusal, not a request.
    assert.equal(await __internals.applyTemplate('', 'session-drawer'), false);
    assert.equal(await __internals.applyTemplate('starter', ''), false);
  } finally {
    globalThis.fetch = originalFetch;
    __internals.state.templates.open = false;
  }
});

test('handing a template to the model writes the instruction into the draft', () => {
  const drafts = [];
  const scoped = { get: () => ({ input: { for: () => ({ setDraft: (text) => drafts.push(text) }) } }) };
  const ctx = { sessions: { scope: (id) => (id === 'session-1' ? scoped : undefined) } };
  assert.equal(__internals.askModelForTemplate('starter', 'session-1', ctx), true);
  assert.deepEqual(drafts, ['Render the template starter with html_ui']);
  // An unreachable composer is a refusal, not a crash.
  assert.equal(__internals.askModelForTemplate('starter', 'session-none', ctx), false);
  assert.equal(__internals.askModelForTemplate('', 'session-1', ctx), false);
  assert.equal(__internals.askModelForTemplate('starter', 'session-1', undefined), false);
});

test('visible text comes from the locale service when there is one', () => {
  const registered = [];
  const disposed = [];
  const dictionary = { close: 'Schließen', apply: 'Anwenden' };
  const locale = {
    register(ns, language, dict) {
      registered.push({ ns, language, dict });
      return () => disposed.push(`${ns}:${language}`);
    },
    bind() {
      // The real lookup returns the key itself for an unknown entry.
      return (key) => (dictionary[key] === undefined ? key : dictionary[key]);
    },
  };
  const dispose = apply(createClientContext({ locale }));
  assert.deepEqual(registered.map((entry) => entry.language).sort(), ['en', 'zh'], 'every locale this plugin carries is registered');
  assert.ok(registered.every((entry) => entry.ns === __internals.LOCALE_NS));
  assert.ok(registered.every((entry) => Object.keys(entry.dict).length === Object.keys(__internals.MESSAGES.en).length), 'the dictionaries stay the same shape');
  assert.deepEqual(Object.keys(__internals.MESSAGES.zh).sort(), Object.keys(__internals.MESSAGES.en).sort(), 'and cover the same keys');

  assert.equal(__internals.tr('close', 'Close'), 'Schließen');
  assert.equal(__internals.tr('apply', 'Apply'), 'Anwenden');
  assert.equal(
    __internals.tr('templatesTitle', 'HTML UI templates'),
    'New or reuse',
    'a key the host dictionary lacks falls back to our own table, not the caller literal',
  );
  assert.equal(__internals.tr('apply', 'Apply', { slug: 'x' }), 'Anwenden', 'params are only used by the literals that carry them');
  assert.equal(__internals.tr('draft', 'Render {slug}', { slug: 'starter' }), 'Render the template starter with html_ui', 'our own table supplies the text and the params fill it');

  // The host id is not something to guess: registering a dictionary under `zh` while
  // the column reports `zh-CN` used to fall back to English silently. The active
  // language decides now, matched on its leading tag.
  const chinese = createClientContext({
    locale: {
      register: () => () => {},
      bind: () => (key) => key,
      getLocale: () => ({ active: 'zh-CN' }),
    },
  });
  apply(chinese);
  assert.equal(__internals.tr('createTitle', 'New HTML interface'), '新建 HTML 界面');
  assert.equal(__internals.tr('placementDockRight', 'Right column'), '右侧折叠栏');
  assert.equal(
    __internals.tr('firstRunPickDirectory', 'fallback'),
    '太好了，安装成功了~第一次运行，插件要一个目录存放你的html项目，请点击右上角的文件夹图标，选择一个目录以开始',
  );
  assert.equal(__internals.tr('notAKey', 'literal'), 'literal', 'a key no table has keeps the literal');

  dispose();
  assert.equal(disposed.length, 2, 'the dictionaries are disposed with the plugin');
});

test('without a locale service the English literals stand, and a refusal is survivable', () => {
  apply(createClientContext());
  assert.equal(__internals.tr('close', 'Close'), 'Close');

  // A service that refuses the dictionary must not cost us the surfaces.
  const refusing = createClientContext({
    locale: {
      register() {
        throw new Error('namespace occupied');
      },
      bind() {
        throw new Error('unreachable');
      },
    },
  });
  const dispose = apply(refusing);
  assert.equal(typeof dispose, 'function');
  assert.equal(__internals.tr('close', 'Close'), 'Close');
  assert.ok(refusing.logs.some((line) => String(line).includes('locale service refused')));
});

test('dock-right keeps its fallback until the column can actually open a tab', () => {
  // A record brings the tab type in; the type alone still cannot open a tab, so the
  // wide dock has to keep claiming the record, and let go the moment the column can
  // take it — one seat draws a record, never two.
  const base = ['dock-right'];
  const registeredTab = { register: () => () => {} };
  const rightRecord = () =>
    __internals.recordFromMeta(
      { htmlui: true, op: 'render', uiId: 'ui-bb880000', sessionId: 'session-fallback', placement: 'dock-right', revision: 1 },
      undefined,
    );

  resetRightPane();
  apply(createClientContext({ tabs: registeredTab }));
  assert.equal(__internals.rightPaneReady(), false, 'no record, so no tab and no column');

  resetRightPane();
  apply(createClientContext({ tabs: registeredTab }));
  __internals.publish(rightRecord());
  assert.equal(__internals.rightPaneReady(), false, 'a tab type alone cannot open a tab');
  assert.deepEqual(__internals.dockPlacements(base), ['dock-right'], 'so the fallback holds');

  // With the controller bound, the right column takes over and the dock lets go.
  resetRightPane();
  apply(createClientContext({ tabs: registeredTab, controller: { openTab: () => {} } }));
  __internals.publish(rightRecord());
  assert.equal(__internals.rightPaneReady(), true);
  assert.deepEqual(__internals.dockPlacements(base), [], 'the dock stops claiming it');

  // A controller that cannot open a tab is no more use than none at all.
  resetRightPane();
  apply(createClientContext({ tabs: registeredTab, controller: {} }));
  __internals.publish(rightRecord());
  assert.equal(__internals.rightPaneReady(), false);
  assert.deepEqual(__internals.dockPlacements(base), ['dock-right']);

  // The dock claims nothing else: the vertical split forms are gone.
  assert.deepEqual(__internals.dockPlacements(['float']), ['float']);
  resetRightPane();
});

test('the create dialog creates without the model, at the chosen place', async () => {
  resetRightPane();
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url.endsWith('/templates/render')) {
      return Promise.resolve({
        json: () =>
          Promise.resolve({
            ok: true,
            ui: { uiId: 'ui-cd000001', sessionId: body.sessionId, title: 'blank', placement: body.placement, sizeText: '', revision: 1, bytes: 4 },
          }),
      });
    }
    return Promise.resolve({ json: () => Promise.resolve({ ok: false }) });
  };
  try {
    // The chosen placement travels to the host, which is what makes "where" real.
    const created = await __internals.applyTemplate('blank', 'session-create', 'float');
    assert.equal(created, true);
    assert.deepEqual(calls[0].body, { template: 'blank', sessionId: 'session-create', placement: 'float' });
    assert.equal(__internals.state.byId.get('ui-cd000001').placement, 'float', 'and the record is published at once');
    // With no placement named, the document's own declaration decides.
    await __internals.applyTemplate('blank', 'session-create');
    assert.deepEqual(calls[1].body, { template: 'blank', sessionId: 'session-create' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('opening the menu announces what the folder holds but has not been added', async () => {
  const originalFetch = globalThis.fetch;
  let candidates = [{ kind: 'dir', name: 'new-one', html: 1 }];
  globalThis.fetch = (url) =>
    Promise.resolve({
      json: () =>
        Promise.resolve({
          ok: true,
          dir: '/opt/html-templates',
          configured: true,
          asked: true,
          candidates,
          templates: [{ slug: 'blank', name: 'Blank canvas' }],
        }),
    });
  try {
    const { state } = __internals;
    state.create = { open: false, source: 'blank', placement: 'dock-right', busy: false };
    await __internals.loadTemplates();
    assert.equal(state.create.addOpen === true, false, 'a closed menu does not open a sub-dialog');

    // Opening the panel is the moment: the badge is a small target, and the reader may never
    // press it.
    state.create.open = true;
    state.create.autoShown = false;
    await __internals.loadTemplates();
    assert.equal(state.create.addOpen, true, 'the add list comes up with the panel');
    assert.equal(state.create.autoShown, true, 'and only once per opening');

    // Closing it and letting the catalogue refresh must not put it back in front of the reader.
    state.create.addOpen = false;
    await __internals.loadTemplates();
    assert.equal(state.create.addOpen, false, 'a list the reader dismissed stays dismissed');

    // The next opening announces again.
    state.create.autoShown = false;
    await __internals.loadTemplates();
    assert.equal(state.create.addOpen, true, 'and the next opening announces again');

    // Nothing waiting means nothing to announce.
    candidates = [];
    state.create.autoShown = false;
    state.create.addOpen = false;
    await __internals.loadTemplates();
    assert.equal(state.create.addOpen, false, 'an empty folder opens nothing');
  } finally {
    globalThis.fetch = originalFetch;
    __internals.state.create = { open: false, source: 'blank', placement: 'dock-right', busy: false };
  }
});

test('opening the menu reads the chosen project’s placement, once', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () =>
    Promise.resolve({
      json: () =>
        Promise.resolve({
          ok: true,
          dir: '/opt/html-templates',
          configured: true,
          asked: true,
          candidates: [],
          templates: [{ slug: 'tetris', name: 'Tetris', placement: 'inline' }],
        }),
    });
  try {
    const { state } = __internals;
    state.create = { open: true, source: 'tetris', placement: 'dock-right', busy: false, placementBound: false };
    await __internals.loadTemplates();
    assert.equal(state.create.placement, 'inline', 'the tiles start from the project’s own answer');
    assert.equal(state.create.placementBound, true, 'and that happens once per opening');
    // A later refresh of the same list must not undo a placement the reader picked by hand.
    state.create.placement = 'float';
    await __internals.loadTemplates();
    assert.equal(state.create.placement, 'float', 'a manual choice survives a refresh');
  } finally {
    globalThis.fetch = originalFetch;
    __internals.state.create = { open: false, source: 'blank', placement: 'dock-right', busy: false };
  }
});

test('deleting a project asks the host, and the page forgets what pointed at it', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url.endsWith('/templates/remove')) return Promise.resolve({ json: () => Promise.resolve({ ok: true, slug: body.slug, count: 1 }) });
    return Promise.resolve({
      json: () => Promise.resolve({ ok: true, dir: '/opt/html-templates', configured: true, asked: true, candidates: [], templates: [{ slug: 'blank', name: 'Blank canvas' }] }),
    });
  };
  try {
    const { state } = __internals;
    state.create = { open: true, source: 'gone', placement: 'dock-right', busy: false, placementBound: true };
    state.adopt = { open: true, existing: true, slug: 'gone', name: 'Gone', source: 'gone', description: '', placement: 'dock-right', security: 'strict', busy: false };
    const ok = await __internals.removeProject('gone');
    assert.equal(ok, true);
    assert.equal(calls[0].url.endsWith('/templates/remove'), true, 'the removal goes to its own route');
    assert.deepEqual(calls[0].body, { slug: 'gone' });
    assert.equal(state.create.source, 'blank', 'a selection that pointed at it falls back to the blank canvas');
    assert.equal(state.adopt.open, false, 'and an open form on it is closed');

    // A refusal leaves the page exactly where it was, and says why.
    globalThis.fetch = (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return Promise.resolve({ json: () => Promise.resolve({ ok: false, error: 'unknown project: gone' }) });
    };
    state.create.source = 'kept';
    const refused = await __internals.removeProject('gone');
    assert.equal(refused, false);
    assert.equal(state.create.source, 'kept', 'nothing is forgotten when the host says no');
    assert.equal(state.templates.error, 'unknown project: gone');
  } finally {
    globalThis.fetch = originalFetch;
    __internals.state.create = { open: false, source: 'blank', placement: 'dock-right', busy: false };
    __internals.state.templates.error = null;
    __internals.state.templates.notice = null;
  }
});

test('the delete control waits three seconds, and gives up after ten', () => {
  // Two numbers about the hand: three seconds so a double click cannot delete a project, ten so a
  // control left alone becomes a bin again instead of an armed question.
  const { deleteArmedInfo } = __internals;
  const t0 = 1_000_000;
  assert.equal(deleteArmedInfo({ armedDelete: '' }, t0).armed, false, 'nothing armed, nothing to say');

  const counting = deleteArmedInfo({ armedDelete: 'a', armedAt: t0 }, t0 + 500);
  assert.equal(counting.armed, true);
  assert.equal(counting.ready, false, 'half a second in, it is still counting');
  assert.equal(counting.seconds, 3, 'and it says how many are left');

  const edge = deleteArmedInfo({ armedDelete: 'a', armedAt: t0 }, t0 + 3000);
  assert.equal(edge.ready, true, 'three seconds is enough');
  assert.equal(edge.seconds, 0);
  assert.equal(edge.expired, false, 'and it is still the project it was asked about');

  assert.equal(deleteArmedInfo({ armedDelete: 'a', armedAt: t0 }, t0 + 9000).expired, false);
  assert.equal(deleteArmedInfo({ armedDelete: 'a', armedAt: t0 }, t0 + 10001).expired, true, 'ten seconds of silence puts it back');

  // A control armed without a timestamp — a replayed state, say — must not stay armed forever.
  assert.equal(deleteArmedInfo({ armedDelete: 'a' }, t0).expired, true);
});

test('a release that lands before the slot resolves still leaves the column clean', () => {
  // Creating and closing quickly used to strand a registration: the release ran while
  // the injection was still pending, and the callback registered afterwards with nobody
  // left to dispose it. The tab then survived every refresh, with nothing to show.
  resetRightPane();
  const context = createClientContext({ deferInject: true, tabs: { register: () => () => {} } });
  apply(context);
  const record = __internals.recordFromMeta(
    { htmlui: true, op: 'render', uiId: 'ui-ff330000', sessionId: 'session-race', placement: 'dock-right', revision: 1 },
    undefined,
  );
  __internals.publish(record);
  assert.equal(
    context.registrations.length,
    0,
    'nothing is registered until the slot actually resolves',
  );
  __internals.retire('ui-ff330000', 'session-race');
  context.flushInjections();
  assert.equal(
    context.registrations.some((entry) => entry.options.name === 'sidebar.right.pane.tab'),
    false,
    'the late callback declines, so no tab is stranded in the column',
  );
  assert.equal(__internals.state.rightPane.available, false, 'and the column is not reported as ready');
});

test('a card announcing before the first host answer cannot claim a seat', () => {
  // A reload rebuilds the transcript, so every card of every earlier turn republishes
  // its record before the first list answer arrives. One of them putting a record back
  // is what made an empty session open its column on every refresh.
  resetRightPane();
  const context = createClientContext({ tabs: { register: () => () => {} }, controller: { openTab: () => {} } });
  apply(context);
  const sessionId = 'session-rebuild';
  // The page has just reloaded, so the session's first list answer is in flight.
  __internals.state.hostSyncing.add(sessionId);
  __internals.publish(
    __internals.recordFromMeta(
      { htmlui: true, op: 'render', uiId: 'ui-ee440000', sessionId, placement: 'dock-right', revision: 1 },
      undefined,
    ),
  );
  assert.equal(__internals.recordsFor(sessionId).length, 0, 'nothing is published before the answer');
  assert.equal(__internals.state.rightPane.available, false, 'so no column tab is registered');
  assert.equal(
    context.registrations.some((entry) => entry.options.name === 'sidebar.right.pane.tab'),
    false,
    'and nothing is in the column',
  );

  // The host says it is gone: the card stays dropped for good.
  __internals.convergeSession(sessionId, []);
  assert.equal(__internals.recordsFor(sessionId).length, 0, 'the host answer is what decides');
  assert.equal(
    context.registrations.some((entry) => entry.options.name === 'sidebar.right.pane.tab'),
    false,
    'the column stays free',
  );

  // The host says it exists: the card is published, and the column takes it.
  __internals.convergeSession(sessionId, [
    { uiId: 'ui-ee440001', sessionId, title: 'kept', placement: 'dock-right', revision: 1, bytes: 5, sizeText: '', createdAt: 5 },
  ]);
  __internals.publish(
    __internals.recordFromMeta(
      { htmlui: true, op: 'render', uiId: 'ui-ee440001', sessionId, placement: 'dock-right', revision: 1 },
      undefined,
    ),
  );
  assert.equal(__internals.recordsFor(sessionId).length, 1, 'a listed record is published');
});

test('the folder picker chooses the templates directory', async () => {
  // Typing a path by hand is the fallback: the shell exposes a real directory picker,
  // and choosing a folder there saves it straight away.
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url.endsWith('/templates/dir')) {
      return Promise.resolve({ json: () => Promise.resolve({ ok: true, dir: body.dir, configured: true }) });
    }
    if (url.endsWith('/templates')) {
      return Promise.resolve({ json: () => Promise.resolve({ ok: true, dir: '/opt/chosen', configured: true, count: 0, templates: [] }) });
    }
    return Promise.resolve({ json: () => Promise.resolve({ ok: false }) });
  };
  try {
    __internals.state.byId.clear();
    __internals.state.bySession.clear();
    const context = createClientContext({ uiWorkspace: { pickDirectory: () => Promise.resolve('/opt/chosen') } });
    apply(context);
    const picked = await context.get('uiWorkspace').pickDirectory();
    assert.equal(picked, '/opt/chosen');
    assert.equal(await __internals.saveTemplatesDir(picked), true, 'the chosen folder is saved');
    assert.equal(calls[0].url.endsWith('/templates/dir'), true);
    assert.deepEqual(calls[0].body, { dir: '/opt/chosen' });
    assert.equal(__internals.state.templates.dir, '/opt/chosen', 'and the catalogue follows it');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the adopt request carries the manifest the reader filled in', async () => {
  // This is the bug that cost several live rounds: the form collected the details and
  // the function dropped them, so the host wrote a default manifest and the reader saw
  // the fields "not take". The request body is the thing to assert, not the form.
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url.endsWith('/templates/adopt')) {
      return Promise.resolve({ json: () => Promise.resolve({ ok: true, name: body.name, slug: body.meta.slug, kind: 'dir', count: 1 }) });
    }
    if (url.endsWith('/templates')) {
      return Promise.resolve({ json: () => Promise.resolve({ ok: true, dir: '/opt/x', configured: true, count: 1, templates: [], candidates: [] }) });
    }
    return Promise.resolve({ json: () => Promise.resolve({ ok: false }) });
  };
  try {
    __internals.state.byId.clear();
    __internals.state.bySession.clear();
    apply(createClientContext());
    const manifest = { slug: 'my-page', name: '我的页面', description: '自述', placement: 'float' };
    __internals.state.adopt = Object.assign({ open: true, source: 'my-folder', busy: false }, manifest);
    const adopted = await __internals.adoptTemplate('my-folder', manifest);
    assert.equal(adopted, true);
    assert.deepEqual(calls[0].body, { name: 'my-folder', meta: manifest }, 'the manifest travels with the request');
    assert.equal(__internals.state.adopt.open, false, 'and the form closes once it is written');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a theme switch does not reload an open document', async () => {
  resetRightPane();
  const tickets = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    if (url.endsWith('/ui/ticket')) {
      const body = JSON.parse(init.body);
      tickets.push(body);
      return Promise.resolve({ json: () => Promise.resolve({ ok: true, url: `http://127.0.0.1:3080/ui/${body.uiId}?t=abc&theme=${body.theme}` }) });
    }
    return Promise.resolve({ json: () => Promise.resolve({ ok: false }) });
  };
  try {
    __internals.state.tickets.clear();
    const first = await __internals.ensureTicket('ui-77770000', 'light');
    assert.match(first, /theme=light/u);
    // The same document under a different theme keeps its URL: the frame's theme
    // arrives over postMessage, and changing src would reload the document and
    // lose everything it holds in memory.
    const second = await __internals.ensureTicket('ui-77770000', 'dark');
    assert.equal(second, first);
    assert.equal(tickets.length, 1, 'exactly one ticket was minted');
  } finally {
    globalThis.fetch = originalFetch;
    __internals.state.tickets.clear();
  }
});

test('one dock remains, and it is the fallback seat for dock-right', () => {
  resetRightPane();
  const context = createClientContext();
  apply(context);
  const dock = context.registrations.find((entry) => entry.options.id === 'htmlui-dock');
  assert.ok(dock !== undefined, 'the fallback dock is registered');
  assert.equal(dock.options.name, 'conversation.input.dock');
  assert.equal(
    context.registrations.some((entry) => entry.options.name === 'conversation.composer.dock'),
    false,
    'the seat below the composer was removed with the vertical split forms',
  );
  // Every remaining placement belongs to exactly one seat, and only dock-right is a
  // dock's business.
  __internals.state.byId.clear();
  __internals.state.bySession.clear();
  for (const placement of ['inline', 'dock-right', 'float']) {
    __internals.publish(
      __internals.recordFromMeta(
        { htmlui: true, op: 'render', uiId: `ui-${placement.replace('-', '')}0000`, sessionId: 'session-dock', placement, revision: 1 },
        undefined,
      ),
    );
  }
  assert.deepEqual(__internals.recordsIn('session-dock', ['dock-right']).map((record) => record.placement), ['dock-right']);
  assert.deepEqual(__internals.recordsIn('session-dock', ['inline']).map((record) => record.placement), ['inline']);
  assert.deepEqual(__internals.recordsIn('session-dock', ['float']).map((record) => record.placement), ['float']);
});

/** The module keeps its store across `apply` calls, so tests reset what they assert. */
function resetRightPane() {
  __internals.state.rightPane.available = false;
  __internals.state.rightPane.controller = undefined;
  __internals.state.rightPane.opened.clear();
  // The tab now follows the records, so a leftover record from an earlier test would
  // keep it alive across activations and make the next assertion meaningless.
  __internals.state.byId.clear();
  __internals.state.bySession.clear();
}

test('dock-right falls back to the composer dock when the column has no tab service', () => {
  resetRightPane();
  const context = createClientContext();
  apply(context);
  assert.equal(__internals.state.rightPane.available, false);
  assert.equal(__internals.state.rightPane.controller, undefined);
  // Without a controller the reveal is refused rather than thrown.
  assert.equal(__internals.openRightPane('ui-1a2b3c4d'), false);
});

test('dock-right registers its tab type and reveals it through the column', () => {
  const registered = [];
  const opened = [];
  resetRightPane();
  const context = createClientContext({
    tabs: {
      register(definition) {
        registered.push(definition);
        return () => {};
      },
    },
    controller: {
      openTab(kind, options) {
        opened.push({ kind, options });
      },
    },
  });
  apply(context);
  assert.equal(registered.length, 0, 'nothing is registered while nothing needs it');
  // The record is what brings the tab into being.
  __internals.publish(
    __internals.recordFromMeta(
      { htmlui: true, op: 'render', uiId: 'ui-cc990000', sessionId: 'session-type', placement: 'dock-right', revision: 1 },
      undefined,
    ),
  );
  assert.equal(__internals.state.rightPane.available, true);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].id, __internals.TAB_ID);
  assert.equal(registered[0].kind, __internals.TAB_KIND);
  assert.equal(registered[0].multiple, false);
  assert.equal(registered[0].title(), 'HTML UI');

  __internals.state.rightPane.opened.clear();
  assert.equal(__internals.openRightPane('ui-1a2b3c4d'), true);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].kind, __internals.TAB_KIND);
  assert.equal(opened[0].options.params.uiId, 'ui-1a2b3c4d');
  assert.ok(__internals.state.rightPane.opened.has('ui-1a2b3c4d'));
});

test('a tab service that refuses the definition keeps the fallback intact', () => {
  resetRightPane();
  const context = createClientContext({
    tabs: {
      register() {
        throw new Error('kind already registered');
      },
    },
  });
  assert.doesNotThrow(() => apply(context));
  assert.doesNotThrow(() =>
    __internals.publish(
      __internals.recordFromMeta(
        { htmlui: true, op: 'render', uiId: 'ui-dd110000', sessionId: 'session-refuse', placement: 'dock-right', revision: 1 },
        undefined,
      ),
    ),
  );
  assert.equal(__internals.state.rightPane.available, false);
  assert.ok(context.logs.some((line) => line.includes('right-pane tab type unavailable')));
  // The record still has a seat: the wide dock keeps claiming it.
  assert.deepEqual(__internals.dockPlacements(['dock-right']), ['dock-right']);
});

test('the last right-column record takes the tab back out of the column', () => {
  resetRightPane();
  const context = createClientContext({ tabs: { register: () => () => {} } });
  apply(context);
  assert.equal(__internals.state.rightPane.available, false);
  assert.ok(context.effects.length === 0, 'no tab type is owned while nothing needs it');

  __internals.publish(
    __internals.recordFromMeta(
      { htmlui: true, op: 'render', uiId: 'ui-ee220000', sessionId: 'session-teardown', placement: 'dock-right', revision: 1 },
      undefined,
    ),
  );
  assert.equal(__internals.state.rightPane.available, true);
  assert.ok(context.effects.length > 0, 'the tab type is owned by an effect');

  __internals.retire('ui-ee220000', 'session-teardown');
  assert.equal(__internals.state.rightPane.available, false, 'and it leaves with the last record');
});

test('dismissing a surface closes it locally and asks the host with a token', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const body = init === undefined ? undefined : JSON.parse(init.body);
    calls.push({ url, body });
    if (url.endsWith('/ui/ticket')) {
      return Promise.resolve({ json: () => Promise.resolve({ ok: true, url: `/plugins/@mostkia/dsh-htmlui/ui/${body.uiId}?t=fresh-token&r=1` }) });
    }
    return Promise.resolve({ json: () => Promise.resolve({ ok: true }) });
  };
  try {
    __internals.state.byId.clear();
    __internals.state.bySession.clear();
    __internals.state.tickets.clear();
    __internals.state.dismissed.clear();
    const record = __internals.recordFromMeta(
      { htmlui: true, op: 'render', uiId: 'ui-dddd4444', sessionId: 'session-d', placement: 'float', revision: 1 },
      undefined,
    );
    __internals.publish(record);

    // Path one: this page loaded the interface, so it already holds the capability.
    // The host validates every /rpc with it, and a close without one is refused with
    // 403 - which is exactly how a working close button came to look dead.
    __internals.state.tickets.set('ui-dddd4444', { url: '/plugins/@mostkia/dsh-htmlui/ui/ui-dddd4444?t=known-token&r=1' });
    __internals.dismissRecord('ui-dddd4444');
    await settle();
    const first = calls.find((call) => call.body !== undefined && call.body.op === 'close');
    assert.ok(first !== undefined, 'the host must be told to drop the record');
    assert.equal(first.body.uiId, 'ui-dddd4444');
    assert.equal(first.body.t, 'known-token', 'the close carries the capability the page holds');
    assert.ok(first.url.endsWith('/rpc'));
    assert.equal(__internals.state.byId.get('ui-dddd4444'), undefined);
    assert.equal(__internals.recordsFor('session-d').length, 0);

    // Path two: a record this page never loaded has no capability yet, so one is
    // minted first and the close uses what comes back.
    calls.length = 0;
    __internals.state.dismissed.clear();
    __internals.publish(record);
    __internals.dismissRecord('ui-dddd4444');
    await settle();
    assert.ok(calls.some((call) => call.url.endsWith('/ui/ticket')), 'a ticket is minted first');
    const second = calls.find((call) => call.body !== undefined && call.body.op === 'close');
    assert.ok(second !== undefined);
    assert.equal(second.body.t, 'fresh-token', 'and the close uses the capability that arrived');
  } finally {
    globalThis.fetch = originalFetch;
    __internals.state.tickets.clear();
    __internals.state.dismissed.clear();
  }
});

test('an interface the snapshot predates is settled by asking the host', async () => {
  // A tool result does not have to carry a timestamp, so "the host did not list it"
  // cannot be read as "the host dropped it": it may just be newer than the snapshot.
  // The card asks again instead of guessing, and the answer decides.
  const listCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith('/ui/list')) {
      listCalls.push(body);
      return Promise.resolve({
        json: () =>
          Promise.resolve({
            ok: true,
            count: 1,
            uis: [{ uiId: 'ui-new00001', sessionId: body.sessionId, title: 'new', placement: 'panel', revision: 1, bytes: 5, sizeText: '', createdAt: 9_000 }],
          }),
      });
    }
    return Promise.resolve({ json: () => Promise.resolve({ ok: true }) });
  };
  try {
    __internals.state.byId.clear();
    __internals.state.bySession.clear();
    __internals.state.dismissed.clear();
    __internals.state.hostListed.clear();
    __internals.state.hostSynced.clear();
    __internals.state.hostSyncedAt.clear();
    const sessionId = 'session-ask';
    // An empty snapshot: as far as this page knows, the session holds nothing.
    __internals.convergeSession(sessionId, []);
    assert.equal(__internals.recordsFor(sessionId).length, 0);

    // A card arrives for an id the snapshot does not have, with no timestamp.
    __internals.publish(
      __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-new00001', sessionId, title: 'new', placement: 'panel', revision: 1, bytes: 5 }, undefined),
    );
    assert.equal(__internals.recordsFor(sessionId).length, 0, 'it is not shown on the card alone');

    // Asking settles it: the host lists it, and the ordinary convergence publishes it.
    // The three-argument first call is the convergence itself, which asks nothing.
    assert.equal(listCalls.length, 0, 'the empty snapshot was handed in, not fetched');
    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.ok(listCalls.length >= 1, 'the page asked the host about an id the snapshot lacks');
    assert.equal(__internals.recordsFor(sessionId).length, 1, 'and the host answer is what decides');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a transcript card cannot republish what the host has dropped', () => {
  __internals.state.byId.clear();
  __internals.state.bySession.clear();
  __internals.state.dismissed.clear();
  __internals.state.hostListed.clear();
  __internals.state.hostSynced.clear();
  __internals.state.hostSyncedAt.clear();
  const sessionId = 'session-authority';
  const card = (uiId, createdAt) =>
    __internals.recordFromMeta(
      { htmlui: true, op: 'render', uiId, sessionId, title: uiId, placement: 'dock-top', revision: 1, bytes: 5, createdAt },
      undefined,
    );

  // Before any sync a card is the only source of truth, which is how a first render
  // shows the interface its tool call just carried.
  __internals.publish(card('ui-card0001', 1_000));
  assert.equal(__internals.recordsFor(sessionId).length, 1);

  // The host answers without it: the record goes, and the card cannot bring it back.
  // Every historical card keeps its meta, so this is what a closed interface used to
  // ride back in on.
  __internals.convergeSession(sessionId, []);
  assert.equal(__internals.recordsFor(sessionId).length, 0);
  __internals.publish(card('ui-card0001', 1_000));
  assert.equal(__internals.recordsFor(sessionId).length, 0, 'the host dropped it, so it stays dropped');

  // What the host lists is shown, whoever else mentions it.
  __internals.convergeSession(sessionId, [
    { uiId: 'ui-listed01', sessionId, title: 'listed', placement: 'panel', revision: 1, bytes: 5, sizeText: '', createdAt: 500 },
  ]);
  assert.equal(__internals.recordsFor(sessionId).length, 1);

  // An interface attached after that snapshot cannot be in it, so its card still
  // shows it at once rather than waiting for the next sync.
  __internals.publish(card('ui-fresh001', Date.now() + 60_000));
  assert.equal(__internals.recordsFor(sessionId).length, 2, 'a new interface appears immediately');
});

test('the page’s stream applies the host’s record events', () => {
  // The manager subscribes to `/watch`; these are the two events it acts on. The host is the
  // authority: what it says opened is published, what it says closed is retired — and a close also
  // ends the local dismissal, because the host is already done with that id.
  __internals.state.byId.clear();
  __internals.state.bySession.clear();
  __internals.state.dismissed.clear();
  __internals.state.hostListed.clear();
  __internals.state.hostSynced.clear();
  __internals.state.hostSyncedAt.clear();
  const sessionId = 'session-stream';
  const ui = { uiId: 'ui-sse00001', sessionId, title: '流', placement: 'float', revision: 1, bytes: 5, sizeText: '', createdAt: Date.now() };
  assert.equal(__internals.applyHostEvent({ action: 'open', ui }), true, 'an open event is applied');
  assert.equal(__internals.recordsFor(sessionId).length, 1, 'and the record exists');
  __internals.state.dismissed.add('ui-sse00001');
  assert.equal(__internals.applyHostEvent({ action: 'close', ui }), true, 'a close event is applied');
  assert.equal(__internals.recordsFor(sessionId).length, 0, 'and the record is gone');
  assert.equal(__internals.state.dismissed.has('ui-sse00001'), false, 'a closed id is no longer dismissed');
  // Frames this page cannot read change nothing — one poll would repair them anyway.
  assert.equal(__internals.applyHostEvent(null), false);
  assert.equal(__internals.applyHostEvent({ action: 'open', ui: { uiId: '' } }), false);
});

test('a list answer cannot retire a record created after it was asked for', () => {
  // The answer a seat shares is cached for two seconds, so it can be older than the render that
  // published a program. Retiring that program made it vanish from the manager until the next
  // poll — an empty list for no reason the reader could see.
  __internals.state.byId.clear();
  __internals.state.bySession.clear();
  __internals.state.dismissed.clear();
  __internals.state.hostListed.clear();
  __internals.state.hostSynced.clear();
  __internals.state.hostSyncedAt.clear();
  const sessionId = 'session-old-answer';
  __internals.publish(
    __internals.recordFromMeta(
      { htmlui: true, op: 'render', uiId: 'ui-race0001', sessionId, title: '新程序', placement: 'float', revision: 1, bytes: 5, createdAt: 2_000 },
      undefined,
    ),
  );
  assert.equal(__internals.recordsFor(sessionId).length, 1);

  // The answer was asked for before the record existed: it cannot know about it, so it decides
  // nothing about it.
  __internals.convergeSession(sessionId, [], 1_000);
  assert.equal(__internals.recordsFor(sessionId).length, 1, 'a stale answer leaves a newer record alone');

  // An answer asked for afterwards is authoritative, and drops it as it always did.
  __internals.convergeSession(sessionId, [], 3_000);
  assert.equal(__internals.recordsFor(sessionId).length, 0, 'a later answer still decides');
});

test('one message key means one thing everywhere it is used', () => {
  // `unavailable` was once used for both "the catalogue is unavailable" and "this
  // document failed to load", so a broken frame said the template catalogue was
  // missing. A key with two different fallbacks is always that mistake.
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const seen = new Map();
  for (const match of source.matchAll(/tr\('([a-zA-Z]+)',\s*'([^']*)'/gu)) {
    const [, key, fallback] = match;
    const known = seen.get(key);
    if (known === undefined) {
      seen.set(key, fallback);
      continue;
    }
    assert.equal(known, fallback, `"${key}" is used for two different messages`);
  }
  assert.ok(seen.size >= 10, 'the scan should find the interface text');
  // Every key it uses must exist in both dictionaries, which is what the locale
  // service is handed.
  for (const [key] of seen) {
    assert.equal(typeof __internals.MESSAGES.en[key], 'string', `MESSAGES.en.${key} must exist`);
    assert.equal(typeof __internals.MESSAGES.zh[key], 'string', `MESSAGES.zh.${key} must exist`);
  }
});

test('the activation line names the installed version', () => {
  assert.ok(
    __internals.CLIENT_ACTIVE_LINE.includes(pkg.version),
    `activation line ${__internals.CLIENT_ACTIVE_LINE} must name ${pkg.version}`,
  );
  assert.ok(__internals.CLIENT_ACTIVE_LINE.includes('[dsh-htmlui] client active'));
});

test('the frame sandbox never grants the same origin', () => {
  assert.ok(__internals.FRAME_SANDBOX.includes('allow-scripts'), 'inline documents must run their own script');
  assert.ok(!__internals.FRAME_SANDBOX.includes('allow-same-origin'), 'the host page must stay unreachable');
  assert.ok(!__internals.FRAME_SANDBOX.includes('allow-top-navigation'));
  assert.equal(__internals.ROUTE_BASE, '/plugins/@mostkia/dsh-htmlui');
});

test('placement geometry parses the documented shapes', () => {
  assert.deepEqual(__internals.parseSizeText('520x360'), { w: 520, h: 360 });
  assert.deepEqual(__internals.parseSizeText('520x360+80+60'), { w: 520, h: 360, x: 80, y: 60 });
  assert.deepEqual(__internals.parseSizeText('640X480 + 10 + 20'), { w: 640, h: 480, x: 10, y: 20 });
  assert.deepEqual(__internals.parseSizeText({ w: 400, h: 300 }), { w: 400, h: 300 });
  assert.equal(__internals.parseSizeText(''), undefined);
  assert.equal(__internals.parseSizeText('auto'), undefined);
  assert.equal(__internals.parseSizeText(undefined), undefined);
});

test('a tool result projection becomes a placement record', () => {
  const record = __internals.recordFromMeta(
    {
      htmlui: true,
      op: 'render',
      uiId: 'ui-1a2b3c4d',
      sessionId: 'session-1',
      title: '看板',
      placement: 'float',
      size: '520x360+80+60',
      url: '/plugins/@mostkia/dsh-htmlui/ui/ui-1a2b3c4d?r=3',
      revision: 3,
      bytes: 2048,
    },
    undefined,
  );
  assert.equal(record.uiId, 'ui-1a2b3c4d');
  assert.equal(record.sessionId, 'session-1');
  assert.equal(record.placement, 'float');
  assert.equal(record.sizeText, '520x360+80+60');
  assert.equal(record.revision, 3);
  // Anything that is not an html_ui projection must not enter the store.
  assert.equal(__internals.recordFromMeta({ htmlui: false, op: 'list' }, 'session-1'), undefined);
  assert.equal(__internals.recordFromMeta({ htmlui: true, op: 'list' }, 'session-1'), undefined);
  assert.equal(__internals.recordFromMeta(undefined, 'session-1'), undefined);
});

test('the store keeps records per session and survives a revision bump', () => {
  store.byId.clear();
  store.bySession.clear();
  store.tickets.clear();
  const base = { htmlui: true, op: 'render', uiId: 'ui-aaaa1111', sessionId: 'session-a', title: 'A', placement: 'inline', revision: 1 };
  __internals.publish(__internals.recordFromMeta(base, undefined));
  __internals.publish(__internals.recordFromMeta({ ...base, uiId: 'ui-bbbb2222', title: 'B' }, undefined));
  assert.equal(__internals.recordsFor('session-a').length, 2);
  assert.equal(__internals.recordsFor('session-b').length, 0);
  assert.deepEqual(
    __internals.recordsFor('session-a').map((record) => record.title),
    ['A', 'B'],
  );
  assert.equal(__internals.recordsIn('session-a', ['inline']).length, 2);
  assert.equal(__internals.recordsIn('session-a', ['float']).length, 0);

  // A revision bump invalidates the cached document URL for that record only.
  store.tickets.set('ui-aaaa1111', { url: 'stale', theme: 'light' });
  store.tickets.set('ui-bbbb2222', { url: 'fresh', theme: 'light' });
  __internals.publish(__internals.recordFromMeta({ ...base, revision: 2 }, undefined));
  assert.equal(store.tickets.get('ui-aaaa1111'), undefined);
  assert.equal(store.tickets.get('ui-bbbb2222').url, 'fresh');
});

test('retiring a record detaches it from its session and clears fullscreen', () => {
  store.byId.clear();
  store.bySession.clear();
  const meta = { htmlui: true, op: 'render', uiId: 'ui-cccc3333', sessionId: 'session-c', title: 'C', placement: 'fullscreen', revision: 1 };
  __internals.publish(__internals.recordFromMeta(meta, undefined));
  store.fullscreen = 'ui-cccc3333';
  store.collapsed.set('ui-cccc3333', true);
  __internals.retire('ui-cccc3333');
  assert.equal(store.byId.get('ui-cccc3333'), undefined);
  assert.equal(__internals.recordsFor('session-c').length, 0);
  assert.equal(store.fullscreen, null);
  assert.equal(store.collapsed.has('ui-cccc3333'), false, 'a retired surface leaves no local state behind');
});

test('the viewed session resolves from the current pointer or the main view', () => {
  const ctx = { sessions: { list: { getSnapshot: () => ({ current: 'session-x', byId: {} }) } } };
  assert.equal(__internals.resolveViewedSessionId(ctx), 'session-x');
  const fallback = {
    sessions: {
      list: {
        getSnapshot: () => ({
          current: undefined,
          byId: { 'session-y': { id: 'session-y', retainedBy: { mainView: 1 } }, 'session-z': { id: 'session-z', retainedBy: { mainView: 0 } } },
        }),
      },
    },
  };
  assert.equal(__internals.resolveViewedSessionId(fallback), 'session-y');
  assert.equal(__internals.resolveViewedSessionId({ sessions: {} }), undefined);
  assert.equal(__internals.resolveViewedSessionId({}), undefined);
});

test('tool card props are read defensively across phases', () => {
  assert.deepEqual(__internals.argsOf({ arguments: '{"op":"render"}' }), { op: 'render' });
  assert.deepEqual(__internals.argsOf({ arguments: { op: 'close' } }), { op: 'close' });
  assert.equal(__internals.argsOf({ arguments: 'not json' }), undefined);
  assert.equal(__internals.argsOf(undefined), undefined);
  assert.deepEqual(__internals.metaOf({ meta: { htmlui: true } }), { htmlui: true });
  assert.equal(__internals.metaOf({ meta: 'nope' }), undefined);
  assert.equal(__internals.metaOf({}), undefined);
});

test('session identity is read from the composer dock owner props', () => {
  assert.equal(__internals.sessionIdOf({ session: { id: 'session-1' } }), 'session-1');
  assert.equal(__internals.sessionIdOf({ session: { sessionId: 'session-2' } }), 'session-2');
  assert.equal(__internals.sessionIdOf({ sessionId: 'session-3' }), 'session-3');
  assert.equal(__internals.sessionIdOf({}), undefined);
});

test('a seat that hands no session falls back to the one being viewed', () => {
  // The input zones do not always carry a session. Relying on the props alone is how
  // a docked interface rendered nowhere while the overlay and the drawer stayed up.
  const ctx = {
    sessions: {
      list: {
        getSnapshot: () => ({ current: 'session-viewed', byId: {} }),
        subscribe: () => () => {},
      },
    },
  };
  assert.equal(__internals.resolveSessionId({ ctx }), 'session-viewed');
  // The owner's own value still wins when it is there.
  assert.equal(__internals.resolveSessionId({ ctx, session: { sessionId: 'session-own' } }), 'session-own');
  assert.equal(__internals.resolveSessionId({ sessionId: 'session-direct', ctx }), 'session-direct');
  // And a context that cannot answer is not a crash.
  assert.equal(__internals.resolveSessionId({}), undefined);
  assert.equal(__internals.resolveSessionId(undefined), undefined);
});

test('republishing an identical record notifies nobody', () => {
  __internals.state.byId.clear();
  __internals.state.bySession.clear();
  const meta = { htmlui: true, op: 'render', uiId: 'ui-eeee5555', sessionId: 'session-e', title: 'E', placement: 'inline', revision: 4, bytes: 12 };
  __internals.publish(__internals.recordFromMeta(meta, undefined));
  const after = __internals.state.revision;
  // A component effect that republishes the same projection must not re-render
  // itself forever.
  __internals.publish(__internals.recordFromMeta({ ...meta }, undefined));
  assert.equal(__internals.state.revision, after, 'an identical projection is a no-op');
  // A real change still notifies.
  __internals.publish(__internals.recordFromMeta({ ...meta, revision: 5 }, undefined));
  assert.equal(__internals.state.revision, after + 1);
  // So does a placement change, which invalidates the cached document URL.
  __internals.state.tickets.set('ui-eeee5555', { url: 'stale', theme: 'light' });
  __internals.publish(__internals.recordFromMeta({ ...meta, revision: 6, placement: 'float' }, undefined));
  assert.equal(__internals.state.tickets.get('ui-eeee5555'), undefined);
});

test('a session converges on what the host reports', () => {
  __internals.state.byId.clear();
  __internals.state.bySession.clear();
  const record = (uiId) => ({ htmlui: true, op: 'render', uiId, sessionId: 'session-c', title: uiId, placement: 'inline', revision: 1 });
  __internals.publish(__internals.recordFromMeta(record('ui-11110000'), undefined));
  __internals.publish(__internals.recordFromMeta(record('ui-22220000'), undefined));
  // The host no longer lists the first one: it was closed from elsewhere.
  __internals.convergeSession('session-c', [
    { uiId: 'ui-22220000', sessionId: 'session-c', title: 'two', placement: 'float', sizeText: '', revision: 2, bytes: 0 },
    { uiId: 'ui-33330000', sessionId: 'session-c', title: 'three', placement: 'panel', sizeText: '', revision: 1, bytes: 0 },
  ]);
  assert.deepEqual(
    __internals.recordsFor('session-c').map((entry) => entry.uiId).sort(),
    ['ui-22220000', 'ui-33330000'],
  );
  assert.equal(__internals.state.byId.get('ui-22220000').placement, 'float', 'the host answer wins');
  // A refused or malformed answer changes nothing.
  __internals.convergeSession('session-c', undefined);
  assert.equal(__internals.recordsFor('session-c').length, 2);
});

test('the seats share one list answer instead of each asking', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return Promise.resolve({
      json: () => Promise.resolve({ ok: true, count: 1, uis: [{ uiId: 'ui-10100000', sessionId: 'session-sync', title: 'one', placement: 'panel', revision: 1, bytes: 1, sizeText: '' }] }),
    });
  };
  try {
    __internals.state.byId.clear();
    __internals.state.bySession.clear();
    __internals.state.sessionSync.clear();
    // Five seats render at once on a page load; they must make one request.
    await Promise.all([
      __internals.syncSession('session-sync'),
      __internals.syncSession('session-sync'),
      __internals.syncSession('session-sync'),
    ]);
    assert.equal(calls.filter((call) => call.url.endsWith('/ui/list')).length, 1, 'one request for the session');
    assert.equal(__internals.recordsFor('session-sync').length, 1, 'and the seats all see the answer');
    // An explicit refresh asks again.
    await __internals.syncSession('session-sync', { force: true });
    assert.equal(calls.filter((call) => call.url.endsWith('/ui/list')).length, 2);
    // A session with no id is not a request at all.
    await __internals.syncSession(undefined);
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
    __internals.state.sessionSync.clear();
  }
});

test('a reloaded page rebuilds every seat from the host list alone', () => {
  // After F5 the transcript may be virtualized, so the tool cards are not rendered:
  // every surface has to come back from /ui/list, whose records carry no `htmlui`
  // flag and a different shape. This is what the reload path depends on.
  __internals.state.byId.clear();
  __internals.state.bySession.clear();
  resetRightPane();
  const hostRecord = (uiId, placement, extra) =>
    Object.assign({ uiId, sessionId: 'session-reload', title: `t-${uiId}`, placement, revision: 1, bytes: 10, sizeText: '' }, extra);
  __internals.convergeSession('session-reload', [
    hostRecord('ui-aaaa0001', 'dock-right'),
    hostRecord('ui-aaaa0002', 'float', { size: { w: 500, h: 400, x: 20, y: 20 }, sizeText: '500x400+20+20' }),
    hostRecord('ui-aaaa0003', 'background'),
    hostRecord('ui-aaaa0004', 'fullscreen'),
    hostRecord('ui-aaaa0005', 'inline'),
  ]);
  assert.equal(__internals.recordsFor('session-reload').length, 5);
  // The right pane is reset here, so the fallback is active and the dock claims
  // dock-right — the only placement that has a second possible seat.
  assert.deepEqual(
    __internals.recordsIn('session-reload', __internals.dockPlacements(['dock-right'])).map((entry) => entry.placement).sort(),
    ['dock-right'],
  );
  assert.equal(__internals.recordsIn('session-reload', ['inline']).length, 1);
  assert.equal(__internals.recordsIn('session-reload', ['dock-right']).length, 1);
  assert.equal(__internals.recordsIn('session-reload', ['background']).length, 1);
  assert.equal(__internals.recordsIn('session-reload', ['float']).length, 1);
  const fullscreen = __internals.activeFullscreen(__internals.recordsFor('session-reload'));
  assert.equal(fullscreen === undefined ? undefined : fullscreen.uiId, 'ui-aaaa0004', 'the layer finds its record');
  assert.equal(fullscreen.title, 't-ui-aaaa0004', 'and the title the client renders is a string');
});

test('a superseded card stops claiming the interface', () => {
  __internals.state.byId.clear();
  __internals.state.bySession.clear();
  const record = (uiId, revision) => ({ htmlui: true, op: 'render', uiId, sessionId: 'session-r', title: uiId, placement: 'inline', revision });
  // Before the store knows the id, the card renders (it is about to publish).
  assert.equal(__internals.isCurrentRevision('ui-55550000', 1), true);
  __internals.publish(__internals.recordFromMeta(record('ui-55550000', 2), undefined));
  assert.equal(__internals.isCurrentRevision('ui-55550000', 2), true, 'the card carrying the current revision renders');
  assert.equal(__internals.isCurrentRevision('ui-55550000', 1), false, 'the earlier card yields to it');
  // A card that is ahead of the store must not be hidden while it catches up.
  assert.equal(__internals.isCurrentRevision('ui-55550000', 3), true);
});

test('the fullscreen layer opens by itself and honours minimizing it', () => {
  const fullscreenRecord = (uiId) => ({ uiId, placement: 'fullscreen', sessionId: 'session-1' });
  __internals.state.fullscreen = null;
  __internals.state.fullscreenDismissed.clear();
  assert.equal(__internals.activeFullscreen([]), undefined);

  const first = fullscreenRecord('ui-aaaa0001');
  assert.equal(__internals.activeFullscreen([first]).uiId, 'ui-aaaa0001');

  // Minimizing the fullscreen layer must keep it put away. The old selection logic re-picked
  // the same record on the next render, so the button looked broken.
  __internals.state.fullscreen = null;
  __internals.state.fullscreenDismissed.add('ui-aaaa0001');
  assert.equal(__internals.activeFullscreen([first]), undefined);

  // Opening it explicitly wins over the dismissal.
  __internals.state.fullscreen = 'ui-aaaa0001';
  assert.equal(__internals.activeFullscreen([first]).uiId, 'ui-aaaa0001');

  // A newly attached interface opens by itself again.
  __internals.state.fullscreen = null;
  const second = fullscreenRecord('ui-bbbb0002');
  assert.equal(__internals.activeFullscreen([first, second]).uiId, 'ui-bbbb0002');

  // Retiring the pinned interface clears both the pin and its dismissal.
  __internals.state.fullscreen = 'ui-bbbb0002';
  __internals.state.fullscreenDismissed.add('ui-bbbb0002');
  __internals.retire('ui-bbbb0002');
  assert.equal(__internals.state.fullscreen, null);
  assert.equal(__internals.state.fullscreenDismissed.has('ui-bbbb0002'), false);
  assert.equal(__internals.activeFullscreen([first]), undefined, 'the one still dismissed stays dismissed');
});

// ------------------------------------------------- creating before a Session exists

test('creation waits for a Session that has a message', () => {
  // 「新建会话」 opens a real Session at once, and the shell lists it with `blank: true`
  // until the first message arrives. Creating an interface there produced one the reader
  // could not reach again: the HTML manager is a view of the conversation, and a Session
  // with no messages has no conversation. This is the first half of the guard — knowing
  // which Sessions are still drafts, and hearing when one stops being one.
  let snapshot = {
    phase: 'ready',
    byId: {
      'session-draft': { id: 'session-draft', blank: true },
      'session-real': { id: 'session-real', blank: false },
    },
  };
  const listeners = [];
  const store = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.push(listener);
      return () => {};
    },
  };
  const context = createClientContext({ sessions: { list: store } });
  const disposes = [];
  __internals.wireSessionCatalogue(context, disposes);

  assert.equal(__internals.creationBlocked('session-draft'), true, 'a Session with no message cannot create');
  assert.equal(__internals.creationBlocked('session-real'), false, 'a Session with a conversation can');
  assert.equal(__internals.creationBlocked(undefined), true, 'and no Session at all certainly cannot');
  assert.equal(
    __internals.creationBlocked('session-unheard-of'),
    false,
    'a row this page has not heard of is not called a draft: a stale catalogue must not lock a real Session out',
  );

  // The first message flips `blank`; the catalogue's own notification is what turns the
  // controls back on, in the same page, without a reload.
  const before = __internals.state.revision;
  snapshot = {
    phase: 'ready',
    byId: {
      'session-draft': { id: 'session-draft', blank: false },
      'session-real': { id: 'session-real', blank: false },
    },
  };
  for (const listener of listeners) listener();
  assert.equal(__internals.creationBlocked('session-draft'), false, 'the first message enables creation');
  assert.ok(__internals.state.revision > before, 'and the page is told to re-render');

  for (const dispose of disposes) dispose();
  __internals.state.sessionDrafts = new Set();
});

test('the composer entry is greyed out and says why until the Session can hold an interface', () => {
  // The second half: the control the reader actually presses. A disabled button shows no
  // tooltip of its own in any current browser, and a phone has no hover at all, so the
  // sentence is drawn as a card by a wrapper — the button is not a pointer target, which is
  // what makes the card reachable by a pointer, a thumb and a keyboard alike.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve({ json: () => Promise.resolve({ ok: false }) });
  try {
    __internals.state.sessionDrafts = new Set(['session-draft']);
    const blocked = __internals.HtmlUiTemplateButton({ sessionId: 'session-draft' });
    assert.equal(blocked.type, __internals.BlockedControl, 'the hint card wraps the entry');
    assert.equal(blocked.props.hint, __internals.MESSAGES.en.createNeedsSession, 'and carries the reason');
    assert.equal(blocked.props.hintTitle, __internals.MESSAGES.en.createNeedsSessionTitle);
    const control = blocked.children[0];
    assert.equal(control.type, 'button');
    assert.equal(control.props.disabled, true, 'the entry cannot be pressed');
    assert.equal(control.props['aria-disabled'], 'true');
    assert.equal(control.props.style.pointerEvents, 'none', 'so the wrapper owns the pointer and the card');

    // The wrapper itself is keyboard-reachable and opens the card on every one of the three
    // gestures: hover, tap and focus.
    const wrapper = __internals.BlockedControl(blocked.props === undefined ? {} : { ...blocked.props, children: control });
    assert.equal(wrapper.type, 'span');
    assert.equal(wrapper.props.role, 'button');
    assert.equal(wrapper.props.tabIndex, 0, 'a keyboard can reach it');
    assert.equal(wrapper.props['aria-disabled'], 'true');
    assert.equal(wrapper.props['aria-label'], __internals.MESSAGES.en.createNeedsSession);
    assert.equal(wrapper.props['data-dsh-htmlui-blocked'], '');
    for (const handler of ['onMouseEnter', 'onClick', 'onFocus']) {
      assert.equal(typeof wrapper.props[handler], 'function', `${handler} opens the card`);
    }
    assert.equal(wrapper.children[0], control, 'the disabled control still renders inside it');
    assert.equal(wrapper.children[1], null, 'and no card is shown until it is asked for');

    // A Session with a conversation gets the plain button back, and pressing it opens the sheet.
    __internals.state.sessionDrafts = new Set();
    __internals.state.create.open = false;
    const enabled = __internals.HtmlUiTemplateButton({ sessionId: 'session-real' });
    assert.equal(enabled.type, 'button');
    assert.equal(enabled.props.disabled, false);
    assert.equal(enabled.props.title, __internals.MESSAGES.en.templatesTooltip);
    enabled.props.onClick();
    assert.equal(__internals.state.create.open, true, 'pressing it opens the create sheet');
  } finally {
    globalThis.fetch = originalFetch;
    __internals.state.create.open = false;
    __internals.state.sessionDrafts = new Set();
  }
});

test('the hint card stays inside the viewport', () => {
  // The card is positioned once, from measured rectangles, so the arithmetic is what decides
  // whether a phone can read it at all. A composer entry sits near the right edge and near
  // the bottom of the screen — the exact pair of edges that clamps.
  const card = { width: 260, height: 72 };
  const desktop = { width: 1280, height: 800 };
  // Normal case: above the control, right edges aligned.
  assert.deepEqual(
    __internals.hintCardPosition({ left: 1140, right: 1200, top: 700, bottom: 726 }, card, desktop),
    { left: 940, top: 618 },
  );
  // No room above: the card goes below, still inside the viewport.
  assert.deepEqual(
    __internals.hintCardPosition({ left: 40, right: 100, top: 20, bottom: 46 }, card, desktop),
    { left: 8, top: 56 },
  );
  // A phone: opening leftwards from the control's right edge keeps it on screen.
  assert.deepEqual(
    __internals.hintCardPosition({ left: 300, right: 380, top: 700, bottom: 724 }, card, { width: 390, height: 844 }),
    { left: 120, top: 618 },
  );
});

test('a draft Session refuses a render at the sink too', async () => {
  // Every control is guarded, but the refusal must be true even for a caller added later:
  // the render path itself declines, and nothing reaches the host.
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    calls += 1;
    return Promise.resolve({ json: () => Promise.resolve({ ok: false }) });
  };
  try {
    __internals.state.sessionDrafts = new Set(['session-draft']);
    const before = __internals.state.templates.error;
    assert.equal(await __internals.applyTemplateInto('blank', 'session-draft'), false);
    assert.equal(calls, 0, 'nothing reached the host');
    assert.equal(__internals.state.templates.error, before, 'and the refusal is not reported as a host failure');
  } finally {
    globalThis.fetch = originalFetch;
    __internals.state.sessionDrafts = new Set();
  }
});

test('the fullscreen column follows its seat, not the window', () => {
  // The fullscreen layer is drawn from the conversation column's measured edges. A window
  // resize used to be the only trigger — but collapsing the sidebar hands width back
  // without resizing anything, so the layer kept the old left edge and width and left the
  // space the sidebar gave up uncovered. The measurement is what a ResizeObserver on the
  // seat drives; this is the rule it applies.
  const seat = (left, width) => ({ getBoundingClientRect: () => ({ left, width }) });
  __internals.state.column = { left: 280, width: 993 };
  assert.equal(__internals.syncColumnFrom(seat(56, 1217)), true, 'a new seat rectangle is taken');
  assert.deepEqual(__internals.state.column, { left: 56, width: 1217 });

  const revision = __internals.state.revision;
  assert.equal(__internals.syncColumnFrom(seat(56, 1217)), false, 'the same rectangle is a no-op');
  assert.equal(__internals.state.revision, revision, 'and re-renders nothing');

  assert.equal(__internals.syncColumnFrom(seat(56, 0)), false, 'a seat with no width is not a measurement');
  assert.deepEqual(__internals.state.column, { left: 56, width: 1217 }, 'so it cannot collapse the layer');
  assert.equal(__internals.syncColumnFrom(undefined), false, 'and a seat that is not mounted is not either');

  __internals.state.column = { left: 0, width: 0 };
});
