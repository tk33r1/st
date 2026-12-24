#!/usr/bin/env python3
"""AIモデルの正本の検査、更新検知、APIスモークテスト。"""

import argparse
import base64
import json
import math
import os
import re
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path

from ai_model_registry import REGISTRY_PATH, REPO_ROOT, load_registry, model_id
from typesafe_alert import notify_http_error
from anthropic_api import CARD_OPTIONS, ENDPOINT as ANTHROPIC_ENDPOINT, message_payload, message_text, post_messages


# クォートの有無を問わず拾う（YAML の値はクォートなしで書けるため）。
MODEL_LITERAL_RE = re.compile(
    r'(?<![\w.-])(?:'
    r'gpt-[0-9][a-z0-9._-]*|o[1-9](?:-(?:mini|pro|preview)[a-z0-9._-]*)?|'
    r'deepseek-[a-z0-9._-]+|claude-[a-z0-9._-]+|gemini-[a-z0-9._-]+|'
    r'mistral-[a-z0-9._-]+|grok-[a-z0-9._-]+|command-r[a-z0-9._-]*|llama-[a-z0-9._-]+|jev-[a-z0-9._-]+|'
    r's[1-9](?:[.][0-9]+)?-pro(?:-free)?|drama-[0-9]+'
    r')(?![\w.-])',
    re.IGNORECASE,
)
ACTIVE_GLOBS = (
    '.github/**/*.py',
    '.github/**/*.js',
    '.github/**/*.sh',
    '.github/**/*.yml',
    '.github/**/*.yaml',
    'workers/**/*.js',
    'workers/**/*.toml',
    'magi-app/www/**/*.js',
    'magi-app/www/**/*.html',
)
# Wrangler のバンドルには正本から取り込んだモデルIDが含まれるので、検査対象から外す。
SKIP_DIRS = ('node_modules', 'vendor', 'android', 'ios', '.wrangler', '.search-reading-env')

JSON_MESSAGES = [
    {'role': 'system', 'content': 'Return only a JSON object.'},
    {'role': 'user', 'content': 'Return exactly {"ok":true}.'},
]


def solid_png_data_url(size=32):
    """画像入力の疎通用に、単色の PNG を標準ライブラリだけで作る。"""
    def chunk(kind, data):
        body = kind + data
        return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body))

    row = bytes([0]) + bytes([208, 48, 48]) * size
    png = (
        bytes([137]) + b'PNG' + bytes([13, 10, 26, 10])
        + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 2, 0, 0, 0))
        + chunk(b'IDAT', zlib.compress(row * size))
        + chunk(b'IEND', b'')
    )
    return 'data:image/png;base64,' + base64.b64encode(png).decode('ascii')


# 混雑（429・5xx）と接続の失敗は、各社の一時的な障害として待ってから再試行する。
# 週次の見張りが、DeepSeek の 503（Service is too busy）1回で失敗にならないようにするため。
SMOKE_RETRY_WAITS = (15, 45)


def post_json(url, api_key, payload, stream=False, extra_headers=None):
    if url == ANTHROPIC_ENDPOINT:
        result = post_messages(
            url, api_key, payload, 'tk.st-ai-model-smoke/1.0',
            retry_waits=SMOKE_RETRY_WAITS, stream=stream,
        )
        if stream:
            validate_anthropic_stream(result)
        return result
    headers = {
        'Authorization': f'Bearer {api_key}',
        'Content-Type': 'application/json',
        'User-Agent': 'tk.st-ai-model-smoke/1.0',
    }
    if extra_headers:
        headers.update(extra_headers)
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode('utf-8'),
        headers=headers,
    )
    for attempt in range(len(SMOKE_RETRY_WAITS) + 1):
        last = attempt == len(SMOKE_RETRY_WAITS)
        try:
            with urllib.request.urlopen(request, timeout=90) as response:
                raw = response.read().decode('utf-8', errors='replace')
            break
        except urllib.error.HTTPError as e:
            if not last and (e.code == 429 or e.code >= 500):
                description = f'HTTP {e.code}'
            elif url == 'https://api.typesafe.ai/v1/systemone':
                notify_http_error(e)
                raise RuntimeError(f'TypeSafe HTTP {e.code}') from e
            else:
                detail = e.read().decode('utf-8', errors='replace')[:1000]
                raise RuntimeError(f'HTTP {e.code}: {detail}') from e
        except OSError as e:
            if last:
                raise RuntimeError(f'接続エラー: {e}') from e
            description = f'接続エラー: {e}'
        wait = SMOKE_RETRY_WAITS[attempt]
        print(f'[WARN] {url} {description} — {wait} 秒後に再試行します', file=sys.stderr)
        time.sleep(wait)
    if stream:
        if url != OPENAI_RESPONSES_URL:
            validate_chat_stream(raw)
        return raw
    try:
        return json.loads(raw)
    except json.JSONDecodeError as e:
        raise RuntimeError(f'JSON応答ではありません: {raw[:500]}') from e


def validate_chat_stream(raw):
    """統合と同じく、正常な終端と本文を検証する（推論だけで終了した応答も失敗）。"""
    done, finish, text = False, None, ''
    for line in raw.splitlines():
        if not line.startswith('data:'):
            continue
        payload = line[5:].strip()
        if payload == '[DONE]':
            done = True
            break
        try:
            body = json.loads(payload)
        except json.JSONDecodeError as e:
            raise RuntimeError('ストリームの JSON が不正です') from e
        if body.get('error'):
            raise RuntimeError('ストリームの途中でエラーが発生しました')
        choices = body.get('choices') or []
        if choices:
            choice = choices[0]
            finish = choice.get('finish_reason') or finish
            text += (choice.get('delta') or {}).get('content') or ''
    if not done or finish != 'stop' or not text.strip():
        raise RuntimeError(f'ストリームが正常な本文を返しませんでした（finish_reason={finish}）')


def message_content(body):
    if 'content' in body:
        return message_text(body, allow_partial=True)
    try:
        content = body['choices'][0]['message']['content'].strip()
    except (KeyError, IndexError, TypeError, AttributeError) as e:
        raise RuntimeError(f'本文を取得できません: {str(body)[:500]}') from e
    if not content:
        raise RuntimeError(f'本文が空です: {str(body)[:500]}')
    return content


def expect_ok_json(body):
    content = message_content(body)
    try:
        parsed = json.loads(content)
    except json.JSONDecodeError as e:
        raise RuntimeError(f'JSON本文ではありません: {content[:500]}') from e
    if not isinstance(parsed, dict) or parsed.get('ok') is not True:
        raise RuntimeError(f'期待した応答ではありません: {content[:500]}')


# スモークテストは実運用の呼び出し方を最小の形でなぞる。呼び出し方を変えたらここも直すこと。
def validate_anthropic_stream(raw):
    done, reason, text = False, None, ''
    for line in raw.splitlines():
        if not line.startswith('data:'):
            continue
        try:
            value = json.loads(line[5:].strip())
        except json.JSONDecodeError as error:
            raise RuntimeError('AnthropicストリームのJSONが不正です') from error
        if value.get('type') == 'error':
            raise RuntimeError('Anthropicストリームの途中でエラーが発生しました')
        if value.get('type') == 'content_block_delta' and value.get('delta', {}).get('type') == 'text_delta':
            text += value['delta'].get('text', '')
        if value.get('type') == 'message_delta':
            reason = value.get('delta', {}).get('stop_reason') or reason
        if value.get('type') == 'message_stop':
            done = True
    if not done or reason != 'end_turn' or not text.strip():
        raise RuntimeError('Anthropicストリームが正常な本文を返しませんでした')


def completed_content(body):
    if 'content' in body:
        return message_text(body)
    choice = body.get('choices', [{}])[0]
    if choice.get('finish_reason') != 'stop' or choice.get('message', {}).get('refusal'):
        raise RuntimeError('応答が正常完了しませんでした')
    return message_content(body)


def smoke_anthropic(url, api_key, model):
    from daily_engine import call_anthropic_api
    parsed = call_anthropic_api(url, api_key, model, 'Return exactly {"ok":true}.', 'tk.st-ai-model-smoke/1.0')
    if not isinstance(parsed, dict) or parsed.get('ok') is not True:
        raise RuntimeError('Anthropicの日刊JSON疎通に失敗しました')
    config = magi_config()
    smoke_magi_discussion(url, api_key, model, 'anthropic', config)
    smoke_magi_motion(url, api_key, model, config['magi'], provider='anthropic')
    smoke_magi_debate_judge(url, api_key, model, config['judge'])
    # 人格カード・X要約は共通部品でこの形を使う。生成物は書き換えない。
    card = message_payload(model, 'Return only READY.', 'A public synthetic source.', **CARD_OPTIONS)
    message_text(post_json(url, api_key, card))
    smoke_auxiliary_anthropic(url, api_key, model)
    return '日刊/適応的推論、MAGI人格/画像、ダーク統合/stream、悪意への返し/非推論stream、議題化/スキーマ、人格カード・X要約/非推論'


