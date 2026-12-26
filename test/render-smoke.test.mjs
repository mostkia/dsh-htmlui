/**
 * Shallow render smoke tests for @mostkia/dsh-htmlui's browser half.
 *
 * The components are normally rendered by React inside the DSH page, and this
 * package ships without a renderer (no react-dom, no test renderer). These tests
 * therefore call each component function with a stub hook runtime and walk the
 * element tree it returns. That is a "shallow render": it proves the branches
 * execute, that the tree carries the expected elements and copy, and that no
 * branch throws — it does NOT prove React's scheduling, effects, or layout. The
 * frame's sandbox attribute is asserted where it is declared, and the live page
 * remains the only full acceptance.
 *
 * Run: node test/render-smoke.test.mjs
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

// ------------------------------------------------------------------ fake React

/**
 * The `useState` the client will actually call.
 *
 * `client.js` does `const { useState } = require('react')` once, at load, so the hook it calls is
 * the function handed over at that moment — reassigning a property on the stub afterwards would
 * change nothing. This indirection is what lets `renderStateful` swap in a state-carrying version
 * for the two tests that read a two-step confirmation, while every other test keeps the
 * "every render starts clean" behaviour the rest of this file is written against.
 */
const statelessUseState = (initial) => [typeof initial === 'function' ? initial() : initial, () => {}];
let activeUseState = statelessUseState;

/** Deterministic hooks: enough to execute a branch, never to run an effect. */
function stubReact() {
  const note = (name) => {
    if (hookLog !== null) hookLog.push(name);
  };
  return {
    Component: class Component {
      constructor(props) {
        this.props = props;
      }
    },
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    // Deliberately not `activeUseState` itself: the client captures this arrow, and the arrow
    // reads whichever implementation is current when it is called.
    useState: (initial) => {
      note('useState');
      return activeUseState(initial);
    },
    useEffect: () => {
      note('useEffect');
    },
    useRef: (initial) => {
      note('useRef');
      return { current: initial };
    },
    useCallback: (fn) => {
      note('useCallback');
      return fn;
    },
    useMemo: (fn) => {
      note('useMemo');
      return fn();
    },
    useSyncExternalStore: (subscribe, getSnapshot) => {
      note('useSyncExternalStore');
      return getSnapshot();
    },
  };
}

/**
 * Records one component's OWN hook sequence, so a changing order can be caught.
 * Children are not walked: React error #310 is about the hooks a component itself
 * calls being a different count than on its previous render, not about its subtree.
 */
let hookLog = null;
function hookOrder(Component, props) {
  hookLog = [];
  try {
    Component(props);
  } catch {
    /* a throw still leaves the order that preceded it, which is the point */
  }
  const seen = hookLog.join(' ');
  hookLog = null;
  return seen;
}

const loaded = [];
globalThis.window = {
  __ModuleLoader__: {
    load(module) {
      loaded.push(module);
    },
  },
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document = {
  body: null,
  documentElement: { attributes: {}, setAttribute() {}, classList: { contains: () => false } },
  dispatchEvent() {},
};

await import('../client.js');
const ReactStub = stubReact();
const exported = loaded[0].factory((id) => {
  if (id === 'react') return ReactStub;
  throw new Error(`unexpected require(${id})`);
});
const { __internals } = exported;
const { state } = __internals;

// --------------------------------------------------------------- tree walking

/**
 * Walk an element tree, expanding this package's own components shallowly.
 * @returns {{ text: string, elements: object[] }}
 */
function walk(node, elements = [], text = []) {
  if (node === null || node === undefined || node === false) return { elements, text };
  if (typeof node === 'string' || typeof node === 'number') {
    text.push(String(node));
    return { elements, text };
  }
  if (Array.isArray(node)) {
    for (const child of node) walk(child, elements, text);
    return { elements, text };
  }
  if (typeof node.type === 'function') {
    elements.push(node);
    walk(node.type(node.props), elements, text);
    return { elements, text };
  }
  elements.push(node);
  for (const child of node.children ?? []) walk(child, elements, text);
  return { elements, text };
}

const render = (component, props) => {
  const tree = walk(component(props ?? {}));
  return { tree, text: tree.text.join(' '), elements: tree.elements };
};

/**
 * Render one function component so its hook state survives across renders.
 *
 * The stub above hands every render a brand-new state (`useState` returns its initial value and a
 * no-op setter), which is what makes the plain `render` a *shallow* render. A two-step
 * confirmation cannot be read that way: whether the second press acts depends on what the first
 * press stored, so the interaction would be untestable. This models the one thing React does here
 * — a state update is visible to the next render — without pulling in a renderer.
 *
 * The cells live in `__internals.state.hookState`, not in module scope, so the reset every test
 * already calls (`resetStore`) clears them too, and they never leak between suites.
 *
 * @returns the walked tree, plus `press(label)` — which clicks the button carrying that label and
 *          re-renders — and the elements/text of the last render.
 */
let statefulKey = 0;
function renderStateful(component, props) {
  const store = __internals.state;
  if (store.hookState === undefined) store.hookState = new Map();
  const key = `stateful-${++statefulKey}`;
  const renderOnce = (nextProps) => {
    const cells = [];
    activeUseState = (initial) => {
      const index = cells.length;
      const cell = `${key}:${index}`;
      const seed = () => (typeof initial === 'function' ? initial() : initial);
      const value = store.hookState.has(cell) ? store.hookState.get(cell) : seed();
      // Written straight through rather than queued: this helper models "a state update is visible
      // to the next render", and the next render is the one `rerender` runs on demand.
      const set = (next) => store.hookState.set(cell, typeof next === 'function' ? next(value) : next);
      cells.push(value);
      return [value, set];
    };
    let tree;
    try {
      tree = walk(component(nextProps));
    } finally {
      cells.forEach((value, index) => {
        const cell = `${key}:${index}`;
        if (!store.hookState.has(cell)) store.hookState.set(cell, value);
      });
      activeUseState = statelessUseState;
    }
    return { tree, text: tree.text.join(' '), elements: tree.elements };
  };
  const api = { rerender: (nextProps) => Object.assign(api, renderOnce(nextProps ?? props)) };
  Object.assign(api, renderOnce(props));
  /** Click the one button carrying this label, then re-render — the second press of a two-step. */
  api.press = (label) => {
    const target = buttonsLabelled({ elements: api.elements }, label)[0];
    assert.ok(target !== undefined, `a button labelled ${label} is on screen`);
    target.props.onClick();
    api.rerender(props);
  };
  return api;
}

const recordFor = (placement, overrides = {}) => ({
  uiId: 'ui-1a2b3c4d',
  sessionId: 'session-1',
  title: '看板',
  placement,
  sizeText: '520x360+40+40',
  revision: 1,
  bytes: 10,
  createdAt: 1,
  ...overrides,
});

function resetStore(records = []) {
  state.byId.clear();
  state.bySession.clear();
  state.tickets.clear();
  state.collapsed.clear();
  state.hidden.clear();
  state.fullscreen = null;
  state.fullscreenDismissed.clear();
  // The manager's own memory of "this project's interface was closed on purpose": it outlives a
  // render by design, so a suite that forgets it hands the next one a row it did not create.
  state.dismissedTemplates.clear();
  state.rightPane.available = false;
  state.rightPane.controller = undefined;
  // Inline hosting is per page, not per record: a reset has to forget it too, or one suite's
  // hosted document would appear in the next one's overlay.
  state.inlineHosted.clear();
  state.inlineSeats.clear();
  state.inlineHeights.clear();
  resetCreate();
  for (const entry of records) __internals.publish(entry);
}

/** The create dialog is shared state, so every reset has to close it too. */
function resetCreate() {
  state.create = { open: false, source: 'blank', placement: 'dock-right', busy: false };
}

// ----------------------------------------------------------------- fixtures

/**
 * One catalogue row for a project that ships a backend, as the host reports it: declared,
 * allowed, resident and running. The marks the UI draws all hang off these four booleans.
 */
const backendProject = (overrides = {}) => ({
  slug: 'heimiao',
  name: '黑喵',
  description: '',
  bytes: 1,
  backend: Object.assign({ declared: true, allowed: true, resident: true, loaded: true }, overrides),
});

/** The catalogue is shared state; every test that needs one sets the whole shape. */
function setCatalogue(items) {
  state.templates = {
    open: true,
    loaded: true,
    loadedAt: Date.now(),
    items,
    candidates: [],
    error: null,
    dir: '/opt/html-templates',
    configured: true,
    asked: true,
    savingDir: false,
    adopting: '',
    notice: null,
  };
}

/**
 * Render with our own Chinese table active. These assertions are about the words a reader
 * reads, and the default in this harness is English — the table has to be the one in play.
 */
function withChinese(fn) {
  const previous = document.documentElement.lang;
  document.documentElement.lang = 'zh';
  try {
    return fn();
  } finally {
    document.documentElement.lang = previous;
  }
}

/** Every button whose first child is exactly this label. */
const buttonsLabelled = (tree, label) =>
  tree.elements.filter((element) => element.type === 'button' && Array.isArray(element.children) && element.children[0] === label);

const checkboxes = (tree) => tree.elements.filter((element) => element.type === 'input' && element.props?.type === 'checkbox');

// --------------------------------------------------------------------- tests

test('an inline frame is seamless: no chrome, no border, content-sized', () => {
  const { text, elements } = render(__internals.HtmlUiFrame, { record: recordFor('inline'), theme: 'light', variant: 'inline' });
  // The body is the ticket-less state until the effect resolves.
  assert.match(text, /Preparing interface/u);
  assert.ok(elements.length > 0);
  // It reads as part of the conversation: the title is not drawn, there is no close
  // control, and no box around it.
  assert.ok(!text.includes('看板'), 'no title row');
  assert.ok(!text.includes('✕'), 'no close control');
  const styles = elements.map((element) => element.props.style ?? {});
  for (const style of styles) {
    assert.notEqual(style.border, '1px solid var(--dsw-alias-border-l1, #ddd)', 'no frame border');
    assert.equal(style.background === 'var(--dsw-alias-bg-base, #fff)', false, 'no opaque background');
  }
  // The height comes from the document's own measurement when it reports one.
  const measured = render(__internals.HtmlUiFrame, {
    record: recordFor('inline'),
    theme: 'light',
    variant: 'inline',
    initialSize: { h: 180 },
  });
  assert.match(measured.text, /Preparing interface/u);
  // The height convention, unchanged by hosting: a document taller than the cap scrolls inside
  // its own frame instead of swallowing the conversation, a very short one keeps a floor, and a
  // document that reports nothing — everything in it positioned, so it has no measurable height
  // — gets a sensible box. The seat and the frame ask one function for this number, so the room
  // the transcript reserves and the room the document is drawn in can never disagree.
  const boxHeight = (initialSize) =>
    render(__internals.HtmlUiFrame, { record: recordFor('inline', { sizeText: '' }), theme: 'light', variant: 'inline', initialSize }).elements[0]
      .props.style.height;
  assert.equal(boxHeight({ h: 4000 }), '640px', 'a very long document is capped, so it scrolls itself');
  assert.equal(boxHeight({ h: 12 }), '60px', 'a very short one keeps a floor');
  assert.equal(boxHeight(undefined), '220px', 'a document that reports nothing gets the default box');
  assert.equal(boxHeight({ h: 300 }), '300px', 'and an ordinary one is taken as it measures');
  assert.equal(__internals.inlineHeightOf(4000), 640, 'the seat reserves exactly what the frame draws');
});

test('a failing surface reports itself instead of rendering nothing', () => {
  // Silence is the worst outcome for a seat: a dock that renders nothing looks exactly
  // like a plugin that is not installed. The boundary turns it into a line to report.
  const boundary = new __internals.HtmlUiBoundary({ ctx: undefined, children: null });
  assert.equal(boundary.state.error, null, 'a healthy boundary holds no error');
  const failed = new __internals.HtmlUiBoundary({ ctx: undefined, children: null });
  failed.state = { error: new Error('boom') };
  const text = walk(failed.render()).text.join('');
  assert.match(text, /failed to render/u);
  assert.match(text, /boom/u);
  assert.equal(__internals.HtmlUiBoundary.getDerivedStateFromError(new Error('x')).error.message, 'x');
  assert.match(__internals.CLIENT_ACTIVE_LINE, /client active/u);
});

test('the tool card asks for its own row to open, and tolerates an owner without one', () => {
  // The tool row is collapsed by default, and an inline interface lives inside it:
  // without this the caller asks for a panel and sees a one-line tool call.
  const calls = [];
  const disclosure = __internals.useOptionalDisclosure({
    useDisclosure: () => ({ expanded: false, setExpanded: (open) => calls.push(open), toggle: () => {} }),
  });
  assert.equal(disclosure.expanded, false);
  disclosure.setExpanded(true);
  assert.deepEqual(calls, [true], 'the card can open its own row');
  // A slimmer owner that supplies no hook must not crash the card.
  assert.equal(__internals.useOptionalDisclosure({}), null);
  assert.equal(__internals.useOptionalDisclosure({ useDisclosure: 'not a hook' }), null);
});

test('a float frame carries its own drag chrome and a close control', () => {
  const { text } = render(__internals.HtmlUiFrame, { record: recordFor('float'), theme: 'light', variant: 'float', onDismiss: () => {} });
  assert.match(text, /看板/);
  assert.match(text, /float/);
  assert.match(text, /✕/u);
});

test('a background frame renders no chrome at all', () => {
  const withChrome = render(__internals.HtmlUiFrame, { record: recordFor('dock-top'), theme: 'light', variant: 'dock', onDismiss: () => {} });
  assert.match(withChrome.text, /✕/u, 'a dock frame has chrome');
  const background = render(__internals.HtmlUiFrame, { record: recordFor('background'), theme: 'light', variant: 'background' });
  assert.ok(!background.text.includes('✕'), 'a background frame must not offer controls');
  assert.ok(!background.text.includes('background'), 'nor a placement label');
  assert.match(background.text, /Preparing interface/u, 'but it still renders the document');
});

test('the tool card reports each phase without throwing', () => {
  resetStore();
  const preparing = render(__internals.HtmlUiToolView, { phase: 'preparing', block: {} });
  assert.match(preparing.text, /Preparing HTML interface/u);

  const started = render(__internals.HtmlUiToolView, {
    phase: 'start',
    block: { arguments: '{"op":"render","placement":"float","title":"看板"}' },
  });
  assert.match(started.text, /HTML UI/);
  assert.match(started.text, /float/);
});

test('an inline tool card points at the tail, and a superseded one yields', () => {
  const meta = { htmlui: true, op: 'render', uiId: 'ui-11110000', sessionId: 'session-1', title: 'A', placement: 'inline', revision: 1, bytes: 5 };
  resetStore();
  const first = render(__internals.HtmlUiToolView, { phase: 'result', block: { meta } });
  assert.match(first.text, /A/);
  // The document is drawn by the turn tail, not by this row: one seat draws it, so a
  // GUI that shows tool rows cannot show two copies of the same interface.
  assert.match(first.text, /shown at the end of this turn/u);
  assert.ok(!first.text.includes('Preparing interface'), 'the row does not draw the document itself');

  // An update arrives: the store moves to revision 2 and the old card yields.
  resetStore([__internals.recordFromMeta({ ...meta, revision: 2 }, undefined)]);
  const superseded = render(__internals.HtmlUiToolView, { phase: 'result', block: { meta } });
  assert.match(superseded.text, /this revision was replaced/u);
  assert.ok(!superseded.text.includes('shown at the end'), 'a superseded card must not claim the current revision');
});

test('a docked card offers the right-column route when the column is available', () => {
  const meta = { htmlui: true, op: 'render', uiId: 'ui-22220000', sessionId: 'session-1', title: 'B', placement: 'dock-right', revision: 1, bytes: 5 };
  resetStore([__internals.recordFromMeta(meta, undefined)]);
  state.rightPane.available = false;
  const fallback = render(__internals.HtmlUiToolView, { phase: 'result', block: { meta } });
  assert.match(fallback.text, /placed: dock-right/u);
  assert.ok(!fallback.text.includes('Open in the right column'), 'no right-column button without the service');

  state.rightPane.available = true;
  state.rightPane.controller = { openTab: () => {} };
  const withColumn = render(__internals.HtmlUiToolView, { phase: 'result', block: { meta } });
  assert.match(withColumn.text, /Open in the right column/u);
});

test('the column is told to close our tab, so an empty panel stops reopening itself', () => {
  // The column keeps its own layout per session, so unregistering the tab *type* cannot take away a
  // tab it already remembers: the session came back with an empty panel every single time, because
  // nothing ever closed the instance. `tabsIn` says whether the layout still holds it, `close` is
  // what takes it out — and only while no right-column interface is using it.
  const controllerFor = (tabs, closed) => ({
    openTab: () => {},
    close: (tabId) => closed.push(tabId),
    tabsIn: () => tabs,
    mounted: { getSnapshot: () => 'session-1' },
  });
  resetStore();
  const closed = [];
  state.rightPane.available = true;
  state.rightPane.controller = controllerFor([{ id: '@mostkia/dsh-htmlui/panel', kind: 'dsh-htmlui-panel' }], closed);
  __internals.releaseRightPaneTab();
  assert.deepEqual(closed, ['@mostkia/dsh-htmlui/panel'], 'the column is asked to close this plugin’s tab');

  // An interface is using that tab: it is not stale, and closing it would take away the reader's work.
  const withInterface = [];
  resetStore([
    __internals.recordFromMeta(
      { htmlui: true, op: 'render', uiId: 'ui-33330000', sessionId: 'session-1', title: 'D', placement: 'dock-right', revision: 1, bytes: 5 },
      undefined,
    ),
  ]);
  state.rightPane.available = true;
  state.rightPane.controller = controllerFor([{ id: '@mostkia/dsh-htmlui/panel', kind: 'dsh-htmlui-panel' }], withInterface);
  __internals.releaseRightPaneTab();
  assert.deepEqual(withInterface, [], 'a tab that still holds an interface is left alone');

  // A column that offers no close is left alone: guessing at its internals would be worse than the
  // empty panel, and the reader can always close the tab by hand.
  resetStore();
  state.rightPane.controller = { openTab: () => {} };
  assert.doesNotThrow(() => __internals.releaseRightPaneTab(), 'no close on offer, no complaint');
});

test('an expanded column with nothing in it is collapsed, not left standing open', () => {
  // The other half of the same report: the tab went away but `expanded` stayed true, and `expanded`
  // is persisted per session — so the column still opened by itself, empty. The shell collapses the
  // column only when it *cannot* close the tab, so this has to be done here.
  const collapsed = [];
  const controllerFor = (tabs, expanded) => ({
    openTab: () => {},
    tabsIn: () => tabs,
    mounted: { getSnapshot: () => 'session-1' },
    isExpanded: () => expanded.value,
    toggleExpanded: () => {
      collapsed.push(true);
      expanded.value = false;
    },
  });
  resetStore();
  const expanded = { value: true };
  state.rightPane.available = true;
  state.rightPane.controller = controllerFor([], expanded);
  __internals.releaseRightPaneTab();
  assert.deepEqual(collapsed, [true], 'an empty column that is standing open is collapsed');

  // Someone else's tab is in there: that column is open because they are using it.
  const keptOpen = [];
  const otherExpanded = { value: true };
  resetStore();
  state.rightPane.controller = {
    openTab: () => {},
    tabsIn: () => [{ id: 'tab9', kind: 'dsh-client-ui-sidebar-terminal' }],
    mounted: { getSnapshot: () => 'session-1' },
    isExpanded: () => otherExpanded.value,
    toggleExpanded: () => keptOpen.push(true),
  };
  __internals.releaseRightPaneTab();
  assert.deepEqual(keptOpen, [], 'another plugin’s tab keeps the column open');

  // Already collapsed: nothing to do, and nothing to toggle (a toggle would open it).
  const alreadyShut = { value: false };
  const touched = [];
  resetStore();
  state.rightPane.controller = {
    openTab: () => {},
    tabsIn: () => [],
    mounted: { getSnapshot: () => 'session-1' },
    isExpanded: () => alreadyShut.value,
    toggleExpanded: () => touched.push(true),
  };
  __internals.releaseRightPaneTab();
  assert.deepEqual(touched, [], 'a collapsed column is left collapsed');
});

test('the fallback dock draws nothing without a record, but still measures the column', () => {
  const meta = (uiId, placement) => ({ htmlui: true, op: 'render', uiId, sessionId: 'session-1', title: uiId, placement, revision: 1, bytes: 5 });
  resetStore();
  // Nothing to draw, so no visible surface: the dock's only output is its measuring
  // node, which is a zero-height child of the conversation column. A fullscreen
  // surface is placed from that measurement rather than over the user's sidebar.
  const idle = render(__internals.HtmlUiDock, { session: { id: 'session-1' }, placements: ['dock-right'] });
  assert.equal(idle.text, '', 'nothing visible without a record');
  assert.ok(idle.elements.length > 0, 'the measuring node is still rendered, which is what the geometry is read from');

  resetStore([__internals.recordFromMeta(meta('ui-33330000', 'float'), undefined)]);
  // A float is not the dock's business, so the dock still draws nothing visible.
  assert.equal(render(__internals.HtmlUiDock, { session: { id: 'session-1' }, placements: ['dock-right'] }).text, '');

  resetStore([__internals.recordFromMeta(meta('ui-44440000', 'dock-right'), undefined)]);
  const claimed = render(__internals.HtmlUiDock, { session: { id: 'session-1' }, placements: ['dock-right'] });
  assert.match(claimed.text, /Preparing interface/u);
  assert.ok(!claimed.text.includes('ui-44440000'), 'a docked surface draws no title row');
  assert.match(claimed.text, /✕/u);
});

test('the right pane renders nothing until it has something to host', () => {
  resetStore();
  // An empty column costs the reader half the frame, and the column is not the
  // plugin's to open or close: with nothing to show, the plugin shows nothing.
  assert.equal(__internals.HtmlUiRightPane({ sessionId: 'session-1' }), null);
  assert.equal(render(__internals.HtmlUiRightPane, { sessionId: 'session-1' }).text, '');

  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-55550000', sessionId: 'session-1', title: 'R', placement: 'dock-right', revision: 1, bytes: 5 }, undefined),
  ]);
  const hosted = render(__internals.HtmlUiRightPane, { sessionId: 'session-1' });
  // The tab carries the title, so the body draws the document without one — but each
  // object keeps its own collapse and close, because the column can hold several.
  assert.match(hosted.text, /Preparing interface/u);
  assert.ok(!hosted.text.includes('R'), 'the tab title is not repeated inside the body');
  assert.match(hosted.text, /✕/u, 'one object can be closed without closing the tab');
  assert.match(hosted.text, /▾/u, 'and collapsed on its own');

  // Collapsing has to give the space back: a collapsed row takes its control row only.
  const expandedRow = hosted.elements.filter((element) => element.props?.style?.flex !== undefined).map((element) => element.props.style.flex);
  assert.ok(expandedRow.includes('1 1 auto'), 'an expanded object shares the column height');
  __internals.state.collapsed.set('ui-55550000', true);
  const collapsed = render(__internals.HtmlUiRightPane, { sessionId: 'session-1' });
  const collapsedRow = collapsed.elements.filter((element) => element.props?.style?.flex !== undefined).map((element) => element.props.style.flex);
  assert.ok(collapsedRow.includes('0 0 auto'), 'a collapsed object keeps only its control row');
  assert.ok(!collapsedRow.includes('1 1 auto'), 'and does not hold an empty share of the column');
  __internals.state.collapsed.delete('ui-55550000');
});

