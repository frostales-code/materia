"""Canonical building-material manufacturer registry, bilingual aliases, and query entity parser."""
from __future__ import annotations

from dataclasses import dataclass
import re
from typing import Iterable


@dataclass(frozen=True)
class Manufacturer:
    id: str
    name: str
    aliases: tuple[str, ...]
    domains: tuple[str, ...]
    surfaces: tuple[str, ...]
    categories: tuple[str, ...]
    catalog_names: tuple[str, ...] = ()
    download_urls: tuple[str, ...] = ()
    price_list_urls: tuple[str, ...] = ()
    standards: tuple[str, ...] = ()
    region: str = "cn"

    @property
    def official_domain(self) -> str:
        return self.domains[0] if self.domains else ""

    @property
    def official_url(self) -> str:
        return f"https://{self.official_domain}/" if self.official_domain else ""

    def to_public(self, in_local_catalog: bool = False) -> dict:
        return {
            "id": self.id,
            "name": self.name,
            "aliases": list(self.aliases[:6]),
            "domains": list(self.domains),
            "officialDomain": self.official_domain,
            "officialUrl": self.official_url,
            "downloadUrls": list(self.download_urls),
            "priceListUrls": list(self.price_list_urls),
            "standards": list(self.standards),
            "region": self.region,
            "surfaces": list(self.surfaces),
            "categories": list(self.categories),
            "inLocalCatalog": in_local_catalog,
        }


