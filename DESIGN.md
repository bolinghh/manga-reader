---
name: Manga Reader
description: "以封面为中心的 macOS 风格本地漫画书库"
colors:
  canvas-light: "#eeede9"
  canvas-dark: "#191a1b"
  surface-1-light: "#f7f6f2"
  surface-1-dark: "#242526"
  surface-2-light: "#e6e4de"
  surface-2-dark: "#2d2e2f"
  surface-3-light: "#dbd8d0"
  surface-3-dark: "#393a3b"
  text-primary-light: "#252525"
  text-primary-dark: "#f1efea"
  text-secondary-light: "#6a6862"
  text-secondary-dark: "#b3aea5"
  border-light: "#d8d6cf"
  border-dark: "#3b3c3b"
  accent-light: "#806c4e"
  accent-dark: "#c6b18b"
  accent-hover-light: "#705d42"
  accent-hover-dark: "#d3bf9e"
  wash-light: "rgba(37, 37, 37, .055)"
  wash-dark: "rgba(241, 239, 234, .065)"
  chip-active-bg-light: "#e3dbce"
  chip-active-bg-dark: "#3c3831"
  chip-active-text-light: "#695436"
  chip-active-text-dark: "#ddc7a2"
  danger-light: "#a53d36"
  danger-dark: "#efaaa0"
  danger-soft-light: "#f2e2dc"
  danger-soft-dark: "#412c2b"
  danger-ink-light: "#ffffff"
  danger-ink-dark: "#291a18"
  reader-stage: "#111213"
typography:
  dialog-title: {"fontFamily":"-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif","fontSize":"20px","fontWeight":650,"lineHeight":1.4,"letterSpacing":"-0.015em"}
  toolbar-title: {"fontFamily":"-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif","fontSize":"22px","fontWeight":650,"lineHeight":1.25,"letterSpacing":"-0.025em"}
  section-title: {"fontFamily":"-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif","fontSize":"17px","fontWeight":650,"lineHeight":1.4,"letterSpacing":"-0.02em"}
  book-title: {"fontFamily":"-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif","fontSize":"14px","fontWeight":600,"lineHeight":"20px","letterSpacing":"-0.015em"}
  body: {"fontFamily":"-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif","fontSize":"14px","fontWeight":400,"lineHeight":1.5,"letterSpacing":"0"}
  button: {"fontFamily":"-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif","fontSize":"0.9rem","fontWeight":600,"lineHeight":1.5,"letterSpacing":"0"}
  toolbar-control: {"fontFamily":"-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif","fontSize":"13px","fontWeight":600,"lineHeight":1.5,"letterSpacing":"0"}
  metadata: {"fontFamily":"-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif","fontSize":"12px","fontWeight":400,"lineHeight":"18px","letterSpacing":"0"}
  sidebar-label: {"fontFamily":"-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif","fontSize":"11px","fontWeight":600,"lineHeight":1.5,"letterSpacing":"0"}
rounded:
  sm: "6px"
  md: "8px"
  lg: "14px"
  xl: "16px"
  pill: "999px"
spacing:
  space-8: "8px"
  space-12: "12px"
  space-16: "16px"
  space-20: "20px"
  space-24: "24px"
  space-32: "32px"
