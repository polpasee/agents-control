import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { optionsHtml, keepStoredOption } from '../public/select-options.js';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// A select with just enough surface for keepStoredOption.
function fakeSelect(values) {
  const sel = { options: values.map((value) => ({ value, dataset: {} })) };
  sel.querySelectorAll = (q) => { assert.equal(q, 'option[data-temp]'); return sel.options.filter((o) => o.dataset.temp !== undefined).map((o) => ({ remove: () => { sel.options = sel.options.filter((x) => x !== o); } })); };
  sel.add = (o) => sel.options.push(o);
  return sel;
}
const temp = (value) => ({ value, dataset: {} });

test('Model fields are native selects like Effort, and the datalist is gone', () => {
  assert.match(app, /<select name="\$\{role\}Model">\$\{modelOptions\}<\/select>/);
  assert.match(app, /<select name="\$\{role\}Effort">\$\{effortOptions\}<\/select>/);
  assert.doesNotMatch(app, /model-options/);
  assert.doesNotMatch(html, /model-options/);
});

test('openDialog routes every SELECT field through keepStoredOption', () => {
  assert.match(app, /if \(form\[f\]\.tagName === 'SELECT'\) keepStoredOption\(form\[f\], v, /);
});

test('options start with the empty option and escape values', () => {
  assert.equal(optionsHtml(['a"b'], esc), '<option value="">—</option><option value="a&quot;b">a&quot;b</option>');
});

test('a stored value outside the list is added once; a listed or empty one adds nothing', () => {
  const sel = fakeSelect(['', 'm1']);
  keepStoredOption(sel, 'gpt-6.1-sol', temp);
  assert.deepEqual(sel.options.map((o) => o.value), ['', 'm1', 'gpt-6.1-sol']);
  keepStoredOption(sel, 'gpt-6.1-sol', temp);
  assert.deepEqual(sel.options.map((o) => o.value), ['', 'm1', 'gpt-6.1-sol']);
  const other = fakeSelect(['', 'm1']);
  keepStoredOption(other, 'm1', temp);
  keepStoredOption(other, '', temp);
  assert.deepEqual(other.options.map((o) => o.value), ['', 'm1']);
});

test('the temporary option does not leak into the next task', () => {
  const sel = fakeSelect(['', 'm1']);
  keepStoredOption(sel, 'old-alias', temp);
  keepStoredOption(sel, 'm1', temp);
  assert.deepEqual(sel.options.map((o) => o.value), ['', 'm1']);
});