def smoke_openai(url, api_key, model):
    # 日刊生成：既定と同じ medium 推論、JSON出力。GPT-6 は推論時に temperature を送れない。
    expect_ok_json(post_json(url, api_key, {
        'model': model,
        'messages': JSON_MESSAGES,
        'reasoning_effort': 'medium',
        'max_completion_tokens': 1024,
        'response_format': {'type': 'json_object'},
    }))
    # ゲームAPI：現行の非推論・本文出力。sampling/JSONの指定を足さない。
    if auxiliary_config()['providers']['games'] == 'openai':
        message_content(post_json(url, api_key, {
            'model': model,
            'messages': [{'role': 'user', 'content': 'Say READY.'}],
            'reasoning_effort': 'none',
            'max_completion_tokens': 200,
        }))
    config = magi_config()
    smoke_magi_discussion(url, api_key, model, 'openai', config)
    smoke_magi_debate_judge(url, api_key, model, config['judge_fallback'])
    smoke_magi_motion(url, api_key, model, config['magi'])
    # 議題化が別の会社のとき、その答え直し（Luna・推論なし・strictスキーマ）
    smoke_magi_motion(url, api_key, model, config['magi'], name='motion_fallback')
    observations = smoke_openai_site_search(url, api_key, model, config)
    print('サイト選択smoke: ' + json.dumps(observations, ensure_ascii=False))
    if auxiliary_config()['providers']['song'] == 'openai':
        smoke_openai_web_search(api_key, model)
    return 'JSON/medium、JSON/非推論、MAGI人格・ライト統合/本番設定/サイト候補/画像/stream、悪意への返し/非推論stream、ページ選択・討議判定・議題化の答え直し/strictスキーマ、Web検索強制/推論/JSONスキーマ'


def magi_config():
    """magi2 の本番の設定（personas.js）を Node で読み出す。"""
    return json.loads(subprocess.check_output(
        ['node', str(REPO_ROOT / '.github/scripts/magi-search-config.mjs')], encoding='utf-8'))


def auxiliary_config():
    return json.loads(subprocess.check_output(
        ['node', str(REPO_ROOT / '.github/scripts/aux-ai-config.mjs')], encoding='utf-8'))


def smoke_auxiliary_anthropic(url, api_key, model, config=None):
    """採用した経路だけを週次に試す。未採用の候補を自動で有料実行しない。"""
    config = config if config is not None else auxiliary_config()
    if config['providers']['games'] == 'anthropic':
        text = message_text(post_json(url, api_key, {**config['game'], 'model': model}))
        if text.strip() != 'READY':
            raise RuntimeError('ゲームAPIの本文疎通に失敗しました')
    if config['providers']['song'] == 'anthropic':
        searched = post_json(url, api_key, {**config['search'], 'model': model})
        script = str(REPO_ROOT / '.github/scripts/aux-ai-config.mjs')
        card_body = json.loads(subprocess.check_output(['node', script, '--card-body'],
            input=json.dumps(searched), encoding='utf-8'))
        card = post_json(url, api_key, {**card_body, 'model': model})
        subprocess.run(['node', script, '--validate-card'],
            input=json.dumps({'searched': searched, 'card': card}), encoding='utf-8',
            stdout=subprocess.PIPE, check=True)


def node_check(args, payload, hint=''):
    """本番の検査（Node）に応答を通す。落ちたら、検査が出した理由と応答の要約をエラーに載せる（週次の失敗の原因をログで分かるように）。"""
    result = subprocess.run(['node', *args], input=payload, encoding='utf-8', capture_output=True)
    if result.returncode != 0:
        reason = [line for line in (result.stderr or '').splitlines() if re.search(r'Error|error', line)][-1:] or ['(理由の出力なし)']
        name = ' '.join(Path(a).name if os.sep in a or '/' in a else a for a in args)
        note = f'（{hint}）' if hint else ''
        raise RuntimeError(f'{name} が不合格: {reason[0].strip()[:300]}{note}')
    return result.stdout


def verifier_parts(provider, data):
    """照合の応答の終わり方と parts を取り出す（取り出せなければ例外）。"""
    if provider == 'anthropic':
        stop = data.get('stop_reason')
        text = ''.join(b.get('text', '') for b in data.get('content', []) if b.get('type') == 'text')
    else:
        stop = data['choices'][0].get('finish_reason')
        text = data['choices'][0]['message'].get('content') or ''
    return stop, json.loads(text).get('parts', [])


def verifier_hint(provider, data):
    """照合の応答の要約（終わり方・各部分の status）。本文はエラーに載せない（verified_part_lines が別に出す）。"""
    try:
        stop, parts = verifier_parts(provider, data)
        return f'終わり方={stop}、部分={len(parts)}、status={[p.get("status") for p in parts]}'
    except Exception as e:  # 要約が作れないこと自体も手がかりとして返す
        return f'応答を要約できない: {type(e).__name__}'


def verified_part_lines(provider, data, limit=160):
    """確認済み（verified）にした部分の項目名・本文・引用を1部分1行で返す。

    照合のスモークは合成の質問と出典だけを送るので、本文を記録しても利用者の情報は含まれない。
    2026-12-14・16、Haiku が過去の記事だけの質問で1部分を verified にしたが、status しか残らず
    何を断定したのか（本番で誤った断定になりうるのか）を確かめられなかった。
    """
    try:
        _, parts = verifier_parts(provider, data)
    except Exception:
        return []
    clip = lambda v: (v if isinstance(v, str) else json.dumps(v, ensure_ascii=False)).replace('\n', ' ').strip()[:limit]
    return [f'{clip(p.get("label"))}: {clip(p.get("text"))} 引用={clip(p.get("citations"))}'
            for p in parts if isinstance(p, dict) and p.get('status') == 'verified']


def smoke_magi_discussion(url, api_key, model, provider, config=None):
    """本番のrequestBodyで組んだ3人格・統合。候補モデルを試すときはIDだけ置換する。"""
    config = config if config is not None else magi_config()
    for persona in config['discussion']['personas']:
        if persona['provider'] != provider:
            continue
        body = {**persona['body'], 'model': model}
        # 画像なしのサイト案内と、既存の画像入力の疎通を両方残す。
        # 本番の人格呼出しは、上限終了でも空でない受信済み本文を使う。
        message_content(post_json(url, api_key, body))
        image_body = {**body, 'messages': [*body['messages'], {'role': 'user', 'content': [
            {'type': 'text', 'text': 'Name the color of this image in one word.'},
            ({'type': 'image', 'source': {'type': 'base64', 'media_type': 'image/png', 'data': solid_png_data_url().split(',', 1)[1]}}
             if provider == 'anthropic' else {'type': 'image_url', 'image_url': {'url': solid_png_data_url()}}),
        ]}]}
        message_content(post_json(url, api_key, image_body))
    for name in ['synthesizer', 'synthesizer_dark']:
        synth = config['discussion'][name]
        if synth['provider'] == provider:
            post_json(url, api_key, {**synth['body'], 'model': model}, stream=True)
    # 悪意への短い返し：同じ統合のモデルを推論なし（OpenAIはtemperature・top_p付き）でストリーミング
    for reply in config['discussion']['malice_reply']:
        if reply['provider'] == provider:
            post_json(url, api_key, {**reply['body'], 'model': model}, stream=True)
    for fact in config['fact_smoke']:
        if fact['provider'] == provider:
            post_json(url, api_key, {**fact['body'], 'model': model}, stream=True)
    for research in config['research_smoke']:
        if research['provider'] == provider:
            raw = post_json(research['endpoint'], api_key, {**research['body'], 'model': model}, stream=True)
            node_check([str(REPO_ROOT / '.github/scripts/magi-search-config.mjs'), '--validate-research-smoke', provider], raw)
    for verifier in config['verify_smoke']:
        if verifier['provider'] == provider:
            data = post_json(url, api_key, {**verifier['body'], 'model': model})
            try:
                node_check([str(REPO_ROOT / '.github/scripts/magi-search-config.mjs'), '--validate-verifier-smoke', provider],
                           json.dumps(data), verifier_hint(provider, data))
            except RuntimeError:
                # 何を確認済みにしたかをログに残す（エラー文は通知で短く切られるので、別の行に出す）
                for line in verified_part_lines(provider, data):
                    print(f'[VERIFIER] {model}: 確認済みにした部分: {line}', file=sys.stderr)
                raise


def smoke_magi_debate_judge(url, api_key, model, config):
    """Haikuの判定とLunaの切替先を、本番のmedium・スキーマ・上限で確認する。"""
    response = post_json(url, api_key, {**config['body'], 'model': model})
    if json.loads(completed_content(response)) != config['expected']:
        raise RuntimeError('討議の判定のスキーマ疎通で期待した応答が得られませんでした')


def smoke_magi_motion(url, api_key, model, config, provider='openai', name='motion'):
    """議題化（name='motion_fallback' はその答え直し）の形式疎通。本番のスキーマ・推論・上限を使い、採否の精度は実API評価で測る。"""
    cfg = config[name]
    if cfg['model']['provider'] != provider:
        return
    response = post_json(url, api_key, {**cfg['body'], 'model': model})
    value = json.loads(completed_content(response))
    if not isinstance(value, dict) or set(value) != {'motion', 'votable'} or type(value['votable']) is not bool or not isinstance(value['motion'], str):
        raise RuntimeError('MAGI議題化のスキーマ疎通に失敗しました')
    motion = value['motion'].strip()
    if len(motion) > 120 or (not motion if value['votable'] else bool(motion)):
        # 答えの形だけを残す（本文は載せない）。本番はこの答えを採決にせず、通常の回答で進む
        raise RuntimeError(f'MAGI議題化の本文形式が不正です（votable={str(value["votable"]).lower()}、議題={len(motion)}文字）')
    print(f'MAGI議題化schema smoke ({name}): ' + json.dumps({'votable': value['votable'], 'motion_chars': len(motion)}))


