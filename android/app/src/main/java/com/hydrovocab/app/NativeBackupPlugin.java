package com.hydrovocab.app;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.util.AtomicFile;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.Locale;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicBoolean;

/** Private checkpoint and user-selected documents have separate formats and paths. */
@CapacitorPlugin(name = "NativeBackup")
public final class NativeBackupPlugin extends Plugin {
    private static final Object LOCK = new Object();
    private static final int LIMIT = 24 * 1024 * 1024;
    private static final long MAX_REVISION = 9007199254740991L;
    private final AtomicBoolean picking = new AtomicBoolean();

    private AtomicFile checkpoint() {
        File dir = getContext().getNoBackupFilesDir();
        return new AtomicFile(new File(dir, "hydrovocab-archive.json"));
    }

    private static String readText(InputStream input) throws IOException {
        if (input == null) throw new IOException("No input stream");
        try (InputStream in = input; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int n;
            while ((n = in.read(buffer)) != -1) {
                if (n > LIMIT - out.size()) throw new IOException("File too large");
                out.write(buffer, 0, n);
            }
            String text = StandardCharsets.UTF_8.newDecoder()
                    .decode(ByteBuffer.wrap(out.toByteArray())).toString();
            return text.startsWith("\uFEFF") ? text.substring(1) : text;
        }
    }

