# Changelog

## [0.1.3] - 2026-12-17

`@regenic/connector-contract` 和 `@regenic/plugin-host` 改由内核提供。安装包不再自带这两份模块。

## [0.1.2] - 2026-12-15

安装包带上 `@regenic/connector-contract` 和 `@regenic/plugin-host`。市场安装不再把它们留在 peer 里，驱动可以加载。

## [0.1.1] - 2026-12-11

准备步骤由包声明：`dws` 未安装时只显示安装，已安装但未登录时只显示登录。

## [0.1.0] - 2026-12-10

首个发布版本：以登录用户身份通过 dws 同步钉钉群聊和单聊历史，并以本人身份回复、发送图片和文件。
