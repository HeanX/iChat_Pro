package com.ichat.pro;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class OriginPolicyTest {

    private static final String LOCAL = "https://localhost";
    private static final String PROD = "https://chat.20060810.xyz:8443";
    private static final String QR_CONFIRM_PATH =
        "/login/qr/confirm/abcdefghijklmnopqrstuvwxyzABCDEF01234567_-Z/";

    @Test
    public void qrLoginOnlyOpensExactConfirmationUrlOnConfiguredServer() {
        assertEquals(PROD + QR_CONFIRM_PATH, OriginPolicy.qrLoginConfirmationUrl(PROD + QR_CONFIRM_PATH, PROD));
        assertEquals(PROD + QR_CONFIRM_PATH, OriginPolicy.qrLoginConfirmationUrl(
            "HTTPS://CHAT.20060810.XYZ:8443" + QR_CONFIRM_PATH, PROD
        ));
        assertNull(OriginPolicy.qrLoginConfirmationUrl("https://chat.20060810.xyz" + QR_CONFIRM_PATH, PROD));
        assertNull(OriginPolicy.qrLoginConfirmationUrl("https://example.com:8443" + QR_CONFIRM_PATH, PROD));
        assertNull(OriginPolicy.qrLoginConfirmationUrl("http://chat.20060810.xyz:8443" + QR_CONFIRM_PATH, PROD));
        assertNull(OriginPolicy.qrLoginConfirmationUrl("https://name@chat.20060810.xyz:8443" + QR_CONFIRM_PATH, PROD));
        assertNull(OriginPolicy.qrLoginConfirmationUrl("javascript:alert(1)", PROD));
        assertNull(OriginPolicy.qrLoginConfirmationUrl(PROD + QR_CONFIRM_PATH, null));
    }

    @Test
    public void qrLoginRejectsOtherPathsAndUrlParameters() {
        assertNull(OriginPolicy.qrLoginConfirmationUrl(PROD + "/login/", PROD));
        assertNull(OriginPolicy.qrLoginConfirmationUrl(PROD + "/login/qr/confirm/short/", PROD));
        assertNull(OriginPolicy.qrLoginConfirmationUrl(PROD + QR_CONFIRM_PATH.replace("_", "%5F"), PROD));
        assertNull(OriginPolicy.qrLoginConfirmationUrl(PROD + QR_CONFIRM_PATH + "?next=/", PROD));
        assertNull(OriginPolicy.qrLoginConfirmationUrl(PROD + QR_CONFIRM_PATH + "#fragment", PROD));
    }

    @Test
    public void normalizeOriginLowercasesHostAndDropsDefaultPorts() {
        assertEquals("https://chat.example.com", OriginPolicy.normalizeOrigin("HTTPS://CHAT.Example.COM:443/login/"));
        assertEquals("http://localhost", OriginPolicy.normalizeOrigin("http://localhost:80/"));
        assertEquals(PROD, OriginPolicy.normalizeOrigin("  https://chat.20060810.xyz:8443/ "));
    }

    @Test
    public void normalizeOriginRejectsUnsafeInputs() {
        assertNull(OriginPolicy.normalizeOrigin(null));
        assertNull(OriginPolicy.normalizeOrigin(""));
        assertNull(OriginPolicy.normalizeOrigin("ftp://chat.example.com"));
        assertNull(OriginPolicy.normalizeOrigin("javascript:alert(1)"));
        assertNull(OriginPolicy.normalizeOrigin("https://user:pass@chat.example.com:8443/"));
        assertNull(OriginPolicy.normalizeOrigin("not a url"));
    }

    @Test
    public void validateServerOriginEnforcesHttpsForRemoteHosts() {
        assertEquals(PROD, OriginPolicy.validateServerOrigin(PROD));
        assertEquals("http://localhost:8000", OriginPolicy.validateServerOrigin("http://localhost:8000"));
        assertEquals("http://127.0.0.1:8000", OriginPolicy.validateServerOrigin("http://127.0.0.1:8000"));
        assertNull(OriginPolicy.validateServerOrigin("http://chat.20060810.xyz:8443"));
    }

    @Test
    public void shouldKeepInWebViewAllowsExactOriginsAndSameOriginBlobsOnly() {
        assertTrue(OriginPolicy.shouldKeepInWebView("https://localhost/", LOCAL, PROD));
        assertTrue(OriginPolicy.shouldKeepInWebView("https://chat.20060810.xyz:8443/login/", LOCAL, PROD));
        assertTrue(OriginPolicy.shouldKeepInWebView("https://chat.20060810.xyz:8443/", LOCAL, PROD));
        assertTrue(OriginPolicy.shouldKeepInWebView("blob:https://chat.20060810.xyz:8443/abc", LOCAL, PROD));
        assertTrue(OriginPolicy.shouldKeepInWebView("blob:https://localhost/abc", LOCAL, PROD));

        // Top-level data: URLs and foreign blob: URLs MUST NOT load in WebView.
        assertFalse(OriginPolicy.shouldKeepInWebView("data:text/html,<script>alert(1)</script>", LOCAL, PROD));
        assertFalse(OriginPolicy.shouldKeepInWebView("data:image/svg+xml,<svg/>", LOCAL, PROD));
        assertFalse(OriginPolicy.shouldKeepInWebView("blob:https://evil.example.com/abc", LOCAL, PROD));
        assertFalse(OriginPolicy.shouldKeepInWebView("blob:null/abc", LOCAL, PROD));

        // Different port or scheme on the same host MUST NOT stay in WebView.
        assertFalse(OriginPolicy.shouldKeepInWebView("https://chat.20060810.xyz/login/", LOCAL, PROD));
        assertFalse(OriginPolicy.shouldKeepInWebView("http://chat.20060810.xyz:8443/login/", LOCAL, PROD));
        assertFalse(OriginPolicy.shouldKeepInWebView("https://evil.example.com/login/", LOCAL, PROD));
        assertFalse(OriginPolicy.shouldKeepInWebView("https://chat.20060810.xyz.evil.com:8443/", LOCAL, PROD));
        assertFalse(OriginPolicy.shouldKeepInWebView("https://chat.20060810.xyz:8443/login/", LOCAL, null));
    }

    @Test
    public void canGoBackWithinServerPreventsAuthRedirectAndLocalShellLoops() {
        // Login -> root workspace: stepping back to /login/ would 302 right back to /.
        assertFalse(OriginPolicy.canGoBackWithinServer(PROD + "/", PROD + "/login/", LOCAL, PROD));
        assertFalse(OriginPolicy.canGoBackWithinServer(PROD + "/", PROD + "/register/", LOCAL, PROD));
        assertFalse(OriginPolicy.canGoBackWithinServer(PROD + "/", PROD + "/logout/", LOCAL, PROD));

        // Mobile chat hash -> root workspace: valid back step to close chat pane.
        assertTrue(OriginPolicy.canGoBackWithinServer(PROD + "/#chat-open", PROD + "/", LOCAL, PROD));
        assertTrue(OriginPolicy.canGoBackWithinServer(PROD + "/#ai-assistant-open", PROD + "/", LOCAL, PROD));

        // Logout -> /login/: stepping back to / would bounce back via @login_required.
        assertFalse(OriginPolicy.canGoBackWithinServer(PROD + "/login/", PROD + "/", LOCAL, PROD));
        assertFalse(OriginPolicy.canGoBackWithinServer(PROD + "/login/?next=/", PROD + "/", LOCAL, PROD));
        assertFalse(OriginPolicy.canGoBackWithinServer(PROD + "/login/", PROD + "/settings/", LOCAL, PROD));

        // Normal in-app navigation within serverOrigin is allowed.
        assertTrue(OriginPolicy.canGoBackWithinServer(PROD + "/settings/", PROD + "/", LOCAL, PROD));
        assertTrue(OriginPolicy.canGoBackWithinServer(PROD + "/register/", PROD + "/login/", LOCAL, PROD));
        assertTrue(OriginPolicy.canGoBackWithinServer(PROD + "/password-reset/", PROD + "/login/", LOCAL, PROD));

        // Local shell or foreign origins are never valid history back targets.
        assertFalse(OriginPolicy.canGoBackWithinServer(PROD + "/", LOCAL + "/", LOCAL, PROD));
        assertFalse(OriginPolicy.canGoBackWithinServer(PROD + "/", "https://evil.example.com/", LOCAL, PROD));
        assertFalse(OriginPolicy.canGoBackWithinServer(LOCAL + "/", PROD + "/", LOCAL, PROD));
    }

    @Test
    public void isSafeExternalUriOnlyAllowsSafeSchemes() {
        assertTrue(OriginPolicy.isSafeExternalUri("https://example.com/path"));
        assertTrue(OriginPolicy.isSafeExternalUri("http://example.com"));
        assertTrue(OriginPolicy.isSafeExternalUri("mailto:support@example.com"));
        assertTrue(OriginPolicy.isSafeExternalUri("tel:+1234567890"));

        assertFalse(OriginPolicy.isSafeExternalUri("file:///etc/hosts"));
        assertFalse(OriginPolicy.isSafeExternalUri("content://com.android.contacts/data"));
        assertFalse(OriginPolicy.isSafeExternalUri("intent://scan/#Intent;end"));
        assertFalse(OriginPolicy.isSafeExternalUri("javascript:alert(1)"));
        assertFalse(OriginPolicy.isSafeExternalUri(null));
    }

    @Test
    public void gatewayFailureStatusOnlyIntercepts502To504() {
        assertTrue(OriginPolicy.isGatewayFailureStatus(502));
        assertTrue(OriginPolicy.isGatewayFailureStatus(503));
        assertTrue(OriginPolicy.isGatewayFailureStatus(504));
        assertFalse(OriginPolicy.isGatewayFailureStatus(404));
        assertFalse(OriginPolicy.isGatewayFailureStatus(403));
        assertFalse(OriginPolicy.isGatewayFailureStatus(500));
    }

    @Test
    public void buildOfflineUrlEncodesParametersSafely() {
        String url = OriginPolicy.buildOfflineUrl(LOCAL, "HTTP 502", "服务 不可用&重试");
        assertTrue(url.startsWith("https://localhost/?offline=1&code=HTTP%20502&reason="));
        assertFalse(url.contains(" "));
    }
}
