"""Build and verify both review1 archives, without installing or flashing."""
from hashlib import sha256
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
import json
import sys

ROOT = Path(__file__).resolve().parents[1]
MODULE = ROOT / 'ksu-module'
PLUGIN = ROOT / 'plugin'


def package(out, name, directory, files):
    content = {f: (directory / f).read_bytes() for f in files}
    if any(not raw or b'\x00' in raw for raw in content.values()):
        raise ValueError('Empty or non-text source file')
    out_file = out / name
    with ZipFile(out_file, 'x') as z:
        for f, raw in content.items():
            info = ZipInfo(f)
            info.create_system = 3
            info.external_attr = (0o100755 if f.endswith('.sh') else 0o100644) << 16
            z.writestr(info, raw, compress_type=ZIP_DEFLATED)
    with ZipFile(out_file) as z:
        if z.testzip() or z.namelist() != files or any(z.read(f) != raw for f, raw in content.items()):
            raise ValueError(f'Archive check failed: {name}')
    print(sha256(out_file.read_bytes()).hexdigest(), name, len(files), 'files')


if __name__ == '__main__':
    out = Path(sys.argv[1]).resolve()
    out.mkdir(parents=True, exist_ok=True)
    prop = dict(line.split('=', 1) for line in (MODULE / 'module.prop').read_text().splitlines() if '=' in line)
    plugin = json.loads((PLUGIN / 'local-root-bridge/package.json').read_text())
    if '--plugin-only' not in sys.argv[2:]:
        package(out, f"dsh-root-bridge-module-{prop['version']}-vc{prop['versionCode']}-review1.zip", MODULE, [
            'module.prop', 'customize.sh', 'service.sh', 'dsh-root.sh', 'uninstall.sh', 'README.md',
        ])
    package(out, f"dsh-root-bridge-plugin-{plugin['version']}-review1-countdown.zip", PLUGIN, [
        '安装说明.md', 'local-root-bridge/package.json', 'local-root-bridge/cordis.patch.yml',
        'local-root-bridge/lib/index.js', 'local-root-bridge/lib/queue.js',
        'local-root-bridge/lib/approval.js', 'local-root-bridge/lib/cli.js', 'rootctl/root-run.sh', 'skills/root-bridge/SKILL.md',
    ])
