package st.tk.magi;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.util.concurrent.TimeUnit;
import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.CookieJar;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * tk.st のアカウント。サインインとアカウントの管理のページを端末のブラウザで開き、同期の通信を画面の代わりにする。
 * アプリの中の画面では Google に入れず、パスキーも使えないので、対応するブラウザでは Custom Tab としてアプリに重ねて開く
 * （androidx.browser は使わず、Custom Tab の印〔空の SESSION〕だけを付ける。対応しないブラウザでは、ふつうに開く）。
 * サインインした合い鍵はここ（MagiTokenStore）だけに置き、画面（アクセス解析のスクリプトも動く）には渡さない。
 */
@CapacitorPlugin(name = "MagiAccount")
public class MagiAccountPlugin extends Plugin {
    private static final String API = "https://tk.st/user/api/", TOKEN = "token";
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");
    private MagiTokenStore tokens;
    private final OkHttpClient http = new OkHttpClient.Builder().cookieJar(CookieJar.NO_COOKIES).followRedirects(false).followSslRedirects(false)
        .callTimeout(30, TimeUnit.SECONDS).connectTimeout(15, TimeUnit.SECONDS).readTimeout(30, TimeUnit.SECONDS).build();
    // 画像の付いた会話は1つで2MB近くになる。遅い回線でも、送れている間は待つ（止まったときは、読み書きの時間切れで終わる）
    private final OkHttpClient sync = http.newBuilder().callTimeout(180, TimeUnit.SECONDS).build();

    @Override public void load() { tokens = new MagiTokenStore(getContext(), "magi_account"); }

    @PluginMethod public void open(PluginCall call) {
        Uri uri = Uri.parse(call.getString("url", ""));
        if (!allowed(uri.getScheme(), uri.getEncodedAuthority(), uri.getPath())) { call.reject("invalid_url"); return; }
        Bundle session = new Bundle();
        session.putBinder("android.support.customtabs.extra.SESSION", null);
        Intent intent = new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE).putExtras(session);
        try { getActivity().startActivity(intent); call.resolve(); }
        catch (ActivityNotFoundException error) { call.reject("no_browser"); }
    }

    /** 決めた API だけを呼び、{ status, body } を返す。つながらなかったときだけ reject する。 */
    @PluginMethod public void request(PluginCall call) {
        String method = call.getString("method", ""), path = call.getString("path", ""), ref = call.getString("ref"), body = call.getString("body");
        if (!callable(method, path) || ref != null && !ref.matches("[0-9a-zA-Z_-]{1,64}")) { call.reject("invalid_request"); return; }
        boolean exchange = path.equals("app/token");
        String token = exchange ? null : tokens.read();
        // 合い鍵が無ければ、送っても断られるだけ（サーバーは、合い鍵の無い POST をブラウザのものとして見る）。終わったサインインとして返す。
        // 読めない合い鍵が残っているときのサインアウトでは、それも捨てる（あとで読めるようになって、サインインに戻らないように）
        if (token == null && !exchange && method.equals("POST")) { if (path.equals("logout")) tokens.clear(); call.resolve(new JSObject().put("status", 401).put("body", "{\"error\":\"signed_out\"}")); return; }
        Request.Builder request = new Request.Builder().url(API + path).header("Accept", "application/json")
            .method(method, method.equals("GET") ? null : RequestBody.create(body == null ? "{}" : body, JSON));
        if (token != null) request.header("Authorization", "Bearer " + token);
        if (ref != null) request.header("X-ST-Account", ref);
        (path.startsWith("magi/sync") ? sync : http).newCall(request.build()).enqueue(new Callback() {
            @Override public void onFailure(Call unused, IOException error) { call.reject("network"); }
            @Override public void onResponse(Call unused, Response response) {
                try (Response answer = response) {
                    int status = answer.code();
                    String text = answer.body().string();
                    if (exchange && answer.isSuccessful()) text = keep(text);
                    // サインアウトした・期限が切れた合い鍵は捨てる
                    else if (token != null && (status == 401 || answer.isSuccessful() && (path.equals("logout") || path.equals("session") && new JSONObject(text).isNull("user"))))
                        tokens.forget(token);
                    call.resolve(new JSObject().put("status", status).put("body", text));
                } catch (IOException | JSONException error) { call.reject("network"); }
            }
        });
    }
    /** 合い鍵を取り出してしまい、残りだけを画面に返す。 */
    private String keep(String text) throws JSONException, IOException {
        JSONObject data = new JSONObject(text);
        if (!tokens.save(data.getString(TOKEN))) throw new IOException("storage");
        data.remove(TOKEN);
        return data.toString();
    }

    /** 開くのは tk.st のサインインの入口と、アカウントの管理のページだけ。 */
    static boolean allowed(String scheme, String authority, String path) {
        return "https".equals(scheme) && "tk.st".equals(authority) && ("/user/api/app/start".equals(path) || "/account/".equals(path));
    }
    static boolean callable(String method, String path) {
        return "GET".equals(method) ? path.equals("session") || path.matches("magi/sync\\?epoch=[0-9]{1,15}&since=[0-9]{1,15}")
            : "POST".equals(method) && (path.equals("app/token") || path.equals("logout") || path.equals("magi/sync"));
    }
}
