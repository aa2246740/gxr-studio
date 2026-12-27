// PR #271 移动端浏览器驱动辅助的行为反例单测（S2a-152, S2a-161, S2a-163, S2a-188, S2b-81）。

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  captureRedactedErrorShot,
  cleanResidualReports,
  collectCanvasBins,
  computeCropDelta,
  createAnonReplacer,
  cropToolRect,
  evaluateControlClip,
  makeRunPrefix,
  tagReportPrefix,
} from './mobile_browser_helpers.mjs';

test('S2a-152: createAnonReplacer redacts camera photo stems stably without touching normal strings', () => {
  const anon = createAnonReplacer();
  const raw = JSON.stringify(
    {
      first: 'R8053111',
      sameLower: 'r8053111',
      second: 'R8053112',
      keepShort: 'R123',
      keepStatus: 'ready',
      nested: { err: ['R8053111'] },
    },
    anon,
  );
  assert.doesNotMatch(raw, /\bR\d{4,}\b/i);
  const parsed = JSON.parse(raw);
  assert.equal(parsed.first, 'p1');
  assert.equal(parsed.sameLower, 'p1');
  assert.equal(parsed.second, 'p2');
  assert.equal(parsed.keepShort, 'R123');
  assert.equal(parsed.keepStatus, 'ready');
  assert.deepEqual(parsed.nested.err, ['p1']);
});

test('S2a-161: captureRedactedErrorShot redacts before screenshot and aborts screenshot if redaction fails', async () => {
  const order = [];
  const okPage = {
    screenshot: async (opts) => {
      order.push(`shot:${opts.path}`);
    },
  };
  const took = await captureRedactedErrorShot(okPage, '/tmp/err.png', async () => {
    order.push('redact');
  });
  assert.equal(took, true);
  assert.deepEqual(order, ['redact', 'shot:/tmp/err.png']);

  let shotCalled = false;
  const failPage = {
    screenshot: async () => {
      shotCalled = true;
    },
  };
  const skipped = await captureRedactedErrorShot(failPage, '/tmp/err.png', async () => {
    throw new Error('redact failed');
  });
  assert.equal(skipped, false);
  assert.equal(shotCalled, false);
});

test('S2a-163: evaluateControlClip catches inner overflow:hidden clip even under outer overflow:auto', () => {
  const control = { left: 260, top: 20, right: 340, bottom: 50 };
  const innerHidden = {
    overflowX: 'hidden',
    overflowY: 'visible',
    scrollWidth: 300,
    clientWidth: 300,
    scrollHeight: 100,
    clientHeight: 100,
    rect: { left: 0, top: 0, right: 300, bottom: 100 },
  };
  const outerAutoNotOverflowing = {
    overflowX: 'auto',
    overflowY: 'visible',
    scrollWidth: 400,
    clientWidth: 400,
    scrollHeight: 200,
    clientHeight: 200,
    rect: { left: 0, top: 0, right: 400, bottom: 200 },
  };
  const outerAutoScrollable = {
    overflowX: 'auto',
    overflowY: 'visible',
    scrollWidth: 600,
    clientWidth: 400,
    scrollHeight: 200,
    clientHeight: 200,
    rect: { left: 0, top: 0, right: 400, bottom: 200 },
  };

  // 反例 1/2：内层 overflow:hidden 已截断控件，无论外层 auto 是否可滚都必须判为裁切。
  assert.equal(evaluateControlClip(control, [innerHidden, outerAutoNotOverflowing], 1000, 800), true);
  assert.equal(evaluateControlClip(control, [innerHidden, outerAutoScrollable], 1000, 800), true);

  // 正对照：无内层 hidden 截断，且外层确实可横向滚动时不算裁切。
  assert.equal(evaluateControlClip(control, [outerAutoScrollable], 320, 800), false);

  // 反例 3：外层 overflow:auto 但实际不可滚（scrollWidth <= clientWidth），控件超出视口仍应判裁切。
  assert.equal(evaluateControlClip(control, [outerAutoNotOverflowing], 320, 800), true);
});

test('S2a-188: cropToolRect and computeCropDelta report real displacement and null on missing photo rect', () => {
  const rectDiff = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.w - b.w), Math.abs(a.h - b.h));
  const openPwa = { x: 10, y: 20, w: 300, h: 450 };
  const shiftedCrop = { x: 24.24, y: 20, w: 280, h: 420 };
  const gotRect = cropToolRect({ ok: true, photo: shiftedCrop });
  assert.deepEqual(gotRect, shiftedCrop);
  assert.equal(computeCropDelta(openPwa, gotRect, rectDiff), 30);
  assert.equal(cropToolRect({ ok: false, why: 'missing' }), null);
  assert.equal(computeCropDelta(openPwa, null, rectDiff), null);
});

test('S2b-81: runPrefix isolates collectCanvasBins and cleanResidualReports from peer runs and similar prefixes', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gxr-s2b81-'));
  const reportsDir = path.join(dir, 'reports');
  const destDir = path.join(dir, 'dest');
  mkdirSync(reportsDir, { recursive: true });
  mkdirSync(destDir, { recursive: true });
  try {
    const runPrefix = makeRunPrefix(4242, 'abc123');
    const tagSdr = tagReportPrefix(runPrefix, 'm4_memsdr');
    const tagDh = tagReportPrefix(runPrefix, 'm4_memsdr_dh');

    writeFileSync(path.join(reportsDir, `${tagSdr}-0.bin`), 'ours-sdr');
    writeFileSync(path.join(reportsDir, `${tagDh}-0.bin`), 'ours-dh');
    writeFileSync(path.join(reportsDir, `${runPrefix}stale-0.bin`), 'ours-stale');
    writeFileSync(path.join(reportsDir, 'm4_9999_other_memsdr-0.bin'), 'peer-run');
    writeFileSync(path.join(reportsDir, 'm4_full-0.bin'), 'legacy-peer');

    // m4_memsdr 不得误收 m4_memsdr_dh 或其他进程报告。
    const movedSdr = collectCanvasBins(tagSdr, 'm4_memsdr', destDir, reportsDir);
    assert.deepEqual(movedSdr, ['m4_memsdr-0.bin']);
    assert.equal(readFileSync(path.join(destDir, 'm4_memsdr-0.bin'), 'utf8'), 'ours-sdr');
    assert.equal(existsSync(path.join(reportsDir, `${tagDh}-0.bin`)), true);

    // cleanResidualReports 只清理当前 runPrefix 下的残留，绝不误删别的进程 m4_*.bin。
    cleanResidualReports(runPrefix, reportsDir);
    assert.equal(existsSync(path.join(reportsDir, `${tagDh}-0.bin`)), false);
    assert.equal(existsSync(path.join(reportsDir, `${runPrefix}stale-0.bin`)), false);
    assert.equal(readFileSync(path.join(reportsDir, 'm4_9999_other_memsdr-0.bin'), 'utf8'), 'peer-run');
    assert.equal(readFileSync(path.join(reportsDir, 'm4_full-0.bin'), 'utf8'), 'legacy-peer');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
