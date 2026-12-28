package st.tk.magi;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class MagiAccountPluginTest {
    @Test public void opensOnlyTheAccountPages() {
        assertTrue(MagiAccountPlugin.allowed("https", "tk.st", "/user/api/app/start"));
        assertTrue(MagiAccountPlugin.allowed("https", "tk.st", "/account/"));
        assertFalse(MagiAccountPlugin.allowed("https", "tk.st", "/"));
        assertFalse(MagiAccountPlugin.allowed("http", "tk.st", "/account/"));
        assertFalse(MagiAccountPlugin.allowed("https", "tk.st.example.com", "/account/"));
        assertFalse(MagiAccountPlugin.allowed("https", "tk.st@example.com", "/account/"));
        assertFalse(MagiAccountPlugin.allowed("https", "tk.st", "/user/app"));
        assertFalse(MagiAccountPlugin.allowed(null, null, null));
    }
    @Test public void callsOnlyTheSyncApis() {
        assertTrue(MagiAccountPlugin.callable("GET", "session"));
        assertTrue(MagiAccountPlugin.callable("GET", "magi/sync?epoch=1&since=0"));
        for (String path : new String[] { "app/token", "logout", "magi/sync" }) assertTrue(MagiAccountPlugin.callable("POST", path));
        for (String path : new String[] { "delete", "magi/clear", "login", "../../magi2/chat", "session" }) assertFalse(MagiAccountPlugin.callable("POST", path));
        assertFalse(MagiAccountPlugin.callable("GET", "magi/sync?epoch=1&since=0&x=1"));
        assertFalse(MagiAccountPlugin.callable("DELETE", "session"));
    }
}