test('the template drawer renders nothing closed and a row per template open', () => {
  const templates = { open: false, loaded: true, items: [], error: null };
  state.templates = templates;
  assert.equal(__internals.HtmlUiTemplateDrawer({ sessionId: 'session-1' }), null, 'a closed drawer occupies nothing');

  templates.open = true;
  templates.items = [
    { slug: 'starter', name: 'starter', description: 'demo panel', bundled: true, bytes: 10 },
    { slug: 'mine', name: 'mine', description: '', bundled: false, bytes: 2 },
  ];
  const open = render(__internals.HtmlUiTemplateDrawer, { sessionId: 'session-1' });
  assert.match(open.text, /New or reuse \(2\)/u);
  assert.match(open.text, /Blank canvas/u, 'the blank canvas is always the first way in');
  assert.match(open.text, /starter/);
  assert.match(open.text, /mine/);
  assert.match(open.text, /Apply/u, 'one action applies it locally');
  assert.match(open.text, /Ask the model/u, 'and one hands it to the model');
  assert.match(open.text, /bundled/u, 'a packaged template is marked');
  // A long catalogue must not push the composer off the screen: the list scrolls inside
  // the drawer instead of growing without limit.
  assert.ok(
    open.elements.some((element) => element.props?.style?.overflowY === 'auto' && element.props?.style?.maxHeight !== undefined),
    'the drawer caps its list height and scrolls it',
  );

  // An empty catalogue and an unavailable one both explain themselves.
  templates.items = [];
  assert.match(render(__internals.HtmlUiTemplateDrawer, { sessionId: 'session-1' }).text, /No templates yet/u);
  templates.error = 'unavailable';
  assert.match(render(__internals.HtmlUiTemplateDrawer, { sessionId: 'session-1' }).text, /Template catalogue unavailable/u);
  templates.open = false;
});

test('the overlay renders nothing without a session, and the fullscreen layer when pinned', () => {
  resetStore();
  assert.equal(__internals.HtmlUiOverlay({ ctx: { sessions: {} } }), null);

  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-66660000', sessionId: 'viewed', title: 'F', placement: 'fullscreen', revision: 1, bytes: 5 }, undefined),
  ]);
  const ctx = { sessions: { list: { getSnapshot: () => ({ current: 'viewed', byId: {} }), subscribe: () => () => {} } } };
  const overlay = render(__internals.HtmlUiOverlay, { ctx });
  assert.match(overlay.text, /fullscreen/u);
  // The layer's own bar: the way out is the float's minimize — the same '—', from the same
  // factory — rather than a differently-worded control of its own.
  assert.match(overlay.text, /—/u, 'the way out is the window minimize the float draws');
  assert.ok(!overlay.text.includes('Back to chat'), 'and it is no longer a control with its own name');
  // The layer draws the chrome, so the frame inside must not draw a second one.
  assert.equal(overlay.text.match(/fullscreen/gu).length, 1, 'exactly one title row');

  // Two surfaces, one pinned: the other stays mounted but hidden, because unmounting would
  // destroy its document and coming back would reload the interface from scratch.
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-66660000', sessionId: 'viewed', title: 'F', placement: 'fullscreen', revision: 1, bytes: 5 }, undefined),
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-66660001', sessionId: 'viewed', title: 'G', placement: 'fullscreen', revision: 1, bytes: 5 }, undefined),
  ]);
  __internals.state.fullscreen = 'ui-66660000';
  const both = render(__internals.HtmlUiOverlay, { ctx });
  const surfaces = both.elements.filter((element) => element.props?.['aria-modal'] === 'true');
  assert.equal(surfaces.length, 2, 'both fullscreen surfaces stay in the tree');
  assert.equal(surfaces.filter((surface) => surface.props.style.display === 'none').length, 1, 'and the inactive one is hidden, not removed');

  // A Session switch swaps the *visibility* of the overlay groups and nothing else: every
  // session keeps its frames mounted while another is on screen, so a float or fullscreen
  // layer comes back exactly as it was instead of being reloaded from scratch. Unmounting them
  // with the session they belonged to is what lost their documents' state on every switch.
  const floatOf = (uiId, sessionId) =>
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId, sessionId, title: uiId, placement: 'float', revision: 1, bytes: 5 }, undefined);
  resetStore([floatOf('ui-77770001', 'viewed'), floatOf('ui-77770002', 'other')]);
  const ctxOther = { sessions: { list: { getSnapshot: () => ({ current: 'other', byId: {} }), subscribe: () => () => {} } } };
  const drawn = (other) => {
    const tree = render(__internals.HtmlUiOverlay, { ctx: other ? ctxOther : ctx });
    return {
      frames: tree.elements.filter((element) => element.type === __internals.HtmlUiFrame).map((element) => element.props.record.uiId),
      group: (owner) => tree.elements.find((element) => element.props?.['data-htmlui-overlay'] === owner),
    };
  };
  const here = drawn(false);
  assert.deepEqual([...here.frames].sort(), ['ui-77770001', 'ui-77770002'], 'both sessions keep their frames while one is viewed');
  assert.equal(here.group('viewed').props.style.display, 'contents', 'the viewed session is shown');
  assert.equal(here.group('other').props.style.display, 'none', 'the other one is only hidden');
  const there = drawn(true);
  assert.deepEqual([...there.frames].sort(), ['ui-77770001', 'ui-77770002'], 'and the switch mounts nothing and drops nothing');
  assert.equal(there.group('viewed').props.style.display, 'none', 'the session left behind is hidden');
  assert.equal(there.group('other').props.style.display, 'contents', 'and the one entered is shown');
  resetStore();
});

/**
 * One Tool row as the Chat snapshot materializes it: a `tool-call` Node whose `data.root` is
 * the tool block. The block that carries the host's answer is the `tool-result`, and the
 * presentation meta rides on it — which is where the tail reads the interface from.
 */
const toolRow = (meta, turn) => ({
  kind: 'tool-call',
  location: { kind: 'turn', turn: { turn } },
  data: { root: { kind: 'tool-result', meta, subCalls: [] } },
});

/**
 * A Chat-snapshot stand-in for the tail's selectors: the ordered node keys, those nodes, and
 * the Turn windows (`[turn, startTime, endTime]`, the end omitted while a turn is open).
 */
function chatSnapshot({ windows, rows = {} }) {
  const entries = new Map(Object.entries(rows));
  const turns = new Map();
  for (const [turn, start, end] of windows) {
    turns.set(turn, {
      turn,
      start: { seq: 0, time: start },
      ...(end === undefined ? {} : { end: { seq: 0, time: end } }),
    });
  }
  return {
    order: [...entries.keys()],
    nodes: { get: (key) => entries.get(key) },
    timeline: { turnOrder: windows.map(([turn]) => turn), turns },
  };
}

const useChatOf = (snapshot) => (selector) => selector(snapshot);

/** The inline seats a tree holds: the transcript's placeholders, in order. */
const seatsOf = (tree) =>
  tree.elements
    .filter((element) => element.props?.['data-htmlui-inline-seat'] !== undefined)
    .map((element) => element.props['data-htmlui-inline-seat']);

test('an inline interface is seated in the turn that made it, and only there', () => {
  // An interface belongs to the turn whose tool call made it: that turn's own chat nodes name
  // it, so its tail — and only its tail — holds its seat. Nothing is elected while rendering:
  // re-deciding mid-flight is what tore an interface out of one tail and rebuilt it in another.
  // The seat is a placeholder, not the document: the document itself is hosted by the overlay
  // (see the hosting test below), so a rebuilt transcript cannot destroy it.
  resetStore([
    __internals.recordFromMeta(
      { htmlui: true, op: 'render', uiId: 'ui-bb660001', sessionId: 'session-tail', title: 'T', placement: 'inline', revision: 1, bytes: 5 },
      undefined,
    ),
  ]);
  const snapshot = chatSnapshot({
    windows: [
      [7, 100, 200],
      [8, 300, 400],
      [9, 600, undefined],
    ],
    rows: {
      // The call that made it.
      k1: toolRow({ htmlui: true, op: 'render', uiId: 'ui-bb660001', sessionId: 'session-tail' }, 7),
      // A later call that merely *mentions* it — listing a session's interfaces, updating it —
      // must not claim it: claiming it is what made the turn that ended draw a copy of
      // somebody else's interface.
      k2: toolRow({ htmlui: true, op: 'list', uiId: 'ui-bb660001', sessionId: 'session-tail' }, 8),
      k3: toolRow({ htmlui: true, op: 'update', uiId: 'ui-bb660001', sessionId: 'session-tail' }, 9),
    },
  });
  const useChat = useChatOf(snapshot);
  const owner = render(__internals.HtmlUiInlineTail, { sessionId: 'session-tail', seq: 40, turn: { turn: 7 }, useChat });
  assert.deepEqual(seatsOf(owner), ['ui-bb660001'], 'the turn that made the interface holds its seat');
  for (const turn of [8, 9]) {
    const stranger = render(__internals.HtmlUiInlineTail, { sessionId: 'session-tail', seq: 41 + turn, turn: { turn }, useChat });
    assert.deepEqual(seatsOf(stranger), [], `a turn that only mentions it holds no seat (turn ${turn})`);
  }
  // Without a session, a sequence, or the turn this tail closes there is nothing to decide.
  assert.equal(__internals.HtmlUiInlineTail({ sessionId: 'session-tail' }), null);
  assert.equal(__internals.HtmlUiInlineTail({ seq: 40 }), null);
  // A session holding no inline interface holds no seat.
  assert.deepEqual(seatsOf(render(__internals.HtmlUiInlineTail, { sessionId: 'session-other', seq: 1, turn: { turn: 7 }, useChat })), []);
});

test('an inline document is hosted by the overlay, and its seat holds the space', () => {
  // The document is drawn from the frame-wide overlay, never from the transcript: the transcript
  // is rebuilt whenever the reader switches Session — or a turn scrolls out of the virtualized
  // window — and a frame inside it would be destroyed by that rebuild, losing its state. The
  // seat in the transcript only reserves the room the document takes, and says where it goes.
  resetStore([
    __internals.recordFromMeta(
      { htmlui: true, op: 'render', uiId: 'ui-99000001', sessionId: 'viewed', title: 'Inline', placement: 'inline', revision: 1, bytes: 5 },
      undefined,
    ),
  ]);
  const record = state.byId.get('ui-99000001');
  const ctxFor = (current) => ({ sessions: { list: { getSnapshot: () => ({ current, byId: {} }), subscribe: () => () => {} } } });
  const hosted = (tree) => tree.elements.filter((element) => element.props?.['data-htmlui-inline-host'] !== undefined);

  // A page load must not build the document of every old turn: hosting starts when a seat has
  // actually been on screen.
  assert.equal(hosted(render(__internals.HtmlUiOverlay, { ctx: ctxFor('viewed') })).length, 0, 'nothing is hosted before its seat appears');

  __internals.claimInlineSeat('ui-99000001', { isConnected: true, parentElement: null });
  assert.equal(state.inlineHosted.has('ui-99000001'), true, 'the first seat is what starts hosting');
  const here = render(__internals.HtmlUiOverlay, { ctx: ctxFor('viewed') });
  assert.equal(hosted(here).length, 1, 'the overlay hosts the document');
  assert.equal(here.elements.filter((element) => element.type === __internals.HtmlUiFrame).length, 1, 'with the frame inside it');

  // The height the document asks for is what the seat reserves, and the bounds are shared with
  // the frame, so the two can never disagree about how much room the interface takes.
  state.inlineHeights.set('ui-99000001', 321);
  assert.equal(render(__internals.InlineSeat, { record }).elements[0].props.style.height, '321px', 'the seat holds the document height');
  assert.equal(__internals.inlineHeightOf(undefined), 220, 'an unmeasured document gets the fallback');
  assert.equal(__internals.inlineHeightOf(10), 60, 'a tiny one keeps a floor');
  assert.equal(__internals.inlineHeightOf(4000), 640, 'and a very long one is capped');

  // Switching Session hides the group; it does not unmount the document.
  const away = render(__internals.HtmlUiOverlay, { ctx: ctxFor('other') });
  assert.equal(hosted(away).length, 1, 'the document stays mounted while another session is on screen');
  assert.equal(away.elements.find((element) => element.props?.['data-htmlui-overlay'] === 'viewed').props.style.display, 'none', 'and its group is the hidden one');

  // Losing the seat only hides it; closing the interface is what stops the hosting.
  __internals.releaseInlineSeat('ui-99000001');
  assert.equal(state.inlineHosted.has('ui-99000001'), true, 'a lost seat keeps hosting the document');
  __internals.retire('ui-99000001');
  assert.equal(state.inlineHosted.has('ui-99000001'), false, 'closing it forgets the hosting');
  assert.equal(state.inlineHeights.has('ui-99000001'), false, 'and its height');
  resetStore();
});

