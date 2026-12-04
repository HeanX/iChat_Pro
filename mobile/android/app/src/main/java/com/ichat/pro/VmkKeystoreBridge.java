package com.ichat.pro;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.webkit.WebView;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.Collections;
import java.util.function.BooleanSupplier;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONException;
import org.json.JSONObject;

final class VmkKeystoreBridge {
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String CIPHER = "AES/GCM/NoPadding";
    private static final int NONCE_BYTES = 12;
    private static final int VMK_BYTES = 32;

    private VmkKeystoreBridge() {}

    static boolean register(WebView webView, String origin) {
        return tryRegister(origin,
            () -> WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER),
            () -> WebViewCompat.addWebMessageListener(webView, "iChatVmkKeystore", Collections.singleton(origin),
                (view, message, sourceOrigin, mainFrame, reply) -> {
                    if (mainFrame && OriginPolicy.isSameOrigin(sourceOrigin.toString(), origin)
                        && OriginPolicy.isSameOrigin(view.getUrl(), origin)
                        && message.getType() == WebMessageCompat.TYPE_STRING) {
                        reply.postMessage(handle(origin, message.getData()));
                    }
                }));
    }

    static boolean tryRegister(String origin, BooleanSupplier supported, Runnable install) {
        try {
            if (origin == null || !supported.getAsBoolean()) return false;
            install.run();
            return true;
        } catch (RuntimeException error) {
            return false;
        }
    }

    static String hostUserAgent(String userAgent, boolean available) {
        // The renderer uses this capability before registering a persistent device.
        return userAgent + " iChatAndroid/1 iChatVmkKeystore/" + (available ? "available" : "unavailable");
    }

    private static String handle(String origin, String message) {
        JSONObject response = new JSONObject();
        if (message == null || message.length() > 2048) return "{}";
        try {
            JSONObject request = new JSONObject(message);
            response.put("id", request.getString("id"));
            String uid = request.getString("uid");
            if (!uid.matches("[1-9][0-9]{0,18}")) throw new IllegalArgumentException();
            String alias = "ichat-vmk:" + origin + ":" + uid;
            KeyStore store = KeyStore.getInstance(KEYSTORE);
            store.load(null);
            String action = request.getString("action");
            if ("remove".equals(action)) {
                store.deleteEntry(alias);
                response.put("value", "");
                return response.toString();
            }
            boolean encrypt = "encrypt".equals(action);
            if (!encrypt && !"decrypt".equals(action)) throw new IllegalArgumentException();
            if (encrypt && !store.containsAlias(alias)) {
                KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
                generator.init(new KeyGenParameterSpec.Builder(alias,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
                generator.generateKey();
            }
            SecretKey key = (SecretKey) store.getKey(alias, null);
            Cipher cipher = Cipher.getInstance(CIPHER);
            byte[] aad = request.getString("aad").getBytes(StandardCharsets.UTF_8);
            byte[] input = Base64.decode(request.getString("value"), Base64.NO_WRAP);
            byte[] output = null;
            try {
                if (encrypt) {
                    if (input.length != VMK_BYTES) throw new IllegalArgumentException();
                    cipher.init(Cipher.ENCRYPT_MODE, key);
                    cipher.updateAAD(aad);
                    byte[] encrypted = cipher.doFinal(input);
                    output = Arrays.copyOf(cipher.getIV(), NONCE_BYTES + encrypted.length);
                    System.arraycopy(encrypted, 0, output, NONCE_BYTES, encrypted.length);
                } else {
                    if (input.length != NONCE_BYTES + VMK_BYTES + 16) throw new IllegalArgumentException();
                    cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, input, 0, NONCE_BYTES));
                    cipher.updateAAD(aad);
                    output = cipher.doFinal(input, NONCE_BYTES, input.length - NONCE_BYTES);
                }
                response.put("value", Base64.encodeToString(output, Base64.NO_WRAP));
            } finally {
                Arrays.fill(input, (byte) 0);
                if (output != null) Arrays.fill(output, (byte) 0);
            }
        } catch (Exception error) {
            try {
                response.put("error", true);
            } catch (JSONException failure) {
                return "{}";
            }
        }
        return response.toString();
    }
}
