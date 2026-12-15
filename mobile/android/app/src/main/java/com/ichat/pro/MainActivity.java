package com.ichat.pro;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.Network;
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
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.annotation.NonNull;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.Logger;
import com.google.zxing.client.android.Intents;
import com.journeyapps.barcodescanner.ScanContract;
import com.journeyapps.barcodescanner.ScanOptions;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import org.json.JSONException;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    private static final String TAG = "iChatMainActivity";
    private static final String ENV_JSON_ASSET = "public/js/mobile-env.json";
    private static final int BG_LIGHT = Color.parseColor("#F8FAFC");
    private static final int BG_DARK = Color.parseColor("#0F172A");
    private static final String QR_LOGIN_BRIDGE = "IChatQrLogin";
    private static final String QR_LOGIN_MENU_JS = """
        (() => {
            const bridge = window.IChatQrLogin;
            const menuItem = document.querySelector('#main-menu-dropdown .main-menu-item-custom');
            if (!bridge || !menuItem || document.getElementById('menu-scan-qr-btn')) return;

            const button = document.createElement('button');
            button.id = 'menu-scan-qr-btn';
            button.type = 'button';
            button.className = menuItem.className;

            const icon = document.createElement('i');
            icon.setAttribute('data-lucide', 'scan-line');
            icon.setAttribute('aria-hidden', 'true');
            const label = document.createElement('span');
            label.textContent = typeof window._t4 === 'function'
                ? window._t4('Scan to sign in', '扫一扫', '掃一掃', 'QRコードでログイン')
                : '扫一扫';
            button.append(icon, label);
            button.addEventListener('click', event => {
                if (typeof window.toggleMainMenu === 'function') window.toggleMainMenu(event);
                bridge.postMessage('scan');
            });
            menuItem.after(button);
            if (window.lucide) window.lucide.createIcons();
        })();
        """;

    /**
     * In-page back handler aligned with templates/pages/chat.html,
     * templates/components/drawer_menu.html, templates/components/right_panel.html,
     * and static/js/chat.js:
     *   1. Dismiss visible dropdown menus.
     *   2. Close open <dialog id="report-modal">.
     *   3. Close #fingerprint-modal or any visible .modal-backdrop.
     *   4. Close #drawer-menu-overlay.
     *   5. Collapse #right-panel when open.
     *   6. On narrow viewports (< 768px) with #chat-window-container visible:
     *      - If location.hash is #chat-open / #ai-assistant-open, return
     *        'unhandled' so webView.goBack() pops the hash cleanly via
     *        hashchange -> handleMobileNavigation() without adding extra history.
     *      - Otherwise call window.backToSidebar() as a fallback.
     */
    private static final String BACK_DISMISS_JS =
        "(function(){"
            + "if(typeof window.handleMobileBack==='function'){"
            + "  var res=window.handleMobileBack();"
            + "  if(res==='handled' || res==='unhandled'){ return res; }"
            + "}"
            + "var vault=document.getElementById('key-vault-dialog');"
            + "if(vault && vault.open){"
            + "  var vClose=vault.querySelector('[data-vault-action=\"close\"]');"
            + "  if(vClose && !vClose.hidden){ vClose.click(); }"
            + "  return 'handled';"
            + "}"
            + "var imgViewer=document.getElementById('image-preview-viewer');"
            + "if(imgViewer && !imgViewer.classList.contains('hidden')){"
            + "  if(typeof window.closeImagePreviewViewer==='function'){ window.closeImagePreviewViewer(); }"
            + "  else { imgViewer.classList.add('hidden'); }"
            + "  return 'handled';"
            + "}"
            + "var ctx=document.getElementById('context-menu') || document.querySelector('.context-menu.context-menu-visible');"
            + "if(ctx && ctx.classList.contains('context-menu-visible')){"
            + "  if(window.ContextMenu && typeof window.ContextMenu.hide==='function'){ window.ContextMenu.hide(); }"
            + "  else { ctx.classList.remove('context-menu-visible'); }"
            + "  return 'handled';"
            + "}"
            + "var menus=['main-menu-more-submenu','main-menu-dropdown','chat-header-more-dropdown','ai-header-more-dropdown','settings-home-more-dropdown','contacts-fab-menu','emoji-picker'];"
            + "for(var i=0;i<menus.length;i++){"
            + "  var m=document.getElementById(menus[i]);"
            + "  if(m && !m.classList.contains('hidden')){"
            + "    m.classList.add('hidden');"
            + "    if(menus[i]==='main-menu-dropdown'){"
            + "      var db=document.getElementById('drawer-btn');"
            + "      if(db) db.classList.remove('active','bg-bgSearch','text-textMain');"
            + "    }"
            + "    return 'handled';"
            + "  }"
            + "}"
            + "var report=document.getElementById('report-modal');"
            + "if(report && report.open && typeof report.close==='function'){"
            + "  report.close(); return 'handled';"
            + "}"
            + "var fp=document.getElementById('fingerprint-modal');"
            + "if(fp && !fp.classList.contains('hidden')){"
            + "  if(typeof window.closeFingerprintModal==='function'){ window.closeFingerprintModal(); }"
            + "  else { fp.classList.add('hidden'); fp.classList.remove('flex'); }"
            + "  return 'handled';"
            + "}"
            + "var modals=document.querySelectorAll('.modal-backdrop:not(.hidden)');"
            + "if(modals && modals.length>0){"
            + "  var top=modals[modals.length-1];"
            + "  var cancel=top.querySelector('[id^=\"close-\"], [id*=\"cancel\"], [data-ichat-onclick*=\"close\"]');"
            + "  if(cancel){ cancel.click(); }"
            + "  else { top.classList.add('hidden'); top.classList.remove('flex'); }"
            + "  return 'handled';"
            + "}"
            + "var drawer=document.getElementById('drawer-menu-overlay');"
            + "if(drawer && !drawer.classList.contains('hidden')){"
            + "  if(typeof window.toggleDrawer==='function'){ window.toggleDrawer(); }"
            + "  else { drawer.classList.add('hidden'); }"
            + "  return 'handled';"
            + "}"
            + "var rightPanel=document.getElementById('right-panel');"
            + "if(rightPanel && !rightPanel.classList.contains('collapsed') && rightPanel.offsetWidth>0){"
            + "  if(typeof window.toggleRightPanel==='function'){ window.toggleRightPanel(); }"
            + "  else { rightPanel.classList.add('collapsed'); }"
            + "  return 'handled';"
            + "}"
            + "var chatWin=document.getElementById('chat-window-container');"
            + "var isStandalone=chatWin && !document.getElementById('active-chat-window') && !document.getElementById('ai-assistant-window');"
            + "if(window.innerWidth<768 && isStandalone){ return 'unhandled'; }"
            + "var layout=document.querySelector('.chat-layout');"
            + "if(window.innerWidth<768 && chatWin && (!chatWin.classList.contains('hidden') || (layout && layout.classList.contains('chat-window-active')))){"
            + "  if(window.location.hash==='#chat-open' || window.location.hash==='#ai-assistant-open'){"
            + "    return 'unhandled';"
            + "  }"
            + "  if(typeof window.backToSidebar==='function'){"
            + "    window.backToSidebar(); return 'handled';"
            + "  }"
            + "}"
            + "return 'unhandled';"
            + "})();";

    private String localOrigin = "https://localhost";
    private String serverOrigin = null;
    private NativeChatBridge nativeChat;
    private ConnectivityManager connectivity;
    private final ConnectivityManager.NetworkCallback networkCallback =
        new ConnectivityManager.NetworkCallback() {
            @Override public void onAvailable(Network network) { notifyNetwork(true); }
            @Override public void onLost(Network network) { notifyNetwork(false); }
        };

    // The remote chat document does not necessarily load Capacitor's JS plugins.
    private void notifyNetwork(boolean available) {
        runOnUiThread(() -> {
            if (connectivity == null || serverOrigin == null || getBridge() == null) return;
            WebView view = getBridge().getWebView();
            if (view == null || !OriginPolicy.isSameOrigin(view.getUrl(), serverOrigin)) return;
            view.evaluateJavascript("window.dispatchEvent(new CustomEvent('ichat:network',"
                + "{detail:" + available + "}))", null);
        });
    }
    private final ActivityResultLauncher<ScanOptions> qrScanner =
        registerForActivityResult(new ScanContract(), result -> {
            String contents = result.getContents();
            if (contents == null) {
                return;
            }
            String confirmationUrl = OriginPolicy.qrLoginConfirmationUrl(contents, serverOrigin);
            if (confirmationUrl == null) {
                Toast.makeText(this, R.string.qr_login_scan_invalid_code, Toast.LENGTH_LONG).show();
                return;
            }
            Bridge currentBridge = getBridge();
            if (currentBridge != null && currentBridge.getWebView() != null) {
                currentBridge.getWebView().loadUrl(confirmationUrl);
            }
        });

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
            connectivity = getSystemService(ConnectivityManager.class);
            if (connectivity != null) {
                try {
                    connectivity.registerDefaultNetworkCallback(networkCallback);
                } catch (RuntimeException unavailable) {
                    connectivity = null; // Keep browser online and visibility retries.
                }
            }
        }

        // Capacitor 8's built-in SystemBars plugin owns systemBars/cutout/IME
        // inset padding on decorView; only configure bar icon contrast and
        // background colors here so insets are never double-applied.
        applySystemBarAppearance(getResources().getConfiguration());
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

        registerQrLoginBridge(webView);
        if (serverOrigin != null && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            nativeChat = new NativeChatBridge(this, webView, serverOrigin);
        }
        boolean keystoreAvailable = VmkKeystoreBridge.register(webView, serverOrigin);
        // The WebView exposes this capability before any page script can register a device.
        settings.setUserAgentString(VmkKeystoreBridge.hostUserAgent(settings.getUserAgentString(), keystoreAvailable));
        currentBridge.setWebViewClient(new IChatWebViewClient(currentBridge));
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (nativeChat != null) nativeChat.receive(intent);
    }

    @Override
    public void onDestroy() {
        if (connectivity != null) {
            connectivity.unregisterNetworkCallback(networkCallback);
            connectivity = null;
        }
        if (nativeChat != null) nativeChat.close();
        super.onDestroy();
    }

    private void registerQrLoginBridge(WebView webView) {
        if (serverOrigin == null || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            return;
        }
        WebViewCompat.addWebMessageListener(webView, QR_LOGIN_BRIDGE, Collections.singleton(serverOrigin),
            (view, message, sourceOrigin, isMainFrame, replyProxy) -> {
                if (isMainFrame && OriginPolicy.isSameOrigin(sourceOrigin.toString(), serverOrigin)
                    && OriginPolicy.isSameOrigin(view.getUrl(), serverOrigin)
                    && message.getType() == WebMessageCompat.TYPE_STRING && "scan".equals(message.getData())) {
                    openQrLoginScanner();
                }
            });
    }

    private void openQrLoginScanner() {
        if (!getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
            Toast.makeText(this, R.string.qr_login_scan_unavailable, Toast.LENGTH_LONG).show();
            return;
        }
        ScanOptions options = new ScanOptions()
            .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            .setPrompt(getString(R.string.qr_login_scan_prompt))
            .setOrientationLocked(false)
            .setBeepEnabled(false)
            .setBarcodeImageEnabled(false);
        options.addExtra(Intents.Scan.MISSING_CAMERA_PERMISSION_DIALOG_MESSAGE,
            getString(R.string.qr_login_scan_permission));
        options.addExtra(Intents.Scan.SCAN_TYPE, Intents.Scan.MIXED_SCAN);
        qrScanner.launch(options);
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
        if (prevItem == null) {
            return false;
        }
        return OriginPolicy.canGoBackWithinServer(
            webView.getUrl(),
            prevItem.getUrl(),
            localOrigin,
            serverOrigin
        );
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
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url.trim()));
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(intent);
        } catch (ActivityNotFoundException e) {
            Logger.warn(TAG, "No external application available to handle URI.");
        }
    }

    private class IChatWebViewClient extends BridgeWebViewClient {

        private String pendingMainFrameUrl = null;
        private String lastSslOfflineUrl = null;

        IChatWebViewClient(Bridge bridge) {
            super(bridge);
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request != null ? request.getUrl() : null;
            String url = uri != null ? uri.toString() : null;
            boolean isMainFrame = request != null && request.isForMainFrame();

            if (OriginPolicy.shouldKeepInWebView(url, localOrigin, serverOrigin)) {
                if (isMainFrame && serverOrigin != null && OriginPolicy.isSameOrigin(url, serverOrigin)) {
                    pendingMainFrameUrl = url;
                    lastSslOfflineUrl = null;
                }
                return false;
            }
            if (isMainFrame) {
                openExternalSafely(url);
            } else {
                Logger.warn(TAG, "Blocked foreign subframe navigation.");
            }
            return true;
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            super.onPageStarted(view, url, favicon);
            if (nativeChat != null) nativeChat.reset();
            if (serverOrigin != null && OriginPolicy.isSameOrigin(url, serverOrigin)) {
                pendingMainFrameUrl = url;
                lastSslOfflineUrl = null;
            } else if (OriginPolicy.isSameOrigin(url, localOrigin)) {
                pendingMainFrameUrl = null;
            }
        }

        @Override
        public void onPageCommitVisible(WebView view, String url) {
            super.onPageCommitVisible(view, url);
            if (serverOrigin != null && OriginPolicy.isSameOrigin(url, serverOrigin)) {
                pendingMainFrameUrl = null;
            }
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            if (serverOrigin != null && OriginPolicy.isSameOrigin(url, serverOrigin)) {
                pendingMainFrameUrl = null;
                view.evaluateJavascript(QR_LOGIN_MENU_JS, null);
            }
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
            if (failingUrl != null && failingUrl.equals(lastSslOfflineUrl)) {
                lastSslOfflineUrl = null;
                return;
            }
            CharSequence desc = error != null ? error.getDescription() : null;
            if (desc != null && desc.toString().contains("ERR_ABORTED")) {
                return;
            }
            pendingMainFrameUrl = null;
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
            pendingMainFrameUrl = null;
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
            if (serverOrigin == null || failingUrl == null || !OriginPolicy.isSameOrigin(failingUrl, serverOrigin)) {
                return;
            }
            // Only fall back to the offline screen for main-frame navigations,
            // never for background subresource/WebSocket TLS blips while the
            // user is actively chatting.
            String currentUrl = view.getUrl();
            boolean isMainFrameTlsFailure = currentUrl == null
                || OriginPolicy.isSameOrigin(currentUrl, localOrigin)
                || (pendingMainFrameUrl != null && pendingMainFrameUrl.equals(failingUrl));
            if (isMainFrameTlsFailure) {
                pendingMainFrameUrl = null;
                lastSslOfflineUrl = failingUrl;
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