test('a template applied from the drawer stays put instead of being redrawn per turn', () => {
  // The reported bug: applying a template from the composer drawer during a streaming answer
  // put a fresh copy at the bottom of the conversation as soon as that answer — and every later
  // one — finished, because the newest tail kept adopting whatever the session held. The
  // interface belongs where the conversation stood when the reader applied it, and it must not
  // move from there.
  const windows = [
    [7, 100, 200],
    [8, 300, 400],
    [9, 600, undefined],
  ];
  const snapshot = chatSnapshot({ windows });
  const useChat = useChatOf(snapshot);
  const tail = (turn, seq) => render(__internals.HtmlUiInlineTail, { sessionId: 'session-drawer', seq, turn: { turn }, useChat });

  // Applied while turn 8 was answering: it lands where the conversation stood — turn 7 — and
  // turn 8's own tail, the one that appears the instant that answer ends, holds no seat for it.
  resetStore([
    { uiId: 'ui-dd770001', sessionId: 'session-drawer', title: '日历', placement: 'inline', revision: 1, bytes: 5, createdAt: 350 },
  ]);
  assert.deepEqual(seatsOf(tail(7, 50)), ['ui-dd770001'], 'it appears at once, where the conversation stood');
  assert.deepEqual(seatsOf(tail(8, 51)), [], 'the answer that was streaming holds no copy of it');
  assert.deepEqual(seatsOf(tail(9, 52)), [], 'and neither does any later turn');

  // Applied with the session idle: the last closed turn is the bottom of the conversation, so
  // it appears there — and the next answer still does not re-seat it.
  resetStore([
    { uiId: 'ui-dd770002', sessionId: 'session-drawer', title: '计算器', placement: 'inline', revision: 1, bytes: 5, createdAt: 500 },
  ]);
  assert.deepEqual(seatsOf(tail(8, 60)), ['ui-dd770002'], 'an idle insertion lands at the end of the last turn');
  assert.deepEqual(seatsOf(tail(9, 61)), [], 'the next turn does not carry it down to itself');

  // Older than every loaded turn: the window can open mid-conversation, and the first loaded
  // turn is the honest seat — anything is better than dropping the interface.
  resetStore([
    { uiId: 'ui-dd770003', sessionId: 'session-drawer', title: '早', placement: 'inline', revision: 1, bytes: 5, createdAt: 50 },
  ]);
  assert.deepEqual(seatsOf(tail(7, 70)), ['ui-dd770003'], 'an interface older than the window sits at its top');
  assert.deepEqual(seatsOf(tail(8, 71)), [], 'and is not seated again below');
  resetStore();
});

test('the forwarded wheel scrolls the conversation, and the band stops at the composer', () => {
  resetStore();
  // The band a hosted document is clipped to ends where the composer begins. The composer is
  // drawn *over* the transcript, so clipping to the scroll container alone let a document
  // scrolled to the bottom paint on top of the input box.
  const composerSeat = { isConnected: true, getBoundingClientRect: () => ({ top: 700 }) };
  state.composerSeat = composerSeat;
  assert.equal(__internals.transcriptBandBottom(900), 700, 'the band ends at the composer');
  assert.equal(__internals.transcriptBandBottom(600), 600, 'and it never extends the band it is given');
  composerSeat.isConnected = false;
  assert.equal(__internals.transcriptBandBottom(900), 900, 'with no composer seat the band is the fallback');
  state.composerSeat = null;

  // A wheel the document could not use scrolls the transcript the frame used to be a child of,
  // and past its end it goes on to the page — the same chain the frame had before it was hosted.
  const scroller = {
    top: 100,
    get scrollTop() {
      return this.top;
    },
    set scrollTop(value) {
      this.top = Math.min(300, Math.max(0, value));
    },
    scrollLeft: 0,
    isConnected: true,
  };
  const seat = { isConnected: true, parentElement: null };
  __internals.claimInlineSeat('ui-wheel0001', seat);
  state.inlineSeats.set('ui-wheel0001', { element: seat, scroller });
  __internals.scrollTranscriptBy('ui-wheel0001', 0, 120);
  assert.equal(scroller.scrollTop, 220, 'the conversation takes the forwarded delta');
  scroller.scrollTop = 300;
  const page = {
    top: 0,
    get scrollTop() {
      return this.top;
    },
    set scrollTop(value) {
      this.top = value;
    },
    scrollLeft: 0,
  };
  const previous = document.scrollingElement;
  document.scrollingElement = page;
  __internals.scrollTranscriptBy('ui-wheel0001', 0, 120);
  assert.equal(page.scrollTop, 120, 'past the end of the transcript it chains on to the page');
  document.scrollingElement = previous;
  resetStore();
});

test('one row per program: two interfaces of one project are one program', () => {
  // 一行一个程序, never 一行一个界面: two interfaces built from the same project share one
  // process, so they share one row — with its marks and its controls drawn once.
  setCatalogue([{ slug: 'calculator', name: '计算器', description: '', bytes: 1, backend: { declared: true, allowed: true, resident: false, loaded: true } }]);
  resetStore([
    __internals.recordFromMeta(
      { htmlui: true, op: 'render', uiId: 'ui-cc550001', sessionId: 'session-1', title: '计算器', placement: 'float', template: 'calculator', revision: 1, bytes: 5 },
      undefined,
    ),
    __internals.recordFromMeta(
      { htmlui: true, op: 'render', uiId: 'ui-cc550002', sessionId: 'session-1', title: '手写', placement: 'inline', template: 'heiji', revision: 1, bytes: 5 },
      undefined,
    ),
  ]);
  // The page is two cards now, and a program lives under exactly one of them: the project with a
  // live process is a 带后台 program, the hand-written page is this session's own.
  const local = render(__internals.HtmlUiManager, { sessionId: 'session-1', tab: 'local' });
  const cross = render(__internals.HtmlUiManager, { sessionId: 'session-1', tab: 'cross' });
  assert.ok(cross.text.includes('计算器（calculator）'), 'the project name leads and the id it is addressed by follows');
  assert.ok(local.text.includes('(1)'), 'each card counts the programs under it');
  const rows = __internals.managerRowsFor('session-1');
  assert.equal(rows.length, 2, 'two projects, two rows');
  // A project with no catalogue row and no interface record of its own still reads by its
  // record's title: there is no name to borrow, and an empty title helps nobody.
  assert.ok(local.text.includes('手写'), 'a program with no catalogue entry is still named');
  resetStore();
  state.templates.items = [];
});

test('the session page carries its own way to start a project', () => {
  // The composer control is small and easy to miss; the page the reader is already on
  // offers the same flow in words.
  resetStore();
  const page = render(__internals.HtmlUiManager, { sessionId: 'session-1' });
  assert.match(page.text, /New HTML project/u, 'the create flow is offered here too');
  resetStore();
});

test('the create dialog asks what to start from and where to put it', () => {
  resetStore();
  resetCreate();
  // Closed, it is not in the tree at all.
  assert.equal(__internals.HtmlUiCreateDialog({ sessionId: 'session-1' }), null);
  __internals.state.create.open = true;
  __internals.state.templates.loaded = true;
  __internals.state.templates.dir = '/opt/html-templates';
  __internals.state.templates.items = [
    { slug: 'starter', name: 'starter', description: 'demo', bundled: true, bytes: 10 },
  ];
  const dialog = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  for (const text of ['New HTML project', 'Blank canvas', 'starter', 'Right column', 'In the conversation', 'Fullscreen', 'Floating window', 'Create', 'Cancel']) {
    assert.ok(dialog.text.includes(text), `the dialog offers ${text}`);
  }
  assert.equal(
    dialog.elements.some((element) => element.props?.['aria-label'] === 'New HTML interface'),
    true,
    'the panel is still the create dialog for assistive technology',
  );
  // Only the project list is capped: a long catalogue must not push the ways in and the
  // buttons below the fold, and everything else keeps its natural size.
  const capped = dialog.elements.filter((element) => element.props?.style?.overflowY === 'auto' && element.props?.style?.maxHeight !== undefined);
  assert.equal(capped.length, 1, 'exactly one region scrolls inside the dialog');

  // The directory lives in the folder's own dialog now; the panel carries only the folder and its
  // badge.
  const folderButton = dialog.elements.find((element) => element.props?.['aria-label'] === 'Choose the project folder');
  assert.ok(folderButton !== undefined, 'the folder stands on the panel’s top rule');
  folderButton.props.onClick();
  assert.equal(__internals.state.create.folderOpen, true, 'pressing it opens the folder dialog');
  const folder = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  const directory = folder.elements.find((element) => element.props?.type === 'text');
  assert.ok(directory !== undefined, 'a directory box is part of the folder dialog');
  assert.equal(directory.props.value, '/opt/html-templates', 'showing the directory the catalogue came from');
  assert.ok(folder.text.includes('Use this directory'), 'and a way to keep what it says');
  __internals.state.create.folderOpen = false;

  // A catalogue entry reads as the project's name plus its process id, which is what `template=`
  // takes.
  __internals.state.templates.items = [
    { slug: 'my-page', name: '我的页面', description: '自述', bundled: false, bytes: 10 },
    { slug: 'red', name: 'red', description: '', bundled: false, bytes: 10 },
  ];
  const named = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  assert.ok(named.text.includes('我的页面'), 'the name leads');
  assert.ok(named.text.includes('(AID: my-page)'), 'and the id follows it');
  assert.ok(!named.text.includes('自述'), 'the description stays out of the row');
  // Every project carries a pencil that reopens the same form, prefilled, to edit it.
  const pencils = named.elements.filter((element) => typeof element.props?.['data-edit-project'] === 'string');
  assert.equal(pencils.length, 2, 'one pencil per project, and none for the blank canvas');
  __internals.state.adopt = { open: false, existing: false, source: '', slug: '', name: '', description: '', placement: 'dock-right', busy: false };
  pencils[0].props.onClick({ stopPropagation: () => {} });
  assert.equal(__internals.state.adopt.open, true, 'the pencil opens the form');
  assert.equal(__internals.state.adopt.existing, true, 'and says it is an edit');
  assert.equal(__internals.state.adopt.slug, 'my-page');
  assert.equal(__internals.state.adopt.name, '我的页面', 'prefilled from the project itself');
  assert.equal(__internals.state.adopt.description, '自述');
  const editing = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  assert.ok(editing.text.includes('Edit project details'), 'the form reads as an edit');
  assert.ok(editing.text.includes('Save changes'), 'and its button saves rather than creates');
  assert.ok(!editing.text.includes('Nothing is written yet'), 'without claiming nothing exists');
  // Picking a different project is also a statement about which project the open form is about:
  // it follows, because a save that lands on the previously opened project is exactly the failure
  // this guards against.
  const choices = editing.elements.filter((element) => typeof element.props?.['data-source'] === 'string');
  const other = choices.find((element) => element.props['data-source'] === 'red');
  assert.ok(other !== undefined, 'every project is a source choice');
  other.props.onClick();
  assert.equal(__internals.state.create.source, 'red', 'the choice moves');
  assert.equal(__internals.state.adopt.slug, 'red', 'and so does the open edit form');

  // The folder's badge counts what the directory holds but does not describe yet, and pressing it
  // is the way into the add menu — the panel itself stays a list of projects.
  __internals.state.adopt = { open: false, existing: false, source: '', slug: '', name: '', description: '', placement: 'dock-right', busy: false };
  __internals.state.templates.candidates = [
    { kind: 'dir', name: 'my-folder', html: 2 },
    { kind: 'file', name: '我的页面.html', html: 1 },
  ];
  const badged = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  const badge = badged.elements.find((element) => element.props?.['aria-label'] === 'Projects in the folder that have not been added yet');
  assert.ok(badge !== undefined, 'the folder carries a count of what is not a project yet');
  assert.equal(String(badge.children?.[0] ?? ''), '2', 'and the count is the number in the folder');
  badge.props.onClick({ stopPropagation: () => {} });
  assert.equal(__internals.state.create.addOpen, true, 'pressing the badge opens the add menu');
  const withCandidates = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  assert.match(withCandidates.text, /Add a project/u);
  assert.match(withCandidates.text, /my-folder/u);
  assert.match(withCandidates.text, /我的页面\.html/u);
  assert.match(withCandidates.text, /Adopt/u);
  __internals.state.create.addOpen = false;

  // With no folder chosen the badge is a plus that leads to the folder dialog instead.
  __internals.state.templates.candidates = [];
  __internals.state.templates.dir = undefined;
  __internals.state.templates.configured = false;
  __internals.state.templates.error = "Cannot read properties of undefined (reading 'blank')";
  const first = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  const plus = first.elements.find((element) => element.props?.['aria-label'] === 'Choose the folder your projects live in');
  assert.ok(plus !== undefined, 'a first run is told where to start');
  assert.equal(String(plus.children?.[0] ?? ''), '+', 'with a plus, not a count');
  assert.ok(first.text.includes('Great, the plugin is installed!'), 'a first run gets the onboarding message');
  assert.ok(!first.text.includes("Cannot read properties of undefined"), 'the raw catalogue failure is not shown before a directory exists');
  const onboarding = first.elements.find((element) => element.props?.style?.color?.includes('state-success-primary'));
  assert.ok(onboarding !== undefined, 'the first-run message is drawn in the success colour');
  assert.ok(String(onboarding.children?.[0] ?? '').includes('Click the folder icon'), 'and points at the folder icon');
  __internals.state.templates.dir = '/opt/html-templates';
  __internals.state.templates.configured = true;
  __internals.state.templates.error = null;

  // Adopting asks for the manifest instead of writing one behind the reader's back:
  // the slug is what a template is addressed by, so it is filled in and confirmed.
  __internals.state.adopt = { open: true, existing: false, source: 'my-folder', slug: 'my-folder', name: 'my-folder', description: '', placement: 'dock-right', busy: false };
  const adopting = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  for (const text of ['Project details for my-folder', 'Project name', 'Process ID', 'Details', 'Where it opens', 'Write the manifest']) {
    assert.ok(adopting.text.includes(text), `the adopt form offers ${text}`);
  }
  const slugBox = adopting.elements.find((element) => element.props?.type === 'text' && element.props.value === 'my-folder');
  assert.ok(slugBox !== undefined, 'the id is prefilled from the folder name');

  // A project that ships a backend is offered the switch; one that does not is told what would
  // offer it, and never given a switch that would do nothing.
  const withBackend = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  __internals.state.adopt = Object.assign({}, __internals.state.adopt, { backendDeclared: true });
  const offered = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  assert.ok(!withBackend.elements.some((element) => element.props?.type === 'checkbox'), 'no switch without a declaration');
  assert.ok(withBackend.text.includes('No backend here'), 'and the line that says what would offer one');
  const switch_ = offered.elements.find((element) => element.props?.type === 'checkbox');
  assert.ok(switch_ !== undefined, 'a declared backend is offered as a switch');
  assert.equal(switch_.props.checked, false, 'and it starts off: the declaration is not permission');
  assert.ok(offered.text.includes('Run this project'), 'the switch says what it does');
  assert.ok(offered.text.includes('as trusted as the plugin itself'), 'and what granting it means');

  __internals.state.adopt = { open: false, source: '', slug: '', name: '', description: '', placement: 'dock-right', busy: false };
  __internals.state.templates.candidates = [];
  // The chosen place is the one the placement has to name.
  assert.equal(__internals.state.create.placement, 'dock-right');
  resetCreate();
});

test('a project row draws its own icon, a shipped one, or a page', () => {
  resetStore();
  resetCreate();
  __internals.state.create.open = true;
  __internals.state.templates.items = [
    { slug: 'own', name: 'Own', iconSrc: 'data:image/png;base64,AAAA' },
    { slug: 'named', name: 'Named', icon: 'camera' },
    { slug: 'plain', name: 'Plain' },
    { slug: 'emoji', name: 'Emoji', icon: '📷' },
  ];
  const dialog = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  const row = (slug) => {
    const found = dialog.elements.find((element) => element.props?.['data-source'] === slug);
    assert.ok(found !== undefined, `the ${slug} row is drawn`);
    return found;
  };
  const glyphOf = (slug) => {
    const child = row(slug).children[0];
    assert.ok(child !== null && typeof child === 'object', `the ${slug} row starts with its glyph`);
    return child;
  };
  const own = glyphOf('own');
  assert.equal(own.type, 'img', 'a project with its own file is drawn as an image');
  assert.equal(own.props.src, 'data:image/png;base64,AAAA', 'and it is the bytes the host handed over');
  const named = glyphOf('named');
  assert.equal(named.type, 'img', 'a named icon is drawn from the table the plugin ships');
  assert.match(named.props.src, /^data:image\/png;base64,iVBOR/u, 'without asking a host route for it');
  const plain = glyphOf('plain');
  assert.equal(plain.children[0], '📄', 'a project with no icon is drawn with a page');
  const emoji = glyphOf('emoji');
  assert.equal(emoji.children[0], '📷', 'and a character is drawn as the character');
  resetCreate();
});

