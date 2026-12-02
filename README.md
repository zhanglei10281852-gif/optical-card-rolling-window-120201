# 流动检具：校验卡环形缓存与原件取证交领工具

合成校验卡从设备一端送进、另一端送出。卡有两段必须分别见到的条纹，可能正向或
翻着（反向）进料。原段设备只保留有限的环形扫描片，必须在槽位被覆盖前取回；摘要
设备只给部分条纹的指纹。原件一旦在出口交给下一组，上一组不能要求机器重送。

本工具用 Node.js（仅内置模块，无第三方运行时依赖）实现设备接入、覆盖判定、缓存
竞争评估，以及放行 / 现场重扫 / 原件交接的取证台账。

## 领域规则与实现位置

| 业务规则 | 实现 |
| --- | --- |
| 接收进料方向、卡位参考、各读头实际扫描跨度 | `src/geometry.mjs`（forward/reverse 坐标换算）、`src/scenario.mjs` |
| source span 左闭右开（`rawCoverage.type=half-open`） | `src/interval.mjs` |
| 缓存块索引回绕，cursor 保留绝对步位 | `src/ring-buffer.mjs#slotIndex` |
| 重新入料即使同一张卡也必须确认来自本次送卡 | 块绑定 `runId`，`readAt`/`coveringBlock` 双重核对 runId 与 cursor |
| 两头各覆盖一段可共同满足用途 | `src/coverage.mjs#analyzeCoverage` |
| 中缝重复扫描不算边端已扫到 | `outerEdgeReached` + `seamOverlap` 诊断 |
| 摘要够分类，复查拐点必须取到原段 | `evaluatePurpose({ rawRequired })` |
| 名义尚在但下次进料会在回传结束前覆盖 → 不能答应两个操作 | `src/planner.mjs#assessFetch` |
| 先用可验证独立段开始另一件任务 | 安全段 `reserve` 受理，受影响段拒绝 |
| 受影响段只有收到实际片和确认才算保留 | `confirmRetention`（planned → retained） |
| 重扫前须有 onTape 或现场确认 | `planReservation` rescan 分支、`App.rescan` |
| 放行 / 现场重扫 / 原件交接 | `src/custody.mjs`、`src/app.mjs` |
| 受理方按项目查询已领凭证与剩余可核查原段 | `CustodyLedger#findVouchers`、voucher.remainingRaw |
| 本地登记不同栅宽与缓存规则的模拟设备 | `DeviceAdapter.register({ capacity, raw, grid })` |
| `readAck` 仅命令收到，`chunkArrived` 才算取回原始数据 | 报告中 `acknowledgement: readAck-only`，保留只认真实片 |

### 环形缓存语义

- 一个块是一次读头写入的变长跨度 `[lo, hi)`，落在槽位 `lo mod capacity`。
- 槽位被再次写入即代表旧块被覆盖；`write` 会返回被顶掉的旧块以便审计。
- 取回跨度时逐栅格位置验证：位置所属槽位若已被别的 `runId` 占用，旧 run 在该
  位置的覆盖立即失效——即使旧块还留在另一个槽位且名义跨度仍盖住它。
- 覆盖时刻由 `cursorSchedule`（`[tick, 绝对步位]`）与槽位取模共同推导；同刻
  到达按“先覆盖、后回传”处理，因此到达时刻必须严格早于覆盖时刻。

## 目录

```
src/
  interval.mjs      半开区间运算与覆盖/缺口
  geometry.mjs      进料方向与卡位参考的坐标换算
  ring-buffer.mjs   回绕块索引、runId 绑定、陈旧判定、内容指纹
  coverage.mjs      两段必见、边端/中缝、摘要 vs 原段、用途判定
  planner.mjs       覆盖竞争、预留状态机、重扫准入
  custody.mjs       追加式交领台账、凭证与完整性校验
  store.mjs         JSON 持久化与状态恢复
  device-adapter.mjs 设备登记与扫描事件归一化
  app.mjs           应用服务（用例编排）
  scenario.mjs      回放 inputs/case.json 的确定性引擎
  http-server.mjs   JSON REST 接入
bin/cli.mjs         命令行入口
test/               node:test 测试（51 个用例）
```

