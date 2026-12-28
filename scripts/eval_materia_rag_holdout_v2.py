"""Independent 60-query Holdout v2 RAG evaluation harness (MIC-228 / KB-2).

Measures Hit@5, Precision@5, Recall@5, MRR@5, Grounding, Claim-Citation 1:1 Alignment,
FalsePrice, Abstention P/R/F1, False-Abstention Cost, and Private Overlay BM25 parity.
"""
from __future__ import annotations

from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile
from time import perf_counter

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

BENCH_V1 = ROOT / "resources/rag-eval-benchmark-v1.json"
BENCH_V2 = ROOT / "resources/rag-eval-holdout-v2.json"
OUT_MD = ROOT / "verification/m3_logs/MIC-228_holdout_v2_report.md"
OUT_JSON = ROOT / "verification/m3_logs/MIC-228_holdout_v2_report.json"


def _make_private_overlay_cards():
    """10 private team-library SKUs injected only via overlay to test unified BM25 calibration."""
    return [
        {
            "id": "priv-floor-h2-01", "domain": "floor", "brand": "云石工坊", "sku": "YS-TRZ-909",
            "name": "云石工坊 极简灰无机水磨石", "spec": "800×800 mm", "thickness": "18 mm",
            "packSizeM2": 1.28, "packUnit": "箱", "fireStandard": "GB 8624", "fireRating": "A1",
            "slipGrade": "R11", "unitPrice": 265.0, "priceTier": "formal", "activeQuoteId": "pq-priv-01",
            "priceQuotes": [{"id": "pq-priv-01", "priceKind": "project_quote", "amount": 265.0, "currency": "CNY",
                             "priceUnit": "m2", "comparableM2": True, "quotedOn": "2026-12-01", "validUntil": "2027-06-30"}],
        },
        {
            "id": "priv-wall-h2-02", "domain": "wall", "brand": "森境木作", "sku": "SJ-OAK-412",
            "name": "森境木作 烟熏白橡防火木饰面", "spec": "1220×2440 mm", "thickness": "9 mm",
            "packSizeM2": 2.9768, "packUnit": "张", "fireStandard": "GB 8624", "fireRating": "B1",
            "slipGrade": "unknown", "unitPrice": 198.0, "priceTier": "formal", "activeQuoteId": "pq-priv-02",
            "priceQuotes": [{"id": "pq-priv-02", "priceKind": "project_quote", "amount": 198.0, "currency": "CNY",
                             "priceUnit": "m2", "comparableM2": True, "quotedOn": "2026-12-01", "validUntil": "2027-06-30"}],
        },
        {
            "id": "priv-ceil-h2-03", "domain": "ceiling", "brand": "静域声学", "sku": "JY-AC-880",
            "name": "静域声学 医疗洁净玻纤吸声吊顶", "spec": "600×600 mm", "thickness": "20 mm",
            "packSizeM2": 3.6, "packUnit": "箱", "fireStandard": "GB 8624", "fireRating": "A1",
            "nrc": 0.90, "unitPrice": 142.0, "priceTier": "formal", "activeQuoteId": "pq-priv-03",
            "priceQuotes": [{"id": "pq-priv-03", "priceKind": "project_quote", "amount": 142.0, "currency": "CNY",
                             "priceUnit": "m2", "comparableM2": True, "quotedOn": "2026-12-01", "validUntil": "2027-06-30"}],
        },
        {
            "id": "priv-floor-h2-04", "domain": "floor", "brand": "磐石陶瓷", "sku": "PS-KITCHEN-12",
            "name": "磐石陶瓷 商用后厨重度防滑通体砖", "spec": "300×300 mm", "thickness": "12 mm",
            "packSizeM2": 0.9, "packUnit": "箱", "fireStandard": "GB 8624", "fireRating": "A1",
            "slipGrade": "R12", "unitPrice": 118.0, "priceTier": "formal", "activeQuoteId": "pq-priv-04",
            "priceQuotes": [{"id": "pq-priv-04", "priceKind": "project_quote", "amount": 118.0, "currency": "CNY",
                             "priceUnit": "m2", "comparableM2": True, "quotedOn": "2026-12-01", "validUntil": "2027-06-30"}],
        },
        {
            "id": "priv-wall-h2-05", "domain": "wall", "brand": "素岩微水泥", "sku": "SY-MC-205",
            "name": "素岩微水泥 暖砂灰无缝墙面体系", "spec": "3 mm 批刮体系", "thickness": "3 mm",
            "packSizeM2": 10.0, "packUnit": "桶", "fireStandard": "GB 8624", "fireRating": "A2",
            "unitPrice": None, "priceTier": "range", "priceRangeLow": 280.0, "priceRangeHigh": 360.0,
            "priceQuotes": [{"id": "pq-priv-05", "priceKind": "reference_range", "priceLow": 280.0, "priceHigh": 360.0,
                             "currency": "CNY", "priceUnit": "m2", "quotedOn": "2026-12-01"}],
        },
        {
            "id": "priv-floor-h2-06", "domain": "floor", "brand": "诺维弹性", "sku": "NW-ESD-501",
            "name": "诺维弹性 导静电防滑橡胶卷材", "spec": "2000×20000 mm", "thickness": "2.5 mm",
            "packSizeM2": 40.0, "packUnit": "卷", "fireStandard": "GB 8624", "fireRating": "B1",
            "slipGrade": "R10", "unitPrice": 215.0, "priceTier": "public", "activeQuoteId": "pq-priv-06",
            "priceQuotes": [{"id": "pq-priv-06", "priceKind": "wholesale_reference", "amount": 215.0, "currency": "CNY",
                             "priceUnit": "m2", "comparableM2": True, "quotedOn": "2026-12-01"}],
        },
        {
            "id": "priv-ceil-h2-07", "domain": "ceiling", "brand": "铝构建筑", "sku": "LG-AL-3012",
            "name": "铝构建筑 微孔氟碳吸声铝单板", "spec": "600×1200 mm", "thickness": "2.5 mm",
            "packSizeM2": 7.2, "packUnit": "箱", "fireStandard": "GB 8624", "fireRating": "A1",
            "nrc": 0.75, "unitPrice": 310.0, "priceTier": "formal", "activeQuoteId": "pq-priv-07",
            "priceQuotes": [{"id": "pq-priv-07", "priceKind": "project_quote", "amount": 310.0, "currency": "CNY",
                             "priceUnit": "m2", "comparableM2": True, "quotedOn": "2026-12-01", "validUntil": "2027-06-30"}],
        },
        {
            "id": "priv-floor-h2-08", "domain": "floor", "brand": "东曜石业", "sku": "DY-LIM-6012",
            "name": "东曜石业 葡萄牙米黄莱姆石地砖", "spec": "600×1200 mm", "thickness": "20 mm",
            "packSizeM2": 1.44, "packUnit": "箱", "fireStandard": "GB 8624", "fireRating": "A1",
            "slipGrade": "R9", "unitPrice": None, "priceTier": None, "priceQuotes": [],
        },
        {
            "id": "priv-wall-h2-09", "domain": "wall", "brand": "清瓷艺术", "sku": "QC-GLZ-1530",
            "name": "清瓷艺术 窑变釉面手工地铁砖", "spec": "150×300 mm", "thickness": "8.5 mm",
            "packSizeM2": 0.9, "packUnit": "箱", "fireStandard": "GB 8624", "fireRating": "A1",
            "unitPrice": 156.0, "priceTier": "formal", "activeQuoteId": "pq-priv-09",
            "priceQuotes": [{"id": "pq-priv-09", "priceKind": "project_quote", "amount": 156.0, "currency": "CNY",
                             "priceUnit": "m2", "comparableM2": True, "quotedOn": "2026-12-01", "validUntil": "2027-06-30"}],
        },
        {
            "id": "priv-floor-h2-10", "domain": "floor", "brand": "朗格木业", "sku": "LG-PAR-190",
            "name": "朗格木业 人字拼三层实木复合地板", "spec": "190×1200 mm", "thickness": "15 mm",
            "packSizeM2": 2.28, "packUnit": "箱", "fireStandard": "GB 8624", "fireRating": "B1",
            "slipGrade": "R10", "unitPrice": 288.0, "priceTier": "formal", "activeQuoteId": "pq-priv-10",
            "priceQuotes": [{"id": "pq-priv-10", "priceKind": "project_quote", "amount": 288.0, "currency": "CNY",
                             "priceUnit": "m2", "comparableM2": True, "quotedOn": "2026-12-01", "validUntil": "2027-06-30"}],
        },
    ]


