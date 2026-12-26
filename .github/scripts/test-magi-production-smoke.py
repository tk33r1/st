"""本番観測器の否定検査。ADB・ネットワーク・AI送信は使わない。"""
from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import runpy
import sys
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET
import zipfile
scripts = Path(__file__).resolve().parents[2] / 'magi-app/scripts'
sys.path.insert(0, str(scripts))
from production_smoke_state import SmokeObservation


def rows(*, text='', send='Send', question='', reply='', temporary=False, mode_label=None,
         checked=None, label=None, checkable=True, instructions=None, title=None, personas=()):
    root = ET.Element('hierarchy')
    if instructions is not None:
        ET.SubElement(root, 'node', {'resource-id': 'personal-instructions', 'text': instructions})
    if checked is not None:
        ET.SubElement(root, 'node', {'resource-id': 'personal-enabled', 'checked': str(checked).lower(), 'checkable': str(checkable).lower()})
    if label is not None:
        ET.SubElement(root, 'node', {'resource-id': 'personal-enabled-label', 'text': label})
    if title is not None:
        ET.SubElement(root, 'node', {'resource-id': 'bar-title', 'text': title})
    if mode_label is None:
        mode_label = 'Return to normal chat' if temporary else 'Temporary chat'
    ET.SubElement(root, 'node', {'resource-id': 'btn-temporary-agent', 'checked': str(temporary).lower(),
                                'content-desc': mode_label})
    ET.SubElement(root, 'node', {'resource-id': 'agent-input', 'text': text})
    ET.SubElement(root, 'node', {'resource-id': 'agent-send', 'content-desc': send})
    log = ET.SubElement(root, 'node', {'resource-id': 'agent-log'})
    if question:
        ET.SubElement(log, 'node', {'text': question})
    for text in personas:
        ET.SubElement(log, 'node', {'text': text})
    if reply:
        ET.SubElement(log, 'node', {'text': '✦ Shinya Takeda'})
        ET.SubElement(log, 'node', {'text': '3秒考えました' if send == '送信' else 'Thought for 3s'})
        ET.SubElement(log, 'node', {'text': reply})
    return list(root.iter('node'))


class ReleaseCheckTest(unittest.TestCase):
    def execute(self, script, args, command):
        with patch.object(sys, 'argv', [script, *args]), patch.object(subprocess, 'check_output', command), redirect_stdout(StringIO()):
            runpy.run_path(str(scripts / script), run_name='__main__')

    def test_wrong_installed_apk_stops_before_reading_screen(self):
        def command(argv, **kwargs):
            if argv[0] == 'node':
                return b'{}'
            if argv[3:6] == ['shell', 'pm', 'path']:
                return b'package:/data/app/example/base.apk'
            if argv[3:5] == ['exec-out', 'cat']:
                return b'other apk'
            self.fail(argv)

        with TemporaryDirectory() as tmp:
            apk, report = Path(tmp, 'release.apk'), Path(tmp, 'result.json')
            apk.write_bytes(b'release')
            with self.assertRaisesRegex(ValueError, '最終APKと実機が異なる'):
                self.execute('record-production-smoke.py', ['--adb', 'unused', '--device', 'unused',
                             '--apk', str(apk), '--report', str(report)], command)
            result = json.loads(report.read_text(encoding='utf-8'))
            self.assertFalse(result['pass'])
            self.assertNotIn('installedApkVerified', result)

    def test_apk_checks_signature_version_and_packaged_bytes(self):
        # Git・Android SDKの出力だけを模擬し、照合とZIPの読み込みは配布時と同じ処理を通す。
        files = [b'page', b'versionName "7.2"\nversionCode 720', b'minSdkVersion = 24\ncompileSdkVersion = 37\ntargetSdkVersion = 37',
                 b'{"version":"7.2.0"}']
        def command(argv, **kwargs):
            if argv[:2] == ['git', 'rev-parse']:
                return b'a' * 40
            if argv[:2] == ['git', 'ls-tree']:
                return b'magi-app/www/index.html\0'
            if argv[:2] == ['git', 'cat-file']:
                return b''.join(b'blob %d\0' % len(f) + f + b'\0' for f in files)
            if argv[1:3] == ['dump', 'badging']:
                return f"package: name='st.tk.magi' versionName='7.2' versionCode='{code}'\nsdkVersion:'24'\ntargetSdkVersion:'37'".encode()
            if argv[1] == '-jar':
                cert = reference if argv[-1].endswith('old.apk') else 'aa'
                return ('Verified using v1 scheme (JAR): true\nVerified using v2 scheme (APK): true\n'
                        'Number of signers: 1\nSigner #1 certificate SHA-256 digest: ' + cert).encode()
            self.fail(argv)

        with TemporaryDirectory() as tmp:
            apk, report = Path(tmp, 'release.apk'), Path(tmp, 'result.json')
            args = ['--apk', str(apk), '--report', str(report), '--build-tools', tmp, '--commit', 'HEAD', '--reference', 'old.apk']
            for code, reference, content, error in [(721, 'aa', b'page', 'versionCode'), (720, 'bb', b'page', '署名不一致'),
                                                     (720, 'aa', b'other', '同梱バイト列'), (720, 'aa', b'page', None)]:
                with zipfile.ZipFile(apk, 'w') as archive:
                    archive.writestr('assets/public/index.html', content)
                if error:
                    with self.assertRaisesRegex(ValueError, error):
                        self.execute('verify-apk.py', args, command)
                    self.assertFalse(report.exists())
                else:
                    self.execute('verify-apk.py', args, command)
                    self.assertTrue(json.loads(report.read_text(encoding='utf-8'))['pass'])


