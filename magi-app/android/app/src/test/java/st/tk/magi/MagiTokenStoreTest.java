package st.tk.magi;

import android.content.SharedPreferences;
import java.security.UnrecoverableKeyException;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;
import java.util.Set;
import org.junit.Test;
import static org.junit.Assert.*;

public class MagiTokenStoreTest {
    private static final String TOKEN = "t".repeat(43), OTHER = "o".repeat(43);
    /** 端末の Keystore の代わり。key を替えると前の分を読めなくなり、fails の回数だけ失敗する。 */
    private static final class FakeVault implements MagiTokenStore.Vault {
        byte key = 7; int fails; boolean broken, damaged;
        private byte[] turn(byte[] data) { byte[] out = data.clone(); for (int i = 0; i < out.length; i++) out[i] ^= key; return out; }
        private void check() { if (broken || fails-- > 0) throw new IllegalStateException("keystore"); }
        @Override public byte[] seal(byte[] plain) throws Exception { check(); if (damaged) throw new UnrecoverableKeyException("damaged"); byte[] out = Arrays.copyOf(turn(plain), plain.length + 1); out[plain.length] = key; return out; }
        @Override public void reset() { damaged = false; key++; }
        @Override public byte[] open(byte[] sealed) throws Exception {
            check();
            if (sealed[sealed.length - 1] != key) throw new MagiTokenStore.Lost();
            return turn(Arrays.copyOf(sealed, sealed.length - 1));
        }
    }
    private final Prefs prefs = new Prefs();
    private final FakeVault vault = new FakeVault();
    private MagiTokenStore store() { return new MagiTokenStore(prefs, vault); }

    @Test public void keepsOnlyTheSealedForm() throws Exception {
        assertNull(store().read());
        assertTrue(store().save(TOKEN));
        assertEquals(Set.of(MagiTokenStore.SEALED), prefs.values.keySet());
        assertFalse(prefs.values.toString().contains(TOKEN));
        assertEquals(TOKEN, store().read());
    }
    @Test public void movesTheTokenOfOlderVersionsWithoutSigningInAgain() throws Exception {
        prefs.values.put(MagiTokenStore.PLAIN, TOKEN);
        assertEquals(TOKEN, store().read());
        assertEquals(Set.of(MagiTokenStore.SEALED), prefs.values.keySet());
        assertEquals(TOKEN, store().read());
    }
    @Test public void staysSignedInWhereTheKeystoreDoesNotWork() throws Exception {
        vault.broken = true;
        assertTrue(store().save(TOKEN));
        assertEquals(TOKEN, store().read());
        assertEquals(Set.of(MagiTokenStore.PLAIN), prefs.values.keySet());
        // 使えるようになったら、次に読むときに暗号の形へ移す
        vault.broken = false;
        assertEquals(TOKEN, store().read());
        assertEquals(Set.of(MagiTokenStore.SEALED), prefs.values.keySet());
    }
    @Test public void replacesADamagedKeyInsteadOfFallingBackToPlain() throws Exception {
        store().save(TOKEN); vault.damaged = true;
        assertTrue(store().save(OTHER));
        assertEquals(Set.of(MagiTokenStore.SEALED), prefs.values.keySet()); assertEquals(OTHER, store().read());
    }
    @Test public void waitsForABusyKeystoreAndKeepsWhatItCannotRead() throws Exception {
        store().save(TOKEN);
        vault.fails = 2; assertEquals(TOKEN, store().read());
        vault.broken = true; assertNull(store().read()); assertTrue(prefs.values.containsKey(MagiTokenStore.SEALED));
        store().forget(TOKEN); assertTrue(prefs.values.containsKey(MagiTokenStore.SEALED));
        vault.broken = false; assertEquals(TOKEN, store().read());
        // サインアウトしたら、読めないものも残さない
        vault.broken = true; store().clear(); assertTrue(prefs.values.isEmpty());
        prefs.values.put(MagiTokenStore.SEALED, "?"); vault.broken = false; assertNull(store().read());
    }
    @Test public void triesToMoveOnlyOncePerStart() throws Exception {
        prefs.values.put(MagiTokenStore.PLAIN, TOKEN); vault.broken = true;
        MagiTokenStore store = store(); assertEquals(TOKEN, store.read());
        vault.broken = false; assertEquals(TOKEN, store.read()); assertEquals(Set.of(MagiTokenStore.PLAIN), prefs.values.keySet());
        assertEquals(TOKEN, store().read()); assertEquals(Set.of(MagiTokenStore.SEALED), prefs.values.keySet());
    }
    @Test public void unreadableTokenLooksSignedOutButIsKept() throws Exception {
        store().save(TOKEN); byte key = vault.key;
        vault.key = 9; assertNull(store().read());
        assertTrue(prefs.values.containsKey(MagiTokenStore.SEALED));
        vault.key = key; assertEquals(TOKEN, store().read());
        // 読めないままなら、入り直した新しい合い鍵で置き換わる
        vault.key = 9; assertTrue(store().save(OTHER)); assertEquals(OTHER, store().read());
    }
    @Test public void forgetsOnlyTheSameToken() throws Exception {
        store().save(OTHER); store().forget(TOKEN); assertEquals(OTHER, store().read());
        store().forget(OTHER); assertTrue(prefs.values.isEmpty());
        prefs.values.put(MagiTokenStore.PLAIN, TOKEN); store().forget(TOKEN); assertTrue(prefs.values.isEmpty());
    }
    @Test public void reportsWhenNothingCouldBeWritten() throws Exception {
        prefs.full = true; assertFalse(store().save(TOKEN));
        prefs.values.put(MagiTokenStore.PLAIN, TOKEN); assertEquals(TOKEN, store().read()); assertEquals(Set.of(MagiTokenStore.PLAIN), prefs.values.keySet());
    }