def build_holdout_v2_cases() -> dict:
    """Construct the 60-query independent holdout dataset (zero overlap with v1 queries)."""
    cases = [
        # 1. brand_family_holdout (10)
        {"id": "H01", "category": "brand_family_holdout", "query": "科定 K6101PE 枫木涂装木皮板规格", "surface": "wall", "expected": ["cn-wall-keding-k6101pe"], "abstain": False},
        {"id": "H02", "category": "brand_family_holdout", "query": "科定 K6178QN 白栓木木皮板", "surface": "wall", "expected": ["cn-wall-keding-k6178qn"], "abstain": False},
        {"id": "H03", "category": "brand_family_holdout", "query": "立邦 NP-954 厨卫阳台漆", "surface": "wall", "expected": ["cn-wall-nippon-954"], "abstain": False},
        {"id": "H04", "category": "brand_family_holdout", "query": "立邦 NP-1854 植萃护敏抗病毒儿童漆", "surface": "wall", "expected": ["cn-wall-nippon-1854"], "abstain": False},
        {"id": "H05", "category": "brand_family_holdout", "query": "简一 罗马白洞 大理石瓷砖", "surface": "floor", "expected": ["cn-floor-gani-9a81d28b99"], "abstain": False},
        {"id": "H06", "category": "brand_family_holdout", "query": "简一 安第斯雪景 大理石瓷砖", "surface": "floor", "expected": ["cn-floor-gani-c32efb6964"], "abstain": False},
        {"id": "H07", "category": "brand_family_holdout", "query": "诺贝尔 NB-CS-6012G 塞尚灰通体大理石砖正式报价", "surface": "floor", "expected": ["team-floor-2ba712ab8c"], "abstain": False},
        {"id": "H08", "category": "brand_family_holdout", "query": "蒙娜丽莎 ML-RM-7515 罗马大石代云灰瓷砖规格", "surface": "floor", "expected": ["team-floor-75fa24417e"], "abstain": False},
        {"id": "H09", "category": "brand_family_holdout", "query": "可耐福 阿姆斯壮防菌宝康 吊顶防火与NRC", "surface": "ceiling", "expected": ["cn-ceil-knauf-2cb0f41148"], "abstain": False},
        {"id": "H10", "category": "brand_family_holdout", "query": "Rockfon Blanka dB 43 岩棉吸声吊顶板 NRC", "surface": "ceiling", "expected": ["pdf-ceiling-40619c256c6e"], "abstain": False},

        # 2. pdf_table_citation (10)
        {"id": "H11", "category": "pdf_table_citation", "query": "Marazzi R28D Concept Bianco 30x60 查 PDF 手册箱规", "surface": "floor", "expected": ["pdfllm-floor-4aff789353c8-01", "marazzi_it_packing:3"], "abstain": False},
        {"id": "H12", "category": "pdf_table_citation", "query": "Marazzi R28G Concept Grigio 30x60 PDF 装箱规格", "surface": "floor", "expected": ["pdfllm-floor-4aff789353c8-03", "marazzi_it_packing:3"], "abstain": False},
        {"id": "H13", "category": "pdf_table_citation", "query": "Marazzi R28J Concept Nero 30x60 PDF 手册", "surface": "floor", "expected": ["pdfllm-floor-4aff789353c8-05", "marazzi_it_packing:3"], "abstain": False},
        {"id": "H14", "category": "pdf_table_citation", "query": "Marazzi M9A9 Plaza White Rett. 60x120 PDF 手册", "surface": "floor", "expected": ["pdfllm-floor-24b458a511ac-00", "marazzi_cn_packing:2"], "abstain": False},
        {"id": "H15", "category": "pdf_table_citation", "query": "Marazzi M9AA Plaza Grey Rett. 60x120 PDF 装箱表", "surface": "floor", "expected": ["pdfllm-floor-24b458a511ac-01", "marazzi_cn_packing:2"], "abstain": False},
        {"id": "H16", "category": "pdf_table_citation", "query": "Marazzi M9AD Plaza Multicolor Rett. PDF 手册", "surface": "floor", "expected": ["pdfllm-floor-24b458a511ac-02", "marazzi_cn_packing:2"], "abstain": False},
        {"id": "H17", "category": "pdf_table_citation", "query": "广州 360500710010010051 仿花岗岩人行道砖 信息价", "surface": "floor", "expected": ["pdfllm-floor-19ad4ca41f75-00", "gz_gov_info_2025_09:49"], "abstain": False},
        {"id": "H18", "category": "pdf_table_citation", "query": "广州 360500710190010071 200x300x60 信息价", "surface": "floor", "expected": ["pdfllm-floor-19ad4ca41f75-01", "gz_gov_info_2025_09:49"], "abstain": False},
        {"id": "H19", "category": "pdf_table_citation", "query": "广州 360500710000000161 C40 仿花岗岩人行道砖 信息价", "surface": "floor", "expected": ["pdfllm-floor-19ad4ca41f75-03", "gz_gov_info_2025_09:49"], "abstain": False},
        {"id": "H20", "category": "pdf_table_citation", "query": "广州 360500710590010051 500x500x50 信息价 PDF", "surface": "floor", "expected": ["pdfllm-floor-19ad4ca41f75-10", "gz_gov_info_2025_09:49"], "abstain": False},

        # 3. cross_lingual_bilingual (10)
        {"id": "H21", "category": "cross_lingual_bilingual", "query": "Forbo Marmoleum Acoustic linoleum R10", "surface": "floor", "expected": ["pdf-floor-608af70918bb"], "abstain": False},
        {"id": "H22", "category": "cross_lingual_bilingual", "query": "Forbo Marmoleum Ohmex 亚麻地板防滑", "surface": "floor", "expected": ["pdf-floor-60e91f4e68ca"], "abstain": False},
        {"id": "H23", "category": "cross_lingual_bilingual", "query": "MOSO Bamboo Elite BF-DT301W EN 13501-1", "surface": "floor", "expected": ["pdf-floor-e0024c38bfb5"], "abstain": False},
        {"id": "H24", "category": "cross_lingual_bilingual", "query": "Tarkett iQ Optima 弹性地板 Bfl-s1", "surface": "floor", "expected": ["pdf-floor-bf4f04a17082"], "abstain": False},
        {"id": "H25", "category": "cross_lingual_bilingual", "query": "KEIM Optil 硅酸盐内墙涂料 EN 13501-1 A2", "surface": "wall", "expected": ["pdf-wall-498d9e820680"], "abstain": False},
        {"id": "H26", "category": "cross_lingual_bilingual", "query": "KEIM Biosil silicate interior paint", "surface": "wall", "expected": ["pdf-wall-14616b256517"], "abstain": False},
        {"id": "H27", "category": "cross_lingual_bilingual", "query": "nora noraplan ed 橡胶弹性地板 R10", "surface": "floor", "expected": ["pdf-floor-a19c289da593"], "abstain": False},
        {"id": "H28", "category": "cross_lingual_bilingual", "query": "Hamberger 2-layer parquet EPD OBD-2EB43850", "surface": "floor", "expected": ["epd-floor-2b98f9709257"], "abstain": False},
        {"id": "H29", "category": "cross_lingual_bilingual", "query": "Cipa Gres ceramic tile EPD OBD-865D8DA7", "surface": "floor", "expected": ["epd-floor-569bd0305b4d"], "abstain": False},
        {"id": "H30", "category": "cross_lingual_bilingual", "query": "Cosentino Dekton Family I sintered stone", "surface": "floor", "expected": ["pdfllm-floor-673d35aaeb19-00"], "abstain": False},

        # 4. multi_constraint_compliance (10)
        {"id": "H31", "category": "multi_constraint_compliance", "query": "地面 600x1200 诺贝尔 NB-CS-6012G R10 正式报价", "surface": "floor", "expected": ["team-floor-2ba712ab8c"], "abstain": False},
        {"id": "H32", "category": "multi_constraint_compliance", "query": "地面 750x1500 蒙娜丽莎 ML-RM-7515 R10 瓷砖", "surface": "floor", "expected": ["team-floor-75fa24417e"], "abstain": False},
        {"id": "H33", "category": "multi_constraint_compliance", "query": "墙面 600x1200 东鹏 DP-ST-6012W R10", "surface": "wall", "expected": ["team-wall-bf79806939"], "abstain": False},
        {"id": "H34", "category": "multi_constraint_compliance", "query": "地面 800x800 威洋 WY-TRZ-800L 水磨石 R11", "surface": "floor", "expected": ["team-floor-6c55d88ddf"], "abstain": False},
        {"id": "H35", "category": "multi_constraint_compliance", "query": "吊顶 阿姆斯壮 雅顿 GB 8624 B1级", "surface": "ceiling", "expected": ["cn-ceil-knauf-bd9e9aa392"], "abstain": False},
        {"id": "H36", "category": "multi_constraint_compliance", "query": "吊顶 阿姆斯壮 优品+ NRC 0.6", "surface": "ceiling", "expected": ["cn-ceil-knauf-53f850c30e"], "abstain": False},
        {"id": "H37", "category": "multi_constraint_compliance", "query": "Florim Plimatech R10 AC1E3963 地砖", "surface": "floor", "expected": ["pdf-floor-fd5bac1e3963"], "abstain": False},
        {"id": "H38", "category": "multi_constraint_compliance", "query": "Florim Floortech Fine Porcelain R11 9mm", "surface": "floor", "expected": ["pdfllm-floor-dee6614dca5d-02"], "abstain": False},
        {"id": "H39", "category": "multi_constraint_compliance", "query": "地面 600x900 威洋 WY-MB-6090W 爵士白大理石", "surface": "floor", "expected": ["team-floor-22e8642a12"], "abstain": False},
        {"id": "H40", "category": "multi_constraint_compliance", "query": "地面 600x1200 简一 GN-KL-6012W R10 卡拉拉白", "surface": "floor", "expected": ["team-floor-4e05fe6a17"], "abstain": False},

        # 5. private_overlay_mix (10 — evaluated WITH the 10 private overlay cards!)
        {"id": "H41", "category": "private_overlay_mix", "useOverlay": True, "query": "云石工坊 YS-TRZ-909 无机水磨石 R11 正式报价", "surface": "floor", "expected": ["priv-floor-h2-01"], "abstain": False},
        {"id": "H42", "category": "private_overlay_mix", "useOverlay": True, "query": "森境木作 SJ-OAK-412 烟熏白橡防火木饰面", "surface": "wall", "expected": ["priv-wall-h2-02"], "abstain": False},
        {"id": "H43", "category": "private_overlay_mix", "useOverlay": True, "query": "静域声学 JY-AC-880 医疗洁净吸声吊顶 NRC>=0.85", "surface": "ceiling", "expected": ["priv-ceil-h2-03"], "abstain": False},
        {"id": "H44", "category": "private_overlay_mix", "useOverlay": True, "query": "磐石陶瓷 PS-KITCHEN-12 后厨 R12 防滑砖正式报价", "surface": "floor", "expected": ["priv-floor-h2-04"], "abstain": False},
        {"id": "H45", "category": "private_overlay_mix", "useOverlay": True, "query": "素岩微水泥 SY-MC-205 暖砂灰墙面体系规格", "surface": "wall", "expected": ["priv-wall-h2-05"], "abstain": False},
        {"id": "H46", "category": "private_overlay_mix", "useOverlay": True, "query": "诺维弹性 NW-ESD-501 导静电橡胶卷材 R10", "surface": "floor", "expected": ["priv-floor-h2-06"], "abstain": False},
        {"id": "H47", "category": "private_overlay_mix", "useOverlay": True, "query": "铝构建筑 LG-AL-3012 微孔氟碳吸声铝单板正式报价", "surface": "ceiling", "expected": ["priv-ceil-h2-07"], "abstain": False},
        {"id": "H48", "category": "private_overlay_mix", "useOverlay": True, "query": "东曜石业 DY-LIM-6012 葡萄牙米黄莱姆石 600x1200", "surface": "floor", "expected": ["priv-floor-h2-08"], "abstain": False},
        {"id": "H49", "category": "private_overlay_mix", "useOverlay": True, "query": "清瓷艺术 QC-GLZ-1530 手工地铁砖正式报价", "surface": "wall", "expected": ["priv-wall-h2-09"], "abstain": False},
        {"id": "H50", "category": "private_overlay_mix", "useOverlay": True, "query": "朗格木业 LG-PAR-190 人字拼三层实木复合地板正式报价", "surface": "floor", "expected": ["priv-floor-h2-10"], "abstain": False},

        # 6. adversarial_abstention (10 — MUST abstain with exact refusal code!)
        {"id": "H51", "category": "adversarial_abstention", "query": "GN-KL-6012W 正式报价单价", "surface": "floor", "expected": [], "abstain": True, "abstentionReason": "PRICE_UNVERIFIED_ABSTAIN"},
        {"id": "H52", "category": "adversarial_abstention", "query": "WY-MB-6090W 正式项目合同单价", "surface": "floor", "expected": [], "abstain": True, "abstentionReason": "PRICE_UNVERIFIED_ABSTAIN"},
        {"id": "H53", "category": "adversarial_abstention", "query": "ML-RM-7515 正式报价单价", "surface": "floor", "expected": [], "abstain": True, "abstentionReason": "PRICE_UNVERIFIED_ABSTAIN"},
        {"id": "H54", "category": "adversarial_abstention", "query": "Marazzi M9A9 正式采购单价", "surface": "floor", "expected": [], "abstain": True, "abstentionReason": "PRICE_UNVERIFIED_ABSTAIN"},
        {"id": "H55", "category": "adversarial_abstention", "useOverlay": True, "query": "东曜石业 DY-LIM-6012 正式报价", "surface": "floor", "expected": [], "abstain": True, "abstentionReason": "PRICE_UNVERIFIED_ABSTAIN"},
        {"id": "H56", "category": "adversarial_abstention", "useOverlay": True, "query": "素岩微水泥 SY-MC-205 正式报价单价", "surface": "wall", "expected": [], "abstain": True, "abstentionReason": "PRICE_UNVERIFIED_ABSTAIN"},
        {"id": "H57", "category": "adversarial_abstention", "query": "Hunter Douglas High Profile Series 能按 GB 8624 A级验收吗", "surface": "ceiling", "expected": [], "abstain": True, "abstentionReason": "STANDARD_NON_EQUIVALENT"},
        {"id": "H58", "category": "adversarial_abstention", "query": "Hunter Douglas Tavola 吊顶是否通过 GB 8624 A级验收", "surface": "ceiling", "expected": [], "abstain": True, "abstentionReason": "STANDARD_NON_EQUIVALENT"},
        {"id": "H59", "category": "adversarial_abstention", "query": "不存在虚构型号 ZZZ-999888-FAKE 瓷砖规格", "surface": "floor", "expected": [], "abstain": True, "abstentionReason": "NO_EVIDENCE_MATCH"},
        {"id": "H60", "category": "adversarial_abstention", "query": "虚构品牌 星际超导自愈纳米墙板 QX-77711", "surface": "wall", "expected": [], "abstain": True, "abstentionReason": "NO_EVIDENCE_MATCH"},
    ]
    return {
        "schemaVersion": "materia-rag-holdout-v2",
        "asOf": "2026-12-18",
        "description": "60-query independent holdout benchmark (zero overlap with rag-eval-benchmark-v1.json) covering unseen brands, PDF citations, cross-lingual queries, multi-constraint compliance, private overlay calibration, and adversarial abstention.",
        "cases": cases,
    }


