// 文字列・バイト列の小さな共通処理（I/O を持たない）。

// 文字列の UTF-8 でのバイト数。複製を作らずに数える（不正なサロゲートは1バイト少なく数えるが、上限の判定には足りる。
// JSON.stringify の出力と、バイト列から復号した文字列には不正なサロゲートが無いので、そこでは正確）
export function utf8Length(text) {
  let bytes = text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c > 0x7f) bytes += c > 0x7ff && (c < 0xd800 || c > 0xdfff) ? 2 : 1;
  }
  return bytes;
}

// バイト列（ArrayBuffer・Uint8Array）を小文字の16進文字列にする
export const hex = buf => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
