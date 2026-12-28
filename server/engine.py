"""Deterministic local cost rules. Decimal strings are the public numeric format."""
from collections import defaultdict
from datetime import date
from decimal import Decimal, DecimalException, InvalidOperation, ROUND_CEILING, ROUND_HALF_UP, ROUND_DOWN, localcontext


ZERO = Decimal("0")
CENT = Decimal("0.01")


def number(value, name="number", *, nullable=False, positive=False):
    if value is None or value == "":
        if nullable:
            return None
        raise ValueError(f"{name}: 缺少数值")
    if isinstance(value, bool):
        raise ValueError(f"{name}: 非法数值")
    if len(str(value)) > 256:
        raise ValueError(f"{name}: 数值长度超过本地限制")
    try:
        result = Decimal(str(value))
    except (InvalidOperation, TypeError, ValueError):
        raise ValueError(f"{name}: 非法数值") from None
    if not result.is_finite() or result < 0 or (positive and result <= 0) or abs(result.adjusted()) > 100:
        raise ValueError(f"{name}: 必须为有限非负数" + ("且大于零" if positive else ""))
    return result


def fmt(value):
    return None if value is None else format(value, "f")


def money(value):
    return value.quantize(CENT, rounding=ROUND_HALF_UP)


def ceil(value):
    return value.to_integral_value(rounding=ROUND_CEILING)


def index(items):
    return items if isinstance(items, dict) else {item["id"]: item for item in items}


def _date(value, field, nullable=False):
    if value is None and nullable:
        return None
    try:
        return date.fromisoformat(value)
    except (ValueError, TypeError):
        raise ValueError(f"{field}: 日期必须为 YYYY-MM-DD") from None


def _quote_checks(project, quote, material, revision=None):
    issues, warnings = [], []
    as_of = _date(project.get("as_of"), "as_of")
    quoted = _date(quote.get("quoted_on"), "quoted_on")
    until = _date(quote.get("valid_until"), "valid_until", nullable=True)
    if until and until < quoted:
        raise ValueError("报价有效期早于报价日期")
    if revision is not None and quote.get("revision") != revision:
        issues.append("报价版本已变化，须重新确认引用")
    if quote.get("status") != "approved":
        issues.append("报价尚未审核通过")
    if quote.get("material_id") != material.get("id"):
        issues.append("报价材料或规格不匹配")
    material_revision = material.get("revision")
    if material_revision is not None:
        if quote.get("material_revision") is None:
            issues.append("报价未绑定材料规格版本，须重新核对并审核")
        elif quote["material_revision"] != material_revision:
            issues.append("报价绑定的材料规格版本与项目材料版本不匹配")
    if not project.get("region") or not quote.get("region") or project["region"] != quote["region"]:
        issues.append("报价交付地区不匹配或未知")
    if quote.get("currency") != "CNY":
        issues.append("暂不支持此币种或缺少币种")
    if quoted > as_of:
        issues.append("报价日期晚于估算截点")
    if project["estimate_mode"] == "project_quote":
        if quote.get("price_kind") != "project_quote":
            issues.append("参考价不能作为项目报价")
        if until is None:
            issues.append("报价有效期未知")
        elif until < as_of:
            issues.append("报价已过期")
    else:
        warnings.append("参考估算：不代表可采购承诺或库存确认")
        if until is None:
            warnings.append("参考报价有效期未知")
        elif until < as_of:
            warnings.append("采用过期报价作为历史参考")
    price_unit = quote.get("price_unit")
    if price_unit not in {material.get("unit"), "pack"}:
        issues.append("材料单位与报价单位不匹配；未提供转换依据")
    if quote.get("scope") not in {"material", "installed"}:
        issues.append("报价费用范围未知")
    elif project["cost_boundary"] != "installed" and quote["scope"] == "installed":
        issues.append("系统安装价无法拆分为所选材料费用口径")
    return issues, warnings


