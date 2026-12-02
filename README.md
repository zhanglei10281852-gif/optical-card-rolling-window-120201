# 校验卡分段的环形缓存与原件交领

卡的 position 单位为虚拟栅格。cache index 取模，cursor 带实际绝对步位，onTape 表示原件还在出口。source span 左闭右开。readAck 仅命令收到，chunkArrived 表示取回原始数据。 turnAt 是覆盖 L 的绝对步位 7 的时刻，cursorSchedule 配合 cache index 验证覆盖。选择重扫前须有 onTape 或尚在现场的实际确认。 该演练的下一次进料可在同一时刻推进两侧缓冲。tailExpiry 给出尾片在这次进料确实推进后被覆写的时刻。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
