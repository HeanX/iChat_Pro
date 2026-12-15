package com.ichat.pro;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.app.Instrumentation;
import android.content.Context;
import android.os.SystemClock;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * #187: instrumented vector check for the E2EE key vault.
 *
 * Loads the exact same production JS modules as scripts/windows_stage.py
 * (E2EE_SCRIPTS: cross-signing.js, authenticated-e2ee.js, key-vault.js),
 * the shared scripts/vault_vector_check.js check and
 * docs/phase4/e2ee-key-vault-vectors.json from androidTest-only generated
 * assets (wired by the copyVaultVectorAssets Gradle task in app/build.gradle),
 * and replays the same assertions as chat/tests/js/e2ee_vault_vectors.test.js:
 * recovery code encode/decode round-trips (including non-zero vectors and
 * rejection of corrupted/truncated codes) and credential derivations with
 * their exact AAD strings. Only booleans and fixed reason strings are ever
 * returned to the test — no key material crosses the JS bridge, and nothing
 * is logged. Real account data is never touched: the WebView only loads a
 * blank local document with every other request blocked.
 */
@RunWith(AndroidJUnit4.class)
public class VaultVectorTest {

    private static final String BASE_URL = "https://localhost/";
    private static final String BLANK_HTML =
            "<!DOCTYPE html><html><head><title>blank</title></head><body></body></html>";
    private static final int TIMEOUT_SECONDS = 30;

    private static final String[] SCRIPT_ASSETS = {
            "cross-signing.js", "authenticated-e2ee.js", "key-vault.js"
    };
    private static final String VECTOR_ASSET = "e2ee-key-vault-vectors.json";

    /** The shared vector check expression, loaded from the generated asset. */
    private static final String VECTOR_CHECK_ASSET = "vault_vector_check.js";

    @Test
    public void productionModulesMatchPhase4Vectors() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context testContext = instrumentation.getContext();

        // Fail fast on missing scripts or empty vector groups.
        String vectorsJson = readAsset(testContext, VECTOR_ASSET);
        JSONObject vectors = new JSONObject(vectorsJson);
        JSONArray recovery = vectors.getJSONArray("recovery_key");
        assertTrue("recovery_key vector group is empty", recovery.length() > 0);
        JSONObject derivations = vectors.optJSONObject("credential_derivations");
        assertTrue("credential_derivations vector group is empty",
                derivations != null && derivations.length() > 0);

        String[] scripts = new String[SCRIPT_ASSETS.length];
        for (int i = 0; i < SCRIPT_ASSETS.length; i++) {
            scripts[i] = readAsset(testContext, SCRIPT_ASSETS[i]);
        }
        // The shared async arrow expression from scripts/vault_vector_check.js
        // (same asset windows_stage.py feeds to Playwright evaluate).
        String vectorCheckJs = readAsset(testContext, VECTOR_CHECK_ASSET);