test('the folder badge opens the add list even for a single new project', () => {
  // The list is not a shortcut around: adding one thing is still a decision about which one, and
  // the list is where "this is in the folder but is not a project yet" is put into words.
  resetStore();
  resetCreate();
  __internals.state.create.open = true;
  __internals.state.templates.candidates = [{ kind: 'dir', name: 'only-one', html: 1 }];
  __internals.state.adopt = { open: false, existing: false, source: '', slug: '', name: '', description: '', placement: 'dock-right', busy: false };
  const dialog = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  const badge = dialog.elements.find((element) => element.props?.['aria-label'] === 'Projects in the folder that have not been added yet');
  assert.ok(badge !== undefined, 'the folder carries the count');
  badge.props.onClick({ stopPropagation: () => {} });
  assert.equal(__internals.state.create.addOpen, true, 'pressing it opens the list');
  assert.equal(__internals.state.adopt.open, false, 'and it does not skip straight into the form');
  resetCreate();
});

test('choosing a project takes its own placement, and only when the menu can show it', () => {
  // `placement` in a manifest is the project's own answer about where it opens; the tiles are
  // where that answer is read, so choosing a project is the moment it applies.
  resetStore();
  resetCreate();
  __internals.state.create.open = true;
  __internals.state.templates.items = [
    { slug: 'tetris', name: 'Tetris', placement: 'inline' },
    { slug: 'older', name: 'Older', placement: 'background' },
    { slug: 'plain', name: 'Plain' },
  ];
  const dialog = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  const row = (slug) => dialog.elements.find((element) => element.props?.['data-source'] === slug);
  row('tetris').props.onClick();
  assert.equal(__internals.state.create.placement, 'inline', 'the tiles take the project’s own answer');
  __internals.state.create.placement = 'float';
  row('older').props.onClick();
  assert.equal(__internals.state.create.placement, 'float', 'a placement this menu no longer offers is not applied');
  row('plain').props.onClick();
  assert.equal(__internals.state.create.placement, 'float', 'and a project that declares none leaves the choice alone');
  resetCreate();
});

test('every project carries a delete control, and the first press only arms it', () => {
  // Deleting a project deletes its folder, so one press must not be enough — and the blank canvas
  // is not a project on disk, so it gets no control at all.
  resetStore();
  resetCreate();
  __internals.state.create.open = true;
  __internals.state.templates.items = [
    { slug: 'first', name: 'First' },
    { slug: 'second', name: 'Second' },
  ];
  const buttonOf = (dialog, slug) => dialog.elements.find((element) => element.props?.['data-delete-project'] === slug);
  const dialog = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  const buttons = dialog.elements.filter((element) => typeof element.props?.['data-delete-project'] === 'string');
  assert.equal(buttons.length, 2, 'one per project, none for the blank canvas');

  __internals.state.templates.armedDelete = '';
  buttons[0].props.onClick({ stopPropagation: () => {} });
  assert.equal(__internals.state.templates.armedDelete, 'first', 'the first press only arms it');
  assert.equal(typeof __internals.state.templates.armedAt, 'number', 'and it remembers when it was pressed');

  // Armed, but counting: the control says so and cannot be pressed.
  const armed = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  const counting = buttonOf(armed, 'first');
  assert.equal(counting.props.disabled, true, 'the countdown blocks the press');
  assert.equal(counting.props['data-delete-ready'], 'no');
  assert.ok(armed.text.includes('Confirm?'), 'and the label asks, with the seconds beside it');
  counting.props.onClick({ stopPropagation: () => {} });
  assert.equal(__internals.state.templates.armedDelete, 'first', 'a press during the countdown changes nothing');

  // Three seconds later it is a real confirmation.
  __internals.state.templates.armedAt = Date.now() - 4000;
  const ready = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  const confirm = buttonOf(ready, 'first');
  assert.equal(confirm.props.disabled, false);
  assert.equal(confirm.props['data-delete-ready'], 'yes');
  assert.equal(confirm.children[1].children[0], 'Confirm?', 'the countdown is gone, the question is not');

  // Choosing another project answers the question: clicking the row, not its bin.
  const otherRow = dialog.elements.find((element) => element.props?.['data-source'] === 'second');
  otherRow.props.onClick();
  assert.equal(__internals.state.templates.armedDelete, '', 'movement puts the bin back');

  resetCreate();
  __internals.state.templates.armedDelete = '';
  __internals.state.templates.armedAt = 0;
});

test('a page with no backend says so instead of claiming it is not running', () => {
  // The bug this closes: a pure page was drawn "Not running" forever, because there is no process
  // that could ever start. Saying "no backend" is the truth, and it needs its own colour so it does
  // not read as a stopped service.
  resetStore();
  resetCreate();
  __internals.state.create.open = true;
  __internals.state.templates.items = [
    { slug: 'page', name: 'Page' },
    { slug: 'svc', name: 'Svc', backend: { declared: true, allowed: true, resident: false, loaded: false } },
    { slug: 'live', name: 'Live', backend: { declared: true, allowed: true, resident: false, loaded: true } },
  ];
  const dialog = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  const rowOf = (slug) => dialog.elements.find((element) => element.props?.['data-source'] === slug);
  const rowText = (slug) => JSON.stringify(rowOf(slug).children ?? []);
  assert.ok(rowText('page').includes('No backend'), 'a project with no backend says so');
  assert.ok(!rowText('page').includes('Not running'), 'and it does not claim a process that cannot exist');
  assert.ok(rowText('svc').includes('Not running'), 'a declared backend that is idle still says not running');
  assert.ok(rowText('live').includes('Running'), 'and a loaded one says running');
  const pills = dialog.elements.filter((element) => Array.isArray(element.children) && element.children[0] === 'No backend');
  assert.equal(pills.length, 1, 'the pill is drawn once, for the page');
  assert.equal(pills[0].props.style.background, '#c68a00', 'and it is amber, not grey');
  resetCreate();
  __internals.state.templates.items = [];
});

test('a long project id stays on one line, and the title gives way before it', () => {
  // The bug this closes: a long id wrapped onto a second line on a phone, pushing the state chips
  // down and making two neighbouring rows look like different kinds of thing.
  resetStore();
  resetCreate();
  __internals.state.create.open = true;
  __internals.state.templates.items = [{ slug: 'a-very-long-project-id', name: 'A very long project name' }];
  const dialog = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  const row = dialog.elements.find((element) => element.props?.['data-source'] === 'a-very-long-project-id');
  const titleRow = row.children[1].children[0];
  assert.equal(titleRow.props.style.flexWrap, 'nowrap', 'the title line never wraps');
  const name = titleRow.children[0];
  assert.equal(name.props.style.whiteSpace, 'nowrap');
  assert.equal(name.props.style.textOverflow, 'ellipsis', 'the name is what gets clipped');
  const aid = titleRow.children[1];
  assert.equal(aid.props.text, '(AID: a-very-long-project-id)', 'the id is handed to the marquee whole');
  assert.equal(aid.props.active, false, 'and it only scrolls once its row is selected');
  resetCreate();
  __internals.state.templates.items = [];
});

test('the session manager lists one row per program, on the three cards the design gives it', () => {
  // A click-through background layer and a seamless inline one offer no control of
  // their own, so this page is the only way for a user to take them away.
  resetStore();
  const empty = render(__internals.HtmlUiManager, { sessionId: 'session-1' });
  assert.match(empty.text, /no HTML program/u, 'an empty session says so');
  assert.equal(
    empty.elements.filter((element) => typeof element.props?.['data-manager-tab'] === 'string').length,
    3,
    'and still offers the three cards, which are the page’s tabs',
  );

  // One program with a backend, one without: both projects are in the catalogue, because a row
  // takes its marks and its controls from the catalogue entry its record names.
  setCatalogue([backendProject(), { slug: 'form', name: '表单', description: '', bytes: 1 }]);
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-99000001', sessionId: 'session-1', title: '看板', placement: 'background', template: 'heimiao', revision: 2, bytes: 5 }, undefined),
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-99000002', sessionId: 'session-1', title: '表单', placement: 'inline', template: 'form', revision: 1, bytes: 5 }, undefined),
  ]);
  assert.equal(__internals.managerRowsFor('session-1').length, 2, 'two programs, two rows');
  withChinese(() => {
    // The page's own words: a title, the three cards and the table's two columns.
    const all = render(__internals.HtmlUiManager, { sessionId: 'session-1', tab: 'all' });
    const local = render(__internals.HtmlUiManager, { sessionId: 'session-1', tab: 'local' });
    const cross = render(__internals.HtmlUiManager, { sessionId: 'session-1', tab: 'cross' });
    for (const text of ['Web任务管理器', '全部任务 (2)', '纯前端页和带后台程序都在这里', '本会话的界面 (1)', '纯前端程序(内容不会跨会话)', '带后台 (1)', '带后台的跨会话程序会显示在此']) {
      assert.ok(`${all.text} ${local.text} ${cross.text}`.includes(text), `the page says ${text}`);
    }
    assert.ok(local.text.includes('程序名(AID)') && local.text.includes('程序状态'), 'and heads its table');
    // A card is a tab: each program is listed under exactly one of the two halves…
    assert.ok(local.text.includes('表单（form）'), 'the session card lists its own interface');
    assert.ok(!local.text.includes('黑喵（heimiao）'), 'and not the one whose process belongs to the host');
    assert.ok(cross.text.includes('黑喵（heimiao）'), 'the backend card lists the program with a process');
    assert.ok(!cross.text.includes('表单（form）'), 'and nothing from the other card');
    // …and 全部任务 is both halves once each, which is the one list for managing them together.
    assert.equal(
      all.elements.filter((element) => typeof element.props?.['data-program-row'] === 'string').length,
      2,
      'the union lists every program once',
    );
    assert.ok(all.text.includes('表单（form）') && all.text.includes('黑喵（heimiao）'), 'both kinds are on it');
    // The page opens on the union, not on one half: that is the point of having it.
    assert.ok(render(__internals.HtmlUiManager, { sessionId: 'session-1' }).text.includes('黑喵（heimiao）'), '全部任务 is the landing tab');
    // The row is one status and two controls. The old row carried four buttons — minimize/
    // maximize, close UI, close backend, close session — and asked the reader to pick a
    // destructive action; the design keeps the gear (window menu) and one dark pill.
    assert.equal(buttonsLabelled(cross, '关闭').length, 1, 'the row ends with one close pill');
    assert.equal(cross.elements.filter((element) => element.props?.['data-program-row'] === 'heimiao').length, 1, 'one row for the program');
    assert.ok(cross.text.includes('前台运行'), 'an interface on screen reads 前台运行');
    for (const gone of ['关闭后台任务', '关闭UI界面', '关闭会话', '重启UI界面']) {
      assert.ok(!cross.text.includes(gone), `the old ${gone} button is gone`);
    }
  });
  // A different session is not this session's business: the rows above belong to session-1, and
  // session-2 has no records at all. Its build is asserted in the backend-row test below.
  const other = render(__internals.HtmlUiManager, { sessionId: 'session-2' });
  assert.ok(!other.text.includes('表单（form）'), 'another session’s programs are not listed here');
  resetStore();
  state.templates.items = [];
});

test('a phone keeps the three cards on one row, with short labels and no detail line', () => {
  // Three cards across a 390px phone are ~119px each, and the full label plus the explanation
  // cannot both live there. The reader's rule for this row was "shorten the title, shrink the
  // type, drop the detail": a phone draws 全部 / 纯前端 / 带后台 with the count, and none of the
  // explanation. A wide screen keeps the design's card, words and all.
  setCatalogue([backendProject(), { slug: 'form', name: '表单', description: '', bytes: 1 }]);
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-99000001', sessionId: 'session-1', title: '看板', placement: 'background', template: 'heimiao', revision: 2, bytes: 5 }, undefined),
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-99000002', sessionId: 'session-1', title: '表单', placement: 'inline', template: 'form', revision: 1, bytes: 5 }, undefined),
  ]);
  const previous = window.matchMedia;
  window.matchMedia = () => ({ matches: true });
  try {
    withChinese(() => {
      const phone = render(__internals.HtmlUiManager, { sessionId: 'session-1' });
      const tabs = phone.elements.filter((element) => typeof element.props?.['data-manager-tab'] === 'string');
      assert.deepEqual(
        tabs.map((element) => element.props['data-manager-tab']),
        ['all', 'local', 'cross'],
        'three cards, in the order the lists are read',
      );
      assert.ok(!phone.text.includes('全部任务'), 'the long label is not drawn on a phone');
      for (const label of ['全部 (2)', '纯前端 (1)', '带后台 (1)']) {
        assert.ok(phone.text.includes(label), `the phone card says ${label}`);
      }
      for (const hint of ['纯前端页和带后台程序都在这里', '纯前端程序(内容不会跨会话)', '带后台的跨会话程序会显示在此']) {
        assert.ok(!phone.text.includes(hint), `the detail line is dropped (${hint})`);
      }
      // One row, never a wrap: the three cards are the children of one nowrap flex row, and each
      // takes exactly a third of it.
      const row = phone.elements.find(
        (element) =>
          element.type === 'div' &&
          element.props?.style?.flexWrap === 'nowrap' &&
          (element.children ?? []).some((child) => typeof child?.props?.['data-manager-tab'] === 'string'),
      );
      assert.ok(row !== undefined, 'the three cards sit in one row');
      assert.equal(
        row.children.filter((child) => typeof child?.props?.['data-manager-tab'] === 'string').length,
        3,
        'all three are in it',
      );
      for (const button of tabs) {
        assert.equal(button.props.style.flex, '1 1 0', 'each card takes a third');
        assert.equal(button.props.style.height, '34px', 'and keeps a tap target');
      }
    });
  } finally {
    window.matchMedia = previous;
  }
  withChinese(() => {
    const wide = render(__internals.HtmlUiManager, { sessionId: 'session-1' });
    assert.ok(wide.text.includes('全部任务 (2)') && wide.text.includes('纯前端页和带后台程序都在这里'), 'a wide screen keeps the explanation');
  });
  resetStore();
  state.templates.items = [];
});

test('the sandbox follows the project, and only unsafe touches the origin', () => {
  // The frame's isolation is per project. Strict, local and open all keep the document
  // away from this page; only the level the reader chose explicitly gives that up.
  const strict = __internals.sandboxFor('strict');
  assert.ok(strict.includes('allow-scripts'), 'a document may still run its own script');
  assert.ok(!strict.includes('allow-same-origin'), 'and cannot reach the DSH page');
  assert.equal(__internals.sandboxFor('local'), strict, 'serving a project’s files changes no sandbox flag');
  assert.equal(__internals.sandboxFor('open'), strict, 'and neither does allowing the network');
  assert.equal(__internals.sandboxFor(undefined), strict, 'an interface with no level is strict');
  assert.ok(__internals.sandboxFor('unsafe').includes('allow-same-origin'), 'unsafe is the one that drops isolation');
});

test('a background layer is dimmed by the client, and that is what keeps the interface usable', () => {
  // `shell.overlay` is a frame-wide layer above every column, and its host creates a
  // stacking context, so nothing rendered from there can reach behind the interface. A
  // fully opaque document would cover the whole workspace — and because the layer takes no
  // pointer events, its own document could not offer a way out either. The dimming is
  // therefore the safety of the mode, not a decoration: at 0.4 the interface stays
  // readable and every control stays clickable.
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-88000002', sessionId: 'viewed', title: '壁纸', placement: 'background', revision: 1, bytes: 5 }, undefined),
  ]);
  const ctx = { sessions: { list: { getSnapshot: () => ({ current: 'viewed', byId: {} }), subscribe: () => () => {} } } };
  const overlay = render(__internals.HtmlUiOverlay, { ctx });
  const layer = overlay.elements.find((element) => element.props?.style?.position === 'fixed' && element.props?.style?.zIndex === 1);
  assert.ok(layer !== undefined, 'the background layer is on screen');
  assert.equal(layer.props.style.opacity, 0.25, 'and is kept translucent');
  assert.equal(layer.props.style.pointerEvents, 'none', 'it takes no clicks of its own');
  assert.ok(!overlay.text.includes('Hide background'), 'and it carries no extra control');
  resetStore();
});

test('a float window carries its own minimize, and a hidden one stays alive', () => {
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-88000001', sessionId: 'viewed', title: '浮窗', placement: 'float', revision: 1, bytes: 5 }, undefined),
  ]);
  const ctx = { sessions: { list: { getSnapshot: () => ({ current: 'viewed', byId: {} }), subscribe: () => () => {} } } };
  const shown = render(__internals.HtmlUiOverlay, { ctx });
  assert.match(shown.text, /Preparing interface/u, 'a float renders its document');

  // Minimizing puts it away without deleting the record — and without unmounting the frame,
  // because unmounting destroys the document and restoring it would reload the interface
  // from scratch, losing whatever lived in it.
  const record = __internals.recordsFor('viewed').find((entry) => entry.placement === 'float');
  __internals.state.hidden.add(record.uiId);
  const hidden = render(__internals.HtmlUiOverlay, { ctx });
  assert.match(hidden.text, /Preparing interface/u, 'a hidden float keeps its frame in the tree');
  const wrapper = hidden.elements.find((element) => element.props?.style?.display === 'none');
  assert.ok(wrapper !== undefined, 'hidden by style, not by removal');
  assert.equal(__internals.recordsFor('viewed').length, 1, 'and the record is still there to restore');

  // The control itself is offered on the frame, next to the close.
  const frame = render(__internals.HtmlUiFrame, { record, theme: 'light', variant: 'float', onMinimize: () => {}, onDismiss: () => {} });
  assert.match(frame.text, /—/u, 'the minimize control is drawn');
  assert.match(frame.text, /✕/u, 'next to the close');
  resetStore();
});