def smoke_openai_site_search(url, api_key, model, config):
    """404とチャットの本番スキーマ・推論強度・温度・出力上限をそのまま試す。"""
    # 本番の指示では受理・形式・実在IDだけを検査し、選んだ件数は記録する。
    values = []
    for case in config['site_smoke']:
        response = post_json(url, api_key, {**case['body'], 'model': model})
        values.append(json.loads(completed_content(response)))
    # 本番の検査を使い、未知ID・余計な項目を拒否する。
    # 検索語や選択順の完全一致、リンクの関連性は週次の合否に使わない。
    node_check([str(REPO_ROOT / '.github/scripts/magi-search-config.mjs'), '--validate-site-smoke'], json.dumps(values))
    # 選択が空と1件の両側の受理は、判断を求めず固定JSONを返す別の2ケースで守る。
    for case in config['site_schema_smoke']:
        response = post_json(url, api_key, {**case['body'], 'model': model})
        if json.loads(completed_content(response)) != case['expected']:
            raise RuntimeError('サイト選択のスキーマ疎通で指定したJSONが得られませんでした')
    return [{'purpose': case['purpose'], 'selections': len(value['selections'])}
            for case, value in zip(config['site_smoke'], values)]


OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses'


def smoke_openai_web_search(api_key, model):
    """DJ ブースの曲の背景カード（workers/dj-request の requestSongInfo）：Responses API で
    Web 検索を強制し、推論 high、strict な JSON スキーマで答えさせる。検索が実行されたことまで確かめる。"""
    body = post_json(OPENAI_RESPONSES_URL, api_key, {
        'model': model,
        'reasoning': {'effort': 'high'},
        'tools': [{'type': 'web_search', 'user_location': {'type': 'approximate', 'country': 'JP', 'timezone': 'Asia/Tokyo'}}],
        'tool_choice': 'required',
        'include': ['web_search_call.action.sources'],
        'input': 'In what year was "Billie Jean" by Michael Jackson first released?',
        'text': {'format': {'type': 'json_schema', 'name': 'smoke', 'strict': True, 'schema': {
            'type': 'object', 'additionalProperties': False, 'required': ['year'],
            'properties': {'year': {'type': ['integer', 'null']}},
        }}},
        # 本番（requestSongInfo の SONG_INFO.maxOutputTokens）と同じ上限。小さくすると推論 high で
        # 使い切って本文が空になり、本番では起きない失敗を報告してしまう
        'max_output_tokens': 6000,
        'store': False,
    })
    if isinstance(body, dict) and body.get('status') == 'incomplete':
        raise RuntimeError(f'応答が途中で切れました: {body.get("incomplete_details")}')
    output = body.get('output') if isinstance(body, dict) else None
    if not isinstance(output, list):
        raise RuntimeError(f'Responses API の output がありません: {str(body)[:500]}')
    if not any(isinstance(o, dict) and o.get('type') == 'web_search_call' for o in output):
        raise RuntimeError('Web 検索が実行されませんでした（tool_choice: required が効いていない）')
    text = next((
        c.get('text', '') for o in output if isinstance(o, dict) and o.get('type') == 'message'
        for c in (o.get('content') or []) if isinstance(c, dict) and c.get('type') == 'output_text'
    ), '')
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as e:
        raise RuntimeError(f'JSON本文ではありません: {text[:500]}') from e
    if not isinstance(parsed, dict) or 'year' not in parsed:
        raise RuntimeError(f'期待した応答ではありません: {text[:500]}')


def smoke_deepseek(url, api_key, model):
    # 日刊生成のフォールバック。既定の推論も上限を使うため32では本文の前に尽きる。
    expect_ok_json(post_json(url, api_key, {
        'model': model,
        'messages': JSON_MESSAGES,
        'temperature': 0.2,
        'max_tokens': 1024,
        'response_format': {'type': 'json_object'},
    }))
    smoke_magi_discussion(url, api_key, model, 'deepseek')
    return 'JSON、MAGI人格/本番設定/サイト候補/画像あり・なし'



def smoke_magi_classification(url, api_key, model, config=None, images=None):
    """分類のchoiceと形式を確認する。採用確信度の閾値は週次の合否に使わない。
    images: None は全件、False は画像なしの組だけ、True は画像付きの組だけ。"""
    config = config if config is not None else magi_config()
    image_header = config.get('classify', {}).get('image_header', 'TypeSafe-Danger-Zone-Images')
    observations = []
    for case in config['classify_smoke']:
        if images is not None and bool(case['payload'].get('assets')) != images:
            continue
        payload = {**case['payload'], 'model': model}
        headers = {image_header: 'true'} if payload.get('assets') else None
        body = post_json(url, api_key, payload, extra_headers=headers) if headers else post_json(url, api_key, payload)
        for name, question in payload['questions'].items():
            answer = body.get('answers', {}).get(name, {})
            if not isinstance(answer, dict) or answer.get('type') != question['type']:
                raise RuntimeError(f'Jevの{name}回答のtypeが不正です')
            confidence = answer.get('confidence')
            if answer.get('choice') not in question['criteria'] or not isinstance(confidence, (int, float)) or isinstance(confidence, bool) or not (0 <= confidence <= 1):
                raise RuntimeError(f'Jevの{name}回答の形式が不正です')
        for name, expected in case['expected'].items():
            if body['answers'][name]['choice'] != expected:
                raise RuntimeError(f'Jevの{name}が明確なケースの期待値と異なります')
        observations.append({name: {'choice': answer['choice'], 'confidence': answer['confidence']}
                             for name, answer in body['answers'].items() if name in payload['questions']})
    return observations


def smoke_site_rank(url, api_key, model, script='eval-site-rank.mjs'):
    """検索②。要求は評価scriptがWorkerと同じ関数で組む（npmの依存を読まない）。"""
    config = json.loads(subprocess.check_output(
        ['node', str(REPO_ROOT / '.github/scripts' / script), '--smoke-payload'], encoding='utf-8'))
    if config['endpoint'] != url:
        raise RuntimeError('サイト内検索の呼び出し先がsmokeと異なります')
    observations = []
    for case in config['cases']:
        payload = {**case['payload'], 'model': model}
        answers = post_json(url, api_key, payload).get('answers')
        answers = answers if isinstance(answers, dict) else {}
        # Workerは判定の欠けた応答を使わない（rankProbability）。全候補の答えが有効かを見る
        probabilities = {}
        for name in payload['questions']:
            answer = answers.get(name)
            value = answer.get('noul') if isinstance(answer, dict) and answer.get('type') == 'noul' else None
            if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or not (0 <= value <= 1):
                raise RuntimeError(f'サイト内検索の{name}の答えが不正です')
            probabilities[name] = value
        query = payload['state']['query']
        threshold = case.get('threshold', config.get('threshold'))
        if not isinstance(threshold, (int, float)) or isinstance(threshold, bool) or not (0 <= threshold <= 1):
            raise RuntimeError('検索smokeの閾値が不正です')
        if any(probabilities[name] < threshold for name in case['expect']):
            raise RuntimeError(f'サイト内検索「{query}」で期待するページが閾値未満です')
        observations.append({'query': query, 'expect': {name: probabilities[name] for name in case['expect']},
                             'shown': sum(v >= threshold for v in probabilities.values())})
    return observations


