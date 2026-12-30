# True Memory Fragments (TMF)

**Agent 读过的依赖变了？TMF 可以在它写入代码前提醒它重读。**

[本地演示](#本地演示) · [选择接入方式](#接入和边界) · [60 组对照实验](docs/validation/2026-12-18-reflex.md) · [分享案例](https://github.com/kyle641320/true-memory-fragments/discussions/37) · [English](README.md)

Agent A 读到 `price.ts` 里的商品价格是 **12 美元**。Agent B 把单位改成美分，同一件商品的价格变成了 **1,200 美分**。这时 A 准备在 `cart.ts` 里写下 `dollars = price`。两人改的是不同文件，Git 可以毫无冲突地合并，结账时却可能收取原价的 **100 倍**。

在这个例子里，TMF 的 OpenClaw 插件会暂停 A 的写入，指出 `price.ts` 已经变了。要不要改、怎么改，由 A 判断。

## 本地演示

**不需要模型、API 密钥或运行中的网关。** 准备好 Git、Node.js 24、npm 和 Python 3.10 以上版本，在空目录执行：

```sh
git clone --depth 1 https://github.com/kyle641320/true-memory-fragments.git
cd true-memory-fragments/integrations/reflex/openclaw-plugin
npm ci --ignore-scripts
node demo.cjs
```

[演示脚本](integrations/reflex/openclaw-plugin/demo.cjs)在临时 Git 仓库里模拟两个会话，调用真实的 OpenClaw 插件钩子。以下是关键输出的中文对照：

```text
A  BLOCKED      price.ts 已变化，暂停写入 cart.ts（need_read）
A  REREAD       重读当前的 price.ts
A  BLOCKED      重读后原样重试，尚未确认保留旧稿（stale_retry）
A  ALLOWED      修改换算方式，写入 dollars = price / 100
A  CONFIRMED    写入回执与磁盘内容一致
```

脚本会确认两次拦截后都没有创建 `cart.ts`，最后核对写入的内容。装好依赖后可以离线运行。

## 接入和边界

| 你想做什么 | 从这里开始 | 适用范围 |
| --- | --- | --- |
| 在 Agent 写入前检查已读依赖 | [OpenClaw 插件](integrations/reflex/openclaw-plugin/README.md) | 从源码接入，为指定仓库配置文件工具钩子 |
| 在 Claude Code 编辑前检查代码 | [安装钩子](integrations/reflex/README.md#claude-code) · [检查注册](docs/reflex-doctor.md) | Python 和 Java，需单独配置 |
| 按需查询代码关系 | [MCP 指南](docs/early-preview.md) | 返回源码位置和关系，不拦截写入 |
| 看过期记录如何退出检索结果 | [离线检索演示](#离线检索演示) | 只需 Python 和 Git，无需模型 |

**只安装 Python 包不会开启写前保护。** 如需安装或升级 Python 引擎：

```sh
python -m pip install --upgrade 'true-memory-fragments==0.1.0rc18'
```

解析 Java 时，把包名和版本换成 `true-memory-fragments[java]==0.1.0rc18`。[PyPI 发行包](https://pypi.org/project/true-memory-fragments/0.1.0rc18/) · [版本说明](docs/releases/0.1.0rc18.md)

## 写入前发生了什么？

1. **记录读取。** 插件将工具返回的源码与文件核对，为当前会话记录指纹。其他 Agent 读过新版，不等于这个会话也读过。
2. **检查草稿。** 在支持的写入路径上，TMF 从拟写入内容追踪可识别的依赖。即使目标文件没变，已读依赖的变化也可能触发暂停。
3. **让 Agent 重新判断。** 重读后，Agent 可以改稿。如果原稿仍然适用，也可以在支持的场景下[明确选择保留](integrations/reflex/openclaw-plugin/README.md#keep-the-draft-after-a-dependency-change-rc9)。重读本身不代表同意保留旧稿。

TMF 只能看到当前工作区里的变化。其他分支尚未同步的改动、未观察到的输入、动态调用、配置变化和绕过钩子的写入都可能漏掉。**放行后仍要跑测试。** [覆盖范围与限制](integrations/reflex/openclaw-plugin/README.md#coverage-and-limits)

## 真实模型被拦住以后，最后改对了吗？

这 60 组对照只评估 OpenClaw 插件，均使用 GPT-6.1-Sol。每组先确认模型自己写的旧代码在依赖变化后确实算错，再从同一份历史和代码分别继续。两边均未提示重读。最终要同时通过 6 项原有检查和 3 项新增检查。

| 场景 | 开启后首次拦住 | 开启后最终通过 | 关闭后最终通过 |
| --- | ---: | ---: | ---: |
| 另一名 Agent 修改上游依赖 | 10/10 | 10/10 | 0/10 |
| 直接调用 | 10/10 | 10/10 | 0/10 |
| 跨文件间接调用 | 9/10 | 7/10 | 0/10 |
| Python 隐式行为 | 0/10 | 0/10 | 0/10 |
| 配置、规则或资源变化 | 1/10 | 1/10 | 0/10 |
| 两个真实发布版本间升级 | 10/10 | 8/10 | 0/10 |
| **合计** | **40/60** | **36/60** | **0/60** |

协作组的 10 例都使用 TypeScript。两名 Agent 在独立工作区内并行工作，后续两条分支使用同一份上游改动。测试衡量的是接手变化后能否纠正过期认知，没有验证并发写同一文件或线上网关调度。

**拦住和改对是两件事。** 24 组失败里，有 20 组第一次就漏拦，另外 4 组在拦截后已经读到变化的源码，最终仍未通过。样本只包含已确认旧代码失效的任务，无法据此推算日常成功率或误拦率。[样本筛选、运行方式和具体案例](docs/validation/2026-12-18-reflex.md)

这 10 组协作任务中，调用方开启 TMF 后都用了 4 次工具操作，关闭时用了 2 次。实验没有证明能普遍节省时间或模型用量。这次[实验](docs/validation/2026-12-18-reflex.md#version-and-audit-scope)没有测试 Claude Code 或 MCP。上面的脚本只演示写前检查，不复现整套实验。

## 在自己的项目里试过？

[在讨论 #37 分享案例](https://github.com/kyle641320/true-memory-fragments/discussions/37)，没用过 TMF 也欢迎回复。**Agent 读了什么？后来哪里变了？你怎么发现问题的？** 如果某次提醒反而打断了工作，也想听听原因。请勿公开私有代码、会话记录或凭据。

## 版本说明

<details>
<summary>从 rc18 回看 rc8：功能变化、启用条件与回退</summary>

**rc18：函数没变，它读取的常量却可能变了。** 重新查询时，TMF 会单独提示已记录的直接声明是否过期、哪些还没核实。影响由 Agent 判断。[示例与边界](docs/releases/0.1.0rc18.md)

**rc17：可以复用重读记录，不能共用保留原稿的决定。** 同一会话修改两个 Python 调用方时，若已核实共同依赖的最新代码，符合条件的第二个文件不再要求重复读取。两份草稿若都已被拦，仍需分别处理。[适用范围](docs/releases/0.1.0rc17.md)

**rc16：短回复优先保留前两条源码定位。** 空间不足时，`tmf_context` 可能少返回关系，可用 `tmf_explain` 展开简写。OpenClaw 插件可按仓库声明直接运行的 Python 脚本，检查同目录导入的直接函数调用；也可为回执会被截短的宿主缩小每页读取量。两项默认关闭，分页可能增加工具调用和模型用量。[适用范围与回退](docs/releases/0.1.0rc16.md)

**rc15：Python 建索引时复用函数定位表，增加关键文件验收。** 默认退出码 0 仍可能是部分完成，请检查 `coverage` 和 `failed_files`。可用 `tmf warm --repo /项目路径 --require-path src/api.py` 指定关键文件，多个文件重复传参。指定文件超时、没有匹配的文件记录或版本已变时返回 1，原因见 `required_path_failures`。处理原因后原命令重试。其他文件失败仍会列出，不阻断指定文件的验收。函数定位、写前保护仍需另验。

**rc14：减少只读 MCP 检索的重复解析。** 同一请求核对同一份 Python 源码时可复用解析结果；内容变化后重新计算，不会自动刷新索引。

**rc13：自动分页和 Python 字典。** OpenClaw 自动分页时，只把核实交付的完整行算作已读。已预热的 active 仓库还可检查直接导入的 Python 字典字面量查询。降级前请先查阅[切换说明](integrations/reflex/openclaw-plugin/SWITCH.md)。

**rc12：以本人读到的版本为准。** 在已预热的 active 仓库，完整读过的 Python 文件即使只改注释，写回前也会提醒；同一会话重启后仍可核对完整读取指纹。JS/TS 仍引用已移走的本地依赖时提示路径缺失，不猜重命名。检索结果会提示索引行号可能已过期。

**rc11：按仓库开启新检查。** 通过插件目录安装后默认使用兼容模式（prepare）。预热并开启 active 后，Python 第一次提交和只删参数的修改也能检查已读依赖，JS/TS 可跟踪本地 JSON。扫描达到上限时单独提示未核实项，不把它们当作已变化。长会话还需注意[容量限制](integrations/reflex/openclaw-plugin/README.md#coverage-and-limits)：4,096 是同时在途的调用数，已用编号的摘要仍会累积，超过阈值后依赖 Node SQLite 临时存储。详见[安装与回退](docs/releases/0.1.0rc18.md)。

**从 rc10 起：重启后仍能发现未完成的修改。** 重读变化的依赖，不等于目标文件已经写完。若 OpenClaw 中途重启，同一会话再次提交该目标时，只要依据仍有差异，就会重新提醒。升级或回退前请先完成手头的写入，详见[版本说明](docs/releases/0.1.0rc18.md)。

**从 rc9 起支持保留原稿**：若依赖只改了注释，Agent 重读后认为无需修改，可调用 [`tmf_keep`](integrations/reflex/openclaw-plugin/README.md#keep-the-draft-after-a-dependency-change-rc9)，只传提醒里的 `notice` 编号，然后原样提交。不要求理由。信号本身不写文件，写入成功并核实后才更新提交凭证。再次变化会重新提醒。

**从 rc8 起支持目标文件检查。** 你完整读过一份 JS/TS 文件后，另一位 Agent 改了第 50 行。现在即使你只改第 10 行，OpenClaw 插件也会在写入前提醒。若只是目标文件变了，重读后仍可原样提交适用的修改。确认写入成功后，只更新你已有的依据。插件随 Git 源码和 PyPI 源码包提供，单独升级 Python wheel 不会替换插件。[升级说明和适用范围](docs/releases/0.1.0rc18.md)

</details>

## 离线检索演示

在仓库根目录运行 `python3 scripts/demo_stale_gate.py`，查看过期记录如何退出结果，以及 TMF 如何提示重读源码。[观看终端演示](docs/assets/tmf-stale-gate.gif)

[架构](DESIGN.md) · [更新记录](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md) · [MIT 许可](LICENSE)
