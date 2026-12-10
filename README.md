<p align="center"><img src="icon.svg" width="96" height="96" alt="技能演进插件图标"></p>
<h1 align="center">DSH OpenViking Skill Evolution</h1>
<p align="center">
  <a href="https://github.com/ZSQBFan/dsh-openviking-skill-evolution/actions/workflows/ci.yml"><img src="https://github.com/ZSQBFan/dsh-openviking-skill-evolution/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/ZSQBFan/dsh-openviking-skill-evolution/releases/latest"><img src="https://img.shields.io/github/v/release/ZSQBFan/dsh-openviking-skill-evolution" alt="GitHub Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-3da76a" alt="MIT"></a>
</p>

这个 DeepSeek Harness（DSH）插件会把一次任务中验证过的做法整理成**存放在 OpenViking 的技能**。技能是一份可反复使用的操作说明，例如一套发布前检查步骤。以后在新会话里遇到类似任务，Agent 可以从 OpenViking 找到并按这份说明操作。

## 举个例子

1. 你和 Agent 排查了一次发布失败，最终验证了一套有效的检查顺序。
2. 你可以说「把刚才验证通过的检查步骤保存到 OpenViking，下次发布前用它检查」。插件也会在满足触发条件时自动复盘，从会话中识别值得保留的做法。
3. 插件生成提案，建议新建技能或更新已有技能。符合条件的私有技能按你选的方式写入 OpenViking。下次换个会话做发布，Agent 仍可查到这份技能。

OpenViking 保存技能正文和文本附件，DSH 负责从实际任务里发现改进、展示差异并记录版本。另一台设备上的 DSH 连到同一 OpenViking 账号，也可以读取这份私有技能。

## 安装

1. 在 DSH 中启用 OpenViking 记忆插件并连接账号。技能演进会沿用这个连接。
2. 从 [GitHub Releases](https://github.com/ZSQBFan/dsh-openviking-skill-evolution/releases/latest) 下载 `.tgz` 安装包。
3. 在 DSH「插件 → 添加插件」中填入下载文件的绝对路径，安装并启用。按宿主提示重载或重启。
4. 打开「设置 → 技能演进」，在「概览」查看 OpenViking 连接状态。

已在 macOS 的 DSH Desktop `0.2.2-rc.5`、OpenViking `0.5.5` 环境验证。

## 使用和设置

- **试一次复盘。** 在有操作记录和验证结果的会话中运行 `/skill-review`。如果有值得保留的经验，可在「技能演进」面板查看提案及正文和附件的差异。
- **选择更新方式。** 新安装默认「自动更新」，插件会在写入后读回技能，核对更新是否生效。想先看改动就选「确认后更新」，在面板里预览并批准提案。也可以关闭复盘。连接暂不可用时，提案会留在本机。
- **查看和恢复。** 在面板查看复盘记录、技能加载次数和上次使用时间，也可恢复插件保存的技能版本。「高级设置」可调整复盘条件、间隔和模型。只有同时填写提供商 ID 和模型 ID 时，才会使用指定模型。其他情况下沿用来源会话的模型。

## 数据与使用范围

- 私有技能及其附件保存在 OpenViking。提案和还原所需的版本记录保存在当前 DSH 配置中。共享技能的改进只留作本地提案。
- 复盘使用的会话片段会发送给所选模型。「确认后更新」控制的是技能何时写入 OpenViking。
- 面板里的归档作用于当前 DSH 配置，技能正文仍保存在 OpenViking。多个客户端同时维护同一技能时，可选「确认后更新」，协调写入顺序。
- 复盘诊断默认只记录结构化信息，保存在 profile 的 `skill-evolution/review-stream/`。开启 `captureReviewReplay` 后，部分失败日志可能包含会话与技能原文。分享日志前请先检查。

## 开发与反馈

开发需 Node.js 22 或以上版本。测试入口和兼容性说明见[文档导航](https://github.com/ZSQBFan/dsh-openviking-skill-evolution/blob/main/docs/README.md)。反馈时请附 DSH 版本、系统和复现步骤。见 [Issues](https://github.com/ZSQBFan/dsh-openviking-skill-evolution/issues) 和 [更新日志](CHANGELOG.md)。

[MIT](LICENSE) · zsqbfan