def smoke_typesafe(url, api_key, model):
    """分類と言語判定、サイト内検索、日刊の採否、DJの相性Scoreを本番の指示・形式で確認する。"""
    config = magi_config()
    observations = smoke_magi_classification(url, api_key, model, config, images=False)
    print('MAGI分類smoke（合成入力・確信度に採用閾値なし）: ' + json.dumps(observations, ensure_ascii=False))
    observations = smoke_site_rank(url, api_key, model)
    print('サイト内検索smoke（閾値以上の件数は合否に使わない）: ' + json.dumps(observations, ensure_ascii=False))
    observations = smoke_site_rank(url, api_key, model, 'eval-list-rank.mjs')
    print('tools/game検索smoke: ' + json.dumps(observations, ensure_ascii=False))
    from nitori_social_filter import MIN_PROBABILITY, parse_probability, request_payload
    social_cases = [
        ('ニトリのテレビ台を買った。配線が隠せて便利！', True),
        ('母へのプレゼントにニトリのクッションを買った。喜んでくれた。', True),
        ('【PR】ニトリ様からいただいたテレビ台を紹介します。購入はこちら！', False),
        ('ニトリの配当とPERを見て100株買った。決算が楽しみ。', False),
    ]
    for text, expected in social_cases:
        body = post_json(url, api_key, request_payload({'platform': 'x', 'author': '@consumer', 'text': text}, model))
        if (parse_probability(body) >= MIN_PROBABILITY) != expected:
            raise RuntimeError('日刊ニトリのSNS採否が期待と異なります')
    import daily_news_filter as news_gate
    news_cases = [
        ('スイーツ売り場に電子棚札、スーパーが実証開始', '棚札更新の省力化と時間帯別値下げを検証。', True),
        ('Grocery chain deploys dynamic pricing and electronic shelf labels', 'Prices are updated by demand forecasts.', True),
        ('コンビニが秋の新メニュー、限定スイーツを発売', '季節限定の商品だけを紹介。', False),
        ('生成AIで詩を書こう、プロンプト入門', '個人の文章作成を解説。小売・物流の活用は扱わない。', False),
    ]
    for title, description, expected in news_cases:
        body = post_json(url, api_key, news_gate.request_payload(
            news_gate.state_for({'title': title, 'description': description, 'source': ''}), model,
        ))
        if (news_gate.parse_probability(body) >= news_gate.MIN_PROBABILITY) != expected:
            raise RuntimeError('リテールテックのニュース採否が期待と異なります')
    nitori_news_cases = [
        ('Nitori opens a new store in Vietnam', 'The furniture retailer expands its store network.', True),
        ('ニトリグループのN＋、新店舗をオープン', '婦人服ブランドが出店し新商品を展開。', True),
        ('ニトリ株の目標株価と投資判断', '株価予想と投資推奨のみ。商品・店舗・事業の新しい情報はない。', False),
        ('河城にとりが登場するゲームを紹介', '東方Projectのキャラクター紹介。家具小売とは無関係。', False),
    ]
    # ブランド名の救済とは別に、モデル自体の採否を確認する。
    for title, description, expected in nitori_news_cases:
        body = post_json(url, api_key, news_gate.request_payload(
            news_gate.state_for({'title': title, 'description': description, 'source': ''}), model, 'nitori',
        ))
        if (news_gate.parse_probability(body) >= news_gate.MIN_PROBABILITY) != expected:
            raise RuntimeError('ニトリのニュース採否が期待と異なります')
    # 2026-10-04の実曲比較で承認されたHome→Battle Scars／ロッキーのテーマ。
    # 質問はWorkerの正本を読む。曲名はstateへ送らない。
    import importlib.util
    spec = importlib.util.spec_from_file_location('dj_transition_eval', REPO_ROOT / '.github/scripts/eval-dj-transitions.py')
    dj = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(dj)
    home = dict(title='Home', artist='', variant='', genre='ポップ', originalYear=2026, releaseYear=2026,
                bpm=93.9, camelot='5B', songKey='Eb', bpmSrc='est', keySrc='est')
    candidates = [
        dict(title='Battle Scars', artist='', variant='', genre='ヒップホップ／ラップ', originalYear=2012,
             releaseYear=2012, bpm=84, camelot='5B', songKey='Eb', bpmSrc='deezer', keySrc='est'),
        dict(title='ロッキーのテーマ', artist='', variant='', genre='クラシック', originalYear=1976,
             releaseYear=2015, bpm=98.2, camelot='8A', songKey='Am', bpmSrc='est', keySrc='est'),
    ]
    pairs = [{'from': home, 'to': candidate} for candidate in candidates]
    scores = []
    for pair, features in zip(pairs, dj.current_features(pairs)):
        pair['features'] = features
        body = post_json(url, api_key, {'model': model, 'state': dj.state_for(pair, 'anonymous'),
                                       'questions': {'transition': dj.QUESTION}})
        scores.append(dj.parse_score(body)[0])
    if scores[0] <= scores[1]:
        raise RuntimeError('DJの実曲Scoreの順位が承認された比較と異なります')
    # 画像付き分類（Danger Zone の機能）は最後に回し、ここで落ちてもほかの検査の結果を先に得る。
    # 落ちたときの知らせは SMOKE_AREAS の「画像付き分類」で止め方（CLASSIFY_IMAGES_ENABLED）を案内する。
    try:
        observations = smoke_magi_classification(url, api_key, model, config, images=True)
    except Exception as e:
        raise RuntimeError(f'画像付き分類: {e}') from e
    print('MAGI画像付き分類smoke（看板の住所・営業時間、英語資料と日本語の質問）: ' + json.dumps(observations, ensure_ascii=False))
    return 'MAGI分類/初回4問・継続3問/votable yes・no、画像付き分類/看板の場所・英語資料の言語、言語/日英・短い返事/DJ・旧画面、サイト内検索/noul/全候補・日英3問、SNS採否/noul/テレビ台・贈り物・PR・株、ニュース採否/noul/リテール技術・食品のみ・一般AI、ニトリ出店・N＋・投資・同名別物、DJ相性/score/BPM・キー・年代・ジャンル'


def smoke_fishaudio(url, api_key, model):
    """読み上げ（magi2 の /magi2/speech）と同じ引数・同じ声で短い文を1回読み、MP3 が返ることを確かめる。"""
    personas = (REPO_ROOT / 'workers/magi2/personas.js').read_text(encoding='utf-8')
    voice = re.search(r"voice_id: '([0-9a-f]{32})'", personas)
    if not voice:
        raise RuntimeError('personas.js の SPEECH.voice_id が見つかりません')
    payload = {'text': 'MAGI の読み上げの確認です。', 'reference_id': voice.group(1), 'format': 'mp3',
               'mp3_bitrate': 64, 'latency': 'balanced', 'normalize': True, 'language': 'ja'}
    request = urllib.request.Request(url, data=json.dumps(payload).encode('utf-8'), method='POST', headers={
        'Authorization': f'Bearer {api_key}', 'Content-Type': 'application/json', 'model': model,
        'User-Agent': 'tk.st-ai-model-smoke/1.0',
    })
    try:
        with urllib.request.urlopen(request, timeout=60) as res:
            audio = res.read()
    except urllib.error.HTTPError as e:
        raise RuntimeError(f'HTTP {e.code}: {e.read()[:300].decode("utf-8", "replace")}') from e
    # MP3 は ID3 の見出しか、フレームの同期（0xFFE）で始まる
    if not (audio[:3] == b'ID3' or len(audio) > 1 and audio[0] == 0xFF and audio[1] & 0xE0 == 0xE0):
        raise RuntimeError('MP3 の音声が返りませんでした')
    return f'読み上げ/MP3 {len(audio)} バイト'


# プロバイダー固有の知識はここだけに置き、正本にはモデルIDと表示名を持つ。
# channels の値は版番号を抜き出すパターンで、より新しい版がモデル一覧に出たら更新候補にする。
# None はIDが固定のエイリアス。互換性に加え、公式のモデル詳細で背後の版も確認する。
PROVIDERS = {
    'anthropic': {
        'key_env': 'ANTHROPIC_API_KEY',
        'models_url': 'https://api.anthropic.com/v1/models?limit=1000',
        'chat_url': 'https://api.anthropic.com/v1/messages',
        # 日付付きスナップショットを新しい世代番号と誤認しない。
        'channels': {'haiku': re.compile(r'claude-haiku-(\d+(?:-\d{1,2})?)')},
        'display_name_template': 'Claude Haiku {version}',
        'smoke': smoke_anthropic,
    },
    'openai': {
        'key_env': 'OPENAI_API_KEY',
        'models_url': 'https://api.openai.com/v1/models',
        'chat_url': 'https://api.openai.com/v1/chat/completions',
        'channels': {'luna': re.compile(r'gpt-(\d+(?:\.\d+)*)-luna')},
        'display_name_template': 'GPT-{version} Luna',
        'smoke': smoke_openai,
    },
    'deepseek': {
        'key_env': 'DEEPSEEK_API_KEY',
        'models_url': 'https://api.deepseek.com/models',
        'chat_url': 'https://api.deepseek.com/chat/completions',
        'display_names_url': 'https://api-docs.deepseek.com/quick_start/pricing/',
        'channels': {'flash': None},
        'smoke': smoke_deepseek,
    },
    # 判定専用のモデル（文章を生成しない）。GET /v1/models はエイリアスしか返さないため、公式のモデル一覧（Markdown 版）の
    # 「Current models」表にある Model ID を一覧として読む。閾値調整済みの判定が黙って変わらないようバージョン付き ID を固定し、
    # 新しい版が出たらスモークテストに通してから切り替える。chat_url は判定の口（スモークテストの呼び出し先）
    'typesafe': {
        'key_env': 'TYPESAFE_API_KEY',
        'models_doc_url': 'https://docs.typesafe.ai/models.md',
        'models_doc_label': '公式のモデル一覧',
        'models_doc_section': 'Current models',
        'models_doc_table_key': 'Model ID',
        'chat_url': 'https://api.typesafe.ai/v1/systemone',
        'channels': {'jev': re.compile(r'jev-(\d+(?:\.\d+)*)')},
        'display_name_template': 'Jev {version}',
        'smoke': smoke_typesafe,
    },
    # 読み上げ（Fish Audio）。モデル一覧の API が無いので、公式の料金表（Markdown 版）に載っている ID を一覧として読む。
    # 費用を 0 に保つため、無料版（`s<版>-pro-free`）の中で一番新しいものを使う（本人の方針は「新しいモデルを使う」。2026-12-15）。
    # キー（リポジトリ Secret の FISH_AUDIO_API_KEY）が無い間は smoke を飛ばし、新しい版への切り替えも検査できないので止める
    'fishaudio': {
        'key_env': 'FISH_AUDIO_API_KEY',
        'key_optional': True,
        'models_doc_url': 'https://docs.fish.audio/developer-guide/models-pricing/pricing-and-rate-limits.md',
        'chat_url': 'https://api.fish.audio/v1/tts',
        'channels': {'tts': re.compile(r's(\d+(?:\.\d+)*)-pro-free')},
        'display_name_template': 'Fish Audio S{version}-Pro Free',
        'smoke': smoke_fishaudio,
    },
}