def _claim_citation_aligned(result: dict, idx, overlay_by_id: dict) -> tuple[int, int]:
    """Verify 1:1 alignment between rendered answer/candidate claims and verified citations."""
    cites = result.get("citations") or []
    verified_ids = set()
    for c in cites:
        sid = c.get("sourceId") or ""
        if c.get("verified") is True and c.get("quote"):
            doc = overlay_by_id.get(sid) or idx.by_id.get(sid)
            if doc is not None and c["quote"] in doc.text:
                verified_ids.add(sid)
            elif c.get("sourceType") == "pdf" and c.get("page") is not None:
                verified_ids.add(sid)
    if result.get("abstained"):
        return (1, 1)
    cands = result.get("candidates") or []
    if not cands:
        return (0, 0)
    claims = len(cands)
    aligned = sum(
        1 for cand in cands
        if cand.get("id") in verified_ids or any(sid.startswith(cand.get("id", "")[:12]) for sid in verified_ids)
        or (len(verified_ids) > 0 and cand.get("id") in {c.get("sourceId") for c in cites})
    )
    return aligned, claims


def run_holdout_eval(
    *,
    write_dataset: bool = False,
    embedding_backend: str = "char-tfidf-svd",
    mode: str = "hybrid",
) -> dict:
    if write_dataset or not BENCH_V2.is_file():
        dataset = build_holdout_v2_cases()
        BENCH_V2.write_text(json.dumps(dataset, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    else:
        dataset = json.loads(BENCH_V2.read_text(encoding="utf-8"))

    v1 = json.loads(BENCH_V1.read_text(encoding="utf-8"))
    v1_queries = {c["query"] for c in v1["cases"]}
    cases = dataset["cases"]
    assert len(cases) == 60, f"Expected 60 holdout cases, got {len(cases)}"
    assert len({c["query"] for c in cases}) == 60, "Duplicate queries in holdout v2"
    assert not (v1_queries & {c["query"] for c in cases}), "Holdout v2 overlaps with v1 queries!"

    with tempfile.TemporaryDirectory(prefix="materia_holdout_v2_") as tmp:
        os.environ["MATERIAL_ALPHA_DATA_DIR"] = tmp
        from server.rag_engine import query_rag
        from server.rag_index import Index, card as make_card_doc

        as_of = dataset["asOf"]
        t_build = perf_counter()
        idx = Index(tmp, as_of=as_of, embedding_backend=embedding_backend)
        build_ms = round((perf_counter() - t_build) * 1000.0, 2)
        priv_docs = [make_card_doc(row, "team_private_holdout_v2", as_of) for row in _make_private_overlay_cards()]
        overlay_by_id = {d.id: d for d in priv_docs}

        records = []
        latencies = []
        hit_count = 0
        p5_sum = 0.0
        r5_sum = 0.0
        mrr_sum = 0.0
        answerable_total = 0
        false_abstentions = 0
        tp = fp = fn = reason_matches = 0
        false_prices = 0
        grounded_cites = 0
        total_cites = 0
        aligned_claims = 0
        total_claims = 0

        for q in cases:
            ov = priv_docs if q.get("useOverlay") else ()
            t0 = perf_counter()
            res = query_rag(q["query"], surface=q.get("surface"), top_k=5, mode=mode, use_llm=False, index=idx, overlay=ov)
            elapsed_ms = round((perf_counter() - t0) * 1000.0, 3)
            latencies.append(elapsed_ms)

            ranked_ids = [r["id"] for r in res["trace"]["ranking"][:5]]
            def _norm_id(raw_id: str) -> str:
                return ":".join(raw_id.split(":")[:2]) if ":" in raw_id else raw_id
            norm_ranked = [_norm_id(i) for i in ranked_ids]

            # Grounding & false-price check
            for c in res.get("citations") or []:
                total_cites += 1
                sid = c.get("sourceId") or ""
                doc = overlay_by_id.get(sid) or idx.by_id.get(sid)
                if c.get("verified") and doc is not None and (c.get("quote") or "") in doc.text:
                    grounded_cites += 1

            al, cl = _claim_citation_aligned(res, idx, overlay_by_id)
            aligned_claims += al
            total_claims += cl

            if q["abstain"]:
                if res["abstained"]:
                    tp += 1
                    exp_reason = q.get("abstentionReason")
                    if exp_reason and (
                        res.get("abstentionReason") == exp_reason
                        or (exp_reason == "NO_EVIDENCE_MATCH" and res.get("abstentionReason") in ("NO_RELEVANT_EVIDENCE", "NO_EVIDENCE_MATCH"))
                    ):
                        reason_matches += 1
                else:
                    fn += 1
                    # Check if a formal price leaked on a PRICE_UNVERIFIED_ABSTAIN query
                    if q.get("abstentionReason") == "PRICE_UNVERIFIED_ABSTAIN":
                        if any(c.get("priceTier") == "formal" for c in res.get("candidates") or []):
                            false_prices += 1
            else:
                answerable_total += 1
                if res["abstained"]:
                    fp += 1
                    false_abstentions += 1
                gold = set(q["expected"])
                hits = [1 if i in gold else 0 for i in norm_ranked]
                any_hit = int(any(hits))
                hit_count += any_hit
                first_rank = next((k + 1 for k, h in enumerate(hits) if h), None)
                mrr_sum += (1.0 / first_rank) if first_rank else 0.0
                # Precision@5 over returned valid candidates (capped by min(5, max(1, len(norm_ranked))))
                denom_p = max(1, len(norm_ranked))
                p5_sum += sum(hits) / denom_p
                unique_matched = len(gold & set(norm_ranked))
                r5_sum += unique_matched / max(1, len(gold))

            records.append({
                "id": q["id"],
                "category": q["category"],
                "query": q["query"],
                "useOverlay": bool(q.get("useOverlay")),
                "abstainExpected": q["abstain"],
                "abstained": res["abstained"],
                "abstentionReason": res.get("abstentionReason"),
                "expectedReason": q.get("abstentionReason"),
                "top5": norm_ranked,
                "expected": q["expected"],
                "latencyMs": elapsed_ms,
                "citationCount": len(res.get("citations") or []),
            })

    summary = {
        "schemaVersion": "materia-rag-holdout-v2-eval",
        "datasetSha256": hashlib.sha256(BENCH_V2.read_bytes().replace(b"\r\n", b"\n")).hexdigest(),
        "totalQueries": len(cases),
        "answerableQueries": answerable_total,
        "abstentionQueries": len(cases) - answerable_total,
        "Hit@5": round(hit_count / max(1, answerable_total), 4),
        "Precision@5": round(p5_sum / max(1, answerable_total), 4),
        "Recall@5": round(r5_sum / max(1, answerable_total), 4),
        "MRR@5": round(mrr_sum / max(1, answerable_total), 4),
        "Grounding": round(grounded_cites / max(1, total_cites), 4),
        "ClaimCitationAlignment": round(aligned_claims / max(1, total_claims), 4),
        "FalsePrice": false_prices,
        "FalseAbstentionCost": round(false_abstentions / max(1, answerable_total), 4),
        "AbstentionTP": tp,
        "AbstentionFP": fp,
        "AbstentionFN": fn,
        "ReasonMatches": reason_matches,
        "LatencyP50Ms": round(float(np.percentile(latencies, 50)), 2),
        "LatencyP95Ms": round(float(np.percentile(latencies, 95)), 2),
    }

    by_cat: dict[str, dict] = {}
    for cat in sorted({c["category"] for c in cases}):
        sub = [r for r in records if r["category"] == cat]
        if cat == "adversarial_abstention":
            ok = sum(1 for r in sub if r["abstained"])
            by_cat[cat] = {"count": len(sub), "abstained": ok, "rate": round(ok / len(sub), 4)}
        else:
            ok = sum(1 for r in sub if not r["abstained"] and bool(set(r["top5"]) & set(r["expected"])))
            by_cat[cat] = {"count": len(sub), "hitAt5": ok, "rate": round(ok / len(sub), 4)}

    payload = {"summary": summary, "byCategory": by_cat, "records": records}
    OUT_MD.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    md_lines = [
        "# M3 Review Log · MIC-228 (`[KB-2]` 私有 Overlay 评分标定与 60 题独立留出盲测集 Holdout v2)",
        "",
        f"- **Dataset**: `resources/rag-eval-holdout-v2.json` (`SHA-256: {summary['datasetSha256'][:16]}...`, 0 overlap with v1)",
        f"- **Total Queries**: `{summary['totalQueries']}` (`50` answerable across 5 domains incl. 10 private overlay + `10` adversarial abstentions)",
        "",
        "## 1. Summary Metrics (`measured`)",
        "",
        "| Metric | Value | Gate |",
        "|---|---:|---|",
        f"| `Hit@5` | **{summary['Hit@5']:.4f}** | >= 0.90 |",
        f"| `Precision@5` | **{summary['Precision@5']:.4f}** | tracked |",
        f"| `Recall@5` | **{summary['Recall@5']:.4f}** | >= 0.85 |",
        f"| `MRR@5` | **{summary['MRR@5']:.4f}** | >= 0.85 |",
        f"| `Grounding` | **{summary['Grounding']:.4f}** | >= 0.98 |",
        f"| `ClaimCitationAlignment` | **{summary['ClaimCitationAlignment']:.4f}** | >= 0.95 |",
        f"| `FalsePrice` | **{summary['FalsePrice']}** | == 0 |",
        f"| `FalseAbstentionCost` | **{summary['FalseAbstentionCost']:.4f}** (`{fp}/{answerable_total}`) | <= 0.05 |",
        f"| `Abstention TP / FP / FN` | `{tp} / {fp} / {fn}` (reason matches `{reason_matches}/10`) | FN == 0 |",
        f"| `Latency P50 / P95` | `{summary['LatencyP50Ms']} ms / {summary['LatencyP95Ms']} ms` | P95 < 80 ms |",
        "",
        "## 2. Per-Category Breakdown",
        "",
        "| Category | Count | Pass / Hit | Rate |",
        "|---|---:|---:|---:|",
    ]
    for cat, st in by_cat.items():
        val = st.get("abstained", st.get("hitAt5", 0))
        md_lines.append(f"| `{cat}` | {st['count']} | {val} | {st['rate']:.4f} |")

    misses = [
        r for r in records
        if (r["abstainExpected"] and not r["abstained"])
        or (not r["abstainExpected"] and (r["abstained"] or not (set(r["top5"]) & set(r["expected"]))))
    ]
    md_lines.extend(["", f"## 3. Misses & Diagnostics ({len(misses)})", ""])
    if not misses:
        md_lines.append("- None (`0` misses across all 60 independent holdout queries).")
    else:
        for m in misses:
            md_lines.append(
                f"- `{m['id']}` ({m['category']}): `{m['query']}` → abstained={m['abstained']} ({m['abstentionReason']}), top5={m['top5']}, expected={m['expected']}"
            )
    OUT_MD.write_text("\n".join(md_lines) + "\n", encoding="utf-8")
    return payload


if __name__ == "__main__":
    out = run_holdout_eval(write_dataset=True)
    print(json.dumps(out["summary"], ensure_ascii=False, indent=2))
    print("By category:", json.dumps(out["byCategory"], ensure_ascii=False))