# Covers all 16+ manufacturers in resources/poc-catalog-v1.json plus mainstream Chinese & global architectural brands.
MANUFACTURERS: tuple[Manufacturer, ...] = (
    # --- In-Catalog Manufacturers (17) ---
    Manufacturer(
        id="marcopolo",
        name="马可波罗 1295",
        aliases=("马可波罗 1295", "马可波罗瓷砖", "马可波罗", "marco polo", "marcopolo", "1295"),
        domains=("1295.marcopolo.com.cn", "marcopolo.com.cn"),
        surfaces=("floor", "wall"),
        categories=("瓷砖", "岩板"),
        catalog_names=("马可波罗 1295",),
        download_urls=("https://www.marcopolo.com.cn/product/",),
        standards=("GB/T 4100", "GB 8624", "DIN 51130"),
    ),
    Manufacturer(
        id="dongpeng",
        name="东鹏",
        aliases=("东鹏瓷砖", "东鹏控股", "东鹏岩板", "东鹏", "dongpeng"),
        domains=("dongpeng.net", "dongpeng.com"),
        surfaces=("floor", "wall"),
        categories=("瓷砖", "岩板"),
        catalog_names=("东鹏",),
        download_urls=("https://www.dongpeng.net/",),
        standards=("GB/T 4100", "GB 8624", "DIN 51130"),
    ),
    Manufacturer(
        id="wayon",
        name="威洋石材",
        aliases=("威洋石材", "威洋", "wayonstone", "wayon"),
        domains=("wayonstone.com",),
        surfaces=("floor", "wall"),
        categories=("水磨石", "石英石", "大理石"),
        catalog_names=("威洋石材",),
    ),
    Manufacturer(
        id="powerdekor",
        name="圣象",
        aliases=("圣象地板", "圣象", "powerdekor", "power dekor"),
        domains=("powerdekor.com.cn",),
        surfaces=("floor",),
        categories=("木地板",),
        catalog_names=("圣象",),
        standards=("GB/T 18102", "GB/T 18103", "GB 18580"),
    ),
    Manufacturer(
        id="tarkett",
        name="得嘉 Tarkett",
        aliases=("得嘉 tarkett", "得嘉地板", "得嘉", "tarkett"),
        domains=("tarkett.cn", "tarkett.com"),
        surfaces=("floor", "wall"),
        categories=("弹性地材", "PVC卷材"),
        catalog_names=("得嘉 Tarkett",),
    ),
    Manufacturer(
        id="forbo",
        name="Forbo",
        aliases=("福尔波", "forbo", "marmoleum"),
        domains=("forbo.com",),
        surfaces=("floor",),
        categories=("亚麻地板", "弹性地材"),
        catalog_names=("Forbo",),
    ),
    Manufacturer(
        id="interface",
        name="Interface",
        aliases=("英特飞地毯", "英特飞", "interface"),
        domains=("interface.com",),
        surfaces=("floor",),
        categories=("方块地毯", "LVT"),
        catalog_names=("Interface",),
    ),
    Manufacturer(
        id="egger",
        name="EGGER",
        aliases=("爱格板", "爱格地板", "爱格", "egger", "eurodekor"),
        domains=("egger.com",),
        surfaces=("wall", "floor"),
        categories=("饰面板", "木地板"),
        catalog_names=("EGGER",),
    ),
    Manufacturer(
        id="nippon",
        name="立邦",
        aliases=("立邦涂料", "立邦漆", "立邦工程", "立邦", "nipponpaint", "nippon paint", "nippon"),
        domains=("nipponpaint.com.cn", "nipponpaint.com"),
        surfaces=("wall", "ceiling"),
        categories=("乳胶漆", "艺术涂料", "无机涂料"),
        catalog_names=("立邦",),
        download_urls=("https://www.nipponpaint.com.cn/product/",),
        standards=("GB 18582", "GB/T 9756", "GB 8624"),
    ),
    Manufacturer(
        id="knauf",
        name="可耐福",
        aliases=("可耐福石膏板", "可耐福天花", "可耐福", "knauf", "heradesign"),
        domains=("knauf.com.cn", "knaufceilingsolutions.cn", "knauf.com"),
        surfaces=("wall", "ceiling"),
        categories=("石膏板", "吸声板", "隔墙吊顶"),
        catalog_names=("可耐福",),
        download_urls=("https://www.knaufceilingsolutions.cn/zh/downloads/",),
        standards=("GB 8624", "GB/T 9775", "EN 13501-1", "GB/T 20247"),
    ),
    Manufacturer(
        id="hunterdouglas",
        name="Hunter Douglas",
        aliases=("亨特道格拉斯", "亨特乐思龙", "亨特吊顶", "亨特", "hunter douglas", "hunterdouglas", "luxalon"),
        domains=("hunterdouglas.cn", "hunterdouglas.com"),
        surfaces=("ceiling", "wall"),
        categories=("金属吊顶", "蜂窝铝板"),
        catalog_names=("Hunter Douglas",),
    ),
    Manufacturer(
        id="alucobond",
        name="ALUCOBOND",
        aliases=("阿鲁克邦", "铝塑板", "alucobond"),
        domains=("alucobond.com.sg", "alucobond.com"),
        surfaces=("wall", "ceiling"),
        categories=("铝复合板",),
        catalog_names=("ALUCOBOND",),
    ),
    Manufacturer(
        id="csg",
        name="南玻",
        aliases=("南玻集团", "中国南玻", "南玻", "csgholding", "csg"),
        domains=("csgholding.com",),
        surfaces=("wall",),
        categories=("建筑玻璃",),
        catalog_names=("南玻",),
    ),
    Manufacturer(
        id="rockwool",
        name="ROCKWOOL",
        aliases=("洛科威", "rockwool", "rockfon", "洛科威吸音板"),
        domains=("rockwool.com", "rockfon.com"),
        surfaces=("wall", "ceiling"),
        categories=("岩棉", "吸声吊顶"),
        catalog_names=("ROCKWOOL",),
    ),
    Manufacturer(
        id="yuhong",
        name="东方雨虹",
        aliases=("东方雨虹", "雨虹防水", "雨虹", "yuhong"),
        domains=("yuhong.com.cn",),
        surfaces=("floor", "wall"),
        categories=("防水卷材", "防水涂料"),
        catalog_names=("东方雨虹",),
    ),
    Manufacturer(
        id="3m",
        name="3M",
        aliases=("3m di-noc", "di-noc", "dinoc", "3m装饰膜", "3m"),
        domains=("3m.com.cn", "3m.com"),
        surfaces=("wall",),
        categories=("建筑装饰膜",),
        catalog_names=("3M",),
    ),
    Manufacturer(
        id="johnson-tiles",
        name="Johnson Tiles",
        aliases=("johnson tiles", "johnson-tiles", "约翰逊瓷砖"),
        domains=("johnson-tiles.com",),
        surfaces=("floor", "wall"),
        categories=("瓷砖",),
        catalog_names=("Johnson Tiles",),
    ),

    # --- High-Frequency Out-of-Catalog Architectural Manufacturers ---
    Manufacturer(
        id="nabel",
        name="诺贝尔瓷砖",
        aliases=("诺贝尔瓷砖", "诺贝尔岩板", "诺贝尔瓷抛砖", "诺贝尔", "nabel"),
        domains=("nabel.cc", "nabel.com.cn"),
        surfaces=("floor", "wall"),
        categories=("瓷砖", "岩板", "瓷抛砖"),
        download_urls=("https://www.nabel.cc/",),
        standards=("GB/T 4100", "GB 8624", "DIN 51130"),
    ),
    Manufacturer(
        id="gani",
        name="简一大理石瓷砖",
        aliases=("简一大理石瓷砖", "简一瓷砖", "简一", "gani"),
        domains=("gani.com.cn",),
        surfaces=("floor", "wall"),
        categories=("大理石瓷砖", "密缝连纹"),
        download_urls=("https://www.gani.com.cn/product",),
        standards=("GB/T 4100", "GB 8624", "DIN 51130"),
    ),
    Manufacturer(
        id="monalisa",
        name="蒙娜丽莎瓷砖",
        aliases=("蒙娜丽莎瓷砖", "蒙娜丽莎岩板", "蒙娜丽莎", "monalisa"),
        domains=("monalisa.com.cn",),
        surfaces=("floor", "wall"),
        categories=("瓷砖", "陶瓷薄板", "岩板"),
        download_urls=("https://www.monalisa.com.cn/",),
        standards=("GB/T 4100", "GB 8624", "DIN 51130"),
    ),
    Manufacturer(
        id="guanzhu",
        name="冠珠瓷砖",
        aliases=("冠珠瓷砖", "冠珠岩板", "冠珠", "guanzhu"),
        domains=("guanzhu.com",),
        surfaces=("floor", "wall"),
        categories=("瓷砖", "岩板"),
    ),
    Manufacturer(
        id="eagle",
        name="鹰牌陶瓷",
        aliases=("鹰牌陶瓷", "鹰牌瓷砖", "鹰牌2086", "鹰牌", "eagleceramics"),
        domains=("eagleceramics.com", "eagle2086.com"),
        surfaces=("floor", "wall"),
        categories=("瓷砖", "墙地砖"),
    ),
    Manufacturer(
        id="oceano",
        name="欧神诺陶瓷",
        aliases=("欧神诺陶瓷", "欧神诺瓷砖", "欧神诺", "oceano"),
        domains=("oceano.com.cn",),
        surfaces=("floor", "wall"),
        categories=("瓷砖", "岩板"),
    ),
    Manufacturer(
        id="laminam",
        name="Laminam 拉米娜",
        aliases=("laminam", "拉米娜岩板", "拉米娜"),
        domains=("laminam.com",),
        surfaces=("floor", "wall"),
        categories=("岩板", "陶瓷大板"),
    ),
    Manufacturer(
        id="marazzi",
        name="Marazzi 马拉齐",
        aliases=("marazzi", "马拉齐瓷砖", "马拉齐"),
        domains=("marazzi.it", "marazzigroup.com"),
        surfaces=("floor", "wall"),
        categories=("进口瓷砖", "岩板"),
    ),
    Manufacturer(
        id="florim",
        name="Florim 弗洛林",
        aliases=("florim", "弗洛林", "rex瓷砖"),
        domains=("florim.com",),
        surfaces=("floor", "wall"),
        categories=("进口瓷砖", "岩板"),
    ),
    Manufacturer(
        id="dulux",
        name="多乐士 Dulux",
        aliases=("多乐士漆", "多乐士涂料", "多乐士", "dulux", "阿克苏诺贝尔", "akzonobel"),
        domains=("dulux.com.cn", "duluxprofessional.com.cn"),
        surfaces=("wall", "ceiling"),
        categories=("乳胶漆", "工程涂料"),
        download_urls=("https://www.duluxprofessional.com.cn/",),
        standards=("GB 18582", "GB/T 9756", "GB 8624"),
    ),
    Manufacturer(
        id="skshu",
        name="三棵树",
        aliases=("三棵树涂料", "三棵树漆", "三棵树", "skshu", "3trees"),
        domains=("skshu.com.cn",),
        surfaces=("wall", "ceiling"),
        categories=("乳胶漆", "艺术漆", "无机涂料"),
    ),
    Manufacturer(
        id="carpoly",
        name="嘉宝莉",
        aliases=("嘉宝莉涂料", "嘉宝莉漆", "嘉宝莉", "carpoly"),
        domains=("carpoly.com",),
        surfaces=("wall", "ceiling"),
        categories=("乳胶漆", "艺术涂料"),
    ),
    Manufacturer(
        id="jotun",
        name="佐敦 Jotun",
        aliases=("佐敦涂料", "佐敦漆", "佐敦", "jotun"),
        domains=("jotun.com",),
        surfaces=("wall", "ceiling"),
        categories=("建筑涂料", "乳胶漆"),
    ),
    Manufacturer(
        id="sherwin",
        name="宣伟 Sherwin-Williams",
        aliases=("宣伟涂料", "宣伟漆", "宣伟", "sherwin-williams", "sherwin williams", "sherwin"),
        domains=("sherwin-williams.com.cn", "sherwin-williams.com"),
        surfaces=("wall", "ceiling"),
        categories=("建筑涂料",),
    ),
    Manufacturer(
        id="tikkurila",
        name="芬琳 Tikkurila",
        aliases=("芬琳漆", "芬琳涂料", "芬琳", "tikkurila"),
        domains=("tikkurila.com.cn", "tikkurila.com"),
        surfaces=("wall", "ceiling"),
        categories=("环保内墙漆",),
    ),
    Manufacturer(
        id="formica",
        name="富美家 Formica",
        aliases=("富美家防火板", "富美家", "formica"),
        domains=("formica.com",),
        surfaces=("wall",),
        categories=("防火板", "饰面板"),
    ),
    Manufacturer(
        id="wilsonart",
        name="威盛亚 Wilsonart",
        aliases=("威盛亚防火板", "威盛亚", "wilsonart"),
        domains=("wilsonart.com.cn", "wilsonart.com"),
        surfaces=("wall",),
        categories=("防火板", "饰面板"),
    ),
    Manufacturer(
        id="armstrong",
        name="阿姆斯壮 Armstrong",
        aliases=("阿姆斯壮吊顶", "阿姆斯壮矿棉板", "阿姆斯壮地板", "阿姆斯壮", "armstrong"),
        domains=("knaufceilingsolutions.cn", "armstrongceilings.com", "armstrongflooring.com"),
        surfaces=("ceiling", "floor"),
        categories=("矿棉吸音板", "金属吊顶", "弹性地材"),
        download_urls=(
            "https://www.knaufceilingsolutions.cn/zh/downloads/",
            "https://www.knaufceilingsolutions.cn/zh/products1/armstrong-dune/",
        ),
        standards=("GB 8624", "GB/T 20247", "EN 13501-1", "ASTM C423"),
    ),
    Manufacturer(
        id="saint-gobain",
        name="圣戈班杰科 Gyproc",
        aliases=("圣戈班杰科", "圣戈班石膏板", "圣戈班", "杰科", "gyproc", "saint-gobain", "saint gobain"),
        domains=("saint-gobain.com.cn", "gyproc.cn"),
        surfaces=("wall", "ceiling"),
        categories=("石膏板", "穿孔吸声板", "轻钢龙骨"),
        standards=("GB 8624", "GB/T 9775", "GB/T 20247"),
    ),
    Manufacturer(
        id="bnbm",
        name="龙牌（北新建材）",
        aliases=("北新建材", "北新", "龙牌石膏板", "龙牌矿棉板", "龙牌", "bnbm"),
        domains=("bnbm.com.cn",),
        surfaces=("wall", "ceiling", "floor"),
        categories=("石膏板", "矿棉板", "弹性卷材"),
        download_urls=("https://www.bnbm.com.cn/",),
        standards=("GB 8624", "GB/T 9775", "GB/T 25998"),
    ),
    Manufacturer(
        id="usgboral",
        name="优时吉博罗 USG Boral",
        aliases=("优时吉博罗", "博罗石膏板", "优时吉", "usg boral", "usgboral", "usg"),
        domains=("knauf.com.cn", "usg.com"),
        surfaces=("ceiling", "wall"),
        categories=("矿棉板", "石膏板"),
    ),
    Manufacturer(
        id="ecophon",
        name="Ecophon 怡口声学",
        aliases=("圣戈班怡口", "怡口声学", "怡口", "ecophon"),
        domains=("ecophon.com",),
        surfaces=("ceiling", "wall"),
        categories=("玻纤吸声板", "声学吊顶"),
    ),
    Manufacturer(
        id="owenscorning",
        name="欧文斯科宁 Owens Corning",
        aliases=("欧文斯科宁", "owens corning", "owenscorning"),
        domains=("owenscorning.com",),
        surfaces=("ceiling", "wall"),
        categories=("玻纤吸音板", "保温隔声"),
    ),
    Manufacturer(
        id="gerflor",
        name="洁福 Gerflor",
        aliases=("洁福地板", "洁福", "gerflor"),
        domains=("gerflor.com.cn", "gerflor.com"),
        surfaces=("floor", "wall"),
        categories=("弹性地材", "同质透心卷材", "LVT"),
    ),
    Manufacturer(
        id="bolon",
        name="博尼尔 Bolon",
        aliases=("博尼尔", "bolon"),
        domains=("bolon.com",),
        surfaces=("floor",),
        categories=("编织地材",),
    ),
    Manufacturer(
        id="shaw",
        name="萧氏地毯 Shaw Contract",
        aliases=("萧氏地毯", "萧氏", "shaw contract", "shawcontract"),
        domains=("shawcontract.com",),
        surfaces=("floor",),
        categories=("方块地毯", "弹性地材"),
    ),
    Manufacturer(
        id="mohawk",
        name="莫霍克 Mohawk",
        aliases=("莫霍克地毯", "莫霍克", "mohawk", "mohawkgroup"),
        domains=("mohawkgroup.com",),
        surfaces=("floor",),
        categories=("方块地毯", "LVT"),
    ),
    Manufacturer(
        id="nature",
        name="大自然地板",
        aliases=("大自然地板", "大自然木地板", "大自然", "nature-cn"),
        domains=("nature-cn.cn",),
        surfaces=("floor",),
        categories=("实木地板", "实木复合地板"),
        standards=("GB/T 15036", "GB/T 18103", "GB 18580"),
    ),
    Manufacturer(
        id="vohringer",
        name="菲林格尔 Vohringer",
        aliases=("菲林格尔地板", "菲林格尔", "vohringer"),
        domains=("vohringer.com",),
        surfaces=("floor",),
        categories=("强化地板", "实木复合地板"),
    ),
    Manufacturer(
        id="yoyu",
        name="永裕家居 YOYU",
        aliases=("永裕家居", "永裕竹地板", "永裕地板", "永裕", "yoyu", "yoyucn"),
        domains=("yoyucn.com",),
        surfaces=("floor", "wall"),
        categories=("竹地板", "SPC地板", "竹木纤维板"),
    ),
    Manufacturer(
        id="moso",
        name="MOSO 摩索竹材",
        aliases=("moso摩索", "摩索竹材", "摩索", "moso bamboo", "moso"),
        domains=("moso-bamboo.com",),
        surfaces=("floor", "wall", "ceiling"),
        categories=("高耐竹地板", "实竹板材", "竹饰面"),
    ),
    Manufacturer(
        id="kentier",
        name="肯帝亚 Kentier",
        aliases=("肯帝亚超级地板", "肯帝亚地板", "肯帝亚", "kentier"),
        domains=("kentier.com",),
        surfaces=("floor", "wall"),
        categories=("超级地板", "竹木地板", "木地板"),
    ),
    Manufacturer(
        id="tubaobao",
        name="兔宝宝 Tubaobao",
        aliases=("兔宝宝板材", "兔宝宝地板", "兔宝宝", "tubaobao"),
        domains=("tubaobao.com",),
        surfaces=("wall", "floor", "ceiling"),
        categories=("饰面板", "竹木纤维板", "木地板"),
    ),
    Manufacturer(
        id="moganshan",
        name="莫干山板材",
        aliases=("莫干山板材", "莫干山地板", "莫干山", "moganshan"),
        domains=("moganshan.com",),
        surfaces=("wall", "floor"),
        categories=("饰面板", "木地板"),
    ),
    Manufacturer(
        id="dasso",
        name="大庄竹材 Dasso",
        aliases=("大庄竹材", "大庄", "dasso"),
        domains=("dasso.com", "dasso.com.cn"),
        surfaces=("floor", "wall", "ceiling"),
        categories=("重竹地板", "竹饰面板"),
    ),
    Manufacturer(
        id="keding",
        name="科定木饰面 KD",
        aliases=("科定木饰面", "科定木皮", "科定", "kd木饰面", "keding"),
        domains=("cnkeding.com", "twkd.com", "kdpanels.com"),
        surfaces=("wall", "ceiling"),
        categories=("涂装木皮板", "木饰面"),
        download_urls=("https://www.cnkeding.com/zh-CN/download_list.php",),
        price_list_urls=("https://www.cnkeding.com/zh-CN/download_list.php",),
        standards=("GB 8624", "GB 18580"),
    ),
    Manufacturer(
        id="treezo",
        name="千年舟 Treezo",
        aliases=("千年舟板材", "千年舟地板", "千年舟", "treezo"),
        domains=("treezo.com",),
        surfaces=("wall", "floor"),
        categories=("生态板", "阻燃板", "木地板"),
    ),
    Manufacturer(
        id="kronospan",
        name="克诺斯邦 Kronospan",
        aliases=("克诺斯邦", "kronospan"),
        domains=("kronospan.com",),
        surfaces=("wall", "floor"),
        categories=("饰面板", "强化地板"),
    ),
    Manufacturer(
        id="finsa",
        name="芬萨 Finsa",
        aliases=("芬萨板材", "芬萨", "finsa"),
        domains=("finsa.com",),
        surfaces=("wall", "floor"),
        categories=("木饰面板", "吸声板"),
    ),
    Manufacturer(
        id="sto",
        name="申得欧 Sto",
        aliases=("申得欧", "sto涂料", "sto吸声", "sto"),
        domains=("sto.com.cn", "sto.com"),
        surfaces=("wall", "ceiling"),
        categories=("无机涂料", "无缝声学吊顶", "外墙保温"),
    ),
    Manufacturer(
        id="verylux",
        name="威罗艺术涂料 Verylux",
        aliases=("威罗微水泥", "威罗艺术漆", "威罗", "verylux"),
        domains=("verylux.com.cn",),
        surfaces=("wall", "floor"),
        categories=("微水泥", "石灰基艺术涂料"),
    ),
    Manufacturer(
        id="fema",
        name="菲玛艺术涂料 Fema",
        aliases=("菲玛微水泥", "菲玛艺术漆", "菲玛", "fema"),
        domains=("fema.cn",),
        surfaces=("wall", "floor"),
        categories=("微水泥", "艺术涂料"),
    ),
    Manufacturer(
        id="maydos",
        name="美涂士 Maydos",
        aliases=("美涂士涂料", "美涂士漆", "美涂士", "maydos"),
        domains=("maydos.cn",),
        surfaces=("wall", "ceiling"),
        categories=("乳胶漆", "艺术涂料", "工程漆"),
    ),
    Manufacturer(
        id="asiapaint",
        name="亚士漆 Asia Paint",
        aliases=("亚士创能", "亚士涂料", "亚士漆", "亚士", "csk"),
        domains=("csk.cn",),
        surfaces=("wall", "ceiling"),
        categories=("建筑工程涂料", "真石漆"),
    ),
    Manufacturer(
        id="mapei",
        name="马贝 MAPEI",
        aliases=("马贝微水泥", "马贝地坪", "马贝", "mapei"),
        domains=("mapei.com",),
        surfaces=("floor", "wall"),
        categories=("自流平水泥", "微水泥", "瓷砖胶"),
    ),
    Manufacturer(
        id="bode",
        name="博德精工建材",
        aliases=("博德瓷砖", "博德磁砖", "博德", "bode"),
        domains=("bode.com.cn",),
        surfaces=("floor", "wall"),
        categories=("精工玉石", "瓷砖", "岩板"),
    ),
    Manufacturer(
        id="newpearl",
        name="新明珠岩板",
        aliases=("新明珠岩板", "新明珠陶瓷", "新明珠", "newpearl"),
        domains=("newpearl.com",),
        surfaces=("floor", "wall"),
        categories=("岩板", "建筑陶瓷"),
    ),
    Manufacturer(
        id="neolith",
        name="德赛斯岩板 Neolith",
        aliases=("德赛斯岩板", "德赛斯", "neolith"),
        domains=("neolith.com",),
        surfaces=("floor", "wall"),
        categories=("进口岩板", "烧结石"),
    ),
    Manufacturer(
        id="cosentino",
        name="Cosentino 德克顿 / 西利石",
        aliases=("德克顿", "西利石", "赛丽石", "cosentino", "dekton", "silestone"),
        domains=("cosentino.com",),
        surfaces=("floor", "wall"),
        categories=("超致密岩板", "石英石"),
    ),
    Manufacturer(
        id="milliken",
        name="美利肯地毯 Milliken",
        aliases=("美利肯地毯", "美利肯", "milliken"),
        domains=("milliken.com", "floors.milliken.com"),
        surfaces=("floor",),
        categories=("方块地毯", "LVT"),
    ),
    Manufacturer(
        id="der",
        name="德尔地板 Der",
        aliases=("德尔地板", "德尔未来", "德尔"),
        domains=("der.com.cn",),
        surfaces=("floor",),
        categories=("强化地板", "实木复合地板"),
    ),
    Manufacturer(
        id="elegantliving",
        name="生活家地板",
        aliases=("生活家地板", "生活家巴洛克", "生活家"),
        domains=("elegantliving.cn",),
        surfaces=("floor",),
        categories=("实木复合地板", "仿古地板"),
    ),
)

