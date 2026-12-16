/**
 * src/styles.js —— 面板全部样式
 *
 * 规则（见 docs/CONTRACT.md §4/§6）：
 *  · 颜色/圆角/字体/间距全部取自 DSH 主题令牌（--dsw-* / --dsh-*），**零字面量色值**；
 *  · 深浅色自动跟随（令牌定义在 body 上，暗色由 body[data-ds-dark-theme] 切换），
 *    因此这里不需要写暗色覆写；
 *  · 分隔线一律 .5px 发丝线；
 *  · 样式必须在 factory 执行期间同步注入，平台才会打上 data-plugin 并在卸载时回收。
 */
const STYLE_ID = 'dsh-git-panel-css'

export const CSS = `
/* ===================== 1. 容器 ===================== */
.dgp-root {
  --dgp-left-width: 264px;
  --dgp-gutter-w: 3.5em;
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  box-sizing: border-box;
  height: 100%;
  min-height: 0;
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: 1.5;
  /* 不设背景：右侧栏 tab 宿主已经是页面地面色 */
}
.dgp-root *, .dgp-root *::before, .dgp-root *::after { box-sizing: border-box; }
.dgp-oneline { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dgp-ico { display: block; flex: none; }

/* 独立主页面沿用面板控件和主题，只增加工作区导航。 */
.dgp-dock-root { display: flex; flex: 1 1 auto; flex-direction: column; width: 100%; height: 100%; min-width: 0; min-height: 0; color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family); }
.dgp-dock-header { display: flex; flex: none; align-items: center; flex-wrap: wrap; gap: 12px; padding: 16px 20px; border-bottom: .5px solid var(--dsw-alias-border-primary); }
html[data-platform='darwin'] .dgp-dock-header { padding-top: calc(16px + var(--dsh-frame-top-clearance, 0px)); }
.dgp-dock-title { margin: 0; font-size: 18px; font-weight: 600; }
.dgp-dock-workspace { display: flex; flex: 1 1 280px; align-items: center; gap: 8px; min-width: 0; }
.dgp-dock-label { flex: none; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dgp-dock-select { flex: 1; min-width: 0; max-width: 720px; height: 32px; padding: 0 8px; border: .5px solid var(--dsw-alias-border-primary); border-radius: var(--dsw-radius-xs); color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-module-platform); font: inherit; font-size: 12px; }
.dgp-dock-back { flex: none; height: 32px; padding: 0 10px; border: 0; border-radius: var(--dsw-radius-xs); color: var(--dsw-alias-label-secondary); background: transparent; font: inherit; font-size: 12px; cursor: pointer; }
.dgp-dock-back:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dgp-dock-select:focus-visible, .dgp-dock-back:focus-visible { outline: 2px solid var(--dsw-alias-label-primary); outline-offset: 2px; }
.dgp-dock-select:disabled { opacity: .5; cursor: wait; }
.dgp-dock-notice { flex: none; padding: 8px 20px; font-size: 12px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dgp-dock-body { display: flex; flex: 1 1 auto; min-height: 0; min-width: 0; }

/* ===================== 2. 顶栏（36px，无分隔线） ===================== */
.dgp-toolbar {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
  height: 36px;
  padding: 0 6px 0 8px;
}
.dgp-tbar-row { display: flex; align-items: center; gap: 6px; min-width: 0; width: 100%; }
.dgp-spacer { flex: 1 1 auto; min-width: 0; }

/* 计数小胶囊（模式分段按钮上的数字） */
.dgp-pill-count {
  flex: none;
  min-width: 14px;
  padding: 0 3px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--ds-font-family-code);
  font-size: 10px;
  line-height: 14px;
  text-align: center;
}

/* 分段控件（变更 | 文件） */
.dgp-seg { display: inline-flex; flex: none; align-items: center; gap: 2px; }
.dgp-seg-btn {
  height: 24px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: 0 0;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}
.dgp-seg-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dgp-seg-btn[data-active="true"], .dgp-seg-btn[aria-pressed="true"] {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-module-platform);
}

/* 工具按钮（28×28 / 图标 15×15） */
.dgp-iconbtn {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: 0 0;
  color: var(--dsw-alias-label-secondary);
  line-height: 1;
  cursor: pointer;
}
.dgp-iconbtn:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-hover);
}
.dgp-iconbtn[data-active="true"], .dgp-iconbtn[aria-pressed="true"],
.dgp-iconbtn[data-active="true"], .dgp-iconbtn[aria-pressed="true"] {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-hover);
}
.dgp-iconbtn:disabled { opacity: .4; cursor: default; }
.dgp-iconbtn[data-busy="true"] svg { animation: dgp-spin 1s linear infinite; }
.dgp-iconbtn:focus-visible, .dgp-btn:focus-visible,
.dgp-seg-btn:focus-visible, .dgp-input:focus-visible,
.dgp-row:focus-visible, .dgp-group-head:focus-visible,
.dgp-repolist-toggle:focus-visible, .dgp-menu-item:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -1px;
}
@keyframes dgp-spin { from { transform: rotate(0); } to { transform: rotate(360deg); } }

/* 通用按钮：无描边，用底色分层（hover 只加深一档） */
.dgp-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
  white-space: nowrap;
}
.dgp-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-3); }
.dgp-btn:disabled { opacity: .45; cursor: default; }
.dgp-btn[data-variant="primary"] {
  background: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-label-primary-inverted);
}
/* 主按钮 hover 必须在这里再声明一次底色：
   通用规则 .dgp-btn:hover:not(:disabled) 的权重 (0,3,0) 高于
   .dgp-btn[data-variant="primary"] 的 (0,2,0)，只写 filter 的话底色会被那条通用规则
   换成中性 hover 层，而文字仍是反色 —— 日间是白字压浅层、夜间是黑字压深层，
   两边都会变成「指针一移上去按钮就消失」。底色和文字必须成对声明，
   hover、禁用、日间、夜间才对齐。 */
.dgp-btn[data-variant="primary"]:hover:not(:disabled) {
  background: var(--dsw-alias-state-business-primary);
  filter: brightness(1.06);
}
.dgp-btn[data-variant="ghost"] { background: 0 0; }
.dgp-btn[data-variant="ghost"]:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dgp-btn[data-variant="danger"] { background: 0 0; color: var(--dsw-alias-state-error-primary); }
.dgp-btn[data-size="sm"] { height: 24px; padding: 0 8px; font-size: 11px; border-radius: var(--dsw-radius-xs); }

/* 搜索框 */
.dgp-filter { display: flex; flex: none; align-items: center; gap: 6px; padding: 2px 8px 6px; }
.dgp-search { position: relative; display: flex; align-items: center; flex: 1 1 auto; min-width: 0; }
.dgp-search > .dgp-ico { position: absolute; left: 7px; color: var(--dsw-alias-label-tertiary); pointer-events: none; }
.dgp-input {
  width: 100%;
  height: 26px;
  padding: 0 24px 0 26px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
}
.dgp-input:focus { background: var(--dsw-alias-bg-layer-3); }
.dgp-input::placeholder { color: var(--dsw-alias-label-tertiary); }
.dgp-search-clear {
  position: absolute;
  right: 3px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: 0 0;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
.dgp-search-clear:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }
.dgp-hint { padding: 4px 10px; color: var(--dsw-alias-label-tertiary); font-size: 11px; }

/* ===================== 3. 主区：左列 + 分裂条 + 右栏 ===================== */
.dgp-body { display: flex; flex: 1 1 auto; min-height: 0; min-width: 0; }
.dgp-pane-left { display: flex; flex: none; flex-direction: column; width: var(--dgp-left-width, 264px); min-width: 180px; min-height: 0; }
.dgp-pane-right { display: flex; flex: 1 1 auto; flex-direction: column; min-width: 0; min-height: 0; }
/* 变更模式左栏：储存库 + 提交框 + 变更列表（列表自己滚动） */
.dgp-changes { display: flex; flex: 1 1 auto; flex-direction: column; min-height: 0; }

/* 「储存库」区域 */
.dgp-repolist { display: flex; flex: none; flex-direction: column; padding-bottom: 2px; }
.dgp-repolist-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  margin-inline: 6px;
  padding-block: 4px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}
.dgp-repolist-actions { display: flex; flex: none; align-items: center; gap: 4px; margin-inline-start: auto; }
.dgp-repolist-actions > .dgp-iconbtn {
  inline-size: auto;
  block-size: auto;
  min-inline-size: 24px;
  min-block-size: 24px;
  font: inherit;
  font-size: 11px;
}
.dgp-repolist-actions > .dgp-repolist-filter { gap: 4px; padding-inline: 6px; }
.dgp-repolist-filter[aria-pressed="true"] { color: var(--dsw-alias-state-business-primary); }
.dgp-repolist-filter[aria-pressed="true"] .dgp-ico { stroke-width: 2.5; }
.dgp-repolist-note { margin: 4px 6px; padding: 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; overflow-wrap: anywhere; }
.dgp-repolist-toggle {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  gap: 4px;
  min-width: 0;
  min-block-size: 24px;
  padding: 0 4px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: 0 0;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: .01em;
  text-align: left;
  cursor: pointer;
}
.dgp-repolist-toggle:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dgp-repolist-title { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dgp-repolist-rows { padding-block: 4px; }
.dgp-repo-row { min-height: 26px; padding-top: 3px; padding-bottom: 3px; }
.dgp-repo-row > .dgp-ico { color: var(--dsw-alias-label-tertiary); }
.dgp-repo-hidden-label { flex: none; font-size: 10px; color: var(--dsw-alias-label-secondary); }
/* 已隐藏的行：弱化，明确「它现在不在列表里」 */
.dgp-repo-row[data-hidden="true"] .dgp-name { color: var(--dsw-alias-label-secondary); }
/* 当前分支：贴在仓库行最右侧的按钮。只有点它才打开分支菜单，点仓库名只选中仓库。 */
.dgp-repo-branch {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 45%;
  margin-left: auto;
  padding: 1px 6px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  line-height: 18px;
  cursor: pointer;
}
.dgp-repo-branch:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dgp-repo-branch:focus-visible { outline: none; background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
/* 行上的改动规模：文件数 + 增删行数（有改动才出现，编号用等宽） */
.dgp-repo-stats {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 3px;
  max-width: 42%;
  padding-left: 4px;
  overflow: hidden;
  white-space: nowrap;
  font-family: var(--ds-font-family-code);
  font-size: 10px;
  line-height: 1;
  color: var(--dsw-alias-label-tertiary);
}
.dgp-repo-stats > .dgp-ico { flex: none; opacity: .8; }
.dgp-repo-stats-files { color: var(--dsw-alias-label-secondary); }
.dgp-repo-stats .dgp-add,
.dgp-repo-stats .dgp-del { font-size: 10px; }
.dgp-repo-conflict { color: var(--dsw-alias-state-warn-label); font-weight: 600; }

/* 分支菜单里的筛选框（分支多时才出现） */
.dgp-branch-filter {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px 6px;
}
.dgp-branch-filter > .dgp-ico { flex: none; color: var(--dsw-alias-label-tertiary); }
.dgp-branch-filter > .dgp-input { flex: 1 1 auto; min-width: 0; height: 24px; padding: 0 6px; }
/* 分支条目：本地 / 远程 两个小标签，亮 = 有，暗 = 没有 */
.dgp-menu-badges { display: inline-flex; gap: 4px; flex: none; }
.dgp-menu-badge {
  padding: 0 5px;
  border-radius: var(--dsw-radius-xs);
  font-size: 10px;
  line-height: 15px;
  color: var(--dsw-alias-label-tertiary);
  background: transparent;
  border: 1px solid var(--dsw-alias-border-l1);
}
.dgp-menu-badge[data-active="true"] {
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-module-platform);
}

/* 分支菜单底部：创建区（名字 + 创建基准 + 是否切换 + 现状提示 + 撞车出口） */
.dgp-branch-create {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 4px 4px 2px;
}
.dgp-branch-create-row { display: flex; align-items: center; gap: 4px; }
.dgp-branch-create-row > .dgp-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 24px;
  padding: 0 8px;
  font-family: var(--ds-font-family-code);
  font-size: 11px;
}
.dgp-branch-create-row > .dgp-btn { flex: none; }
/* 基准选择与「创建后切换」同排：两者都是「怎么建」的参数，放一起才读得通 */
.dgp-branch-create-opts { display: flex; align-items: center; gap: 6px; min-width: 0; }
.dgp-branch-base-label { flex: none; font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.dgp-branch-base {
  flex: 1 1 auto;
  min-width: 0;
  height: 22px;
  padding: 0 4px;
  font-family: var(--ds-font-family-code);
  font-size: 11px;
}
.dgp-branch-check {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
  cursor: pointer;
}
.dgp-branch-check > input { margin: 0; }
.dgp-branch-check:has(> input:disabled) { opacity: .5; cursor: default; }
/* 撞车：不是错误条，而是「换个选择」的提示块 */
.dgp-branch-blocked { display: flex; flex-direction: column; gap: 4px; }
.dgp-branch-blocked .dgp-branch-hint { white-space: pre-line; }
.dgp-branch-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 4px; }
.dgp-addform { display: flex; flex-direction: column; gap: 4px; padding: 4px 8px 8px; }
.dgp-addform-path { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.dgp-addform-path > .dgp-input { flex: 1 1 120px; min-width: 0; padding: 0 8px; }
.dgp-addform-path > .dgp-btn { flex: none; }
.dgp-addform-actions { display: flex; justify-content: flex-end; gap: 6px; }
.dgp-list {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  padding: 2px 2px 8px 0;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}
.dgp-divider {
  position: relative;
  z-index: 1;
  flex: none;
  width: 0;
  cursor: col-resize;
  touch-action: none;
}
.dgp-divider::before {
  content: "";
  position: absolute;
  top: 0; bottom: 0; left: -.25px;
  width: .5px;
  background: var(--dsw-alias-border-l4);
}
.dgp-divider::after {
  content: "";
  position: absolute;
  inset: 0 -4px;
  background: linear-gradient(to bottom, transparent, var(--dsw-alias-label-caption) 50%, transparent) center / 1px 100% no-repeat;
  opacity: 0;
  transition: opacity .12s ease-out;
}
.dgp-divider:hover::after, .dgp-divider[data-dragging="true"]::after,
.dgp-divider:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }

/* ===================== 4. 左列：分组与行 ===================== */
.dgp-level { margin: 0; padding: 0; list-style: none; }
.dgp-item { margin: 0; padding: 0; }
/* 左侧栏底部入口：宽栏时图标 + 文案，56px 图标条时只有图标 */
.dgp-dockbtn {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  width: 100%;
  min-width: 0;
  height: 36px;
  margin: 0;
  padding: 0 8px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  cursor: pointer;
  position: relative;
}
.dgp-dockbtn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dgp-dockbtn:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
.dgp-dockbtn > svg { flex: none; }
.dgp-dockbtn-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dgp-dockbtn[data-wide="false"] { flex: none; justify-content: center; width: 36px; height: 36px; padding: 0; }
.dgp-dockbtn-failed {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--dsw-alias-state-error-primary);
}
/* 仓库行：高亮框在整个行上（仓库名 + 分支按钮），分支按钮贴在框内右侧 */
.dgp-repo-wrap {
  border-radius: var(--dsw-radius-xs);
  padding-right: 2px;
}
.dgp-repo-wrap:hover,
.dgp-repo-wrap[data-active="true"] { background: var(--dsw-alias-interactive-bg-hover); }
/* 行按钮自己不再画背景：否则高亮到分支按钮前面就断了，看起来像框外的黑块 */
.dgp-repo-wrap > .dgp-row:hover,
.dgp-repo-wrap > .dgp-row[data-active="true"] { background: transparent; }
.dgp-repo-wrap > .dgp-repo-branch {
  flex: 0 0 auto;
  max-width: 48%;
  margin: 0 4px 0 auto;
}
.dgp-row-wrap {
  display: flex;
  align-items: center;
  min-width: 0;
}
.dgp-row-wrap > .dgp-row { flex: 1 1 auto; min-width: 0; width: auto; }
.dgp-row {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 28px;
  padding: 4px 10px 4px calc(4px + var(--dgp-depth, 0) * 14px);
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: 0 0;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  content-visibility: auto;
  contain-intrinsic-size: auto 28px;
}
.dgp-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
/* 选中态只靠背景色区分：不加左侧色条、不加描边 */
.dgp-row[data-active="true"], .dgp-row[aria-selected="true"] {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dgp-row[data-kind="dir"] { color: var(--dsw-alias-label-secondary); }
.dgp-row[data-cursor="true"] { background: var(--dsw-alias-interactive-bg-hover); }
/*
 * 变更行（有行尾动作的那些行）：高亮画在**整行容器**上，行内按钮不再自己画。
 *
 * 行尾动作是行按钮的兄弟节点（按钮里不能再放按钮），如果高亮还留在行按钮上，
 * 动作就落在选中背景之外，看着像飘在行右边的两个孤立图标。
 * 容器的悬停 / 选中 / 键盘游标三种状态都在这里画，动作与文字共享同一块背景。
 */
.dgp-change-row { border-radius: var(--dsw-radius-xs); }
.dgp-change-row:hover,
.dgp-change-row:has(> .dgp-row[data-active="true"]),
.dgp-change-row:has(> .dgp-row[data-cursor="true"]) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dgp-change-row > .dgp-row,
.dgp-change-row > .dgp-row:hover,
.dgp-change-row > .dgp-row[data-active="true"],
.dgp-change-row > .dgp-row[aria-selected="true"],
.dgp-change-row > .dgp-row[data-cursor="true"] {
  background: transparent;
}
/* 动作自己的悬停片要比整行高亮更实一档，否则在已高亮的行上等于没反应 */
.dgp-change-row .dgp-row-action:hover { background: var(--dsw-alias-bg-layer-2); }
.dgp-caret, .dgp-group-caret {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  color: var(--dsw-alias-label-tertiary);
  transition: transform .12s ease-out;
}
.dgp-caret[data-open="true"], .dgp-group-caret[data-open="true"] { transform: rotate(90deg); }
.dgp-caret svg, .dgp-group-caret svg { width: 12px; height: 12px; }
.dgp-name {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-primary);
}
.dgp-name-dir { color: var(--dsw-alias-label-secondary); }
/* 列表模式：文件名优先，父路径吃掉剩余宽度并截断（树形里路径只是补充说明） */
.dgp-list[data-view="list"] .dgp-sub { flex: 1 1 auto; }
.dgp-sub {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
}
.dgp-meta {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--ds-font-family-code);
  font-size: 11px;
}
.dgp-add { color: var(--dsw-alias-state-success-primary); }
.dgp-del { color: var(--dsw-alias-state-error-primary); }

/* 行尾暂存 / 取消暂存：默认收起，悬停或键盘聚焦所在行时出现（VS Code 的行为） */
.dgp-row-action {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-left: 2px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  opacity: 0;
}
.dgp-row-wrap:hover .dgp-row-action,
.dgp-row-wrap:focus-within .dgp-row-action,
.dgp-row-action:focus-visible { opacity: 1; }
.dgp-row-action:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dgp-row-action[data-busy='true'] { opacity: .5; cursor: default; }
.dgp-row-action:disabled { cursor: default; }
/* 行尾动作组：退回 + 暂存并排（两个动作都属于「工作区的那一半」） */
.dgp-row-actions { display: flex; flex: none; align-items: center; gap: 2px; }
.dgp-row-wrap > .dgp-row-actions { margin-right: 6px; }
/* 退回是破坏性动作：悬停用错误色，和暂存的普通高亮区分开 */
.dgp-row-action[data-dgp-action="discard"]:hover:not(:disabled) { color: var(--dsw-alias-state-error-primary); }

/* 退回确认：就地展开一行（与分支删除的确认同一套做法），不弹模态 */
.dgp-row-confirm {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 2px 8px 6px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
}
.dgp-row-confirm-text { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1.5; }
.dgp-row-confirm-actions { display: flex; gap: 6px; }

/* 状态字母 M/A/D/R/C/T/U/? */
/* 状态字母：只上色、不铺底（一排彩色小方块太碎） */
.dgp-status-letter {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 13px;
  height: 16px;
  font-family: var(--ds-font-family-code);
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  color: var(--dsw-alias-label-tertiary);
}
.dgp-status-letter[data-status="M"] { color: var(--dsw-alias-state-warn-label); }
.dgp-status-letter[data-status="A"] { color: var(--dsw-alias-state-success-primary); }
.dgp-status-letter[data-status="D"] { color: var(--dsw-alias-state-error-primary); }
.dgp-status-letter[data-status="R"], .dgp-status-letter[data-status="C"] {
  color: var(--dsw-alias-state-business-primary);
}
.dgp-status-letter[data-status="T"] { color: var(--dsw-alias-label-secondary); }
.dgp-status-letter[data-status="U"] { color: var(--dsw-alias-state-error-secondary); }
.dgp-status-letter[data-status="?"] { color: var(--dsw-alias-state-success-secondary); }

/* 分组头 */
.dgp-group { display: flex; flex-direction: column; }
.dgp-group-head {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  height: 26px;
  margin-top: 2px;
  padding: 0 8px 0 4px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: 0 0;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: .01em;
  text-align: left;
  cursor: pointer;
}
.dgp-group-head:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dgp-group-head-wrap { display: flex; align-items: center; }
.dgp-group-head-wrap > .dgp-group-head { flex: 1 1 auto; min-width: 0; width: auto; }
.dgp-group-action {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-right: 6px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  opacity: 0;
}
.dgp-group-head-wrap:hover .dgp-group-action,
.dgp-group-head-wrap:focus-within .dgp-group-action,
.dgp-group-action:focus-visible { opacity: 1; }
.dgp-group-action:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dgp-group-action[data-busy='true'] { opacity: .5; cursor: default; }
.dgp-group-title { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dgp-group-count {
  flex: none;
  min-width: 12px;
  padding: 0 2px;
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--ds-font-family-code);
  font-size: 10px;
  font-weight: 500;
  line-height: 15px;
  text-align: center;
}

/* 提交框：位于变更列表最上方，输入框右侧内嵌生成按钮 */
.dgp-commit {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: 6px;
  padding: 8px 8px 6px;
}
.dgp-commit-input-wrap { position: relative; }
.dgp-commit-input {
  width: 100%;
  min-height: 52px;
  max-height: 160px;
  padding: 6px 30px 6px 8px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  line-height: 1.5;
  /* 高度由内容决定（CommitBox 里按 scrollHeight 算，两行起步、到上限改滚动） */
  resize: none;
  overflow-y: auto;
}
.dgp-commit-input:focus { outline: none; background: var(--dsw-alias-bg-layer-3); }
.dgp-commit-tools {
  position: absolute;
  top: 4px;
  right: 4px;
  display: flex;
  gap: 2px;
}
.dgp-commit-generate,
.dgp-commit-run {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
.dgp-commit-generate:hover,
.dgp-commit-run:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dgp-commit-generate[data-busy='true'] { opacity: .5; cursor: default; }
.dgp-commit-run:disabled { opacity: .35; cursor: not-allowed; }
/* 两个图标出现时给输入框右侧留出位置，文字不会被按钮压住 */
.dgp-commit-input-wrap[data-actions='two'] .dgp-commit-input { padding-right: 58px; }
/* 动作行：左边一行状态（提示 / 进度 / 结果），右边「创建 PR」 */
.dgp-commit-actions { display: flex; align-items: center; gap: 8px; min-height: 24px; }
.dgp-commit-status {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
}
.dgp-commit-status[data-tone="info"] { color: var(--dsw-alias-label-secondary); }
.dgp-commit-status[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }
.dgp-commit-status-text { min-width: 0; }
/* 错误提示：换行 + 最多 5 行（完整内容仍在 title 上），别让一句「余额不足，去充值或换模型」被省略号吃掉 */
.dgp-commit-status[data-wrap="true"] { align-items: flex-start; }
.dgp-commit-status[data-wrap="true"] .dgp-commit-status-text {
  display: -webkit-box;
  -webkit-line-clamp: 5;
  -webkit-box-orient: vertical;
  overflow: hidden;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.55;
}
.dgp-commit-settings { flex: none; }
.dgp-commit-status .dgp-spinner { width: 11px; height: 11px; border-width: 1.2px; }

/* 设置页 */
.dgp-settings { display: flex; flex-direction: column; gap: 14px; padding: 14px 12px; max-width: 520px; }
.dgp-settings-head { display: flex; align-items: center; gap: 8px; }
.dgp-settings-title { margin: 0; font-size: 13px; font-weight: 600; }
.dgp-settings-field { display: flex; flex-direction: column; gap: 6px; }
.dgp-input.dgp-ignore-paths { height: auto; min-height: 4.5rem; padding: 6px 8px; resize: vertical; }
.dgp-settings-label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dgp-settings-hint { margin: 0; font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.dgp-select {
  height: 30px;
  max-width: 420px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
}

.dgp-note { margin: 0; padding: 4px 10px; color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.dgp-note[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }

/* ===================== 5. 右栏查看器 ===================== */
.dgp-viewer { display: flex; flex: 1 1 auto; flex-direction: column; min-width: 0; min-height: 0; }
.dgp-viewer-head {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 6px 0 10px;
}
.dgp-viewer-title {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 20px;
}
.dgp-viewer-sub {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 6px;
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  line-height: 18px;
}
.dgp-viewer-actions { display: inline-flex; flex: none; align-items: center; gap: 2px; margin-left: auto; }
.dgp-scroll {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}

.dgp-media-body, .dgp-media-side {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
.dgp-media-tools, .dgp-media-caption {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--dsw-alias-border-primary);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
}
.dgp-media-tools [aria-pressed="true"] { background: var(--dsw-alias-bg-skeleton); }
.dgp-media-data { margin-left: auto; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); }
.dgp-media-caption a { text-decoration: none; }
.dgp-media-sides {
  display: grid;
  grid-template: minmax(0, 1fr) / minmax(0, 1fr);
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
}
.dgp-media-container { container-type: inline-size; }
.dgp-media-versions { display: flex; flex-wrap: wrap; gap: 2px; }
.dgp-media-tools[data-image-compare="true"] .dgp-media-versions { display: none; }
.dgp-media-sides[data-compare="true"] { grid-template: minmax(0, 1fr) / minmax(0, 1fr) minmax(0, 1fr); }
.dgp-media-sides[data-compare="true"] > .dgp-media-side + .dgp-media-side { border-left: 1px solid var(--dsw-alias-border-primary); }
@container (max-width: 480px) {
  .dgp-media-tools[data-image-compare="true"] .dgp-media-versions { display: flex; }
  .dgp-media-sides[data-compare="true"] { grid-template-columns: minmax(0, 1fr); }
  .dgp-media-sides[data-compare="true"] > .dgp-media-side + .dgp-media-side { border-left: 0; }
  .dgp-media-sides[data-compare="true"][data-active="after"] > :first-child,
  .dgp-media-sides[data-compare="true"][data-active="before"] > :last-child { display: none; }
}
.dgp-media-image-wrap { position: relative; display: grid; flex: 1; min-height: 0; padding: 10px; place-items: center; overflow: auto; }
.dgp-media-image-wrap > img:not([hidden]) { display: block; }
.dgp-media-image-wrap[data-original="false"] > img:not([hidden]) { position: absolute; inset: 10px; width: calc(100% - 20px); height: calc(100% - 20px); object-fit: scale-down; }
.dgp-media-image-wrap[data-original="true"] { display: block; }
.dgp-pdf-scroll { display: grid; grid-template-columns: minmax(0, 1fr); flex: 1; min-height: 0; padding: 8px; overflow: auto; scrollbar-gutter: stable; overscroll-behavior: contain; background: var(--dsw-alias-bg-skeleton); }
.dgp-pdf-area { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.dgp-pdf-area > canvas:not([hidden]) { display: block; flex: none; margin-inline: auto; }
.dgp-pdf-page { font-variant-numeric: tabular-nums; text-align: center; }
.dgp-pdf-zoom { margin-left: auto; border: 1px solid var(--dsw-alias-border-primary); border-radius: var(--dsw-radius-xs); color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-module-platform); font: inherit; }
.dgp-pdf-scroll:focus-visible, .dgp-pdf-zoom:focus-visible, .dgp-media-image-wrap:focus-visible { outline: 2px solid var(--dsw-alias-label-primary); outline-offset: -2px; }

/* ===================== 6. diff ===================== */
.dgp-diff {
  --dgp-empty-fill: var(--dsw-alias-bg-skeleton);
  flex: 1 1 auto;
  min-height: 0;
  padding: 8px 0 16px;
  font-family: var(--ds-font-family-code);
  font-size: var(--dsh-code-font-size, 12px);
  line-height: 22px;
}
.dgp-hunk { margin-bottom: 6px; }
.dgp-hunk-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-height: 22px;
  padding: 2px 16px;
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  white-space: pre;
  user-select: none;
}
.dgp-hunk-section { color: var(--dsw-alias-label-caption); opacity: .85; }
.dgp-hunk-head::before, .dgp-hunk-head::after {
  content: "";
  flex: 1 1 auto;
  height: .5px;
  background: var(--dsw-alias-border-l1);
}
.dgp-hunk-head > * { flex: none; }

.dgp-diff-row {
  display: grid;
  grid-template-columns: var(--dgp-gutter-w) var(--dgp-gutter-w) 1.4em minmax(0, 1fr);
  min-height: 22px;
  line-height: 22px;
  white-space: pre;
}
.dgp-ln {
  padding: 0 6px 0 0;
  color: var(--dsw-alias-label-tertiary);
  text-align: right;
  user-select: none;
  font-variant-numeric: tabular-nums;
}
.dgp-marker { text-align: center; user-select: none; opacity: .85; }
.dgp-diff-text { padding-right: 16px; color: var(--dsw-alias-label-secondary); }
.dgp-diff-row[data-kind="add"], .dgp-diff-cell[data-kind="add"] {
  --dgp-gutter: var(--dsw-alias-file-diff-added-gutter);
  --dgp-marker: var(--dsw-alias-file-diff-added-marker, var(--dsw-alias-state-success-primary));
  background: var(--dsw-alias-file-diff-added-bg, color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent));
}
.dgp-diff-row[data-kind="del"], .dgp-diff-cell[data-kind="del"] {
  --dgp-gutter: var(--dsw-alias-file-diff-deleted-gutter);
  --dgp-marker: var(--dsw-alias-file-diff-deleted-marker, var(--dsw-alias-state-error-primary));
  background: var(--dsw-alias-file-diff-deleted-bg, color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent));
}
.dgp-diff-row[data-kind="add"] .dgp-diff-text { color: var(--dsw-alias-label-primary); }
.dgp-diff-row[data-kind="del"] .dgp-diff-text { color: var(--dsw-alias-label-primary); }
.dgp-diff-row[data-kind="add"] .dgp-ln,
.dgp-diff-row[data-kind="del"] .dgp-ln { background: var(--dgp-gutter, transparent); color: var(--dgp-marker); }
.dgp-diff-row[data-kind="add"] .dgp-marker,
.dgp-diff-row[data-kind="del"] .dgp-marker { color: var(--dgp-marker); }
.dgp-diff-row[data-kind="add"] .dgp-marker::before { content: "+"; }
.dgp-diff-row[data-kind="del"] .dgp-marker::before { content: "−"; }
.dgp-diff-row[data-kind="add"] { box-shadow: inset 3px 0 0 var(--dgp-marker); }
.dgp-diff-row[data-kind="del"] { box-shadow: inset 3px 0 0 var(--dgp-marker); }
.dgp-diff-mark {
  border-radius: 2px;
  background: var(--dsw-alias-code-diff-added, color-mix(in srgb, var(--dsw-alias-state-success-primary) 28%, transparent));
  color: inherit;
}
.dgp-diff-row[data-kind="del"] .dgp-diff-mark,
.dgp-diff-col[data-side="old"] .dgp-diff-mark {
  background: var(--dsw-alias-code-diff-deleted, color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent));
}
.dgp-diff-truncated {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 10px 16px;
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--dsw-font-family);
  font-size: 12px;
}

/* split：左右两列，滚动位置由组件同步 */
.dgp-diff-columns {
  display: grid;
  flex: 1 1 auto;
  grid-template-columns: minmax(max-content, 1fr) minmax(max-content, 1fr);
  min-height: 0;
  align-items: start;
}
/* 换行开启后不再需要按内容撑宽，两列等分 */
.dgp-diff[data-wrap="true"] .dgp-diff-columns,
.dgp-diff-columns[data-wrap="true"] { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }

/* 配对行缺失的一侧（另一半是新增或删除）：用极淡的空槽表示「这里没有对应内容」 */
.dgp-diff-row[data-kind="empty"] { background: 0 0; box-shadow: none; }
.dgp-diff-cell[data-empty="true"] {
  background: var(--dgp-empty-fill, var(--dsw-alias-bg-skeleton));
  opacity: .55;
}
.dgp-diff-col { display: flex; flex-direction: column; min-width: 0; overflow: hidden; }
.dgp-diff-col[data-side="old"] { border-right: .5px solid var(--dsw-alias-border-l3); }
.dgp-diff-col .dgp-hunk-head { padding: 2px 10px; }
.dgp-diff-cell {
  display: grid;
  grid-template-columns: var(--dgp-gutter-w) minmax(0, 1fr);
  min-height: 22px;
  line-height: 22px;
  white-space: pre;
}
.dgp-diff-cell .dgp-diff-text { padding-right: 10px; }
.dgp-diff-cell[data-kind="empty"] { background: var(--dsw-alias-bg-skeleton); }
.dgp-diff-cell[data-kind="add"] .dgp-marker::before { content: "+"; }
.dgp-diff-cell[data-kind="del"] .dgp-marker::before { content: "−"; }

/* 换行开关 */
.dgp-diff[data-wrap="true"] .dgp-diff-row,
.dgp-diff[data-wrap="true"] .dgp-diff-cell { white-space: pre-wrap; overflow-wrap: anywhere; }
/* ===================== 7. 文件编辑器 =====================
   见文件末尾「文件编辑器」区块（textarea + 行号列 + 脏标记） */

/* ===================== 8. 状态位 ===================== */
/* 空/加载/错误：在容器里垂直水平都居中（不靠 height:100%，避免在滚动容器里错位） */
.dgp-state {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 0;
  padding: 20px;
  color: var(--dsw-alias-label-secondary);
  text-align: center;
  line-height: 1.6;
}
.dgp-state-icon { flex: none; margin-bottom: 2px; color: var(--dsw-alias-label-tertiary); opacity: .5; }
.dgp-state-title { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 500; }
.dgp-state-desc { margin: 0; max-width: 32ch; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.dgp-state-actions { display: flex; align-items: center; gap: 8px; margin-top: 6px; }
.dgp-spinner {
  display: inline-block;
  flex: none;
  width: 14px;
  height: 14px;
  border: 1.5px solid var(--dsw-alias-border-l3);
  border-top-color: var(--dsw-alias-state-business-primary);
  border-radius: 50%;
  animation: dgp-spin .8s linear infinite;
}
.dgp-skeleton { display: flex; flex-direction: column; padding: 6px 8px; }
.dgp-skel-row { display: flex; align-items: center; gap: 8px; min-height: 30px; padding: 5px 4px; }
.dgp-skel-dot {
  flex: none;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--dsw-alias-bg-skeleton);
  animation: dgp-pulse 2s cubic-bezier(.36, 0, .64, 1) infinite;
}
.dgp-skel-bar { height: 11px; border-radius: var(--dsw-radius-xs); background: var(--dsw-alias-bg-skeleton); animation: dgp-pulse 2s cubic-bezier(.36, 0, .64, 1) infinite; }
@keyframes dgp-pulse { 0% { opacity: 1; } 40% { opacity: .55; } 80%, 100% { opacity: 1; } }
.dgp-inline-note {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 6px 8px;
  padding: 5px 8px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 1.5;
}
.dgp-inline-note[data-tone="warn"] { color: var(--dsw-alias-state-warn-label); }
/* 错误条：一条提示 + 右侧「重试」按钮 */
.dgp-errorbar { display: flex; align-items: center; gap: 6px; padding-right: 8px; }
.dgp-errorbar > .dgp-inline-note { flex: 1 1 auto; min-width: 0; margin: 8px 0 8px 10px; }
.dgp-inline-note[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }

/* ===================== 9. 菜单 ===================== */
.dgp-menu-scrim { position: fixed; inset: 0; z-index: 2147483000; }
.dgp-menu-scrim[data-context="true"] { pointer-events: none; }
.dgp-menu-scrim[data-context="true"] > .dgp-menu { pointer-events: auto; }
.dgp-menu {
  position: fixed;
  z-index: 2147483001;
  min-width: 200px;
  max-width: 320px;
  max-height: 60vh;
  padding: 4px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--dsw-shadow-md, 0 8px 24px rgba(0, 0, 0, .18));
  overflow: auto;
  overscroll-behavior: contain;
}
.dgp-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 28px;
  padding: 4px 8px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: 0 0;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.dgp-menu-item:hover:not(:disabled), .dgp-menu-item[data-highlight="true"] { background: var(--dsw-alias-interactive-bg-hover); }
.dgp-menu-item:disabled { opacity: .45; cursor: default; }
.dgp-menu-item[data-checked="true"] .dgp-menu-check { color: var(--dsw-alias-state-business-primary); }
.dgp-menu-item-main { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dgp-menu-item-sub { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.dgp-menu-label { padding: 6px 8px 4px; color: var(--dsw-alias-label-tertiary); font-size: 11px; font-weight: 600; }
.dgp-menu-sep { height: .5px; margin: 4px 6px; background: var(--dsw-alias-border-l2); }

/* ===================== 10. 自适应 ===================== */
@media (prefers-reduced-motion: reduce) {
  .dgp-spinner { animation-duration: 2.4s; }
  .dgp-skel-dot, .dgp-skel-bar { animation: none; }
  .dgp-caret, .dgp-group-caret, .dgp-divider::after { transition: none; }
}
@media (pointer: coarse) {
  .dgp-row, .dgp-group-head { min-height: 40px; }
  .dgp-iconbtn { width: 32px; height: 32px; }
  .dgp-repolist-actions > .dgp-iconbtn, .dgp-repolist-toggle { min-block-size: 36px; min-inline-size: 32px; }
  .dgp-divider::after { inset: 0 -10px; }
  /* 触屏没有悬停，行尾与分组头的按钮必须一直在 */
  .dgp-row-action, .dgp-group-action { opacity: 1; }
}

/* ==================================================================
   会话标题栏按钮（conversation.session.header.actions）
   一颗紧凑的图标+文字按钮，尺寸/圆角跟随标题栏控件，深浅色都用令牌取色
   ================================================================== */

.dgp-headerbtn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font: inherit;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, color 120ms ease;
}

.dgp-headerbtn:hover {
  background: var(--dsw-alias-bg-layer-3, rgba(127, 127, 127, 0.12));
  color: var(--dsw-alias-label-primary, inherit);
}

.dgp-headerbtn[data-failed="true"] { color: var(--dsw-alias-state-error-primary); }
.dgp-headerbtn:active {
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.18));
}

.dgp-headerbtn:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 1px;
}

.dgp-headerbtn[data-busy='true'] { opacity: 0.6; pointer-events: none; }

.dgp-headerbtn svg { flex: none; }

.dgp-headerbtn-label { font-size: 12px; }

/* 标题栏很窄时只留图标，避免挤掉会话标题 */
@media (max-width: 720px) {
  .dgp-headerbtn-label { display: none; }
  .dgp-headerbtn { padding: 0 6px; }
}


/* 插件版本 chip：显示已安装的插件版本，点击 = 检查插件更新（与本仓库的 git 状态无关） */
.dgp-version {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 7px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font-family: var(--dsw-alias-font-mono, ui-monospace, Menlo, Consolas, monospace);
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
}

.dgp-version:hover {
  background: var(--dsw-alias-interactive-bg-hover, transparent);
  color: var(--dsw-alias-label-primary, inherit);
}

.dgp-version[data-busy='true'] { opacity: .6; pointer-events: none; }
.dgp-version:disabled { opacity: .45; cursor: default; }
.dgp-version-text { letter-spacing: .2px; }

/* 检测更新的结果：贴在版本号按钮左边，不单独占一行；空间不够时自己截断 */
.dgp-update-note {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 190px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 16px;
}
.dgp-update-note[data-tone="info"] { color: var(--dsw-alias-label-secondary); }
.dgp-update-note[data-tone="warn"] { color: var(--dsw-alias-state-warn-label); }
.dgp-update-note[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }


/* ==================================================================
   文件编辑器（文件模式右栏）：textarea + 行号列 + 脏标记
   ================================================================== */

.dgp-viewer-editor { display: flex; flex-direction: column; min-height: 0; }
.dgp-python { flex: none; min-width: 0; max-height: 50%; overflow: auto; border-bottom: .5px solid var(--dsw-alias-border-primary); }
.dgp-python-label { flex: none; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dgp-python-console { min-width: 0; }
.dgp-python-toolbar, .dgp-python-debug, .dgp-python-input { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 6px 8px; }
.dgp-python-toolbar .dgp-btn { min-width: 28px; min-height: 28px; }
.dgp-python-environment { flex: 1 1 180px; min-width: 0; max-width: 100%; height: 28px; }
.dgp-python-note { padding: 2px 8px; font-size: 12px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dgp-python-error { padding: 4px 8px; font-size: 12px; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dgp-python-output { margin: 4px 8px; padding: 8px; max-height: 180px; min-height: 48px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--ds-font-family-code); font-size: 12px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-module-platform); }
.dgp-python-input .dgp-input { flex: 1; min-width: 80px; }
.dgp-python input:focus-visible, .dgp-python select:focus-visible, .dgp-python pre:focus-visible { outline: 2px solid var(--dsw-alias-label-primary); outline-offset: -2px; }

.dgp-editor {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  font-family: var(--dsw-alias-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: var(--dsh-code-font-size, 12px);
  line-height: 1.55;
}

.dgp-editor-gutter {
  flex: none;
  overflow: hidden;
  padding: 8px 8px 8px 10px;
  color: var(--dsw-alias-label-tertiary, rgba(127, 127, 127, 0.9));
  text-align: right;
  user-select: none;
}

.dgp-editor-ln { height: 1.55em; }

.dgp-editor-input {
  flex: 1 1 auto;
  min-width: 0;
  margin: 0;
  padding: 8px 12px 8px 10px;
  border: 0;
  outline: none;
  resize: none;
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  line-height: inherit;
  tab-size: 2;
  white-space: pre;
  overflow: auto;
  caret-color: var(--dsw-alias-label-primary, currentColor);
}

.dgp-editor[data-wrap='true'] .dgp-editor-input { white-space: pre-wrap; word-break: break-word; }

.dgp-dirty {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--dsw-alias-label-warning, currentColor);
  font-size: 11px;
}

.dgp-dirty-dot {
  display: inline-block;
  flex: none;
  width: 6px;
  height: 6px;
  margin-left: 6px;
  border-radius: 50%;
  background: currentColor;
}

.dgp-editor-saved {
  color: var(--dsw-alias-label-tertiary, rgba(127, 127, 127, 0.9));
  font-size: 11px;
}

/* PR 详情根容器：沿用 .dgp-detail 的排布，这里只补标题行更紧凑的间距 */
.dgp-pull { gap: 8px; }
/* PR 门禁状态：审查 / 测试 / 合并状态并排一行 */
.dgp-gate { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.dgp-gate-chip {
  padding: 1px 7px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 18px;
}
.dgp-gate-chip[data-gate="review"][data-state="approved"],
.dgp-gate-chip[data-gate="test"][data-state="passed"] { color: var(--dsw-alias-state-success-primary); }
.dgp-gate-chip[data-gate="review"][data-state="changes-requested"] { color: var(--dsw-alias-state-error-primary); }
.dgp-gate-chip[data-state="unknown"] { color: var(--dsw-alias-label-tertiary); }
.dgp-ai-error { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dgp-ai-error > .dgp-detail-failure { margin: 0; }
.dgp-pull-confirm { display: inline-flex; gap: 6px; align-items: center; }
/* 有新版本：版本号按钮提示一下 */
.dgp-version[data-newer="true"] { color: var(--dsw-alias-state-warn-label); }
.dgp-update-note-link {
  border: 0;
  background: transparent;
  cursor: pointer;
  padding: 0 2px;
  font: inherit;
  color: inherit;
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.dgp-update-note-link:hover { text-decoration: underline; }
/* 变更页签：当前分支的 PR 状态卡 */
.dgp-pr-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px;
  border: 1px solid var(--dsw-alias-border-secondary);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-module-platform);
}
.dgp-pr-card-head { display: flex; align-items: baseline; gap: 6px; justify-content: space-between; }
.dgp-pr-card-title { font-size: 12px; font-weight: 500; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dgp-pr-card-status { flex: none; font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.dgp-pr-card-status[data-status="changes"] { color: var(--dsw-alias-state-warn-label); }
.dgp-pr-card-status[data-status="approved"] { color: var(--dsw-alias-state-success-primary); }
.dgp-pr-card-status[data-status="merged"] { color: var(--dsw-alias-state-success-primary); }
.dgp-pr-card-meta { display: flex; gap: 8px; font-size: 11px; color: var(--dsw-alias-label-tertiary); flex-wrap: wrap; }
.dgp-pr-card-unread { color: var(--dsw-alias-state-warn-label); }
.dgp-pr-card-latest { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.dgp-pr-card-actions { display: flex; justify-content: flex-end; }
.dgp-comment-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
/* 创建 PR 表单（右侧面板） */
.dgp-pr-form { display: flex; flex-direction: column; gap: 10px; padding: 4px 2px; overflow-y: auto; }
.dgp-pr-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dgp-pr-row > .dgp-settings-label { min-width: 72px; }
.dgp-pr-row > .dgp-select { min-width: 160px; }
.dgp-pr-body { width: 100%; resize: vertical; font-family: var(--ds-font-family-code); font-size: 12px; line-height: 1.6; }
.dgp-commit-pr { flex: none; }
/* PR 评论：已有对话 + 常驻输入框 */
.dgp-comment-body {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dgp-comment-compose { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
.dgp-ai-draft {
  margin: 0;
  padding: 8px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 240px;
  overflow-y: auto;
}
/* 深度审阅执行步骤：每一步做了什么、耗时、是否失败 */
.dgp-ai-steps { display: flex; flex-direction: column; gap: 2px; margin-top: 6px; }
.dgp-step-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 1px; }
.dgp-step {
  display: flex;
  gap: 8px;
  align-items: baseline;
  font-size: 11px;
  line-height: 1.6;
  color: var(--dsw-alias-label-tertiary);
}
.dgp-step[data-level="warn"] { color: var(--dsw-alias-state-warn-label); }
.dgp-step[data-level="error"] { color: var(--dsw-alias-state-error-primary); }
.dgp-step-time { flex: none; font-family: var(--ds-font-family-code); min-width: 56px; }
.dgp-step-name { flex: none; color: var(--dsw-alias-label-secondary); }
.dgp-step-detail { min-width: 0; overflow-wrap: anywhere; }
/* 深度审阅前的「拉到哪里」确认框 */
.dgp-ai-clone {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-module-platform);
}
.dgp-ai-clone-custom { display: flex; gap: 6px; align-items: center; }
.dgp-ai-clone-custom > .dgp-input { flex: 1 1 auto; min-width: 0; }
/* AI 审阅：平台没返回内容的文件 */
.dgp-ai-skipped { display: flex; flex-direction: column; gap: 2px; }
.dgp-skipped-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; }
.dgp-skipped-item {
  display: flex;
  gap: 8px;
  align-items: baseline;
  font-size: 11px;
}
.dgp-skipped-name {
  font-family: var(--ds-font-family-code);
  color: var(--dsw-alias-label-secondary);
  min-width: 0;
}
.dgp-skipped-size { flex: none; color: var(--dsw-alias-label-tertiary); }
/* AI 审阅：总评 + 编号问题清单 + 评论草稿 */
.dgp-ai-summary {
  margin: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
}
.dgp-findings {
  margin: 6px 0 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dgp-finding {
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-module-platform);
  border-left: 2px solid var(--dsw-alias-border-l1);
}
.dgp-finding[data-severity="blocker"] { border-left-color: var(--dsw-alias-state-error-primary); }
.dgp-finding[data-severity="major"] { border-left-color: var(--dsw-alias-state-error-primary); }
.dgp-finding[data-severity="minor"] { border-left-color: var(--dsw-alias-label-tertiary); }
.dgp-finding-head { display: flex; align-items: center; gap: 6px; }
.dgp-finding-no {
  flex: none;
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.dgp-severity {
  flex: none;
  padding: 0 5px;
  border-radius: var(--dsw-radius-xs);
  font-size: 10px;
  line-height: 15px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  border: 1px solid var(--dsw-alias-border-l1);
}
.dgp-severity[data-severity="blocker"],
.dgp-severity[data-severity="major"] {
  color: var(--dsw-alias-state-error-primary);
  border-color: var(--dsw-alias-state-error-primary);
}
.dgp-finding-title { font-size: 12px; color: var(--dsw-alias-label-primary); }
.dgp-finding-loc {
  margin-top: 2px;
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.dgp-finding-detail,
.dgp-finding-fix {
  margin-top: 3px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
  white-space: pre-wrap;
}
.dgp-finding-fix { color: var(--dsw-alias-label-primary); }
.dgp-ai-comment { margin-top: 8px; display: flex; flex-direction: column; gap: 4px; }
.dgp-ai-comment-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dgp-ai-textarea {
  width: 100%;
  /* 高度由内容决定（组件里按行数算），这里只兜住范围与滚动 */
  min-height: 138px;
  max-height: 60vh;
  overflow-y: auto;
  resize: none;
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 1.6;
}

/* PR 详情：正文与操作区 */
.dgp-pull-body {
  margin: 0;
  max-height: 240px;
  padding: 8px 10px;
  overflow: auto;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  line-height: 1.6;
  white-space: pre-wrap;
}
.dgp-pull-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 4px; }
.dgp-pull-note { flex: 1 1 200px; min-width: 0; height: 26px; }
.dgp-pull-method { flex: none; width: 132px; height: 24px; }
.dgp-pull-check { display: inline-flex; align-items: center; gap: 4px; color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dgp-pull-verdict {
  flex: none;
  padding: 0 5px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-tertiary);
  font-size: 10px;
  line-height: 15px;
}
.dgp-pull-verdict[data-state="APPROVED"] { color: var(--dsw-alias-state-success-primary); }
.dgp-pull-verdict[data-state="CHANGES_REQUESTED"] { color: var(--dsw-alias-state-error-primary); }
/* PR 详情 · 变动的文件：一行一个文件，点开就地看 diff（不再跳走或整页刷新） */
.dgp-pull-files { display: flex; flex-direction: column; gap: 1px; margin: 0; padding: 0; list-style: none; }
.dgp-pull-file { display: flex; flex-direction: column; min-width: 0; border-radius: var(--dsw-radius-xs); }
.dgp-pull-file-row {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 28px;
  padding: 0 6px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: 0 0;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dgp-pull-file-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dgp-pull-file-row:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}
.dgp-pull-file-name {
  flex: 1 1 auto;
  min-width: 0;
  font-family: var(--ds-font-family-code);
  font-size: 12px;
}
.dgp-pull-file-stat { display: inline-flex; flex: none; gap: 6px; font-size: 11px; font-variant-numeric: tabular-nums; }
.dgp-pull-file-diff {
  display: flex;
  flex-direction: column;
  min-height: 0;
  max-height: 460px;
  margin: 2px 0 6px;
  overflow: hidden;
  border: .5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
}
.dgp-pull-file-diff > .dgp-viewer { min-height: 0; }
.dgp-pull-file-diff > .dgp-detail-meta { margin: 8px; }
.dgp-pull-file-error { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 8px; }
.dgp-pull-file-error > .dgp-detail-failure { flex: 1 1 100%; }
.dgp-detail-notice { margin: 0; color: var(--dsw-alias-state-success-primary); font-size: 11px; }
/* 日常同步只保留状态与一个动作；远端已删除时单独显示收尾说明。 */
.dgp-push-hint {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0 8px 6px;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
}
.dgp-push-hint-title { margin: 0; font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dgp-push-hint-why { margin: 0; font-size: 11px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
.dgp-push-hint-after { margin: 0; font-size: 11px; line-height: 1.6; color: var(--dsw-alias-label-tertiary); }
/* 同步与收尾共用原生按钮的焦点、禁用和按下反馈。 */
.dgp-push-hint-action { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.dgp-push-hint-error {
  margin: 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--dsw-alias-state-error-primary);
  white-space: pre-line;
}
.dgp-push-hint-error:empty { display: none; }
/* 冲突查看：完整版本按需展开，操作与结果共用一个滚动面。 */
.dgp-conflict { display: flex; flex-direction: column; min-width: 0; min-height: 0; overflow: auto; padding: 12px; gap: 10px; }
.dgp-conflict-head, .dgp-conflict-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.dgp-conflict-head strong { flex: 1; min-width: 0; }
.dgp-conflict-head span, .dgp-conflict-note { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; margin: 0; }
.dgp-conflict-body, .dgp-conflict-form, .dgp-conflict-blocks { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.dgp-conflict-sides { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); gap: 8px; min-width: 0; }
.dgp-conflict-sides > * { min-width: 0; }
.dgp-conflict-sides summary { cursor: pointer; padding-block: 6px; }
.dgp-conflict-sides pre { margin: 0 0 6px; padding: 8px; max-height: 220px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-family: monospace; background: var(--dsw-alias-bg-module-platform); }
.dgp-conflict-block { display: flex; flex-direction: column; gap: 6px; padding-block: 10px; border-block-start: 1px solid var(--dsw-alias-border-l1); }
.dgp-conflict-editor { box-sizing: border-box; width: 100%; min-height: 300px; resize: vertical; border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-xs); padding: 10px; font: 12px/1.7 monospace; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-module-platform); tab-size: 4; }
.dgp-conflict-editor:focus-visible, .dgp-conflict summary:focus-visible { outline: 2px solid var(--dsw-alias-label-primary); outline-offset: 2px; }
.dgp-conflict-error { margin: 0; white-space: pre-wrap; color: var(--dsw-alias-state-error-primary); }
/* 远端仓库详情（右侧） */
.dgp-detail { display: flex; flex-direction: column; gap: 10px; min-height: 0; padding: 12px 14px; overflow: auto; }
.dgp-detail-top { display: flex; align-items: flex-start; gap: 10px; }
.dgp-detail-name-row { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1 1 auto; }
.dgp-detail-name { min-width: 0; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dgp-detail-actions { display: flex; flex: none; gap: 6px; }
.dgp-detail-desc { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; }
.dgp-detail-meta { display: flex; flex-wrap: wrap; gap: 10px; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.dgp-detail-failure { margin: 0; color: var(--dsw-alias-state-warn-label); font-size: 11px; }
/* PR 详情底部的操作失败块：错误说清 + （冲突时）一条去网页解决的出口 */
.dgp-pull-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-xs);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
}
.dgp-pull-error > .dgp-detail-failure { flex: 1 1 100%; line-height: 1.6; }
.dgp-detail-section { display: flex; flex-direction: column; gap: 4px; }
.dgp-detail-head { display: flex; align-items: center; gap: 8px; }
.dgp-detail-tabs { display: flex; align-items: center; gap: 8px; }
.dgp-detail-tabs [role="tab"] { position: relative; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; padding: 4px 2px; }
.dgp-detail-tabs [role="tab"][aria-selected="true"] { color: var(--dsw-alias-label-primary); }
.dgp-detail-tabs [role="tab"][aria-selected="true"]::after { content: ""; position: absolute; inset: auto 0 0; border-block-end: 2px solid var(--dsw-alias-label-primary); }
.dgp-detail-tabs [role="tab"]:focus-visible { outline: 2px solid var(--dsw-alias-label-primary); outline-offset: 2px; }
.dgp-detail-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dgp-detail-count { flex: 1 1 auto; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.dgp-detail-empty { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.dgp-detail-list { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
/* 每项两行：标题在上，作者与时间在下；行高放宽，时间不会被省略号吃掉 */
.dgp-detail-item {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 3px;
  min-width: 0;
  padding: 7px 8px;
  border-radius: var(--dsw-radius-xs);
}
.dgp-detail-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dgp-detail-link {
  padding: 0;
  border: 0;
  background: 0 0;
  color: var(--dsw-alias-state-business-primary);
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
  text-align: left;
  cursor: pointer;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.dgp-detail-link:hover { text-decoration: underline; }
.dgp-detail-item > .dgp-detail-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 10px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--dsw-alias-label-tertiary);
}
.dgp-detail-item > .dgp-detail-meta > .dgp-detail-author { color: var(--dsw-alias-label-secondary); }
.dgp-detail-meta { flex: none; }

/* ── 远端仓库详情 · 分支区（本地/远端/当前/默认/领先落后/上游状态） ── */
.dgp-branch-section { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dgp-branch-head { display: flex; align-items: center; gap: 8px; }
.dgp-branch-title { flex: none; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dgp-branch-summary { flex: 1 1 auto; min-width: 0; color: var(--dsw-alias-label-tertiary); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dgp-branch-head-actions { display: flex; flex: none; gap: 2px; }
/* 只补高度与收缩规则，边框/底色沿用 .dgp-input */
.dgp-branch-filter { flex: none; height: 24px; }
.dgp-branch-status { display: flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dgp-branch-status[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }
.dgp-branch-status[data-tone="warn"] { color: var(--dsw-alias-state-warn-label); }
/* 多行状态/错误/提示容器 */
.dgp-branch-statuses { display: flex; flex-direction: column; gap: 2px; }
.dgp-branch-list { display: flex; flex-direction: column; gap: 1px; margin: 0; padding: 0; list-style: none; }
/* 行与行尾「⋯」并排；删除确认整行换到下一行（flex-basis 100%） */
.dgp-branch-item { display: flex; flex-wrap: wrap; align-items: center; min-width: 0; border-radius: var(--dsw-radius-xs); }
.dgp-branch-item[data-current="true"] { background: var(--dsw-alias-bg-module-platform); }
.dgp-branch-item[data-busy="true"] { opacity: .6; }
.dgp-branch-row {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  gap: 6px;
  min-width: 0;
  height: 26px;
  padding: 3px 4px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dgp-branch-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dgp-branch-row:disabled { cursor: default; }
.dgp-branch-row:disabled:hover { background: transparent; }
.dgp-branch-row:focus-visible, .dgp-branch-more:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -1px;
}
.dgp-branch-ico { flex: none; color: var(--dsw-alias-label-tertiary); }
.dgp-branch-ico[data-current="true"] { color: var(--dsw-alias-state-business-primary); }
.dgp-branch-name { flex: 1 1 auto; min-width: 0; color: var(--dsw-alias-label-primary); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dgp-branch-tags { display: flex; flex: none; align-items: center; gap: 3px; }
.dgp-branch-tag {
  flex: none;
  padding: 0 4px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-xs);
  color: var(--dsw-alias-label-tertiary);
  font-size: 10px;
  line-height: 15px;
}
.dgp-branch-tag[data-active="true"] {
  border-color: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-state-business-primary);
}
.dgp-branch-track { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
/* 20×20 图标按钮：视觉同 .dgp-iconbtn，但独立类名便于分支行内定位 */
.dgp-branch-more {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  line-height: 1;
  cursor: pointer;
}
.dgp-branch-more:hover:not(:disabled) { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }
.dgp-branch-more:disabled { opacity: .4; cursor: default; }
.dgp-branch-confirm {
  display: flex;
  flex: 1 0 100%;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}
.dgp-branch-confirm-actions { display: flex; justify-content: flex-end; gap: 6px; }
.dgp-branch-confirm-text { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1.5; }
.dgp-branch-hint { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 1.5; }
/* 提示分两档：中性（改动计数 / 同名远端）用 tertiary，需要用户换个选择的（进行中 / 撞车）用 warn */
.dgp-branch-hint[data-tone="warn"] { color: var(--dsw-alias-state-warn-label); }
.dgp-branch-empty { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 11px; }

.dgp-remote-item[data-active="true"] { background: var(--dsw-alias-interactive-bg-hover); }

/* 远端页签顶部的操作提示（例如合并后自动返回） */
.dgp-remote-notice {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}
.dgp-remote-notice > .dgp-oneline { flex: 1 1 auto; min-width: 0; }
/* 未合并 PR 数量：红点角标 */
.dgp-remote-prcount {
  flex: none;
  min-width: 16px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-primary-inverted);
  font-family: var(--ds-font-family-code);
  font-size: 10px;
  line-height: 15px;
  text-align: center;
}
/* ── 远端页签：账号 chip、仓库列表、行内克隆表单 ── */
.dgp-remote { display: flex; flex: 1 1 auto; flex-direction: column; min-height: 0; gap: 6px; padding: 8px 8px 6px; }
.dgp-remote-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.dgp-remote-head-label { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.dgp-remote-chip {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 140px;
  padding: 1px 8px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11px;
  line-height: 20px;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dgp-remote-chip:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dgp-remote-chip[data-active="true"] { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dgp-remote-refresh { flex: none; margin-left: auto; }
.dgp-remote-filter { flex: none; }
.dgp-remote-item { display: flex; flex-direction: column; gap: 2px; padding: 5px 6px; border-radius: var(--dsw-radius-xs); }
.dgp-remote-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dgp-remote-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.dgp-remote-name { flex: 1 1 auto; min-width: 0; font-size: 12px; color: var(--dsw-alias-label-primary); }
.dgp-remote-badge {
  flex: none;
  padding: 0 4px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-tertiary);
  font-size: 10px;
  line-height: 14px;
}
.dgp-remote-action { flex: none; }
.dgp-remote-meta { color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.dgp-remote-cloneform { display: flex; align-items: center; gap: 6px; padding: 4px 0 2px; }
.dgp-remote-cloneform-label { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.dgp-remote-cloneform-input { flex: 1 1 auto; min-width: 0; height: 24px; }
.dgp-remote-status { display: flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dgp-remote-status[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }
.dgp-remote-more { align-self: center; margin: 6px 0; }

/* ── 设置页：账号列表与添加表单 ── */
/* 空态里的按钮组（例如没账号时的两个平台入口） */
.dgp-state-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; margin-top: 4px; }
/* 按钮保持内容宽度：中文标签一旦被压窄就会溢出边框 */
.dgp-state-actions .dgp-btn { flex: 0 0 auto; white-space: nowrap; }

/* 远端页签里就地展开的账号表单 */
.dgp-account-inline {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 6px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
}
.dgp-account-inline-head { display: flex; align-items: center; gap: 8px; }
.dgp-account-inline .dgp-account-form { margin-top: 0; }
/* 令牌原文：等宽展示，长了横向滚动（复制按钮在它上面） */
.dgp-account-token {
  overflow-x: auto;
  padding: 4px 6px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font-family: var(--ds-font-family-code);
  font-size: 11px;
}
.dgp-account-form .dgp-btn { flex: 0 0 auto; white-space: nowrap; }
/* 设置页：获取令牌的三步引导 */
.dgp-account-guide {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 2px 0 6px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
}
.dgp-account-guide-head { display: flex; align-items: center; gap: 8px; }
.dgp-account-guide-title { flex: 1 1 auto; min-width: 0; color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dgp-account-steps { margin: 0; padding-left: 18px; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1.7; }
.dgp-account-steps li { margin: 0; }
.dgp-account-list { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
.dgp-account-item { display: flex; align-items: center; gap: 8px; padding: 3px 6px; border-radius: var(--dsw-radius-xs); }
.dgp-account-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dgp-account-name { flex: 0 1 auto; min-width: 0; font-size: 12px; }
.dgp-account-meta { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.dgp-account-form { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 4px; }
.dgp-account-provider { flex: none; width: 110px; }
.dgp-account-form .dgp-input { flex: 1 1 140px; min-width: 0; height: 28px; }
`

export function ensureStyles() {
  if (document.getElementById(STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CSS
  document.head.appendChild(style)
}
