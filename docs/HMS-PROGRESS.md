# HMS 执行进度

## 2026-12-30 · 2.3.4 同步恢复、历史目标、训练与导入（本地源码）

- 基于 source/2.3.3 的 b2b0c85 开发。Android versionName 为 2.3.4，versionCode 为 27，离线缓存 hms-v1.0.50。保留原发布记录、线上清单和历史构建。未推送、未部署、未生成签名安装包。
- 同步会话到期或返回 401 后保留绑定、同步锚点与本机数据，账号页支持导出和重新登录。重登核对账号后重试。自动同步遇到两端冲突时停止覆盖，手动同步先选择。写入前复核当前账号和数据版本。
- 连续记录跨周回查。首页、饮食、设置和周报共用每日营养目标，手动比例与自动克数分开。按日期保存目标快照，旧版缺失的历史目标标为估算。
- 训练支持暂停及继续、完成前核对时长、历史修正，拦截空训练和无效组。超过 180 分钟需手填。训练摘要与关联消耗同事务写入。导入增加预览、过期预览保护、自动恢复点、失败回滚和撤销。
- Node v24.24.0 完整运行 tests/all.mjs 的 12 个套件，2390 项通过、0 失败，其中 UI 267 项。补测 536 条合成记录在 401 后原账号重登并上传、账号不匹配、取消覆盖、过期会话及存储不足回滚。检查 67 个脚本语法和 59 个离线资源。UI、IndexedDB 和云端使用测试替身，未连接线上账号。移动端验证脚本因本机缺少 Chrome/Edge 未运行，真实浏览器、原签名 Android 升级和真机同步仍待验收。

## 2026-12-27 · 2.3.3 首页、记录流程与周报（本地安装包）

- Android 版本 2.3.3，versionCode 26。release/HMS-健康-2.3.3.apk 共 1,996,731 字节，SHA-256 为 `18188c119e4839f2fb98c8676439970cfcfc5781a91c557b8b67db87cd9a32cb`。签名与 2.3.2 一致，59 个静态文件内容逐字节一致。未推送、未部署，线上更新清单和 dist 保持原样。
- 首页展示净摄入与三项明细，保留五项底栏、自定义首页和备份提醒，增加周报入口。饮食页支持最近食物直达、连续选择和返回原草稿。份量、搜索、草稿、餐次与共享函数拆分，统一手动确认流程。保留按名称估算与手填。「我的食物」长期配方库未启用。
- 训练页按账号保留筛选与输入，重新读取体重和训练状态。体重折叠 BMI 图解，饮水保留快捷杯量和撤销。周报按所选周截至日画趋势，最近 30 天单独计算。新增同步提示和按日期索引查询，拆分公共组件与页面样式。
- 本地全量测试 2356 项通过。原移动验证脚本连接调试端口超时，改用隔离 Chrome 管道执行相同页面断言，涵盖 14 个路由与 4 种视口、SW 注册和离线重开，70 项通过。另测账号切换、跨日、训练草稿、饮水撤销，以及模拟大饼 150 g 加鸡蛋、取消搜索、保存、复用、删除与周报回算。未接入真实付费模型、线上同步或 Android 真机。
- 本机 Chrome 模拟 30 天与 365 天记录各预热后刷新首页 10 次。30 天的中位耗时从 17.55 ms 降至 6.95 ms，最慢从 24.3 ms 降至 8.0 ms。365 天的中位耗时从 125.30 ms 降至 6.25 ms，最慢从 201.2 ms 降至 7.4 ms。每次刷新无范围 getAll 从 8 次降至 0 次。该数据只用于本机代码前后对比。

## 2026-12-27 · 2.3.2 食物名称估算（本地安装包）

