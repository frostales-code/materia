# MATERIA 材研 · 建筑材料知识库（KB）与 Hybrid RAG 系统设计与演进规划

> **状态**：v2 设计定稿与分阶段排期（基于 2026-12-15 RAG v1 冻结评测与 2026-12-18 Phase 2 静态化基线）  
> **核心原则**：**事实可溯源、标准不偷换、四层价格严格隔离、无证必拒答、算量归确定性内核**。

---

## 1. 现状盘点（As-Is Baseline · `measured`）

MATERIA 已建成可离线运行的 **Hybrid Material RAG v1**（提交 `44c2f6c`）及 **Static Guest 离线子集**（提交 `7aa9513`）：

| 维度 | 当前实现 | 实测指标 / 现状 |
|---|---|---|
| **知识语料规模** | `server/rag_index.py` 聚合 7 类来源 | 43 POC 配置 + 56 族/标准元数据 + 33 已验证手册 + 36 国内官方 + 40 开放 EPD + 129 广州信息价 + **42 Phase 1 真实 SKU** + 30 Tectonic 构造层（不含设计单价）+ 5 份原始品牌/造价 PDF |
| **切块与索引** | `pdfplumber` 逐页 13 行滑窗（重叠 4 行 + 保留前 3 行页头）+ 广州双列编码行特化；SQLite FTS5 BM25 + 4096 维字符 2–4 gram TF-IDF / Truncated SVD | 冷建全量索引 `7127.87 ms`；按文件内容哈希 + 基准日期缓存 |
| **检索与拒答** | `server/rag_engine.py` RRF (`k=60`) + 型号/短语/文档意图加权 + 规则合规校验 + 4 层价格拒答门控 | 40 题冻结评测 M3：`Hit@5 = 1.0`、`PDF@5 = 1.0`、`Compliance@5 = 1.0`、`Grounding = 1.0`、`FalsePrice = 0.0`、`P50 = 11.73 ms`、`P95 = 43.12 ms`、`90/90` 核验引文 |
| **PDF 抽取基线** | `server/adapters/pdf_llm_extractor.py` 单行精确引文 + `Decimal` 严格相等 + 币种/单位防伪校验 | 5 份真实 PDF 抽取 `161/161 (100%)` 引文核验，`P50 = 6.20 s`，总耗 `22,703 tokens`（约 `¥0.1161`），`0` Bad Cases |
| **前端可观测闭环** | Edition B「材库 → 证据检索 · RAG」+ `InspectabilityDrawer.tsx` + `guestProvider.ts` | Live 与零后端 Static Guest 均支持快捷探针、拒答展示、逐行算式追踪与耗时日志 |

---

## 2. 核心缺口与真实技术瓶颈（Gap Analysis）

结合 [RAG_ENGINE.md](RAG_ENGINE.md) 复盘与 Codex 全仓对抗评估，当前 KB 与 RAG v1 存在 5 个必须解决的架构缺口：

1. **G1 · 评测集同源与次位漂移（Q03 / Q04 / Q23）**：
   - 现有 40 题与同仓同源，已用于定位解析 Bug，不能充当独立泛化证明；
   - 首位命中正确时，第 2–5 位候选仍可能跨系列、跨部位或混入无关手册，尚未度量 `Precision@5`、声明-引文 1:1 蕴含率（Claim-Citation Entailment）及误拒成本（False-Abstention Cost）。
2. **G2 · 知识库缺乏实体归并、增量索引与时效治理**：
   - 索引构建为全量冷建（`~7.1 s`），每新增/编辑一条团队私有卡或 PDF 无法增量 Upsert；
   - 同 SKU 来自 PDF 手册、商家 CSV 与官网 URL 三端时，缺乏规范化实体合并与冲突仲裁机制；
   - 扫描件 PDF 无 OCR 管线，且缺少过期报价定期巡检。
3. **G3 · 私有 Overlay 与公共 FTS5 评分尺度失衡**：
   - 私有团队库和试算池材料通过请求内内存 Overlay 建临时 BM25，与公共大语料 IDF 尺度不一致，导致混合排序漂移。
4. **G4 · 跨语言语义与建筑规范等效映射上限**：
   - 字符 2–4 gram + SVD 仅学习局部共现，跨中英文专业建筑词（如 `gres porcellanato` ↔ `哑光通体玻化砖`、`EN 13501-1 A1fl` ↔ `GB 8624 A级`）高度依赖手工同义词表；
   - 不同国家防火/防滑标准（GB / EN / ASTM / DIN）必须显式区分“标准体系差异（不可直接替代验收）”与“性能近似参考”。
