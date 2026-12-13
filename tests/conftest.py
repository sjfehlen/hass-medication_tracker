"""Configuration for Medication Tracker tests."""

from __future__ import annotations

import sys
from pathlib import Path

# Make `medication_tracker` importable both from this repository
# (custom_components/) and from a Home Assistant core checkout layout.
_REPO_ROOT = Path(__file__).parent.parent
for _path in (
    _REPO_ROOT,
    _REPO_ROOT / "custom_components",
    _REPO_ROOT.parent.parent / "config" / "custom_components",
):
    sys.path.insert(0, str(_path))

# The Home Assistant test harness ships its own ``custom_components`` package;
# make this repository's integration visible through it as well.
try:
    import custom_components

    _ours = str(_REPO_ROOT / "custom_components")
    if _ours not in list(custom_components.__path__):
        custom_components.__path__.append(_ours)
except ImportError:  # plain unit-test runs without the harness
    pass
