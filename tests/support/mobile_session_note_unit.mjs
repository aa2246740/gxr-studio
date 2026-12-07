// 会话异常重载面包屑纯函数单测。

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import {
  clearSessionCrumb,
  consumeUnexpectedReloadNote,
  parseSessionCrumb,
  resetSessionNoteMemoryForTest,
  saveSessionCrumb,
  SESSION_CRUMB_KEY,
} from '../../mobile/src/lib/session_note.ts';

const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

function makeStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    failSet: false,
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    key(i) { return [...map.keys()][i] ?? null; },
    removeItem(k) { map.delete(k); },
    setItem(k, v) {
      if (this.failSet) throw new Error('QuotaExceededError');
      map.set(k, String(v));
    },
  };
}

function setStore(val) {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: val });
}

afterEach(() => {
  resetSessionNoteMemoryForTest();
  if (origDesc) Object.defineProperty(globalThis, 'localStorage', origDesc);
  else delete globalThis.localStorage;
});

test('空存储或主动清空不返回重载提示', () => {
  const s = makeStore();
  setStore(s);
  assert.equal(consumeUnexpectedReloadNote(), null);

  saveSessionCrumb(5, false, 100);
  clearSessionCrumb();
  assert.equal(s.getItem(SESSION_CRUMB_KEY), null);
  assert.equal(consumeUnexpectedReloadNote(), null);

  saveSessionCrumb(3, false, 100);
  saveSessionCrumb(0, false, 200);
  assert.equal(consumeUnexpectedReloadNote(), null);
});

test('有照片残留时开机返回提示并一次性消费，区分导出中与普通态', () => {
  const s = makeStore();
  setStore(s);

  saveSessionCrumb(4, false, 1000);
  const note1 = consumeUnexpectedReloadNote();
  assert.ok(note1 && note1.includes('4 张照片') && !note1.includes('导出期间'));
  assert.equal(consumeUnexpectedReloadNote(), null);

  saveSessionCrumb(2, true, 2000);
  const note2 = consumeUnexpectedReloadNote();
  assert.ok(note2 && note2.includes('导出期间') && note2.includes('2 张照片'));
  assert.equal(consumeUnexpectedReloadNote(), null);
});

test('损坏 JSON 和非法 count 安全返回 null，隐私模式按引用隔离', () => {
  for (const bad of [null, '', '{bad', '[]', '{}', '{"count":0}', '{"count":-1}', '{"count":"3"}']) {
    assert.equal(parseSessionCrumb(bad), null);
  }
  const s1 = makeStore();
  s1.failSet = true;
  setStore(s1);
  saveSessionCrumb(3, false, 10);
  assert.ok(consumeUnexpectedReloadNote()?.includes('3 张照片'));

  // 切换存储引用不串状态
  saveSessionCrumb(6, true, 20);
  setStore(makeStore());
  assert.equal(consumeUnexpectedReloadNote(), null);
});
