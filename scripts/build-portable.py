"""Build an allowlisted Windows ZIP without starting Node, Qoder, or tests."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import tempfile
import zipfile


def main():
    root = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runtime-dir', type=Path, default=root / 'runtime')
    args = parser.parse_args()
    runtime = args.runtime_dir.resolve()
    for name in ['node.exe', 'qoderclicn.exe', 'NODE-LICENSE.txt']:
        if not (runtime / name).is_file():
            parser.error(f'Missing runtime file: {runtime / name}')
    sdk = root / 'node_modules/@qodercn-ai/qodercn-agent-sdk/package.json'
    if not sdk.is_file():
        parser.error('Run npm ci --ignore-scripts before packaging.')
    dist = root / 'dist'
    dist.mkdir(exist_ok=True)
    archive = dist / 'QoderBridge-CN-SDK-SessionOptimized-Windows-x64.zip'
    with tempfile.TemporaryDirectory(prefix='qoder-build-', dir=dist) as temporary:
        temporary = Path(temporary).resolve()
        if temporary.parent != dist.resolve():
            raise RuntimeError('Build directory must remain inside dist.')
        stage = temporary / 'QoderBridge-SessionOptimized'
        stage.mkdir()
        for folder in ['clean', 'public', 'node_modules', 'test', 'test-support', 'licenses']:
            shutil.copytree(root / folder, stage / folder)
        for name in ['tool.cjs', 'QoderBridge.cmd', 'portable.test.cjs', 'package.json',
                     'package-lock.json', 'README.md', '使用说明.txt', 'LICENSE', 'NOTICE']:
            shutil.copy2(root / name, stage / name)
        (stage / 'runtime').mkdir()
        for name in ['node.exe', 'qoderclicn.exe', 'NODE-LICENSE.txt']:
            shutil.copy2(runtime / name, stage / 'runtime' / name)
        manifest = {
            'platform': 'Windows x64',
            'transport': 'qodercn-sdk-mcp',
            'version': json.loads((root / 'package.json').read_text(encoding='utf-8'))['version'],
            'qoderSdkCn': json.loads(sdk.read_text(encoding='utf-8'))['version'],
            'sourceSha256': {
                file.relative_to(stage).as_posix(): hashlib.sha256(file.read_bytes()).hexdigest()
                for file in sorted(stage.rglob('*'))
                if file.is_file() and file.relative_to(stage).parts[0] not in ['node_modules', 'runtime']
            },
            'runtimeSha256': {
                name: hashlib.file_digest((runtime / name).open('rb'), 'sha256').hexdigest()
                for name in ['node.exe', 'qoderclicn.exe']
            },
        }
        (stage / 'versions.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
        files = sorted(p for p in stage.rglob('*') if p.is_file())
        with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as output:
            for file in files:
                output.write(file, Path(stage.name) / file.relative_to(stage))
    print(json.dumps({'archive': str(archive), 'files': len(files),
                      'sizeMiB': round(archive.stat().st_size / 1024**2, 1)}, ensure_ascii=False))


if __name__ == '__main__':
    main()
