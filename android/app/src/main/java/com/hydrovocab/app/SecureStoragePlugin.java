package com.hydrovocab.app;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Encrypted GitHub and per-slot classroom credentials are kept in the app's no-backup directory. */
@CapacitorPlugin(name = "SecureStorage")
public final class SecureStoragePlugin extends Plugin {
    private static final Object LOCK = new Object();
    private static final String STORE = "AndroidKeyStore";
    private static final String ALIAS = "hydrovocab.github.pat.v1";
    private static final String TRANSFORM = "AES/GCM/NoPadding";
    private static final int IV_BYTES = 12;
    private static final int TAG_BITS = 128;
    private static final byte FORMAT = 1;

    private AtomicFile file(String alias) {
        return new AtomicFile(new File(getContext().getNoBackupFilesDir(), alias.equals(ALIAS) ? "github-pat.bin" : alias + ".bin"));
    }

    private static boolean exists(AtomicFile target) {
        File base = target.getBaseFile();
        return base.exists() || new File(base.getPath() + ".bak").exists();
    }

    private static KeyStore store() throws Exception {
        KeyStore ks = KeyStore.getInstance(STORE);
        ks.load(null);
        return ks;
    }

    private static SecretKey key(String alias, boolean create) throws Exception {
        KeyStore ks = store();
        if (ks.containsAlias(alias)) return (SecretKey) ks.getKey(alias, null);
        if (!create) throw new GeneralSecurityException("Missing credential key");
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE);
        generator.init(new KeyGenParameterSpec.Builder(alias,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .build());
        return generator.generateKey();
    }

    private static byte[] seal(String alias, SecretKey key, byte[] clear) throws GeneralSecurityException {
        Cipher cipher = Cipher.getInstance(TRANSFORM);
        cipher.init(Cipher.ENCRYPT_MODE, key);
        cipher.updateAAD(alias.getBytes(StandardCharsets.UTF_8));
        byte[] iv = cipher.getIV();
        if (iv == null || iv.length != IV_BYTES) throw new GeneralSecurityException();
        byte[] encrypted = cipher.doFinal(clear);
        byte[] result = new byte[1 + IV_BYTES + encrypted.length];
        result[0] = FORMAT;
        System.arraycopy(iv, 0, result, 1, IV_BYTES);
        System.arraycopy(encrypted, 0, result, 1 + IV_BYTES, encrypted.length);
        return result;
    }

    private static byte[] open(String alias, SecretKey key, byte[] data) throws GeneralSecurityException {
        if (data.length <= 1 + IV_BYTES + TAG_BITS / 8 || data[0] != FORMAT) {
            throw new GeneralSecurityException();
        }
        Cipher cipher = Cipher.getInstance(TRANSFORM);
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(TAG_BITS, data, 1, IV_BYTES));
        cipher.updateAAD(alias.getBytes(StandardCharsets.UTF_8));
        return cipher.doFinal(data, 1 + IV_BYTES, data.length - 1 - IV_BYTES);
    }

    @PluginMethod
    public void setToken(PluginCall call) {
        setCredential(call, ALIAS);
    }

    @PluginMethod
    public void setClassSession(PluginCall call) {
        Integer slot = call.getInt("slot");
        if (slot == null || slot < 1 || slot > 100) {
            call.reject("无效档案", "BAD_SLOT");
            return;
        }
        setCredential(call, "hydrovocab.class.v1." + slot);
    }

    private void setCredential(PluginCall call, String alias) {
        String token = call.getString("token");
        if (token == null || !token.matches("[!-~]{1,4096}")) {
            call.reject("凭据格式无效", "INVALID_TOKEN");
            return;
        }
        byte[] clear = token.getBytes(StandardCharsets.UTF_8);
        try {
            synchronized (LOCK) {
                AtomicFile target = file(alias);
                byte[] data = seal(alias, key(alias, true), clear);
                FileOutputStream out = target.startWrite();
                try {
                    out.write(data);
                    out.getFD().sync();
                } catch (IOException e) {
                    target.failWrite(out);
                    throw e;
                }
                target.finishWrite(out);
                if (!Arrays.equals(target.readFully(), data)) throw new IOException();
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("无法安全保存凭据，请检查系统密钥库", "SECURE_WRITE");
        } finally {
            Arrays.fill(clear, (byte) 0);
        }
    }

    @PluginMethod
    public void getToken(PluginCall call) {
        getCredential(call, ALIAS);
    }

    @PluginMethod
    public void getClassSession(PluginCall call) {
        Integer slot = call.getInt("slot");
        if (slot == null || slot < 1 || slot > 100) {
            call.reject("无效档案", "BAD_SLOT");
            return;
        }
        getCredential(call, "hydrovocab.class.v1." + slot);
    }

    private void getCredential(PluginCall call, String alias) {
        synchronized (LOCK) {
            byte[] clear = null;
            try {
                AtomicFile target = file(alias);
                if (!exists(target)) {
                    call.resolve(new JSObject().put("token", JSONObject.NULL));
                    return;
                }
                clear = open(alias, key(alias, false), target.readFully());
                call.resolve(new JSObject().put("token", new String(clear, StandardCharsets.UTF_8)));
            } catch (Exception e) {
                call.reject("凭据不可读取，请重新配置", "SECURE_READ");
            } finally {
                if (clear != null) Arrays.fill(clear, (byte) 0);
            }
        }
    }

    @PluginMethod
    public void removeToken(PluginCall call) {
        removeCredential(call, ALIAS);
    }

    @PluginMethod
    public void removeClassSession(PluginCall call) {
        Integer slot = call.getInt("slot");
        if (slot == null || slot < 1 || slot > 100) {
            call.reject("无效档案", "BAD_SLOT");
            return;
        }
        removeCredential(call, "hydrovocab.class.v1." + slot);
    }

    private void removeCredential(PluginCall call, String alias) {
        synchronized (LOCK) {
            try {
                AtomicFile target = file(alias);
                target.delete();
                KeyStore ks = store();
                if (ks.containsAlias(alias)) ks.deleteEntry(alias);
                if (exists(target) || ks.containsAlias(alias)) throw new IOException();
                call.resolve();
            } catch (Exception e) {
                call.reject("无法删除凭据", "SECURE_DELETE");
            }
        }
    }
}