test('a float remembers where it was left, and a touch brings it to the front', () => {
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-66000001', sessionId: 'viewed', title: 'A', placement: 'float', size: { w: 400, h: 300, x: 40, y: 60 }, sizeText: '400x300+40+60', revision: 1, bytes: 5 }, undefined),
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-66000002', sessionId: 'viewed', title: 'B', placement: 'float', size: { w: 400, h: 300, x: 80, y: 100 }, sizeText: '400x300+80+100', revision: 1, bytes: 5 }, undefined),
  ]);
  const [first, second] = __internals.recordsFor('viewed');
  // The reader moves the first window; the component remembers it in module state, so
  // hiding it later (which unmounts it) cannot lose the place.
  __internals.state.geometry.set(first.uiId, { w: 420, h: 320, x: 500, y: 260 });
  const restored = render(__internals.HtmlUiFrame, { record: first, theme: 'light', variant: 'float', onMinimize: () => {}, onDismiss: () => {} });
  const box = restored.elements.map((element) => element.props?.style ?? {}).find((style) => style.position === 'fixed');
  assert.equal(box.left, '500px', 'the remembered left edge is used');
  assert.equal(box.top, '260px', 'and the remembered top edge');
  assert.equal(box.width, '420px', 'as are its remembered dimensions');

  // Stacking: untouched windows sit at the base, and the one touched comes forward. The base comes
  // from the caller, because only the caller knows whether this window is a child of the shell's
  // overlay layer (2) or drawn at the page root on a phone (900).
  const zOf = (uiId) => __internals.surfaceZ('float', false, __internals.state.floatZ.get(uiId) ?? 0);
  const base = render(__internals.HtmlUiFrame, { record: second, theme: 'light', variant: 'float', zBase: zOf(second.uiId) });
  const baseBox = base.elements.map((element) => element.props?.style ?? {}).find((style) => style.position === 'fixed');
  assert.equal(baseBox.zIndex, 2, 'an untouched window sits at the base of the stack');
  __internals.raiseFloat(second.uiId);
  const raised = render(__internals.HtmlUiFrame, { record: second, theme: 'light', variant: 'float', zBase: zOf(second.uiId) });
  const raisedBox = raised.elements.map((element) => element.props?.style ?? {}).find((style) => style.position === 'fixed');
  assert.ok(raisedBox.zIndex > baseBox.zIndex, 'the touched window is drawn above');
  // And on a phone the whole stack moves up to the page level, by exactly the difference the table
  // states — not by a second number written next to it.
  assert.equal(
    __internals.surfaceZ('float', true, 0) - __internals.surfaceZ('float', false, 0),
    __internals.SURFACE_Z.float.page - __internals.SURFACE_Z.float.inline,
    'the page-level base is the same table entry',
  );
  resetStore();
});

test('the window menu offers minimize for every form that has one, and none for the rest', () => {
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-77000001', sessionId: 'session-1', title: '背景', placement: 'background', revision: 1, bytes: 5 }, undefined),
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-77000002', sessionId: 'session-1', title: '浮窗', placement: 'float', revision: 1, bytes: 5 }, undefined),
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-77000003', sessionId: 'session-1', title: '右栏', placement: 'dock-right', revision: 1, bytes: 5 }, undefined),
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-77000004', sessionId: 'session-1', title: '全屏', placement: 'fullscreen', revision: 1, bytes: 5 }, undefined),
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-77000005', sessionId: 'session-1', title: '内联', placement: 'inline', revision: 1, bytes: 5 }, undefined),
  ]);
  const rows = __internals.managerRowsFor('session-1');
  const menuOf = (row) => render(__internals.HtmlUiManagerRow, { row, sessionId: 'session-1', onStatus: () => {}, menuOpen: true, props: {} });
  const placementOf = (row) => row.records[0].placement;
  const minimizeOf = (row) => menuOf(row).elements.find((element) => element.type === 'button' && element.props?.['data-window-minimize'] !== undefined);
  // Every menu carries the control, in the title bar: a control that quietly disappears reads as
  // a change that did not land. A float and a fullscreen carry a hide state of their own; a
  // dock-right record only has one while the right column can open a tab (with no controller
  // bound it falls back to the composer dock, which has no hide), and a background layer or an
  // inline surface has nothing a "minimize" could mean. Those wear it dimmed and say so.
  for (const row of rows) {
    assert.ok(minimizeOf(row) !== undefined, `every program keeps the slot (${placementOf(row)})`);
  }
  assert.deepEqual(
    rows.filter((row) => minimizeOf(row).props['aria-disabled'] !== 'true').map(placementOf).sort(),
    ['float', 'fullscreen'],
    'only the two forms that can be put away take the press',
  );
  const blocked = rows.find((row) => placementOf(row) === 'inline');
  assert.equal(minimizeOf(blocked).props['aria-disabled'], 'true', 'an inline surface cannot be put away');
  assert.equal(minimizeOf(blocked).props.title, 'This form has no minimized state', 'and its tooltip says why');
  // Pressing it is not silent: the panel closes and the page says the same sentence.
  const statuses = [];
  const telling = render(__internals.HtmlUiManagerRow, { row: blocked, sessionId: 'session-1', onStatus: (text) => statuses.push(text), menuOpen: true, props: {} });
  telling.elements.find((element) => element.props?.['data-window-minimize'] !== undefined).props.onClick();
  assert.deepEqual(statuses, ['This form has no minimized state'], 'the press explains itself');
  // A background layer is always on screen and an inline surface lives in the conversation, so
  // neither can be hidden and neither gets an item that could not do anything.
  for (const row of rows) {
    // Every menu still offers the four positions: a program drawn nowhere is started again there.
    for (const label of ['Right column', 'In the conversation', 'Fullscreen', 'Floating window']) {
      assert.ok(buttonsLabelled(menuOf(row), label).length === 1, `every program can be drawn at ${label}`);
    }
  }
  // Nothing is put away yet, so the item reads 最小化 everywhere it exists.
  assert.equal(buttonsLabelled(menuOf(rows.find((row) => placementOf(row) === 'float')), 'Maximize').length, 0, 'nothing is hidden to begin with');
  // Every program can also be ended, from the pill, whatever it is.
  const listed = render(__internals.HtmlUiManager, { sessionId: 'session-1' });
  assert.equal(buttonsLabelled(listed, 'Close').length, 5, 'every program can be ended');
  resetStore();
});

test('a front-end program keeps its project tile and name', () => {
  // The row's icon, name and remembered position all come from the catalogue entry its record
  // names — and that entry used to be attached only to projects with a backend, so a pure
  // front-end program fell through to the "no project" placeholder (📄) while a backend one wore
  // its own artwork. The gate that skips unknown projects is about *creating* a row, not about
  // reading the one that exists.
  setCatalogue([
    { slug: 'tetris', name: '俄罗斯方块', description: '', bytes: 1, iconSrc: 'data:image/png;base64,AAAA', icon: 'icon.png' },
  ]);
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-tile0001', sessionId: 'session-1', title: '俄罗斯方块', placement: 'inline', template: 'tetris', revision: 1, bytes: 5 }, undefined),
  ]);
  const [row] = __internals.managerRowsFor('session-1');
  assert.equal(row.template.iconSrc, 'data:image/png;base64,AAAA', 'a project with no backend still yields its catalogue entry');
  const view = render(__internals.HtmlUiManagerRow, { row, sessionId: 'session-1', onStatus: () => {}, props: {} });
  assert.equal(
    view.elements.filter((element) => element.type === 'img' && element.props?.src === 'data:image/png;base64,AAAA').length,
    1,
    'so the row draws the project’s own picture',
  );
  assert.ok(!view.text.includes('📄'), 'and not the placeholder');
  resetStore();
  state.templates.items = [];
});

test('the gear closes the window menu it opened', () => {
  // A second press on the gear is the one gesture a reader tries when a popover is in the way:
  // before 0.1.6 it re-opened the menu (a no-op) and the only way out was a tap somewhere else.
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-gear0001', sessionId: 'session-1', title: '浮窗', placement: 'float', revision: 1, bytes: 5 }, undefined),
  ]);
  const [row] = __internals.managerRowsFor('session-1');
  const page = renderStateful(__internals.HtmlUiManagerRow, { row, sessionId: 'session-1', onStatus: () => {}, props: {} });
  const gear = () => page.elements.find((element) => element.type === 'button' && element.props?.['aria-haspopup'] === 'menu');
  assert.ok(gear() !== undefined, 'the row carries the gear');
  gear().props.onClick();
  page.rerender();
  assert.ok(page.text.includes('Floating window'), 'the first press opens the menu');
  gear().props.onClick();
  page.rerender();
  assert.ok(!page.text.includes('Floating window'), 'the second press closes it');
  resetStore();
});

test('every surface keeps one hook order, records or not', () => {
  // React error #310 in the live page came from exactly this: hooks placed after an
  // early return. The count only changed once a seat actually had records, so no test
  // noticed. Rendering the same component in both states catches it here.
  const dockProps = { session: { id: 'session-hooks' }, placements: ['dock-top', 'panel'] };
  resetStore();
  const emptyOrder = hookOrder(__internals.HtmlUiDock, dockProps);
  assert.ok(emptyOrder.includes('useCallback'), 'the dock does call callbacks');
  const filled = ['dock-top', 'panel'].map((placement) =>
    __internals.recordFromMeta(
      { htmlui: true, op: 'render', uiId: `ui-${placement.replace('-', '')}0000`, sessionId: 'session-hooks', title: placement, placement, revision: 1, bytes: 5 },
      undefined,
    ),
  );
  resetStore(filled);
  assert.equal(hookOrder(__internals.HtmlUiDock, dockProps), emptyOrder, 'a dock must call the same hooks with and without records');
  resetStore();
  assert.equal(hookOrder(__internals.HtmlUiDock, { placements: ['dock-top'] }), emptyOrder, 'nor may a missing session shorten the sequence');

  const withoutRecord = hookOrder(__internals.HtmlUiToolView, { phase: 'result', block: { meta: undefined }, ctx: undefined });
  const withRecord = hookOrder(__internals.HtmlUiToolView, {
    phase: 'result',
    block: { meta: { htmlui: true, op: 'render', uiId: 'ui-hook0001', sessionId: 'session-hooks', title: 'H', placement: 'inline', revision: 1, bytes: 5 } },
    ctx: undefined,
  });
  assert.equal(withRecord, withoutRecord, 'the tool card keeps one order with and without a record');

  resetStore();
  assert.equal(
    hookOrder(__internals.HtmlUiTemplateDrawer, { sessionId: 'session-hooks' }),
    hookOrder(__internals.HtmlUiTemplateDrawer, { sessionId: undefined }),
    'the drawer keeps one order open or closed',
  );
  assert.equal(
    hookOrder(__internals.HtmlUiRightPane, { sessionId: 'session-hooks' }),
    hookOrder(__internals.HtmlUiRightPane, { sessionId: undefined }),
    'the right-pane body keeps one order',
  );
  assert.equal(
    hookOrder(__internals.HtmlUiOverlay, { ctx: { sessions: {} } }),
    hookOrder(__internals.HtmlUiOverlay, { ctx: { sessions: { list: { getSnapshot: () => ({ current: 'viewed', byId: {} }), subscribe: () => () => {} } } } }),
    'the overlay keeps one order with and without the viewed session',
  );
});

test('the capability is read from either URL shape', () => {
  // A project that serves its own files is opened at `…/files/<id>/<token>/index.html`,
  // because a relative subresource request has no query string to carry the token in. The
  // closing path read only the query, found nothing, and never sent the close — so those
  // interfaces could not be removed and came back on every load.
  __internals.state.tickets.clear();
  __internals.state.tickets.set('ui-token001', { url: '/plugins/@mostkia/dsh-htmlui/ui/ui-token001?t=query-token&r=1' });
  assert.equal(__internals.ticketToken('ui-token001'), 'query-token', 'the plain document route carries it in the query');
  __internals.state.tickets.set('ui-token002', { url: '/plugins/@mostkia/dsh-htmlui/files/ui-token002/path-Token_1/index.html?r=1' });
  assert.equal(__internals.ticketToken('ui-token002'), 'path-Token_1', 'the file route carries it in the path');
  assert.equal(__internals.ticketToken('ui-unknown'), undefined, 'and an interface this page never loaded has none');
  __internals.state.tickets.clear();
});

test('a closed surface stays closed until the host drops the record', () => {
  const record = __internals.recordFromMeta(
    { htmlui: true, op: 'render', uiId: 'ui-close0001', sessionId: 'session-close', title: 'C', placement: 'float', revision: 1, bytes: 5 },
    undefined,
  );
  resetStore([record]);
  assert.equal(__internals.recordsFor('session-close').length, 1);
  // The user closes it. The host may still list it for a while (the close request is
  // in flight, or it failed); a convergence must not resurrect it, or the close looks
  // like a button that does nothing.
  __internals.dismissRecord('ui-close0001');
  assert.equal(__internals.recordsFor('session-close').length, 0);
  __internals.convergeSession('session-close', [
    { uiId: 'ui-close0001', sessionId: 'session-close', title: 'C', placement: 'float', revision: 1, bytes: 5, sizeText: '' },
  ]);
  assert.equal(__internals.recordsFor('session-close').length, 0, 'a dismissal outlives a stale list');
  // Once the host stops listing the id, the dismissal is spent - but the transcript
  // card that carried the interface is still there, and it must NOT bring it back:
  // that is how a closed surface reappeared every time the page was reloaded.
  __internals.convergeSession('session-close', []);
  assert.equal(__internals.state.dismissed.has('ui-close0001'), false);
  __internals.publish(record);
  assert.equal(__internals.recordsFor('session-close').length, 0, 'a card cannot resurrect what the host dropped');
  // The host itself remains authoritative: what it lists is shown.
  __internals.publish(record, { fromHost: true });
  assert.equal(__internals.recordsFor('session-close').length, 1, 'the host answer is published');
  __internals.state.dismissed.clear();
});

test('a bare frame draws no chrome of its own', () => {
  // The fullscreen layer draws its own bar; without this the surface showed two.
  const framed = render(__internals.HtmlUiFrame, { record: recordFor('dock-top'), theme: 'light', variant: 'dock', onDismiss: () => {} });
  assert.match(framed.text, /✕/u);
  const bare = render(__internals.HtmlUiFrame, { record: recordFor('dock-top'), theme: 'light', variant: 'dock', bare: true, onDismiss: () => {} });
  assert.ok(!bare.text.includes('✕'), 'no close control of its own');
  assert.match(bare.text, /Preparing interface/u, 'but the document is still rendered');
});

test('a floating window is fitted to the viewport it is drawn in', () => {
  const fit = __internals.fitFloat;
  const viewport = (w, h) => {
    window.innerWidth = w;
    window.innerHeight = h;
  };

  // A desktop keeps exactly what it asked for: 520×360 at 96,96 fits, so nothing moves.
  viewport(1280, 800);
  assert.deepEqual(fit({ w: 520, h: 360, x: 96, y: 96 }), { w: 520, h: 360, x: 96, y: 96 });

  // A phone: the same default would hang its resize handle off the right edge, and the window
  // could then never be made smaller. It is fitted instead, and stays fully on screen.
  viewport(390, 844);
  const phone = fit({ w: 520, h: 360, x: 96, y: 96 });
  assert.ok(phone.w <= 390 - 8 * 2, `width fits the phone (${phone.w})`);
  assert.ok(phone.h <= 844 - 8 * 2, `height fits the phone (${phone.h})`);
  assert.ok(phone.x >= 8 && phone.x + phone.w <= 390 - 8, 'and its far edge, where the handle is, stays reachable');
  assert.ok(phone.y >= 8 && phone.y + phone.h <= 844 - 8);

  // A size the model picked for a desktop, opened on a phone, is fitted the same way.
  const big = fit({ w: 1200, h: 2000, x: -50, y: 9999 });
  assert.equal(big.w, 390 - 16);
  assert.equal(big.h, 844 - 16);
  assert.equal(big.x, 8);
  assert.equal(big.y, 8);

  // Growing past the viewport is capped, so the handle cannot leave the screen again; shrinking
  // is not: the reader keeps every size that fits.
  const grown = fit({ w: 5000, h: 5000, x: 20, y: 20 });
  assert.equal(grown.w, 390 - 16);
  const small = fit({ w: 300, h: 200, x: 20, y: 20 });
  assert.deepEqual(small, { w: 300, h: 200, x: 20, y: 20 });

  // A window already at the far corner is pulled back rather than left hanging over the edge.
  const corner = fit({ w: 300, h: 200, x: 9999, y: 9999 });
  assert.equal(corner.x + corner.w, 390 - 8);
  assert.equal(corner.y + corner.h, 844 - 8);

  viewport(1280, 800);
});

// ------------------------------- shared fixtures for the catalogue and the manager

