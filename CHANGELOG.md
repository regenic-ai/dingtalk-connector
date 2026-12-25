# Changelog

## [0.1.5] - 2026-12-25

DWS 对未知子命令打印父级帮助并退出 0 时，仍然识别为缺少 `chat +recent-conversations`。设置页在助手过期时给出更新 DWS 的步骤。

## [0.1.4] - 2026-12-24

设置和会话发现会先检查本机 DWS 是否支持 `chat +recent-conversations`。命令缺失时提示更新 DWS，不再把过期助手当成已经就绪。

仓库改用 MIT + NO CLAUDE 许可证。安装包带上这份许可证文本。

## [0.1.3] - 2026-12-17

改用 Regenic 内核自带的 `@regenic/connector-contract` 和 `@regenic/plugin-host`，不再把这两份打进安装包。

## [0.1.2] - 2026-12-15

安装包带上 `@regenic/connector-contract` 和 `@regenic/plugin-host`。市场安装不再把它们留在 peer 里，驱动可以加载。

## [0.1.1] - 2026-12-11

准备步骤由包声明：`dws` 未安装时只显示安装，已安装但未登录时只显示登录。

## [0.1.0] - 2026-12-10

首个发布版本：以登录用户身份通过 dws 同步钉钉群聊和单聊历史，并以本人身份回复、发送图片和文件。
