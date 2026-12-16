#!/usr/bin/env python3
"""週次のAIモデルの見張り（ai_models.py の update・report）を、外部へ送らずに試す。

料金表を一覧にする会社（Fish Audio）の判定と、通知の本文の並びを確かめる。
2026-12-14、料金表から作った一覧の中身が空の辞書だったため、載っているモデルを「一覧に無い」と取り違えた。
"""

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ai_models as m  # noqa: E402


# モデルIDの直書きの検査（ai_models.py check）に当たらないよう、試験の ID は組み立てて作る
def free(version):
    return f's{version}-pro-free'


def paid(version):
    return f's{version}-pro'


def shown(version):
    return f'Fish Audio S{version}-Pro Free'


class FishAudioWatch(unittest.TestCase):
    def setUp(self):
        self.saved = (m.PROVIDERS, m.load_registry, m.REGISTRY_PATH, m.fetch_doc_models)
        fish = dict(m.PROVIDERS['fishaudio'])
        fish['smoke'] = lambda url, key, model: '試験'
        m.PROVIDERS = {'fishaudio': fish}
        self.registry = {'fishaudio': {'tts': {'id': free('3'), 'display_name': shown('3')}}}
        m.load_registry = lambda: json.loads(json.dumps(self.registry))
        self.tmp = tempfile.TemporaryDirectory()
        m.REGISTRY_PATH = Path(self.tmp.name) / 'ai-models.json'
        self.summary = Path(self.tmp.name) / 'update.json'

    def tearDown(self):
        m.PROVIDERS, m.load_registry, m.REGISTRY_PATH, m.fetch_doc_models = self.saved
        self.tmp.cleanup()

    def run_update(self, ids, key=''):
        m.fetch_doc_models = lambda provider, pconf: {i: {} for i in ids}
        env = m.os.environ
        old = env.pop('FISH_AUDIO_API_KEY', None)
        if key:
            env['FISH_AUDIO_API_KEY'] = key
        try:
            try:
                with contextlib.redirect_stdout(io.StringIO()):  # 記録の表示は試験に要らない（Windows の cp932 でも落ちないように）
                    m.update_registry(self.summary)
                raised = None
            except RuntimeError as e:
                raised = str(e)
        finally:
            env.pop('FISH_AUDIO_API_KEY', None)
            if old is not None:
                env['FISH_AUDIO_API_KEY'] = old
        return raised, json.loads(self.summary.read_text(encoding='utf-8'))

    def test_listed_model_is_not_missing(self):
        raised, summary = self.run_update([paid('3'), free('3'), paid('2.1')])
        self.assertIsNone(raised)
        self.assertEqual(summary['problems'], [])
        self.assertEqual(summary['changes'], [])

    def test_missing_model_shows_what_the_table_had(self):
        raised, summary = self.run_update([paid('3'), free('2.1')])
        self.assertIn(free('2.1'), raised)
        self.assertEqual([p['kind'] for p in summary['problems']], ['missing'])

    def test_newer_free_model_without_key_is_not_applied(self):
        raised, summary = self.run_update([free('3'), free('4'), paid('4')])
        self.assertIn(free('4'), raised)
        self.assertEqual([p['kind'] for p in summary['problems']], ['nokey'])
        self.assertFalse(m.REGISTRY_PATH.exists())

    def test_newer_free_model_with_key_is_applied(self):
        raised, summary = self.run_update([free('3'), free('4'), paid('4')], key='k')
        self.assertIsNone(raised)
        self.assertEqual(summary['changes'], [{'label': 'fishaudio.tts', 'kind': 'model', 'before': free('3'), 'after': free('4')}])
        self.assertEqual(summary['workers'], ['magi2'])
        written = json.loads(m.REGISTRY_PATH.read_text(encoding='utf-8'))['fishaudio']['tts']
        self.assertEqual(written, {'id': free('4'), 'display_name': shown('4')})


class Report(unittest.TestCase):
    def test_order_and_wording(self):
        update = {'changes': [{'label': 'deepseek.flash', 'kind': 'display_name', 'before': 'A', 'after': 'B'}],
                  'workers': ['magi2'], 'problems': [{'kind': 'list', 'label': 'openai', 'text': 'openai: HTTP 503'}]}
        smoke = {'failures': [{'label': 'anthropic.haiku', 'model': 'haiku-test-model', 'name': 'Claude Haiku X',
                               'error': 'magi-search-config.mjs --validate-verifier-smoke anthropic が不合格'}],
                 'skipped': []}
        text = m.build_report(update, smoke, applied=True)
        heads = [line for line in text.splitlines() if line.startswith(('**結論', '## '))]
        self.assertEqual(heads, ['**結論: 対応が必要なものが 1 件あります（ほかに様子見 1 件）。**', '## やること',
                                 '## 様子見でよいもの（来週も続いたら対応）', '## 自動で済んだこと（対応不要）'])
        self.assertIn('Web 検索の答えを出典と照合する処理', text)
        # 本人に向けた文では「Issue」と言わない（2026-12-15）
        self.assertNotIn('Issue', text)

    def test_nothing_to_do(self):
        text = m.build_report({'changes': [], 'workers': [], 'problems': []}, {'failures': [], 'skipped': []})
        self.assertIn('**結論: 対応は不要です。**', text)

    def test_stopped_midway(self):
        text = m.build_report(None, None)
        self.assertIn('途中で止まった', text)
        self.assertNotIn('Issue', text)


if __name__ == '__main__':
    unittest.main()
