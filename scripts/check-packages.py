"""Check both developer packages after npm run build, then write dist/SHA256SUMS."""

from hashlib import sha256
import json
import os
from pathlib import Path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"
NOTICES = {"LICENSE", "vendor/ACORN-LICENSE", "vendor/PRIMER-LICENSES.txt",
           "vendor/EDITOR-LICENSES.txt"}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def check_package(folder, filename, version):
    path = DIST / filename
    tree = DIST / folder
    expected = {p.relative_to(tree).as_posix() for p in tree.rglob("*") if p.is_file()}
    with ZipFile(path) as archive:
        entries = archive.namelist()
        if len(entries) != len(expected) or set(entries) != expected:
            raise ValueError(f"{filename} has missing, duplicate or unexpected entries")
        for name in entries:
            if archive.read(name) != (tree / name).read_bytes():
                raise ValueError(f"{filename} does not match {folder}/{name}")
        for name in NOTICES:
            if not archive.read(name).strip():
                raise ValueError(f"{filename} is missing license text for {name}")
        if archive.read("LICENSE") != (ROOT / "LICENSE").read_bytes():
            raise ValueError("Project license mismatch")
        manifest = json.loads(archive.read("manifest.json"))
        if manifest["version"] != version or manifest["manifest_version"] != 3:
            raise ValueError(f"Invalid version in {filename}")
        if folder == "firefox":
            if "key" in manifest or "nativeMessaging" not in manifest["permissions"]:
                raise ValueError("Invalid Firefox manifest")
        elif "key" not in manifest or "service_worker" not in manifest["background"]:
            raise ValueError("Invalid Chrome manifest")
    print(f"Verified {filename} ({len(expected)} files, v{version})")
    return f"{sha256(path.read_bytes()).hexdigest()}  {filename}\n"


def main():
    version = read_json(ROOT / "package.json")["version"]
    lock = read_json(ROOT / "package-lock.json")
    if version != lock["version"] or version != lock["packages"][""]["version"]:
        raise ValueError("Package and lockfile versions differ")
    if os.getenv("GITHUB_REF_TYPE") == "tag" and os.getenv("GITHUB_REF_NAME") != f"v{version}":
        raise ValueError(f"Expected tag v{version}")
    sums = check_package("extension", "scriptmcp-extension.zip", version)
    sums += check_package("firefox", "scriptmcp-firefox.xpi", version)
    (DIST / "SHA256SUMS").write_bytes(sums.encode("ascii"))


if __name__ == "__main__":
    main()
