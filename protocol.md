# 设备及台架资料

采样率 8000 Hz，每帧有 40 个有符号单声道 L16 样点。rtp 表中是标准 v2 的 12 字节头及头后 PCM，payload type 96，示例帧可以缩短到 4 点以展示结构。session 以 source、boot、ssrc 标记，绝对时刻取各 clockAnchor 中的 lo/hi，以台架毫秒时钟计。hardware 记录器实体确认级别 actual 与 indicator；captureMix 的所有 inputs 都可能出现，不依据幅度推断许可。grants 表由模拟主持人应用，live、caption、archive 是各自用途。此前 sealed 只供审计比对，输入中没有后来一期下载结果。
