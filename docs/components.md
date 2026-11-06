# 流畅体验组件

## 插件页层级

```text
流畅体验组件                    dsh-smooth-stream（分组）
├── 平滑输出                    dsh-smooth-output
│   ├── 原生组件启停
│   └── 输出、跟随、思考和调试设置
├── 平滑光标                    dsh-smooth-cursor
│   ├── 原生组件启停
│   └── 移动时长、平滑闪烁设置
└── 平滑气泡                    dsh-smooth-bubble
    ├── 原生组件启停
    └── 单一气泡发送动画和独立动效偏好
```

使用 DSH 原生 bundle → row 层级，不另造一套列表或在总插件卡片里叠加虚拟开关。总开关管理分组，行开关分别管理组件的 Host 和 Client 生命周期。

## 源码边界

```text
src/index.ts                    空的分组入口
cordis.patch.yml                 分组的三个组件行
locale/                         分组元数据
shared/                         设置通道、安装包元数据和类型
components/
├── smooth-stream/
│   ├── package.json            dsh-smooth-output
│   ├── locale/                 平滑输出元数据
│   ├── src/index.ts            Host 入口
│   ├── src/client/index.ts     Client 入口和输出设置
│   └── lib/                    独立构建产物
├── smooth-cursor/
│   ├── package.json            dsh-smooth-cursor
│   ├── locale/                 平滑光标元数据
│   ├── src/index.ts            Host 配置、独立 RPC
│   ├── src/settings.ts         光标配置协议
│   ├── src/client/index.tsx    Client 生命周期
│   ├── src/client/SettingsPage.tsx
│   └── lib/                    独立构建产物
└── smooth-bubble/
    ├── package.json            dsh-smooth-bubble
    ├── locale/                 平滑气泡元数据
    ├── src/index.ts            Host 配置、独立 RPC
    ├── src/settings.ts         独立动效偏好
    ├── src/client/index.tsx    Client 生命周期和设置页
    ├── src/client/smoothMessageSend.ts
    ├── src/client/sendFlightGeometry.ts
    └── lib/                    独立构建产物
```

组件之间不互相导入实现。气泡组件独占发送动画与轨迹计算，不读取平滑输出的 `enabled`、`motionPreference` 或调试状态。关闭平滑输出时，气泡和光标仍可独立运行。关闭气泡会释放 MutationObserver、发送手势与滚动监听器、采样资源、交接等待定时器、飞行覆盖层及动画，不修改滚动容器的定位。光标组件不依赖输出的 rAF 调度器、调试状态、动画预设或设置控制器。关闭光标会释放监听器、测量镜像、光标 DOM、光标样式和原生光标替换标记；启停输出不应改变这些资源。

Host 和所有插件共享一个 DOM。样式必须由对应的组件包 ID 标记：`data-plugin="dsh-smooth-output"`、`data-plugin="dsh-smooth-cursor"` 或 `data-plugin="dsh-smooth-bubble"`，并设置唯一的 `data-plugin-css`。光标继续尊重 `data-native-caret` 和系统减少动态效果偏好。设置页只使用局部 CSS Modules，不修改主题色。

## 气泡发送效果

每次发送只有一个可见气泡和一个 Animation 对象，用同一条 520 ms 时间线将输入框的大小与位置过渡到正式消息气泡的大小与位置。视觉上改变位置、大小和圆角，全程保持不透明；实现中固定绘制盒的布局尺寸，仅动画 transform 和带圆角的 clip-path，不逐帧动画 width/height。文字按最终气泡宽度排版一次，随气泡一起移动。

发送时已有聊天记录也同步上移：发送手势前记录当前可见旧消息的位置，提交后补偿其布局位移，再与发送气泡共用起始时间、520 ms 时长和同一缓动曲线平滑归位。对旧消息行使用叠加的独立 translate，不覆盖平滑输出使用的 transform，不更改输出的 controlScroll 设置。只对当前可见旧消息建立位移效果，最多 64 行；不复制聊天记录，也不移动新插入的消息行或整个滚动容器，避免撑大滚动范围。发送期间后续的程序滚动仍补偿到原时间线；用户主动滚轮或触摸滚动时释放这段聊天区域补偿。空会话没有旧聊天记录时只播放气泡。