# Verified architectural pricing, TDS, and multi-colorway aggregator domains (prioritizing open/no-login pages)
AGGREGATOR_DOMAINS: dict[str, str] = {
    "kinpan.com": "金盘网 · 选材库",
    "jinshengji.com": "金生吉 · 材价参考",
    "jc001.cn": "九正建材网 · 规格参考",
    "bmlink.com": "中国建材网 · 选材参考",
    "to8to.com": "土巴兔 · 市场参考价",
    "jia.com": "齐家网 · 市场参考价",
    "gldjc.com": "广材网 · 工程材价",
    "zjtcn.com": "造价通 · 工程材价",
    "b2b.baidu.com": "百度爱采购 · 市场参考",
    "1688.com": "1688 · 批发参考",
    "architonic.com": "Architonic · 国际选材库",
    "archdaily.com": "ArchDaily · 建筑材料库",
    "archiproducts.com": "Archiproducts · 国际选材库",
    "materialbank.com": "MaterialBank · 国际样板库",
    "materialdistrict.com": "MaterialDistrict · 材质库",
    "specifiedby.com": "SpecifiedBy · 建筑规格库",
    "arcat.com": "ARCAT · 建筑规范与CAD库",
    "bimobject.com": "BIMobject · 规格与模型库",
    "bimsmith.com": "BIMsmith · 构造规格库",
    "nbs.com": "NBS Source · 英国建筑规格库",
}