class ObservationTest(unittest.TestCase):
    def test_command_entrypoint(self):
        script = Path(__file__).resolve().parents[2] / 'magi-app/scripts/record-production-smoke.py'
        result = subprocess.run([sys.executable, '-X', 'utf8', str(script), '--help'], capture_output=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('--apk', result.stdout)
        self.assertIn('--marker', result.stdout)

    def test_invalid_guard_nonce_is_rejected_before_adb(self):
        script = Path(__file__).resolve().parents[2] / 'magi-app/scripts/record-production-smoke.py'
        result = subprocess.run([sys.executable, '-X', 'utf8', str(script), '--adb', 'unavailable', '--device', 'unused',
                                 '--apk', 'unused', '--report', 'unused', '--marker', 'not-a-release-nonce'], capture_output=True, encoding='utf-8')
        self.assertEqual(result.returncode, 2)
        self.assertIn('--marker must be a release guard nonce', result.stderr)

    def ready(self):
        o = SmokeObservation('UNIQUE')
        o.observe(rows(checked=True))
        o.observe(rows())
        o.observe(rows(checked=True))
        return o

    def test_new_completed_answer(self):
        for mode, busy, idle in [('Temporary chat', 'Stop', 'Send'), ('一時チャット', 'すぐに全部表示', '送信')]:
            o = self.ready()
            self.assertFalse(o.observe(rows(text=o.question, mode_label=mode, send=idle)))
            self.assertFalse(o.observe(rows(question=o.question, mode_label=mode, send=busy)))
            self.assertTrue(o.observe(rows(question=o.question, reply=o.marker, mode_label=mode, send=idle)))

    def test_edited_input_invalidates_preparation(self):
        for edited in [None, '', 'UNIQUE', 'another question']:
            o = self.ready()
            o.observe(rows(text=o.question))
            if edited is not None:
                o.observe(rows(text=edited))
            # 編集中の画面を観測できなくても、利用者が送った印だけを回答扱いしない。
            o.observe(rows(question=o.marker, send='Stop'))
            self.assertFalse(o.observe(rows(question=o.marker)))
            self.assertFalse(o.observe(rows(question=o.question, reply=o.marker)))
        o = self.ready()
        o.observe(rows(text=o.question))
        o.observe(rows(text='another question'))
        o.observe(rows(question=o.question, send='Stop'))
        self.assertFalse(o.observe(rows(question=o.question, reply=o.marker)))

    def test_requires_one_question_then_reply_heading_then_marker(self):
        for texts in [['UNIQUE'], ['Q', 'UNIQUE'], ['Q', 'UNIQUE', '✦ Shinya Takeda'],
                      ['Q', '✦ Shinya Takeda', 'another answer', 'UNIQUE'],
                      ['✦ Shinya Takeda', 'Q', 'UNIQUE'], ['Q', '✦ Shinya Takeda', 'UNIQUE', 'UNIQUE'],
                      ['Q', '✦ Shinya Takeda', 'UNIQUE', 'Q']]:
            o = self.ready()
            o.observe(rows(text=o.question))
            o.observe(rows(question=o.question, send='Stop'))
            screen = rows()
            log = next(n for n in screen if n.get('resource-id') == 'agent-log')
            for text in texts:
                ET.SubElement(log, 'node', {'text': o.question if text == 'Q' else text})
            self.assertFalse(o.observe(screen), texts)

    def test_temporary_or_unknown_label_cancels_normal_observation(self):
        for label in ['Return to normal chat', '通常チャットに戻る', '']:
            o = self.ready()
            o.observe(rows(text=o.question))
            o.observe(rows(question=o.question, send='Stop', mode_label=label))
            self.assertFalse(o.observe(rows(question=o.question, reply=o.marker)))

    def test_unnamed_button_uses_screen_title(self):
        # S25 の WebView 159：ボタンの名前が空で、checked も常に false
        def screen(title, **kwargs):
            return rows(mode_label='', title=title, **kwargs)
        for titles in [('MAGI', 'MAGI', 'MAGI'), ('MAGI', 'MAGI', 'Marker check')]:
            o = self.ready()
            o.observe(screen(titles[0], text=o.question))
            o.observe(screen(titles[1], question=o.question, send='停止'))
            self.assertTrue(o.observe(screen(titles[2], question=o.question, reply=o.marker, send='送信')))
        for title in ['一時チャット', 'Temporary chat', '', None]:
            o = self.ready()
            o.observe(screen(title, text=o.question))
            o.observe(screen(title, question=o.question, send='停止'))
            self.assertFalse(o.observe(screen(title, question=o.question, reply=o.marker, send='送信')), title)
            # 途中で一時チャットへ移った・題を読めなくなったときも、準備をやり直す
            o = self.ready()
            o.observe(screen('MAGI', text=o.question))
            o.observe(screen(title, question=o.question, send='停止'))
            self.assertFalse(o.observe(screen('MAGI', question=o.question, reply=o.marker, send='送信')), title)

    def test_named_temporary_button_wins_over_screen_title(self):
        o = self.ready()
        o.observe(rows(text=o.question, mode_label='通常チャットに戻る', title='MAGI'))
        o.observe(rows(question=o.question, send='Stop', mode_label='通常チャットに戻る', title='MAGI'))
        self.assertFalse(o.observe(rows(question=o.question, reply=o.marker, mode_label='通常チャットに戻る', title='MAGI')))

    def test_marker_in_persona_cards_is_neither_success_nor_failure(self):
        cards = ['MELCHIOR·1', 'UNIQUE', 'BALTHASAR·2', 'UNIQUE', 'CASPER·3', 'opinion']
        for reply, expected in [('UNIQUE', True), ('another answer', False), ('', False)]:
            o = self.ready()
            o.observe(rows(text=o.question))
            o.observe(rows(question=o.question, personas=cards, send='Stop'))
            self.assertEqual(o.observe(rows(question=o.question, personas=cards, reply=reply)), expected, reply)

    def test_previous_answer_is_not_success(self):
        o = self.ready()
        self.assertFalse(o.observe(rows(reply=o.marker)))
        for existing in [dict(reply=o.marker), dict(question=o.question), dict(reply='previous')]:
            with self.assertRaisesRegex(ValueError, '送信前から質問または回答がある'):
                o.observe(rows(text=o.question, **existing))

    def test_requires_sending(self):
        o = self.ready()
        o.observe(rows(text=o.question))
        self.assertFalse(o.observe(rows(question=o.question, reply=o.marker)))

    def test_temporary_is_not_normal(self):
        o = self.ready()
        o.observe(rows(text=o.question, temporary=True))
        o.observe(rows(question=o.question, send='Stop', temporary=True))
        self.assertFalse(o.observe(rows(question=o.question, reply=o.marker, temporary=True)))

    def test_personalization_off_is_not_on(self):
        o = SmokeObservation('UNIQUE')
        o.observe(rows(text=o.question, checked=False))
        o.observe(rows(question=o.question, send='Stop', checked=False))
        self.assertFalse(o.observe(rows(question=o.question, reply=o.marker, checked=False)))

    def test_question_does_not_count_as_answer(self):
        o = self.ready()
        o.observe(rows(text=o.question))
        o.observe(rows(question=o.question, send='Stop'))
        self.assertFalse(o.observe(rows(question=o.question, reply=o.question)))

    def test_unsaved_toggle_does_not_count(self):
        o = SmokeObservation('UNIQUE')
        o.observe(rows(checked=True))
        o.observe(rows())
        self.assertFalse(o.settings_on)
        o.observe(rows(checked=False))
        o.observe(rows(text=o.question))
        o.observe(rows(question=o.question, send='Stop'))
        self.assertFalse(o.observe(rows(question=o.question, reply=o.marker)))

    def test_webview_explicit_label_requires_saved_and_reopened_on(self):
        for label in ['Personalization: on', 'パーソナライズ: オン']:
            o = SmokeObservation('UNIQUE')
            o.observe(rows(checked=False, checkable=False, label=label))
            self.assertFalse(o.settings_on)
            o.observe(rows())
            o.observe(rows(checked=False, checkable=False, label=label))
            self.assertTrue(o.settings_on)
            o.observe(rows(text=o.question)); o.observe(rows(question=o.question, send='Stop'))
            self.assertTrue(o.observe(rows(question=o.question, reply=o.marker)))

    def test_off_missing_or_conflicting_labels_do_not_count(self):
        for label, checkable in [('Personalization: off', False), ('パーソナライズ: オフ', False), (None, False), ('Personalization: on', True)]:
            o = SmokeObservation('UNIQUE')
            o.observe(rows(checked=False, checkable=checkable, label=label)); o.observe(rows())
            o.observe(rows(checked=False, checkable=checkable, label=label))
            self.assertFalse(o.settings_on)


    def test_instructions_without_switch_require_save_and_reopen(self):
        o = SmokeObservation('UNIQUE')
        o.observe(rows(instructions='短く')); self.assertFalse(o.settings_on)
        o.observe(rows())
        o.observe(rows(instructions='短く')); self.assertTrue(o.settings_on)
        o.observe(rows(text=o.question)); o.observe(rows(question=o.question, send='Stop'))
        self.assertTrue(o.observe(rows(question=o.question, reply=o.marker)))
        for empty in ['', '  ', 'How would you like MAGI to respond?', '例：簡潔に、結論から回答']:
            o = SmokeObservation('UNIQUE')
            o.observe(rows(instructions=empty)); o.observe(rows()); o.observe(rows(instructions=empty))
            self.assertFalse(o.settings_on, empty)


if __name__ == '__main__':
    unittest.main()
