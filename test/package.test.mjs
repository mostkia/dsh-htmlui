/**
 * Package integrity tests for @mostkia/dsh-htmlui.
 *
 * These are the checks that decide whether this repository can be published and
 * installed as it stands: the manifest the loader and the marketplace read, the
 * files the package promises, the version stated in four places, and the absence
 * of machine-specific strings. All of it is offline and machine independent, and
 * CI runs it, so a packaging regression fails before a release rather than after.
 *
 * Run: node test/package.test.mjs
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const read = (rel) => readFileSync(join(root, rel), 'utf8');

/** Every text file in the repository, excluding generated and vcs directories. */
function repositoryFiles(directory = root, found = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'cache' || entry.name === 'tmp') continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      repositoryFiles(path, found);
      continue;
    }
    if (/\.(?:png|jpe?g|webp|ico|woff2?)$/iu.test(entry.name)) continue;
    found.push(relative(root, path).replace(/\\/gu, '/'));
  }
  return found;
}

test('the manifest declares what the loader and the marketplace require', () => {
  assert.equal(pkg.name, '@mostkia/dsh-htmlui');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.main, 'index.js');
  assert.equal(pkg.dsh.client.platform, 'web');
  // The submission gate rejects a package that only declares dsh.client.
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.ok(existsSync(join(root, 'cordis.patch.yml')));
  assert.ok(pkg.meta.title.length > 0, 'the plugin card needs a title');
  assert.ok(pkg.meta.description.length > 0, 'the plugin card needs a description');
  assert.equal(pkg.license, 'MIT');
  assert.ok(existsSync(join(root, 'LICENSE')));
});

test('the bundle patch mounts this exact package', () => {
  const patch = read('cordis.patch.yml');
  assert.match(patch, /^- insert:$/mu);
  assert.ok(patch.includes(`name: '${pkg.name}'`), 'the patch row must name the package');
});

test('the compatibility floor is the DSH 0.3.0-rc.2 line', () => {
  // 0.1.8 deliberately stops claiming the older DSH lines; 0.1.7 remains the
  // last release for those. The running version is a pre-release, so the exact
  // named lower bound matters: "^0.3.0" would refuse 0.3.0-rc.2.
  assert.equal(pkg.engines?.dsh, '^0.3.0-rc.2');
  for (const [name, range] of Object.entries(pkg.peerDependencies)) {
    if (!name.startsWith('@deepseek-ai/dsh-')) continue;
    assert.equal(range, pkg.engines.dsh, `${name} must mirror the supported DSH line, got ${range}`);
    assert.ok(pkg.peerDependenciesMeta?.[name]?.optional === true, `${name} should stay optional so a slim deployment still installs`);
  }
  assert.ok(pkg.peerDependencies.react.includes('19'), 'the React peer must accept the current client runtime');
  // Every package the code registers into or reads a service from is declared, so
  // a reviewer can see the dependency instead of finding it in the source.
  for (const name of ['dsh-client-ui-sidebar-right', 'dsh-client-ui-tool', 'dsh-host-webserver', 'dsh-tools']) {
    assert.ok(`@deepseek-ai/${name}` in pkg.peerDependencies, `@deepseek-ai/${name} must be declared as a peer`);
  }
});

test('locale metadata uses the current meta wrapper', () => {
  for (const language of ['en', 'zh']) {
    const value = JSON.parse(read(`locale/${language}.json`));
    assert.equal(typeof value.meta?.title, 'string', `${language}: meta.title must be a string`);
    assert.ok(value.meta.title.length > 0, `${language}: meta.title must not be empty`);
    assert.equal(typeof value.meta?.description, 'string', `${language}: meta.description must be a string`);
    assert.ok(value.meta.description.length > 0, `${language}: meta.description must not be empty`);
    assert.ok(!('title' in value) && !('description' in value), `${language}: the retired top-level shape must stay gone`);
  }
});

test('every file the package promises exists', () => {
  for (const entry of pkg.files) {
    if (entry.includes('*')) {
      const [directory, pattern] = entry.split('/');
      const suffix = pattern.replace('*', '');
      const matches = readdirSync(join(root, directory)).filter((name) => name.endsWith(suffix));
      assert.ok(matches.length > 0, `"${entry}" matches nothing`);
      continue;
    }
    assert.ok(existsSync(join(root, entry)), `"${entry}" is promised by "files" but missing`);
  }
  assert.ok(!pkg.files.includes('test'), 'tests stay out of the published tarball');
  assert.ok(pkg.files.includes('CHANGELOG.md'));
});

