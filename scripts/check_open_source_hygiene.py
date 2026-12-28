"""Open-source release hygiene, desensitization gate, and clean snapshot exporter (M5 / MIC-234).

Usage:
    python scripts/check_open_source_hygiene.py
    python scripts/check_open_source_hygiene.py --root <path>
    python scripts/check_open_source_hygiene.py --export-clean-dir <out_dir>
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess

ROOT = Path(__file__).resolve().parents[1]

FORBIDDEN_EXTS = {".sqlite", ".sqlite3", ".db", ".env", ".pem", ".key", ".pfx", ".p12"}
REQUIRED_PUBLIC_FILES = (
    "README.md",
    "DECISIONS.md",
    "docs/ARCHITECTURE.md",
    ".env.example",
    ".github/workflows/ci.yml",
    "client/public/data/guest_demo_bundle_v1.json",
)

# Files whose test/detector code legitimately names forbidden leak prefixes as assertions.
PATH_SCAN_ALLOWLIST = {
    "scripts/build_guest_demo_bundle.py",
    "scripts/check_open_source_hygiene.py",
    "client/tests/guest-provider.test.mjs",
    "client/tests/telemetry-funnel.test.mjs",
    "client/src/editions/telemetry.ts",
}

SECRET_SCAN_ALLOWLIST = {
    "scripts/check_open_source_hygiene.py",
    "client/tests/telemetry-funnel.test.mjs",
}

# Local developer history dirs excluded from clean public GitHub snapshot export.
HISTORY_ONLY_PREFIXES = (
    "backend-loop/",
    "verification/",
    "deliverables/",
    ".impeccable/",
)

# Verification / manifest fixtures strictly required by backend tests & static Guest bundle generation.
EXPORT_KEEP_FIXTURE_PATHS = (
    "verification/phase1_samples",
    "verification/m3_logs/MIC-228_holdout_v2_report.json",
    "backend-loop/source-manifest.json",
)

EXPORT_EXCLUDE_TOP_DIRS = {
    ".git",
    ".venv",
    ".worktrees",
    ".pytest_cache",
    ".cache",
    ".local",
    ".data",
    ".data-dev-original",
    ".data-qa-before-version-binding",
    ".impeccable",
    "backend-loop",
    "deliverables",
    "verification",
    "node_modules",
    "__pycache__",
}

PERSONAL_PATH_RE = re.compile(
    r"(?:(?i:[A-Za-z]:\\Users\\|[A-Za-z]:/Users/|D:\\Codex\\|D:/Codex/)"
    r"|(?<![A-Za-z0-9._:/])(?:/Users/|/home/)[A-Za-z0-9._-]+/"
    r"|\\Users\\[A-Za-z0-9._-]+\\)"
)
SECRET_KEY_RE = re.compile(
    r"(?:sk-proj-[A-Za-z0-9_\-]{20,}|sk-[A-Za-z0-9_\-]{24,}|AIza[0-9A-Za-z\-_]{35}|ghp_[A-Za-z0-9]{30,}|lin_api_[A-Za-z0-9]{20,}|phc_[A-Za-z0-9]{20,})"
)

TEXT_SUFFIXES = {
    ".py", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".json", ".yml", ".yaml",
    ".md", ".txt", ".css", ".html", ".sh", ".ps1", ".cmd", ".command", ".example",
    ".toml", ".cfg", ".csv", ".tsv", ".log", ".xml", ".ini", ".conf",
}


def _validate_rel_parts(rel: str) -> tuple[str, ...]:
    if not rel or "\\" in rel or rel.startswith("/"):
        raise ValueError(f"Unsafe relative path (backslash/absolute): {rel!r}")
    parts = PurePosixPath(rel).parts
    if not parts or any(p in {"", ".", ".."} or ":" in p for p in parts):
        raise ValueError(f"Unsafe relative path traversal segment: {rel!r}")
    return parts


def _has_symlink_component(root: Path, parts: tuple[str, ...]) -> bool:
    cur = root
    for part in parts:
        cur = cur / part
        if cur.is_symlink():
            return True
    return False


def _iter_repo_files(root: Path, *, use_git: bool = True) -> list[str]:
    if use_git and (root / ".git").exists():
        # Use null-delimited `-z` so Unicode filenames (e.g. 'Start 材研.command') are never C-escaped or skipped.
        # Fail closed on Git errors instead of silently falling back to untracked filesystem traversal.
        res = subprocess.run(
            ["git", "-C", str(root), "ls-files", "-z"],
            capture_output=True,
            check=False,
        )
        if res.returncode != 0:
            err_msg = res.stderr.decode("utf-8", errors="replace").strip()
            raise RuntimeError(f"git ls-files failed with exit {res.returncode}: {err_msg}")
        raw = res.stdout.decode("utf-8", errors="surrogateescape")
        return sorted(p for p in raw.split("\0") if p)

    root_only_skip_dirs = {".git", ".worktrees"}
    nested_skip_dirs = {".venv", ".pytest_cache", "node_modules", "__pycache__", "target"}
    files: list[str] = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        cur_dir = Path(dirpath)
        rel_dir = cur_dir.relative_to(root)
        is_root = rel_dir == Path(".")
        # Keep symlinked directories as entries so audit_repository explicitly flags them, without descending.
        kept_dirs: list[str] = []
        for d in sorted(dirnames):
            full_d = cur_dir / d
            rel_d = (rel_dir / d).as_posix()
            if full_d.is_symlink():
                files.append(rel_d)
                continue
            if d in nested_skip_dirs or (is_root and d in root_only_skip_dirs) or (d == "dist" and rel_d in {"client/dist", "dist"}):
                continue
            kept_dirs.append(d)
        dirnames[:] = kept_dirs
        for fn in sorted(filenames):
            rel_f = (rel_dir / fn).as_posix()
            files.append(rel_f)
    return sorted(files)


def audit_repository(root: Path, *, strict_all_files: bool = False) -> dict:
    errors: list[str] = []
    warnings: list[str] = []
    root_resolved = root.resolve()
    files = _iter_repo_files(root, use_git=not strict_all_files)

    # 1. Required public release files
    for req in REQUIRED_PUBLIC_FILES:
        if not (root / req).is_file():
            errors.append(f"Missing required release file: {req}")

    # 2. Forbidden binary/secret/db extensions, unsafe paths & symlinks (leaf or parent)
    valid_files: list[tuple[str, Path]] = []
    for rel in files:
        try:
            parts = _validate_rel_parts(rel)
        except ValueError as exc:
            errors.append(str(exc))
            continue
        if _has_symlink_component(root_resolved, parts):
            errors.append(f"Symlink not allowed in release tree: {rel}")
            continue
        p = root_resolved.joinpath(*parts)
        try:
            resolved = p.resolve()
        except OSError as exc:
            errors.append(f"Unresolvable path {rel}: {exc}")
            continue
        if not resolved.is_relative_to(root_resolved):
            errors.append(f"Path escapes repository root: {rel}")
            continue
        if not p.is_file():
            continue
        valid_files.append((rel, p))
        suf = p.suffix.lower()
        name = p.name.lower()
        if suf in FORBIDDEN_EXTS or (name.startswith(".env") and name != ".env.example"):
            errors.append(f"Forbidden tracked file: {rel}")

    # 3. Personal paths & secret keys scan
    scanned_count = 0
    for rel, p in valid_files:
        if p.suffix.lower() not in TEXT_SUFFIXES and p.name not in {".env.example", ".gitignore"}:
            continue
        if not strict_all_files and any(rel.startswith(pref) for pref in HISTORY_ONLY_PREFIXES):
            continue
        try:
            text = p.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        scanned_count += 1
        if rel not in SECRET_SCAN_ALLOWLIST and SECRET_KEY_RE.search(text):
            errors.append(f"Potential real API secret detected in {rel}")
        if rel not in PATH_SCAN_ALLOWLIST:
            m = PERSONAL_PATH_RE.search(text)
            if m:
                errors.append(f"Personal machine path '{m.group(0)}' found in {rel}")

    # 4. Validate static Guest demo bundle integrity & zero leaks
    bundle_path = root / "client" / "public" / "data" / "guest_demo_bundle_v1.json"
    bundle_stats: dict = {}
    if bundle_path.is_file():
        raw_bundle = bundle_path.read_text(encoding="utf-8")
        size_kib = round(len(raw_bundle.encode("utf-8")) / 1024.0, 1)
        if PERSONAL_PATH_RE.search(raw_bundle) or "127.0.0.1" in raw_bundle:
            errors.append("Personal path or loopback address leaked in guest_demo_bundle_v1.json")
        if size_kib > 1280.0:
            errors.append(f"Static Guest bundle exceeds 1280 KiB budget ({size_kib} KiB)")
        try:
            b = json.loads(raw_bundle)
            if b.get("schemaVersion") != "materia-guest-demo-v1":
                errors.append(f"Unexpected bundle schemaVersion: {b.get('schemaVersion')}")
            if b.get("realSkuCount") != 42:
                errors.append(f"Expected 42 real SKUs in bundle, got {b.get('realSkuCount')}")
            cat = b.get("catalogBySurface") or {}
            exported_ids = {x.get("id") for s in ("floor", "wall", "ceiling") for x in (cat.get(s) or [])}
            real_ids = set(b.get("realSkuIds") or [])
            if len(real_ids) != 42:
                errors.append(f"Expected 42 unique realSkuIds in bundle, got {len(real_ids)}")
            elif not real_ids.issubset(exported_ids):
                errors.append(f"Missing realSkuIds in catalogBySurface: {len(real_ids - exported_ids)}")
            rag = b.get("ragIndex") or {}
            if rag.get("schemaVersion") != "materia-static-rag-slice-v1":
                errors.append(f"Unexpected ragIndex schemaVersion: {rag.get('schemaVersion')}")
            cites = rag.get("pdfCitations") or []
            if not cites or not all("field" in c for c in cites):
                errors.append("ragIndex.pdfCitations missing or missing 'field' keys")
            bundle_stats = {
                "sizeKiB": size_kib,
                "realSkuCount": b.get("realSkuCount"),
                "ragDocCount": rag.get("docCount"),
                "pdfCitations": len(cites),
            }
        except ValueError as exc:
            errors.append(f"Invalid JSON in guest_demo_bundle_v1.json: {exc}")

    return {
        "ok": len(errors) == 0,
        "root": str(root),
        "scannedTextFiles": scanned_count,
        "bundle": bundle_stats,
        "errors": errors,
        "warnings": warnings,
    }


def _should_export_rel(rel: str) -> bool:
    norm_rel = rel.replace("\\", "/")
    if any(norm_rel == keep or norm_rel.startswith(keep + "/") for keep in EXPORT_KEEP_FIXTURE_PATHS):
        return True
    parts = norm_rel.split("/")
    if parts[0] in EXPORT_EXCLUDE_TOP_DIRS:
        return False
    if any(p in {"node_modules", "__pycache__", ".pytest_cache", "dist", ".venv", ".tmp", "runs"} for p in parts):
        return False
    name = parts[-1].lower()
    if name.startswith(".env") and name != ".env.example":
        return False
    if Path(name).suffix.lower() in (FORBIDDEN_EXTS | {".pyc", ".tsbuildinfo"}):
        return False
    return True


def export_clean_snapshot(src_root: Path, out_dir: Path) -> dict:
    """Export tracked, clean, zero-history, desensitized files into a new/empty directory.

    Refuses to delete or overwrite any non-empty existing directory, symlink target,
    source directory, descendant of source, or ancestor of source (P0 safety boundary).
    """
    if out_dir.is_symlink():
        raise ValueError(f"Unsafe export target (symlink not allowed): {out_dir}")
    src_resolved = src_root.resolve()
    out_resolved = out_dir.resolve()
    if (
        out_resolved == src_resolved
        or src_resolved in out_resolved.parents
        or out_resolved in src_resolved.parents
        or out_resolved == out_resolved.parent
    ):
        raise ValueError(f"Unsafe export target (cannot be source, ancestor, descendant, or filesystem root): {out_resolved}")
    if out_resolved.exists():
        if not out_resolved.is_dir():
            raise ValueError(f"Export target exists and is not a directory: {out_resolved}")
        if any(out_resolved.iterdir()):
            raise ValueError(f"Export target must be a new or empty directory (refusing destructive delete): {out_resolved}")

    # Export strictly git-tracked files when inside a git repo so untracked private CSVs/files never sneak in.
    candidates = _iter_repo_files(src_resolved, use_git=(src_resolved / ".git").exists())
    out_resolved.mkdir(parents=True, exist_ok=True)
    copied = 0
    for rel in candidates:
        parts = _validate_rel_parts(rel)
        if not _should_export_rel(rel):
            continue
        if _has_symlink_component(src_resolved, parts):
            continue
        src = src_resolved.joinpath(*parts)
        if not src.resolve().is_relative_to(src_resolved) or not src.is_file():
            continue
        dst = out_resolved.joinpath(*parts)
        dst.parent.mkdir(parents=True, exist_ok=True)
        if _has_symlink_component(out_resolved, parts) or not dst.resolve().is_relative_to(out_resolved):
            raise ValueError(f"Unsafe export destination resolved outside target directory: {rel!r}")
        shutil.copy2(src, dst)
        copied += 1

    report = audit_repository(out_resolved, strict_all_files=True)
    report["exportedFiles"] = copied
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MATERIA open-source hygiene & desensitization gate")
    parser.add_argument("--root", type=Path, default=ROOT, help="Repository root to audit")
    parser.add_argument("--export-clean-dir", type=Path, default=None, help="Export a clean public snapshot into a new/empty directory and audit it strictly")
    args = parser.parse_args(argv)

    if args.export_clean_dir is not None:
        report = export_clean_snapshot(args.root, args.export_clean_dir)
    else:
        report = audit_repository(args.root, strict_all_files=False)

    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
