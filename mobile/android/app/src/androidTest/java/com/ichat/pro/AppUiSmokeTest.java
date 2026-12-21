package com.ichat.pro;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.app.Instrumentation;
import android.content.Context;
import android.content.Intent;
import android.webkit.WebView;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * #197: Android UI & WebView smoke test (uses only dependencies already in
 * mobile/android/app/build.gradle so CI builds without extra artifacts).
 *
 * Verifies:
 *   1. Target package is com.ichat.pro.
 *   2. MainActivity launches cleanly, exposes its Capacitor Bridge/WebView with
 *      JavaScript enabled, and stays active without crashing.
 *   3. OriginPolicy enforces HTTPS origins and rejects unsafe URL schemes.
 */
@RunWith(AndroidJUnit4.class)
public class AppUiSmokeTest {

    @Test
    public void mainActivityLaunchesWithJavaScriptWebView() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context targetContext = instrumentation.getTargetContext();
        assertEquals("com.ichat.pro", targetContext.getPackageName());

        Intent intent = new Intent(targetContext, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        MainActivity activity = (MainActivity) instrumentation.startActivitySync(intent);
        assertNotNull("MainActivity failed to launch", activity);

        try {
            instrumentation.waitForIdleSync();
            boolean[] webViewReady = new boolean[] { false };
            instrumentation.runOnMainSync(() -> {
                if (activity.getBridge() != null && activity.getBridge().getWebView() != null) {
                    WebView webView = activity.getBridge().getWebView();
                    webViewReady[0] = webView.getSettings().getJavaScriptEnabled();
                }
            });
            assertTrue("Capacitor WebView must be initialized with JavaScript enabled", webViewReady[0]);
            assertFalse("MainActivity should remain active after launch", activity.isFinishing());
        } finally {
            instrumentation.runOnMainSync(() -> {
                if (!activity.isFinishing()) {
                    activity.finish();
                }
            });
            instrumentation.waitForIdleSync();
        }
    }

    @Test
    public void originPolicyRejectsUnsafeSchemesOnDevice() {
        String prod = "https://chat.20060810.xyz:8443";
        String local = "https://localhost";
        assertEquals(prod, OriginPolicy.validateServerOrigin(prod));
        assertNull(OriginPolicy.validateServerOrigin("http://chat.20060810.xyz:8443"));
        assertTrue(OriginPolicy.shouldKeepInWebView(prod + "/login/", local, prod));
        assertFalse(OriginPolicy.shouldKeepInWebView("javascript:alert(1)", local, prod));
        assertFalse(OriginPolicy.shouldKeepInWebView("https://evil.example.com/", local, prod));
    }
}
