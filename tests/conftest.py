"""Configuration for Medication Tracker tests."""

from __future__ import annotations

import sys
from pathlib import Path

# Make `medication_tracker` importable both from this repository
# (custom_components/) and from a Home Assistant core checkout layout.
_REPO_ROOT = Path(__file__).parent.parent
for _path in (
    _REPO_ROOT / "custom_components",
    _REPO_ROOT.parent.parent / "config" / "custom_components",
):
    sys.path.insert(0, str(_path))