def _validate(project, materials, quotes):
    if project.get("estimate_mode") not in {"reference", "project_quote"}:
        raise ValueError("estimate_mode 必须为 reference 或 project_quote")
    if project.get("cost_boundary") not in {"material", "landed", "installed"}:
        raise ValueError("未知费用口径")
    _date(project.get("as_of"), "as_of")
    number(project.get("budget"), "budget", nullable=True)
    if len(project.get("lines", [])) > 10000:
        raise ValueError("材料行数量超过本地限制")
    seen = set()
    for line in project.get("lines", []):
        if not line.get("id") or line["id"] in seen:
            raise ValueError("材料行 id 缺失或重复")
        seen.add(line["id"])
        number(line.get("quantity"), "quantity", nullable=True)
        number(line.get("waste_rate", "0"), "waste_rate")
        number(line.get("purchase_override"), "purchase_override", nullable=True)
        revision = line.get("quote_revision")
        if revision is not None and (isinstance(revision, bool) or not isinstance(revision, int) or revision < 1):
            raise ValueError("quote_revision 必须为正整数")
    # Validate numeric inputs even if a malformed record is not selected.
    for material in materials.values():
        number(material.get("pack_size"), "pack_size", nullable=True, positive=True)
        number(material.get("coverage_rate"), "coverage_rate", nullable=True, positive=True)
        coats = material.get("coat_count")
        if coats is not None and (isinstance(coats, bool) or not isinstance(coats, int) or coats < 1):
            raise ValueError("coat_count 必须为正整数")
    for quote in quotes.values():
        bound_revision = quote.get("material_revision")
        if bound_revision is not None and (isinstance(bound_revision, bool) or not isinstance(bound_revision, int) or bound_revision < 1):
            raise ValueError("报价 material_revision 必须为正整数")
        number(quote.get("unit_price"), "unit_price")
        number(quote.get("moq", "0"), "moq")
        number(quote.get("freight"), "freight", nullable=True)
        number(quote.get("tax_rate"), "tax_rate", nullable=True)
        if quote.get("tax_mode") not in {"included", "excluded", "unknown"}:
            raise ValueError("未知税费口径")
        for tier in quote.get("tiers", []):
            number(tier.get("min_quantity"), "min_quantity")
            number(tier.get("unit_price"), "tier.unit_price")


def _allocate(amount, entries):
    total = sum((entry[1] for entry in entries), ZERO)
    remaining = amount
    result = []
    for i, (line_id, quantity) in enumerate(entries):
        # Round earlier allocations down: the final residual stays nonnegative,
        # even for many tiny rooms, while preserving every cent exactly.
        part = remaining if i == len(entries) - 1 else (amount * quantity / total).quantize(CENT, rounding=ROUND_DOWN) if total else ZERO
        remaining -= part
        result.append({"line_id": line_id, "amount": fmt(part), "basis": "net_quantity"})
    return result


def estimate_project(project, materials, quotes, suppliers=None):
    try:
        with localcontext() as ctx:
            ctx.prec = 128
            return _estimate(project, index(materials), index(quotes), index(suppliers or []))
    except DecimalException:
        raise ValueError("数值运算超过本地精度或数量级限制") from None