def aggregator_label_for(url: str) -> str | None:
    """Return a clean Chinese source label if url belongs to a known pricing/material aggregator."""
    from urllib.parse import urlsplit
    host = (urlsplit(url).hostname or "").casefold()
    if not host:
        return None
    for domain, label in AGGREGATOR_DOMAINS.items():
        if host == domain or host.endswith("." + domain):
            return label
    return None

_BY_ID: dict[str, Manufacturer] = {m.id: m for m in MANUFACTURERS}
_BY_CATALOG_NAME: dict[str, Manufacturer] = {}
for _m in MANUFACTURERS:
    _BY_CATALOG_NAME[_m.name.casefold()] = _m
    for _cn in _m.catalog_names:
        _BY_CATALOG_NAME[_cn.casefold()] = _m
    for _al in _m.aliases:
        _BY_CATALOG_NAME.setdefault(_al.casefold(), _m)


def _alias_pattern(alias: str) -> re.Pattern[str]:
    escaped = re.escape(alias.casefold())
    if re.fullmatch(r"[a-z0-9 ._-]+", alias.casefold()):
        return re.compile(r"(?<![a-z0-9])" + escaped + r"(?![a-z0-9])", re.I)
    return re.compile(escaped, re.I)


# Pre-compile alias matchers sorted by longest alias first so specific phrases match before short tokens.
_ALIAS_MATCHERS: tuple[tuple[str, re.Pattern[str], Manufacturer], ...] = tuple(
    (alias, _alias_pattern(alias), m)
    for alias, m in sorted(
        ((alias, m) for m in MANUFACTURERS for alias in m.aliases),
        key=lambda pair: len(pair[0]),
        reverse=True,
    )
)


