"""Isolate the module-level FastAPI app before pytest imports any test module."""
import os
from tempfile import TemporaryDirectory


def pytest_configure(config):
    previous = os.environ.get("MATERIAL_ALPHA_DATA_DIR")
    isolated = TemporaryDirectory(prefix="aurora-pytest-")
    os.environ["MATERIAL_ALPHA_DATA_DIR"] = isolated.name

    def restore():
        if previous is None:
            os.environ.pop("MATERIAL_ALPHA_DATA_DIR", None)
        else:
            os.environ["MATERIAL_ALPHA_DATA_DIR"] = previous
        isolated.cleanup()

    config.add_cleanup(restore)
