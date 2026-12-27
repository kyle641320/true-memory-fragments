# True Memory Fragments (TMF)

**两个 Agent 改的是不同文件，代码也可能互相影响。TMF 在写入前检查 Agent 读过的依赖有没有变。**

Agent A 读过商品价格，单位是美元。Agent B 随后把价格单位改成美分。A 继续按原来的理解写结算代码，金额就可能放大 100 倍。两边没有改到同一个文件，Git 合并时也可能毫无冲突。

TMF 追踪 Agent 依赖的源码，检查这些源码后来有没有变。在上面的例子里，OpenClaw 插件能先拦住 A 的写入，指出需要重读的文件。Claude Code 钩子可在编辑前检查 Python 和 Java 文件，MCP 服务提供按需代码查询。

**从 rc8 起支持目标文件检查。** 你完整读过一份 JS/TS 文件后，另一位 Agent 改了第 50 行。现在即使你只改第 10 行，OpenClaw 插件也会在写入前提醒。若只是目标文件变了，重读后仍可原样提交适用的修改。确认写入成功后，只更新你已有的依据。插件随 Git 源码和 PyPI 源码包提供，单独升级 Python wheel 不会替换插件。[升级说明和适用范围](docs/releases/0.1.0rc17.md)

**[本地演示](#本地演示) · [OpenClaw](integrations/reflex/openclaw-plugin/README.md) · [Claude Code](integrations/reflex/README.md#claude-code) · [MCP](docs/early-preview.md) · [完整评估](docs/validation/2026-12-18-reflex.md) · [English](README.md)**

```text
A  读取    price.ts 中的价格，单位为美元
B  改动    price.ts 把单位改为美分
A  拦截    cart.ts 依赖的 price.ts 已变，需要重读
A  重读    收到新版 price.ts 的内容
A  拦截    重读后原样提交，写出的文件仍然一样
A  放行    修改计算方式，写入 dollars = price / 100
```

以上是未显式选择保留原稿时的脚本演示。TMF 能发现依赖发生变化，具体该怎么换算仍由 Agent 判断。

**rc14：减少只读 MCP 检索的重复解析。** 同一请求核对同一份 Python 源码时可复用解析结果；内容变化后重新计算，不会自动刷新索引。

**rc17：可以复用重读记录，不能共用保留原稿的决定。** 同一会话修改两个 Python 调用方时，若已核实共同依赖的最新代码，符合条件的第二个文件不再要求重复读取。两份草稿若都已被拦，仍需分别处理。[适用范围](docs/releases/0.1.0rc17.md)

**rc16：短回复优先保留前两条源码定位。** 空间不足时，`tmf_context` 可能少返回关系，可用 `tmf_explain` 展开简写。OpenClaw 插件可按仓库声明直接运行的 Python 脚本，检查同目录导入的直接函数调用；也可为回执会被截短的宿主缩小每页读取量。两项默认关闭，分页可能增加工具调用和模型用量。[适用范围与回退](docs/releases/0.1.0rc16.md)

**rc15：Python 建索引时复用函数定位表，增加关键文件验收。** 默认退出码 0 仍可能是部分完成，请检查 `coverage` 和 `failed_files`。可用 `tmf warm --repo /项目路径 --require-path src/api.py` 指定关键文件，多个文件重复传参。指定文件超时、没有匹配的文件记录或版本已变时返回 1，原因见 `required_path_failures`。处理原因后原命令重试。其他文件失败仍会列出，不阻断指定文件的验收。函数定位、写前保护仍需另验。

**rc13：自动分页和 Python 字典。** OpenClaw 自动分页时，只把核实交付的完整行算作已读。已预热的 active 仓库还可检查直接导入的 Python 字典字面量查询。降级前请先查阅[切换说明](integrations/reflex/openclaw-plugin/SWITCH.md)。

**rc12：以本人读到的版本为准。** 在已预热的 active 仓库，完整读过的 Python 文件即使只改注释，写回前也会提醒；同一会话重启后仍可核对完整读取指纹。JS/TS 仍引用已移走的本地依赖时提示路径缺失，不猜重命名。检索结果会提示索引行号可能已过期。

**rc11：按仓库开启新检查。** 通过插件目录安装后默认使用兼容模式（prepare）。预热并开启 active 后，Python 第一次提交和只删参数的修改也能检查已读依赖，JS/TS 可跟踪本地 JSON。扫描达到上限时单独提示未核实项，不把它们当作已变化。详见[安装与回退](docs/releases/0.1.0rc17.md)。

**从 rc10 起：重启后仍能发现未完成的修改。** 重读变化的依赖，不等于目标文件已经写完。若 OpenClaw 中途重启，同一会话再次提交该目标时，只要依据仍有差异，就会重新提醒。升级或回退前请先完成手头的写入，详见[版本说明](docs/releases/0.1.0rc17.md)。

**从 rc9 起支持保留原稿**：若依赖只改了注释，Agent 重读后认为无需修改，可调用 [`tmf_keep`](integrations/reflex/openclaw-plugin/README.md#keep-the-draft-after-a-dependency-change-rc9)，只传提醒里的 `notice` 编号，然后原样提交。不要求理由。信号本身不写文件，写入成功并核实后才更新提交凭证。再次变化会重新提醒。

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

## 本地演示

准备 Git、Node.js 24、npm 和 Python 3.10 以上版本。在空目录执行

```sh
git clone https://github.com/kyle641320/true-memory-fragments.git
cd true-memory-fragments/integrations/reflex/openclaw-plugin
npm ci --ignore-scripts
node demo.cjs
```

脚本在临时 Git 仓库中调用真实插件钩子。两次拦截都要确认目标文件尚未写入，最后一次还要核对落盘内容。依赖安装后可以离线运行，不需要模型、密钥或网关。

## 接入和边界

- [OpenClaw 接入指南](integrations/reflex/openclaw-plugin/README.md)列出了安装、仓库配置、验证和撤销步骤。单独安装 [PyPI rc17](https://pypi.org/project/true-memory-fragments/0.1.0rc17/) 或接入 MCP 不会开启写入拦截。
- [Claude Code 钩子](integrations/reflex/README.md)和 [MCP 查询](docs/early-preview.md)有各自的用途和覆盖范围。
- Agent 必须能在当前工作区看到依赖变化。另一个分支尚未同步的改动、未观察到的输入、动态调用和绕过钩子的写入都可能漏掉。
- rc11：预热后按仓库开启 active，首次提交可核对本人完整读过的 Python 依赖。4,096 限制改为同时在途调用；已用编号的摘要仍随累计调用增长，超过阈值依赖 Node SQLite 临时存储。长时间运行前请先了解[容量限制](integrations/reflex/openclaw-plugin/README.md#coverage-and-limits)。放行后仍要运行项目测试。

## 在自己的项目里试过？

欢迎在[讨论区](https://github.com/kyle641320/true-memory-fragments/discussions)简述一次协作经历。第一个 Agent 读了什么？后来哪里变了？最终改动有没有通过测试？漏拦和误拦都值得反馈。请勿贴出私有源码、会话记录或凭据。

[更新记录](CHANGELOG.md) · [MIT 许可](LICENSE)