5. **G5 · 受控 LLM 合成与私有数据 DLP 闸门尚未生产化**：
   - `use_llm=True` 当前仅跑通模拟回归，尚缺真实的生产级引用锁定合成（Citation-Locked Synthesis）、Token 限额及团队私有报价“默认禁外发”的 DLP 策略。

---

## 3. 目标系统架构设计（To-Be KB & RAG v2）

### 3.1 四层规范化知识底座（Canonical Material KB）

```mermaid
flowchart TD
    subgraph L0["L0 · Raw Evidence Vault (Immutable, SHA-256)"]
        RAW_PDF["品牌手册 / 造价 PDF"]
        RAW_CSV["商家报价 CSV / XLSX"]
        RAW_WEB["已核验官网页 / Open EPD"]
        RAW_IMG["实物小样 / 截图 / 色卡"]
    end

    subgraph L1["L1 · Canonical Entity Graph (Spec vs Price Isolation)"]
        FAM["MaterialFamily (品牌/系列/品类)"]
        SKU["SKU Variant (型号/尺寸/厚度/箱规/表面)"]
        CERT["Compliance Assertion (防火/防滑/NRC/标准体系 + 页码引文)"]
        LEDGER["4-Tier Price Ledger (formal / public / range / inquiry + 地区/有效期/MOQ/阶梯)"]
    end

    subgraph L2["L2 · Dual-Granularity Chunks"]
        CARD_CHK["结构化规范卡块 (Canonical Field Text)"]
        TBL_CHK["表格感知 PDF 块 (跨页继承表头 + 行级坐标)"]
        OCR_CHK["扫描件 OCR 块 (显式标 ocr_reviewed)"]
    end

    subgraph L3["L3 · Unified Hybrid Index (Incremental)"]
        FTS["SQLite FTS5 (统一词表 + 私有分区)"]
        ATTR["结构化属性倒排过滤器 (surface/fire/slip/nrc/tier)"]
        VEC["多语 Dense Embedding (可插拔, 离线回退 SVD)"]
    end

    L0 --> L1
    L1 --> L2
    L2 --> L3
```

**关键数据契约（严禁破坏）**：
- **规格事实与价格账本解耦**：`SKU Variant` 的物理参数（尺寸/厚度/箱规/防滑/防火）按原件内容哈希长期缓存；`PriceQuoteLedger` 独立版本化并绑定 `region / quotedOn / validUntil / taxMode / moq / tiers`，任何报价过期自动失效而不污染物理规格。
- **四层价格诚实隔离**：RAG 回答与候选卡永远显式区分 `formal`（已核验项目基础单价）、`public`（公开挂牌/批发/政府信息价）、`range`（仅参考区间）与 `inquiry`（`null` 待询价）；RAG 只读查证，**绝不替代 `engine.py` / `poc_spatial.py` / `spatialCost.ts` 的整箱与总账计算**。
- **标准体系防偷换**：所有性能声明必须携带 `standard_system`（如 `GB 8624`、`EN 13501-1`、`ASTM E84`、`DIN 51130`）；跨标准提问时显式标明原标准与待复核缺口，绝不把 `ASTM E84 Class A` 伪称为 `GB 8624 A级`。

### 3.2 五段式安全检索与合成流水线（5-Stage Grounded RAG）

```mermaid
flowchart LR
    Q["用户查询 / 设计需求"] --> S1["Stage 1: 意图与硬约束解析<br/>(部位/尺寸/防火标准/防滑/NRC/报价意图)"]
    S1 --> S2["Stage 2: 统一混合召回<br/>(精确SKU + FTS5 + Dense/SVD + 属性预滤)"]
    S2 --> S3["Stage 3: 规则合规校验与系列聚簇重排<br/>(消除跨系列/跨部位次位漂移)"]
    S3 --> S4{"Stage 4: 确定性拒答闸门<br/>(无证 / 缺正式价 / 标准不符 / 约束未达)"}
    S4 -- "触发拒答" --> ABSTAIN["显式拒答 + 缺口说明 + 可用规格引文"]
    S4 -- "通过" --> S5["Stage 5: 引文锁定摘要<br/>(默认离线确定性模板 / 显式授权受控LLM)"]
    S5 --> TRACE["写入 InspectabilityDrawer 全链路 Trace"]
    ABSTAIN --> TRACE
```

