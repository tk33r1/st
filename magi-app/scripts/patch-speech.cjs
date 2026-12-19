// 8.0.0 に確定・エラー・認識回の印と音量通知を追加し、stopのPromiseを解決する。
// npm ciのたび同じパッチを当て、対応しない版・変更済みのソースでは止める。
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const base = path.resolve(__dirname, '../node_modules/@capacitor-community/speech-recognition');
if (JSON.parse(fs.readFileSync(path.join(base, 'package.json'))).version !== '8.0.0') throw new Error('Unexpected speech plugin version');
const file = path.join(base, 'android/src/main/java/com/getcapacitor/community/speechrecognition/SpeechRecognition.java');
let source = fs.readFileSync(file, 'utf8');
const marker = '// MAGI: distinguish final results and recognition errors';
const changes = source.includes(marker) ? [] : [
    ['public void onError(int error) {', 'public void onError(int error) {\n            ' + marker + '\n            JSObject event = new JSObject(); event.put("code", error);\n            notifyListeners("recognitionError", event);'],
    ['ret.put("matches", jsArray);', 'ret.put("matches", jsArray);\n                        ret.put("final", true);']
];
changes.push(
    // 同じ認識器から音量だけを受け取る。音量を返さないサービスでも発話の開始・終了を区別する。
    ['public void onReadyForSpeech(Bundle params) {}', `public void onReadyForSpeech(Bundle params) { voiceSignal("ready", 0); }

        private void voiceSignal(String phase, float rms) {
            if (this.call == null || !Float.isFinite(rms)) return;
            JSObject event = new JSObject();
            event.put("sessionId", this.call.getString("sessionId", ""));
            event.put("phase", phase);
            event.put("rms", (double) rms);
            SpeechRecognition.this.notifyListeners("voiceSignal", event);
        }`],
    ['public void onRmsChanged(float rmsdB) {}', 'public void onRmsChanged(float rmsdB) { voiceSignal("level", rmsdB); }'],
    ['public void onBeginningOfSpeech() {', 'public void onBeginningOfSpeech() {\n            voiceSignal("speech", 0);'],
    ['public void onEndOfSpeech() {', 'public void onEndOfSpeech() {\n            voiceSignal("end", 0);'],
    ['event.put("code", error);', 'event.put("code", error); event.put("sessionId", this.call.getString("sessionId", ""));'],
    ['ret.put("final", true);', 'ret.put("final", true);\n                        ret.put("sessionId", this.call.getString("sessionId", ""));'],
    // 前の認識回の終了通知で、次の認識器を停止したり状態を上書きしたりしない。
    ['private SpeechRecognizer speechRecognizer;', 'private SpeechRecognizer speechRecognizer;\n    private SpeechRecognitionListener activeListener;'],
    ['if (speechRecognizer != null) {', 'activeListener = null;\n                        if (speechRecognizer != null) {'],
    ['listener.setCall(call);', 'activeListener = listener;\n                        previousPartialResults = new JSONArray();\n                        listener.setCall(call);'],
    // 認識器は破棄せず使い回す。Android 12以降はアプリごとに system 側の接続が1本で、破棄するとその接続が少し遅れて切れる。
    // 直後に始めた次の認識がその切断を受け、開始直後に接続切れ(11)で終わっていた（2026-12-20、端末のログで確認）。
    [`                        if (speechRecognizer != null) {
                            speechRecognizer.cancel();
                            speechRecognizer.destroy();
                            speechRecognizer = null;
                        }

                        speechRecognizer = SpeechRecognizer.createSpeechRecognizer(bridge.getActivity());`, `                        if (speechRecognizer != null) {
                            speechRecognizer.cancel();
                        } else {
                            speechRecognizer = SpeechRecognizer.createSpeechRecognizer(bridge.getActivity());
                        }`],
    ['SpeechRecognition.this.lock.lock();\n                        SpeechRecognition.this.listening(false);', 'SpeechRecognition.this.lock.lock();\n                        if (activeListener != this) return;\n                        SpeechRecognition.this.listening(false);'],
    ['public void onError(int error) {\n            ' + marker, 'public void onError(int error) {\n            if (activeListener != this) return;\n            ' + marker],
    ['SpeechRecognition.this.stopListening();\n            String errorMssg', 'SpeechRecognition.this.listening(false);\n            String errorMssg'],
    // 中止は確定結果を待たずに認識器をキャンセルする。停止は従来どおり結果を受け取る。
    [/stopListening\(\);(?:\n            call\.resolve\(\);)?\n        } catch \(Exception ex\)/, 'stopListening(call.getBoolean("cancel", false));\n            call.resolve();\n        } catch (Exception ex)'],
    ['private void stopListening() {', 'private void stopListening(boolean cancel) {'],
    ['if (SpeechRecognition.this.listening) {', 'if (cancel && speechRecognizer != null) {\n                        activeListener = null;\n                        speechRecognizer.cancel();\n                        SpeechRecognition.this.listening(false);\n                    } else if (SpeechRecognition.this.listening) {'],
    ['ret.put("matches", previousPartialResults);', 'ret.put("matches", previousPartialResults);\n                    ret.put("sessionId", this.call.getString("sessionId", ""));']
);
for (const [from, to] of changes) {
  if (source.includes(to)) continue;
  if (source.split(from).length !== 2) throw new Error('Speech patch no longer matches');
  source = source.replace(from, to);
}
if (source !== fs.readFileSync(file, 'utf8')) fs.writeFileSync(file, source);
console.log('Speech patch: ' + crypto.createHash('sha256').update(source).digest('hex'));