test('the drawer keeps the project marks and only the drawer, and the manager row carries the controls', () => {
  resetStore();
  resetCreate();
  const declared = backendProject();
  const undeclared = { slug: 'plain', name: '平静', description: '', bytes: 1, backend: { declared: false, allowed: false, resident: false, loaded: false } };
  const silent = { slug: 'bare', name: 'bare', description: '', bytes: 1 };
  setCatalogue([declared, undeclared, silent]);
  state.create.open = true;

  withChinese(() => {
    // The drawer is 项目管理 now: it says what a project is and offers the pencil, and the one
    // control that acts on a running process lives on the manager row — next to the interface
    // that process serves, and in one place instead of two.
    const dialog = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
    for (const text of ['常驻', '已加载', '已授权']) {
      assert.ok(dialog.text.includes(text), `the project row says ${text}`);
    }
    assert.equal(buttonsLabelled(dialog, '停止后台').length, 0, 'the drawer no longer ends a backend');
    assert.ok(!dialog.text.includes('只结束这个进程，不撤销授权'), 'and says nothing about a control it does not have');
    // The pencil is the drawer's job, and every project keeps it. It is an icon now, so it is
    // found by the label it announces rather than by a glyph in its text.
    assert.equal(
      dialog.elements.filter((element) => typeof element.props?.['data-edit-project'] === 'string').length,
      3,
      'every project keeps its pencil',
    );
    // What residency means is a tooltip: as an inline line of small print it wrapped onto a
    // second row on a phone, which made every row taller than the control it was explaining.
    assert.ok(
      dialog.elements.some((element) => typeof element.props?.title === 'string' && element.props.title.includes('关掉面板也不会停')),
      'the residency chip explains itself in a tooltip',
    );

    // A project that declares no backend, and one whose row says nothing about backends at all,
    // get no marks: an empty chip would read as a state nobody can act on.
    setCatalogue([undeclared, silent]);
    const without = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
    for (const mark of ['常驻', '跟随面板', '已加载', '未加载', '已授权', '未授权']) {
      assert.ok(!without.text.includes(mark), `a project with no backend shows no ${mark}`);
    }
    setCatalogue([declared, undeclared, silent]);

    // The manager row is where the backend is named and where it is ended. All three marks come
    // from the catalogue's `backend` field: nothing on the row invents a state of its own.
    resetStore([
      __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-be000001', sessionId: 'session-1', title: '看板', placement: 'float', template: 'heimiao', revision: 1, bytes: 5 }, undefined),
      __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-be000002', sessionId: 'session-1', title: '手写', placement: 'float', template: 'plain', revision: 1, bytes: 5 }, undefined),
      __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-be000003', sessionId: 'session-1', title: '空', placement: 'float', revision: 1, bytes: 5 }, undefined),
    ]);
    // A project with a live process is a 带后台 program, so it lives under that card.
    const manager = render(__internals.HtmlUiManager, { sessionId: 'session-1', tab: 'cross' });
    assert.ok(manager.text.includes('带后台'), 'the row says the project has a backend');
    assert.ok(manager.text.includes('常驻') && manager.text.includes('已加载'), 'and what state that backend is in');
    assert.ok(manager.text.includes('已授权'), 'the allowed backend says so on its row');
    // The row is two controls, and the one that ends the program is the dark pill.
    assert.equal(buttonsLabelled(manager, '关闭').length, 1, 'exactly one pill ends the program');
    assert.equal(
      manager.elements.filter((element) => typeof element.props?.['data-program-row'] === 'string').length,
      1,
      'one row for the one program on this card',
    );
    for (const mark of ['未授权', '未加载', '跟随面板']) {
      assert.ok(!manager.text.includes(mark), `and a project with no declared backend shows no ${mark}`);
    }
    // The same rule on the other card: a pure front-end program carries no process marks at all,
    // now that its catalogue entry is attached for its icon and name (a project with no backend
    // used to fall through to "follows the panel / not loaded", which read as a broken program).
    const local = render(__internals.HtmlUiManager, { sessionId: 'session-1', tab: 'local' });
    assert.ok(local.text.includes('平静'), 'the front-end program is on the session card, under its project name');
    for (const mark of ['未授权', '未加载', '跟随面板', '已加载', '已授权']) {
      assert.ok(!local.text.includes(mark), `and shows no backend mark (${mark})`);
    }
    // One row per program, and no separate process list: the same project never gets two rows.
    assert.equal(__internals.managerRowsFor('session-1').length, 3, 'three programs, three rows');
    assert.ok(!manager.text.includes('后台进程'), 'and no backend-processes section');
    resetStore();
  });
  resetCreate();
});

test('the manager row keeps its two action controls, and the status word is the third switch', () => {
  resetStore();
  resetCreate();
  setCatalogue([backendProject({ placementLast: 'fullscreen', placement: 'float' })]);
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-m1000001', sessionId: 'session-1', title: 'Alpha', placement: 'float', template: 'heimiao', revision: 1, bytes: 5 }, undefined),
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-m2000001', sessionId: 'session-1', title: 'Beta', placement: 'float', template: 'form', revision: 1, bytes: 5 }, undefined),
  ]);
  const [withBackend, withoutBackend] = __internals.managerRowsFor('session-1');

  withChinese(() => {
    // The two *action* controls are unchanged: the gear that opens the window menu, and the pill.
    // The status word is a control of its own, in the status column — a button for the keyboard,
    // plain coloured text on screen.
    const rich = render(__internals.HtmlUiManagerRow, { row: withBackend, sessionId: 'session-1', onStatus: () => {}, props: {} });
    const richButtons = rich.elements.filter((element) => element.type === 'button');
    const actions = richButtons.filter((element) => element.props?.['data-program-status'] === undefined);
    assert.equal(actions.length, 2, 'a gear and a pill');
    assert.equal(buttonsLabelled(rich, '关闭').length, 1, 'the pill says 关闭');
    assert.ok(actions.some((element) => element.props?.['aria-haspopup'] === 'menu'), 'the other one opens the window menu');
    const statusButton = richButtons.find((element) => element.props?.['data-program-status'] === 'heimiao');
    assert.ok(statusButton !== undefined, 'and the status word is the third control');
    assert.equal(statusButton.children[0], '前台运行', 'reading as the state it is in');
    assert.equal(statusButton.props.style.background, 'transparent', 'drawn as plain text: no fill');
    assert.equal(statusButton.props.style.border, 'none', 'no border');
    assert.equal(statusButton.props.style.cursor, 'pointer', 'but a pointer, so it reads as pressable');
    // The same build whatever the program is: a process does not add a control to the row.
    const lean = render(__internals.HtmlUiManagerRow, { row: withoutBackend, sessionId: 'session-1', onStatus: () => {}, props: {} });
    const leanActions = lean.elements.filter((element) => element.type === 'button' && element.props?.['data-program-status'] === undefined);
    assert.equal(leanActions.length, 2, 'a program with no process has the same two action controls');
    assert.equal(buttonsLabelled(lean, '前台运行').length, 1, 'and the same status switch');

    // The window menu: the four positions the create dialog offers, in its words, the one the
    // interface is drawn in marked, and 最小化 for the forms that can be put away.
    const menu = render(__internals.HtmlUiManagerRow, { row: withBackend, sessionId: 'session-1', onStatus: () => {}, menuOpen: true, props: {} });
    for (const label of ['右侧折叠栏', '上下文对话内', '全屏覆盖会话', '浮动拖拽窗口', '最小化']) {
      assert.ok(buttonsLabelled(menu, label).length === 1, `the menu offers ${label}`);
    }
    const marked = menu.elements.find((element) => element.props?.['data-placement'] === 'float');
    assert.equal(marked.props['aria-checked'], true, 'the placement it is drawn in is the marked one');
    assert.ok(menu.text.includes('切换位置会重新加载界面'), 'and the menu says a position reloads the interface');

    // The hide item follows the state the interface's own control writes: hide it anywhere and
    // the same item says 恢复显示, with no second copy of the state to fall out of step.
    const hiddenId = 'ui-m1000001';
    assert.equal(__internals.recordHidden(__internals.recordsFor('session-1')[0]), false, 'a fresh interface is up');
    __internals.state.hidden.add(hiddenId);
    assert.equal(__internals.recordHidden(__internals.recordsFor('session-1')[0]), true, 'and a minimized float reads as hidden');
    const minimized = render(__internals.HtmlUiManagerRow, { row: withBackend, sessionId: 'session-1', onStatus: () => {}, menuOpen: true, props: {} });
    assert.equal(buttonsLabelled(minimized, '恢复显示').length, 1, 'the item now offers to bring it back');
    assert.equal(buttonsLabelled(minimized, '最小化').length, 0, 'and no longer says 最小化');
    // Pressing it is the interface's own hide/unhide, so the state really is shared.
    buttonsLabelled(minimized, '恢复显示')[0].props.onClick();
    assert.equal(__internals.state.hidden.has(hiddenId), false, 'restoring brings the float back');

    // One page, two words: 前台运行 while an interface is on screen, 后台运行 once it is away.
    const upPage = render(__internals.HtmlUiManager, { sessionId: 'session-1', tab: 'cross' });
    assert.ok(upPage.text.includes('前台运行'), 'an interface on screen reads 前台运行');
    __internals.state.hidden.add(hiddenId);
    const awayPage = render(__internals.HtmlUiManager, { sessionId: 'session-1', tab: 'cross' });
    assert.ok(awayPage.text.includes('后台运行'), 'and one put away reads 后台运行');
    __internals.state.hidden.delete(hiddenId);

    // The pill asks first, and the question names the whole program. Nothing is ended by one press.
    const safe = render(__internals.HtmlUiManagerRow, { row: withBackend, sessionId: 'session-1', onStatus: () => {}, props: {} });
    buttonsLabelled(safe, '关闭')[0].props.onClick();
    assert.equal(__internals.recordsFor('session-1').length, 2, 'a first press ends nothing');
    const asking = render(__internals.HtmlUiManagerRow, { row: withBackend, sessionId: 'session-1', onStatus: () => {}, armed: 'end', props: {} });
    assert.equal(buttonsLabelled(asking, '确认？').length, 1, 'and the pill becomes the question');
    assert.equal(buttonsLabelled(asking, '关闭').length, 0, 'so it is readable as a confirmation, not as the label again');
    // The second press really ends it — the interfaces go, and the process is asked to stop.
    const realFetch = globalThis.fetch;
    let stopped = 0;
    globalThis.fetch = (url) => {
      if (String(url).endsWith('/templates/backend/stop')) stopped += 1;
      return Promise.resolve({ json: () => Promise.resolve({ ok: true, message: '' }) });
    };
    try {
      buttonsLabelled(asking, '确认？')[0].props.onClick();
      assert.deepEqual(
        __internals.recordsFor('session-1').map((record) => record.uiId),
        ['ui-m2000001'],
        'the second press dismisses that program’s interfaces and only those',
      );
      assert.equal(stopped, 1, 'and asks the host to stop its process');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  // The window menu asks where on the same placement words the create dialog uses — no second
  // vocabulary to learn — and what it preselects is the reader's last word on this project:
  // where the interface is now, else what the catalogue remembers, else the manifest.
  const remembered = backendProject();
  assert.equal(__internals.managerPlacementFor(remembered, { placement: 'float' }), 'float', 'the live placement wins while the interface is up');
  assert.equal(__internals.managerPlacementFor({ placementLast: 'fullscreen', placement: 'inline' }, undefined), 'fullscreen', 'then what the project was last opened with');
  assert.equal(__internals.managerPlacementFor({ placement: 'inline' }, undefined), 'inline', 'then what its manifest declares');
  assert.equal(__internals.managerPlacementFor(undefined, undefined), 'dock-right', 'and the create flow’s own default is the floor');
  resetStore();
  resetCreate();
  state.templates.items = [];
});

test('the status word switches a program between the front and the background', () => {
  // 前台 ⇄ 后台 from the row itself: one press puts the interface away, the next brings it back.
  // The word keeps its look — the reader asked for the state to stay text — so the switch is a
  // button only in behaviour.
  setCatalogue([backendProject()]);
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-sw000001', sessionId: 'session-1', title: '看板', placement: 'float', template: 'heimiao', revision: 1, bytes: 5 }, undefined),
  ]);
  withChinese(() => {
    const [row] = __internals.managerRowsFor('session-1');
    const statusOf = () =>
      render(__internals.HtmlUiManagerRow, { row, sessionId: 'session-1', onStatus: () => {}, props: {} }).elements.find(
        (element) => element.props?.['data-program-status'] === 'heimiao',
      );
    const front = statusOf();
    assert.equal(front.children[0], '前台运行', 'a program on screen says so');
    assert.equal(front.props.style.color, 'var(--dsw-alias-state-success-primary, #12a150)', 'in the green it always wore');
    assert.match(String(front.props.title), /切到后台/u, 'the tooltip says which way a press goes');
    front.props.onClick();
    assert.equal(__internals.state.hidden.has('ui-sw000001'), true, 'the press put the interface away');
    const back = statusOf();
    assert.equal(back.children[0], '后台运行', 'and the row says so');
    assert.equal(back.props.style.color, 'var(--dsw-alias-state-business-primary, #247bbf)', 'in the blue of a program running away from the screen');
    assert.match(String(back.props.title), /切到前台/u, 'and the tooltip flips with the word');
    back.props.onClick();
    assert.equal(__internals.state.hidden.has('ui-sw000001'), false, 'the next press brought it back');
    assert.equal(statusOf().children[0], '前台运行', 'and the word came back with it');
  });
  resetStore();
  state.templates.items = [];
});

test('a form with no background state wears the window menu’s dimmed minimize', () => {
  // The status press and the window menu's 最小化 are the same act, so a form that has no hidden
  // state wears the same three things: a not-allowed pointer, that control's tooltip, and its
  // sentence under the page title. Hiding the rest of a mixed program would leave the row still
  // saying 前台运行 — a press that visibly did nothing — so nothing is touched.
  setCatalogue([]);
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-in000001', sessionId: 'session-1', title: '内联页', placement: 'inline', template: 'page', revision: 1, bytes: 5 }, undefined),
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-in000002', sessionId: 'session-1', title: '浮窗', placement: 'float', template: 'page', revision: 1, bytes: 5 }, undefined),
  ]);
  withChinese(() => {
    const [row] = __internals.managerRowsFor('session-1');
    const told = [];
    const page = render(__internals.HtmlUiManagerRow, { row, sessionId: 'session-1', onStatus: (text) => told.push(text), props: {} });
    const button = page.elements.find((element) => element.props?.['data-program-status'] === 'page');
    assert.equal(button.children[0], '前台运行', 'the inner page keeps the program in front');
    assert.equal(button.props.style.cursor, 'not-allowed', 'the same pointer the dimmed minimize wears');
    assert.equal(button.props.title, '这个形态不能最小化', 'and the same tooltip');
    assert.equal(button.props['aria-disabled'], 'true', 'and it says so to assistive technology');
    button.props.onClick();
    assert.deepEqual(told, ['这个形态不能最小化'], 'a press says the same sentence under the page title');
    assert.equal(__internals.state.hidden.has('ui-in000002'), false, 'and did not half-put the program away');
    assert.equal(__internals.recordsFor('session-1').length, 2, 'nothing was closed to fake a state change');
  });

  // The other form without a hidden state: a right-column tab whose column cannot open has
  // nothing to collapse either, so a row that reads 后台运行 for it is just as unpressable.
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-dk000001', sessionId: 'session-1', title: '面板', placement: 'dock-right', template: 'panel', revision: 1, bytes: 5 }, undefined),
  ]);
  __internals.state.collapsed.set('ui-dk000001', true);
  assert.equal(__internals.rightPaneReady(), false, 'the harness has no right-column controller');
  withChinese(() => {
    const [row] = __internals.managerRowsFor('session-1');
    const told = [];
    const page = render(__internals.HtmlUiManagerRow, { row, sessionId: 'session-1', onStatus: (text) => told.push(text), props: {} });
    const button = page.elements.find((element) => element.props?.['data-program-status'] === 'panel');
    assert.equal(button.children[0], '后台运行');
    assert.equal(button.props.style.cursor, 'not-allowed', 'a column that cannot open has no collapse either');
    button.props.onClick();
    assert.deepEqual(told, ['这个形态不能最小化'], 'and the same sentence');
    assert.equal(__internals.state.collapsed.get('ui-dk000001'), true, 'the tab is left exactly as it was');
  });
  resetStore();
  state.templates.items = [];
});

