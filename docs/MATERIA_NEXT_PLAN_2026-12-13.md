# MATERIA（材研）下一步执行计划：非企业材料库接入与功能验证（2026-12-13）

> **优先级**：`P1（仅次于 P0 简历的第一顺位主力产品）`  
> **目标定位**：通用小 B（独立室内设计师 / 小型设计工作室 / 家装业主，非重型 ERP）AI 选材与确定性算量决策台。  
> **当前决定**：在推向外部静态 Guest Demo 与冷启动之前，**先接入非企业/个人可付费获取的真实材料库进行端到端功能验证**，解决目前目录 `41/43` 无真实报价（`quotes: []`）的真伪验证问题。

---

## 一、已验证基线与 Astra 6.3 已修项目（2026-12-13 `measured`）

- **构建与测试全绿**：`client` `tsc -b` exit 0、`vite build` exit 0（4.54s）、`node --test client/tests/tectonic-requests.test.mjs` **3/3 passed**、全量 `pytest` **359 passed**。
- **已由 `gpt-6.3-astra` 修复并验证**：
  - 清洗 `README.md` 与 `POC-README.md` 中的历史本机个人路径及失效文档链接。
  - 修复 `#tectonic` 在无 FastAPI / 响应卡死 / 空 JSON / 快速切案时的挂死与错位覆盖问题（[tectonicRequests.ts](../client/src/tectonic/tectonicRequests.ts)、[TectonicLoopPreview.tsx](../client/src/tectonic/TectonicLoopPreview.tsx)、[TectonicWorkspace.tsx](../client/src/tectonic/TectonicWorkspace.tsx)）。
