# 发送气泡：长会话卡顿与输入框边缘截断

## 范围与边界

- 仅修改 `components/smooth-stream/src/client/smoothMessageSend.ts`，不修改 Host 官方包、主题、光标组件或用户设置。
- 保留原来的 520 ms 气泡轨迹、原生消息颜色、文字字号、圆角上限、滚动跟随和 echo → 正式消息的同一个视觉节点，不增加第二段飞出动画。
- 用户授权使用实际 DSH 窗口排查；连接 CDP 必须带 `{ noDefaults: true }`，避免 Playwright 改变主题媒体条件。
- 未向真实会话发送测试消息、改写草稿、切换会话或重启 DSH。

## 定位

实际窗口的祖先几何记录在 `scratch/send-fix-20261105/before-runtime.json`：

- `[data-chat-flow]` 位于 `overflow-y: clip` 的 ChatView 根节点内。该根节点底边为 1262.5 px，恰好等于输入卡片顶边，卡片高 98 px。
- 原来的气泡视觉和换行测量尺直接放在 flow 内。提升整个滚动区的 z-index 不能突破内部祖先的裁剪，气泡在输入框区域仍被切掉。
- 原逻辑暂停 WAAPI 动画后，每个 rAF 写入多条动画的 `currentTime`，同时限制每帧最多前进 20 ms。Host 长任务会把动画也卡住并拖长播放时间。
- 多行路径还持续改变 `left/top/width/height`，用 ResizeObserver 回调读取文字几何；换行测量尺也位于长聊天树中。
- 原先 transform 比例只保留两位小数。在浏览器测得的短气泡中，起始宽度比输入框多约 0.98 px；位置路径的非负舍入还会吞掉输入卡片超出内容列的 16 px 边距。

## 修复

1. 在同一个 `[data-conversation-scroll]` 内建立独立、零占位的 `data-smooth-send-layer`，与裁剪的聊天内容分支分离；仍由原生滚动带动，不监听滚动逐帧重定位，也不改变滚动区 z-index。
2. 提前建立滚动区定位条件。气泡与测量尺位于组件自己的 layout/style containment 层中，结束、取消和卸载时移除层并恢复定位属性。
3. 单行和多行气泡统一用 transform/opacity 动画；文字做逆缩放，保持原生字号。换行宽度和淡入预先编成 keyframes，移除持续 JS 时钟、逐帧文字写入和 ResizeObserver 几何读取。
4. 只保留两次启动 rAF，让起点先提交，再用同一个原生 timeline 同步播放各层。正式消息到达时，使用动画当前时间和滚动位移续接原视觉，不从头开始。
5. 比例和逆缩放圆角使用六位小数；位置允许负偏移。复制原生气泡的计算颜色到临时视觉，不修改主题或原生消息样式。

## 验证

### 自动检查

- 发送动画、几何和交接：38 项通过。
- 连同折叠、长会话 containment、ChatView 样式隔离、旧 CSS 类名兼容回归：54 项通过。
- TypeScript、构建、构建新鲜度、output Host 外部符号检查通过。
- 全量：233 项通过，1 项跳过；仍有之前相同的 7 个 suite 初始化失败，涉及缺少 sibling Harness 源文件、KaTeX CSS 加载、localeModuleLoader。未修改这些无关问题。

### 独立 Chromium 场景

脚本：`scratch/send-fix-20261105/verify-browser.mjs`。
结果：`scratch/send-fix-20261105/browser-verification.json`。

使用约 22,218 个 DOM 节点，模拟实际的 clipped ChatView、sticky composer 和长滚动区，但不访问真实会话内容。验证了：

- 修复前输入框区域的气泡像素命中失败；修复后成功，气泡不再经过 clip 祖先。
- 起始位置/尺寸与输入卡片误差小于 0.01 px；滚动 60 px 后气泡准确跟随 60 px；整个动画不增加 scrollHeight。
- echo → 正式消息沿用同一视觉，交接前后位置和尺寸无跳变。
- 多行文字在各阶段保持原生字符尺寸，最终字符位置与原生气泡一致，未丢失文字。
- 单行和多行路径均由 Chromium LayerTree 确认具有 `ActiveTransformAnimation` / `ActiveOpacityAnimation`。
- 原实现每次动画约 76–77 次 JS rAF 回调，新实现固定 2 次启动回调。

这不是完整 Host 的发送性能重放。最后一轮场景约 144 FPS，但其他重复轮次仍出现过约 14.8 ms 的单帧；不能据此承诺真实长会话稳定 120 FPS。真实 Host 的 React 提交及其他主线程工作仍可能拖慢发消息的首帧和文字更新。

### 已运行的 DSH

- 2026-11-05 18:12:57 +08:00 将 output 的 `client.js` / sourcemap 和对应源码同步到 desktop profile；未部署 cursor 产物。
- source 和两个 profile 副本的 client.js SHA-256 相同：`ff1c9bbbd4bd611fa805ab8e772fce92988352d8ab73309dc7ae0e5a5dfd8913`。
- CDP 在真实 renderer 中确认最新 `dsh-smooth-output` 脚本已加载，含新 layer / native timeline 和旧历史 CSS 类名兼容代码，见 `scratch/send-fix-20261105/runtime-code.json`。
- 主题仍为深色，body 背景仍为 `rgb(21, 21, 23)`，cursor 样式所有权未改变。
- 核对时真实窗口没有挂载聊天滚动区，未取得新版本的真实发送样本。不能把“已加载”写成“真实发送已达到 120 FPS”。

真实使用的被动采样只记录帧时间、长任务、事件类型和 DOM 数量，不记录消息正文或输入字符，不自动发送内容。当前进度和截止时间以 `scratch/perf-120fps-20261105/real-use/status.json` 为准。
