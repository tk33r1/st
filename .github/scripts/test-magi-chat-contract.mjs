import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {checkContract, checkTurnMessages, checkSavedChat, root} from './magi-chat-contract.mjs';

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

test('保存復元: 最後の回答が正しくても履歴・表示の欠落、重複、順序や役割の違いを拒む', () => {
  const questions = ['A', 'B'];
  const all = [['user', 'A'], ['assistant', 'ANSWER-A'], ['user', 'B'], ['assistant', 'ANSWER-B']];
  checkSavedChat(questions, all, all);
  for (const broken of [all.slice(2), [all[0], ...all], [all[1], all[0], ...all.slice(2)],
    [['assistant', 'A'], ...all.slice(1)], [['user', 'X'], ...all.slice(1)]]) {
    assert.throws(() => checkSavedChat(questions, broken, all), /履歴/);
    assert.throws(() => checkSavedChat(questions, all, broken), /表示/);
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
