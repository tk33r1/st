package st.tk.magi;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.security.KeyStore;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import static org.junit.Assert.*;

/** 本物の Android Keystore での確認（README の「tk.st のアカウントと同期」）。公開前の自動の検査には入っていない。 */
@RunWith(AndroidJUnit4.class)
public class MagiTokenStoreKeystoreTest {
    private static final String NAME = "magi_account_test", TOKEN = "tttttttttttttttttttttttttttttttttttttttttttt".substring(1);
    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private final SharedPreferences prefs = context.getSharedPreferences(NAME, Context.MODE_PRIVATE);
    private MagiTokenStore store() { return new MagiTokenStore(context, NAME); }
    private void dropKey() throws Exception { KeyStore keys = KeyStore.getInstance("AndroidKeyStore"); keys.load(null); keys.deleteEntry(NAME); }
    @Before @After public void clean() throws Exception { prefs.edit().clear().commit(); dropKey(); }

    @Test public void sealsAndOpensWithTheRealKeystore() throws Exception {
        assertTrue(store().save(TOKEN));
        String first = prefs.getString(MagiTokenStore.SEALED, null);
        assertNotNull(first); assertFalse(prefs.contains(MagiTokenStore.PLAIN));
        assertEquals(TOKEN, store().read());
        assertTrue(store().save(TOKEN)); assertNotEquals(first, prefs.getString(MagiTokenStore.SEALED, null));
    }
    @Test public void movesTheOlderForm() throws Exception {
        prefs.edit().putString(MagiTokenStore.PLAIN, TOKEN).commit();
        assertEquals(TOKEN, store().read());
        assertTrue(prefs.contains(MagiTokenStore.SEALED)); assertFalse(prefs.contains(MagiTokenStore.PLAIN));
        assertEquals(TOKEN, store().read());
    }
    @Test public void losingTheKeyOnlyAsksToSignInAgain() throws Exception {
        store().save(TOKEN); dropKey();
        assertNull(store().read());
        assertTrue(store().save(TOKEN)); assertEquals(TOKEN, store().read());
    }
}
