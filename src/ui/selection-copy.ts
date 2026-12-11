import { writeClipboardText } from '../utils/clipboard.js';

/**
 * 鼠标选中的复制：快捷键判定 + 双通道写剪贴板。
 *
 * ## 为什么需要自己实现
 *
 * OpenTUI 开启鼠标追踪后，终端把「按下-拖动-释放」交给应用，不再执行原生
 * 文本选中；OpenTUI 自己实现了选中（`renderer.getSelection()`）与 OSC52 写
 * 剪贴板，但复制动作原本只绑在它内置的 console overlay 上。
 *
 * ## 快捷键：Cmd+C 与 Ctrl+Shift+C
 *
 * OpenTUI 0.9.x 默认开启 Kitty 键盘协议，macOS 的 Command 键以 **`super`**
 * 位上报（kitty 修饰位 8），不是 `meta`——`meta` 是 Alt/Option（kitty 位 2，
 * 传统终端则由 ESC 前缀模拟）。所以：
 *
 *   - macOS / Kitty 协议终端：`Cmd+C` → `super+c`
 *   - 跨平台惯例：`Ctrl+Shift+C`
 *   - 历史兼容：`meta+c`（ESC 前缀的 Cmd 映射；仅在有选中时生效）
 *
 * 没实现 Kitty 协议的终端（macOS Terminal.app 等）根本收不到 Cmd+C——那是
 * 终端自己吃掉的系统快捷键，此时仍用 Ctrl+Shift+C。
 *
 * ## 双通道：系统命令 + OSC52
 *
 * - **系统命令**（pbcopy / xclip / wl-copy / clip）本地最可靠，但 SSH 里写的是
 *   **远端机器**的剪贴板，用户看不到；
 * - **OSC52** 把文本交给终端自己写剪贴板，跨 SSH 有效，但部分终端不支持，
 *   tmux 下还要配 passthrough。
 *
 * 两个都试、任一成功即算复制成功：本地命中系统命令，SSH 命中 OSC52，互补。
 */

/** `useKeyboard` 的 KeyEvent 里与本模块相关的字段（窄化以便纯函数单测） */
export interface CopyKeyEvent {
  name: string;
  ctrl?: boolean;
  shift?: boolean;
  meta?: boolean;
  super?: boolean;
}

/** 是否是「复制选中」快捷键（只判键位，是否真有选中由调用方决定）。 */
export function isCopyShortcut(e: CopyKeyEvent): boolean {
  if (e.name !== 'c') return false;
  // super = macOS Command（Kitty 协议）；ctrl+shift = 跨平台惯例；
  // meta = Alt/Option（ESC 前缀模拟的 Cmd 映射，历史兼容）
  return Boolean(e.super || (e.ctrl && e.shift) || e.meta);
}

/** 复制所需的最小渲染器视图 */
export interface SelectionRenderer {
  getSelection?(): { getSelectedText(): string } | null;
  copyToClipboardOSC52?(text: string): boolean;
  clearSelection?(): void;
}

export interface CopyOutcome {
  /** 选中的原文（'' = 没有选中） */
  text: string;
  /** 是否至少有一个通道写成功 */
  ok: boolean;
  /** 成功的通道（诊断用；都没成功为 null） */
  via: 'system' | 'osc52' | 'both' | null;
}

/**
 * 取选中文本并写剪贴板（系统命令 + OSC52 双通道），成功后清掉选中态。
 *
 * `systemWriter` 缺省用跨平台 `writeClipboardText`（pbcopy/xclip/clip）；
 * 测试注入假写入器，避免真的改开发机的剪贴板。
 */
export function performSelectionCopy(
  renderer: SelectionRenderer,
  systemWriter: (text: string) => void = writeClipboardText,
): CopyOutcome {
  const text = renderer.getSelection?.()?.getSelectedText?.() ?? '';
  if (!text) return { text: '', ok: false, via: null };

  let systemOk = false;
  try {
    systemWriter(text);
    systemOk = true;
  } catch {
    // 没有可用的系统剪贴板命令（如无 X11 的 SSH）：交给 OSC52
  }

  let osc52Ok = false;
  try {
    // 测试渲染器/旧终端上原生层可能直接抛错，视作该通道失败
    osc52Ok = renderer.copyToClipboardOSC52?.(text) === true;
  } catch {
    osc52Ok = false;
  }

  const via = systemOk && osc52Ok ? 'both' : systemOk ? 'system' : osc52Ok ? 'osc52' : null;
  if (via) {
    // 复制后清掉选中态：否则下一次拖动会接着上次的锚点继续扩选，
    // 表现为「再拖就选不中新的地方」
    renderer.clearSelection?.();
  }
  return { text, ok: via !== null, via };
}
