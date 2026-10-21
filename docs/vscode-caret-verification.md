# 输入框光标：VS Code 方案与桌面验证

日期：2026-10-21（Asia/Shanghai）。

## 实现

- 复用 VS Code `viewCursors.css` 的 `transition: all 80ms`，不增加追赶系数、弹簧、打字速度或跨行距离阈值。
- 暂停时写 `transitionProperty = 'none'`，恢复时清除内联覆盖，与上游 `viewCursor.ts` 保持一致。
- 平滑闪烁使用上游的 0.5s / 20 次 alternate keyframes，输入和导航后恢复实心光标。
- 保留 DSH 必要适配：原生 textarea / contenteditable 几何测量、容器滚动/布局校正、原生 IME 交接、减少动态效果、`data-native-caret` 退出机制和插件生命周期。
- 修正选区活动端：contenteditable 测量 focus，input/textarea 按 selectionDirection 选取活动端；测量不更改用户选区。补齐原生输入框左边框偏移。

上游固定提交：`552fd8b5632f28c0fe244251c61ab603b76ca644`。

来源：
- https://github.com/microsoft/vscode/blob/552fd8b5632f28c0fe244251c61ab603b76ca644/src/vs/editor/browser/viewParts/viewCursors/viewCursors.css
- https://github.com/microsoft/vscode/blob/552fd8b5632f28c0fe244251c61ab603b76ca644/src/vs/editor/browser/viewParts/viewCursors/viewCursor.ts

版权及完整 MIT 许可随包保留于 `LICENSE.vscode.txt`。

## 验证结果

- 最终针对性回归：3 个文件，55 项全部通过。
- TypeScript 类型检查通过。
- 从干净 `9dd2d1f` 工作树叠加本次两个运行时源码文件构建成功，未混入现有 tableHoverStability 本地修改。
- 一次全量回归：179 项通过、1 项跳过；7 个套件因测试源码路径、CSS 导入或模块加载器缺失未能启动。已在未修改的 `9dd2d1f` 基线上复现完全相同的 7 项错误，没有新增失败套件。

实际应用验证使用桌面 Electron 进程中的隔离后台渲染页面，连接原有 DSH Host，未启动替代服务器或其他浏览器。仅编辑专用测试对话的草稿，没有提交消息或修改其他对话内容。

实际通过的 8 类交互：
1. 连续原生输入与退格。
2. 正反方向选区的活动端定位。
3. Shift+Enter 换行和软换行。
4. 输入框内部滚动时隐藏/恢复，并避免滚动拖尾。
5. 浏览器 IME 组合、提交与取消。
6. 原生光标退出与重新启用。
7. 运行时减少动态效果开关。
8. 失焦和重新聚焦。

实际绘制轨迹：
- 旧版 60Hz 基线：输入、Home、End 在约 250ms 采样窗结束时仍未稳定。
- 新版 60Hz：这三项约 83ms 到位。
- 新版 120Hz：约 83–100ms 到位；原生 CSS duration 始终为 0.08s。

这些是同一 Electron 进程中真实离屏绘制的时间采样，不是物理显示器/键盘端到端延迟基准。IME 测试使用浏览器原生组合开始，Lexical 在提交时合成 compositionend；未自动验证 Windows 输入法候选窗外观。

## 构建与复测

在具备锁定依赖的仓库中执行：

```sh
pnpm typecheck
pnpm exec vitest run tests/smooth-input-cursor.client.spec.tsx tests/smooth-cursor-geometry.client.spec.tsx tests/smooth-caret-coverage.client.spec.tsx
pnpm build
```

此次桌面验证仅部署客户端产物、对应源码和许可，没有替换 Host 代码或改动其他插件。通过现有客户端重建通知完成热更新，并确认只有一个归属正确的光标样式节点。

复测时应使用专用对话，禁止提交测试消息。结束后清空测试草稿、恢复临时输入框样式和媒体偏好模拟、关闭隔离页面和临时调试连接。

原始轨迹、截图、本机部署记录和备份仅在本地保存，不纳入仓库。

## 中文 IME 连续平滑补充验证（2026-10-21）

针对中文组词期间缺少动画的问题，调整为组词、选词、提交均持续测量并使用同一原版 80ms 过渡；不再在 compositionstart 隐藏覆盖层，或在 compositionend 强制跳到终点。compositionupdate 无 input 事件时也会重新测量。真实文本、Selection、预编辑下划线及候选定位仍由原生编辑器负责，插件不移动或重写它们。

只有测量缺失/非有限数值时，才通过临时字段标记恢复原生光标；测量恢复后移除标记。blur、字段切换、禁用、只读、原生光标退出和卸载均清理状态。组词期间保持实心光标。compositionend 按原字段身份清理，避免短暂禁用/恢复时遗留状态；禁用判断也覆盖 fieldset 继承。

- 最终针对性回归：3 个文件，69 项通过；类型检查及干净构建通过。
- 实际应用中对比确认：旧版 n → ni → nihao 时覆盖层隐藏、提交无过渡；新版组词与确认汉字时覆盖层持续可见，存在真实中间动画帧，并最终对齐原生 Selection 的几何位置。
- 验证连续“你好 → 世界 → 中国 → 顺滑”的组词、汉字候选替换、预编辑光标移动、取消、再次组词，以及普通英文输入/导航和减少动态效果。
- 仍使用专用测试对话，不提交消息；原始轨迹和本机备份不随仓库上传。

浏览器组合事件链验证不等于 Windows 实体输入法候选窗外观验证；若特定输入法或字段无法可靠测量，可用 `data-native-caret` 退出覆盖层。