def _estimate(project, materials, quotes, suppliers):
    _validate(project, materials, quotes)
    raw_groups = defaultdict(list)
    warnings = []
    for line in project.get("lines", []):
        # A shared label alone cannot merge different SKU, supplier, batch or delivery.
        key = (line.get("merge_group") or f"line:{line['id']}", line.get("material_id"), line.get("quote_id"), line.get("quote_revision"), line.get("batch", ""), line.get("delivery_batch", ""), line.get("unit"))
        raw_groups[key].append(line)
    labels = defaultdict(set)
    for key in raw_groups:
        labels[key[0]].add(key)
    if any(len(keys) > 1 and not name.startswith("line:") for name, keys in labels.items()):
        warnings.append("同名合并采购组的材料、报价、版本、净量单位或批次不一致，已分开计量")
    groups, line_results, missing = [], [], []
    group_lines = {}
    orders = defaultdict(list)
    dependencies = {"project_revision": project.get("revision"), "materials": {}, "quotes": {}, "suppliers": {}}
    for serial, (key, lines) in enumerate(raw_groups.items(), 1):
        material = materials.get(key[1])
        quote = quotes.get(key[2])
        issues, notes, steps = [], [], []
        g = {"key": f"group-{serial}", "line_ids": [l["id"] for l in lines], "material_id": key[1], "quote_id": key[2], "quote_revision": key[3], "net_quantity": None, "required_quantity": None, "purchase_quantity": None, "pack_count": None, "unit": material.get("unit") if material else None, "unit_price": None, "amount": None, "known_amount": "0.00", "status": "blocked", "issues": issues, "steps": steps, "allocations": [], "breakdown": {"material_or_system": None, "freight": None, "tax": None}}
        groups.append(g)
        group_lines[g["key"]] = lines
        if material is None:
            issues.append("未选择材料或材料不存在")
        if quote is None:
            issues.append("未选择报价或报价不存在")
        if any(l.get("quantity") is None or l.get("quantity") == "" for l in lines):
            issues.append("净量尚未确认")
        if any(l.get("quote_revision") is None for l in lines):
            issues.append("报价引用版本尚未确认")
        if material:
            dependencies["materials"][material["id"]] = material.get("revision")
            if material.get("unit") not in {"m2", "L", "piece"}:
                issues.append("不支持的材料单位")
        if quote:
            dependencies["quotes"][quote["id"]] = quote.get("revision")
            supplier = suppliers.get(quote.get("supplier_id"))
            if supplier:
                dependencies["suppliers"][supplier["id"]] = supplier.get("revision")
        if material and quote:
            bad, warn = _quote_checks(project, quote, material, key[3])
            issues.extend(bad)
            notes.extend(warn)
        if not material or any(l.get("quantity") in (None, "") for l in lines):
            continue
        net = sum((number(l["quantity"]) for l in lines), ZERO)
        required = ZERO
        for line in lines:
            quantity = number(line["quantity"])
            if material.get("category") == "paint" and line.get("unit") == "m2" and material.get("unit") == "L":
                coverage = number(material.get("coverage_rate"), nullable=True, positive=True)
                basis = material.get("coverage_basis")
                coats = material.get("coat_count")
                if coverage is None or basis not in {"per_coat", "complete_system"} or (basis == "per_coat" and coats is None):
                    issues.append("涂料覆盖率、口径或遍数未确认")
                    continue
                quantity = quantity / coverage * (Decimal(coats) if basis == "per_coat" else Decimal(1))
                steps.append(f"{line['id']}: 面积 ÷ 覆盖率" + (" × 遍数" if basis == "per_coat" else "（完整系统，不再乘遍数）"))
            elif line.get("unit") != material.get("unit"):
                issues.append("净量与材料单位不匹配；未提供转换依据")
                continue
            required += quantity * (Decimal(1) + number(line.get("waste_rate", "0")))
        g["net_quantity"], g["required_quantity"] = fmt(net), fmt(required)
        g["net_unit"] = key[6]
        steps.append("需求量 = 各行转换净量 × (1 + 附加损耗率) 后求和")
        pack = number(material.get("pack_size"), nullable=True, positive=True)
        if material.get("category") == "board":
            by_piece = material.get("unit") == "piece" and key[6] == "piece"
            if by_piece:
                g["theoretical_minimum"] = fmt(ceil(required))
                g["theoretical_minimum_unit"] = "piece"
                steps.append("以已录入件数计算最低整数数量；未从规格文字推断面积或排版")
            elif pack is None:
                issues.append("板材单张面积未知，无法给出理论下限")
            else:
                g["theoretical_minimum"] = fmt(ceil(required / pack))
                g["theoretical_minimum_unit"] = material.get("pack_unit") or "pack"
                steps.append("面积比仅为理论张数下限；未做排版、纹理和锯缝校验")
            overrides = [number(l.get("purchase_override"), nullable=True) for l in lines]
            if any(v is None for v in overrides):
                issues.append("板材须人工确认采购张数；面积下限不是采购量")
            elif pack is not None or by_piece:
                count = sum(overrides, ZERO)
                available = count if by_piece else count * pack
                if count != ceil(count) or available < required:
                    issues.append("人工板材张数不是整数或不足理论面积下限")
                else:
                    g["pack_count"] = fmt(ceil(count / pack)) if by_piece and pack else fmt(count) if not by_piece else None
                    g["purchase_quantity"] = fmt(ceil(count / pack) * pack) if by_piece and pack else fmt(available)
                    steps.append("采用人工确认张数（合并组各行张数相加）")
        elif pack is not None:
            g["pack_count"] = fmt(ceil(required / pack))
            g["purchase_quantity"] = fmt(ceil(required / pack) * pack)
            steps.append("包装数 = 向上取整(需求量 ÷ 包装容量)")
        else:
            g["purchase_quantity"] = fmt(ceil(required) if material.get("unit") == "piece" else required)
        warnings.extend(notes)
        if issues or not quote or g["purchase_quantity"] is None:
            continue
        if required == 0 and number(g["purchase_quantity"]) == 0:
            g["unit_price"] = quote["unit_price"]
            g["amount"] = g["known_amount"] = "0.00"
            g["status"] = "complete"
            g["breakdown"] = {"material_or_system": "0.00", "freight": "0.00", "tax": "0.00"}
            g["steps"].append("零需求不形成采购订单，不触发MOQ、运费或安装费用")
            continue
        if quote["price_unit"] == "pack" and pack is None:
            issues.append("按包装报价但包装容量未知")
            continue
        purchase = number(g["purchase_quantity"])
        basis_quantity = number(g["pack_count"]) if quote["price_unit"] == "pack" else purchase
        moq = number(quote.get("moq", "0"))
        if basis_quantity < moq:
            if quote["price_unit"] == "pack":
                count = ceil(moq)
                purchase = count * pack
            elif pack:
                count = ceil(moq / pack)
                purchase = count * pack
            else:
                purchase = ceil(moq) if material["unit"] == "piece" else moq
                count = None
            g["purchase_quantity"], g["pack_count"] = fmt(purchase), fmt(count)
            basis_quantity = count if quote["price_unit"] == "pack" else purchase
            steps.append("采购量提高至起订量，并再次按整包装取整")
        unit_price = number(quote["unit_price"])
        tiers = sorted(quote.get("tiers", []), key=lambda t: number(t["min_quantity"]))
        for tier in tiers:
            if basis_quantity >= number(tier["min_quantity"]):
                unit_price = number(tier["unit_price"])
        base = money(basis_quantity * unit_price)
        g["unit_price"], g["known_amount"] = fmt(unit_price), fmt(base)
        g["breakdown"]["material_or_system"] = fmt(base)
        steps.append(f"报价计费基数 {fmt(basis_quantity)} {quote['price_unit']}；包装和MOQ取整后选阶梯")
        g["status"] = "complete"
        g["amount"] = fmt(base)
        if project["cost_boundary"] != "material":
            orders[(quote["id"], key[5])].append(g)
            if quote["tax_mode"] == "unknown" or (quote["tax_mode"] == "excluded" and quote.get("tax_rate") is None):
                issues.append("税费未知")
            if quote.get("freight") is None:
                issues.append("运费未知")
            if project["cost_boundary"] == "installed" and quote["scope"] != "installed":
                issues.append("安装及辅料费用未提供")
        else:
            steps.append("材料口径仅计所选材料报价；税运与安装不在此口径内")
    # Shipping is an order/quote charge, not a per-room charge.
    for (quote_id, delivery), order_groups in orders.items():
        quote = quotes[quote_id]
        freight = number(quote.get("freight"), nullable=True)
        if freight is not None:
            allocations = _allocate(money(freight), [(g["key"], number(g["known_amount"])) for g in order_groups])
            for g, allocation in zip(order_groups, allocations):
                share = number(allocation["amount"])
                g["breakdown"]["freight"] = fmt(share)
                g["known_amount"] = fmt(number(g["known_amount"]) + share)
                g["steps"].append("本报价与交付批次运费计取一次，按报价金额分摊")
        if quote["tax_mode"] == "included":
            for g in order_groups:
                g["breakdown"]["tax"] = "0.00"
                g["steps"].append("报价含税，运费沿用此报价税口径；不重复加税")
        elif quote["tax_mode"] == "excluded" and quote.get("tax_rate") is not None:
            rate = number(quote["tax_rate"])
            total_base = sum((number(g["known_amount"]) for g in order_groups), ZERO)
            tax_parts = _allocate(money(total_base * rate), [(g["key"], number(g["known_amount"])) for g in order_groups])
            for g, allocation in zip(order_groups, tax_parts):
                tax = number(allocation["amount"])
                g["breakdown"]["tax"] = fmt(tax)
                g["known_amount"] = fmt(number(g["known_amount"]) + tax)
                g["steps"].append("税费 = 已知材料/系统及运费未税基数 × 记录税率")
    known = ZERO
    for g in groups:
        g["issues"][:] = list(dict.fromkeys(g["issues"]))
        if g["status"] == "complete" and g["issues"]:
            g["status"] = "partial"
        if g["status"] != "blocked":
            known += number(g["known_amount"])
            g["amount"] = g["known_amount"] if not g["issues"] else None
            entries = [(line["id"], number(line.get("quantity"))) for line in group_lines[g["key"]]]
            g["allocations"] = _allocate(number(g["known_amount"]), entries)
        for line_id in g["line_ids"]:
            allocation = next((a for a in g["allocations"] if a["line_id"] == line_id), None)
            line_results.append({"line_id": line_id, "amount": allocation["amount"] if allocation and g["status"] == "complete" else None, "known_amount": allocation["amount"] if allocation else None, "status": g["status"], "issues": g["issues"][:]})
        missing.extend({"group_key": g["key"], "line_ids": g["line_ids"], "reason": issue} for issue in g["issues"])
    statuses = {g["status"] for g in groups}
    status = "blocked" if not groups or statuses == {"blocked"} else "partial" if statuses != {"complete"} else "complete"
    if not groups:
        missing.append({"reason": "项目尚无材料行"})
    return {"project_id": project.get("id"), "project_revision": project.get("revision"), "as_of": project["as_of"], "currency": "CNY", "status": status, "known_subtotal": fmt(money(known)), "total": fmt(money(known)) if status == "complete" else None, "groups": groups, "lines": line_results, "missing": missing, "warnings": list(dict.fromkeys(warnings)), "dependencies": dependencies, "estimate_mode": project["estimate_mode"], "cost_boundary": project["cost_boundary"]}


