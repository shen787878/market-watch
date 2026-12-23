#!/usr/bin/env python3
"""Embed data.json into index_template.html -> index.html (also copied next to data.json)."""
import json, sys
from pathlib import Path
d = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent
src = Path(__file__).resolve().parent / "index_template.html"
h = src.read_text(encoding="utf-8")
data = json.loads((d / "data.json").read_text(encoding="utf-8"))
assert "window.__DATA__ = null;" in h
h = h.replace("window.__DATA__ = null;", "window.__DATA__ = " + json.dumps(data, ensure_ascii=False, indent=2) + ";", 1)
(d / "index.html").write_text(h, encoding="utf-8")
print("built", d / "index.html", data["updated_myt"])