test('a background program with nothing to restore is started again from its status', async () => {
  // A row that outlived its panel is 后台 with no interface to bring back, so 前台 means starting
  // it again — at the placement the reader last had it, through the same path the window menu uses.
  setCatalogue([{ ...backendProject(), placementLast: 'dock-right' }]);
  resetStore();
  const [row] = __internals.managerRowsFor('session-1');
  assert.equal(row.records.length, 0, 'the process outlived the panel');
  const realFetch = globalThis.fetch;
  let requested = null;
  globalThis.fetch = (url, options) => {
    if (String(url).endsWith('/templates/render')) requested = JSON.parse(options.body);
    return Promise.resolve({ json: () => Promise.resolve({ ok: false, error: 'stub' }) });
  };
  try {
    const page = render(__internals.HtmlUiManagerRow, { row, sessionId: 'session-1', onStatus: () => {}, props: {} });
    const button = page.elements.find((element) => element.props?.['data-program-status'] === 'heimiao');
    assert.equal(button.children[0], 'Running in background');
    button.props.onClick();
    // The row closes whatever is up first and renders 120 ms later, so the test waits that hop.
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.deepEqual(
      requested,
      { template: 'heimiao', sessionId: 'session-1', placement: 'dock-right' },
      'it starts again where the reader last had it',
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  resetStore();
  state.templates.items = [];
});

test('a program whose process is loaded keeps its row after its interface is closed', () => {
  // This is the state 「关闭UI界面」 leaves behind, and the reason the row is keyed by program and
  // not by interface: the process outlives the panel, so the row — the only place left that can
  // end it — has to outlive it too. Its build is the same as any other row's.
  resetStore();
  resetCreate();
  // Declared but not running: nothing is loaded, and this session has no interface of it, so the
  // manager has no business listing another session's project.
  setCatalogue([backendProject({ loaded: false, resident: false })]);
  resetStore();
  assert.match(render(__internals.HtmlUiManager, { sessionId: 'session-1' }).text, /no HTML program/u, 'a declared backend that is not loaded is not a row');

  // Loaded, with an interface: one row, named by its program, carrying all three marks.
  setCatalogue([backendProject()]);
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-bo000001', sessionId: 'session-1', title: '看板', placement: 'float', template: 'heimiao', revision: 1, bytes: 5 }, undefined),
  ]);
  const shown = render(__internals.HtmlUiManager, { sessionId: 'session-1', tab: 'cross' });
  assert.equal(buttonsLabelled(shown, 'Close').length, 1, 'the program ends from one pill');
  assert.ok(shown.text.includes('Running in front'), 'and its interface is on screen');
  withChinese(() => {
    assert.ok(render(__internals.HtmlUiManager, { sessionId: 'session-1', tab: 'cross' }).text.includes('已加载'), 'and the row says the process is loaded');
  });

  // Its interface gone — whether closed from here or from anywhere else — the row stays: the
  // process outlives the panel, so its row (the only place left that can end it) has to as well.
  for (const record of [...__internals.recordsFor('session-1')]) __internals.dismissRecord(record.uiId);
  const closed = render(__internals.HtmlUiManager, { sessionId: 'session-1', tab: 'cross' });
  assert.equal(__internals.recordsFor('session-1').length, 0, 'no interface is left');
  assert.equal(buttonsLabelled(closed, 'Close').length, 1, 'and the row still ends the program');
  withChinese(() => {
    const text = render(__internals.HtmlUiManager, { sessionId: 'session-1', tab: 'cross' }).text;
    assert.ok(text.includes('后台运行'), 'the row says the program is running in the background');
    // The way back in is the window menu: choosing a position starts the interface again there.
    const row = __internals.managerRowsFor('session-1')[0];
    const menu = render(__internals.HtmlUiManagerRow, { row, sessionId: 'session-1', onStatus: () => {}, menuOpen: true, props: {} });
    assert.equal(buttonsLabelled(menu, '右侧折叠栏').length, 1, 'the menu offers a position to start it again');
    // The minimize slot is still drawn — it is the same panel — but there is no interface to put
    // away, so it is dimmed rather than pretending.
    const minimize = menu.elements.find((element) => element.props?.['data-window-minimize'] !== undefined);
    assert.equal(minimize.props['aria-disabled'], 'true', 'and the minimize slot has nothing to act on');
  });
  // Another session sees it too: "loaded" is the one session-independent fact the host reports
  // about a process, and a reader looking for the way to end it is looking at this page.
  assert.equal(__internals.managerRowsFor('session-2').length, 1, 'the loaded process has a row wherever it is looked at');
  assert.equal(__internals.managerRowsFor('session-2')[0].records.length, 0, 'with no interface of this session in it');

  // Once the process is gone the row is gone with it. The manager's own close remembers the
  // project for one reading, so a process that dies mid-refresh does not take the row — and the
  // button under the reader's finger — away with it; with nothing loaded and nothing remembered,
  // the row is simply gone.
  setCatalogue([backendProject({ loaded: false, resident: false })]);
  __internals.state.dismissedTemplates.add('heimiao');
  assert.equal(__internals.managerRowsFor('session-1').length, 1, 'a close the manager just made keeps the row through one stale reading');
  __internals.state.dismissedTemplates.clear();
  assert.equal(__internals.managerRowsFor('session-1').length, 0, 'and with the process unloaded there is nothing left to list');
  resetStore();
  state.templates.items = [];
});

test('the resident switch is offered only for a declared backend that may run', () => {
  resetStore();
  resetCreate();
  // The project's effective answer is 跟随面板: an edit must open showing that, or the next
  // save would turn 常驻 back on for a reader who had already turned it off.
  setCatalogue([backendProject({ resident: false, loaded: false })]);
  state.create.open = true;
  const form = (adopt) => {
    state.adopt = Object.assign(
      { open: true, existing: true, source: 'heimiao', slug: 'heimiao', name: '黑喵', description: '', placement: 'dock-right', security: 'strict', busy: false },
      adopt,
    );
    return render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' });
  };

  withChinese(() => {
    // Nothing to run: no switches at all, and nothing said about 常驻.
    const undeclared = form({ backendDeclared: false, backend: false, resident: false });
    assert.equal(checkboxes(undeclared).length, 0, 'no backend, no switches');
    assert.ok(!undeclared.text.includes('常驻'), 'and nothing about 常驻');

    // Declared but not yet allowed: the allowance is the only question on the table, because
    // a process that may not run has nothing to keep resident.
    const notAllowed = form({ backendDeclared: true, backend: false, resident: true });
    assert.equal(checkboxes(notAllowed).length, 1, 'only the allowance switch');
    assert.ok(!notAllowed.text.includes('常驻（关掉面板也继续跑）'), 'and no resident switch before the backend may run');

    // Allowed: both switches, the second starting from the host's effective value.
    const allowed = form({ backendDeclared: true, backend: true, resident: true });
    const boxes = checkboxes(allowed);
    assert.equal(boxes.length, 2, 'the allowance and the resident switch');
    assert.equal(boxes[1].props.checked, true, 'an edit starts from what the host reports');
    assert.ok(allowed.text.includes('常驻'), 'the switch says what it is');
    // Same reason as the chips: the explanation is a tooltip, so the form does not grow a second
    // wrapped line on a phone.
    assert.ok(
      allowed.elements.some((element) => typeof element.props?.title === 'string' && element.props.title.includes('关掉面板也会继续跑')),
      'and explains itself in a tooltip',
    );
    // The hint that used to sit under the switches lives in that same tooltip, and still names
    // where the process is ended: the manager row. That control is the only one now.
    assert.ok(
      allowed.elements.some((element) => typeof element.props?.title === 'string' && element.props.title.includes('管理器行')),
      'and its hint still says which control ends the process',
    );
    // Unchecking it is one of those ways: the box is the value the form carries to the host.
    boxes[1].props.onChange({ target: { checked: false } });
    assert.equal(state.adopt.resident, false, 'the box is the value the form submits');

    // The pencil reopens the form on an existing project: it must start from that project's
    // effective answer, which the host reports as 跟随面板.
    state.adopt = { open: false, existing: false, source: '', slug: '', name: '', description: '', placement: 'dock-right', security: 'strict', backend: false, backendDeclared: false, resident: false, busy: false };
    const pencil = render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' }).elements.filter(
      (element) => typeof element.props?.['data-edit-project'] === 'string',
    );
    assert.equal(pencil.length, 1, 'the project row keeps its pencil');
    pencil[0].props.onClick();
    assert.equal(state.adopt.resident, false, 'the form starts from the project\u2019s effective answer');
    assert.equal(checkboxes(render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' }))[1].props.checked, false, 'and so does its switch');

    // Adopting a folder that ships a server.js: its metadata is not read yet, and what it
    // declares is 常驻, so the default follows the declaration.
    resetCreate();
    state.create.open = true;
    // The candidates live behind the folder's badge now: the badge opens the add menu, and each
    // row there is one 设为项目.
    state.create.addOpen = true;
    state.templates.candidates = [{ kind: 'dir', name: 'with-server', html: 1, server: true }];
    const adopt = buttonsLabelled(render(__internals.HtmlUiCreateDialog, { sessionId: 'session-1' }), '设为项目');
    assert.equal(adopt.length, 1, 'the copied-in folder is offered');
    adopt[0].props.onClick();
    assert.equal(state.adopt.backendDeclared, true, 'the folder declares a backend');
    assert.equal(state.adopt.resident, true, 'and a new project defaults to what it declares');
  });
  state.templates.candidates = [];
  resetCreate();
});

test('stopping a backend posts the stop route, and the row behind the message agrees with it', async () => {
  // The route is the contract the host half implements: only the project id rides along, so a
  // stop can never double as a permission change, and the catalogue is re-read afterwards —
  // the message and the 已加载/未加载 mark come from different answers otherwise.
  const realFetch = globalThis.fetch;
  const saved = Object.assign({}, state.templates);
  const calls = [];
  let stopped = true;
  globalThis.fetch = (url, options) => {
    const text = String(url);
    calls.push({ url: text, body: JSON.parse(options.body) });
    const payload = text.endsWith('/templates/backend/stop')
      ? { ok: true, slug: 'heimiao', stopped, allowed: true, declared: true, resident: true }
      : { ok: true, templates: [backendProject({ loaded: !stopped })], candidates: [] };
    return Promise.resolve({ json: () => Promise.resolve(payload) });
  };
  try {
    const result = await __internals.stopBackend('heimiao');
    assert.ok(calls[0].url.endsWith('/templates/backend/stop'), 'the stop route is the one that is called');
    assert.deepEqual(calls[0].body, { slug: 'heimiao' }, 'and it carries the project id and nothing else');
    assert.equal(result.ok, true);
    assert.equal(result.stopped, true, 'the answer says a process really ended');
    // A stop that worked says nothing: the row disappearing is the whole answer. Only the two cases
    // where nothing visibly happened — nothing was running, or the stop failed — speak up.
    assert.equal(result.message, '', 'a successful stop needs no message');
    assert.ok(calls.some((call) => call.url.endsWith('/templates')), 'the catalogue is re-read, so the row agrees with the message');

    // A backend that was already gone is not a failure, and is not reported as one.
    stopped = false;
    const idle = await __internals.stopBackend('heimiao');
    assert.equal(idle.ok, true, 'nothing to stop is not an error');
    assert.match(idle.message, /not running/u, 'and it says so instead of claiming a stop');
  } finally {
    globalThis.fetch = realFetch;
    state.templates = saved;
  }
});

// ------------------------------------------------- the collapse must not destroy

/** The document element of one frame: `display: none` while collapsed, never absent. */
const bodyOf = (elements, uiId) => elements.find((element) => element.props?.['data-htmlui-body'] === uiId);

test('collapsing a docked interface hides its document and never removes it from the tree', () => {
  // The regression this guards: collapsing used to return the control row *instead of* the body,
  // so React unmounted the frame, the browser destroyed the document, and expanding reloaded a
  // blank interface — typed input and all runtime state gone. The assertion has to be about the
  // element still being *rendered*: a test that only checked the copy would pass on the broken
  // build, because the collapsed control row looks exactly the same.
  resetStore();
  const record = recordFor('dock-right');
  const open = render(__internals.HtmlUiFrame, { record, theme: 'light', variant: 'dock', collapsed: false, onToggleCollapse: () => {}, onDismiss: () => {} });
  const openBody = bodyOf(open.elements, record.uiId);
  assert.ok(openBody !== undefined, 'an expanded dock renders its document');
  assert.equal(openBody.props.style.display, 'flex', 'and shows it');

  const collapsed = render(__internals.HtmlUiFrame, { record, theme: 'light', variant: 'dock', collapsed: true, onToggleCollapse: () => {}, onDismiss: () => {} });
  const collapsedBody = bodyOf(collapsed.elements, record.uiId);
  assert.ok(collapsedBody !== undefined, 'a collapsed dock STILL renders its document element');
  assert.equal(collapsedBody.props.style.display, 'none', 'hidden by style, not by removal');
  assert.equal(collapsedBody.props.style.flex, '0 0 auto', 'and it takes no height from the conversation');
  assert.match(collapsed.text, /Preparing interface/u, 'the frame itself is still mounted inside it');
  // The controls stay reachable: the reader must be able to expand it again.
  assert.match(collapsed.text, /▸/u, 'the expand control is on the collapsed row');
  resetStore();
});

test('the right column collapses its children in place, so their documents survive', () => {
  // The same loss, reached the way a reader reaches it: the ▾ on the surface inside the column.
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-c0100001', sessionId: 'session-1', title: '右栏', placement: 'dock-right', revision: 1, bytes: 5 }, undefined),
  ]);
  const pane = (collapsed) => {
    if (collapsed) state.collapsed.set('ui-c0100001', true);
    else state.collapsed.delete('ui-c0100001');
    return render(__internals.HtmlUiRightPane, { sessionId: 'session-1' });
  };
  const open = pane(false);
  assert.ok(bodyOf(open.elements, 'ui-c0100001') !== undefined, 'the column renders the interface');
  const collapsed = pane(true);
  const body = bodyOf(collapsed.elements, 'ui-c0100001');
  assert.ok(body !== undefined, 'a collapsed child of the column is still rendered');
  assert.equal(body.props.style.display, 'none', 'and is only hidden');
  assert.match(collapsed.text, /Preparing interface/u, 'so its document was never unmounted');
  resetStore();
});

// ---------------------------------------------------- the close buttons must ask

test('every close control that destroys an interface asks first, and acts on the second press', () => {
  withChinese(() => {
    // All three forms end in the same place: `dismissRecord` retires the record locally and tells
    // the host to drop it, destroying the document. So all three ask, in the manager's own words
    // and with the manager's own two-step — a first press arms, a second press acts.
    const confirmLabel = '确认关闭？界面会被销毁且无法恢复';

    // dock-right (the right column). The ✕ is a glyph button; the confirmation replaces its label.
    resetStore();
    let dockDismissed = [];
    const dockProps = {
      record: recordFor('dock-right'),
      theme: 'light',
      variant: 'dock',
      collapsed: false,
      onToggleCollapse: () => {},
      onDismiss: (uiId) => dockDismissed.push(uiId),
    };
    const dock = renderStateful(__internals.HtmlUiFrame, dockProps);
    assert.ok(dock.text.includes('✕'), 'the close starts as a plain ✕');
    dock.press('✕');
    assert.ok(dock.text.includes(confirmLabel), 'the first press turns the ✕ into the question');
    assert.deepEqual(dockDismissed, [], 'and destroys nothing');
    dock.press(confirmLabel);
    assert.deepEqual(dockDismissed, ['ui-1a2b3c4d'], 'the second press is what closes it');

    // float. It carries a minimize as well, which is *not* confirmed: putting a window away is
    // recoverable (the record stays, the document stays), so asking there would be friction.
    resetStore();
    let floatDismissed = [];
    const floatProps = {
      record: recordFor('float'),
      theme: 'light',
      variant: 'float',
      onMinimize: () => {},
      onDismiss: (uiId) => floatDismissed.push(uiId),
    };
    const float = renderStateful(__internals.HtmlUiFrame, floatProps);
    float.press('✕');
    assert.ok(float.text.includes(confirmLabel), 'a float asks too');
    assert.deepEqual(floatDismissed, [], 'and closes nothing on the first press');
    float.press(confirmLabel);
    assert.deepEqual(floatDismissed, ['ui-1a2b3c4d'], 'and closes on the second');

    // fullscreen. Its minimize is the safe way out — it only hides the layer — so it is offered
    // first and is not confirmed, which is what keeps the confirmation meaningful. It is the
    // float's own minimize, glyph and words and all, so the safe control is the one a reader
    // already knows from a floating window.
    resetStore();
    const fsLeaves = [];
    const fsDismissed = [];
    const chrome = renderStateful(__internals.HtmlUiFullscreenChrome, {
      record: recordFor('fullscreen'),
      onLeave: () => fsLeaves.push('left'),
      onDismiss: () => fsDismissed.push('dismissed'),
    });
    chrome.press('—');
    assert.deepEqual(fsLeaves, ['left'], 'leaving the layer acts at once');
    assert.deepEqual(fsDismissed, [], 'and is not what closes the interface');
    chrome.press('✕');
    assert.deepEqual(fsDismissed, [], 'the fullscreen close asks as well');
    assert.ok(chrome.text.includes(confirmLabel), 'with the same words as the other two');
    chrome.press(confirmLabel);
    assert.deepEqual(fsDismissed, ['dismissed'], 'and only the second press destroys it');
    resetStore();
  });
});

// ------------------------------------------------ the manager's two groups

