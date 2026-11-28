# 思考展开时的帧率问题 — 真实环境诊断与极致优化（2026-11-28）

## 结论

帧率塌陷是**代码问题**，不是配置、硬件或壁纸插件。根因是**每次揭示提交都把整段文本重写/重排**，在思考正文展开时尤其致命（正文可达 5 万字符），形成 O(n²)。

真实 app（用户正在使用的那个窗口，200Hz 显示器）实测：

| 阶段 | meanFps | p95 帧耗时 |
|---|---|---|
| 修复前 | 24.2 | 120.1 ms |
| 修复后 | **73 ~ 81** | **35 ms** |

长会话滚动压力测试：20 秒高强度滚动（20944 节点 / 55 万字符），**仅 3 个长帧**（>50ms）。

## 测量方法（这是本次的关键）

之前所有结论都来自 headless 台子，**复现不出症状**（30–50fps，从未到 14fps），因此全部作废。本次数据全部来自**用户正在使用的那个 DSH 窗口**：

- 插件每 1s 通过 `sendBeacon` 把自己的每帧数据 POST 到本机收集端（`scripts/perf-beacon-collector.mjs`）。
- 数据源：Chromium `Performance.getMetrics`、插件 `FrameCoordinator` 三相计时、**Long Animation Frame（LoAF，含 script/render 分段）**、逐点热路径计时器、DOM 布局强制读计数器、强制布局耗时探针。
- 场景由 Win32 `SetCursorPos` + `mouse_event` + `SendKeys` **真实点击输入框、敲字、点发送**驱动，产生真实的长思考流式。

> `repro/perf-think-expand.tsx` 忠实台子保留作回归工具，但它**量不出整形成本**（headless 无显示器合成，栅格化基本不发生）。

## 每帧开销分解（修复后的真实测量）

```
插件自身时钟:   read 0.0008ms + simulate 0.0074ms + write 0.0012ms  = 0.01ms
浏览器布局成本: 0.0012ms（DOM 是干净的，几乎不需要重排）
React 提交:    ~3.1ms（答案的 markdown 增量渲染）
浏览器渲染阶段: ~7-9ms（样式重算 + 绘制）
```

结论：**插件自己的 JS 从来不是瓶颈**；成本是 React 提交 + 浏览器绘制，而两者都由"整段文本每次提交被重写"驱动。

## 优化清单（全部经真实 app A/B 实测）

### 1. 流式期间由插件的增量渲染器画思考正文 —— 核心

宿主渲染器每次揭示提交都重写**整段**思考文本，浏览器每次重新整形全部字符（实测最长 50,675 字符）。改为：流式期间用插件自己的 `ThinkBodyText`（冻结的已测量前缀 + 只追加新字符的活尾），**正文结束后宿主接管**（只渲染一次，原生渲染与翻译不丢）。

回退开关（真实 app 内随时可切）：

```js
localStorage.setItem('dsh-smooth-stream:bodyRenderer', 'host')
```

### 2. 活尾增量追加

此前 React 每次提交整体重写文本节点；文本节点的 value 变化会让浏览器对**整节点**重新整形与断行。改为 `appendData(delta)`，并加 `pureAppend` 校验（上游确实是追加时才走增量，任何纠正一律整体重写，杜绝残留旧字）。实测 **0.28ms/次**。

### 3. 分块边界测量加上长度上限

`THINK_MEASURE_MAX_CHARS = 16384`。超过该长度的尾巴不再做几何二分测量，改走零布局开销的固定偏移兜底。此前单次最高 **61.9ms**。

> 不能改成"每次只测一个边界"——那会造成每个边界一次 `setState`，React 嵌套更新上限会直接抛 "Maximum update depth exceeded"（`tests/long-thinking-performance.client.spec.tsx` 已抓到该回归）。

### 4. 宿主正文 memo 化

`hostedBody` 用 `useMemo` 固定元素引用，React 在引用不变时直接跳过整棵子树。

### 5. 折叠的思考正文只渲染成一个文本节点

折叠时正文不可见，但此前每个折叠块仍渲染完整的子树。实测 213 个思考块留下 ~14k 个 DOM 节点，而 React 每次揭示提交都要协调它们。改为折叠时只渲染**一个文本节点**（完整源文本保留，选中/复制/页内查找都不受影响；折叠子树由 `content-visibility: hidden` 跳过渲染）。

实测：折叠正文内部元素数 **83 个块 → 0**。

### 6. `AnimatedReasoning` 与 `AnimatedMarkdownText` 全部 memo 化

两者的 props 全部稳定（字符串按值比较、`useMemo` 的对象、`useCallback`/`useMemo` 的函数），此前每次揭示提交，**83 个历史答案体 + 83 个思考块全部重渲染**。

实测节点视图渲染数 **395 次 / 1861 次提交**（memo 生效）。

### 7. `blocks` 与 `announcementText` 稳定化