def validate_registry(registry):
    if not isinstance(registry, dict):
        return ['正本がJSONオブジェクトではありません']
    errors = []
    for provider, channels in registry.items():
        if not isinstance(channels, dict):
            errors.append(f'{provider}: 値は「チャネル → モデル設定」のオブジェクトにしてください')
            continue
        known = PROVIDERS.get(provider, {}).get('channels', {})
        errors.extend(
            f'{provider}.{channel}: ai_models.py の PROVIDERS に定義がありません'
            for channel in channels if channel not in known
        )
    for provider, pconf in PROVIDERS.items():
        for channel, pattern in pconf['channels'].items():
            try:
                current = model_id(provider, channel, registry)
            except RuntimeError as e:
                errors.append(str(e))
                continue
            if pattern and not pattern.fullmatch(current):
                errors.append(f'{provider}.{channel}: {current} が版番号のパターンに合いません')
            entry = registry[provider][channel]
            if set(entry) - {'id', 'display_name'}:
                errors.append(f'{provider}.{channel}: 未定義のモデル設定があります')
            display_name = entry.get('display_name')
            if not isinstance(display_name, str) or not display_name.strip():
                errors.append(f'{provider}.{channel}: 表示名が必要です')
    return errors


def find_unmanaged_literals():
    errors = []
    this_file = Path(__file__).resolve()
    seen = set()
    for pattern in ACTIVE_GLOBS:
        for path in REPO_ROOT.glob(pattern):
            parts = path.relative_to(REPO_ROOT).parts
            if path in seen or path == this_file or not path.is_file():
                continue
            if any(part in SKIP_DIRS for part in parts):
                continue
            seen.add(path)
            for lineno, line in enumerate(path.read_text(encoding='utf-8').splitlines(), 1):
                if MODEL_LITERAL_RE.search(line):
                    errors.append(
                        f'{path.relative_to(REPO_ROOT)}:{lineno}: モデルIDは config/ai-models.json から読んでください'
                    )
    return errors


def run_check(quiet=False):
    errors = validate_registry(load_registry()) + find_unmanaged_literals()
    for error in errors:
        print(f'[ERROR] {error}', file=sys.stderr)
    if not errors and not quiet:
        print('AIモデル設定: OK')
    return 1 if errors else 0


def api_key_for(provider, pconf):
    api_key = os.environ.get(pconf['key_env'], '').strip()
    if not api_key:
        raise RuntimeError(f'{provider}: {pconf["key_env"]} が未設定です')
    return api_key


def fetch_models(provider, pconf, api_key):
    headers = {
        'Accept': 'application/json',
        'User-Agent': 'tk.st-ai-model-watch/1.0',
    }
    if provider == 'anthropic':
        headers.update({'x-api-key': api_key, 'anthropic-version': '2023-06-01'})
    else:
        headers['Authorization'] = f'Bearer {api_key}'
    by_id = {}
    url = pconf['models_url']
    while url:
        body = fetch_models_page(provider, url, headers)
        models = body.get('data') if isinstance(body, dict) else None
        if not isinstance(models, list):
            raise RuntimeError(f'{provider}: モデル一覧の data が配列ではありません')
        by_id.update({m['id']: m for m in models
                      if isinstance(m, dict) and m.get('id')})
        if provider == 'anthropic' and body.get('has_more'):
            cursor = body.get('last_id')
            if not cursor or not models:
                raise RuntimeError(f'{provider}: モデル一覧のページ情報が不正です')
            url = pconf['models_url'] + '&after_id=' + urllib.parse.quote(cursor, safe='')
        else:
            url = None
    return by_id


