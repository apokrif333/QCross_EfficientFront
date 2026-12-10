"""The user-selected MSCI universe. Index codes are never discovered over HTTP."""

import re
from dataclasses import dataclass
from datetime import date

SOURCE = "msci"
CURRENCY = "USD"
VARIANT = "GRTR"
FREQUENCY = "END_OF_MONTH"
FIRST_REQUEST_DATE = date(1997, 1, 1)
SOURCE_PAGE = "https://www-cdn.msci.com/web/msci/index-tools/end-of-day-index-data-search"
FACTORS = ("Benchmark", "Small Value", "Momentum", "Quality", "Min Vol", "Large Growth")
REGIONS = {
    "USA": ("984000", "655133", "703025", "702789", "139133", "650250"),
    "Europe": ("990500", "655103", "703764", "702790", "700999", "650220"),
    "EAFE": ("990300", "655098", "703759", "145826", "700332", "650215"),
    "EM": ("891800", "655166", "703757", "702788", "700333", "650283"),
    "World": ("990100", "655131", "703755", "702787", "129896", "650248"),
    "ACWI": ("892400", "655150", "703026", "702786", "700404", "650267"),
}

USER_APPROVED_ARCHIVES = {
    "650250": "MsciUSA_USA_LARGE_GROWTH_Large_Cap.csv",
    "650220": "MSCI_EUROPE_GROWTH.csv",
    "700999": "MsciEUROPE_EUROPE_MINIMUM_VOLATILITY_(EUR)_Standard_(Large+Mid_Cap).csv",
    "990300": "MsciEAFE_EAFE_IMI_IMI_(Large+Mid+Small_Cap).csv",
    "655098": "MsciEAFE_EAFE_SMALL_VALUE_Small_Cap.csv",
    "703759": "MsciEAFE_EAFE_MOMENTUM_Standard_(Large+Mid_Cap).csv",
    "145826": "MsciEAFE_MSCI_EAFE_Quality_Index_Standard_(Large+Mid_Cap).csv",
    "700332": "MsciEAFE_EAFE_MINIMUM_VOLATILITY_(USD)_Standard_(Large+Mid_Cap).csv",
    "650215": "MsciEAFE_EAFE_LARGE_GROWTH_Large_Cap.csv",
    "650283": "MsciEM_EM_(EMERGING_MARKETS)_LARGE_GROWTH_Large_Cap.csv",
    "650248": "MSCI_WORLD_GROWTH.csv",
}


@dataclass(frozen=True)
class IndexSpec:
    code: str
    region: str
    factor: str

    @property
    def label(self) -> str:
        styles = {
            "Small Value": "Small Cap Value",
            "Large Growth": "Large Cap Growth",
            "Min Vol": "Minimum Volatility",
        }
        return f"MSCI {self.region} {styles.get(self.factor, self.factor)}"


SPECS = {
    code: IndexSpec(code, region, factor)
    for region, codes in REGIONS.items()
    for code, factor in zip(codes, FACTORS, strict=True)
}


def name_key(name: str) -> str:
    name = re.sub(r"^MSCI(?:EUROPE|WORLD|ACWI|USA|EAFE|EM)_", "", name, flags=re.I)
    name = re.sub(r"[^A-Z0-9]+", " ", name.upper()).strip()
    name = re.sub(r"\bEM(?: EMERGING MARKETS)?\b|\bEMERGING MARKETS\b", "EM", name)
    name = re.sub(r"\b(?:MSCI|INDEX|GRTR|NETR|PRTR)\b", "", name)
    name = " ".join(name.split())
    name = re.sub(r" (STANDARD LARGE MID CAP|SMALL CAP|LARGE CAP)$", "", name)
    name = name.replace("SMALL CAP VALUE", "SMALL VALUE").replace(
        "LARGE CAP GROWTH", "LARGE GROWTH"
    )
    return name.removesuffix(" BENCHMARK")


def aliases() -> dict[str, str]:
    names = {}
    for code, spec in SPECS.items():
        if spec.factor == "Min Vol":
            optimization_currency = "EUR" if code == "700999" else "USD"
            names[name_key(f"{spec.label} ({optimization_currency})")] = code
            continue
        names[name_key(spec.label)] = code
    return names