**四类标准拒答码（Abstention Contract）**：
- `NO_EVIDENCE_MATCH`：语料中无匹配实体或引文；
- `PRICE_UNVERIFIED_ABSTAIN`：询问正式报价/合同单价，但命中 SKU 仅含 `public` / `range` / `inquiry`；
- `STANDARD_MISMATCH_ABSTAIN`：询问特定国标验收（如 `GB 8624 A级`），但证据仅含其他体系（如 `ASTM E84`）或未核验；
- `CONSTRAINT_UNMET_ABSTAIN`：命中候选全部违反显式硬约束（如防滑要求 `R11` 但仅存 `R9/R10`）。

---

## 4. 分阶段实施路线图（Planning · 映射至 Linear Milestones）

### Milestone R1 · 知识库治理与独立盲测评测基座（预计 1–2 周）
- **KB-1 实体规范化与冲突仲裁**：建立 `SKU Canonicalizer`（同品牌+归一化型号+尺寸自动归并），当 PDF/CSV/网页字段冲突时生成显式 `evidenceConflicts` 而非静默覆盖。
- **KB-2 私有 Overlay 统一词频标定**：消除私有内存 FTS 与公共 FTS5 的 BM25 分数尺度差，改用合并文档频次或按通道 rank-normalized RRF。
- **EVAL-1 独立留出盲测集（Holdout v2）**：按新品牌/新手册留出 **60 道独立盲测题**（不参与规则调参），新增 `Precision@5`、`Claim-Citation 1:1 Alignment` 与 `False-Abstention Rate` 门禁，接入 CI 回归。

### Milestone R2 · 表格感知切块、扫描件 OCR 与增量索引（预计 2 周）
- **KB-3 表格感知 PDF 切块器**：识别跨页规格表表头并自动继承到续页行块；统一抽象“双列/多列单位价目表行解析”，彻底隔离“元/块”与“元/m²”。
- **KB-4 扫描件 OCR 旁路管线**：对 `pdfplumber` 抽取文本为空的页面自动标记 `scanned_review` 并接入可控 OCR（输出显式带 `ocr_unverified` 标记，须人工复核才可晋升）。
- **KB-5 增量索引 Upsert & 报价时效巡检**：将单文档更新耗时从全量 `7.1 s` 压降至 **`< 300 ms`**；新增启动/定时过期报价巡检，自动标注即将到期与已过期 `formal` 报价。

### Milestone R3 · 多语稠密检索、规范知识图谱与精排（预计 2 周）
- **RAG-1 可插拔多语 Dense Embedding**：抽象 `EmbeddingBackend`（默认零依赖本地 SVD；本地/云端可切换 `bge-m3` 或 `text-embedding-3-small`），以盲测集对比消融，仅在 `MRR@5` 与跨语言召回显著提升且 `P95 < 80 ms` 时启用默认。
- **RAG-2 建筑标准对照知识图谱**：结构化录入 `GB 8624 ↔ EN 13501-1 ↔ ASTM E84`、`DIN 51130 (R9–R13) ↔ DCOF/PTV` 对照表，区分“可等效初筛”与“需国内送检”，杜绝标准混用。
- **RAG-3 系列一致性重排（修复 Q03/Q04/Q23）**：对 Top-5 候选加入部位匹配、同系列聚簇与违规项降权，解决首位正确但次位漂移问题。

### Milestone R4 · 受控 LLM 合成、DLP 闸门与静态端同源同步（预计 1–2 周）
- **RAG-4 Citation-Locked Synthesis & DLP**：团队私有报价默认 `allow_external_llm = False`；开启云端 LLM 合成时强制 JSON Schema 仅输出证据 ID 与引文锚点，后台校验器二次比对禁止新增任何未在原文出现的数字/金额。
- **RAG-5 静态 Guest RAG 索引片同步**：扩展 `scripts/build_guest_demo_bundle.py`，同步生成紧凑静态倒排/同义词/引文索引片，使公网零后端 Guest Demo 与本机 RAG 引擎共享同一份拒答与标准校验规则。

---

## 5. 验收红线（Definition of Done）

1. **零幻觉价格**：所有盲测与对抗样本上 `FalsePrice = 0.0`（任何未在原件核实的数字严禁进入回答或总账）。
2. **引文逐字可定位**：`Grounding >= 0.98`，每条 PDF 引文必含页码且可在原始抽取文本中确定性定位。
3. **延迟与成本可控**：离线混合检索 `P50 < 25 ms`、`P95 < 80 ms`；单份 PDF 深度抽取均摊成本 `< ¥0.05` 且全量 Token/耗时记录可见于 `InspectabilityDrawer`。
4. **回放与隔离不回归**：`pytest -q`（413+ 全绿）、`tsc -b` + `vite build` + `node --test`（13+ 全绿）持续作为 CI 强门禁。
