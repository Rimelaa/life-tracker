"""Silent Windows URI handler for lifecourse:// links from Life Tracker.

Opens the target course folder or selects the target file in Windows Explorer.
Strictly restricted to existing paths on drive F:\.
"""

from __future__ import annotations

import os
import subprocess
import sys
from urllib.parse import unquote


def main() -> None:
    if len(sys.argv) < 2:
        return
    raw = sys.argv[1].strip()
    prefix = "lifecourse://"
    if not raw.lower().startswith(prefix):
        return

    path_part = unquote(raw[len(prefix) :]).strip().strip('"').strip("/")
    # Browsers may lowercase drive letter or normalize "F:/..." to "f/..."
    if len(path_part) >= 2 and path_part[1] == "/" and path_part[0].isalpha():
        path_part = f"{path_part[0].upper()}:{path_part[1:]}"
    elif len(path_part) >= 2 and path_part[1] == ":":
        path_part = f"{path_part[0].upper()}{path_part[1:]}"

    target = os.path.normpath(path_part.replace("/", "\\"))

    # Safety: allow only paths under F:\
    if not target.upper().startswith("F:\\"):
        return

    # Walk up to nearest existing parent if needed
    check = target
    while check and not os.path.exists(check):
        parent = os.path.dirname(check)
        if parent == check:
            return
        check = parent

    if os.path.isfile(check):
        subprocess.Popen(["explorer.exe", f"/select,{check}"])
    elif os.path.isdir(check):
        subprocess.Popen(["explorer.exe", check])


if __name__ == "__main__":
    main()