## 本地运行

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
node inspect-inputs.mjs          # 资料入口检查
npm run scenario                 # 回放案例并输出完整判定报告
```

### 命令行流程示例

```sh
# 登记设备：两台原段设备（容量 4）、一台摘要设备；--grid 可声明不同栅宽
node bin/cli.mjs register-device --id L --capacity 4 --raw true
node bin/cli.mjs register-device --id R --capacity 4 --raw true
node bin/cli.mjs register-device --id S --raw false

# 登记卡（两段必见）
node bin/cli.mjs register-card --card K --span 0,8 --must "0,3;5,8"

# 送卡（方向 forward/reverse，卡位参考 reference）
node bin/cli.mjs feed --card K --run k1 --direction forward --reference 0 --tick 0
node bin/cli.mjs raw --device L --run k1 --span 3,7 --tick 3
node bin/cli.mjs summary --device S --run k1 --span 5,8 --tick 4
node bin/cli.mjs raw --device R --run k1 --span 0,8 --tick 5
node bin/cli.mjs on-tape --card K --run k1 --tick 4

# 覆盖与用途评估（审计加 --raw-required）
node bin/cli.mjs evaluate --run k1 --raw-required true

# 取回可行性：传入未来调度，判断回传结束前是否被覆盖
node bin/cli.mjs assess --device R --run k1 --span 1,9 --tick 10 \
  --next-feed 10 --read-takes 2 \
  --schedule '[[7,3],[8,0],[9,1],[10,2],[11,3]]'

# 预留（fetch 缓存取回 / rescan 现场重扫；purpose classify/audit）
node bin/cli.mjs reserve --card K --run k1 --device R --span 0,1 \
  --mode fetch --purpose audit --tick 5
node bin/cli.mjs confirm --id <预留id> --device R --run k1 --span 0,1 --raw true

# 放行、交接、凭证查询与校验
node bin/cli.mjs release --card K --run k1 --project proj-A
node bin/cli.mjs handover --card K --run k1 --receiver team-B --project proj-A
node bin/cli.mjs vouchers --project proj-A
node bin/cli.mjs verify --id <凭证id>
```

状态默认持久化到 `.data/state.json`（已在 `.gitignore`），可用 `--store` 改到
别的文件；`node bin/cli.mjs` 不带参数可查看全部命令。

### HTTP 接入

```sh
npm run serve -- 8080          # node src/http-server.mjs [port] [storeFile]
```

主要路由：`POST /devices`、`POST /cards`、`POST /feeds`、
`POST /scans/raw`、`POST /scans/summary`、`GET /feeds/:run/evaluate`、
`POST /fetch/assess`、`POST /reservations`、`POST /reservations/:id/confirm`、
`POST /releases`、`POST /rescans`、`POST /handovers`、`GET /vouchers`、
`POST /vouchers/:id/verify`。端口传 0 时由系统分配空闲端口。

## 案例回放结论（inputs/case.json）

- k1 进料两段必见均满足，L 与 R 在中缝 `[3,5)` 附近的重叠被单独标记，不用于
  冒充边端覆盖。
- 对 R 的 `fetch [1,9)` 在 tick 10 下达、回传需 2 拍，但槽位 2/3 将在 tick
  10/11 被下一次进料覆盖，判定 `conflict`，且 `readAck` 不等于拿到数据。
- 控制情形：同槽位更晚 run 判 `stale-run`；别的卡/进料跨度不采信；onTape 时
  允许重扫；尾片同刻推进无法保留；仅分类用途摘要即满足；尾片覆写时刻与声明
  的 tick 11 一致。