    /** 使う分だけの SharedPreferences。 */
    private static final class Prefs implements SharedPreferences {
        final Map<String, String> values = new HashMap<>(); boolean full;
        @Override public String getString(String key, String fallback) { return values.getOrDefault(key, fallback); }
        @Override public Editor edit() { return new Edit(); }
        private final class Edit implements Editor {
            private final Map<String, String> next = new HashMap<>(values);
            @Override public Editor putString(String key, String value) { next.put(key, value); return this; }
            @Override public Editor remove(String key) { next.remove(key); return this; }
            @Override public boolean commit() { if (full) return false; values.clear(); values.putAll(next); return true; }
            @Override public void apply() { throw new UnsupportedOperationException(); }
            @Override public Editor clear() { throw new UnsupportedOperationException(); }
            @Override public Editor putStringSet(String key, Set<String> value) { throw new UnsupportedOperationException(); }
            @Override public Editor putInt(String key, int value) { throw new UnsupportedOperationException(); }
            @Override public Editor putLong(String key, long value) { throw new UnsupportedOperationException(); }
            @Override public Editor putFloat(String key, float value) { throw new UnsupportedOperationException(); }
            @Override public Editor putBoolean(String key, boolean value) { throw new UnsupportedOperationException(); }
        }
        @Override public Map<String, ?> getAll() { return values; }
        @Override public Set<String> getStringSet(String key, Set<String> fallback) { throw new UnsupportedOperationException(); }
        @Override public int getInt(String key, int fallback) { throw new UnsupportedOperationException(); }
        @Override public long getLong(String key, long fallback) { throw new UnsupportedOperationException(); }
        @Override public float getFloat(String key, float fallback) { throw new UnsupportedOperationException(); }
        @Override public boolean getBoolean(String key, boolean fallback) { throw new UnsupportedOperationException(); }
        @Override public boolean contains(String key) { return values.containsKey(key); }
        @Override public void registerOnSharedPreferenceChangeListener(OnSharedPreferenceChangeListener listener) { throw new UnsupportedOperationException(); }
        @Override public void unregisterOnSharedPreferenceChangeListener(OnSharedPreferenceChangeListener listener) { throw new UnsupportedOperationException(); }
    }
}
