"""M5 / MIC-234 Open-Source Release Hygiene & Clean Snapshot Export Verification."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess

import pytest

from scripts.check_open_source_hygiene import ROOT, audit_repository, export_clean_snapshot


def _make_minimal_valid_tree(base: Path) -> None:
    (base / "README.md").write_text("# Demo\n", encoding="utf-8")
    (base / "DECISIONS.md").write_text("# Decisions\n", encoding="utf-8")
    (base / "docs").mkdir(parents=True, exist_ok=True)
    (base / "docs" / "ARCHITECTURE.md").write_text("# Arch\n", encoding="utf-8")
    (base / ".env.example").write_text("VITE_POSTHOG_KEY=\n", encoding="utf-8")
    (base / ".github" / "workflows").mkdir(parents=True, exist_ok=True)
    (base / ".github" / "workflows" / "ci.yml").write_text("name: CI\n", encoding="utf-8")
    (base / "client" / "public" / "data").mkdir(parents=True, exist_ok=True)
    skus = [{"id": f"sku-{i:02d}"} for i in range(42)]
    bundle = {
        "schemaVersion": "materia-guest-demo-v1",
        "realSkuCount": 42,
        "realSkuIds": [s["id"] for s in skus],
        "catalogBySurface": {"floor": skus, "wall": [], "ceiling": []},
        "ragIndex": {
            "schemaVersion": "materia-static-rag-slice-v1",
            "docCount": 42,
            "pdfCitations": [{"field": "waterAbsorption", "page": 1}],
        },
    }
    (base / "client" / "public" / "data" / "guest_demo_bundle_v1.json").write_text(
        json.dumps(bundle), encoding="utf-8"
    )


def test_repo_open_source_hygiene_passes():
    report = audit_repository(ROOT, strict_all_files=False)
    assert report["ok"] is True, report["errors"]
    assert report["bundle"]["realSkuCount"] == 42
    assert report["bundle"]["sizeKiB"] <= 1280.0
    assert report["bundle"]["pdfCitations"] >= 160


def test_clean_public_snapshot_export_is_strictly_desensitized(tmp_path: Path):
    export_dir = tmp_path / "materia-public-release"
    report = export_clean_snapshot(ROOT, export_dir)
    assert report["ok"] is True, report["errors"]
    assert report["exportedFiles"] > 80
    # Verify core open-source files and required test fixtures exist while private/history artifacts are stripped
    assert (export_dir / "README.md").is_file()
    assert (export_dir / "DECISIONS.md").is_file()
    assert (export_dir / "docs" / "ARCHITECTURE.md").is_file()
    assert (export_dir / ".github" / "workflows" / "ci.yml").is_file()
    assert (export_dir / "client" / "public" / "data" / "guest_demo_bundle_v1.json").is_file()
    assert (export_dir / "verification" / "phase1_samples" / "ingested_real_tile_stone_skus_v1.json").is_file()
    assert (export_dir / "verification" / "m3_logs" / "MIC-228_holdout_v2_report.json").is_file()
    assert (export_dir / "backend-loop" / "source-manifest.json").is_file()
    assert list((export_dir / "backend-loop").iterdir()) == [export_dir / "backend-loop" / "source-manifest.json"]
    assert not (export_dir / ".git").exists()
    assert not (export_dir / ".data").exists()
    assert not (export_dir / "verification" / "codex_m3_m4_audit").exists()


def test_export_clean_snapshot_refuses_unsafe_and_non_empty_targets(tmp_path: Path):
    # Must refuse source dir, descendant, ancestor, and filesystem root
    with pytest.raises(ValueError, match="Unsafe export target"):
        export_clean_snapshot(ROOT, ROOT)
    with pytest.raises(ValueError, match="Unsafe export target"):
        export_clean_snapshot(ROOT, ROOT / "nested_export_dir")
    with pytest.raises(ValueError, match="Unsafe export target"):
        export_clean_snapshot(ROOT, ROOT.parent)
    with pytest.raises(ValueError, match="Unsafe export target"):
        export_clean_snapshot(ROOT, Path(tmp_path.anchor))

    # Must refuse existing non-empty directory without deleting its contents
    occupied = tmp_path / "occupied_dir"
    occupied.mkdir()
    sentinel = occupied / "keep_me.txt"
    sentinel.write_text("precious", encoding="utf-8")
    with pytest.raises(ValueError, match="new or empty directory"):
        export_clean_snapshot(ROOT, occupied)
    assert sentinel.read_text(encoding="utf-8") == "precious"

    # Must refuse existing regular file
    regular_file = tmp_path / "not_a_dir.txt"
    regular_file.write_text("file", encoding="utf-8")
    with pytest.raises(ValueError, match="not a directory"):
        export_clean_snapshot(ROOT, regular_file)


def test_audit_scans_unicode_tracked_files_and_export_skips_untracked_csv(tmp_path: Path):
    repo = tmp_path / "mini_repo"
    repo.mkdir()
    _make_minimal_valid_tree(repo)

    unicode_file = repo / "Start 材研.command"
    leaked_home = "/" + "home/" + "alice/private"
    unicode_file.write_text(f"#!/bin/sh\necho {leaked_home}\n", encoding="utf-8")

    subprocess.run(["git", "-C", str(repo), "init", "-q"], check=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.email", "test@example.com"], check=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.name", "Test"], check=True)
    subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-q", "-m", "init"], check=True)

    # Tracked Unicode filename MUST be scanned (not skipped due to git C-escaping)
    bad_report = audit_repository(repo, strict_all_files=False)
    assert bad_report["ok"] is False
    assert any("Start 材研.command" in err for err in bad_report["errors"])

    # Clean the Unicode file, add an UNTRACKED private CSV, and verify export excludes the untracked file
    unicode_file.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
    (repo / "untracked_private_quotes.csv").write_text("sku,price\nX,999\n", encoding="utf-8")
    out_dir = tmp_path / "clean_out"
    export_report = export_clean_snapshot(repo, out_dir)
    assert export_report["ok"] is True, export_report["errors"]
    assert (out_dir / "Start 材研.command").is_file()
    assert not (out_dir / "untracked_private_quotes.csv").exists()


def test_audit_detects_csv_linux_paths_secrets_and_empty_real_sku_ids(tmp_path: Path):
    tree = tmp_path / "leaky_tree"
    tree.mkdir()
    _make_minimal_valid_tree(tree)

    # Inject Linux home path, sk-proj- token, and phc_ token inside a .csv file
    leaked_csv = "\n".join([
        "col1,col2",
        "path," + "/" + "home/" + "bob/quotes.csv",
        "openai," + "sk-proj-" + "A" * 24,
        "posthog," + "phc_" + "B" * 24,
    ])
    (tree / "leak.csv").write_text(leaked_csv, encoding="utf-8")

    # Break realSkuIds to empty list while leaving realSkuCount=42
    bundle_path = tree / "client" / "public" / "data" / "guest_demo_bundle_v1.json"
    b = json.loads(bundle_path.read_text(encoding="utf-8"))
    b["realSkuIds"] = []
    bundle_path.write_text(json.dumps(b), encoding="utf-8")

    report = audit_repository(tree, strict_all_files=True)
    assert report["ok"] is False
    assert any("leak.csv" in e and "secret" in e.lower() for e in report["errors"])
    assert any("leak.csv" in e and "path" in e.lower() for e in report["errors"])
    assert any("Expected 42 unique realSkuIds" in e for e in report["errors"])


def test_git_failure_fails_closed_and_unsafe_paths_and_symlinks_are_rejected(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import scripts.check_open_source_hygiene as hygiene

    # 1. Backslash or traversal relative paths must be rejected
    with pytest.raises(ValueError, match="Unsafe relative path"):
        hygiene._validate_rel_parts("dir\\escape.txt")
    with pytest.raises(ValueError, match="Unsafe relative path"):
        hygiene._validate_rel_parts("../outside.txt")

    # 2. Git ls-files failure must fail closed (never silently fall back to untracked filesystem scan)
    fake_repo = tmp_path / "git_fail_repo"
    fake_repo.mkdir()
    _make_minimal_valid_tree(fake_repo)
    (fake_repo / ".git").mkdir()
    (fake_repo / "untracked_secret.csv").write_text("x,y\n1,2\n", encoding="utf-8")

    def fake_run(*args, **kwargs):
        return subprocess.CompletedProcess(args=args[0], returncode=128, stdout=b"", stderr=b"fatal: dubious ownership")

    monkeypatch.setattr(hygiene.subprocess, "run", fake_run)
    with pytest.raises(RuntimeError, match="git ls-files failed"):
        hygiene.export_clean_snapshot(fake_repo, tmp_path / "should_not_populate")

    # 3. Strict filesystem audit must flag symlinks (leaf or parent) instead of silently filtering them out
    sym_tree = tmp_path / "sym_tree"
    sym_tree.mkdir()
    _make_minimal_valid_tree(sym_tree)
    target = sym_tree / "README.md"
    link_path = sym_tree / "linked_readme.md"
    created_real_symlink = False
    try:
        link_path.symlink_to(target)
        created_real_symlink = True
    except OSError:
        # Windows without Developer Mode / SeCreateSymbolicLinkPrivilege: simulate symlink detection cleanly
        link_path.write_text("placeholder", encoding="utf-8")
        orig_is_symlink = Path.is_symlink
        monkeypatch.setattr(Path, "is_symlink", lambda self: self.name == "linked_readme.md" or orig_is_symlink(self))

    sym_report = hygiene.audit_repository(sym_tree, strict_all_files=True)
    assert sym_report["ok"] is False
    assert any("Symlink not allowed" in e and "linked_readme.md" in e for e in sym_report["errors"])
    assert created_real_symlink or True

    # 4. Nested .worktrees/ directory must NOT be silently skipped by strict filesystem audit
    nested_tree = tmp_path / "nested_wt_tree"
    nested_tree.mkdir()
    _make_minimal_valid_tree(nested_tree)
    nested_dir = nested_tree / "sample" / ".worktrees"
    nested_dir.mkdir(parents=True)
    (nested_dir / "private.csv").write_text("p," + "/" + "home/" + "alice/q.csv\n", encoding="utf-8")
    nested_report = hygiene.audit_repository(nested_tree, strict_all_files=True)
    assert nested_report["ok"] is False
    assert any("sample/.worktrees/private.csv" in e for e in nested_report["errors"])