@dataclass(frozen=True)
class ParsedBrief:
    raw: str
    brand: Manufacturer | None
    matched_alias: str | None
    residual: str


def lookup_brand_by_name(name: str | None) -> Manufacturer | None:
    if not name:
        return None
    key = name.strip().casefold()
    if key in _BY_CATALOG_NAME:
        return _BY_CATALOG_NAME[key]
    host = key
    if "://" in key:
        from urllib.parse import urlsplit
        host = (urlsplit(key).hostname or "").casefold()
    if "." in host and " " not in host:
        for m in MANUFACTURERS:
            for d in m.domains:
                dl = d.casefold().lstrip(".")
                if host == dl or host.endswith("." + dl):
                    return m
    for _, pat, m in _ALIAS_MATCHERS:
        if pat.search(key):
            return m
    return None


def brand_aliases_for(brand_name: str | None) -> tuple[str, ...]:
    """Return canonical name + all known aliases for a card's brand string."""
    m = lookup_brand_by_name(brand_name)
    if not m:
        return ()
    return (m.name, *m.aliases, *m.domains)


def parse_brief(brief: str) -> ParsedBrief:
    """Extract a canonical manufacturer entity from a search brief, preserving remaining constraints."""
    cleaned = (brief or "").strip()
    if not cleaned:
        return ParsedBrief(raw="", brand=None, matched_alias=None, residual="")
    for alias, pat, manufacturer in _ALIAS_MATCHERS:
        hit = pat.search(cleaned)
        if hit:
            residual = (cleaned[:hit.start()] + " " + cleaned[hit.end():]).strip()
            residual = re.sub(r"[\s·/、,，]+", " ", residual).strip()
            return ParsedBrief(raw=cleaned, brand=manufacturer, matched_alias=alias, residual=residual)
    return ParsedBrief(raw=cleaned, brand=None, matched_alias=None, residual=cleaned)


