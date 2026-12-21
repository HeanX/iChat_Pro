package com.ichat.pro;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.CancellationSignal;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.webkit.WebView;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.app.NotificationCompat;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Collections;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import org.json.JSONObject;

/** Main-frame chat controls. File destinations are exclusively system picker results. */
final class NativeChatBridge {
    private static final String CHANNEL = "ichat_messages";
    private final MainActivity activity;
    private final WebView web;
    private final String origin;
    private final NotificationManager notifications;
    private final ActivityResultLauncher<String> permission;
    private final ActivityResultLauncher<String> picker;
    private final ActivityResultLauncher<String[]> openPicker;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final ThreadPoolExecutor sourceReads = NativeDocumentRead.newReadExecutor();
    private final ExecutorService sourceCleanup = Executors.newFixedThreadPool(2);
    private JavaScriptReplyProxy permissionReply;
    private long permissionId;
    private JavaScriptReplyProxy pending;
    private long pendingId, pendingSize, owner, clickedOwner, clickedConversation;
    private boolean picking, pickingSource;
    private Source source;
    // Only accessed on the serial IO executor.
    private OutputStream output;
    private long remaining, written;
    private String token;

    private final class Source {
        final long requestId;
        final String token = UUID.randomUUID().toString();
        final CancellationSignal opening = new CancellationSignal();
        final NativeDocumentRead read = new NativeDocumentRead(sourceReads, sourceCleanup, opening::cancel);
        boolean busy; // UI thread
        long bytes; // Read executor, one operation at a time

        Source(long requestId) {
            this.requestId = requestId;
        }
    }

