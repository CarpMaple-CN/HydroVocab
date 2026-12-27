package com.hydrovocab.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import com.getcapacitor.Bridge;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.ServerPath;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONObject;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.*;
import java.security.spec.*;
import java.util.Base64;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/** The persisted pointer only ever names a confirmed slot. Trials are process-local. */
@CapacitorPlugin(name = "LiveUpdate")
public final class LiveUpdatePlugin extends Plugin {
    private static final int LIMIT = 32 * 1024 * 1024;
    private static final String BUILTIN = "1.1.0";
    private static final String APP = "com.hydrovocab.app";
    private static final Object LOCK = new Object();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable timeout = this::rollback;
    private String trial;
    private boolean destroyed;

    private static void check(boolean ok) throws IOException {
        if (!ok) throw new IOException("Invalid update");
    }

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("hydrovocab.web.slots", Context.MODE_PRIVATE);
    }

    private static File slot(Context c, String name) throws IOException {
        check("a".equals(name) || "b".equals(name));
        return new File(c.getNoBackupFilesDir(), "web-" + name);
    }

    private static byte[] read(InputStream in, int limit) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] block = new byte[8192];
        int n;
        while ((n = in.read(block)) != -1) {
            check(n <= limit - out.size());
            out.write(block, 0, n);
        }
        return out.toByteArray();
    }

    static String hash(byte[] data) throws Exception {
        StringBuilder result = new StringBuilder();
        for (byte b : MessageDigest.getInstance("SHA-256").digest(data)) {
            result.append(Character.forDigit((b & 255) >>> 4, 16));
            result.append(Character.forDigit(b & 15, 16));
        }
        return result.toString();
    }

    static int compare(String left, String right) throws IOException {
        String pattern = "[0-9]{1,12}(\\.[0-9]{1,12}){0,3}";
        check(left.matches(pattern) && right.matches(pattern));
        String[] a = left.split("\\."), b = right.split("\\.");
        for (int i = 0; i < Math.max(a.length, b.length); i++) {
            int diff = Long.compare(i < a.length ? Long.parseLong(a[i]) : 0,
                                    i < b.length ? Long.parseLong(b[i]) : 0);
            if (diff != 0) return diff;
        }
        return 0;
    }

    static byte[] unpack(byte[] zip) throws IOException {
        check(zip.length <= LIMIT);
        try (ZipInputStream input = new ZipInputStream(new ByteArrayInputStream(zip))) {
            ZipEntry entry = input.getNextEntry();
            check(entry != null && "index.html".equals(entry.getName()));
            byte[] html = read(input, LIMIT);
            check(input.getNextEntry() == null);
            String prefix = new String(html, 0, Math.min(html.length, 512), StandardCharsets.UTF_8);
            check(prefix.contains("<head>") && prefix.contains("<!-- HydroVocab managed Android entry -->"));
            return html;
        }
    }

    static String verify(byte[] key, byte[] manifest, byte[] signature, byte[] zip,
                         String apk, String current) throws Exception {
        Signature verifier;
        try {
            verifier = Signature.getInstance("SHA256withRSA/PSS");
        } catch (NoSuchAlgorithmException e) {
            verifier = Signature.getInstance("RSASSA-PSS");
        }
        verifier.initVerify(KeyFactory.getInstance("RSA").generatePublic(new X509EncodedKeySpec(key)));
        verifier.setParameter(new PSSParameterSpec("SHA-256", "MGF1", MGF1ParameterSpec.SHA256, 32, 1));
        verifier.update(manifest);
        check(verifier.verify(signature));
        JSONObject m = new JSONObject(new String(manifest, StandardCharsets.UTF_8));
        check(m.getInt("format") == 1 && APP.equals(m.getString("appId")));
        check(compare(apk, m.getString("minApkVersion")) >= 0);
        String version = m.getString("webVersion");
        check(compare(version, current) > 0 && hash(zip).equals(m.getString("webSha256")));
        return version;
    }

    private static String binary(Context c) throws Exception {
        return c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionName;
    }

    private static boolean valid(Context c, String id) {
        try {
            SharedPreferences p = prefs(c);
            if (!binary(c).equals(p.getString(id + ".apk", ""))) return false;
            if (compare(p.getString(id + ".version", ""), BUILTIN) <= 0) return false;
            try (InputStream in = new FileInputStream(new File(slot(c, id), "index.html"))) {
                return hash(read(in, LIMIT)).equals(p.getString(id + ".hash", ""));
            }
        } catch (Exception e) {
            return false;
        }
    }

    private static String active(Context c) {
        String id = prefs(c).getString("active", "");
        return valid(c, id) ? id : "";
    }

    // MainActivity calls this before super.onCreate, after registering the plugin.
    public static void prepare(Context c, Bridge.Builder builder) {
        synchronized (LOCK) {
            ServerPath path = new ServerPath(ServerPath.PathType.ASSET_PATH, "public");
            try {
                String id = active(c);
                if (!id.isEmpty()) {
                    path = new ServerPath(ServerPath.PathType.BASE_PATH, slot(c, id).getAbsolutePath());
                }
            } catch (Exception ignored) { /* Keep the APK entry. */ }
            builder.setServerPath(path);
        }
    }

    private static byte[] decode(PluginCall call, String field, int limit) throws IOException {
        String text = call.getString(field);
        check(text != null && text.length() <= 4 * ((limit + 2) / 3));
        byte[] bytes = Base64.getDecoder().decode(text);
        check(bytes.length > 0 && bytes.length <= limit);
        return bytes;
    }

    @PluginMethod
    public void stage(PluginCall call) {
        try {
            Context c = getContext();
            byte[] key;
            try (InputStream in = c.getAssets().open("update-public.der")) {
                key = read(in, 8192);
            }
            byte[] zip = decode(call, "zipBase64", LIMIT);
            synchronized (LOCK) {
                check(!destroyed && trial == null);
                SharedPreferences p = prefs(c);
                String old = active(c);
                String version = verify(key, decode(call, "manifestBase64", 65536),
                        decode(call, "signatureBase64", 2048), zip, binary(c),
                        old.isEmpty() ? BUILTIN : p.getString(old + ".version", ""));
                // Never reuse an invalid slot while its persisted pointer still names it.
                if (old.isEmpty()) check(p.edit().remove("active").commit());
                String id = "a".equals(old) ? "b" : "a";
                byte[] html = unpack(zip);
                File dir = slot(c, id);
                check(dir.isDirectory() || dir.mkdirs());
                File temp = new File(dir, "index.tmp");
                try (FileOutputStream out = new FileOutputStream(temp)) {
                    out.write(html);
                    out.getFD().sync();
                }
                Files.move(temp.toPath(), new File(dir, "index.html").toPath(),
                        StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
                check(p.edit().putString(id + ".hash", hash(html)).putString(id + ".apk", binary(c))
                        .putString(id + ".version", version).putString("pending", id).commit());
                check(valid(c, id));
                call.resolve(new JSObject().put("version", version));
            }
        } catch (Exception e) {
            call.reject("更新包未通过验证或暂存失败", "STAGE_FAILED");
        }
    }

    @PluginMethod
    public void apply(PluginCall call) {
        main.post(() -> {
            synchronized (LOCK) {
                try {
                    Context c = getContext();
                    SharedPreferences p = prefs(c);
                    String id = p.getString("pending", "");
                    check(!destroyed && trial == null && valid(c, id) && !id.equals(active(c)));
                    check(p.getString(id + ".version", "").equals(call.getString("version")));
                    check(p.edit().remove("pending").commit());
                    trial = id;
                    main.postDelayed(timeout, 20000);
                    bridge.setServerBasePath(slot(c, id).getAbsolutePath());
                    call.resolve();
                } catch (Exception e) {
                    call.reject("待应用版本不可用", "APPLY_FAILED");
                }
            }
        });
    }

    // The new page calls ready only after rendering and restoring progress.
    @PluginMethod
    public void ready(PluginCall call) {
        synchronized (LOCK) {
            Context c = getContext();
            SharedPreferences p = prefs(c);
            if (destroyed || trial == null || !p.getString(trial + ".version", "").equals(call.getString("version"))
                    || !valid(c, trial) || !p.edit().putString("active", trial).commit()) {
                call.reject("版本未确认", "NOT_READY");
                return;
            }
            main.removeCallbacks(timeout);
            trial = null;
            call.resolve();
        }
    }

    private void rollback() {
        synchronized (LOCK) {
            if (trial == null || destroyed) return;
            trial = null;
            try {
                String id = active(getContext());
                if (!id.isEmpty()) {
                    bridge.setServerBasePath(slot(getContext(), id).getAbsolutePath());
                    return;
                }
            } catch (Exception ignored) { /* The APK remains available. */ }
            bridge.setServerAssetPath("public");
        }
    }

    @Override
    protected void handleOnDestroy() {
        synchronized (LOCK) {
            destroyed = true;
            main.removeCallbacks(timeout);
        }
    }
}