def compare_project(project, materials, quotes, suppliers=None):
    materials, quotes = index(materials), index(quotes)
    _validate(project, materials, quotes)
    results = []
    for line in project.get("lines", []):
        material = materials.get(line.get("material_id"))
        candidates = []
        for quote in quotes.values():
            if not material or quote.get("material_id") != material["id"]:
                continue
            reasons, warnings = _quote_checks(project, quote, material)
            until = _date(quote.get("valid_until"), "valid_until", nullable=True)
            if until is None:
                reasons.append("报价有效期未知，无法证明当前可采用")
            elif until < _date(project["as_of"], "as_of"):
                reasons.append("报价已过期，只能历史参考，不是当前可采用报价")
            candidate_line = dict(line, quote_id=quote["id"], quote_revision=quote.get("revision"), merge_group="")
            candidate_project = dict(project, lines=[candidate_line])
            estimate = estimate_project(candidate_project, materials, {quote["id"]: quote}, suppliers)
            reasons.extend(m["reason"] for m in estimate["missing"])
            candidates.append({"quote_id": quote["id"], "quote_revision": quote.get("revision"), "supplier_id": quote.get("supplier_id"), "eligible": not reasons and estimate["status"] == "complete", "reasons": list(dict.fromkeys(reasons)), "warnings": warnings, "estimate": estimate})
        results.append({"line_id": line["id"], "material_id": line.get("material_id"), "candidates": candidates, "unsupported_alternatives": "仅比较同一材料记录和规格的报价；不同材料性能、构造与安装影响尚未核验"})
    return {"project_id": project.get("id"), "as_of": project["as_of"], "currency": "CNY", "cost_boundary": project["cost_boundary"], "lines": results, "warnings": ["逐行比较不代表合并采购项目总价；采用候选后应重新计算项目", "不推断供应商制造能力、库存、质保或替代材料性能"]}