        CountDownLatch finished = new CountDownLatch(1);
        WebView webView = createWebView(instrumentation, finished);
        try {
            instrumentation.runOnMainSync(() -> webView.loadDataWithBaseURL(
                    BASE_URL, BLANK_HTML, "text/html", "utf-8", null));
            if (!finished.await(TIMEOUT_SECONDS, TimeUnit.SECONDS)) {
                fail("test page did not finish loading within " + TIMEOUT_SECONDS + "s");
            }

            // Inject the production modules in dependency order.
            for (String script : scripts) {
                evalJs(instrumentation, webView, script);
            }
            String ready = null;
            for (int i = 0; i < 50 && !"true".equals(ready); i++) {
                ready = evalJs(instrumentation, webView,
                        "!!window.iChatKeyVault && !!window.iChatCrossSigning");
                if (!"true".equals(ready)) {
                    Thread.sleep(200);
                }
            }
            assertEquals("production modules did not expose "
                    + "window.iChatKeyVault/iChatCrossSigning", "true", ready);

            // Same shared check as windows_stage.py (all recovery, credential,
            // SAS, P1363, body and file metadata vectors). Only booleans and
            // fixed reason strings come back; no key material ever crosses
            // here.
            //
            // evaluateJavascript on an async expression resolves with "{}"
            // for the pending Promise, not the resolved value. Kick the
            // promise off, let its then() stash the outcome in
            // window.__testOutcome, and return true to Java immediately.
            // A rejection is caught with a generic failure reason only.
            evalJs(instrumentation, webView,
                    "window.__testOutcome = null;" +
                    "(" + vectorCheckJs + ")(" + vectorsJson + ")" +
                    "  .then(o => { window.__testOutcome = o; return true; })" +
                    "  .catch(() => { window.__testOutcome = " +
                    "{ ok: false, reason: 'vector check failed unexpectedly' };" +
                    " return true; })");

            // Poll until window.__testOutcome holds a non-null object, with a
            // strict deadline on SystemClock.elapsedRealtime.
            long deadline = SystemClock.elapsedRealtime() + TIMEOUT_SECONDS * 1000L;
            String result = null;
            while (SystemClock.elapsedRealtime() < deadline) {
                String raw = evalJs(instrumentation, webView,
                        "window.__testOutcome");
                if (raw != null && !"null".equals(raw)) {
                    result = raw;
                    break;
                }
                Thread.sleep(100);
            }
            assertNotNull("vector check did not produce an outcome within "
                    + TIMEOUT_SECONDS + "s", result);
            JSONObject outcome = new JSONObject(result);
            assertTrue("vector check failed: " + outcome.optString("reason"),
                    outcome.optBoolean("ok", false));
        } finally {
            instrumentation.runOnMainSync(webView::destroy);
        }
    }

    /**
     * Test-only WebView: blank local document, every network request blocked.
     * The same client signals page-finished via {@code finished}.
     */
    private static WebView createWebView(Instrumentation instrumentation,
            CountDownLatch finished) {
        WebView[] holder = new WebView[1];
        instrumentation.runOnMainSync(() -> {
            WebView view = new WebView(instrumentation.getTargetContext());
            view.getSettings().setJavaScriptEnabled(true);
            view.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, String url) {
                    return !url.startsWith(BASE_URL) && !url.startsWith("data:");
                }

                @Override
                public WebResourceResponse shouldInterceptRequest(WebView view, String url) {
                    // Network is blocked: anything that is not the blank local
                    // document gets an empty response, never a real fetch.
                    if (!url.startsWith(BASE_URL) && !url.startsWith("data:")
                            && !url.startsWith("about:")) {
                        return new WebResourceResponse("text/plain", "utf-8",
                                new ByteArrayInputStream(new byte[0]));
                    }
                    return null;
                }

                @Override
                public void onPageFinished(WebView view, String url) {
                    finished.countDown();
                }
            });
            holder[0] = view;
        });
        return holder[0];
    }

    /** evaluateJavascript on the main thread via InstrumentationRegistry. */
    private static String evalJs(Instrumentation instrumentation, WebView webView,
            String script) throws InterruptedException {
        AtomicReference<String> result = new AtomicReference<>();
        CountDownLatch done = new CountDownLatch(1);
        instrumentation.runOnMainSync(() -> webView.evaluateJavascript(script,
                value -> {
                    result.set(value);
                    done.countDown();
                }));
        if (!done.await(TIMEOUT_SECONDS, TimeUnit.SECONDS)) {
            fail("evaluateJavascript timed out after " + TIMEOUT_SECONDS + "s");
        }
        return result.get();
    }

    private static String readAsset(Context context, String name) throws Exception {
        try (InputStream in = context.getAssets().open(name)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            String content = new String(out.toByteArray(), StandardCharsets.UTF_8);
            if (content.trim().isEmpty()) {
                fail("androidTest asset is empty: " + name
                        + " (copyVaultVectorAssets must run first)");
            }
            return content;
        }
    }
}
