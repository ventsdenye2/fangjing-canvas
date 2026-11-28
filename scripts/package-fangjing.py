"""Build the downloadable source + prebuilt dashboard archive from a clean commit."""
import argparse
from pathlib import Path
import subprocess
from zipfile import ZIP_DEFLATED, ZipFile

parser = argparse.ArgumentParser()
parser.add_argument("output", type=Path)
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
dist = root / "web" / "dist"
if not (dist / "index.html").is_file() or not (dist / "director-desk" / "index.html").is_file():
    raise SystemExit("Build director-desk and web first")
out = args.output.resolve()
out.parent.mkdir(parents=True, exist_ok=True)
subprocess.run(["git", "archive", "--format=zip", "--output", str(out), "HEAD"], cwd=root, check=True)
with ZipFile(out, "a", compression=ZIP_DEFLATED) as archive:
    for file in sorted(dist.rglob("*")):
        if file.is_file():
            archive.write(file, file.relative_to(root).as_posix())
with ZipFile(out) as archive:
    if archive.testzip():
        raise SystemExit("ZIP integrity check failed")
print(out)
