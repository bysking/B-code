import { test } from 'bun:test';
import assert from 'node:assert/strict';
import {
  isCopyShortcut,
  performSelectionCopy,
  type SelectionRenderer,
} from '../src/ui/selection-copy.js';

/**
 * 复制选中：键位判定 + 双通道写入。
 *
 * 这里锁两条回归：
 *   1. macOS 的 Cmd+C 在 Kitty 协议下走的是 **super** 位（不是 meta）——
 *      原来只判 meta，Kitty 终端里 Cmd+C 完全不生效；
 *   2. 本地系统命令走不通时（远端 SSH / 无 X11），OSC52 仍要把文本写出去，
 *      否则「复制成功」的提示是假的。
 */

function fakeRenderer(text: string, osc52: 'ok' | 'fail' | 'throw' | 'absent') {
  const calls = { cleared: 0, osc52: [] as string[] };
  const r: SelectionRenderer = {
    getSelection: () => (text ? { getSelectedText: () => text } : null),
    clearSelection: () => {
      calls.cleared++;
    },
  };
  if (osc52 !== 'absent') {
    r.copyToClipboardOSC52 = (t: string) => {
      calls.osc52.push(t);
      if (osc52 === 'throw') throw new Error('native invalid phase');
      return osc52 === 'ok';
    };
  }
  return { r, calls };
}

test('isCopyShortcut：super（macOS Cmd）与 ctrl+shift 都命中', () => {
  assert.equal(isCopyShortcut({ name: 'c', super: true }), true, 'Kitty 协议下 Cmd+C → super');
  assert.equal(isCopyShortcut({ name: 'c', ctrl: true, shift: true }), true, '跨平台惯例 Ctrl+Shift+C');
  assert.equal(isCopyShortcut({ name: 'c', meta: true }), true, 'ESC 前缀模拟的 Cmd 映射（历史兼容）');
  assert.equal(isCopyShortcut({ name: 'c', ctrl: true }), false, '裸 Ctrl+C 是退出，不是复制');
  assert.equal(isCopyShortcut({ name: 'v', super: true }), false, '只认 c 键');
});

test('performSelectionCopy：系统命令成功 + OSC52 也成功 → both', () => {
  const { r } = fakeRenderer('联动', 'ok');
  assert.equal(performSelectionCopy(r, () => {}).via, 'both');
});

test('performSelectionCopy：系统命令成功 → 清选中', () => {
  const { r, calls } = fakeRenderer('hello', 'fail');
  const wrote: string[] = [];
  const out = performSelectionCopy(r, (t) => wrote.push(t));
  assert.equal(out.text, 'hello');
  assert.equal(out.ok, true);
  assert.equal(out.via, 'system'); // 系统成功、OSC52 失败 → via 只记成功的那个通道
  assert.deepEqual(wrote, ['hello'], '系统命令收到原文');
  assert.equal(calls.cleared, 1, '成功后清掉选中，避免下次拖动续接旧锚点');
});

test('performSelectionCopy：系统命令失败（远端 SSH / 无 X11）→ OSC52 兜底仍算成功', () => {
  const { r, calls } = fakeRenderer('远端文本', 'ok');
  const out = performSelectionCopy(r, () => {
    throw new Error('pbcopy not found');
  });
  assert.equal(out.ok, true, 'OSC52 成功即复制成功（跨 SSH 有效）');
  assert.equal(out.via, 'osc52');
  assert.deepEqual(calls.osc52, ['远端文本']);
  assert.equal(calls.cleared, 1);
});

test('performSelectionCopy：两条通道都失败 → 不谎报成功、不清选中', () => {
  const { r, calls } = fakeRenderer('x', 'throw');
  const out = performSelectionCopy(r, () => {
    throw new Error('no clipboard');
  });
  assert.equal(out.ok, false, '都失败时必须如实返回失败');
  assert.equal(out.via, null);
  assert.equal(calls.cleared, 0, '失败时保留选中，让用户能换个键重试');
});

test('performSelectionCopy：渲染器不支持 OSC52（旧终端）→ 系统命令单独成功即可', () => {
  const { r, calls } = fakeRenderer('local', 'absent');
  const out = performSelectionCopy(r, () => {});
  assert.equal(out.ok, true);
  assert.equal(out.via, 'system');
  assert.equal(calls.cleared, 1);
});

test('performSelectionCopy：没有选中 → 什么都不做', () => {
  const { r, calls } = fakeRenderer('', 'ok');
  const out = performSelectionCopy(r, () => {
    throw new Error('不该被调用');
  });
  assert.equal(out.text, '');
  assert.equal(out.ok, false);
  assert.equal(calls.cleared, 0);
  assert.equal(calls.osc52.length, 0);
});