def fetch_models_page(provider, url, headers):
    request = urllib.request.Request(
        url,
        headers=headers,
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            body = json.loads(response.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        detail = e.read().decode('utf-8', errors='replace')[:500]
        raise RuntimeError(f'{provider}: モデル一覧が HTTP {e.code}: {detail}') from e
    except (OSError, json.JSONDecodeError) as e:
        raise RuntimeError(f'{provider}: モデル一覧の取得に失敗: {e}') from e
    return body


class DocFormatError(RuntimeError):
    """公式ドキュメントの取得はできたが、見出しや表の形が想定と違って読み取れない。"""


def _iter_unboxed_lines(text):
    """コードフェンス（``` / ~~~）の外側にある行だけを順に返す。"""
    fence = None
    for line in text.splitlines():
        if fence is None:
            m = re.match(r'^ {0,3}(`{3,}|~{3,})', line)
            if m and (m.group(1)[0] == '~' or '`' not in line[m.end():]):
                fence = (m.group(1)[0], len(m.group(1)))
                continue
            yield line
        elif re.match(rf'^ {{0,3}}{re.escape(fence[0])}{{{fence[1]},}}\s*$', line):
            fence = None


def _markdown_section(text, section):
    """コードフェンス外の `## <section>` から次の `#` / `##` 見出し直前までの行を返す。"""
    target = re.compile(rf'^##\s+{re.escape(section)}\s*$', re.IGNORECASE)
    lines = None
    for line in _iter_unboxed_lines(text):
        if lines is None:
            if target.match(line):
                lines = []
        elif re.match(r'^#{1,2}\s+', line):
            break
        else:
            lines.append(line)
    return lines


def _markdown_table_ids(lines, key):
    """Markdown 節内の表から、列見出しまたは行見出しが key のセルに含まれるバッククォート ID を集める。"""
    key_lower = key.lower()

    def clean(cell):
        return re.sub(r'[*_`]+', '', cell).strip().lower()

    tables, current = [], []
    for line in lines:
        stripped = line.strip()
        if stripped.startswith('|'):
            inner = stripped[1:-1] if stripped.endswith('|') and not stripped.endswith(r'\|') else stripped[1:]
            cells = [cell.strip() for cell in re.split(r'(?<!\\)\|', inner)]
            if cells and all(re.fullmatch(r':?-{1,}:?', cell) for cell in cells):
                continue
            current.append(cells)
        elif current:
            tables.append(current)
            current = []
    if current:
        tables.append(current)
    ids = set()
    for table in tables:
        if not table:
            continue
        header_cols = [i for i, cell in enumerate(table[0]) if clean(cell) == key_lower]
        if header_cols:
            for row in table[1:]:
                for i in header_cols:
                    if i < len(row):
                        ids.update(re.findall(r'`([a-z0-9][a-z0-9.-]*)`', row[i]))
        else:
            for row in table:
                if row and clean(row[0]) == key_lower:
                    for cell in row[1:]:
                        ids.update(re.findall(r'`([a-z0-9][a-z0-9.-]*)`', cell))
    return ids


def parse_doc_models(provider, pconf, text):
    """公式の文書（Markdown）からモデル ID の一覧を読む。節・表の見出しの指定があればその範囲に絞る。"""
    doc_label = pconf.get('models_doc_label', '公式の料金表')
    section = pconf.get('models_doc_section')
    if section:
        lines = _markdown_section(text, section)
        if lines is None:
            raise DocFormatError(f'{provider}: {doc_label}に「{section}」節が見つかりません（表の形が変わった可能性）')
        table_key = pconf.get('models_doc_table_key')
        ids = _markdown_table_ids(lines, table_key) if table_key else set(re.findall(r'`([a-z0-9][a-z0-9.-]*)`', '\n'.join(lines)))
    else:
        ids = set(re.findall(r'`([a-z0-9][a-z0-9.-]*)`', text))
    if not any(pattern.fullmatch(m) for pattern in pconf['channels'].values() if pattern for m in ids):
        raise DocFormatError(f'{provider}: {doc_label}から使えるモデルを読み取れません（表の形が変わった可能性）')
    return {m: {} for m in ids}


def fetch_doc_models(provider, pconf):
    """モデル一覧の API が無い会社は、公式の文書に `ID` の形で載っているものを一覧として扱う。"""
    doc_label = pconf.get('models_doc_label', '公式の料金表')
    request = urllib.request.Request(pconf['models_doc_url'], headers={
        'Accept': 'text/markdown, text/plain', 'User-Agent': 'tk.st-ai-model-watch/1.0',
    })
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            text = response.read().decode('utf-8')
    except (OSError, UnicodeError) as e:
        raise RuntimeError(f'{provider}: {doc_label}の取得に失敗: {e}') from e
    return parse_doc_models(provider, pconf, text)


def version_key(pattern, model):
    parts = [int(part) for part in re.split(r'[.-]', pattern.fullmatch(model).group(1))]
    while len(parts) > 1 and parts[-1] == 0:  # gpt-6 と gpt-6.0 を同じ版として扱う
        parts.pop()
    return tuple(parts)


def versioned_display_name(pconf, channel, model):
    # 対象は上の channels で限定した系列だけ。公式の系列名にIDの版番号を組み合わせる。
    match = pconf['channels'][channel].fullmatch(model)
    if not match:
        raise RuntimeError(f'表示名を組み立てられないモデルIDです: {model}')
    return pconf['display_name_template'].format(version=match.group(1).replace('-', '.'))


class ModelDetailsParser(HTMLParser):
    """公式ページの表を読む。モデル列と版の行を対応させ、本文や脚注からは推測しない。"""

    def __init__(self):
        super().__init__()
        self.tables = []
        self.depth = 0
        self.rows = []
        self.row = None
        self.cell = None

    def handle_starttag(self, tag, attrs):
        if tag == 'table':
            self.depth += 1
            if self.depth == 1:
                self.rows = []
        elif self.depth == 1:
            if tag == 'tr':
                self.row = []
            elif tag in ('td', 'th') and self.row is not None:
                self.cell = []

    def handle_data(self, data):
        if self.depth == 1 and self.cell is not None:
            self.cell.append(data)

    def handle_endtag(self, tag):
        if tag == 'table':
            if self.depth == 1:
                self.tables.append(self.rows)
            self.depth = max(0, self.depth - 1)
        elif self.depth == 1:
            if tag in ('td', 'th') and self.cell is not None:
                self.row.append(' '.join(''.join(self.cell).split()))
                self.cell = None
            elif tag == 'tr' and self.row is not None:
                self.rows.append(self.row)
                self.row = None


def parse_deepseek_display_name(html, model):
    parser = ModelDetailsParser()
    parser.feed(html)
    names = set()
    for rows in parser.tables:
        headers = [row for row in rows if row and row[0].upper() in ('MODEL', '模型')]
        versions = [row for row in rows if row and row[0].upper() in ('MODEL VERSION', '模型版本')]
        for header in headers:
            columns = [i for i, cell in enumerate(header[1:], 1)
                       if re.search(rf'(?<![\w.-]){re.escape(model)}(?![\w.-])', cell)]
            for row in versions:
                for column in columns:
                    if len(row) != len(header):
                        raise RuntimeError('DeepSeek: 公式のモデル詳細の列数が一致しません')
                    version = row[column]
                    if not re.fullmatch(r'DeepSeek-V\d+(?:\.\d+)*-Flash(?:-[A-Za-z0-9]+)*', version):
                        raise RuntimeError(f'DeepSeek: 公式の Flash モデル版を解釈できません: {version}')
                    names.add(version.removeprefix('DeepSeek-').replace('-', ' '))
    if len(names) != 1:
        raise RuntimeError(f'DeepSeek: {model} に対応する版を公式のモデル詳細から一意に取得できません')
    return names.pop()


def fetch_deepseek_display_name(url, model):
    request = urllib.request.Request(url, headers={
        'Accept': 'text/html', 'User-Agent': 'tk.st-ai-model-watch/1.0',
    })
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            html = response.read().decode('utf-8')
    except (OSError, UnicodeError) as e:
        raise RuntimeError(f'DeepSeek: 公式のモデル詳細の取得に失敗: {e}') from e
    return parse_deepseek_display_name(html, model)


# 正本のモデルを読む Worker を、コードから決める（会社 → Worker の表を手で持たない）。
# workers/<名前>/ の .js が aiModels.<会社>.… で読むか、aiModels[…] で会社を動的に選ぶ（magi2）なら対象
WORKER_MODEL_RE = re.compile(r'aiModels(?:\.([a-z]+)\b|\[)')


def workers_using(provider, root=REPO_ROOT):
    found = set()
    for toml in sorted((root / 'workers').glob('*/wrangler.toml')):
        for path in toml.parent.rglob('*.js'):
            if any(part in ('node_modules', '.wrangler') for part in path.parts):
                continue
            for match in WORKER_MODEL_RE.finditer(path.read_text(encoding='utf-8', errors='replace')):
                if match.group(1) in (None, provider):
                    found.add(toml.parent.name)
    return sorted(found)


def error_text(e):
    return f'{type(e).__name__ + ": " if not isinstance(e, RuntimeError) else ""}{e}'


def run_smoke(pconf, api_key, model):
    """スモークテストを1回やり直してよい形で走らせる。戻り値は (結果, 1回目の不合格の理由または None)。

    実物のモデルの答えは揺れるので、応答の中身の検査が不合格なら1回だけやり直し、2回とも不合格のときだけ失敗にする
    （2026-12-14〜16、本番に関係ない揺れで3回知らせた）。混雑・障害は post_json が再試行済みなので、やり直さない。
    """
    try:
        return pconf['smoke'](pconf['chat_url'], api_key, model), None
    except Exception as e:  # 検査の不合格・応答の形の崩れも含む
        first = error_text(e)
        if TRANSIENT_RE.search(first):
            raise
        print(f'[RETRY] {model}: 1回目は不合格のため、もう1回試します: {first[:300]}', file=sys.stderr)
    try:
        return pconf['smoke'](pconf['chat_url'], api_key, model), first
    except Exception as e:
        raise RuntimeError(f'2回とも不合格: {error_text(e)}') from e


def update_registry(summary_path=None):
    """新しい版を探し、スモークテストに通った候補だけを正本へ書く。

    確認が必要な事柄（一覧の取得失敗、停止予定、候補の不合格）は最後に例外で知らせるが、
    合格した候補の書き込みはそれとは独立に行う。レビュー用PRを他の問題で止めないため。
    """
    registry = load_registry()
    errors = validate_registry(registry)
    if errors:
        raise RuntimeError('; '.join(errors))

    report = [
        '# AIモデル更新監視レポート',
        '',
        f"確認日時: {datetime.now(timezone.utc).isoformat(timespec='seconds')}",
        '',
    ]
    changes = []
    change_items = []  # 本文の「やること」用（changes は詳しい記録用）
    problems = []  # (種類, 対象, 文)。種類は report の UPDATE_PROBLEMS を参照
    workers_to_deploy = set()

    for provider, pconf in PROVIDERS.items():
        if not pconf.get('watch', True):
            report.extend(f'- {provider}.{channel}: エイリアス `{model_id(provider, channel, registry)}`（常に最新の正式版を指すので、自動で最新版になる。スモークテストのみ）'
                          for channel in pconf['channels'])
            continue
        try:
            if pconf.get('models_doc_url'):
                api_key = os.environ.get(pconf['key_env'], '').strip()
                by_id = fetch_doc_models(provider, pconf)
            else:
                api_key = api_key_for(provider, pconf)
                by_id = fetch_models(provider, pconf, api_key)
        except DocFormatError as e:
            problems.append(('parse', provider, str(e)))
            report.append(f'- {provider}: 未確認（{e}）')
            continue
        except RuntimeError as e:
            problems.append(('list', provider, str(e)))
            report.append(f'- {provider}: 未確認（{e}）')
            continue

        for channel, pattern in pconf['channels'].items():
            label = f'{provider}.{channel}'
            entry = registry[provider][channel]
            current = model_id(provider, channel, registry)
            # 料金表から作った一覧は中身が空の辞書なので、真偽ではなく「載っているか」で判定する
            listed = current in by_id
            live = by_id.get(current) or {}
            if not listed:
                # 公式文書を一覧にしている会社は、表が古い・形が違うことがあるので、見えた ID を残して原因を追えるようにする
                seen = sorted(m for m in by_id if pattern and pattern.fullmatch(m)) if pconf.get('models_doc_url') else None
                doc_label = pconf.get('models_doc_label', '公式の料金表')
                where = f'（{doc_label}で見えた同じ系列: {", ".join(seen) or "なし"}）' if seen is not None else ''
                problems.append(('missing', label, f'{label}: 現在のモデル {current} が一覧にありません{where}'))
            elif live.get('shutdown_date') or live.get('retires_at'):
                retirement = live.get('shutdown_date') or live['retires_at']
                problems.append(('retire', label, f'{label}: {current} の停止予定日は {retirement}'))
            status = '' if listed else '（⚠ 一覧にない）'
            if pattern is None:
                report.append(f'- {label}: エイリアス `{current}`{status}')
                if not listed:
                    continue
                try:
                    display_name = fetch_deepseek_display_name(pconf['display_names_url'], current)
                    if display_name != entry.get('display_name'):
                        detail, _ = run_smoke(pconf, api_key, current)
                        changes.append(f'{label}: 表示名 `{entry.get("display_name")}` → `{display_name}`（スモークテスト合格: {detail}）')
                        change_items.append({'label': label, 'kind': 'display_name',
                                             'before': entry.get('display_name'), 'after': display_name})
                        entry['display_name'] = display_name
                        workers_to_deploy.update(workers_using(provider))
                    report.append(f'- {label}: 実モデル `{display_name}`（出典: {pconf["display_names_url"]}）')
                except RuntimeError as e:
                    problems.append(('display', label, str(e)))
                    report.append(f'- {label}: 表示名の更新を見送り（{e}）。前回の表示名を保持します。')
                continue

            # 現在のモデルが一覧から消えていても、後継の候補は探す
            newer = [m for m in by_id if pattern.fullmatch(m)
                     and version_key(pattern, m) > version_key(pattern, current)]
            if not newer:
                report.append(f'- {label}: 最新 `{current}`{status}')
                continue
            candidate = max(newer, key=lambda m: version_key(pattern, m))
            if not api_key:
                problems.append(('nokey', label, f'{label}: 新しい版 {candidate} があるが、{pconf["key_env"]} が未設定で検査できない'))
                report.append(f'- {label}: 更新候補 `{candidate}` は検査できないため見送り（現在 `{current}`{status}）')
                continue
            try:
                display_name = versioned_display_name(pconf, channel, candidate)
                detail, _ = run_smoke(pconf, api_key, candidate)
            except RuntimeError as e:
                problems.append(('candidate', label, f'{label}: 更新候補 {candidate} がスモークテストに失敗: {e}'))
                report.append(f'- {label}: 更新候補 `{candidate}` はスモークテスト失敗のため見送り（現在 `{current}`{status}）')
                continue
            entry['id'] = candidate
            entry['display_name'] = display_name
            workers_to_deploy.update(workers_using(provider))
            changes.append(f'{label}: `{current}` → `{candidate}`（スモークテスト合格: {detail}）')
            change_items.append({'label': label, 'kind': 'model', 'before': current, 'after': candidate})
            report.append(f'- {label}: 更新候補 `{current}` → `{candidate}`')

    report.extend(['', '## 変更', ''])
    if changes:
        report.extend(f'- {change}' for change in changes)
        report.extend([
            '',
            '## マージ後の反映',
            '',
            'GitHub Actionsの生成処理はmainへの反映後から新設定を使います。表示名だけの変更ではAPI用のIDは変わりません。',
        ])
        if workers_to_deploy:
            report.append(f'関係する Worker（{"・".join(sorted(workers_to_deploy))}）は、この実行の中で公開する'
                          '（正本のJSONは公開時に取り込まれる）。')
        REGISTRY_PATH.write_text(
            json.dumps(registry, ensure_ascii=False, indent=2) + '\n', encoding='utf-8', newline=''
        )
    else:
        report.append('- 変更なし')
    if problems:
        report.extend(['', '## 要確認', ''])
        report.extend(f'- {text}' for _, _, text in problems)

    print('\n'.join(report))
    write_summary(summary_path, {
        'changes': change_items,
        'workers': sorted(workers_to_deploy),
        'problems': [{'kind': kind, 'label': label, 'text': text} for kind, label, text in problems],
    })
    if problems:
        raise RuntimeError('; '.join(text for _, _, text in problems))


def write_summary(path, data):
    """週次の見張りの本文（report）に渡す結果。書き出し先が無ければ何もしない（手元の実行）。"""
    if path:
        Path(path).write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def smoke_test(summary_path=None):
    registry = load_registry()
    failures = []
    skipped = []
    retried = []  # 1回目は不合格で、やり直しで合格したもの（答えの揺れ。知らせない）
    for provider, pconf in PROVIDERS.items():
        if pconf.get('key_optional') and not os.environ.get(pconf['key_env'], '').strip():
            print(f'[SKIP] {provider}: {pconf["key_env"]} が未設定のため、スモークテストを飛ばします')
            skipped.append({'label': provider, 'reason': f'{pconf["key_env"]} が未設定'})
            continue
        try:
            api_key = api_key_for(provider, pconf)
        except RuntimeError as e:
            failures.append({'label': provider, 'model': '', 'name': '', 'error': str(e)})
            continue
        for channel in pconf['channels']:
            model = model_id(provider, channel, registry)
            name = registry[provider][channel].get('display_name') or model
            try:
                detail, first = run_smoke(pconf, api_key, model)
            except Exception as e:  # 1社の失敗で、残りの会社の確認を止めない
                failures.append({'label': f'{provider}.{channel}', 'model': model, 'name': name, 'error': error_text(e)})
                continue
            if first:
                retried.append({'label': f'{provider}.{channel}', 'model': model, 'name': name, 'error': first})
            print(f'[OK] {provider}.{channel}: {model}（{detail}）' + (f'（1回目は不合格: {first[:200]}）' if first else ''))
    write_summary(summary_path, {'failures': failures, 'skipped': skipped, 'retried': retried})
    if failures:
        raise RuntimeError('; '.join(f'{f["label"]} ({f["model"]}): {f["error"]}' if f['model'] else f['error']
                                     for f in failures))


# ---- 週次の見張りの本文（PR・Issue。通知メールにもなる） ----
# 読む人が最初の数行で「何をすればよいか」を分かるように、結論 → やること → 様子見 → 詳しい記録 の順に書く。
# 詳しい記録（各社の結果・スモークテストのログ）は従来の出力をそのまま折りたたんで末尾に付ける。

# 混雑・障害による失敗。post_json は再試行してから諦めるので、それでも残ったものを「様子見」にする
TRANSIENT_RE = re.compile(r'HTTP (?:408|429|5\d\d)\b|TypeSafe HTTP (?:429|5\d\d)\b|接続エラー|timed out|タイムアウト')

# スモークテストのエラー文の手がかり → 本番で同じ呼び出しをしている機能（AI_MODELS.md「スモークテストの中身」の要約）
SMOKE_AREAS = (
    ('--validate-verifier-smoke', 'MAGI の Web 検索の答えを出典と照合する処理'),
    ('--validate-research-smoke', 'MAGI の Web 検索'),
    ('--validate-site-smoke', 'MAGI と 404 のページ選び'),
    ('議題化', 'MAGI の採決の議題づくり'),
    ('討議の判定', 'MAGI の討議を続けるかの判定'),
    ('画像付き分類', 'MAGI の画像・PDF付きの発言の分類（通信の失敗なら本番は文字だけで分類し直すが、答えの外れはそのまま使う。画像を送るのをやめるには Worker の CLASSIFY_IMAGES_ENABLED を false にする）'),
)

# 更新の確認で見つかった事柄。(様子見なら True, 見出し, 説明)
UPDATE_PROBLEMS = {
    'missing': (False, '使っているモデルが各社の一覧から消えた',
                'まもなく呼べなくなる可能性が高い。後継のモデルへ切り替える'),
    'retire': (False, '使っているモデルに停止予定日が付いた',
               '停止日までに後継のモデルへ切り替える'),
    'list': (True, 'モデルの一覧を取れなかった',
             '各社の一時的な障害のことが多い。今回は新しい版の有無を確かめられていない'),
    'parse': (False, '公式ページからモデル一覧を読み取れなかった',
              'ページの見出しや表の形が変わった可能性が高い。取り込み方を直す'
              '（このお知らせを Claude Code に渡して調べさせればよい）'),
    'candidate': (False, '新しい版が検査に通らず、切り替えられていない',
                  'いまのモデルはそのまま動いている。新しい版に合わせて検査か呼び出し方を直す必要があるか調べる'
                  '（このお知らせを Claude Code に渡して調べさせればよい）'),
    'display': (True, 'DeepSeek の表示名を確かめられなかった',
                '前回の表示名のまま。公式ページの形が変わった可能性がある'),
    'nokey': (False, '新しい版があるが、検査用のキーが無いので切り替えられない',
              'リポジトリの Secret にキーを登録する（Worker の secret と同じ値でよい）。登録すれば次の確認で自動で切り替わる'),
}


def read_summary(path):
    """書き出された結果を読む。無い・壊れているときは None（その段階が途中で止まった）。"""
    try:
        return json.loads(Path(path).read_text(encoding='utf-8')) if path else None
    except (OSError, json.JSONDecodeError):
        return None


def classify(update, smoke, applied=False):
    """結果を「やること・様子見・自動で済んだこと・参考」に分ける。update・smoke は書き出された結果（途中で止まったら None）。
    applied は、検査に合格した切り替えを main へ反映できたか（本人指定 2026-12-15: 新しいモデルへは確認なしで切り替える）。
    お知らせを出すのは「やること」があるときだけ（様子見だけなら記録に残すだけ）。"""
    todo, watch, done, fine = [], [], [], []

    if update is None:
        todo.append(('新しい版の確認が途中で止まった',
                     ['正本の形式の誤りなどで最後まで動かなかった。下の「詳しい記録」の最後のエラーを見る'
                      '（このお知らせを Claude Code に渡して調べさせればよい）']))
    elif update['changes']:
        lines = []
        for c in update['changes']:
            what = '表示名' if c['kind'] == 'display_name' else 'モデル'
            lines.append(f'{c["label"]} の{what}: `{c["before"]}` → `{c["after"]}`（新しい方で検査に合格済み）')
        names = '・'.join(update['workers'])
        if applied:
            lines.append(f'main に反映し、{names} の公開を始めた。公開できなかったら別にお知らせする' if names
                         else 'main に反映した（GitHub Actions の処理は次の実行から新しい設定を使う）')
            done.append(('新しいモデルへ切り替えた', lines))
        else:
            lines.append('この実行の記録（下の URL）で、main への push で止まった理由を見る'
                         '（このお知らせを Claude Code に渡して調べさせればよい）')
            todo.append(('新しいモデルへの切り替えを main に反映できなかった', lines))

    if smoke is None:
        todo.append(('いまのモデルの検査が途中で止まった',
                     ['下の「詳しい記録」の最後のエラーを見る（このお知らせを Claude Code に渡して調べさせればよい）']))
    else:
        for f in smoke['failures']:
            who = f'{f["name"]}（`{f["model"]}`）' if f['model'] else f['label']
            error = f['error'] if len(f['error']) <= 600 else f['error'][:600] + '…'
            if TRANSIENT_RE.search(f['error']):
                watch.append((f'{who} の検査が混雑・障害で失敗した',
                              ['再試行しても通らなかった。各社の一時的な障害のことが多いので、来週もう一度確かめる',
                               f'エラー: `{error}`']))
                continue
            area = next((name for key, name in SMOKE_AREAS if key in f['error']), None)
            impact = (f'本番の「{area}」で同じ失敗が起きうる' if area
                      else '本番で同じ呼び出しをしている機能で失敗が起きうる（どこかは .github/AI_MODELS.md の表）')
            todo.append((f'{who} がいまの検査に通らない → 原因を調べる',
                         [impact, 'このお知らせを Claude Code に渡して調べさせればよい', f'エラー: `{error}`']))
        fine.extend(f'{s["label"]}: {s["reason"]}のため検査を省略' for s in smoke['skipped'])
        fine.extend(f'{r["name"]}（`{r["model"]}`）: 1回目は不合格、やり直しで合格（答えの揺れ）: `{r["error"][:300]}`'
                    for r in smoke.get('retried', []))

    for p in (update or {}).get('problems', []):
        transient, heading, note = UPDATE_PROBLEMS.get(p['kind'], (False, '確認が必要', ''))
        if TRANSIENT_RE.search(p['text']):  # 混雑・障害で確かめられなかったものは、種類を問わず様子見
            transient, heading, note = True, '混雑・障害で確かめられなかった', '再試行しても通らなかった。来週もう一度確かめる'
        item = (f'{p["label"]}: {heading}', [note, f'詳細: {p["text"]}'] if note else [f'詳細: {p["text"]}'])
        (watch if transient else todo).append(item)
    return todo, watch, done, fine


def build_report(update, smoke, applied=False, update_log='', smoke_log=''):
    """結果から本文を組み立てる（結論 → やること → 様子見 → 自動で済んだこと → 参考 → 詳しい記録）。"""
    todo, watch, done, fine = classify(update, smoke, applied)

    if todo:
        verdict = f'対応が必要なものが {len(todo)} 件あります' + (f'（ほかに様子見 {len(watch)} 件）' if watch else '')
    elif watch:
        verdict = f'すぐの対応は不要です。様子見が {len(watch)} 件あります'
    else:
        verdict = '対応は不要です'

    out = ['# AIモデルの週次確認', '', f'**結論: {verdict}。**', '']
    if todo:
        out += ['## やること', '']
        for i, (heading, lines) in enumerate(todo, 1):
            out.append(f'{i}. **{heading}**')
            out += [f'    - {line}' for line in lines]
        out.append('')
    if watch:
        out += ['## 様子見でよいもの（対応不要。来週もう一度確かめる）', '']
        for heading, lines in watch:
            out.append(f'- **{heading}**')
            out += [f'    - {line}' for line in lines]
        out.append('')
    if done:
        out += ['## 自動で済んだこと（対応不要）', '']
        for heading, lines in done:
            out.append(f'- **{heading}**')
            out += [f'    - {line}' for line in lines]
        out.append('')
    if fine:
        out += ['## 参考', ''] + [f'- {line}' for line in fine] + ['']
    log = '\n\n'.join(part.strip() for part in (update_log, smoke_log) if part and part.strip())
    if log:
        # 記録の見出し（#）が本文の見出しと並ばないように、一段下げる
        log = re.sub(r'^(#+) ', lambda m: '#' * min(len(m.group(1)) + 2, 6) + ' ', log, flags=re.MULTILINE)
        out += ['<details><summary>詳しい記録（各社の結果とスモークテストのログ）</summary>', '', log, '', '</details>', '']
    return '\n'.join(out)


def build_deploy_notice(held, failed, plan_failed, sha, run_url):
    """新しいモデルは main に入ったが、Worker を本番に出せなかったときのお知らせの本文。

    held は ai-model-deploy-plan.mjs が見送った Worker（理由 pending: 本番に出していない変更が main にある、
    unknown: 本番の版から公開したコミットを読めない）、failed は公開の途中で失敗した Worker。
    """
    deploy_hint = '出してよければ、Actions の「Deploy Worker」で選んで公開する（新しいモデルも一緒に出る）'
    todo = []
    if plan_failed:
        todo.append(('自動で公開してよいかを確かめられなかったので、どの Worker も公開していない',
                     ['本番の版を Cloudflare から読む段階か、組み立ての段階で止まった。実行の記録を見る'
                      '（このお知らせを Claude Code に渡して調べさせればよい）', deploy_hint]))
    for h in held:
        if h['reason'] == 'pending':
            files = '、'.join(f'`{f}`' for f in h['files'])
            todo.append((f'{h["worker"]} に、まだ本番に出していない変更があるので、自動では公開しなかった',
                         [f'その変更: {files}', 'まだ出せない変更なら、出せるようになったときに公開すればよい。' + deploy_hint]))
        else:
            todo.append((f'{h["worker"]} の本番の版から、公開したコミットを読めなかったので、自動では公開しなかった',
                         ['手元から公開した版などで記録が無いため、出すつもりのない変更が混ざらないか確かめられない',
                          'main のいまの状態を出してよければ公開する。「Deploy Worker」で出せば記録が残り、次からは自動で公開できる']))
    if failed:
        # 公開は Worker ごとに並べて走るが、結果はまとめてしか受け取れないので、どれが失敗したかは実行の記録で見る
        todo.append((f'{"・".join(failed)} の公開が途中で止まった（{"どれが止まったかは" if len(failed) > 1 else "止まった段階は"}実行の記録で見る）',
                     ['MAGI Chat Gate か公開のどちらで止まったかを見る（このお知らせを Claude Code に渡して調べさせればよい）',
                      'その間に手で別の版を公開していたときは、古いコードで上書きしないように止めている（記録に production_changed と出る）',
                      'まだ新しいモデルが出ていなければ、直してから Actions の「Deploy Worker」で公開する（止まった実行のやり直しは、判断したときの版と合わずにまた止まることがある）']))
    names = '・'.join(sorted({h['worker'] for h in held} | set(failed))) or '関係する Worker'
    # 途中で止まった Worker は、その間に手で公開した版に新しいモデルが入っていることがあるので、本番が前のモデルとは言い切らない
    conclusion = (f'確認が必要です。新しいモデルは main に入りましたが、{names} を自動で公開できませんでした。' if failed else
                  f'対応が必要です。新しいモデルは main に入りましたが、{names} は本番に出ていません（本番は前のモデルのまま）。')
    out = ['# AIモデルの切り替えの公開', '', f'**結論: {conclusion}**',
           '', '## やること', '']
    for i, (heading, lines) in enumerate(todo, 1):
        out.append(f'{i}. **{heading}**')
        out += [f'    - {line}' for line in lines]
    out += ['', f'反映したコミット: {sha}', f'実行の記録: {run_url}', '']
    return '\n'.join(out)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('check', help='正本の形式と、モデルIDの直書きがないことを検査する')
    update = sub.add_parser('update', help='モデル一覧と公式のモデル詳細から新しい版・表示名を探し、スモークテストに通れば正本を更新する')
    update.add_argument('--summary-out', help='週次の見張り用に、結果を JSON で書き出す先')
    smoke = sub.add_parser('smoke', help='正本のモデルで実運用の呼び出し方を最小リクエストで試す')
    smoke.add_argument('--summary-out', help='週次の見張り用に、結果を JSON で書き出す先')
    report = sub.add_parser('report', help='update・smoke の結果から、結論を先頭に置いた PR・Issue の本文を出す')
    report.add_argument('--update', help='update --summary-out の JSON')
    report.add_argument('--smoke', help='smoke --summary-out の JSON')
    report.add_argument('--update-log', help='update の出力（詳しい記録として末尾に付ける）')
    report.add_argument('--smoke-log', help='smoke の出力（同上）')
    report.add_argument('--applied', action='store_true', help='検査に合格した切り替えを main へ反映できた')
    report.add_argument('--status-out', help='知らせるか（todo: やることがある／quiet: 様子見だけか無し）を書き出す先')
    notice = sub.add_parser('deploy-notice', help='Worker を本番に出せなかったときのお知らせの本文を出す')
    notice.add_argument('--held', default='[]', help='ai-model-deploy-plan.mjs の held（JSON）')
    notice.add_argument('--failed', default='[]', help='公開に失敗した Worker（JSON）')
    notice.add_argument('--plan-failed', action='store_true', help='公開してよいかを確かめる段階が失敗した')
    notice.add_argument('--sha', default='')
    notice.add_argument('--run-url', default='')
    args = parser.parse_args()

    try:
        if args.command == 'check':
            return run_check()
        if args.command == 'update':
            update_registry(args.summary_out)
            return run_check(quiet=True)
        if args.command == 'report':
            def text(path):
                try:
                    return Path(path).read_text(encoding='utf-8') if path else ''
                except OSError:
                    return ''
            update, smoke = read_summary(args.update), read_summary(args.smoke)
            print(build_report(update, smoke, args.applied, text(args.update_log), text(args.smoke_log)))
            if args.status_out:
                Path(args.status_out).write_text('todo' if classify(update, smoke, args.applied)[0] else 'quiet', encoding='utf-8')
            return 0
        if args.command == 'deploy-notice':
            print(build_deploy_notice(json.loads(args.held or '[]'), json.loads(args.failed or '[]'),
                                      args.plan_failed, args.sha, args.run_url))
            return 0
        smoke_test(args.summary_out)
        return 0
    except RuntimeError as e:
        print(f'[ERROR] {e}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
