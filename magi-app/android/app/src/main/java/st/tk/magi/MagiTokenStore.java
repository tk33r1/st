package st.tk.magi;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.Base64;
import javax.crypto.AEADBadTagException;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * tk.st のアカウントの合い鍵の置き場所。Android Keystore の鍵で暗号にして、アプリの保存領域に置く
 * （EncryptedSharedPreferences は非推奨で、公式の勧めは Keystore を直接使うこと）。
 * 鍵は端末の外に取り出せないので、保存領域の写しだけを持ち出しても、合い鍵は読めない。
 */
final class MagiTokenStore {
    /** 暗号にする・戻す。試験では、端末の Keystore の代わりを渡す。 */
    interface Vault {
        byte[] seal(byte[] plain) throws Exception;
        /** もう戻せないと分かったときは Lost。ほかの失敗は、一時のものかもしれない（Keystore は別のプロセスで動く）。 */
        byte[] open(byte[] sealed) throws Exception;
        /** 鍵を捨てる。次に暗号にするとき、新しく作る。 */
        void reset() throws Exception;
    }
    static final class Lost extends Exception {}
    // PLAIN は、7.8.3 までの版が置いた形。Keystore を使えない端末でも、この形のまま使う
    static final String PLAIN = "token", SEALED = "sealed";
    // 画面が作り直されると、前の画面の通信が残ったまま2つ目ができる。同じ保存先と鍵を使うので、まとめて1つずつにする
    private static final Object LOCK = new Object();
    private static final int PATIENCE = 3;
    private final SharedPreferences prefs;
    private final Vault vault;
    private int misses;

    MagiTokenStore(Context context, String name) { this(context.getSharedPreferences(name, Context.MODE_PRIVATE), new KeystoreVault(name)); }
    MagiTokenStore(SharedPreferences prefs, Vault vault) { this.prefs = prefs; this.vault = vault; }

    /**
     * 合い鍵。無いときと、もう戻せないときは null（サインアウトしているのと同じに見え、入り直せる。会話は消えない）。
     * 一時の失敗かもしれないときは IOException で、呼ぶ側は通信の失敗と同じに扱う。続けて PATIENCE 回を超えたら null にして、入り直せるようにする。
     */
    String read() throws IOException {
        synchronized (LOCK) {
            String sealed = prefs.getString(SEALED, null), plain = prefs.getString(PLAIN, null);
            if (sealed == null) {
                if (plain != null) save(plain); // 前の版の合い鍵を、入り直さずに暗号の形へ移す
                return plain;
            }
            try { String token = open(sealed); misses = 0; return token; }
            catch (Lost error) { return null; }
            catch (Exception error) { if (++misses > PATIENCE) return null; throw new IOException("keystore", error); }
        }
    }
    /** 保存できたら true。暗号にできない端末では、アプリの保存領域にそのまま置く（ほかのアプリからは読めない）。次に読むときに、もう一度暗号にしてみる。 */
    boolean save(String token) {
        synchronized (LOCK) {
            String sealed = seal(token);
            return sealed == null
                ? prefs.edit().putString(PLAIN, token).remove(SEALED).commit()
                : prefs.edit().putString(SEALED, sealed).remove(PLAIN).commit();
        }
    }
    /** 渡した合い鍵が今のものなら捨てる（待っている間に入り直していたら、新しい方は残す）。いま読めなければ残し、次に使って断られたときに捨てる。 */
    void forget(String token) {
        synchronized (LOCK) {
            try { if (token.equals(read())) prefs.edit().remove(PLAIN).remove(SEALED).commit(); }
            catch (IOException ignored) {}
        }
    }

    private String seal(String token) {
        for (int i = 0; i < 2; i++) try {
            if (i > 0) vault.reset(); // 鍵が壊れていることがある。前の中身は置き換えるので、鍵ごと作り直す
            String sealed = Base64.getEncoder().encodeToString(vault.seal(token.getBytes(StandardCharsets.UTF_8)));
            if (token.equals(open(sealed))) return sealed; // 戻せることを確かめてから、元の形を消す
        } catch (Exception ignored) {}
        return null;
    }
    private String open(String sealed) throws Exception { return new String(vault.open(Base64.getDecoder().decode(sealed)), StandardCharsets.UTF_8); }

    /** 形は公式の KeyGenParameterSpec の AES/GCM の例のとおり。先頭の12バイトは、Keystore が毎回作る IV。 */
    private static final class KeystoreVault implements Vault {
        private static final String STORE = "AndroidKeyStore", MODE = "AES/GCM/NoPadding";
        private static final int IV = 12;
        private final String alias;
        KeystoreVault(String alias) { this.alias = alias; }

        private static KeyStore store() throws Exception { KeyStore store = KeyStore.getInstance(STORE); store.load(null); return store; }
        private SecretKey create() throws Exception {
            KeyGenerator maker = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE);
            maker.init(new KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build());
            return maker.generateKey();
        }
        @Override public byte[] seal(byte[] plain) throws Exception {
            SecretKey key = (SecretKey) store().getKey(alias, null);
            Cipher cipher = Cipher.getInstance(MODE);
            cipher.init(Cipher.ENCRYPT_MODE, key == null ? create() : key);
            byte[] iv = cipher.getIV(), body = cipher.doFinal(plain);
            if (iv.length != IV) throw new GeneralSecurityException("iv");
            byte[] sealed = Arrays.copyOf(iv, IV + body.length);
            System.arraycopy(body, 0, sealed, IV, body.length);
            return sealed;
        }
        @Override public void reset() throws Exception { store().deleteEntry(alias); }
        @Override public byte[] open(byte[] sealed) throws Exception {
            SecretKey key = (SecretKey) store().getKey(alias, null);
            if (key == null) throw new Lost();
            Cipher cipher = Cipher.getInstance(MODE);
            try {
                cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, sealed, 0, IV));
                return cipher.doFinal(sealed, IV, sealed.length - IV);
            } catch (AEADBadTagException | KeyPermanentlyInvalidatedException error) { throw new Lost(); }
        }
    }
}