def is_official_domain(url: str, domains: Iterable[str]) -> bool:
    """Return True if url's hostname is equal to or a subdomain of any official domain."""
    from urllib.parse import urlsplit
    host = (urlsplit(url).hostname or "").casefold()
    if not host:
        return False
    for domain in domains:
        d = domain.casefold().lstrip(".")
        if host == d or host.endswith("." + d):
            return True
    return False


_SURFACE_DEFAULT_STANDARDS: dict[str, tuple[str, ...]] = {
    "floor": ("GB/T 4100", "GB 8624", "DIN 51130"),
    "wall": ("GB 8624", "GB 18580", "GB 18582"),
    "ceiling": ("GB 8624", "GB/T 20247", "EN 13501-1"),
}


def build_field_queries(
    brand: Manufacturer | None,
    brief: str,
    surface: str,
    missing_fields: Iterable[str] = (),
) -> list[dict[str, str]]:
    """Build deterministic field-targeted queries (official PDF / pack size / GB standard reports / price lists)."""
    cleaned = re.sub(r"\s+", " ", (brief or "").strip())
    brand_label = brand.name if brand else cleaned
    if not brand_label:
        return []
    missing = set(missing_fields) or {"tds", "packSizeM2", "fireRating"}
    queries: list[dict[str, str]] = []
    seen_q: set[str] = set()

    def push(purpose: str, query: str) -> None:
        q = re.sub(r"\s+", " ", query).strip()
        if q and q.casefold() not in seen_q:
            seen_q.add(q.casefold())
            queries.append({"purpose": purpose, "query": q})

    domain = brand.official_domain if brand else ""
    extra = cleaned
    if brand and brand.name in extra:
        extra = extra.replace(brand.name, "").strip()
    elif brand:
        for al in brand.aliases:
            if al.casefold() in extra.casefold():
                extra = re.sub(re.escape(al), "", extra, flags=re.I).strip()
                break
    model_hint = extra[:48].strip()

    # 1. Official PDF datasheet / download center
    if domain:
        push("official_pdf", f"site:{domain} filetype:pdf {model_hint or '技术参数 手册'}")
        push("official_spec", f"site:{domain} {model_hint or (brand.categories[0] if brand and brand.categories else '产品规格')}")
    else:
        push("official_pdf", f"{brand_label} {model_hint} 技术参数表 TDS filetype:pdf")

    # 2. Pack coverage / pieces-per-box (highest value for BOQ math)
    if "packSizeM2" in missing or "spec" in missing:
        is_paint = bool(brand and any("漆" in c or "涂料" in c for c in brand.categories)) or bool(
            re.search(r"漆|涂料|paint", f"{brand_label} {model_hint}", re.I)
        )
        if is_paint:
            push("coverage", f"{brand_label} {model_hint} 理论涂布率 升 桶 干膜厚度")
        else:
            push("packSizeM2", f"{brand_label} {model_hint} 规格参数 每箱 片数 平方米 装箱")

    # 3. Standard-number reverse search for fire / slip / acoustic test reports
    if missing & {"fireRating", "slipGrade", "nrc"}:
        stds = (brand.standards if brand and brand.standards else _SURFACE_DEFAULT_STANDARDS.get(surface, ("GB 8624",)))
        primary_std = stds[0]
        fire_std = next((s for s in stds if "8624" in s or "13501" in s), "GB 8624")
        push("fire_report", f'"{fire_std}" "{brand_label}" {model_hint} 检测报告 filetype:pdf')
        if primary_std != fire_std:
            push("std_report", f'"{primary_std}" "{brand_label}" {model_hint} 检验报告')

    # 4. Official price list or public procurement schedule
    if "unitPrice" in missing:
        if brand and brand.price_list_urls:
            push("price_list", f"site:{domain} 价格表 报价 filetype:pdf")
        else:
            push("gov_bid", f"{brand_label} {model_hint} 中标 主要标的信息 单价")

    return queries[:6]


def source_registry_stats() -> dict:
    """Summarize registered brands, official download centers, price list hubs, and GB/EN standards."""
    with_downloads = [m.id for m in MANUFACTURERS if m.download_urls]
    with_price_lists = [m.id for m in MANUFACTURERS if m.price_list_urls]
    with_standards = [m.id for m in MANUFACTURERS if m.standards]
    return {
        "brandCount": len(MANUFACTURERS),
        "downloadCenterCount": len(with_downloads),
        "downloadCenterBrands": with_downloads,
        "priceListCount": len(with_price_lists),
        "standardsMappedCount": len(with_standards),
    }