components:
  button-primary-light: {"backgroundColor":"{colors.accent-light}","textColor":"{colors.surface-1-light}","typography":"{typography.button}","rounded":"{rounded.md}","padding":"0.55rem 1rem"}
  button-primary-dark: {"backgroundColor":"{colors.accent-dark}","textColor":"{colors.canvas-dark}","typography":"{typography.button}","rounded":"{rounded.md}","padding":"0.55rem 1rem"}
  button-primary-hover-light: {"backgroundColor":"{colors.accent-hover-light}"}
  button-primary-hover-dark: {"backgroundColor":"{colors.accent-hover-dark}"}
  button-ghost-light: {"backgroundColor":"transparent","textColor":"{colors.text-primary-light}","typography":"{typography.button}","rounded":"{rounded.md}","padding":"0.55rem 1rem"}
  button-ghost-dark: {"backgroundColor":"transparent","textColor":"{colors.text-primary-dark}","typography":"{typography.button}","rounded":"{rounded.md}","padding":"0.55rem 1rem"}
  button-danger-light: {"backgroundColor":"{colors.danger-light}","textColor":"{colors.danger-ink-light}","typography":"{typography.button}","rounded":"{rounded.md}","padding":"0.55rem 1rem"}
  button-danger-dark: {"backgroundColor":"{colors.danger-dark}","textColor":"{colors.danger-ink-dark}","typography":"{typography.button}","rounded":"{rounded.md}","padding":"0.55rem 1rem"}
  search-light: {"backgroundColor":"{colors.canvas-light}","textColor":"{colors.text-primary-light}","rounded":"{rounded.md}","padding":"6px 11px"}
  search-dark: {"backgroundColor":"{colors.canvas-dark}","textColor":"{colors.text-primary-dark}","rounded":"{rounded.md}","padding":"6px 11px"}
  sidebar-item: {"rounded":"{rounded.md}","padding":"8px 11px"}
  chip-active-light: {"backgroundColor":"{colors.chip-active-bg-light}","textColor":"{colors.chip-active-text-light}","rounded":"{rounded.md}","padding":"4px 8px"}
  chip-active-dark: {"backgroundColor":"{colors.chip-active-bg-dark}","textColor":"{colors.chip-active-text-dark}","rounded":"{rounded.md}","padding":"4px 8px"}
  comic-cover-light: {"backgroundColor":"{colors.surface-2-light}","rounded":"4px"}
  comic-cover-dark: {"backgroundColor":"{colors.surface-2-dark}","rounded":"4px"}
  recent-card-light: {"backgroundColor":"{colors.surface-1-light}","rounded":"10px","padding":"8px","width":"268px"}
  recent-card-dark: {"backgroundColor":"{colors.surface-1-dark}","rounded":"10px","padding":"8px","width":"268px"}
  series-card: {"rounded":"{rounded.md}"}
  confirmation-light: {"backgroundColor":"{colors.surface-1-light}","textColor":"{colors.text-primary-light}","rounded":"{rounded.lg}","padding":"24px","width":"400px"}
  confirmation-dark: {"backgroundColor":"{colors.surface-1-dark}","textColor":"{colors.text-primary-dark}","rounded":"{rounded.lg}","padding":"24px","width":"400px"}
---

# Design System: Manga Reader

## Overview

**Creative North Star: "macOS 本地书库"**

以 macOS Books / Finder 的本地书库为参照，Manga Reader 使用石墨灰、暖灰与少量哑光香槟色。中文内容、系统字体与安静的控件共同服务于找书和继续阅读；漫画封面承担主要视觉表现。

界面保持桌面优先的工具密度，用中性色面、细边线与柔和阴影组织层次。这里记录的是已实现的 Vue 前端；Tauri 原生窗口栏保持原样。阅读器沿用既有布局，只共享配色与基础控件语言。

**Key Characteristics:**

- 封面优先，单本与系列使用统一的竖向比例。
- 紧凑的系统字体层级，中文标签直接说明操作。
- 平静的中性色面，香槟色标识主操作、选中状态与阅读进度。
- 桌面分栏与独立滚动，窄屏抽屉和两列书架。
- 轻微的状态反馈、清晰键盘焦点与减少动态效果支持。

提取依据：`src/style.css`、`LibraryView.vue`、`ComicCard.vue`、`SeriesCard.vue`、`LibrarySidebar.vue`、`AppDialog.vue`。YAML 是规范值；运行时仍以样式表语义变量为唯一来源，`--bg`、`--surface`、`--text`、`--text-dim`、`--line` 仅作别名。

## Colors

亮色使用暖灰纸面，暗色使用石墨底色；两者共用哑光香槟的操作语义。所有精确值在 YAML 中。

### Primary

哑光香槟（`accent-*`）用于主按钮、品牌图标、继续阅读链接、进度、焦点与选中状态；悬停值（`accent-hover-*`）对应源代码 `--accent-soft`。侧栏和筛选标签共享暖选中色面与文字（`chip-active-*`）。主按钮亮色文字使用浅表面，暗色文字使用深画布。

### Neutral