- 当前 Android 版本为 2.3.2，versionCode 25。已生成 release/HMS-健康-2.3.2.apk，SHA-256 为 `1d75c98cb5e52615a1c4c3e01fbdee0adda6813998f5ba3193ee500b484b90a7`。未部署、未推送，线上更新清单和 dist 保持原样。
- 手动搜索无匹配或仅部分匹配时可主动按名称估算。复用识别设置，支持调整每 100 g 营养、份量换算、手填、取消和基于近期饮食记录复用。随餐保存 aiEstimated 标记，不写入公共食物库。文字快录保持本地解析。
- 全量测试 2225 通过、0 失败。模拟接口在 320 和 360 像素宽度验证估算、编辑、保存、复用、取消、多项添加、无 Key 与手填。安装包 52 项静态资源逐字节一致，签名与 1.9.2、2.3.1 相同。未调用真实模型，未验证真机安装。
- Gradle 后台进程在当前环境无法连接，改用项目自带 JDK 17、Gradle 8.7 的 GradleMain 匹配 JVM 参数后以单进程离线构建。

## 前期阶段记录（截至 2.3.1）

- **当前工作区与起始版本**：`C:\Users\Administrator\Desktop\hms` · `1.9.2`（`versionCode 22`，Git `main` 最新提交为 `7b79709` `1.9.0`，ahead 2；未提交、未推送、未发布正式版）。
- **本轮范围和基线测试**：完整覆盖 `A00` → `1.9.3`（A01–A07）→ `2.0.0`（B01–B07）→ `2.1.0`（C01–C05）→ `2.2.0`（D01–D04）→ `2.3.0`（E01–E04）→ `Z01`。基线 `node tests/all.mjs`：**2000 passed / 0 failed**（logic 285 / vision 77 / foods-data 124 / gym 372 / cloud 258 / ui 257 / integration 627）。
- **最终验收测试结果**：
  - 全量测试（最新 `2.3.1` 复验后）：**2218 passed / 0 failed**（`logic` 285 / `vision` 77 / `foods-data` 124 / `gym` 372 / `cloud` 258 / `stage-a` 9 / `stage-b` 6 / `stage-c` 5 / `stage-d` 3 / `stage-e` 3 / `ui` 258 / `integration` 818；其余 11 套件于 `task-490` 全绿，`ui` 修正选择器后于 `task-508` 258/0）。
  - 隔离无头浏览器验证 `node tools/verify-mobile.mjs --stage final`：**70 passed / 0 failed，0 console errors**（覆盖 `320×660`、`360×800`、`390×844`、`430×932`、深色模式及 Service Worker 离线重开）；代表截图见 `shots/verify/final/`（另有阶段截图 `shots/verify/stage-a/`、`shots/verify/stage-b/`）。
  - 静态资源与签名安装包：`sw.js` 缓存版本 `hms-v1.0.47`（52 项 PRECACHE）；`android/sync-assets.ps1` 同步 **52 个文件、1,152,958 bytes** 至 `android/app/src/main/assets/www`。已构建最新正式签名包 `release/HMS-健康-2.3.1.apk`（`versionCode 24`，**1,980,679 bytes / 1.89 MB**，SHA-256 `eebd20f5c9f690e521ae6adbbcde07c39304c9199225513d8307bb158b696e14`），经 `android/verify-apk.ps1` 全项校验通过，签名证书指纹与 `1.9.2` / `2.3.0` 完全一致（`55daba95d942240b8cae1bfc8f8a21d6fdb1c0415543506ec08f45a9ea7e653c`），支持直接覆盖升级保留数据。
  - 2.3.1 热修内容：修复「训练 → 运动记录」首次保存后因 `views/training.js` 缓存子页 DOM、`views/exercise.js` 仅在 `catch` 恢复 `saveBtn.disabled` 导致「保存运动」一直置灰且列表不刷新的缺陷；已补充 `invalidateLog()`、`clear(panel)`、跨日失效、训练计划完成/删除联动失效与 `ui.smoke.mjs` 连续保存回归用例。
  - 待推送更新包：`release/app-update-2.3.1/`（含 `HMS-2.3.1.apk`、`version.json`、`previous-1.9.2.json`、`publish.mjs`、`Publish-HMS-2.3.1.cmd`），`publish.mjs --test` 6 项离线自测全过。因当前终端环境无法完成到 CloudBase 的 TLS 握手，**尚未完成云端上传**；`dist/HMS-latest.apk` 与根目录 `version.json` 仍维持线上 `1.9.2` 状态；按用户要求**未执行 `git commit` / `git push`**。
