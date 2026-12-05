# 田间网关遥测接收台

田间网关把缓存的压力和流量读数签名后交给接收台。接收台按站点、网关及密钥轮次核验身份，记录重复、冲突和序列积压，并用可信且时效合格的读数给出站点监控状态。值班员可确认告警、查看当时的阈值和签名原文，并把回执及审计段带到离线机器核验。整个服务只接收遥测及管理操作。

## 运行

运行时使用 Node.js 22.23.4 和 npm 10.9.9，无第三方包。SQLite 文件由服务创建，目标目录需要事先存在。由操作环境设置 `FIELDLINK_OPERATOR_TOKEN`，值为 32 到 128 个 base64url 字符。服务固定监听回环地址。来自现场的传输应由部署方的加密通道转交；本接口的签名提供来源和内容校验，内容本身以明文 JSON 表示。可选环境变量 `FIELDLINK_GLOBAL_PENDING_LIMIT` 与 `FIELDLINK_SITE_PENDING_LIMIT`（十进制非负整数，至多 1000000）设置全台待处置槽位总量与站点默认份额，缺省分别为 512 与 64；运行期可用操作接口调整并持久化，构造服务时也可用 `capacity: { globalPendingLimit, sitePendingLimit }` 覆盖。
 
```sh
npm start -- serve --database fieldlink.sqlite --port 8090
npm test
npm run build
npm run acceptance
```

验收程序在临时目录产生合成读数、密钥和数据库，走本机 HTTP 接口，实际执行重开、补传、确认和轮换，并核验导出的证据。关闭服务时使用 SIGINT 或 SIGTERM，服务等待已建立的请求结束后关闭数据库。备份在线数据库应采用 SQLite 一致性备份方式。

## 请求协议

所有 JSON 写请求使用 UTF-8 与 `Content-Type: application/json`，请求体上限 24 KiB。操作接口需要 `Authorization: Bearer <操作凭据>`。遥测上传只核验逐帧签名。错误响应包含 `error.code` 和 `error.message`。请求格式错误不写入任何帧；格式正确的批次返回逐帧业务结果，意外处理故障回滚整批。

| 方法与路径 | 请求或返回 |
| --- | --- |
| `POST /v1/sites/:site` | 创建站点，提交 `pressureMinKpa`、`flowMaxLpm` 和 `freshnessMs`。 |
| `PUT /v1/sites/:site/policy` | 提交 `expectedRevision` 及包含相同阈值字段的 `policy`。版本冲突返回 409。 |
| `GET /v1/capacity` | 查看全台待处置容量、各已认证站点份额的占用、余量与背压汇总。 |
| `PUT /v1/capacity` | 调整全台总量 `globalPendingLimit` 和/或站点默认份额 `sitePendingLimit`，提交非负整数。 |
| `GET /v1/sites/:site/capacity` | 查看该站点的有效份额（站点覆盖值或全台默认）、当前 `held` 占用、余量、各网关最近来件与背压记录。`/quota`、`/budget`、`/limits`、`/pending-limit` 为同义路径。 |
| `PUT /v1/sites/:site/capacity` | 调整站点份额，提交 `{ "pendingLimit": 非负整数或 null }`；`null` 恢复使用全台默认份额。`limit`、`quota`、`budget` 亦可作为字段名，路径同义。调低预算不会删除已暂存原件。 |
| `POST /v1/gateways` | 提交 `site`、`gateway` 和 `publicKey`。每个网关编号全局唯一，密钥不得与历史注册重复。 |
| `POST /v1/gateways/:gateway/rotate` | 提交 `expectedEpoch` 和下一把 `publicKey`。新轮次从序号 1 起重新接收。 |
| `POST /v1/gateways/:gateway/revoke` | 提交 `expectedEpoch`。撤销可原样重试。使用新密钥轮换后可恢复。 |
| `POST /v1/telemetry` | 提交含 1 至 32 条 `{packet, signature}` 的 `frames` 数组。 |
| `GET /v1/gateways/:gateway/progress` | 查看当前轮次连续前缀、可接收上界、已见最高序号、实际缺口与等候时间。未见过的位置不计入缺口；另含 `capacity` 份额/总量快照与 `backpressure` 最近容量背压记录。 |
| `GET /v1/gateways/:gateway/backpressure?after=0&limit=50` | 分页查询因容量背压而未耐久接收的帧尝试（含当时的份额/总量快照与原因）。这些记录不是签收位置。 |
| `GET /v1/gateways/:gateway/epochs/:epoch` | 查询某轮次的公开校验材料及其当前信任状态。 |
| `GET /v1/receipts/:gateway/:epoch/:sequence` | 查询签收时间、最终处理状态、原始签名与归一后的数据包。 |
| `GET /v1/sites/:site/status` | 查看站点状态、覆盖完整性、每台设备的最后读数和当前告警。 |
| `GET /v1/sites/:site/incidents?after=0&limit=50` | 按告警编号分页查询历史。继续查询时用上一页的 `next`。 |
| `GET /v1/sites/:site/incidents/:incident` | 查看告警的原始读数、决策阈值版本、开启、确认及关闭事件的审计锚点。 |
| `POST /v1/sites/:site/incidents/:incident/acknowledge` | 提交 `disposition`，取值 `checking` 或 `field-visit`。第一次确认不可改写，同内容可重试。 |
| `GET /v1/audit?after=0&limit=50` | 取得全局审计段。后续请求使用 `next.position` 和 `through=target.position` 固定终点。 |

