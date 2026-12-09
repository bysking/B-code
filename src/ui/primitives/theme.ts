/**
 * 视觉主题：颜色与文本属性的唯一来源。
 *
 * ## 为什么要集中定义
 *
 * 之前颜色散落在各组件里（`color="yellow"` / `color={active ? 'cyan' : undefined}`），
 * 换一个色调要改十几处，而且容易不一致。收敛到语义化的 tone 后，
 * 组件只表达"这是什么"，不关心"具体什么颜色"。
 *
 * ## 为什么用 attributes 位掩码
 *
 * OpenTUI 的 `<text>` 用单个整数表示样式组合（不是数组、不是独立布尔值）。
 * 位值取自 ANSI SGR 标准顺序，实测这些位都能正常渲染。
 */

/**
 * 语义色板 —— VS Code「2026 深色」主题。
 *
 * 色值直接取自 VS Code 默认主题
 * （`extensions/theme-defaults/themes/2026-dark.json`），不是凭印象调出来的。
 * 好处：用户在编辑器里看惯的颜色，终端里看到的是同一套，认知负担最低。
 *
 * 命名保持**语义化**（text/muted/accent…）而不是 vscode 的键名
 * （editor.foreground/sideBar.background…）——组件只该表达"这是什么"，
 * 具体映射到哪个编辑器区域是主题层的事。
 */
export const COLORS = {
  /** 主文本（editor.foreground） */
  text: '#BBBEBF',
  /** 次要文本：说明、行号（editorLineNumber.foreground） */
  muted: '#858889',
  /** 占位符：比 muted 更暗（input.placeholderForeground #555555） */
  placeholder: '#555555',
  /** 状态栏文字：比 muted 稍亮（statusBar.foreground #8C8C8C） */
  statusText: '#8C8C8C',
  /** 强调：B Code（助手）标题、选中态（focusBorder 的同色系提亮） */
  accent: '#4FA8CE',
  /** 成功（语法高亮的字符串绿） */
  success: '#7EE787',
  /** 警告（语法高亮的常量橙） */
  warning: '#FFA657',
  /** 错误（语法高亮的关键字红） */
  error: '#FF7B72',
  /**
   * 用户角色标题。
   *
   * 刻意用**绿**而不是蓝：原来 accent（B Code）和 user 都是蓝色系
   * （#4FA8CE vs #79C0FF），两个角色标题挨在一起时几乎分不出来。
   * 现在拉开色相——助手用蓝（品牌/思考），用户用绿（输入/原始信息），
   * 一眼能看出谁说的话。取语法高亮的字符串绿 #7EE787，与主题同源。
   */
  user: '#7EE787',
  /** 边框：侧边栏与编辑器的分界 */
  border: '#2A2B2D',
  /** 边框（聚焦态，取自 focusBorder #3994BCB3 的实色化） */
  borderFocus: '#3994BC',
  /** 面板背景（sideBar.background） */
  surface: '#191A1B',
  /** 更深一层：输入框等（editor.background） */
  surfaceDeep: '#121314',
  /** 选中行背景（list.activeSelectionBackground #FFFFFF22 的实色化） */
  selection: '#2A2C2E',
} as const;

export type Tone = keyof typeof COLORS;

/** 文本属性位（ANSI SGR 顺序，OpenTUI 用整数位掩码） */
export const ATTR = {
  bold: 1,
  dim: 2,
  italic: 4,
  underline: 8,
  blink: 16,
  inverse: 32,
  hidden: 64,
  strikethrough: 128,
} as const;

/** 按名字组合属性位 */
export function attrs(...names: (keyof typeof ATTR)[]): number {
  return names.reduce((n, k) => n | ATTR[k], 0);
}

/** 语义 tone → 颜色值（组件里 `fg={tone('muted')}`） */
export function tone(t: Tone): string {
  return COLORS[t];
}

/** 工具状态 → 颜色（与 controller 的 ToolStatus 对应） */
export const TOOL_TONE = {
  queued: 'muted',
  running: 'warning',
  done: 'success',
} as const satisfies Record<string, Tone>;

/** 工具状态 → 符号 */
export const TOOL_SYMBOL = {
  queued: '○',
  running: '⠒',
  done: '✓',
} as const;

/**
 * 待办状态 → 符号。
 *
 * ## 为什么用 ASCII 而不是 ☐ / ◐ / ☑
 *
 * 这三个字形在 Windows 上会被终端按**两列**绘制，而 OpenTUI 量出来只有一列
 * （实测 `editMeasureText` 对 ☐/☑/◐ 都返回 1）：
 *
 * - `☐`(U+2610) / `☑`(U+2611) 东亚宽度是 Narrow，但 Windows 的中日字体回退
 *   （MS Gothic / 宋体）把它们排成**全角**；
 * - `◐`(U+25D0) 本身就是 East Asian Ambiguous，CJK 环境按全角处理。
 *
 * 宽度对不上就会出现「左边图标只剩半边」：字形实际占第 1~2 列，而我们写在第 2
 * 列的字符（这里是紧跟的空格）落进了这个宽字形的尾格，把右半边覆盖掉了。
 * 这正是 Windows 上 todo 列表左边图标显示不全的成因。
 *
 * ASCII 只有一列宽，量出来和画出来永远一致，也与 `todo.ts:renderTodos` 的
 * `[ ] [~] [x]` 是同一套写法。
 */
export const TODO_SYMBOL = {
  pending: '[ ]',
  in_progress: '[~]',
  completed: '[x]',
} as const;

/**
 * 通用勾选框（能力面板、我的待办）。
 *
 * 理由同 `TODO_SYMBOL`：`☐`/`☑` 在 Windows 上是双宽字形，紧跟的空格会把
 * 右半边盖掉。固定 3 列，勾选前后也不会左右跳动。
 */
export const CHECK_SYMBOL = {
  on: '[x]',
  off: '[ ]',
} as const;

export const TODO_TONE = {
  pending: 'muted',
  in_progress: 'warning',
  completed: 'success',
} as const satisfies Record<string, Tone>;

/** 权限模式 → 标签颜色 */
export const MODE_TONE = {
  default: 'accent',
  plan: 'warning',
  auto: 'success',
  bypass: 'error',
} as const satisfies Record<string, Tone>;