```ts
const blocks = useMemo(() => data.blocks.filter(...), [data.blocks, groupPart])
const announcementText = useMemo(() => blocks.filter(...).map(...).join('\n'), [blocks])
```

`announcementText` 此前把每个助手节点的**全部文本 join 成新字符串**——83 个节点每次提交重建一遍全文。稳定化后 `StreamAnnouncement` 的 memo 也不再失效。

### 8. 会话行 `content-visibility: auto` —— 长会话的关键

长会话把每一行都留在文档里，而答案每次提交都在增长 → 每帧重新走一遍整个会话。给会话流列的行加 `content-visibility: auto` + `contain-intrinsic-size: auto 240px`：离屏行跳过布局/绘制/样式，浏览器记住行的真实高度，滚动条与滚动位置完全不变。

**实测：meanFps 56.5 → 80.7，p95 65ms → 34.9ms，提交次数 947 → 1738（终于跟得上了）。**

### 9. 遮罩只作用于顶部条带

`.thinkBody` 的顶边渐隐原本遮罩整个 300px 滚动框，而正文每帧都在滚动 → 浏览器每帧重新栅格化带遮罩的整框。改为 `mask-size: 100% <ramp>` + `no-repeat`：渐变在条带末端已经完全不透明，下面本来就不受影响，视觉完全一致，但遮罩面积从整框缩到 64px 条带。

> 实测无可测量差异（73.6 vs 73.7 fps，噪声内）。原理正确、视觉等价，保留。

### 10. 跟随引擎的重复修正去重

- `MutationObserver` 只在 flow 真实结构变更时跑 `restoreBeforePaint`。
- `ResizeObserver` 在流式期间不再每帧重入。

> 当前配置 `controlScroll: false` 时跟随引擎整体未启用，这两项对其无感，对开启该开关的配置有效。

### 11. 贴底滑行并入共享时钟

新增 `useThinkTailGlide.ts`：滑行挂到 `FrameCoordinator` 上——测量在 read 阶段（所有写入之前），滚动写在 write 阶段（所有写入之后）。全文档只剩一条 rAF 链。

### 12. 新增诊断能力

- `FrameCoordinator` 记录每帧读/模拟/写耗时 + **浏览器强制布局成本**。
- LoAF 观察器，含 script/render 分段。
- DOM 布局强制读计数器、热路径计时器、DOM 签名（谁在渲染、有多少节点）。
- 渲染诊断面板的「复制诊断」现在包含 `summary` / `frameWork` / `hotPath` / `domReads`。
- 信标：默认指向本机 `http://127.0.0.1:8899/beacon`，收集端不在时静默失败；`localStorage['dsh-smooth-stream:beacon'] = 'off'` 可完全关闭。

## 验证

| 项目 | 结果 |
|---|---|
| `pnpm typecheck` | 零新增错误（仅剩改动前既有的 `smooth-bubble/src/index.ts` RPC 类型错） |
| `pnpm test` | **284 passed / 1 skipped**，10 个文件加载失败与改动前**逐项一致**（环境缺 `deepseek-harness/packages` 路径） |
| `pnpm build` | 通过；`check-lib-fresh` / `check-external-exports` 全绿；已部署到桌面 profile（hash 校验一致） |
| 真实 app 流式 | meanFps 24.2 → **73~81**，p95 120.1ms → **35ms** |
| 真实 app 长会话滚动 | 20 秒高强度滚动仅 **3 个长帧** |
| 外观 | 截图确认答案与思考正文渲染完全正常（markdown / 代码块 / 列表 / 滚动条 / 遮罩均无变化） |

## 仍未解决（下一步）

1. **宿主侧的每帧 React 重渲染**：剩余成本是 React 脚本（长帧 `meanScriptMs ≈ 110ms`）。插件自己的组件已经全部 memo 化（节点视图 395 次 / 1861 次提交），剩下的重渲染发生在**宿主自己的组件**（用户消息、工具卡、聊天列表）——插件无法 memo 宿主组件，除非接管更多渲染职责。
2. **答案路径的 markdown 每帧重渲**（~3.1ms/次）：宿主 `MarkdownText` 自带增量流式渲染器（尾部两块之外冻结为缓存元素），所以已经是 O(tail)；但插件仍需把整段文本字符串交给它（`displayedContentRef + segment` 是 O(n) 拼接）。要做到 O(delta)，需要把答案也拆成"冻结前缀 + 活尾"分别交给宿主渲染器——这是唯一剩下的结构性改动，风险在两个 MarkdownText 实例的接缝。
3. **浏览器渲染阶段 ~7-9ms**（样式重算 + 绘制）：主要是可见答案行的重绘。要再降需要进一步减少每帧变化的 DOM 面积。
4. **120fps 目标**：当前平均帧 ~13ms、p95 35ms，显示器 200Hz（理论预算 8.33ms）。已达到 3.3× 提升；要稳定 120fps 需把宿主侧的每帧重渲染成本也压下去，已超出插件单方面能做的范围。
