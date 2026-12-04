# 会议拾音器隔离切换与可留存音段

本地合成工作台涉及实际硬件静音和音频帧来源、多席现场同意与远端权限、已可交付录音及处置。[设备资料](protocol.md) 说明设备来件、时标和实测范围，合成记录见 `data/inputs.json`。

使用 Node.js 22.14.0。运行依赖来自标准库。

- `npm ci --offline --ignore-scripts --no-audit` 核对锁文件。
- `npm run build` 检查资料浏览脚本的语法。
- `npm run inspect` 查看本地来件类型与条数，可传入另一份同格式的 JSON 文件。
- `npm test` 核查资料中的设备差异、关联与本地通信。

容器可用 `docker build -t meeting-capture-consent .` 构建，再执行 `docker run --rm --network none meeting-capture-consent`。