    NativeChatBridge(MainActivity activity, WebView web, String origin) {
        this.activity = activity;
        this.web = web;
        this.origin = origin;
        notifications = activity.getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) {
            notifications.createNotificationChannel(new NotificationChannel(
                CHANNEL, "聊天消息", NotificationManager.IMPORTANCE_DEFAULT));
        }
        permission = activity.registerForActivityResult(new ActivityResultContracts.RequestPermission(), granted -> {
            JavaScriptReplyProxy reply = permissionReply;
            permissionReply = null;
            if (reply != null) respond(reply, permissionId, granted && allowed());
        });
        picker = activity.registerForActivityResult(new ActivityResultContracts.CreateDocument("application/octet-stream"),
            this::picked);
        openPicker = activity.registerForActivityResult(new ActivityResultContracts.OpenDocument(), this::opened);
        WebViewCompat.addWebMessageListener(web, "IChatNative", Collections.singleton(origin),
            (view, message, source, main, reply) -> {
                if (!main || !OriginPolicy.isSameOrigin(source.toString(), origin)
                    || !trusted() || message.getType() != WebMessageCompat.TYPE_STRING) return;
                long id = 0;
                try {
                    JSONObject request = new JSONObject(message.getData());
                    id = request.getLong("id");
                    dispatch(request, id, reply);
                } catch (Exception error) { respond(reply, id, null); }
            });
        receive(activity.getIntent());
    }

    private boolean trusted() { return OriginPolicy.isSameOrigin(web.getUrl(), origin); }

    void receive(Intent intent) {
        if (intent == null || !"com.ichat.pro.OPEN_CHAT".equals(intent.getAction())) return;
        clickedOwner = intent.getLongExtra("account", 0);
        clickedConversation = intent.getLongExtra("conversation", 0);
        intent.setAction(null);
        if (trusted()) web.evaluateJavascript("window.dispatchEvent(new Event('ichat:notification-click'))", null);
    }

    private void dispatch(JSONObject request, long id, JavaScriptReplyProxy reply) throws Exception {
        String op = request.getString("op");
        switch (op) {
            case "ready":
                owner = request.getLong("account");
                long selected = clickedOwner == owner && owner > 0 ? clickedConversation : 0;
                clickedOwner = clickedConversation = 0;
                respond(reply, id, selected);
                return;
            case "permission":
                if (Build.VERSION.SDK_INT >= 33 && permissionReply == null &&
                    activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    var prefs = activity.getSharedPreferences("notifications", 0);
                    if (!prefs.getBoolean("asked", false) || request.optBoolean("manual")) {
                        permissionReply = reply;
                        permissionId = id;
                        try {
                            permission.launch(Manifest.permission.POST_NOTIFICATIONS);
                        } catch (RuntimeException error) {
                            permissionReply = null;
                            throw error;
                        }
                        prefs.edit().putBoolean("asked", true).apply();
                        return;
                    }
                }
                respond(reply, id, allowed());
                return;
            case "notify":
                long conversation = request.getLong("conversation");
                if (owner > 0 && conversation > 0 && allowed()) showNotification(conversation);
                break;
            case "supportsOpen":
                respond(reply, id, true);
                return;
            case "pickSource":
                if (picking || source != null) { respond(reply, id, null); return; }
                if (NativeDocumentRead.isSaturated(sourceReads)) {
                    respond(reply, id, null, "source_busy");
                    return;
                }
                openPicker.launch(new String[]{"*/*"});
                pending = reply;
                pendingId = id;
                picking = true;
                pickingSource = true;
                return;
            case "cancelSourcePick":
                long requestId = request.getLong("requestId");
                if (pickingSource && pendingId == requestId) pending = null;
                if (source != null && source.requestId == requestId) closeSource();
                break;
            case "readChunk":
                readSource(request, id, reply);
                return;
            case "closeSource":
                if (source != null && source.token.equals(request.optString("sourceToken"))) closeSource();
                break;
            case "pickSaveTarget":
                if (picking) { respond(reply, id, null); return; }
                String name = request.getString("fileName").replaceAll("[\\\\/\\p{Cntrl}]", "_");
                pendingSize = request.getLong("totalBytes");
                if (pendingSize < 0) throw new IllegalArgumentException();
                picker.launch(name);
                pending = reply;
                pendingId = id;
                picking = true;
                return;
            case "writeChunk":
            case "seal":
            case "release":
                io.execute(() -> write(request, id, reply, op));
                return;
            default: throw new IllegalArgumentException();
        }
        respond(reply, id, true);
    }

    private boolean allowed() {
        if (Build.VERSION.SDK_INT >= 33 &&
            activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false;
        if (!notifications.areNotificationsEnabled()) return false;
        NotificationChannel channel = Build.VERSION.SDK_INT >= 26 ? notifications.getNotificationChannel(CHANNEL) : null;
        return channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
    }

    private void showNotification(long conversation) {
        Intent open = new Intent(activity, MainActivity.class).setAction("com.ichat.pro.OPEN_CHAT")
            .setData(Uri.parse("ichat-local://notification/" + owner + "/" + conversation))
            .putExtra("account", owner).putExtra("conversation", conversation)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent click = PendingIntent.getActivity(activity, 0, open,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        notifications.notify(owner + ":" + conversation, 1, new NotificationCompat.Builder(activity, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_chat).setContentTitle("iChat Pro")
            .setContentText("收到一条新消息").setContentIntent(click).setAutoCancel(true)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).build());
    }

    // Some providers report SIZE=0 for a non-empty SAF document. Read to EOF
    // from the selection itself. Never accept a URI or path supplied by JS.
    private void opened(Uri uri) {
        picking = false;
        pickingSource = false;
        JavaScriptReplyProxy reply = pending;
        pending = null;
        if (reply == null) return;
        long id = pendingId;
        try {
            if (uri == null) {
                respond(reply, id, new JSONObject().put("canceled", true));
                return;
            }
            if (!"content".equals(uri.getScheme())) throw new IllegalArgumentException();
            Source selection = new Source(id);
            source = selection;
            runSource(selection, id, reply, () -> {
                String name = "attachment";
                try (Cursor cursor = activity.getContentResolver().query(uri,
                        new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null, selection.opening)) {
                    if (cursor != null && cursor.moveToFirst() && !cursor.isNull(0)) name = cursor.getString(0);
                }
                String type = activity.getContentResolver().getType(uri);
                AssetFileDescriptor descriptor = activity.getContentResolver()
                    .openAssetFileDescriptor(uri, "r", selection.opening);
                if (descriptor == null) throw new IllegalStateException();
                InputStream input;
                try {
                    input = descriptor.createInputStream();
                } catch (Exception error) {
                    descriptor.close();
                    throw error;
                }
                if (selection.read.attach(input)) {
                    finishSource(selection, id, reply, new JSONObject().put("sourceToken", selection.token)
                        .put("name", name.replaceAll("[\\\\/\\p{Cntrl}]", "_")).put("type", type), false);
                }
            });
        } catch (Exception error) {
            closeSource();
            respond(reply, id, null);
        }
    }

    private void readSource(JSONObject request, long id, JavaScriptReplyProxy reply) throws Exception {
        Source selection = source;
        if (selection == null || selection.busy || !selection.token.equals(request.optString("sourceToken"))) {
            respond(reply, id, null);
            return;
        }
        long offset = request.getLong("offset");
        runSource(selection, id, reply, () -> {
            InputStream input = selection.read.stream();
            if (input == null || offset != selection.bytes) throw new IllegalArgumentException();
            byte[] buffer = new byte[128 * 1024];
            int count = input.read(buffer);
            if (count < 0) {
                finishSource(selection, id, reply, new JSONObject().put("done", true), true);
            } else {
                selection.bytes += count;
                if (count == 0 || selection.bytes > 100L * 1024 * 1024) {
                    finishSource(selection, id, reply, new JSONObject().put("tooLarge", count > 0), true);
                } else {
                    finishSource(selection, id, reply, new JSONObject()
                        .put("data", Base64.encodeToString(buffer, 0, count, Base64.NO_WRAP)), false);
                }
            }
        });
    }

    private interface SourceOperation {
        void run() throws Exception;
    }

    private void runSource(Source selection, long id, JavaScriptReplyProxy reply, SourceOperation op) {
        selection.busy = true;
        try {
            selection.read.submit(() -> {
                try { op.run(); }
                catch (Exception error) { finishSource(selection, id, reply, null, true); }
            });
        } catch (RejectedExecutionException error) {
            closeSource();
            respond(reply, id, null, "source_busy");
        }
    }

    private void finishSource(Source selection, long id, JavaScriptReplyProxy reply, Object value, boolean done) {
        web.post(() -> {
            if (source != selection) return;
            selection.busy = false;
            if (done) closeSource();
            respond(reply, id, value);
        });
    }

    private void closeSource() {
        Source selection = source;
        source = null;
        if (selection != null) selection.read.cancel();
    }

    private void picked(Uri uri) {
        picking = false;
        JavaScriptReplyProxy reply = pending;
        pending = null;
        if (reply == null) return;
        long size = pendingSize, id = pendingId;
        io.execute(() -> {
            try {
                if (uri == null) { respond(reply, id, new JSONObject().put("canceled", true)); return; }
                if (output != null || !"content".equals(uri.getScheme())) throw new IllegalStateException();
                output = activity.getContentResolver().openOutputStream(uri, "wt");
                if (output == null) throw new IllegalStateException();
                token = UUID.randomUUID().toString();
                written = 0;
                remaining = size;
                respond(reply, id, new JSONObject().put("token", token));
            } catch (Exception error) { respond(reply, id, null); }
        });
    }

    private void write(JSONObject request, long id, JavaScriptReplyProxy reply, String op) {
        if (output == null || !token.equals(request.optString("token"))) { respond(reply, id, null); return; }
        try {
            if ("writeChunk".equals(op)) {
                if (request.getLong("offset") != written) throw new IllegalArgumentException();
                byte[] data = Base64.decode(request.getString("dataBase64"), Base64.NO_WRAP);
                if (data.length > 2 * 1024 * 1024 || data.length > remaining) throw new IllegalArgumentException();
                output.write(data);
                written += data.length;
                remaining -= data.length;
                respond(reply, id, new JSONObject().put("written", written));
                return;
            }
            if ("seal".equals(op) && remaining != 0) throw new IllegalArgumentException();
            output.close();
            output = null;
            respond(reply, id, true);
        } catch (Exception error) { discard(); respond(reply, id, null); }
    }

    private void respond(JavaScriptReplyProxy reply, long id, Object value) {
        respond(reply, id, value, "write_failed");
    }

    private void respond(JavaScriptReplyProxy reply, long id, Object value, String errorCode) {
        web.post(() -> {
            try {
                JSONObject result = new JSONObject().put("id", id).put("ok", value != null);
                if (value == null) result.put("code", errorCode);
                else result.put("value", value);
                reply.postMessage(result.toString());
            } catch (Exception ignored) { /* document already gone */ }
        });
    }

    private void discard() {
        try { if (output != null) output.close(); } catch (Exception ignored) {}
        output = null;
    }

    void reset() {
        permissionReply = null;
        pending = null;
        owner = 0;
        closeSource();
        io.execute(this::discard);
    }

    void close() {
        reset();
        io.shutdown();
        sourceReads.shutdownNow();
        sourceCleanup.shutdown();
    }
}