画布（`canvas-*`）用于应用底色及搜索、编辑输入；主表面（`surface-1-*`）用于继续阅读卡、菜单与弹窗；次级、三级表面用于封面占位、叠页、分组控件和进度轨道。主要文字与次要文字分别承载书名、操作及辅助信息；细边线分区，洗色表示中性悬停。深阅读舞台（`reader-stage`）只用于阅读场景。

### Status

柔和警示（`danger-*`、`danger-soft-*`、`danger-ink-*`）用于危险操作、来源异常及其对比文字，属于状态语义。

**The Cover First Rule.** 让真实漫画封面承担视觉表现；香槟色用于操作、选中状态与进度，不铺成整片书库背景。

## Typography

**Interface Font:** YAML 中的系统无衬线栈；按平台使用 Apple 系统字体、Segoe UI、苹方或微软雅黑。`--font-display`、`--font-condensed` 均映射此栈，属于用户明确批准的选择。计数、页码与进度使用等宽数字特性。

### Hierarchy

- **Dialog title**（650，20px，1.4）：弹窗标题。
- **Toolbar title**（650，22px，1.25）：桌面当前分类标题；移动端局部为 17px。
- **Section title**（650，17px，1.4，字距 −0.02em）：继续阅读与书架分区。
- **Chapter heading**（600，15px）：展开系列标题；话数为较轻的 12px。
- **Book title**（600，14px，20px）：单本、系列书名；最多显示两行，保留完整标题提示。继续阅读卡局部为 13px。
- **Body**（400，14px，1.5）：默认正文；确认正文局部行高 24px，保留换行。
- **Controls**：共享按钮为 600、0.9rem，工具栏操作为 600、13px，搜索为 13px。
- **Metadata**（400，12px，18px）：格式、页数、进度；侧栏分组为 600、11px；分区备注为 12px，移动端为 11px。

**The Shared Type Rule.** 界面标题、正文与控件共享已批准的系统字体栈，不另造展示字体；用尺寸和字重区分层级。

## Layout

桌面书库占满应用区域，固定侧栏 220px，主区弹性布局；工具栏最小高度 64px，主内容独立纵向滚动。侧栏中段独立滚动，底部保留外观控制。内容内宽上限 1440px，桌面内边距为 26px 32px 40px。

书架自动填充网格，每列最小 144px、间距 24px、顶端对齐；单本与系列封面均为 3:4。复用间隔为 8、12、16、20、24、32px；局部 10、14、28、40px 是组件实值，不另建全局尺度。

继续阅读卡宽 268px、内边距 8px、封面 72×96px、图文间隔 14px，可横向滚动。最多显示最近阅读六本，仅在无搜索、标签、书架筛选且非批量选择时出现。系列章节展开占满网格整行，上下细边线分隔；目录与各系列章节独立按 120 项分页。

- **小于 1024px**（CSS ≤1023px）：侧栏变遮罩抽屉，宽为 280px 与视口减 40px 中较小值；工具栏左右 20px、内容左右 24px。
- **小于 768px**（CSS ≤767px）：搜索独占工具栏第二行；内容内边距 22px 16px 32px；书架两列，纵横间隔 22px / 18px；继续阅读仍横向滚动。
- **弹窗**：桌面遮罩边距、卡片内边距均为 24px；移动端分别为 12px、20px；最大高度为动态视口减两侧遮罩边距。

**The Uniform Shelf Rule.** 单本封面与系列封面保持同一竖向比例；系列只增加轻薄叠页与话数提示。

## Elevation & Depth

中性色面和 1px 细边线承担分层。小阴影用于封面、分段选中块、旋钮；中阴影用于封面悬停、普通卡片和阅读条；大阴影用于菜单、弹窗、抽屉、设置面板。亮暗主题的精确 `--shadow-sm/md/lg` 值见 sidecar。封面悬停只改变阴影与封面图片裁切，不移动整张书卡。

侧栏混合次级表面与画布，工具栏混合主表面与画布，均为实色混合。阅读器保留 88% 表面混合、14px 模糊、160% 饱和度的玻璃控制条；书库组件使用实色面。

**The Quiet Depth Rule.** 静止书库用色面和细边线分区；柔和阴影用于封面与浮层，交互反馈只作用在相关对象。

## Shapes

