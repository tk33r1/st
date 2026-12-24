#!/usr/bin/env python3
"""週次のAIモデルの見張り（ai_models.py の update・report）を、外部へ送らずに試す。

公式ドキュメントを一覧にする会社（Fish Audio・TypeSafe）の判定と、通知の本文の並びを確かめる。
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


def jev(version):
    return f'jev-{version}'


def jev_shown(version):
    return f'Jev {version}'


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


class TypeSafeWatch(unittest.TestCase):
    def setUp(self):
        self.saved = (m.PROVIDERS, m.load_registry, m.REGISTRY_PATH, m.fetch_doc_models)
        ts = dict(m.PROVIDERS['typesafe'])
        ts['smoke'] = lambda url, key, model: '試験'
        m.PROVIDERS = {'typesafe': ts}
        self.registry = {'typesafe': {'jev': {'id': jev('1.14.0'), 'display_name': jev_shown('1.14.0')}}}
        m.load_registry = lambda: json.loads(json.dumps(self.registry))
        self.tmp = tempfile.TemporaryDirectory()
        m.REGISTRY_PATH = Path(self.tmp.name) / 'ai-models.json'
        self.summary = Path(self.tmp.name) / 'update.json'

    def tearDown(self):
        m.PROVIDERS, m.load_registry, m.REGISTRY_PATH, m.fetch_doc_models = self.saved
        self.tmp.cleanup()

    def run_update(self, doc_text, key=''):
        m.fetch_doc_models = lambda provider, cfg: m.parse_doc_models(provider, cfg, doc_text)
        env = m.os.environ
        old = env.pop('TYPESAFE_API_KEY', None)
        if key:
            env['TYPESAFE_API_KEY'] = key
        try:
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    m.update_registry(self.summary)
                raised = None
            except RuntimeError as e:
                raised = str(e)
        finally:
            env.pop('TYPESAFE_API_KEY', None)
            if old is not None:
                env['TYPESAFE_API_KEY'] = old
        return raised, json.loads(self.summary.read_text(encoding='utf-8'))

    def test_parses_only_current_models_table_and_ignores_other_sections(self):
        doc = '\n'.join([
            '# Models',
            '## Current models',
            f'Note about `{jev("9.99.0")}` in prose outside table.',
            '| | Jev 1.16 | Jev 1.14 |',
            '| :- | :- | :- |',
            f'| Model ID | `{jev("1.16.0")}` | `{jev("1.14.0")}` |',
            '## Aliases',
            '| Alias | Points to |',
            '| :- | :- |',
            f'| `{jev("preview")}` | `{jev("2.0.0")}` |',
            '## Deprecated models',
            '| Model ID | Status |',
            '| :- | :- |',
            f'| `{jev("1.12.0")}` | Retired |',
        ])
        parsed = m.parse_doc_models('typesafe', m.PROVIDERS['typesafe'], doc)
        self.assertEqual(set(parsed), {jev('1.16.0'), jev('1.14.0')})

    def test_parses_vertical_table_layout(self):
        doc = '\n'.join([
            '## Current models',
            '| Model | Model ID | Price |',
            '| :- | :- | :- |',
            f'| Jev 1.16 | `{jev("1.16.0")}` | $0.042 |',
            f'| Jev 1.14 | `{jev("1.14.0")}` | $0.042 |',
        ])
        parsed = m.parse_doc_models('typesafe', m.PROVIDERS['typesafe'], doc)
        self.assertEqual(set(parsed), {jev('1.16.0'), jev('1.14.0')})

    def test_missing_section_or_table_fails_loudly(self):
        for bad in ['# Models\nNo section', '## Current models\nNo table here']:
            with self.subTest(bad=bad), self.assertRaises(m.DocFormatError):
                m.parse_doc_models('typesafe', m.PROVIDERS['typesafe'], bad)

    def test_fenced_code_and_escaped_pipes_do_not_break_parsing(self):
        doc = '\n'.join([
            '# Models',
            '## Current models',
            '```markdown',
            '## Fake heading inside fence',
            '| Model ID |',
            '| :- |',
            f'| `{jev("9.99.0")}` |',
            '```',
            '| Model | Model ID | Price |',
            '| :- | :- | :- |',
            rf'| Jev 1.16 \| LTSafe | `{jev("1.16.0")}` | $0.042 |',
            '# Appendix',
            '| Model ID |',
            '| :- |',
            f'| `{jev("8.88.0")}` |',
        ])
        parsed = m.parse_doc_models('typesafe', m.PROVIDERS['typesafe'], doc)
        self.assertEqual(set(parsed), {jev('1.16.0')})

    def test_latest_jev_has_no_changes_or_problems(self):
        self.registry['typesafe']['jev'] = {'id': jev('1.16.0'), 'display_name': jev_shown('1.16.0')}
        doc = '\n'.join([
            '## Current models',
            '| | Jev 1.16 | Jev 1.14 |',
            '| :- | :- | :- |',
            f'| Model ID | `{jev("1.16.0")}` | `{jev("1.14.0")}` |',
        ])
        raised, summary = self.run_update(doc, key='k')
        self.assertIsNone(raised)
        self.assertEqual(summary['changes'], [])
        self.assertEqual(summary['problems'], [])
        self.assertEqual(summary['workers'], [])
        self.assertFalse(m.REGISTRY_PATH.exists())

    def test_doc_format_change_requires_action_not_watch(self):
        raised, summary = self.run_update('# Models\n## Renamed section\n', key='k')
        self.assertIsNotNone(raised)
        self.assertEqual([p['kind'] for p in summary['problems']], ['parse'])
        todo, watch, _, _ = m.classify(summary, {'failures': [], 'skipped': []})
        self.assertEqual(len(todo), 1)
        self.assertEqual(watch, [])

    def test_newer_jev_updates_registry_and_schedules_both_workers(self):
        doc = '\n'.join([
            '## Current models',
            '| | Jev 1.16 | Jev 1.14 |',
            '| :- | :- | :- |',
            f'| Model ID | `{jev("1.16.0")}` | `{jev("1.14.0")}` |',
        ])
        raised, summary = self.run_update(doc, key='k')
        self.assertIsNone(raised)
        self.assertEqual(summary['changes'], [{'label': 'typesafe.jev', 'kind': 'model',
                                               'before': jev('1.14.0'), 'after': jev('1.16.0')}])
        self.assertEqual(summary['workers'], ['dj-request', 'magi2'])
        written = json.loads(m.REGISTRY_PATH.read_text(encoding='utf-8'))['typesafe']['jev']
        self.assertEqual(written, {'id': jev('1.16.0'), 'display_name': jev_shown('1.16.0')})

    def test_missing_current_model_reports_seen_models(self):
        doc = '\n'.join([
            '## Current models',
            '| | Jev 1.16 |',
            '| :- | :- |',
            f'| Model ID | `{jev("1.16.0")}` |',
        ])
        raised, summary = self.run_update(doc, key='')
        self.assertIn(jev('1.16.0'), raised)
        self.assertEqual([p['kind'] for p in summary['problems']], ['missing', 'nokey'])
        self.assertFalse(m.REGISTRY_PATH.exists())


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
                                 '## 様子見でよいもの（対応不要。来週もう一度確かめる）', '## 自動で済んだこと（対応不要）'])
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


class WorkersAndRetry(unittest.TestCase):
    def test_workers_follow_the_code(self):
        # games と dj-request も Haiku を読む（2026-12-16 まで Anthropic の変更で magi2 しか公開していなかった）
        self.assertEqual(m.workers_using('anthropic'), ['dj-request', 'games', 'magi2'])
        self.assertEqual(m.workers_using('openai'), ['dj-request', 'games', 'magi2'])
        self.assertEqual(m.workers_using('deepseek'), ['magi2'])
        self.assertEqual(m.workers_using('typesafe'), ['dj-request', 'magi2'])
        self.assertEqual(m.workers_using('fishaudio'), ['magi2'])

    def smoke(self, outcomes):
        calls = []
        def run(url, key, model):
            calls.append(model)
            outcome = outcomes[len(calls) - 1]
            if isinstance(outcome, Exception):
                raise outcome
            return outcome
        return {'chat_url': 'mock', 'smoke': run}, calls

    def test_content_failure_is_retried_once(self):
        pconf, calls = self.smoke([RuntimeError('照合が不合格'), 'ok'])
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(m.run_smoke(pconf, 'k', 'model-x'), ('ok', '照合が不合格'))
        self.assertEqual(len(calls), 2)

    def test_two_content_failures_fail(self):
        pconf, calls = self.smoke([RuntimeError('照合が不合格'), RuntimeError('照合が不合格')])
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaisesRegex(RuntimeError, '2回とも不合格'):
            m.run_smoke(pconf, 'k', 'model-x')
        self.assertEqual(len(calls), 2)

    def test_outage_is_not_retried_again(self):
        # 混雑・障害は post_json が再試行済み
        pconf, calls = self.smoke([RuntimeError('HTTP 503: busy'), 'ok'])
        with self.assertRaisesRegex(RuntimeError, 'HTTP 503'):
            m.run_smoke(pconf, 'k', 'model-x')
        self.assertEqual(len(calls), 1)


class Classify(unittest.TestCase):
    def test_watch_only_does_not_notify(self):
        update = {'changes': [], 'workers': [], 'problems': [{'kind': 'list', 'label': 'openai', 'text': 'openai: モデル一覧が HTTP 503: x'}]}
        smoke = {'failures': [{'label': 'deepseek.flash', 'model': 'm', 'name': 'M', 'error': 'HTTP 503: busy'}], 'skipped': [],
                 'retried': [{'label': 'anthropic.haiku', 'model': 'm2', 'name': 'M2', 'error': '照合が不合格'}]}
        todo, watch, done, fine = m.classify(update, smoke)
        self.assertEqual(todo, [])
        self.assertEqual(len(watch), 2)
        self.assertTrue(any('やり直しで合格' in line for line in fine))

    def test_candidate_failure_needs_action(self):
        update = {'changes': [], 'workers': [], 'problems': [{'kind': 'candidate', 'label': 'openai.luna', 'text': 'openai.luna: 更新候補 x がスモークテストに失敗: 2回とも不合格: y'}]}
        todo, watch, _, _ = m.classify(update, {'failures': [], 'skipped': []})
        self.assertEqual(len(todo), 1)
        self.assertEqual(watch, [])


class DeployNotice(unittest.TestCase):
    def test_each_reason_is_explained(self):
        held = [{'worker': 'magi2', 'reason': 'pending', 'files': ['data/magi-versions.json']},
                {'worker': 'games', 'reason': 'unknown', 'files': []}]
        text = m.build_deploy_notice(held, ['dj-request'], True, 'abc', 'https://example.invalid/run')
        self.assertIn('**結論: 確認が必要です。', text)
        self.assertNotIn('前のモデルのまま', text)
        self.assertIn('前のモデルのまま', m.build_deploy_notice(held, [], False, 'abc', 'https://example.invalid/run'))
        self.assertIn('`data/magi-versions.json`', text)
        self.assertIn('公開したコミットを読めなかった', text)
        self.assertIn('dj-request の公開が途中で止まった', text)
        self.assertIn('production_changed', text)
        self.assertIn('どの Worker も公開していない', text)
        self.assertNotIn('Issue', text)


if __name__ == '__main__':
    unittest.main()