- **剩余待处理真实问题**：
  1. 默认首页 `/`（Edition B，[useAuroraEngine.ts:914–938](../client/src/editions/useAuroraEngine.ts#L914)）无 FastAPI 时直接报错 `研究读取失败`。
  2. [poc-catalog-v1.json](../resources/poc-catalog-v1.json) 中 `41/43 (95.35%)` 条配置 `sourcePrice: null`、正式 `quotes: []`（0 条），无法验证“真实价格+规格+损耗”在非合成数据上的链路表现。
  3. 公开 GitHub 前需新建干净脱敏快照，剔除历史 `HEAD` 个人路径与 `verification/*.sqlite3`（2.31 MiB）。

---

## 二、非企业 / 个人可用付费材料库调研与接入选型（2025–2026 实测调研）

| 数据源 / 平台 | 个人获取方式与大致成本 | 实际能拿到的数据能力 | 限制与风控（必看） | 对 MATERIA 的验证用途 |
|---|---|---|---|---|
| **1. 材料在线 / 寻材问料** (`xincailiao.com`) | 个人设计师注册 + 个人付费会员（需端内询价） | 建筑装饰面材/CMF 参数、环保/物理指标、供应商信息、部分会员清单导出 | **无个人 REST API**（API 仅限企业级定制）；免费版限制导出条数，买前需与客服核实个人版 Excel/清单导出额度 | 可作为**人工导出的设计师选材样本源**，通过 CSV/Excel 导入测试参数规范化 |
| **2. 广材网 (`gldjc.com`) / 造价通** | 个人版会员（约数百至千元/年） | 各省市历年/当期官方信息价、市场参考价网页查询 | **严禁个人 API 与爬虫**（触发风控直接封号不退费）；个人版通常限制大批量一键导出 Excel | **不建议作为程序对接源**；仅可人工抽查 5–10 条上海/华东参考价做真实口径对照 |
| **3. 品牌官网工程资料 PDF + 地方造价 PDF**（`costku.com` 个人会员 / 住建委公开文件 / 东鹏·马可波罗·立邦官网） | **¥0 – ¥99**（个人极低成本） | 真实瓷砖/石材/涂料产品手册 PDF（尺寸、厚度、包装 `m²/箱`、防滑耐磨等级）+ 地方工程价格区间 PDF | 排版杂乱、非标表格、单位各异 | ★ **首选方案 #1**：最直接验证 `MATERIA` 护城河——用 [server/pdf_catalog.py](../server/pdf_catalog.py) + LLM 抽字段 + **强制页码 Citation + 缺项显式阻断** |
| **4. 1688 / 淘宝联盟 / 京东联盟个人开发者 API**（或合规按量第三方聚合接口如万威/订单侠） | **¥0 – ¥50 测试包**（个人实名即可开通联盟/第三方测试） | 标准 JSON：**SKU 多规格（尺寸/厚度/片数）、阶梯批发价（1688）或零售挂牌价（淘宝/京东）、起订量 MOQ、主图** | 属于“公开挂牌/电商批发价”，**不是工程甲方含税安装实价**；严禁高频硬爬 | ★ **首选方案 #2**：最快打通**真实结构化外部价格+SKU API 接入验证**，在系统中打上明确标签 `公开参考价（非项目合同价）` |
| **5. Poly Haven / AmbientCG (CC0) + BIMobject / IFC** | **¥0 完全免费开源** | CC0 材质物理属性 JSON + 高清贴图；真实厂商尺寸参数 | 无商业人民币价格 | 用于**公开 GitHub 仓库的零版权默认演示素材包** |

### 推荐组合策略（不要单押“材料在线”）
- **最优双源接入方案**：**「公开品牌/地方信息价 PDF（验证非标抽取与 Citation 溯源） × 1688/电商联盟个人 API（验证外部 JSON 实时入库、MOQ 与阶梯价解析）」**，再加 **5 条人工向本地建材商/熟人拿到的真实小 B 报价单** 做“四层价格隔离”校验（已核验报价 / 公开批发价 / 来源参考区间 / 待询价 `null`）。
- 如果你顺便想体验“材料在线”作为小 B 竞品基准，只需开最低档短期个人账号人工导出 1 份小样清单对比即可，**无需在其身上赌 API 对接**。

---

## 三、分阶段执行计划

### Phase 1（当前优先 · 3–5 天）：真实材料库接入与端到端功能验证
1. **建立接入适配器 (`server/adapters/` 或扩展 `material_intake.py`)**：
   - 接入 **1688/聚合商品详情 JSON 导入器**（或淘宝/京东联盟 SKU 解析）+ **公开 PDF 价目/手册解析链路**（选 1 个真实品类如「商业地面瓷砖与石材」，覆盖 **20–30 个真实 SKU**，包含真实包装箱规、起订量、厚度与真实价格/缺价样本）。
2. **跑通 5 项功能验证并产出评测报告（写入 `verification/`）**：
   - **抽取准确率 & Citation 核验**：AI 抽出的 `规格 / m² per box / MOQ / 价格` 与原文 PDF/API JSON 逐条对账，记录错误率与 Bad Case。
   - **四层价格诚实隔离**：验证当接入 1688 公开批发价 vs 地方参考区间 vs 缺失价时，界面与总账是否严格区分状态，绝不把 `null` 当 `¥0`、绝不把批发参考价混充施工含税总价。
   - **因果重力联动**：在真实 SKU 上改平面面积/切品牌厚度，验证整箱向上取整、损耗计算、`STALE_FROZEN` 旧量作废是否零误差。
   - **耗时与成本账**：记录单份 PDF / 单次搜索接入的真实 Token 消耗、延迟（P50/P95）与单次调用成本。

### Phase 2（功能验证通过后 · 4–6 天）：公网静态化、小 B 种子试跑与 GitHub 开源
1. **零后端 Static Guest Demo**：在 `useAuroraEngine.ts` 下拆出 `GuestProvider`（预载 Phase 1 脱敏后的 20–30 条真实公开规范/示例计算结果），让 `/`（Edition B）与 `/#tectonic` 无 FastAPI 也能直接在线试用。
2. **Inspectability 观察抽屉**：让访客/面试官一键查看检索原文片段、触发的规则阈值、算式与单次成本。
3. **PostHog 漏斗 + N=10–20 小 B 试用**：接入 `demo_opened → study_ready → material_selected → comparison_completed → evidence_opened → report_exported` 与脱敏 Session Replay；拿去小红书（装修/设计师避坑）与行业熟人收集真实录屏与 2 轮改版迭代记录。
4. **干净 GitHub 开源**：新建脱敏公共仓库（剥离 `.sqlite3` 与历史个人路径），补齐 Mermaid 架构图、`DECISIONS.md` 与 GitHub Actions CI。

---

## 四、可直接复制给新窗口的启动 Prompt

```text
请先读取以下文件再动手：
1. docs/MATERIA_NEXT_PLAN_2026-12-13.md
2. server/pdf_catalog.py
3. server/material_intake.py
4. server/poc_catalog.py

背景：我现在进入 MATERIA（材研）的【Phase 1：非企业真实材料库接入与端到端功能验证】。
目标：用个人低成本/合规途径（优先：公开品牌工程手册或地方信息价 PDF + 1688/淘宝/京东联盟个人开发者 SKU 接口或标准导入器）接入 20–30 条真实瓷砖/石材 SKU（含真实箱规、MOQ、参考价与故意保留的缺价样本），全面验证：
1. AI 抽取准确率与 Citation 页码/原文溯源是否可靠；
2. 四层价格状态（已核验报价 / 公开批发或参考价 / 参考区间 / 待询价 null）在前端与总账汇总中是否严格隔离且显式阻断；
3. 改尺 / 替换材质后，整箱损耗取整与 STALE_FROZEN 连锁作废在真实 SKU 上的数学正确性；
4. 记录实测延迟与 Token 成本。

请先帮我检查现有 server/material_intake.py、pdf_catalog.py 与 poc_catalog.py 的输入接口，然后我们一起决定第一批接入的具体数据源（PDF 样本 + API/导入结构）并立刻写适配器与验证脚本。
```