书卡封面圆角 4px；按钮、搜索、导航、分组控件 8px；继续阅读卡 10px；弹窗与菜单 14px；空书库图标容器 16px；开关和轨道全圆角。状态小徽章局部为 5px，不推广为主要尺度。键盘焦点为 2px 香槟外描边、偏移 2px；批量选中封面偏移 3px。图标使用现有内联 SVG 线条，不用字形或表情替代。

## Components

### Buttons

共享按钮最小高度 44px、内边距 0.55rem 1rem、8px 圆角。主按钮香槟底色，次要按钮中性色面和细边线，ghost 透明，危险按钮使用警示语义。工具栏局部最小 36px、内边距 6px 12px、图标按钮 36×36px；共享图标按钮为 44×44px。悬停变色，按下轻缩，禁用降透明度并取消位移。

常见状态反馈为 150–200ms；菜单从触发点轻微展开约 180ms，系列章节沿竖向展开约 240ms，封面图片在悬停时作约 240ms 的轻微裁切变化。按下为 120ms，分段为 220ms，现有开关与阅读进度为 250ms。减少动态效果会压缩空间运动，保留状态变化。

### Chips

筛选摘要标签为局部 32px 最小高度、4px 8px 内边距、12px 文字，选中共享侧栏暖色面。共享标签默认最小高度为 44px；悬停仅加中性洗色。

### Cards / Containers

书架信息直接置于画布；封面为 3:4，真实图像裁切，缺失时用次级色面与 SVG 书本占位。书名距封面 10px，最多显示两行；元数据紧随标题。已读书卡同时显示页码、百分比和细进度，阅读按钮的无障碍名称也包含进度。管理菜单独立触发，批量模式改为封面选择状态。继续阅读用左右图文结构和细进度；系列用相同比例、两层薄叠页与话数徽章。

### Inputs / Fields

搜索、编辑输入使用画布、细边线、8px 圆角。搜索最小高度 36px、6px 11px 内边距，桌面宽为 32vw 与 280px 中较小值且不小于 160px；移动端全宽。聚焦使用香槟边线和 18% 香槟的 3px 扩散环，键盘保留外描边；光标、选中文本共享主操作语义。

### Navigation

侧栏条目最小高度 40px、8px 11px 内边距、图文间隔 10px、8px 圆角。默认次要文字，悬停洗色并提高文字对比；选中暖色面与较重字重。非零计数为 11px 等宽数字；分组标签服务实际导航。抽屉支持遮罩、Escape、焦点限制与关闭后焦点恢复。

### Dialogs

弹窗使用主表面、14px 圆角、大阴影。编辑、批量编辑等书库对话框的容器滚动，末尾操作行采用与内边距相配的 sticky 底部；来源健康、书签等保留专门内部滚动区域。

确认组件 `AppDialog` 的外卡禁止溢出，标题、操作行不收缩。正文使用 `flex: 1 1 auto`、`min-height: 0`、`overflow-y: auto` 独立滚动，`overflow-wrap: anywhere` 处理长路径；标题和操作固定，不能套用普通书库弹窗的 sticky 结构。

**The Visible Actions Rule.** 长内容弹窗必须让关闭和确认操作保持可见，并让正文在可用高度内独立或容器内滚动。

## Do's and Don'ts

### Do:

- **Do** 使用同一套亮色、暗色语义变量，并保留用户选择与跟随系统的行为。
- **Do** 使用真实漫画封面，缺失封面时保留中性色面和内联 SVG 书本占位。
- **Do** 保持单本、系列的统一封面比例及两列移动书架。
- **Do** 保持键盘焦点、Escape 关闭、焦点限制与关闭后的焦点恢复。
- **Do** 让长文件路径换行，让弹窗内容滚动且操作可见。
- **Do** 将阅读器现有布局与玻璃控制条视作保留的阅读场景，不据此重排书库。

### Don't:

- **Don't** 为单本与系列采用不同封面比例或给系列加厚重装饰外框。
- **Don't** 将主操作色扩展成高饱和大面积装饰、硬偏移阴影或装饰渐变。
- **Don't** 增加大型展示标题、装饰性眉题或独立的展示字体。
- **Don't** 将整页滚动替代当前书库主内容的独立滚动。
- **Don't** 让窄屏弹窗或长路径遮住关闭、取消、确认操作。
- **Don't** 用文档示例、QA 书目或占位图片替换用户实际书库内容。