网关公钥是标准 base64 编码的 Ed25519 SPKI DER。包包含 `version`、`site`、`gateway`、`epoch`、`sequence`、`observedAt`、`pressureKpa`、`flowLpm` 这八个字段。版本固定为 1。编号由小写字母开头，后接小写字母、数字或连字符，长度至多 48。轮次和序号为正整数，最大 2147483647。时间为整数 UTC 毫秒，压力和流量分别限制在 0 至 2500 kPa 和 0 至 20000 L/min，均以整数表示。

签名数据是下列 JSON 数组的紧凑 UTF-8 编码，使用标准 Ed25519，签名转为标准带填充的 base64。对象属性顺序不影响签名。可以使用 `node src/cli.js sign --input outbox.json --private-key local-private.pem` 为 `{"packets":[...]}` 格式的本地待发包生成上传请求体。

```text
["fieldlink.telemetry.v1",version,site,gateway,epoch,sequence,observedAt,pressureKpa,flowLpm]
```

## 签收与监控

接收窗口上界是连续处置前缀加 64。每个位置只接受第一个已认证且符合窗口与接收时间要求的内容。离服务器时间超过 30 秒的未来观测退回。乱序帧先处于 `held`，缺口补齐后按序处置。逐帧结果可能为 `accepted`、`duplicate`、`denied`、`epoch-retired`、`sequence-conflict`、`future-observation`、`outside-window` 或 `capacity-backpressure`。同一批返回事务完成后的回执状态。相同内容的重传保持初次签收时间。冲突不覆盖原帧。轮换丢弃旧轮次尚未处置的帧并保留原回执，旧轮次只接受精确重试。当前撤销期间停止接收整个网关的通信，已撤销密钥永久失去接收资格。

处置时仍在有效期内且观测时间高于当前读数的帧才会更新监控，其余标记 `ignored` 并照常越过该序号。迟到的低压值不会代替更新的正常读数。低于下限的压力和高于上限的流量分别开启告警，确认只记录值班进度。时效以服务器决策时间为准，读数过期不会自动写入一条正常读数或关闭告警。站点只在启用的网关都提供有效读数时显示覆盖完整，有有效告警则报告告警，其余不完整情形显示未知。禁用网关单独列出。

修改阈值会关闭旧版本告警，随后使用新版本重新判断仍然有效的当前读数。撤销与轮换停止用旧轮次读数判断当前情况，相应告警保留在历史里。网关密钥、签收状态、告警和审计在同一事务中持久化。站点状态和告警档案使用一致的读取视图。

## 接收容量与背压

