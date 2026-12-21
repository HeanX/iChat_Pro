package com.ichat.pro;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import org.junit.After;
import org.junit.Test;

public class NativeDocumentReadTest {
    private final ThreadPoolExecutor reads = NativeDocumentRead.newReadExecutor();
    private final ExecutorService cleanup = Executors.newFixedThreadPool(2);

    @After
    public void stopWorkers() {
        reads.shutdownNow();
        cleanup.shutdownNow();
    }

    @Test
    public void cancelClosesBlockedReadAndAllowsAnotherSelection() throws Exception {
        CountDownLatch reading = new CountDownLatch(1);
        CountDownLatch closed = new CountDownLatch(1);
        CountDownLatch finishRead = new CountDownLatch(1);
        CountDownLatch nextRead = new CountDownLatch(1);
        NativeDocumentRead first = new NativeDocumentRead(reads, cleanup, () -> {});
        NativeDocumentRead second = new NativeDocumentRead(reads, cleanup, () -> {});
        var stalled = new InputStream() {
            @Override
            public int read() {
                reading.countDown();
                awaitIgnoringInterrupt(finishRead);
                return -1;
            }

            @Override
            public void close() {
                closed.countDown();
            }
        };
        assertTrue(first.attach(stalled));
        try {
            first.submit(stalled::read);
            assertTrue(reading.await(2, TimeUnit.SECONDS));
            first.cancel();
            second.submit(nextRead::countDown);
            assertTrue(closed.await(2, TimeUnit.SECONDS));
            assertTrue(nextRead.await(2, TimeUnit.SECONDS));
            assertNull(first.stream());
        } finally {
            finishRead.countDown();
        }
    }

    @Test
    public void aStreamReturnedAfterCancelIsClosedAndNeverPublished() throws Exception {
        CountDownLatch canceledOpen = new CountDownLatch(1);
        CountDownLatch closed = new CountDownLatch(1);
        NativeDocumentRead source = new NativeDocumentRead(reads, cleanup, canceledOpen::countDown);
        source.cancel();
        assertTrue(canceledOpen.await(2, TimeUnit.SECONDS));
        assertFalse(source.attach(new ByteArrayInputStream(new byte[0]) {
            @Override
            public void close() {
                closed.countDown();
            }
        }));
        assertTrue(closed.await(2, TimeUnit.SECONDS));
        assertNull(source.stream());
    }

    @Test
    public void aThirdSelectionFailsPromptlyWhileTwoCanceledReadsRemainStalled() throws Exception {
        CountDownLatch reading = new CountDownLatch(2);
        CountDownLatch closed = new CountDownLatch(2);
        CountDownLatch finishRead = new CountDownLatch(1);
        NativeDocumentRead first = new NativeDocumentRead(reads, cleanup, () -> {});
        NativeDocumentRead second = new NativeDocumentRead(reads, cleanup, () -> {});
        var stalled = new InputStream() {
            @Override
            public int read() {
                reading.countDown();
                awaitIgnoringInterrupt(finishRead);
                return -1;
            }

            @Override
            public void close() {
                closed.countDown();
            }
        };
        assertTrue(first.attach(stalled));
        assertTrue(second.attach(stalled));
        try {
            first.submit(stalled::read);
            second.submit(stalled::read);
            assertTrue(reading.await(2, TimeUnit.SECONDS));
            first.cancel();
            second.cancel();
            assertTrue(closed.await(2, TimeUnit.SECONDS));
            NativeDocumentRead third = new NativeDocumentRead(reads, cleanup, () -> {});
            assertTrue(NativeDocumentRead.isSaturated(reads));
            assertThrows(RejectedExecutionException.class, () -> third.submit(() -> {}));
            assertTrue(reads.getQueue().isEmpty());

            finishRead.countDown();
            reads.submit(() -> {}).get(2, TimeUnit.SECONDS);
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
            while (NativeDocumentRead.isSaturated(reads) && System.nanoTime() < deadline) {
                Thread.sleep(1);
            }
            CountDownLatch retried = new CountDownLatch(1);
            third.submit(retried::countDown);
            assertTrue(retried.await(2, TimeUnit.SECONDS));
        } finally {
            finishRead.countDown();
        }
    }

    private static void awaitIgnoringInterrupt(CountDownLatch latch) {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        long remaining;
        while ((remaining = deadline - System.nanoTime()) > 0) {
            try {
                latch.await(remaining, TimeUnit.NANOSECONDS);
                return;
            } catch (InterruptedException ignored) {
                // Simulate an external provider that hasn't returned after interruption.
            }
        }
    }
}
