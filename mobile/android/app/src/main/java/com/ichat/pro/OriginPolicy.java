package com.ichat.pro;

import java.io.UnsupportedEncodingException;
import java.net.URI;
import java.net.URLEncoder;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Pure-Java URL, origin, and history policy shared by MainActivity and JVM unit tests.
 *
 * Mirrors mobile/www/js/mobile-config.js so the Android WebView navigation
 * boundary agrees strictly with the JavaScript configuration contract:
 *   - Remote origins MUST use HTTPS.
 *   - Plain HTTP is only permitted for loopback hosts (local development).
 *   - In-WebView navigation is restricted to exact (scheme, host, port) matches
 *     against the Capacitor local origin and the configured iChat Pro origin.
 */
public final class OriginPolicy {

    // Django accounts/qr_login.py generates a URL-safe token from 32 bytes.
    private static final Pattern QR_LOGIN_CONFIRM_PATH =
        Pattern.compile("/login/qr/confirm/[A-Za-z0-9_-]{43}/");

    private OriginPolicy() {}

    /**
     * Normalise an http(s) URL to its canonical origin (scheme://host[:port]).
     * Lowercases host, drops default ports (:443 for https, :80 for http), and
     * rejects credentials (userinfo), missing hosts, invalid ports, or other schemes.
     */
    public static String normalizeOrigin(String raw) {
        if (raw == null) {
            return null;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        final URI uri;
        try {
            uri = URI.create(trimmed);
        } catch (IllegalArgumentException e) {
            return null;
        }
        String scheme = uri.getScheme();
        if (scheme == null) {
            return null;
        }
        scheme = scheme.toLowerCase(Locale.ROOT);
        if (!"https".equals(scheme) && !"http".equals(scheme)) {
            return null;
        }
        if (uri.getRawUserInfo() != null) {
            return null;
        }
        String host = uri.getHost();
        if (host == null || host.isEmpty()) {
            return null;
        }
        host = host.toLowerCase(Locale.ROOT);

        int port = uri.getPort();
        if (port < -1 || port == 0 || port > 65535) {
            return null;
        }
        if (("https".equals(scheme) && port == 443) || ("http".equals(scheme) && port == 80)) {
            port = -1;
        }
        return scheme + "://" + host + (port > 0 ? ":" + port : "");
    }

    /** True iff host is a loopback address allowed to use plain HTTP in dev. */
    public static boolean isLoopbackHost(String host) {
        if (host == null) {
            return false;
        }
        String lower = host.toLowerCase(Locale.ROOT);
        return "localhost".equals(lower)
            || "127.0.0.1".equals(lower)
            || "::1".equals(lower)
            || "[::1]".equals(lower);
    }

    /**
     * Validate and normalise a configured server origin.
     * Rejects non-HTTPS remote hosts so cleartext traffic cannot be loaded.
     */
    public static String validateServerOrigin(String raw) {
        String normalized = normalizeOrigin(raw);
        if (normalized == null) {
            return null;
        }
        URI uri = URI.create(normalized);
        if ("http".equals(uri.getScheme()) && !isLoopbackHost(uri.getHost())) {
            return null;
        }
        return normalized;
    }

    /** True iff candidateUrl is an http(s) URL with the exact same origin. */
    public static boolean isSameOrigin(String candidateUrl, String allowedOrigin) {
        String allowed = normalizeOrigin(allowedOrigin);
        if (allowed == null) {
            return false;
        }
        String candidate = normalizeOrigin(candidateUrl);
        return candidate != null && candidate.equals(allowed);
    }

    /** A scan may only open the configured server's login confirmation route. */
    public static String qrLoginConfirmationUrl(String scannedText, String serverOrigin) {
        String allowed = validateServerOrigin(serverOrigin);
        if (allowed == null || !isSameOrigin(scannedText, allowed)) {
            return null;
        }
        URI uri = URI.create(scannedText.trim());
        String path = uri.getRawPath();
        if (uri.getRawQuery() != null || uri.getRawFragment() != null
            || path == null || !QR_LOGIN_CONFIRM_PATH.matcher(path).matches()) {
            return null;
        }
        return allowed + path;
    }

    /**
     * Decide whether a WebView navigation should remain inside the iChat Pro
     * WebView instead of being handed off externally or blocked.
     *
     * Top-level `data:` URLs are blocked. `blob:` URLs are only permitted when
     * their embedded origin matches the local or configured server origin.
     */
    public static boolean shouldKeepInWebView(String candidateUrl, String localOrigin, String serverOrigin) {
        if (candidateUrl == null) {
            return false;
        }
        String trimmed = candidateUrl.trim();
        if (trimmed.isEmpty()) {
            return false;
        }
        String lower = trimmed.toLowerCase(Locale.ROOT);
        if (lower.startsWith("blob:")) {
            String embedded = trimmed.substring(5);
            return (localOrigin != null && isSameOrigin(embedded, localOrigin))
                || (serverOrigin != null && isSameOrigin(embedded, serverOrigin));
        }
        if (localOrigin != null && isSameOrigin(trimmed, localOrigin)) {
            return true;
        }
        return serverOrigin != null && isSameOrigin(trimmed, serverOrigin);
    }

    /**
     * Decide whether stepping back from currentUrl to prevUrl in WebView
     * history is a valid in-app navigation rather than crossing the local shell
     * or auth redirect boundaries (which would create an infinite Back trap).
     */
    public static boolean canGoBackWithinServer(
        String currentUrl,
        String prevUrl,
        String localOrigin,
        String serverOrigin
    ) {
        if (serverOrigin == null || currentUrl == null || prevUrl == null) {
            return false;
        }
        if (!isSameOrigin(currentUrl, serverOrigin) || !isSameOrigin(prevUrl, serverOrigin)) {
            return false;
        }
        if (localOrigin != null && isSameOrigin(prevUrl, localOrigin)) {
            return false;
        }
        final URI currentUri;
        final URI prevUri;
        try {
            currentUri = URI.create(currentUrl.trim());
            prevUri = URI.create(prevUrl.trim());
        } catch (IllegalArgumentException e) {
            return false;
        }
        String currentPath = normalizePath(currentUri.getPath());
        String prevPath = normalizePath(prevUri.getPath());
        String currentFragment = currentUri.getFragment();

        // After logout (on /login/ or another auth page), stepping back to an
        // authenticated page bounces right back via @login_required -> /login/.
        if (isAuthEntryPath(currentPath) && !isAuthEntryPath(prevPath)) {
            return false;
        }

        // At the root chat workspace (without an active mobile chat hash),
        // stepping back to an auth page bounces right back via login_view -> /.
        boolean inMobileChatHash = "chat-open".equals(currentFragment)
            || "ai-assistant-open".equals(currentFragment);
        if ("/".equals(currentPath) && !inMobileChatHash && isAuthEntryPath(prevPath)) {
            return false;
        }

        return true;
    }

    private static String normalizePath(String rawPath) {
        if (rawPath == null || rawPath.isEmpty()) {
            return "/";
        }
        return rawPath.endsWith("/") ? rawPath : rawPath + "/";
    }

    private static boolean isAuthEntryPath(String normalizedPath) {
        return "/login/".equals(normalizedPath)
            || "/register/".equals(normalizedPath)
            || "/logout/".equals(normalizedPath)
            || "/password-reset/".equals(normalizedPath);
    }

    /**
     * Allowlist of URL schemes safe to hand off to Android's external browser
     * or dialer/mail client via ACTION_VIEW.
     */
    public static boolean isSafeExternalUri(String candidateUrl) {
        if (candidateUrl == null) {
            return false;
        }
        final URI uri;
        try {
            uri = URI.create(candidateUrl.trim());
        } catch (IllegalArgumentException e) {
            return false;
        }
        String scheme = uri.getScheme();
        if (scheme == null) {
            return false;
        }
        String lower = scheme.toLowerCase(Locale.ROOT);
        if ("https".equals(lower) || "http".equals(lower)) {
            return uri.getHost() != null && !uri.getHost().isEmpty();
        }
        return "mailto".equals(lower) || "tel".equals(lower);
    }

    /** Only intercept reverse-proxy / upstream unavailable HTTP statuses. */
    public static boolean isGatewayFailureStatus(int statusCode) {
        return statusCode == 502 || statusCode == 503 || statusCode == 504;
    }

    /** Build the local bundled offline fallback URL with URL-encoded metadata. */
    public static String buildOfflineUrl(String localOrigin, String code, String reason) {
        String base = normalizeOrigin(localOrigin);
        if (base == null) {
            base = "https://localhost";
        }
        StringBuilder sb = new StringBuilder(base).append("/?offline=1");
        if (code != null && !code.trim().isEmpty()) {
            sb.append("&code=").append(encodeParam(code.trim()));
        }
        if (reason != null && !reason.trim().isEmpty()) {
            sb.append("&reason=").append(encodeParam(reason.trim()));
        }
        return sb.toString();
    }

    private static String encodeParam(String value) {
        try {
            return URLEncoder.encode(value, "UTF-8").replace("+", "%20");
        } catch (UnsupportedEncodingException e) {
            throw new IllegalStateException("UTF-8 unavailable", e);
        }
    }
}