待处置空间指已通过逐帧签名与窗口核验、但仍在按序处置前缀之外以 `held` 状态耐久暂存的帧；每个 `held` 帧占一个槽位。槽位占用直接由 `frames` 表的 `held` 行实时统计，因此缺口补齐处置（转为 `applied`/`ignored`）、轮换或撤销丢弃（转为 `discarded`）以及进程重开后，占用都会如实变化，不需要额外计数器。

容量是有上限的接收资源，分两层约束：每个已认证站点有独立份额 `pendingLimit`（站点可用 `PUT /v1/sites/:site/capacity` 调整，未单独设置时取全台默认 `sitePendingLimit`），全台另有总量 `globalPendingLimit`。只有通过签名认证且来源站点与网关绑定一致的帧才会参与预留；认证失败、冲突、未来观测、窗口外和重复帧都不占用槽位，也不会替任何站点作预留。已返回耐久回执（`accepted`/`duplicate`）的原件永远可按原内容查询或重放，调低预算、其他站点恢复或进程重启都不会删除或改写它们。

对一个将要成为新 `held` 占用的帧（序号严格大于当前连续前缀加一），若 `站点已用 + 1 > 站点份额` 或 `全台已用 + 1 > 全台总量`，该帧逐帧返回 `capacity-backpressure`，带 `retryable: true` 与当时的 `capacity` 快照（`reason` 为 `site-pending-limit` 或 `station-pending-limit`）。被挡帧不写 `frames` 行、不返回回执、不推进序号，因而不是不可重试的已收位置；用完全相同的原包与签名重发即可。同一批次按序处理，前面的帧若在本批内补齐缺口并 drain 掉 `held` 前缀，释放的槽位立刻可供本批后续帧使用；单帧被挡不会中止同批其他帧。

序号恰好等于连续前缀加一的填缺口帧不受容量闸门限制：它先暂存再在同一事务内按序处置，会释放它所补齐的整段前缀，使“能安全释放空间的帧”在积压时始终进入接收台。因此忙站点占满份额时，其他站点下一个可独立办成的填缺口帧（例如携带新低压读数的序号 1）仍会被处置并立即反映到站点告警；单个来源的有效签名只能使用本站点份额，不能持续占住其他站点的空间。

查询面对四类互斥情况：已耐久暂存见 `progress.held` 与站点状态的网关 `pending`；序号缺口见 `progress.gaps`（仅由已暂存的乱序帧推断，未见过的位置不计缺口）；有效告警见 `status.gateways[].openIncidents` 与站点 `status`；容量背压而尚未耐久接收见 `progress.backpressure`、`status.backpressure`、`GET /v1/sites/:site/capacity` 与 `GET /v1/gateways/:gateway/backpressure`，每条记录含时间、序号、原因和当时的份额/总量快照。背压不修改 `latest` 与告警：此前仍然有效的异常在背压期间继续可见；若读数随后过期而新读数又被容量挡住，值班员可凭 `backpressure` 记录与 `lastBlockedAt`/`lastReceivedAt` 判定是接收台资源限制还是该网关根本没有相关来件。站点预算调整写 `site-capacity-changed` 审计段，每次背压写 `frame-backpressured` 审计段，可与 `frame-retained`/`frame-settled`/`frame-discarded` 一起按审计链核对预算调整与积压释放对后续上传的影响。

## 离线核验

`verify-receipt --receipt <文件> --key-record <文件> --fingerprint <摘要>` 复核包的签名、来源与内容摘要。指纹应从已信任的注册记录获得。接收时间、处置状态和告警依据属于服务记录，可通过审计证据另行核验。

`verify-audit --page <文件> --anchor <文件> [--target <文件>]` 校验审计段。锚点格式为 `{"position":0,"digest":"<64 个零>"}` 或已保留的后续游标。跨页验证时继续使用上一页的 `next` 与原来的 `target`。审计链能与外部保留的可信检查点比较，观察记录是否改写、截断或遗漏。首次导出取得的终点需要独立保存，才能约束未来验证。