- **需保护的已有改动（未重置、未覆盖）**：`android/app/build.gradle`、`dist/HMS-latest.apk`（**1,924,650 bytes**，修改时间 `2026-12-22T20:12:13`，原封未动）、`docs/SPEC.md`、`js/gym.js`、`release-notes.txt`、`tests/gym.test.mjs`、`version.json`，以及未跟踪文件 `js/gym-arms.js`、`js/gym-core.js`、`js/gym-full.js`、`js/gym-lower.js`、`js/gym-model.js`、`js/gym-player.js`、`js/gym-poses.js`、`js/gym-rig.js`、`js/gym-scene.js`、`js/gym-upper.js`。（`styles.css`、`sw.js`、`tests/integration.mjs`、`tests/ui.smoke.mjs`、`views/gym.js` 在保留既有改动的基础上按本轮任务增量演进。）
- **正在处理的任务编号与最后一次已验证操作**：全部开发任务（`A00`–`E04`）与本地自动化/浏览器/调试包构建验收（`Z01`）已完成。
- **尚未验证项（需外部真机或授权环境）**：
  1. Android **真机**实测（仅验证 Debug APK **构建通过**，未在实体手机验证安装启动、WebView 升级保留数据、通知权限拒绝与送达、开机/改时区重排、桌面小组件刷新与点击跳转、相机拍照与软键盘弹起）。
  2. 云端增量同步 SQL 迁移 `cloud/migrations/002_incremental_sync.sql` 仅提供文件与本地双设备协议单测，**未连接或执行生产数据库**（客户端 `INCREMENTAL_SYNC_ENABLED` 默认关闭）。
  3. 当前终端网络无法连通 CloudBase 静态托管与 `tcb` 鉴权端点（`curl` 默认通道报 `SEC_E_UNTRUSTED_ROOT`、`--noproxy` 与 Node `fetch` 访问 `124.223.146.214:443` 超时、`tcb hosting list` 报 `iaas.cloud.tencent.com/tcb_refresh` `ECONNRESET`），因此**未自动上传**至云端更新源；需用户通过本机正常网络双击 `release/app-update-2.3.0/Publish-HMS-2.3.0.cmd` 推送，或直接传 `release/HMS-健康-2.3.0.apk` 到手机覆盖安装。按用户要求暂不执行 `git push`。
- **回退路径**：
  - 增量同步开关默认关闭（`js/sync-incremental.js` 中 `INCREMENTAL_SYNC_ENABLED = false`），线上保持原整库快照协议，无需回退数据库。
  - 所有 C/D/E 新业务状态存储在既有 `meta` 表（`DB_VERSION = 1`），无破坏性 IndexedDB schema 变更；可随时用导出的无凭据 JSON 备份恢复。
  - 若需回退源码，请按本表各行改动文件手工 `git checkout`（切勿对整个仓库执行 `git reset --hard` 或 `git clean`，以免丢失原有 `1.9.2` 未提交改动及 10 个 `js/gym-*.js` 文件）。

