# 流畅体验组件

## 插件页层级

```text
流畅体验组件                    dsh-smooth-stream（分组）
├── 平滑输出                    dsh-smooth-output
│   ├── 原生组件启停
│   └── 输出、跟随、思考和调试设置
└── 平滑光标                    dsh-smooth-cursor
    ├── 原生组件启停
    └── 移动时长、平滑闪烁设置
```

使用 DSH 原生 bundle → row 层级，不另造一套列表或在总插件卡片里叠加两个虚拟开关。总开关管理分组，行开关分别管理组件的 Host 和 Client 生命周期。

## 源码边界

```text
src/index.ts                    空的分组入口
cordis.patch.yml                 分组的两个组件行
locale/                         分组元数据
shared/                         设置通道、安装包元数据和类型
components/
├── smooth-stream/
│   ├── package.json            dsh-smooth-output
│   ├── locale/                 平滑输出元数据
│   ├── src/index.ts            Host 入口
│   ├── src/client/index.ts     Client 入口和输出设置
│   └── lib/                    独立构建产物
└── smooth-cursor/
    ├── package.json            dsh-smooth-cursor
    ├── locale/                 平滑光标元数据
    ├── src/index.ts            Host 配置、独立 RPC
    ├── src/settings.ts         光标配置协议
    ├── src/client/index.tsx    Client 生命周期
    ├── src/client/SettingsPage.tsx
    └── lib/                    独立构建产物
```

组件之间不互相导入实现。光标组件不依赖输出的 rAF 调度器、调试状态、动画预设或设置控制器。关闭光标会释放监听器、测量镜像、光标 DOM、光标样式和原生光标替换标记；启停输出不应改变这些资源。

Host 和所有插件共享一个 DOM。样式必须由对应的组件包 ID 标记：`data-plugin="dsh-smooth-output"` 或 `data-plugin="dsh-smooth-cursor"`，并设置唯一的 `data-plugin-css`。光标继续尊重 `data-native-caret` 和系统减少动态效果偏好。设置页只使用局部 CSS Modules，不修改主题色。

## 配置与迁移

| 项目 | 平滑输出 | 平滑光标 |
| --- | --- | --- |
| 配置行 ID | `smooth-stream`（保留） | `smooth-cursor` |
| RPC | `/smooth-stream`（保留） | `/smooth-cursor` |
| 原生设置槽 key | `dsh-smooth-stream#smooth-stream` | `dsh-smooth-stream#smooth-cursor` |
| 样式所有者 | `dsh-smooth-output` | `dsh-smooth-cursor` |

分组仍使用原来的安装包名称，不需要删除重装为两个顶层插件。子包通过本地依赖随分组分发。DSH 0.2.1-rc.5 在进程内从旧包热迁移时，分组名称可能仍显示技术包名 `dsh-smooth-stream`：两个组件名称和独立控制正常，新分组文案在之后自然重启时重新读取；不要为更改名称强制重启用户的活跃会话。

迁移旧 profile 前，备份 `package.json`、`pnpm-lock.yaml`、`cordis.patch.yml` 和现有插件产物。只将用户 patch 中 `id: smooth-stream` 对应的 `name: dsh-smooth-stream` 改为 `name: dsh-smooth-output`；保留该行全部 `config` 和 `disabled` 状态。不要搜索替换整个 profile，分组名称仍然是 `dsh-smooth-stream`。新光标行由 bundle patch 提供。

光标默认时长为 80 ms，允许 0–240 ms 的整数；闪烁默认开启。组件启停交给原生行开关，不在设置内保存一个重复的启停状态。修改光标设置只写入 `smooth-cursor`，不更改输出预设。

## 构建与验证

```sh
pnpm typecheck
pnpm test
pnpm build
node scripts/check-lib-fresh.mjs
pnpm check:externals
```

构建产生分组入口和两个独立的 Host/Client 产物。安装本地 file 依赖前先完成构建；不能只复制旧的 `lib/client.js`。pnpm 更新同版本本地依赖可能更新 lockfile 却保留旧分组清单，必须同时核对安装目录的 `package.json`、`cordis.patch.yml`、locale 和两个组件的产物哈希。同步后用 DSH 原生插件管理/HMR 生命周期应用，并确认客户端模块图只包含 `dsh-smooth-output` 和 `dsh-smooth-cursor`，不能残留旧的单体客户端。若 Host 报告必须重启，应等待用户允许，不强制重启活跃会话。

验证分别记录：源码/类型、自动化测试、构建、profile 同步、真实 DSH 组件图与 UI。针对两个组件分别验证开启、关闭、修改设置和再次开启；检查另一组件、主题、草稿和当前会话是否保持不变。

拆分组件并不保证长对话达到稳定 120 FPS。性能结论必须来自真实生成、发送、输入和 question 场景的原始帧间隔；不能把空闲帧率或构建通过作为达标证明。