test('the manager splits cross-session processes from this session’s interfaces, with no row in both', () => {
  resetStore();
  resetCreate();
  // Two projects whose process is loaded, and one that declares a backend but is not running.
  const other = { slug: 'other', name: '别的', description: '', bytes: 1, backend: { declared: true, allowed: true, resident: true, loaded: true } };
  const idle = { slug: 'idle', name: '闲着', description: '', bytes: 1, backend: { declared: true, allowed: true, resident: false, loaded: false } };
  setCatalogue([backendProject(), other, idle]);
  resetStore([
    // This session's own interface of heimiao: the project has a live process *and* an interface
    // here, and it must still be listed exactly once.
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-g1000001', sessionId: 'session-1', title: '看板', placement: 'float', template: 'heimiao', revision: 1, bytes: 5 }, undefined),
    // A plain front-end page: no project, no process, strictly this session's.
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-g2000001', sessionId: 'session-1', title: '纯页面', placement: 'float', revision: 1, bytes: 5 }, undefined),
  ]);

  const groups = __internals.managerGroupsFor('session-1');
  // The two live processes are the cross-session group — heimiao included, even though this session
  // has its interface open: what that row stands for is a process in the host, which is the
  // stronger fact and the one the section's own explanation is about.
  assert.deepEqual(groups.cross.map((row) => row.key), ['heimiao', 'other'], 'every loaded process is a cross-session program, interfaces or not');
  assert.deepEqual(groups.local.map((row) => row.key), ['ui:ui-g2000001'], 'and this session’s own interfaces are the plain pages');
  assert.equal(groups.interfaces, 1, 'which is what the interface count counts');
  // The invariant, stated directly: no project key is in both groups, and the groups together are
  // exactly the rows the header counts.
  const overlap = groups.cross.filter((row) => groups.local.some((entry) => entry.key === row.key));
  assert.deepEqual(overlap, [], 'no project appears in both groups');
  assert.deepEqual(
    [...groups.cross, ...groups.local].map((row) => row.key).sort(),
    groups.rows.map((row) => row.key).sort(),
    'and the two groups are the whole list, not a filtered view of it',
  );
  // The idle project is neither: it is declared, nothing is loaded, and this session never opened
  // it, so it is somebody else's process and the manager has no row to offer.
  assert.ok(!groups.rows.some((row) => row.key === 'idle'), 'a declared backend that is not loaded is not a row');

  withChinese(() => {
    const local = render(__internals.HtmlUiManager, { sessionId: 'session-1' });
    const cross = render(__internals.HtmlUiManager, { sessionId: 'session-1', tab: 'cross' });
    // The two cards are the groups, and they carry their counts.
    assert.ok(local.text.includes('本会话的界面 (1)'), 'the session card is named and counted');
    assert.ok(cross.text.includes('带后台 (2)'), 'the backend card is, too');
    assert.ok(local.text.includes('纯前端程序(内容不会跨会话)'), 'the session card says what belongs there');
    assert.ok(cross.text.includes('带后台的跨会话程序会显示在此'), 'and the backend card says what it is for');
    // A card is a tab: heimiao is drawn once, under the backend card, even though this session
    // has its interface open — what that row stands for is a process in the host.
    assert.equal(
      cross.elements.filter((element) => typeof element.props?.['data-program-row'] === 'string').length,
      2,
      'one row per live process',
    );
    assert.equal(buttonsLabelled(cross, '关闭').length, 2, 'and one pill per row');
    assert.ok(local.text.includes('纯页面'), 'the plain page is on the session card');
    assert.ok(!local.text.includes('看板'), 'and the process rows are not');
  });

  // A session with nothing of its own still shows the backend card and says why the other one is
  // empty, instead of leaving the reader to guess whether the page is broken.
  withChinese(() => {
    const other = render(__internals.HtmlUiManager, { sessionId: 'session-2', tab: 'local' });
    assert.ok(other.text.includes('本会话没有开着的界面'), 'the empty session card says so');
    assert.ok(other.text.includes('带后台 (2)'), 'while the backend card counts the live processes');
    assert.equal(render(__internals.HtmlUiManager, { sessionId: 'session-2', tab: 'cross' }).elements.filter((element) => typeof element.props?.['data-program-row'] === 'string').length, 2, 'and its tab lists them');
  });

  // When the process is gone there is nothing cross-session left, so that heading goes with it.
  setCatalogue([{ slug: 'other', name: '别的', description: '', bytes: 1, backend: { declared: true, allowed: true, resident: false, loaded: false } }]);
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-g3000001', sessionId: 'session-1', title: '纯页面', placement: 'float', revision: 1, bytes: 5 }, undefined),
  ]);
  assert.deepEqual(__internals.managerGroupsFor('session-1').cross, [], 'nothing loaded, nothing cross-session');
  withChinese(() => {
    const only = render(__internals.HtmlUiManager, { sessionId: 'session-1' }).text;
    assert.ok(only.includes('本会话的界面 (1)'), 'the session card still counts its program');
    assert.ok(only.includes('带后台 (0)'), 'and the backend card counts none');
    assert.ok(render(__internals.HtmlUiManager, { sessionId: 'session-1', tab: 'cross' }).text.includes('没有跨会话的后台程序'), 'its tab says there is nothing there');
  });
  resetStore();
  state.templates.items = [];
  resetCreate();
});

test('a program with a backend sits under 带后台 from its first frame', () => {
  // A webapp the reader just created may take a moment to report its process as loaded, and the
  // card it belongs under used to wait for that reading: the new program showed up under
  // 本会话的界面 — while its own row already said 带后台 — until the catalogue caught up, and
  // switching tabs at the wrong moment looked like the cure. The card's own words are the rule:
  // 本会话的界面 is 纯前端程序, and everything that declares a backend is a 带后台 program.
  setCatalogue([backendProject({ loaded: false, resident: false })]);
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-gr000001', sessionId: 'session-1', title: '看板', placement: 'float', template: 'heimiao', revision: 1, bytes: 5 }, undefined),
  ]);
  assert.deepEqual(
    __internals.managerGroupsFor('session-1').cross.map((row) => row.key),
    ['heimiao'],
    'a declared backend is a 带后台 program before its process reports loaded',
  );
  assert.deepEqual(__internals.managerGroupsFor('session-1').local, [], 'and it is not counted as a plain page');
  // When the reading catches up the row does not move: the group is a property of the program.
  setCatalogue([backendProject({ loaded: true })]);
  assert.deepEqual(
    __internals.managerGroupsFor('session-1').cross.map((row) => row.key),
    ['heimiao'],
    'the group does not change when the process starts reporting',
  );
  resetStore();
  state.templates.items = [];
});

// ------------------------------------------- a closed panel is not a closed program

test('the row a close leaves behind ends when the host says the process is gone', () => {
  // The bookmark exists for one window: the seconds between closing a running program's panel and
  // the catalogue saying its process is still up. Once a reading *asked for after the close* says
  // the process is gone, the row is a claim about nothing — and leaving it there made a stopped
  // program look like a running one until the page was reloaded.
  setCatalogue([backendProject({ loaded: false, resident: false })]);
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-gone0001', sessionId: 'session-1', title: '看板', placement: 'float', template: 'heimiao', revision: 1, bytes: 5 }, undefined),
  ]);
  __internals.dismissRecord('ui-gone0001');
  assert.deepEqual(__internals.managerRowsFor('session-1').map((row) => row.key), ['heimiao'], 'the close leaves a row');

  const closedAt = __internals.state.dismissedSince.get('heimiao');
  assert.equal(typeof closedAt, 'number', 'the close is stamped');
  // An answer asked for *before* the close cannot judge it: that is the stale reading this whole
  // bookmark exists to survive.
  __internals.settleDismissedTemplates(closedAt - 1);
  assert.deepEqual(__internals.managerRowsFor('session-1').map((row) => row.key), ['heimiao'], 'a stale reading leaves it alone');

  // Still loaded when the host is asked: the row is the truth, and stays.
  setCatalogue([backendProject({ loaded: true })]);
  __internals.settleDismissedTemplates(closedAt + 1);
  assert.deepEqual(__internals.managerRowsFor('session-1').map((row) => row.key), ['heimiao'], 'a running process keeps its row');

  // The process stops (idle, or stopped elsewhere): the next reading retires the row.
  setCatalogue([backendProject({ loaded: false, resident: false })]);
  __internals.settleDismissedTemplates(closedAt + 2);
  assert.deepEqual(__internals.managerRowsFor('session-1'), [], 'a stopped process takes its row with it');
  assert.equal(__internals.state.dismissedTemplates.has('heimiao'), false, 'and the bookmark is over');
  resetStore();
  state.templates.items = [];
});

test('a backend program keeps its row after its own interface is closed', () => {
  // Closing the panel is not ending the program: the process is still up, and its row is the only
  // place that can end it or start the interface again. The row used to survive only because the
  // host happened to report the process as loaded — a reading up to five seconds old — so a
  // program whose interface was just closed could be missing from the manager for that long.
  setCatalogue([backendProject({ loaded: false, resident: false }), { slug: 'calm', name: '平静', description: '', bytes: 1 }]);
  resetStore([
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-keep0001', sessionId: 'session-1', title: '看板', placement: 'float', template: 'heimiao', revision: 1, bytes: 5 }, undefined),
    __internals.recordFromMeta({ htmlui: true, op: 'render', uiId: 'ui-keep0002', sessionId: 'session-1', title: '平静', placement: 'float', template: 'calm', revision: 1, bytes: 5 }, undefined),
  ]);
  assert.deepEqual(
    __internals.managerRowsFor('session-1').map((row) => row.key).sort(),
    ['calm', 'heimiao'],
    'both programs start with a row',
  );
  __internals.dismissRecord('ui-keep0001');
  __internals.dismissRecord('ui-keep0002');
  const rows = __internals.managerRowsFor('session-1');
  assert.deepEqual(rows.map((row) => row.key), ['heimiao'], 'the backend program keeps a row with no interface');
  assert.equal(rows[0].records.length, 0, 'which is a process row');
  resetStore();
  state.templates.items = [];
});

// ------------------------------------------- the restart path reveals what it rendered

test('restarting a project into the right column opens the column, exactly as the create dialog does', async () => {
  // The bug this guards: 重启UI界面 rendered the project and stopped there. A `dock-right` record is
  // drawn where the right column *would* be — and that column stays collapsed until somebody opens
  // its tab — so the interface really existed and really was invisible, which reads as "nothing
  // happened" (and only pressing some other control brought the column up). The reveal is one
  // function now, `applyTemplateInto` → `revealDockRight`, used by every path that renders into a
  // session; this asserts the call the restart path was missing, and its timing.
  const realFetch = globalThis.fetch;
  const calls = [];
  resetStore();
  resetCreate();
  setCatalogue([backendProject()]);
  state.rightPane.available = true;
  // The column's own controller, as the host provides it: `openTab(kind, options)` is the call
  // that brings the column up, recorded here so the assertion is about the call, not a flag.
  state.rightPane.controller = { openTab: (kind, options) => calls.push({ kind, params: options?.params }) };
  globalThis.fetch = () =>
    Promise.resolve({
      json: () =>
        Promise.resolve({
          ok: true,
          ui: { uiId: 'ui-restart1', sessionId: 'session-1', title: '看板', placement: 'dock-right', template: 'heimiao', revision: 1, bytes: 5, createdAt: Date.now() },
        }),
    });
  const statuses = [];
  try {
    const row = __internals.managerRowsFor('session-1')[0];
    assert.ok(row !== undefined, 'the project whose process is loaded has a row');
    const menu = render(__internals.HtmlUiManagerRow, {
      row,
      sessionId: 'session-1',
      onStatus: (text) => statuses.push(text),
      menuOpen: true,
      props: {},
    });
    const chooseRight = buttonsLabelled(menu, 'Right column')[0];
    assert.ok(chooseRight !== undefined, 'the window menu offers the right column');
    chooseRight.props.onClick();
    // The render waits 120ms for the host to tear the old records down, so the assertion waits
    // for the step the live page waits for rather than for an arbitrary moment.
    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.ok(calls.length >= 1, 'the restart asks the column to open its tab');
    assert.equal(calls[0].kind, __internals.TAB_KIND, 'through the column tab kind, not some other tab');
    assert.equal(calls[0].params.uiId, 'ui-restart1', 'naming the record the render just published');
    assert.ok(__internals.state.rightPane.opened.has('ui-restart1'), 'and the record is remembered as opened');
    assert.deepEqual(statuses, ['Interface restored.'], 'while the row still reports the render it made');
    // The reveal is repeated, because the tab type registers asynchronously and the first ask can
    // arrive before the column knows it: the create dialog has always re-asked, and a restart that
    // only asked once would be the same bug on a cold column.
    await new Promise((resolve) => setTimeout(resolve, 520));
    assert.ok(calls.length >= 3, `the re-asks are part of the same reveal (${calls.length} calls so far)`);
    assert.ok(
      calls.every((call) => call.params.uiId === 'ui-restart1'),
      'and every one of them names the same record, never the surface it replaced',
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  resetStore();
  resetCreate();
  state.templates.items = [];
});

// ------------------------------------------------ one set of window controls, everywhere

test('the fullscreen bar wears the float’s window controls, not a pair of its own', () => {
  // The regression this guards: the fullscreen layer spelled its own two controls out — a
  // worded dismiss and a labelled 「关闭」— so the same two acts wore a different shape from the
  // float's '—' and '✕', and the safe way out of a fullscreen surface did not look like the safe
  // way out of a window. Style is asserted by *identity*, not by copy: the same style constants
  // and the same glyphs are what make them the same control, and a copy assertion would pass on
  // two lookalikes that drift apart again tomorrow.
  //
  // The *shape* of the row is asserted just as hard, in the other direction: the two controls are
  // written into the chrome row itself, so the fullscreen bar must contain no wrapper node of its
  // own. Rendering them through one shared component once made the layer draw through a `display:
  // contents` div it never had, and the layer stopped covering the frame — the look is what should
  // be shared, never the tree.
  resetStore();
  const buttonsOf = (tree) => tree.elements.filter((element) => element.type === 'button');
  const lastButton = (tree) => buttonsOf(tree).slice(-1)[0];

  const float = render(__internals.HtmlUiFrame, {
    record: recordFor('float'),
    theme: 'light',
    variant: 'float',
    onMinimize: () => {},
    onDismiss: () => {},
  });
  const chrome = render(__internals.HtmlUiFullscreenChrome, { record: recordFor('fullscreen'), onLeave: () => {}, onDismiss: () => {} });
  assert.equal(buttonsOf(float).length, 2, 'the float draws exactly its minimize and its close');
  assert.equal(buttonsOf(chrome).length, 2, 'and so does the fullscreen bar — the same two buttons');

  const [floatMin, floatClose] = buttonsOf(float);
  const [fsMin, fsClose] = buttonsOf(chrome);
  assert.equal(fsMin.props.style, floatMin.props.style, 'the minimize wears the float’s style object, not an equal one');
  assert.equal(fsClose.props.style, floatClose.props.style, 'and so does the close');
  assert.equal(fsMin.children[0], floatMin.children[0], 'the fullscreen minimize is the float’s glyph');
  assert.equal(floatMin.children[0], '—', 'which is the minimize glyph');
  assert.equal(fsClose.children[0], floatClose.children[0], 'the fullscreen close is the float’s glyph');
  assert.equal(floatClose.children[0], '✕', 'which is the close glyph');
  // The words travel with the control: 最小化 就是 最小化, 关闭 就是 关闭 — on both surfaces.
  assert.equal(fsMin.props.title, 'Minimize', 'minimizing is called what it is');
  assert.equal(floatMin.props.title, 'Minimize', 'on the float too');
  assert.equal(fsMin.props['aria-label'], 'Minimize', 'and the glyph button says so to assistive technology');
  assert.equal(fsClose.props.title, 'Close', 'closing is called what it is');
  assert.equal(floatClose.props.title, 'Close', 'on the float too');
  // The bar itself is the row it always was: one title span and then the two buttons, with no
  // node between them and the row. `walk` is a pre-order flattening, so the parent is read by
  // walking the children back: a wrapper — the `display: contents` div this used to grow — would
  // show up here as the buttons' parent instead of the chrome row.
  const parentOf = (element) => {
    for (const candidate of chrome.elements) {
      if ((candidate.children ?? []).includes(element)) return candidate;
    }
    return undefined;
  };
  const chromeRow = parentOf(fsMin);
  assert.equal(chromeRow, parentOf(fsClose), 'both controls hang off the one row');
  assert.equal(chromeRow.type, 'div', 'which is the chrome row div');
  assert.equal(chromeRow.props.style.minHeight, '36px', 'the fullscreen bar’s own row, not some wrapper');
  assert.deepEqual(
    (chromeRow.children ?? []).map((child) => child.type),
    ['span', 'button', 'button'],
    'a title and the two controls — exactly the tree 40d6c75 had',
  );
  assert.equal(
    chrome.elements.filter((element) => element.props !== undefined && element.props.style !== undefined && element.props.style.display === 'contents').length,
    0,
    'nothing in the fullscreen bar is routed through a `display: contents` wrapper',
  );
  // The semantics did not move with the looks: minimizing is still the unconfirmed safe way out,
  // and closing still asks.
  const floatLeaves = [];
  const chromeLeaves = [];
  const armingFloat = renderStateful(__internals.HtmlUiFrame, {
    record: recordFor('float'),
    theme: 'light',
    variant: 'float',
    onMinimize: (uiId) => floatLeaves.push(uiId),
    onDismiss: () => {},
  });
  armingFloat.press('—');
  assert.deepEqual(floatLeaves, ['ui-1a2b3c4d'], 'a float minimize acts at once, with no question');
  const armingChrome = renderStateful(__internals.HtmlUiFullscreenChrome, {
    record: recordFor('fullscreen'),
    onLeave: () => chromeLeaves.push('left'),
    onDismiss: () => {},
  });
  armingChrome.press('—');
  assert.deepEqual(chromeLeaves, ['left'], 'and so does the fullscreen one');
  // The two-step close, from either surface: the same armed style and the same announcement.
  const armedFloat = renderStateful(__internals.HtmlUiFrame, {
    record: recordFor('float'),
    theme: 'light',
    variant: 'float',
    onMinimize: () => {},
    onDismiss: () => {},
  });
  armedFloat.press('✕');
  const armedChrome = renderStateful(__internals.HtmlUiFullscreenChrome, { record: recordFor('fullscreen'), onLeave: () => {}, onDismiss: () => {} });
  armedChrome.press('✕');
  assert.equal(
    lastButton(armedChrome).props.style,
    lastButton(armedFloat).props.style,
    'the confirmation wears the identical style object on both',
  );
  assert.equal(lastButton(armedChrome).props['aria-live'], 'assertive', 'a fullscreen confirmation announces itself');
  assert.equal(lastButton(armedFloat).props['aria-live'], 'assertive', 'exactly as a float’s does');
  resetStore();
});
