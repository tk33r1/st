import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {checkContract, checkTurnMessages, root} from './magi-chat-contract.mjs';

test('合成会話: 初回は履歴なし、継続は同じ会話の直前の質問と回答だけを認める', () => {
  const first = {role: 'user', content: 'FIRST'}, second = {role: 'user', content: 'SECOND'};
  const answer = {role: 'assistant', content: 'ANSWER-FIRST', mode: 'fact'};
  checkTurnMessages([first], 'FIRST');
  checkTurnMessages([first, answer, second], 'SECOND', 'FIRST');
  assert.throws(() => checkTurnMessages([first, answer, second], 'SECOND'));
  for (const messages of [[second], [first, {...answer, content: 'WRONG-ANSWER'}, second],
    [second, answer, second], [first, answer, answer, second], [answer, first, second]]) {
    assert.throws(() => checkTurnMessages(messages, 'SECOND', 'FIRST'), /直前の回答/);
  }
});

test('公開契約: Worker・Web・PWA・Javaの受信イベントが一致する', () => checkContract());
test('公開契約: 今回のsession取りこぼしを再導入すると公開を拒否する', () => {
  assert.throws(() => checkContract(p => {
    const text = readFileSync(resolve(root, p), 'utf8');
    return p.endsWith('MagiConversationService.java') ? text.replace('session|classification', 'classification') : text;
  }), /不一致/);
});
test('公開契約: 一覧の形式変更で検査を黙って飛ばさない', () => {
  assert.throws(() => checkContract(p => p === 'index.html' ? '' : readFileSync(resolve(root, p), 'utf8')), /見つからない/);
});
