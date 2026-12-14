"""Build a sideload ZIP and a Chrome Web Store ZIP from the current manifest."""

import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
EXTENSION = ROOT / "extension"


def add_file(archive, file, path):
    entry = ZipInfo(path.as_posix())
    entry.external_attr = 0o100644 << 16
    archive.writestr(entry, file.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=9)


def package(output, files, store):
    with ZipFile(output, "w") as archive:
        add_file(archive, ROOT / "LICENSE", Path("LICENSE"))
        for file in files:
            relative = file.relative_to(EXTENSION if store else ROOT)
            add_file(archive, file, relative)
    with ZipFile(output) as archive:
        manifest = "manifest.json" if store else "extension/manifest.json"
        assert archive.testzip() is None and manifest in archive.namelist()
    print(output.relative_to(ROOT))


def main():
    version = json.loads((EXTENSION / "manifest.json").read_text(encoding="utf-8"))["version"]
    files = sorted(
        file for file in EXTENSION.rglob("*")
        if file.is_file() and not any(part.startswith(".") for part in file.relative_to(EXTENSION).parts)
    )
    destination = ROOT / "dist"
    destination.mkdir(exist_ok=True)
    package(destination / f"pianliu-{version}.zip", files, store=False)
    package(destination / f"pianliu-{version}-chrome-web-store.zip", files, store=True)


if __name__ == "__main__":
    main()
