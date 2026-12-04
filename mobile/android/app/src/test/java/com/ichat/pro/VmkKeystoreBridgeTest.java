package com.ichat.pro;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.Test;

public class VmkKeystoreBridgeTest {
    private static final String ORIGIN = "https://chat.example.test";

    @Test
    public void supportedListenerPublishesAvailableCapability() {
        AtomicBoolean installed = new AtomicBoolean();
        boolean available = VmkKeystoreBridge.tryRegister(ORIGIN, () -> true, () -> installed.set(true));
        assertTrue(installed.get());
        assertTrue(available);
        assertEquals("WebView iChatAndroid/1 iChatVmkKeystore/available",
            VmkKeystoreBridge.hostUserAgent("WebView", available));
    }

    @Test
    public void unavailableOrFailedListenerPublishesUnavailableCapability() {
        assertFalse(VmkKeystoreBridge.tryRegister(ORIGIN, () -> false, () -> {
            throw new AssertionError("unsupported listener must not be installed");
        }));
        assertFalse(VmkKeystoreBridge.tryRegister(ORIGIN, () -> true, () -> {
            throw new IllegalStateException("registration failed");
        }));
        assertEquals("WebView iChatAndroid/1 iChatVmkKeystore/unavailable",
            VmkKeystoreBridge.hostUserAgent("WebView", false));
    }
}