| 编号 | 状态 | 改动文件 | 验收证据或失败原因 | 下一步 |
|---|---|---|---|---|
| A00 | 已验证 | `docs/HMS-PROGRESS.md` | 基线 `node tests/all.mjs` 2000/0；核对 1.9.2/vc22、Git 状态及 12 修改+10 未跟踪保护文件 | 完成 |
| A01 | 已验证 | `js/store.js`, `views/exercise.js`, `views/settings.js`, `tests/stage-a.test.mjs` | 新增 `latestWeightOnOrBefore` 排除未来记录，支持斤/kg 与默认估算标注；`stage-a` 9/0、`verify-mobile` 通过 | 完成 |
| A02 | 已验证 | `js/sync.js`, `js/pure.js`, `js/db.js`, `js/store.js`, `views/settings.js` | 新增 `stripExportSecrets`/`isSensitiveKey`，拆分 `exportJSON` 与只读 `getSyncPayload`（不刷新 `lastExportedAt`），旧备份忽略敏感字段保留本机凭据 | 完成 |
| A03 | 已验证 | `js/pure.js`, `index.html`, `manifest.webmanifest`, `views/settings.js`, `views/account.js`, `views/food.js`, `docs/SPEC.md` | 三态隐私文案（仅本机/云同步/主动拍照识别），不含「永不上云」，登录/退出与手动同步后状态一致 | 完成 |
| A04 | 已验证 | `js/pure.js`, `js/db.js`, `js/store.js`, `js/sync.js`, `views/water.js` | 饮水撤销按账号分库+日期串行持久化（`meta.waterHistory`），按钮显示实际毫升数，外部覆盖禁用撤销 | 完成 |
| A05 | 已验证 | `views/gym.js`, `docs/SPEC.md`, `tests/ui.smoke.mjs` | 区分「热门 (10)」与「全部 (57)」，全库有演示时移除「只看演示」，支持器械别名搜索与清空筛选 | 完成 |
| A06 | 已验证 | `app.js`, `views/food.js`, `views/settings.js` | 未配置 Key 主操作切为手动添加并直达 `#/settings?section=vision&returnTo=food&date=...`，保留日期与草稿 | 完成 |
| A07 | 已验证 | `js/pure.js`, `views/food.js`, `views/dashboard.js` | 新增 `calorieComparison` 统一总摄入/净摄入/剩余/超目标口径，避免运动重复扣减 | 完成 |
| B01 | 已验证 | `styles.css`, `js/ui.js`, `app.js`, `js/store.js`, `tests/stage-b.test.mjs`, `tests/ui.smoke.mjs` | 统一低饱和浅色底（`#F6F5FC`→`#EFEFF7`）、深色、跟随系统及 4 种强调色预设并持久化；无头深色截图通过 | 完成 |
| B02 | 已验证 | `index.html`, `app.js`, `views/training.js`, `tests/stage-b.test.mjs`, `tests/ui.smoke.mjs` | 底部改为 5 项导航（今日/体重/饮食/训练/饮水），训练内含运动记录/动作库/训练计划子页缓存与账号隔离，兼容 `#/exercise`、`#/gym` | 完成 |
| B03 | 已验证 | `views/dashboard.js`, `styles.css`, `tests/ui.smoke.mjs` | 紧凑首屏、热量环与公式、合并「宏量营养素与目标」卡（含纤维下限/钠上限/`<details>` 计算依据及「目标数据暂不可用」降级文案）、3 项只读摘要条与近 7 日趋势 | 完成 |
| B04 | 已验证 | `js/food-parse.js`, `views/food.js`, `tests/stage-b.test.mjs` | 紧凑入口行 + 复制昨日餐次、常吃推荐、中文自然语言录入、营养标签换算（每份/100g、kJ/kcal、mg/g）与真实置信度提示 | 完成 |
| B05 | 已验证 | `views/weight.js`, `tests/ui.smoke.mjs` | 有记录优先展示最新值与 7/30/60 天趋势（缺测不填 0），无记录优先首录；同日覆盖前弹出 `confirmDialog` | 完成 |
| B06 | 已验证 | `js/gym-thumb.js`, `js/store.js`, `views/gym.js`, `tests/stage-b.test.mjs`, `tests/ui.smoke.mjs` | 复用 `poseAt`/`camera` 生成零 WebGL 的 2D SVG 静态缩略图（57 动作全覆盖），支持难度/器械筛选与收藏 | 完成 |
| B07 | 已验证 | `views/settings.js`, `tests/stage-b.test.mjs`, `tests/ui.smoke.mjs` | 设置改为 7 项二级菜单（账号与同步/个人档案/目标与作息/识别设置/外观/数据与备份/关于），支持上下文返回与独立二次确认 | 完成 |
| C01 | 已验证 | `js/training.js`, `js/db.js`, `js/store.js`, `js/sync.js`, `tests/stage-c.test.mjs` | Schema v2（`meta` 表存储，零 IDB 版本迁移），保留未知字段，纳入账号隔离/导入导出/同步/清空范围；`stage-c` 5/0 | 完成 |
| C02 | 已验证 | `js/training.js`, `js/store.js`, `views/training-plans.js` | 支持从动作库开始训练、计划 CRUD、复制/排序/删除及可选推拉腿（PPL）示例导入 | 完成 |
| C03 | 已验证 | `js/training.js`, `js/store.js`, `views/training-plans.js` | 训练中打组（自重/负重/计时）、上次成绩、基于截止时间的休息倒计时（`+30s`/跳过/切后台恢复）、继续或放弃草稿 | 完成 |
| C04 | 已验证 | `js/training.js`, `js/store.js`, `views/training-plans.js` | 幂等完成训练写入关联 `exercises` 记录（重复点击只写一次），删除会话联动清除关联运动记录 | 完成 |
| C05 | 已验证 | `js/training.js`, `views/training-plans.js` | 区分热身/有效组计算个人最佳成绩（PR）、训练历史、近 7 日肌群频次与训练量趋势 | 完成 |
| D01 | 已验证 | `js/reports.js`, `views/reports.js`, `app.js`, `tests/stage-d.test.mjs` | 按周一至周日聚合本地周报，明确有效天数与分母，无记录日不按零摄入计算；`stage-d` 3/0 | 完成 |
| D02 | 已验证 | `js/reports.js`, `views/reports.js` | 支持本周/上周对比（进行中周标注截至日期）、7/30 日趋势及点击日期查看明细 | 完成 |
| D03 | 已验证 | `js/reports.js`, `views/reports.js` | 离线生成 1–3 条可追溯中文摘要，无付费调用、无虚构诊断或预测 | 完成 |
| D04 | 已验证 | `views/settings.js`, `views/dashboard.js`, `js/store.js` | 外观子页支持首页卡片显隐、排序、恢复默认与 4 套主题色预设（按账号保存，隐藏不删数据） | 完成 |
| E01 | 已验证 | `js/sync.js`, `views/account.js`, `tests/stage-e.test.mjs` | 新增 `measureSnapshotCapacity()`（70% 预警 / 90% 危急 / 超限阻止误报成功），提供提前与超限 JSON 导出按钮；`stage-e` 3/0 | 完成 |
| E02 | 已验证 | `js/sync-incremental.js`, `cloud/migrations/002_incremental_sync.sql`, `tests/stage-e.test.mjs` | 默认关闭（`INCREMENTAL_SYNC_ENABLED = false`）的可切换增量同步协议（稳定 ID、游标、tombstone、幂等 opId、冲突副本、快照迁移与回滚），未连生产库 | 完成 |
| E03 | 部分验证 | `js/reminders.js`, `views/settings.js`, `views/account.js`, `android/.../ReminderScheduler.java`, `ReminderReceiver.java`, `HmsBridge.java`, `AndroidManifest.xml` | 本地逻辑测试与 Android Debug APK 编译通过，Web 端明确降级；**未在 Android 真机验证通知权限、免打扰、重启与时区变更** | 待真机验证 |
| E04 | 部分验证 | `js/reminders.js`, `views/water.js`, `views/account.js`, `android/.../HmsWidgetProvider.java`, `MainActivity.java`, `res/layout/widget_hms.xml`, `res/xml/hms_widget_info.xml` | 隐私隔离与退出清空逻辑已接线，Debug APK 编译通过；**未在 Android 真机验证桌面添加、刷新及点击跳转** | 待真机验证 |
| Z01 | 已验证（本地）/ 部分验证（真机） | `sw.js`, `tests/all.mjs`, `tests/integration.mjs`, `tests/ui.smoke.mjs`, `tools/verify-mobile.mjs`, `android/app/src/main/assets/www/*`, `docs/HMS-PROGRESS.md` | `runAll()` **2216/0**；`verify-mobile --stage final` **70/0**（0 console errors，离线 SW 生效）；Debug APK **2,497,812 bytes** 构建成功；正式包 `dist/HMS-latest.apk` 未动 | 待授权真机/发布 |
