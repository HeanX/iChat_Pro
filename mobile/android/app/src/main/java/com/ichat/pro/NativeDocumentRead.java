package com.ichat.pro;

import java.io.IOException;
import java.io.InputStream;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.Executor;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/** Owns one selected document, including cancellation while a provider is blocked. */
final class NativeDocumentRead {
    private final ThreadPoolExecutor reads;
    private final Executor cleanup;
    private final Runnable cancelOpen;
    // Only submit/cancel from the bridge's UI thread. The worker may attach a stream.
    private Future<?> work;
    private boolean canceled;
    private InputStream stream;

    NativeDocumentRead(ThreadPoolExecutor reads, Executor cleanup, Runnable cancelOpen) {
        this.reads = reads;
        this.cleanup = cleanup;
        this.cancelOpen = cancelOpen;
    }

    static ThreadPoolExecutor newReadExecutor() {
        // One provider can stall without blocking the next selection.
        return new ThreadPoolExecutor(2, 2, 0, TimeUnit.SECONDS, new ArrayBlockingQueue<>(1));
    }

    static boolean isSaturated(ThreadPoolExecutor reads) {
        return reads.getActiveCount() >= reads.getMaximumPoolSize();
    }

    void submit(Runnable job) {
        // The queue is for a continuation whose previous chunk is returning.
        // A fresh selection must never queue behind two stalled providers.
        if (stream() == null && isSaturated(reads)) {
            throw new RejectedExecutionException("Document read workers are busy");
        }
        work = reads.submit(job);
    }

    boolean attach(InputStream opened) {
        synchronized (this) {
            if (!canceled) {
                stream = opened;
                return true;
            }
        }
        close(opened);
        return false;
    }

    synchronized InputStream stream() {
        return stream;
    }

    void cancel() {
        InputStream opened;
        synchronized (this) {
            if (canceled) return;
            canceled = true;
            opened = stream;
            stream = null;
        }
        if (work != null) {
            work.cancel(true);
            reads.purge();
        }
        cleanup.execute(opened == null ? cancelOpen : () -> close(opened));
    }

    private static void close(InputStream input) {
        try { input.close(); } catch (IOException ignored) {}
    }
}
