package com.ichat.pro;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Bundle;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.SslErrorHandler;
import android.webkit.WebBackForwardList;
import android.webkit.WebHistoryItem;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.activity.OnBackPressedCallback;
import androidx.annotation.NonNull;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.Logger;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import org.json.JSONException;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    private static final String TAG = "iChatMainActivity";
    private static final String ENV_JSON_ASSET = "public/js/mobile-env.json";
    private static final int BG_LIGHT = Color.parseColor("#F8FAFC");
    private static final int BG_DARK = Color.parseColor("#0F172A");

    /**
     * In-page back handler for narrow mobile viewports: closes visible menus,
     * modals, or the chat details panel first, then returns from an open chat
     * conversation back to the sidebar list via window.backToSidebar().
     */
    private static final String BACK_DISMISS_JS =
        "(function(){"
            + "var ids=['main-menu-dropdown','chat-header-more-dropdown','fingerprint-modal'];"
            + "for(var i=0;i<ids.length;i++){"
            + "  var el=document.getElementById(ids[i]);"
            + "  if(el && !el.classList.contains('hidden')){"
            + "    el.classList.add('hidden'); return 'handled';"
            + "  }"
            + "}"
            + "var activeModal=document.querySelector('.modal-overlay.active, .modal-backdrop.active');"
            + "if(activeModal){"
            + "  var closeBtn=activeModal.querySelector('[data-close-modal], .modal-close, button[aria-label=\"Close\"]');"
            + "  if(closeBtn){ closeBtn.click(); return 'handled'; }"
            + "}"
            + "var details=document.getElementById('details-panel');"
            + "if(details && !details.classList.contains('hidden') && !details.classList.contains('collapsed') && details.offsetWidth > 0 && window.innerWidth < 768){"
            + "  var closeDetails=document.getElementById('legacy-close-details-btn') || details.querySelector('[data-ichat-onclick*=\"close\"], [data-ichat-onclick*=\"toggleDetails\"]');"
            + "  if(closeDetails){ closeDetails.click(); return 'handled'; }"
            + "}"
            + "var layout=document.querySelector('.chat-layout.chat-window-active');"
            + "if(layout && typeof window.backToSidebar === 'function'){"
            + "  window.backToSidebar(); return 'handled';"
            + "}"
            + "return 'unhandled';"
            + "})();";

    private String localOrigin = "https://localhost";
    private String serverOrigin = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        serverOrigin = loadConfiguredServerOrigin();
        Bridge currentBridge = getBridge();
        if (currentBridge != null) {
            String bridgeLocalUrl = currentBridge.getLocalUrl();
            String normalizedLocal = OriginPolicy.normalizeOrigin(bridgeLocalUrl);
            if (normalizedLocal != null) {
                localOrigin = normalizedLocal;
            }
            configureWebView(currentBridge);
        }

        configureSystemBarsAndInsets();
        registerBackButtonHandler();
    }

    @Override
    public void onPause() {
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override
    public void onStop() {
        CookieManager.getInstance().flush();
        super.onStop();
    }

    @Override
    public void onConfigurationChanged(@NonNull Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        applySystemBarAppearance(newConfig);
    }

    private void configureWebView(Bridge currentBridge) {
        WebView webView = currentBridge.getWebView();
        if (webView == null) {
            return;
        }
        WebSettings settings = webView.getSettings();
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(webView, false);

        currentBridge.setWebViewClient(new IChatWebViewClient(currentBridge));
    }

    private void configureSystemBarsAndInsets() {
        View contentView = findViewById(android.R.id.content);
        if (contentView != null) {
            ViewCompat.setOnApplyWindowInsetsListener(contentView, (view, windowInsets) -> {
                Insets insets = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars()
                        | WindowInsetsCompat.Type.displayCutout()
                        | WindowInsetsCompat.Type.ime()
                );
                view.setPadding(insets.left, insets.top, insets.right, insets.bottom);
                return WindowInsetsCompat.CONSUMED;
            });
            ViewCompat.requestApplyInsets(contentView);
        }
        applySystemBarAppearance(getResources().getConfiguration());
    }

    private void applySystemBarAppearance(Configuration config) {
        int nightModeFlags = config.uiMode & Configuration.UI_MODE_NIGHT_MASK;
        boolean isDark = nightModeFlags == Configuration.UI_MODE_NIGHT_YES;
        int bgColor = isDark ? BG_DARK : BG_LIGHT;

        View contentView = findViewById(android.R.id.content);
        if (contentView != null) {
            contentView.setBackgroundColor(bgColor);
        }
        View decorView = getWindow().getDecorView();
        decorView.setBackgroundColor(bgColor);

        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), decorView);
        if (controller != null) {
            controller.setAppearanceLightStatusBars(!isDark);
            controller.setAppearanceLightNavigationBars(!isDark);
        }
    }

    private void registerBackButtonHandler() {
        // Registered after BridgeActivity.onCreate() so it runs ahead of
        // Capacitor AppPlugin's default handler (which swallows Back when
        // canGoBack() is false).
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                Bridge currentBridge = getBridge();
                WebView webView = currentBridge != null ? currentBridge.getWebView() : null;
                if (webView == null) {
                    moveTaskToBack(true);
                    return;
                }
                String currentUrl = webView.getUrl();
                if (currentUrl == null || OriginPolicy.isSameOrigin(currentUrl, localOrigin)) {
                    moveTaskToBack(true);
                    return;
                }
                if (serverOrigin != null && OriginPolicy.isSameOrigin(currentUrl, serverOrigin)) {
                    webView.evaluateJavascript(BACK_DISMISS_JS, result -> {
                        if ("\"handled\"".equals(result)) {
                            return;
                        }
                        if (canGoBackWithinServer(webView)) {
                            webView.goBack();
                        } else {
                            moveTaskToBack(true);
                        }
                    });
                    return;
                }
                if (canGoBackWithinServer(webView)) {
                    webView.goBack();
                } else {
                    moveTaskToBack(true);
                }
            }
        });
    }

    private boolean canGoBackWithinServer(WebView webView) {
        if (!webView.canGoBack()) {
            return false;
        }
        WebBackForwardList list = webView.copyBackForwardList();
        int prevIndex = list.getCurrentIndex() - 1;
        if (prevIndex < 0) {
            return false;
        }
        WebHistoryItem prevItem = list.getItemAtIndex(prevIndex);
        if (prevItem == null || prevItem.getUrl() == null) {
            return false;
        }
        return !OriginPolicy.isSameOrigin(prevItem.getUrl(), localOrigin);
    }

    private String loadConfiguredServerOrigin() {
        try (InputStream stream = getAssets().open(ENV_JSON_ASSET);
             BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                sb.append(line).append('\n');
            }
            JSONObject obj = new JSONObject(sb.toString());
            return OriginPolicy.validateServerOrigin(obj.optString("origin", null));
        } catch (IOException e) {
            Logger.info(TAG, "No bundled mobile-env.json found; running in unconfigured shell mode.");
            return null;
        } catch (JSONException e) {
            Logger.error(TAG, "Malformed bundled mobile-env.json; ignoring configured origin.", e);
            return null;
        }
    }

    private String friendlyErrorMessage(int errorCode) {
        switch (errorCode) {
            case WebViewClient.ERROR_HOST_LOOKUP:
                return "无法解析服务器域名，请检查网络连接";
            case WebViewClient.ERROR_CONNECT:
                return "无法连接到服务器，请确认网络可用";
            case WebViewClient.ERROR_TIMEOUT:
                return "连接服务器超时，请稍后重试";
            case WebViewClient.ERROR_IO:
                return "网络读写中断，请稍后重试";
            case WebViewClient.ERROR_FAILED_SSL_HANDSHAKE:
                return "安全连接建立失败（TLS 握手异常）";
            default:
                return "网络连接失败，请检查网络后重试";
        }
    }

    private void openExternalSafely(String url) {
        if (!OriginPolicy.isSafeExternalUri(url)) {
            Logger.warn(TAG, "Blocked navigation to disallowed external URI scheme.");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(intent);
        } catch (ActivityNotFoundException e) {
            Logger.warn(TAG, "No external application available to handle URI.");
        }
    }

    private class IChatWebViewClient extends BridgeWebViewClient {

        IChatWebViewClient(Bridge bridge) {
            super(bridge);
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request != null ? request.getUrl() : null;
            String url = uri != null ? uri.toString() : null;
            if (OriginPolicy.shouldKeepInWebView(url, localOrigin, serverOrigin)) {
                return false;
            }
            openExternalSafely(url);
            return true;
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            super.onReceivedError(view, request, error);
            if (request == null || !request.isForMainFrame()) {
                return;
            }
            String failingUrl = request.getUrl() != null ? request.getUrl().toString() : null;
            if (serverOrigin == null || !OriginPolicy.isSameOrigin(failingUrl, serverOrigin)) {
                return;
            }
            CharSequence desc = error != null ? error.getDescription() : null;
            if (desc != null && desc.toString().contains("ERR_ABORTED")) {
                return;
            }
            int code = error != null ? error.getErrorCode() : WebViewClient.ERROR_UNKNOWN;
            String offlineUrl = OriginPolicy.buildOfflineUrl(
                localOrigin,
                String.valueOf(code),
                friendlyErrorMessage(code)
            );
            view.loadUrl(offlineUrl);
        }

        @Override
        public void onReceivedHttpError(
            WebView view,
            WebResourceRequest request,
            WebResourceResponse errorResponse
        ) {
            super.onReceivedHttpError(view, request, errorResponse);
            if (request == null || !request.isForMainFrame() || errorResponse == null) {
                return;
            }
            String failingUrl = request.getUrl() != null ? request.getUrl().toString() : null;
            if (serverOrigin == null || !OriginPolicy.isSameOrigin(failingUrl, serverOrigin)) {
                return;
            }
            int statusCode = errorResponse.getStatusCode();
            if (!OriginPolicy.isGatewayFailureStatus(statusCode)) {
                return;
            }
            String offlineUrl = OriginPolicy.buildOfflineUrl(
                localOrigin,
                "HTTP " + statusCode,
                "服务器暂时不可用，请稍后重试"
            );
            view.loadUrl(offlineUrl);
        }

        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            // Never bypass TLS verification.
            handler.cancel();
            String failingUrl = error != null ? error.getUrl() : null;
            if (serverOrigin != null && OriginPolicy.isSameOrigin(failingUrl, serverOrigin)) {
                String currentUrl = view.getUrl();
                if (currentUrl == null
                    || OriginPolicy.isSameOrigin(currentUrl, localOrigin)
                    || OriginPolicy.isSameOrigin(currentUrl, serverOrigin)) {
                    String offlineUrl = OriginPolicy.buildOfflineUrl(
                        localOrigin,
                        "TLS",
                        "安全证书校验失败，已拒绝不安全连接"
                    );
                    view.loadUrl(offlineUrl);
                }
            }
        }
    }
}