    private static byte[] encoded(String text) throws IOException {
        if (text == null || text.isEmpty() || text.length() > LIMIT) throw new IOException();
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > LIMIT) throw new IOException();
        return bytes;
    }

    private static void require(boolean ok) throws IOException {
        if (!ok) throw new IOException("Invalid archive");
    }

    private static void checkFields(JSONObject obj, String... names) throws IOException {
        require(obj.length() == names.length);
        for (String key : names) require(obj.has(key));
    }

    private static void checkPrivateFields(Object value, int depth) throws Exception {
        require(depth <= 32);
        if (value instanceof JSONObject obj) {
            Iterator<String> keys = obj.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                String lower = key.toLowerCase(Locale.ROOT);
                require(!lower.contains("token") && !lower.contains("password")
                        && !lower.contains("authorization") && !lower.equals("pat"));
                checkPrivateFields(obj.get(key), depth + 1);
            }
        } else if (value instanceof JSONArray array) {
            for (int i = 0; i < array.length(); i++) checkPrivateFields(array.get(i), depth + 1);
        }
    }

    // The Web layer separately validates vocabulary IDs and replays the event history.
    private static JSONObject validate(String text, boolean local) throws Exception {
        JSONObject obj = new JSONObject(text);
        if (local) {
            checkFields(obj, "archiveVersion", "revision", "commitId", "parentId",
                    "savedAt", "progress", "settings");
            require(Integer.valueOf(1).equals(obj.get("archiveVersion")));
            Object revision = obj.get("revision");
            require(revision instanceof Integer || revision instanceof Long);
            long rev = obj.getLong("revision");
            require(rev >= 1 && rev <= MAX_REVISION);
            require(validId(obj.get("commitId")));
            require(rev == 1 ? obj.isNull("parentId") :
                    validId(obj.get("parentId")) && !obj.get("parentId").equals(obj.get("commitId")));
            java.time.Instant.parse(obj.getString("savedAt"));
        } else {
            checkFields(obj, "app", "schemaVersion", "exportedAt", "progress", "settings");
            require("HydroVocab".equals(obj.get("app")) && Integer.valueOf(2).equals(obj.get("schemaVersion")));
        }
        JSONObject p = obj.getJSONObject("progress");
        require(Integer.valueOf(2).equals(p.get("schemaVersion")) && "hydrovocab".equals(p.get("vocabularyId")));
        p.getJSONObject("items");
        p.getJSONArray("history");
        JSONObject settings = obj.getJSONObject("settings");
        checkFields(settings, "wrongBoost", "dailyGoal");
        require(settings.get("wrongBoost") instanceof Boolean);
        Object goal = settings.get("dailyGoal");
        require(goal.equals(30) || goal.equals(60) || goal.equals(90));
        checkPrivateFields(obj, 0);
        return obj;
    }

    private static boolean validId(Object value) {
        return value instanceof String id && id.matches("[a-f0-9]{32}");
    }

    private static String current(AtomicFile file) throws IOException {
        File base = file.getBaseFile();
        if (!base.exists() && !new File(base.getPath() + ".bak").exists()) return null;
        return readText(file.openRead());
    }

    private static boolean accepts(JSONObject before, JSONObject after, String expected) throws Exception {
        if (before == null) return expected == null;
        long previous = before.getLong("revision");
        long next = after.getLong("revision");
        String id = before.getString("commitId");
        return id.equals(expected) && !id.equals(after.getString("commitId")) && next > previous
                && (next > previous + 1 || id.equals(after.getString("parentId")));
    }

    @PluginMethod
    public void readBackup(PluginCall call) {
        try {
            String text;
            synchronized (LOCK) {
                text = current(checkpoint());
                if (text != null) validate(text, true);
            }
            call.resolve(new JSObject().put("json", text == null ? JSONObject.NULL : text));
        } catch (Exception e) {
            call.reject("原生存档读取或校验失败，已保留原文件", "BACKUP_READ");
        }
    }

    @PluginMethod
    public void writeBackup(PluginCall call) {
        try {
            String text = call.getString("json");
            byte[] data = encoded(text);
            JSONObject after = validate(text, true);
            Object expected = call.getData().get("expectedCommitId");
            require(expected == JSONObject.NULL || validId(expected));
            synchronized (LOCK) {
                AtomicFile file = checkpoint();
                String old = current(file);
                if (!Objects.equals(old, text)) {
                    JSONObject before = old == null ? null : validate(old, true);
                    if (!accepts(before, after, call.getString("expectedCommitId"))) {
                        call.reject("原生进度已变化，请重新核对副本", "CONFLICT");
                        return;
                    }
                    FileOutputStream out = file.startWrite();
                    try {
                        out.write(data);
                        out.getFD().sync();
                    } catch (IOException e) {
                        file.failWrite(out);
                        throw e;
                    }
                    file.finishWrite(out);
                    require(text.equals(current(file)));
                }
            }
            call.resolve(new JSObject().put("commitId", after.getString("commitId")));
        } catch (Exception e) {
            call.reject("原生存档写入或校验失败", "BACKUP_WRITE");
        }
    }

    @PluginMethod
    public void importFile(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*");
        launch(call, intent);
    }

    @PluginMethod
    public void exportFile(PluginCall call) {
        String name = call.getString("filename");
        try {
            require(name != null && name.matches("[a-zA-Z0-9_.-]+\\.json"));
            String text = call.getString("json");
            encoded(text);
            validate(text, false);
        } catch (Exception e) {
            call.reject("导出文件格式不正确或超过 24 MB", "INVALID_EXPORT");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT).setType("application/json")
                .putExtra(Intent.EXTRA_TITLE, name);
        launch(call, intent);
    }

    private void launch(PluginCall call, Intent intent) {
        if (!picking.compareAndSet(false, true)) {
            call.reject("已有文件选择窗口", "BUSY");
            return;
        }
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        getActivity().runOnUiThread(() -> {
            try {
                startActivityForResult(call, intent, "documentResult");
            } catch (RuntimeException e) {
                picking.set(false);
                call.reject("无法打开系统文件选择器", "NO_PICKER");
            }
        });
    }

    // Do not put potentially multi-megabyte export options into a Binder Bundle.
    @Override
    protected Bundle saveInstanceState() {
        return null;
    }

    @ActivityCallback
    private void documentResult(PluginCall call, ActivityResult result) {
        picking.set(false);
        if (call == null) return;
        if (result.getResultCode() == Activity.RESULT_CANCELED) {
            call.resolve(new JSObject().put("cancelled", true));
            return;
        }
        Intent data = result.getData();
        Uri uri = data == null ? null : data.getData();
        if (result.getResultCode() != Activity.RESULT_OK || uri == null ||
                !"content".equals(uri.getScheme())) {
            call.reject("文件选择结果无效", "INVALID_URI");
            return;
        }
        execute(() -> {
            try {
                if ("importFile".equals(call.getMethodName())) {
                    String text = readText(getContext().getContentResolver().openInputStream(uri));
                    // Import is read-only. JS validates V1/V2 and asks for merge or overwrite.
                    if (!text.trim().startsWith("{")) throw new IOException();
                    call.resolve(new JSObject().put("json", text));
                } else {
                    try (OutputStream out = getContext().getContentResolver().openOutputStream(uri, "wt")) {
                        if (out == null) throw new IOException();
                        out.write(encoded(call.getString("json")));
                    }
                    call.resolve(new JSObject().put("cancelled", false));
                }
            } catch (Exception e) {
                call.reject("文件读写失败，请检查文件格式、大小及权限", "DOCUMENT_IO");
            }
        });
    }
}
