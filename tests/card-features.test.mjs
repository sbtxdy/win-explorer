import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TARGETS } from '../scripts/build-ui.mjs';
import { buildInlineItems } from '../server/inline-card.mjs';
import { createToolHandler } from '../server/tools/index.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const page = (name) => createPageSandbox(TARGETS.find((target) => target.name === name));
function respond(env, request, result) {
  env.emitWindowMessage({ jsonrpc: '2.0', id: request.id, result });
}
function deliver(env, structuredContent) {
  env.emitWindowMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent } });
}

test('inline paths retain line references and refresh exact paths after removal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-inline-'));
  try {
    const regular = path.join(dir, 'file.ts');
    const literal = path.join(dir, 'file.ts#L9');
    fs.writeFileSync(regular, 'abc');
    fs.writeFileSync(literal, 'xyz');
    const card = await buildInlineItems({ baseDir: dir, items: [
      { path: 'file.ts#L10-L25', status: 'modified' }, { path: 'file.ts#L9' },
      { path: 'removed.ts', line: 8 },
    ] });
    assert.deepEqual(card.items.map((it) => it.location), ['L10-L25', null, 'L8']);
    fs.unlinkSync(literal);
    fs.writeFileSync(regular, 'updated');
    const refresh = await createToolHandler({})('refresh_inline_files', { paths: card.items.map((it) => it.path) });
    assert.deepEqual(refresh.structuredContent.items.map((it) => [it.exists, it.size]),
      [[true, 7], [false, 0], [false, 0]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inline capability race, status filter and refresh preserve user selections', async () => {
  const env = page('inline');
  const items = Array.from({ length: 12 }, (_, index) => ({
    name: 'file-' + index, path: 'D:/repo/file-' + index, exists: true, size: 1,
    location: 'L10-L25', note: 'review', relativePath: 'file-' + index,
    status: index % 2 ? { key: 'added', label: '新增' } : { key: 'modified', label: '修改' },
  }));
  deliver(env, { items, sourceDir: 'D:/repo', maxVisible: 5 });
  respond(env, env.posted[0], { hostCapabilities: { updateModelContext: {} } });
  await flush();
  const el = (id) => env.elements.get(id);
  assert.equal(el('btn-attach-all').style.display, 'inline-block');
  el('collapse-bar').click();
  const filterBtns = el('status-filters').querySelectorAll('button');
  assert.equal(filterBtns[0].textContent, '全部 (12)');
  const modified = filterBtns.find((b) => b.textContent.includes('修改'));
  assert.match(modified.textContent, /6/);
  modified.click();
  assert.equal(el('list').querySelectorAll('.row').length, 6);
  el('status-filters').querySelectorAll('button')[0].click();
  assert.equal(el('list').querySelectorAll('.row').length, 12);
  el('status-filters').querySelectorAll('button').find((b) => b.textContent.includes('修改')).click();
  assert.equal(el('list').querySelectorAll('.row').length, 6);
  el('filter-input').value = 'file-0';
  el('filter-input').dispatch('input');
  el('btn-attach-all').click();
  const attachReq = env.posted.find((m) => m.method === 'ui/update-model-context');
  assert.ok(attachReq.params.content[0].text.includes('file-0'));
  respond(env, attachReq, {});
  await flush();
  el('btn-refresh').click();
  const refresh = env.posted.find((m) => m.params?.name === 'refresh_inline_files');
  assert.equal(refresh.params.arguments.paths.length, 12);
  respond(env, refresh, { structuredContent: { items: items.map(({ path }) => ({ path, exists: false, size: 0 })) } });
  await flush();
  assert.equal(el('list').querySelectorAll('.row').length, 1);
  assert.match(el('list').querySelector('.sub').textContent, /L10-L25/);
  assert.match(el('list').querySelector('.sub').textContent, /review/);
  assert.equal(el('list').querySelector('.attached-tag'), null);
  assert.equal(el('list').querySelector('.missing-tag').textContent, '不存在');
  assert.equal(el('count-pill').textContent, '1 / 12');

  // Single uniform status across all items hides redundant status filter strip.
  deliver(env, {
    items: Array.from({ length: 10 }, (_, index) => ({
      name: 'same-' + index, path: 'D:/repo/same-' + index, exists: true, size: 1,
      status: { key: 'modified', label: '修改' },
    })),
    maxVisible: 10,
  });
  assert.equal(el('status-filters').style.display, 'none');
});

test('browser pushes stateless context attachments and clears invalid pins on demand', async () => {
  const env = page('browser');
  respond(env, env.posted[0], { hostCapabilities: { updateModelContext: {} } });
  await flush();
  const el = (id) => env.elements.get(id);
  const itemA = { path: 'D:/repo/file-a', name: 'file-a', isDirectory: false };
  const itemB = { path: 'D:/repo/file-b', name: 'file-b', isDirectory: false };
  deliver(env, { mode: 'directory', listing: { currentPath: 'D:/repo', entries: [itemA, itemB] },
    roots: [{ path: 'D:/gone', label: 'gone', category: 'pinned-invalid', badge: '已失效' }] });
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('contextmenu', { clientX: 1, clientY: 1 });
  el('ctx-menu').querySelectorAll('.ctx-item').find((b) => b.children[0].textContent === '引用到当前对话').click();
  const firstAttach = env.posted.find((m) => m.method === 'ui/update-model-context');
  assert.ok(firstAttach.params.content[0].text.includes('D:/repo/file-a'));
  respond(env, firstAttach, {});
  await flush();
  assert.equal(el('list-container').querySelector('.attached-tag'), null);
  assert.equal(el('btn-clear-attached'), undefined);

  // Attaching another file sends only the new file (never resurrecting prior items), and re-opening menu on file-a still offers single-click attach.
  rows[1].dispatch('contextmenu', { clientX: 1, clientY: 1 });
  el('ctx-menu').querySelectorAll('.ctx-item').find((b) => b.children[0].textContent === '引用到当前对话').click();
  const secondAttach = env.posted.filter((m) => m.method === 'ui/update-model-context').at(-1);
  assert.ok(secondAttach.params.content[0].text.includes('D:/repo/file-b'));
  assert.equal(secondAttach.params.content[0].text.includes('D:/repo/file-a'), false);
  respond(env, secondAttach, {});
  await flush();

  rows[0].dispatch('contextmenu', { clientX: 1, clientY: 1 });
  assert.ok(el('ctx-menu').querySelectorAll('.ctx-item').some((b) => b.children[0].textContent === '引用到当前对话'));
  assert.match(el('btn-clear-invalid-pins').textContent, /1/);
  el('btn-clear-invalid-pins').click();
  const clean = env.posted.find((m) => m.params?.name === 'update_browser_prefs');
  assert.equal(clean.params.arguments.clearInvalidPins, true);
  respond(env, clean, { structuredContent: { removedPins: 1, roots: [], prefs: { pinnedPaths: [] } } });
  await flush();
  assert.equal(el('btn-clear-invalid-pins').style.display, 'none');
});
