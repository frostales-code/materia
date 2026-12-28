# MATERIA 材料证据检索与复核

在 Edition B 的已打开试算中，进入「材库 → 证据检索 · RAG」。展开面板会暂时隐藏标本墙，收起后恢复原有筛选。检索只读，不写入材料池、报价、工程量或报告。空数据目录可以直接调用检索 API，进入材库界面仍需要已打开的试算。

## 三分钟演示

1. 输入「R284 每箱面积，查 PDF 手册」。对照 Marazzi 意大利手册第 3 页的 R284 行、1.08 m² 和 3 片/箱。展开检索轨迹，查看词法排名、向量排名与融合得分。
2. 输入「吊顶 600×600 GB 8624 A级 NRC≥0.85」。检查凌云医疗专用卡片的标准与 NRC。换成「Rockfon Sonar 吊顶能按 GB 8624 A级验收吗」，核对拒答及 ASTM E84 出处。
3. 输入「广州 360700110000010692 信息价每块」，再改成「广州 360700110000010692 信息价元/m²」。原表第 49 页同一行左列按块、右列按平方米，价格只取对应材料编码的单元组。
4. 输入「WY-TRZ-800L 正式单价」。缺价应拒答。材料卡仍可作为规格证据。

## 本地复现

在仓库根目录打开 PowerShell。以下命令将运行数据隔离到临时目录。评测脚本还会创建自己的临时目录，重写指定日期的两份评测报告。

```powershell
$env:MATERIAL_ALPHA_DATA_DIR = Join-Path $env:TEMP ("materia-rag-" + [guid]::NewGuid())
.\.venv\Scripts\python.exe -m pytest tests/test_rag_engine.py -v
.\.venv\Scripts\python.exe scripts/eval_materia_rag.py
.\.venv\Scripts\python.exe -m pytest -q
Push-Location client
npx tsc -b
npx vite build
node --test tests/tectonic-requests.test.mjs tests/stage1-contracts.test.mjs
Pop-Location
.\.venv\Scripts\python.exe -m uvicorn server.app:app --host 127.0.0.1 --port 8765
```

本次验证环境限制了对仓库父目录的访问。测试使用同一目录的临时盘符、独立 pytest basetemp 及 Node 的 --preserve-symlinks 和 --preserve-symlinks-main。全量收集忽略 backend-loop/runs/*/pytest-temp 下不可读的历史临时数据。仓库现有测试、比较断言及正式数据目录均未修改。

在另一个 PowerShell 窗口可直接调用接口。

```powershell
$api = 'http://127.0.0.1:8765/api/poc/materials/rag'
Invoke-RestMethod "$api/status"
$body = @{query='Marazzi R284 packing PDF'; top_k=5; mode='hybrid'; use_llm=$false} | ConvertTo-Json
Invoke-RestMethod "$api/query" -Method Post -Body $body -ContentType 'application/json'
$compare = @{material_ids=@('team-floor-b318594d68','team-floor-68678b11f7','team-floor-22e8642a12')} | ConvertTo-Json
Invoke-RestMethod "$api/compare-summary" -Method Post -Body $compare -ContentType 'application/json'
```

默认工作区为 demo。使用 ?workspace=local 选择本地团队库。可在请求体指定确认试算的 study_id，服务会检查归属。比较接口接受 2 至 3 个不同的检索结果 ID。没有匹配记录返回 404，不会调用外部搜索补齐。

## 数据和计算边界

- 43 个配置与 56 个族、来源、标准元数据条目来自 POC 目录。另有 33 个已验证手册条目、36 个国内官方条目、40 个 EPD 条目、129 个广州信息价条目和 42 个一期样本。30 个构造说明取自 tectonic_catalog_v1.json，仅采用名称与构造层，不采纳设计单价。微水泥检索可展示构造做法，不代表有供应商报价。
- PDF 页码从 1 开始，行号相对 pdfplumber 抽取文本，包含首尾行。每页按 13 行切块，重叠 4 行，保留前三行页头。广州价格表另抽取可识别的双列编码行。未做扫描件 OCR。卡片引文逐字对应索引内的字段串，PDF 引文逐字对应抽取文本。核验标记只证明文本可定位。
- 本地索引写入数据目录下 rag_index，以来源文件内容、建索引代码和基准日期形成哈希。进程内以文件大小、修改时间和日期检测变化。若外部程序原地替换了同大小且同时间戳的来源，重启后会重新计算内容哈希。私有卡片与其关联的 PDF 通过请求内覆盖层加入，词法索引在内存创建，向量沿用公共投影。独立语料的 BM25 分数尺度不同，私有结果排序仍需单独评测。
- 向量来自字符 2–4 元组、4096 维哈希 TF-IDF 和固定种子的截断 SVD。查询时取余弦相似度。融合使用 1/(60+排名) 求和，再加型号、短语和文档意图权重。该向量主要学习语料共现，跨语言能力还依赖术语表。
- formal 只表示样本内存在匹配的有效项目基础单价。公开标价与 gov_info 分开显示，区间及缺价不提供正式金额。报价真实性仍以供应商原件为准。项目总价、损耗、阶梯、起订和整箱计算由现有确定性算量流程处理。检索不代替冻结试算的时效检查。防滑按标称等级初筛，未核验的燃烧标准不作为符合依据。
- 默认完全离线。显式启用 use_llm 或 --live-llm 会将问题和候选证据发往已配置服务，顺序为 DeepSeek、Gemini、OpenAI。涉及团队资料时须确认可外发。模型只能选择和排序预先验证的答案与引文，新增金额、不同引文或额外字段会被拒绝。最终保留确定性答复。此次仅用模拟返回测试成功、篡改和回退路径。

## 评测解释

[冻结题集](../resources/rag-eval-benchmark-v1.json) 固定在 2026-12-15。报告按当日基础单价和有效期重放，线上接口使用执行当天。脚本校验题集哈希，直接读取结构化原件及逐页 PDF 检查标签。运行检索时不会读取标注或向模型注入答案。

[报告](../verification/rag_eval_report_2026-12-15.md) 和 [逐题记录](../verification/rag_eval_report_2026-12-15.json) 分开呈现排序、引用和拒答。M0 沿用旧目录及其必需的部位参数，M1/M2 共享新语料并保持各自原始排序，M3 同时改变术语、融合与规则重排。该比较不能单独证明向量通道的因果增益。40 道人工题已用于定位问题，不能充当独立泛化评测。

重点复查 Q03、Q04 和 Q23。第一位正确时，次级材料仍可能属于不同系列、表面或手册。引用逐字一致也无法保证每条证据都支持同一结论。下一轮应锁定新品牌和新手册，按材料族分组留出，另评前五项精确率、事实与引文的一一对应率及误拒成本。
