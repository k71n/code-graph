import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

const p = await analyze(new URL('./fixture', import.meta.url).pathname);
const { syms, files } = p.graph;
// "file:name", with the line when a name repeats
const id = (file, name, nth = 0) => {
  const hits = syms.map((s, i) => [s, i]).filter(([s]) => files[s.f].p === file && s.n === name).sort((a, b) => a[0].s - b[0].s);
  assert.ok(hits[nth], `no symbol ${file}:${name}#${nth}`);
  return hits[nth][1];
};
const edge = async (from, to) => (await p.query(from)).callees.find((c) => c[0] === to);
test.after(() => p.close());

test('direct call is certain', async () => assert.equal((await edge(id('controller.ts', 'handle'), id('service.ts', 'list')))[3], ''));
test('interface call reaches the implementation', async () => assert.equal((await edge(id('service.ts', 'list'), id('repo.ts', 'find', 1)))[3], 'override'));
test('getter is a call', async () => assert.ok(await edge(id('repo.ts', 'find', 1), id('repo.ts', 'model'))));
test('handler taken from a table', async () => assert.equal((await edge(id('wiring.ts', 'dispatch'), id('wiring.ts', 'handler')))[3], 'value'));
test('callback passed as a property', async () => assert.ok(await edge(id('wiring.ts', 'form'), id('wiring.ts', 'save'))));
test('function handed to a library', async () => assert.equal((await edge(id('wiring.ts', 'mapAll'), id('wiring.ts', 'each')))[3], 'callback'));
test('override and base are both possible; super is certain', async () => {
  const run = id('wiring.ts', 'run');
  assert.ok(await edge(run, id('wiring.ts', 'check', 0)));
  assert.ok(await edge(run, id('wiring.ts', 'check', 1)));
  assert.equal((await edge(id('wiring.ts', 'check', 1), id('wiring.ts', 'check', 0)))[3], '');
});
test('a cloud function called by its name', async () => assert.equal((await edge(id('wiring.ts', 'removeClient'), id('wiring.ts', 'removeThing')))[3], 'name'));
test('where it can stop', async () => {
  const [stop] = (await p.query(id('wiring.ts', 'check', 0))).stops;
  assert.equal(stop.when, '!this.allowed.includes(role)');
  assert.match(stop.what, /Error\('forbidden'\)/);
});
test('unrelated code has no edge', async () => assert.equal(await edge(id('controller.ts', 'unrelated'), id('repo.ts', 'init')), undefined));
test('a constructor owns its super() call', async () => assert.ok(await edge(id('wiring.ts', 'constructor', 1), id('wiring.ts', 'Base'))));
