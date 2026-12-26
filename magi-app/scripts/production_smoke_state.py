"""本番の画面を順に観測する。過去の回答や入力本文は成功と数えない。"""
import re


def find(rows, id):
    return next((n for n in rows if n.get('resource-id') == id), None)


# カスタム指示の欄の例文（agentPersonalizationFormHTML の placeholder）
INSTRUCTION_PLACEHOLDERS = ['How would you like MAGI to respond?', '例：簡潔に、結論から回答']
# app.js の agent-who。利用者の発言も同じ agent-log の中にある。
REPLY_HEADING = '✦ Shinya Takeda'
THINKING_TIME = re.compile(r'Thought for [0-9]+s|[0-9]+秒考えました')


def is_normal_chat(rows, button):
    # WebView が一時チャットでも checked=false を返す場合に備え、切替先の名前も照合する。
    if button is None or button.get('checked') != 'false':
        return False
    label = button.get('content-desc')
    if label:
        return label in ['Temporary chat', '一時チャット']
    # ボタンの名前を空で返す端末がある（2026-12-26、S25 の WebView 159）。画面上部の題で見分ける。
    # app.js の setAgentTitle は、一時チャットの題を必ず「一時チャット」にする。題も読めなければ通常とみなさない。
    title = find(rows, 'bar-title')
    text = (title.get('text') or '').strip() if title is not None else ''
    return bool(text) and text not in ['Temporary chat', '一時チャット']


def matches_reply(texts, question, marker):
    # 質問と回答者名の間には、3人格のカードが開いたまま残る。人格が印をそのまま書いても、統合の回答には数えない。
    if texts.count(REPLY_HEADING) != 1:
        return False
    heading = texts.index(REPLY_HEADING)
    # 回答者名と本文の間には、app.js の計時表示だけが入る。
    # 別の回答の後で利用者が印を送っても、今回の回答には数えない。
    answer = [t for t in texts[heading + 1:] if t and not THINKING_TIME.fullmatch(t)]
    return texts.index(question) < heading and answer[:1] == [marker] and marker not in answer[1:]


class SmokeObservation:
    def __init__(self, marker):
        self.marker = marker
        self.question = 'Reply with exactly this word: ' + marker
        self.settings_on = self.prepared = self.sending = False
        self._saw_on = self._closed_after_on = False

    def observe(self, rows):
        toggle, instructions = find(rows, 'personal-enabled'), find(rows, 'personal-instructions')
        if toggle is not None or instructions is not None:
            self.prepared = self.sending = False
            if toggle is not None:
                # 7.6.9以前：WebViewがrole=switchをcheckable=falseで出す端末は、実際の状態を含む可視ラベルで照合する。
                label = find(rows, 'personal-enabled-label')
                state_text = label.get('text') if label is not None else toggle.get('content-desc')
                on = toggle.get('checked') == 'true' or (toggle.get('checkable') == 'false'
                        and state_text in ['Personalization: on', 'パーソナライズ: オン'])
            else:
                # 切り替えの無い版（2026-12-20以降）：カスタム指示が入っていれば使う。空の欄に出る例文は入力と数えない
                text = (instructions.get('text') or '').strip()
                on = bool(text) and text not in INSTRUCTION_PLACEHOLDERS
            if not on:
                self.settings_on = self._saw_on = self._closed_after_on = False
            elif self._saw_on and self._closed_after_on:
                self.settings_on = True
            else:
                self._saw_on = True
            return False
        if self._saw_on:
            self._closed_after_on = True
        if not self.settings_on:
            return False
        temporary, field, send = (find(rows, id) for id in ['btn-temporary-agent', 'agent-input', 'agent-send'])
        if not is_normal_chat(rows, temporary) or field is None or send is None:
            self.prepared = self.sending = False
            return False
        log = find(rows, 'agent-log')
        texts = [n.get('text', '').strip() for n in log.iter('node')] if log is not None else []
        draft = field.get('text', '')
        action = send.get('content-desc')
        idle = action in ['Send', '送信']
        if idle and draft == self.question:
            if any(n.get('text') == self.marker for n in rows) or self.question in texts or REPLY_HEADING in texts:
                raise ValueError('送信前から質問または回答がある')
            self.prepared = True
            self.sending = False
            return False
        # 固定文の編集や別の会話への移動後に、以前の準備・送信を使い回さない。
        if draft or not self.prepared or texts.count(self.question) != 1:
            self.prepared = self.sending = False
            return False
        if action in ['Stop', '停止', 'Show all now', 'すぐに全部表示']:
            self.sending = True
            return False
        complete = idle and self.sending and matches_reply(texts, self.question, self.marker)
        self.prepared = self.sending = False
        return complete
