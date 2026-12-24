"""配布前にAndroid版・署名・Git正本の全wwwファイルを照合する。鍵は読まない。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import zipfile

parser = argparse.ArgumentParser()
parser.add_argument('--apk', required=True)
parser.add_argument('--reference', required=True, help='署名を引き継ぐ旧配布APK')
source = parser.add_mutually_exclusive_group(required=True)
source.add_argument('--commit', help='公開用: Gitコミットの出荷物と照合')
source.add_argument('--working-tree', action='store_true', help='試作用: 未コミットの作業ファイルと照合（公開の検証には使わない）')
parser.add_argument('--build-tools', required=True)
parser.add_argument('--report', required=True)
args = parser.parse_args()
root = Path(__file__).resolve().parents[2]
tools = Path(args.build_tools)
java = str(Path(os.environ['JAVA_HOME']) / 'bin' / ('java.exe' if os.name == 'nt' else 'java')) if os.environ.get('JAVA_HOME') else shutil.which('java')

def run(command):
    return subprocess.check_output(command, cwd=root, stderr=subprocess.STDOUT)

def git(*parts):
    return run(['git', *parts])

def require(condition, message):
    # 最適化実行時も配布条件を必ず検査する。
    if not condition:
        raise ValueError(message)

def certificate(apk, require_schemes=False):
    command = [java, '-jar', str(tools / 'lib' / 'apksigner.jar'), 'verify', '--verbose', '--print-certs']
    # minSdk 24以上だとapksignerはv1の検証を省く。旧端末の検証基準も指定し、両署名を実際に調べる。
    if require_schemes:
        command += ['--min-sdk-version', '22']
    text = run(command + [str(Path(apk).resolve())]).decode('utf-8')
    if require_schemes:
        for scheme in ['v1', 'v2']:
            require(re.search(r'Verified using ' + scheme + r' scheme .*: true', text), scheme + '署名を確認できない')
    require(re.search(r'^Number of signers: 1\s*$', text, re.MULTILINE), '署名者が1人ではない')
    return re.search(r'Signer #1 certificate SHA-256 digest: ([a-f0-9]+)', text).group(1)

commit = git('rev-parse', args.commit or 'HEAD').decode().strip()
files = (git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'magi-app/www/') if args.working_tree
         else git('ls-tree', '-r', '-z', '--name-only', commit, '--', 'magi-app/www/')).decode().rstrip('\0').split('\0')
require(files[0], '照合対象のwwwファイルがない')

def committed_files(paths):
    # APKの全同梱物をバイナリのまま1回で取り出す。
    query = ''.join(commit + ':' + path + '\0' for path in paths).encode()
    data = subprocess.check_output(['git', 'cat-file', '--batch=%(objecttype) %(objectsize)', '-Z'], cwd=root, input=query)
    sources = {}
    offset = 0
    for path in paths:
        end = data.index(b'\0', offset)
        header = re.fullmatch(rb'blob (\d+)', data[offset:end])
        require(header, 'Gitから取得できない: ' + path)
        offset = end + 1 + int(header[1])
        require(data[offset:offset + 1] == b'\0', 'Gitの応答が不完全: ' + path)
        sources[path] = data[end + 1:offset]
        offset += 1
    require(offset == len(data), 'Gitの応答に余分なデータがある')
    return sources

sources = {} if args.working_tree else committed_files(files + [
    'magi-app/android/app/build.gradle', 'magi-app/android/variables.gradle', 'magi-app/package.json'])
def source_bytes(file):
    return (root / file).read_bytes() if args.working_tree else sources[file]

def release_version(display):
    # 画面の版（X.Y・X.Y.Z・旧表記のX.YZ。Zは1〜9）から、npm版とversionCode（X×100＋Y×10＋Z）を決める。
    # X.YZとX.Y.Zはnpm版が同じなので、npm版からは画面の版を決めない（.github/scripts/magi-version.mjs と同じ規則）。
    import re
    match = re.fullmatch(r'(\d{1,2})\.(\d)(?:([1-9])|\.([1-9]))?', display)
    if not match:
        raise ValueError('invalid_magi_version')
    major, minor = match.group(1), match.group(2)
    patch = match.group(3) or match.group(4) or '0'
    return major + '.' + minor + '.' + patch, int(major) * 100 + int(minor) * 10 + int(patch)

gradle = source_bytes('magi-app/android/app/build.gradle').decode('utf-8')
version = re.search(r'versionName\s+"([^"]+)"', gradle).group(1)
package_version, version_code = release_version(version)
require(json.loads(source_bytes('magi-app/package.json'))['version'] == package_version, 'package.jsonの版が画面の版と一致しない')
require(int(re.search(r'versionCode\s+(\d+)', gradle).group(1)) == version_code, 'APK作成時のversionCodeが採番規則と一致しない')
aapt = tools / ('aapt.exe' if os.name == 'nt' else 'aapt')
metadata = run([str(aapt), 'dump', 'badging', str(Path(args.apk).resolve())]).decode('utf-8')
require("package: name='st.tk.magi'" in metadata, '配布用のパッケージ名が一致しない')
require("versionName='" + version + "'" in metadata, 'APKのversionNameが一致しない')
require("versionCode='" + str(version_code) + "'" in metadata, 'APKのversionCodeが一致しない')
variables = source_bytes('magi-app/android/variables.gradle').decode('utf-8')
min_sdk = int(re.search(r'minSdkVersion\s*=\s*(\d+)', variables).group(1))
# AGP 9 は app/build.gradle に targetSdk が無いと compileSdk を使う（Capacitor 9 の移行で外した）。
# variables.gradle の targetSdkVersion は APK に効かないので、compileSdk とそろっていることだけ確かめる。
target_sdk = int(re.search(r'compileSdkVersion\s*=\s*(\d+)', variables).group(1))
require(int(re.search(r'targetSdkVersion\s*=\s*(\d+)', variables).group(1)) == target_sdk,
        'variables.gradle の targetSdkVersion と compileSdkVersion がずれている')
require("sdkVersion:'" + str(min_sdk) + "'" in metadata, 'APKのminSdkが一致しない')
require("targetSdkVersion:'" + str(target_sdk) + "'" in metadata, 'APKのtargetSdkが一致しない')
cert = certificate(args.apk, True)
require(cert == certificate(args.reference), '旧配布APKとの署名不一致')
checked = {}
with zipfile.ZipFile(args.apk) as archive:
    names = set(archive.namelist())
    packaged = {'assets/public/' + file.removeprefix('magi-app/www/'): file for file in files}
    for path, file in packaged.items():
        expected = source_bytes(file)
        require(path in names, '同梱欠落: ' + file)
        actual = archive.read(path)
        require(actual == expected, 'Git正本と同梱バイト列の不一致: ' + file)
        checked[file] = hashlib.sha256(actual).hexdigest()
    extras = sorted(path for path in names if path.startswith('assets/public/') and not path.endswith('/') and path not in packaged)
    require(all(path in ['assets/public/capacitor.js', 'assets/public/capacitor.plugins.json', 'assets/public/cordova.js', 'assets/public/cordova_plugins.js'] for path in extras), '未許可の同梱ファイル: ' + str(extras))
report = {'pass': True, 'commit': commit, 'versionName': version, 'versionCode': version_code, 'apkSha256': hashlib.sha256(Path(args.apk).read_bytes()).hexdigest(), 'certificateSha256': cert, 'v1': True, 'v2': True, 'wwwFiles': checked, 'runtimeExtras': extras}
report['source'] = 'working-tree' if args.working_tree else 'commit'
report['minSdk'] = min_sdk
report['targetSdk'] = target_sdk
out = Path(args.report)
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
print(json.dumps({key: value for key, value in report.items() if key != 'wwwFiles'}))
