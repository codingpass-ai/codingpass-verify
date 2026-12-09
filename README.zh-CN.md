# CodingPass 中转站检测（Chrome 插件）

[English](README.md) | 简体中文

检测 Claude / OpenAI / Gemini / 国产模型（DeepSeek、Kimi、智谱 GLM、MiniMax）中转站有没有**掺水**：

- **冒牌模型**：Claude 思维签名缺失、自称其他品牌、响应 model 字段不对、usage 里残留别家后端的字段
- **能力阉割**：工具调用 / 结构化输出 / PDF 被剥离
- **Token 虚报**：usage 加法不自洽、长短 prompt 增量异常、流式与非流式对不上
- **上下文缩水**：大海捞针，查「号称 1M，实际被截断」（可选，消耗额度）

所有请求都从你的浏览器直接发到中转站，API Key 不经过任何第三方服务器，检测结果也不会上传。

| 检测页 | 检测报告 |
|---|---|
| ![Claude 检测页](docs/screenshot-form.png) | ![检测报告：分数圆环和逐项结果](docs/screenshot-report.png) |

## 安装

```bash
npm install
npm run icons   # 生成图标（已生成过可跳过）
npm run build   # 输出到 dist/
```

Chrome 打开 `chrome://extensions` → 打开「开发者模式」→「加载已解压的扩展程序」→ 选择 `dist/` 目录。点工具栏图标会在新标签页打开检测页。

也可以直接下载 Release 里的 zip，解压后用同样方式加载。

## 使用

1. 顶部选 **Claude / OpenAI / Gemini / 国产模型**。
2. 填中转站接口地址、API 密钥、目标模型。
   - 模型下拉框可以输入筛选，也可以手填自定义名称。
   - 点「从中转站获取模型列表」会把该站实际可用的模型列在最上面。
   - 国产模型页先选厂商和型号；中转站给型号起了别的名字时，填在「该站的模型名（选填）」里。
3. 选检测深度：快速（约 15–30 秒）/ 标准（约 30–75 秒，推荐）/ 完整（全部检测项）。
4. 长上下文检测（Claude / OpenAI）默认关闭。勾选后自动按完整深度跑，说明里会按当前模型估算输入成本，费用由你的 Key 支付。
5. 第一次检测某个站点时，Chrome 会弹窗申请访问**这一个站点**的权限。

报告页给出结论（未发现掺水 / 疑似掺水 / 明显掺水 / 检测无效）、逐项结果（点开看原始字段）、发现的问题和用量统计，「复制 JSON」可导出完整报告。

界面支持中文和英文，右上角「中文 / EN」切换；第一次打开跟随浏览器语言，之后记住你的选择。

检测记录保存在本机浏览器（`chrome.storage.local`，最多 200 条，Key 只存打码后的形式）。每个检测页下方显示该类的历史，「检测历史」页看全部，可以删除或清空。表单内容也记在本机；Key 只有勾选「记住 Key」才会保存。

## 检测项

| 类型 | 检测项 |
|---|---|
| Claude | 身份一致性、行为签名、**思维签名**（权重最高）、模型一致性、知识准确度、PDF、结构化输出（tool_use）、协议规范、响应完整性、Token 用量（含 count_tokens）、消息标识、长上下文 |
| OpenAI | 基础请求、模型一致性、函数调用（GPT-6 系列走 Responses API）、结构化输出、协议规范（含别家厂商 usage 残留指纹）、流式一致性、Token 计费、长上下文 |
| Gemini（OpenAI 兼容接口） | 基础请求、模型响应形状、函数调用、结构化输出、协议规范、流式一致性、Token 用量 |
| 国产（OpenAI 兼容接口） | 基础请求、型号一致性、身份自报、厂商指纹（别家厂商 API 的残留字段）、用量合理性、工具调用、结构化输出（json_object）、流式完整性 |

**可信度**
- Claude 的思维签名由 Anthropic 服务端生成，是最强的真伪信号。插件检查签名是否返回、长度是否合理，不做密码学验签。
- OpenAI / Gemini 没有同类签名，只能做到协议级和行为级判断。
- 国产模型的检测项名称参照 veridrop.app/domestic，具体实现是本项目自己写的（原项目开源仓库里没有这部分）。能查出换了别家模型、用量造假和接口不合规，但不能可靠区分同一家的不同型号（例如 flash 冒充 pro，除非中转站在 model 字段里露了真名）。需要官方 Key 的「官方基线 Token 比对」没有做。

## 开发

```bash
npm run typecheck
npm test          # 单元测试 + 对模拟中转站（正常 / 冒牌 / 剥离能力 / 截断 / 余额不足）的端到端检测
npm run watch     # 改代码自动重新打包，再到 chrome://extensions 点刷新
npm run zip       # 打包成 codingpass-relay-check.zip
```

代码结构：
- `src/core/`：请求、限流、调度、打分、大海捞针
- `src/protocols/{anthropic,openai,gemini,chat,domestic}/`：各协议的客户端与检测项
- `src/run.ts`：一次检测 + 掺水结论
- `src/app/`：页面、报告、本地历史

## 来源与许可证

检测逻辑移植自开源项目 [Veridrop](https://github.com/canarybyte/veridrop)（AGPL-3.0），页面布局参照 [veridrop.app](https://veridrop.app)。本项目同样以 **AGPL-3.0-or-later** 发布，分发时须提供源码。

与原项目的差异：

- 去掉了网站功能（排行榜、分享卡片、登录等），检测历史改为只存本机；也去掉了需要服务器 OpenAI Key 的「官方 usage 参考区间」比对。
- 新增面向用户的「掺水结论 + 证据」汇总，新增国产模型检测。
- 模型名比对改为严格匹配，只允许多出日期快照后缀（原项目的前缀匹配会把 `gpt-5.4-mini` 当成 `gpt-5.4`）。
- 新模型拒绝 `temperature` / `max_completion_tokens` 时，自动去掉该参数重试；GPT-6 系列的函数调用改走 Responses API。
- 每档整体超时比原项目多 30 秒（Opus 自适应思维较慢）。
- 长上下文的大请求超时后不再重试，避免重复消耗几十万 token；模型安全拒绝记为「无法判断」，不算截断。
- 整体超时前已完成的检测项保留结果，只把没跑完的记为超时。