快照按 data-conversation-scroll 匹配，不能按最近的 data-chat-flow 匹配：真实 Host 在同一个滚动区域中有外层流和每个 Turn 的内层流，新发送会创建新的内层流。遍历旧消息时穿过 display:contents 的零尺寸 slot 及嵌套 flow，以实际绘制的锚定消息节点为动画目标，不能直接丢弃零尺寸包装节点的整个子树。每次发送的 transcript 指标记录 capturedRows、animatedRows、shiftedRows、maxShiftPx 和 scrollCorrections，用于确认实际捕获与播放，而不只检查组件是否已安装。

因此发送气泡自身仍是一种动画，已有聊天区域另有同步的整体位移效果；它们是同一次发送的两个协作部分。气泡落位时聊天区域也完成归位，不再只移动气泡外壳而让已有对话直接跳到新位置。

绘制层挂在 documentElement 下，使用固定定位与严格 containment，避免参与会话滚动容器的布局、撑高其滚动范围，或在输入框起点被会话容器裁掉。滚动事件只在飞行期间标记目标需要测量，并复用同一帧的目标测量队列；没有额外的追赶动画。

原生气泡在飞行期间用 visibility 保留占位并隐藏，动画结束时在同一个任务中恢复原生气泡并移除副本。没有气泡淡出、正式气泡淡入、文字横移、换行闪烁或输入框下移等附加动画。

临时 echo 被正式消息替换时，沿用同一个 Animation 对象和原始截止时间，仅在目标几何发生变化时更新剩余关键帧。重复插入的消息行不会重新播放；echo 移除和正式消息插入分属两次提交时，最多保留 160 ms 的交接等待。会话卸载、禁用组件或切换为减少动态效果时，立即清理副本并恢复原生气泡的可见性。

发送期间的 DOM 变化只标记目标需要测量，同一帧最多测量一次；正式气泡到达时先隐藏其绘制，再在帧边界测量，不在每批 MutationObserver 回调中同步读取布局。已经隐藏的气泡不重复写 visibility，已有消息的子树更新不重新扫描消息正文。

飞行中的目标几何通过 IntersectionObserver 提供的 boundingClientRect 获取，避免同步 getBoundingClientRect 迫使整段会话立即重排；只在缺少该浏览器 API 时退回帧边界同步测量。目标变化沿原始全局时间线叠加平滑的终点修正，修正的起止附加速度为零，不重新从缓动曲线起点加速。这样连续三次目标更新也不会造成三次缓动重启。诊断额外记录目标处理耗时 geometryMs 和实际关键帧更新次数 keyframeUpdates，不能把目标处理次数直接当作卡顿原因。

发送阶段的性能采样由气泡组件独立负责。在 `smooth-bubble.config` 中设置 `diagnosticsEnabled: true`，从发送手势开始采样，记录首帧等待、气泡创建延迟、动画准备耗时、观察器耗时、目标测量次数、原始帧间隔与长任务时长。每次发送只在结束后上传一次，不包含消息或会话内容，不显示面板。通过 `/smooth-bubble` 通道的 `performance.read` 读取最近 20 次记录，`performance.write` 供 Client 提交；记录仅保存在 Host 内存，热重载后重新开始。此通道沿用设置 RPC 的连接权限，不依赖 Electron 的 Chromium CDP 端口。

Host 内部也可通过 Cordis 服务 `ctx.get('smoothBubbleDiagnostics').snapshot()` 读取相同快照，避免诊断脚本处理浏览器认证 Cookie。使用已启用的 Host Inspector 时，执行 `node scratch/notify-client-artifact.mjs --performance`；安装后执行 `--reconcile` 通过原生 HMR 队列重新解析运行插件，返回的 `warnings`、`pending` 以及各行 `state` 是 Host 层证据，不能代替真实发送采样或视觉验证。

开启后台诊断后，快照的 runtime 字段还包含有限的 DOM 层级、绘制尺寸与最近 24 条浏览器 Long Animation Frame 记录；不包含聊天文本。浏览器不提供脚本归因时 scripts 可为空，不能凭空补全调用栈。

## 配置与迁移

| 项目 | 平滑输出 | 平滑光标 | 平滑气泡 |
| --- | --- | --- | --- |
| 配置行 ID | `smooth-stream`（保留） | `smooth-cursor` | `smooth-bubble` |
| RPC | `/smooth-stream`（保留） | `/smooth-cursor` | `/smooth-bubble` |
| 原生设置槽 key | `dsh-smooth-stream#smooth-stream` | `dsh-smooth-stream#smooth-cursor` | `dsh-smooth-stream#smooth-bubble` |
| 样式所有者 | `dsh-smooth-output` | `dsh-smooth-cursor` | `dsh-smooth-bubble` |