test('the entries the loader resolves on its own exist', () => {
  assert.ok(existsSync(join(root, pkg.exports['./client'])), 'a missing client export is a dead plugin');
  assert.ok(existsSync(join(root, pkg.exports['.'])), 'the host entry must exist');
  assert.ok(existsSync(join(root, 'assets/bridge.js')), 'the served bridge must ship');
  assert.ok(existsSync(join(root, 'SKILL.md')), 'the model-facing reference must ship');
  const icon = join(root, pkg.icon);
  assert.ok(existsSync(icon), 'the icon must exist');
  assert.ok(statSync(icon).size <= 256 * 1024, 'the manifest caps icons at 256 KiB');
  assert.match(read(pkg.icon), /^<svg/u);
});

test('every surface that must clear the shell is placed and indexed the same way', () => {
  // The bug this closes, twice: a surface's z-index inside the shell's overlay layer is a place
  // among siblings, and it means nothing once the surface is drawn at the document root. On a phone
  // the shell's own header is above that layer (z-index 30), so a fullscreen interface left at 5
  // had its close button underneath the top bar, and a floating window left at 2 could not be
  // dragged over it. Both now go through the same two helpers and the same table, so the next
  // surface cannot repeat it by forgetting one half.
  const source = read('client.js');
  assert.match(source, /const SURFACE_Z = \{/u);
  assert.match(source, /function surfaceZ\(kind, pageLevel, stack\)/u);
  assert.match(source, /function placeSurface\(node, pageLevel\)/u);
  // The default has to be "at the document root": a forgotten argument is how the create sheet went
  // back under the overlay layer during exactly this refactor.
  assert.ok(source.includes('return pageLevel === false ? node : portalToBody(node);'), 'only an explicit false keeps a surface in its seat');
  assert.match(source, /const pageLevel = narrowViewport\(\) === true;/u);
  for (const kind of ['float', 'fullscreen']) {
    assert.ok(source.includes(`surfaceZ('${kind}'`), `${kind} takes its index from the table`);
    assert.ok(source.includes(`placeSurface(${kind === 'float' ? 'floatWindow' : 'fullscreenLayer'}, pageLevel)`), `${kind} is placed by the same helper`);
  }
  // The order the numbers encode: a window clears the chrome, a fullscreen interface covers a
  // window, a dialog covers both.
  const table = source.slice(source.indexOf('const SURFACE_Z = {'));
  const page = (kind) => Number(new RegExp(`${kind}: \\{ (?:inline: \\d+, )?page: (\\d+) \\}`, 'u').exec(table)?.[1]);
  const floatPage = page('float');
  const fullPage = page('fullscreen');
  const sheetPage = page('sheet');
  assert.ok(Number.isFinite(floatPage) && Number.isFinite(fullPage) && Number.isFinite(sheetPage), 'all three are stated');
  assert.ok(floatPage > 30, 'a window clears the shell\'s mobile header');
  assert.ok(floatPage < fullPage, 'a fullscreen interface covers a window');
  assert.ok(fullPage <= sheetPage, 'a dialog covers both');
});
test('the browser half imports only what the shell runtime already carries', () => {
  const required = [...read('client.js').matchAll(/require\((['"])([^'"]+)\1\)/gu)].map((match) => match[2]);
  // `react` and `react-dom` are both resolved by the shell's own client runtime — the first-party
  // client packages import them the same way. `react-dom` is used for one thing: a modal has to be
  // drawn at the document root, because the shell's overlay layer sits below its own mobile chrome.
  // Anything else would need a `dsh.client.external` entry and a package that provides it.
  assert.deepEqual([...new Set(required)].sort(), ['react', 'react-dom'], 'a third runtime import would need dsh.client.external');
});

test('the host half carries no runtime harness import', () => {
  const imports = [...read('index.js').matchAll(/^import .*?from '([^']+)';$/gmu)].map((match) => match[1]);
  for (const specifier of imports) {
    assert.ok(specifier.startsWith('node:'), `the host half must not import ${specifier} at runtime`);
  }
});

test('the version is stated the same way everywhere it is stated', () => {
  assert.match(read('index.js'), new RegExp(`PLUGIN_VERSION = '${pkg.version}'`, 'u'));
  // The client states it through its own constant, which the activation line and the create
  // dialog both read — so the two can never drift apart, and this is what holds the constant to
  // the manifest.
  assert.match(read('client.js'), new RegExp(`const CLIENT_VERSION = '${pkg.version.replace(/\./gu, '\\.')}'`, 'u'));
  assert.match(read('client.js'), /client active \(\$\{CLIENT_VERSION\}\)/u);
  const headings = [...read('CHANGELOG.md').matchAll(/^## (\d+\.\d+\.\d+)/gmu)].map((match) => match[1]);
  assert.equal(headings[0], pkg.version, 'the newest changelog heading must be the packaged version');
});

test('nothing retires interfaces except an explicit click', () => {
  // A guard with a scar behind it: an earlier revision retired a session's dock-right
  // interfaces when their body unmounted and did not remount within 500 ms. Switching
  // sessions unmounts that body, the next session's column can mount later than the
  // delay, and the interfaces were deleted host-side — reloads could not bring them
  // back. "Not on screen right now" is not "closed", and only a click can tell them
  // apart, so neither the state it used nor a timer reaching dismissRecord comes back.
  const client = read('client.js');
  assert.ok(!client.includes('rightPaneBody'), 'the unmount-based retirement must not return');
  assert.ok(!/setTimeout\([\s\S]{0,240}dismissRecord/u.test(client), 'no timer may retire an interface on its own');
});

test('the model-facing reference keeps its frontmatter', () => {
  const skill = read('SKILL.md');
  assert.match(skill, /^---\nname: dsh-htmlui\n/u);
  assert.match(skill, /\ndescription: \S/u);
  assert.match(skill, /\nwhenToUse: \S/u);
});

test('the marketplace entry is ready to copy', () => {
  const entry = read('docs/awesome-dsh-plugin.yml');
  assert.match(entry, /^url: https:\/\/github\.com\/mostkia\/dsh-htmlui$/mu);
  assert.match(entry, /^name: mostkia\/dsh-htmlui$/mu);
  assert.match(entry, /^category: ui$/mu);
  const english = /^ {2}en: (.+)$/mu.exec(entry);
  assert.ok(english !== null, 'description.en is required');
  const description = english[1].trim();
  assert.ok(description.endsWith('.'), 'description.en must end with a period');
  assert.ok(!description.includes(': '), 'a description containing ": " must be quoted in YAML');
  // The install command the marketplace prints must be the one the README shows, and that must be
  // a command that works today: the package is not on the npm registry yet, so it is the repository
  // spec, not the bare package name.
  const install = `dsh plugin --profile web add github:mostkia/dsh-htmlui`;
  assert.ok(read('README.md').includes(install));
  assert.ok(read('README.zh.md').includes(install));
  assert.ok(read('docs/marketplace-pr.md').includes(install), 'the marketplace body must print the same install');
  assert.ok(!read('README.md').includes(`--profile web add ${pkg.name}`), 'the unpublished npm name must not be advertised');
  assert.ok(!read('README.zh.md').includes(`--profile web add ${pkg.name}`));
});

test('no tracked text file carries a machine-specific path or an address', () => {
  // Built from strings so that this rule can never match its own source.
  const rules = [
    { name: 'absolute windows path', pattern: new RegExp('(?:^|[^A-Za-z])[A-Za-z]:[\\\\/]', 'u') },
    { name: 'user home path', pattern: new RegExp('/(?:Users|home)/[A-Za-z0-9._-]+/', 'u') },
    { name: 'email address', pattern: new RegExp('[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}', 'u') },
  ];
  const offenders = [];
  for (const file of repositoryFiles()) {
    let source;
    try {
      source = readFileSync(join(root, file), 'utf8');
    } catch {
      continue;
    }
    for (const rule of rules) {
      for (const line of source.split('\n')) {
        if (rule.pattern.test(line)) offenders.push(`${file} [${rule.name}]: ${line.trim().slice(0, 100)}`);
      }
    }
  }
  assert.deepEqual(offenders, [], 'a published repository must not carry machine-specific strings');
});

test('every text file is valid UTF-8 without replacement characters', () => {
  const bad = [];
  for (const file of repositoryFiles()) {
    const bytes = readFileSync(join(root, file));
    const text = bytes.toString('utf8');
    if (text.includes('\uFFFD')) bad.push(file);
  }
  assert.deepEqual(bad, []);
});
