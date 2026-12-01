package com.ichat.pro;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class OriginPolicyTest {

    private static final String LOCAL = "https://localhost";
    private static final String PROD = "https://chat.20060810.xyz:8443";

    @Test
    public void normalizeOriginLowercasesHostAndDropsDefaultPorts() {
        assertEquals("https://chat.example.com", OriginPolicy.normalizeOrigin("HTTPS://CHAT.Example.COM:443/login/"));
        assertEquals("http://localhost", OriginPolicy.normalizeOrigin("http://localhost:80/"));
        assertEquals(PROD, OriginPolicy.normalizeOrigin("  https://chat.20060810.xyz:8443/chat/ "));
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
    public void shouldKeepInWebViewAllowsExactOriginsAndBlocksForeignOnes() {
        assertTrue(OriginPolicy.shouldKeepInWebView("https://localhost/", LOCAL, PROD));
        assertTrue(OriginPolicy.shouldKeepInWebView("https://chat.20060810.xyz:8443/login/", LOCAL, PROD));
        assertTrue(OriginPolicy.shouldKeepInWebView("https://chat.20060810.xyz:8443/chat/", LOCAL, PROD));
        assertTrue(OriginPolicy.shouldKeepInWebView("blob:https://chat.20060810.xyz:8443/abc", LOCAL, PROD));
        assertTrue(OriginPolicy.shouldKeepInWebView("data:image/png;base64,AAAA", LOCAL, PROD));

        // Different port or scheme on the same host MUST NOT stay in WebView.
        assertFalse(OriginPolicy.shouldKeepInWebView("https://chat.20060810.xyz/login/", LOCAL, PROD));
        assertFalse(OriginPolicy.shouldKeepInWebView("http://chat.20060810.xyz:8443/login/", LOCAL, PROD));
        assertFalse(OriginPolicy.shouldKeepInWebView("https://evil.example.com/login/", LOCAL, PROD));
        assertFalse(OriginPolicy.shouldKeepInWebView("https://chat.20060810.xyz.evil.com:8443/", LOCAL, PROD));
        assertFalse(OriginPolicy.shouldKeepInWebView("https://chat.20060810.xyz:8443/login/", LOCAL, null));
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