分组仍使用原来的安装包名称，不需要删除重装为多个顶层插件。子包通过本地依赖随分组分发。DSH 0.2.1-rc.5 在进程内从旧包热迁移时，分组名称可能仍显示技术包名 `dsh-smooth-stream`：组件名称和独立控制正常，新分组文案在之后自然重启时重新读取；不要为更改名称强制重启用户的活跃会话。

迁移旧 profile 时保留现有配置。只将用户 patch 中 `id: smooth-stream` 对应的 `name: dsh-smooth-stream` 改为 `name: dsh-smooth-output`；保留该行全部 `config` 和 `disabled` 状态。不要搜索替换整个 profile，分组名称仍然是 `dsh-smooth-stream`。新光标和气泡行由 bundle patch 提供。

从两个组件迁移为三个组件时，在安装目录同步新增 `dsh-smooth-bubble` 本地依赖及 Host/Client 产物。更新分组包的清单、bundle patch 和 locale，重新解析本地依赖；只复制动画源码或只更新输出包不能完成安装。气泡行若已有用户配置则保留，不覆盖。

首次拆分时，将原 `smooth-stream.config.motionPreference` 复制到新 `smooth-bubble.config.motionPreference`；若未设置则使用 `auto`。原输出行 `disabled: true` 或 `config.enabled: false` 时，气泡行初始设为 `disabled: true`，否则保留开启。完成一次迁移后，两个组件分别管理自己的动效偏好与启停状态。

下面展示原输出偏好为 `force-smooth` 且已开启时新增的用户 patch 行：

```yaml
- id: smooth-bubble
  name: dsh-smooth-bubble
  config:
    motionPreference: force-smooth
  disabled: false
```

平滑输出的诊断采集与面板显示使用两个独立开关。桌面性能排查保持下面的配置；日常聊天不会弹出渲染面板：

```yaml
diagnosticsEnabled: true
debugEnabled: false
```

正式构建包含后台采集，不需要开启渲染面板或使用开发版。流式渲染期间保存最近 4096 个原始帧间隔，保持固定内存上限；这些数据不受渲染保护器 100 ms 时间钳位影响。采集复用已有帧时钟，不额外启动空闲 rAF 循环。后台采集不会启用面板里的调优参数。

通过开发者工具或 CDP 在聊天渲染器中读取：

```js
window.__DSH_SMOOTH_STREAM_DIAGNOSTICS__.snapshot()
```

快照包含采集状态、面板状态、流式/滚动指标、原始帧记录，以及平均 FPS、P95 帧间隔和最大帧间隔。停止流式输出后仍可读取最近的原始帧记录。关闭面板不停止后台采集；组件卸载时清理诊断入口。

开始菜单和任务栏的 DSH 快捷方式使用 `--remote-debugging-address=127.0.0.1 --remote-debugging-port=9223`。这类启动参数需在完全退出并从快捷方式重新打开 DSH 后生效，不在用户活跃会话中自动重启。

光标默认时长为 80 ms，允许 0–240 ms 的整数；闪烁默认开启。组件启停交给原生行开关，不在设置内保存一个重复的启停状态。修改光标设置只写入 `smooth-cursor`，不更改输出预设。

## 构建与验证

```sh
pnpm typecheck
pnpm test
pnpm build
node scripts/check-lib-fresh.mjs
pnpm check:externals
```

构建产生分组入口和三个独立的 Host/Client 产物。安装本地 file 依赖前先完成构建；不能只复制旧的 `lib/client.js`。pnpm 更新同版本本地依赖可能更新 lockfile 却保留旧分组清单，必须同时核对安装目录的 `package.json`、`cordis.patch.yml`、locale 和三个组件的产物哈希。同步后用 DSH 原生插件管理/HMR 生命周期应用，并确认客户端模块图包含 `dsh-smooth-output`、`dsh-smooth-cursor` 和 `dsh-smooth-bubble`，不能残留旧的单体客户端。若 Host 报告必须重启，应等待用户允许，不强制重启活跃会话。

验证分别记录：源码/类型、自动化测试、构建、profile 同步、真实 DSH 组件图与 UI。针对三个组件分别验证开启、关闭、修改设置和再次开启；检查其余组件、主题、草稿和当前会话是否保持不变。

拆分组件并不保证长对话达到稳定 120 FPS。性能结论必须来自真实生成、发送、输入和 question 场景的原始帧间隔；不能把空闲帧率或构建通过作为达标证明。
