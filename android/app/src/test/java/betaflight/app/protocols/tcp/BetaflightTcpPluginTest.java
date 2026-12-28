/*
 * This file is part of Betaflight.
 *
 * Betaflight is free software. You can redistribute this software
 * and/or modify this software under the terms of the GNU General
 * Public License as published by the Free Software Foundation,
 * either version 3 of the License, or (at your option) any later
 * version.
 *
 * Betaflight is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 *
 * See the GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public
 * License along with this software.
 *
 * If not, see <http://www.gnu.org/licenses/>.
 */

package betaflight.app.protocols.tcp;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.net.SocketAddress;
import java.net.SocketException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;

public class BetaflightTcpPluginTest {

    /**
     * Simulates an unreachable TCP handshake that blocks in Socket.connect() until
     * another thread closes the socket (or the test releases the latch).
     */
    private static final class BlockingSocket extends Socket {
        final CountDownLatch connectEntered = new CountDownLatch(1);
        final CountDownLatch releaseConnect = new CountDownLatch(1);
        private final CountDownLatch closedLatch = new CountDownLatch(1);
        private final AtomicBoolean closed = new AtomicBoolean(false);
        private final boolean throwOnClose;
        private final boolean manualRelease;

        BlockingSocket(boolean throwOnClose) {
            this(throwOnClose, false);
        }

        BlockingSocket(boolean throwOnClose, boolean manualRelease) {
            this.throwOnClose = throwOnClose;
            this.manualRelease = manualRelease;
        }

        @Override
        public void connect(SocketAddress endpoint, int timeout) throws IOException {
            connectEntered.countDown();
            try {
                CountDownLatch waitLatch = manualRelease ? releaseConnect : closedLatch;
                if (!waitLatch.await(10, TimeUnit.SECONDS)) {
                    throw new IOException("Timed out waiting for socket signal");
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new IOException("Interrupted", e);
            }
            if (throwOnClose && closed.get()) {
                throw new SocketException("Socket closed");
            }
        }

        @Override
        public void setSoTimeout(int timeout) {
            // No-op for JVM unit test
        }

        @Override
        public InputStream getInputStream() {
            return new InputStream() {
                @Override
                public int read() throws IOException {
                    try {
                        closedLatch.await(10, TimeUnit.SECONDS);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                    throw new SocketException("Socket closed");
                }
            };
        }

        @Override
        public OutputStream getOutputStream() {
            return new ByteArrayOutputStream();
        }

        @Override
        public synchronized void close() {
            closed.set(true);
            closedLatch.countDown();
            if (!manualRelease) {
                releaseConnect.countDown();
            }
        }

        @Override
        public boolean isClosed() {
            return closed.get();
        }
    }

    @Test
    public void handleOnDestroyDoesNotBlockWhileConnectIsPending() throws Exception {
        BlockingSocket blockingSocket = new BlockingSocket(true);
        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin(() -> blockingSocket);
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");
        BetaflightTcpPlugin.ConnectAttempt attempt = plugin.beginConnect(conn, null);
        assertNotNull(attempt);

        ExecutorService worker = Executors.newSingleThreadExecutor();
        ExecutorService mainThreadSim = Executors.newSingleThreadExecutor();
        AtomicReference<Throwable> connectFailure = new AtomicReference<>();
        try {
            Future<?> connectFuture = worker.submit(() -> {
                try {
                    plugin.openSocket(conn, attempt, "10.255.255.1", 5761);
                } catch (Throwable t) {
                    connectFailure.set(t);
                }
            });

            assertTrue("Worker should enter Socket.connect()",
                    blockingSocket.connectEntered.await(2, TimeUnit.SECONDS));

            // Simulate Android main thread calling Bridge.onDestroy() -> handleOnDestroy().
            // Must return well below Android's 5 s ANR threshold.
            Future<?> destroyFuture = mainThreadSim.submit(plugin::handleOnDestroy);
            destroyFuture.get(500, TimeUnit.MILLISECONDS);

            // Pending connect must abort immediately when destroy closes the socket.
            connectFuture.get(2, TimeUnit.SECONDS);
            assertTrue("Pending socket should be closed by destroy", blockingSocket.isClosed());
            assertNotNull("Blocked connect should abort with SocketException", connectFailure.get());
            assertTrue("Plugin should be marked destroyed", plugin.isDestroyed());
        } finally {
            blockingSocket.close();
            worker.shutdownNow();
            mainThreadSim.shutdownNow();
        }
    }

    @Test
    public void disconnectAbortsPendingConnectWithoutWaitingForTimeout() throws Exception {
        BlockingSocket blockingSocket = new BlockingSocket(true);
        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin(() -> blockingSocket);
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");
        BetaflightTcpPlugin.ConnectAttempt attempt = plugin.beginConnect(conn, null);
        assertNotNull(attempt);

        ExecutorService worker = Executors.newSingleThreadExecutor();
        ExecutorService disconnectWorker = Executors.newSingleThreadExecutor();
        AtomicReference<Throwable> connectFailure = new AtomicReference<>();
        try {
            Future<?> connectFuture = worker.submit(() -> {
                try {
                    plugin.openSocket(conn, attempt, "10.255.255.1", 5761);
                } catch (Throwable t) {
                    connectFailure.set(t);
                }
            });

            assertTrue("Worker should enter Socket.connect()",
                    blockingSocket.connectEntered.await(2, TimeUnit.SECONDS));

            conn.state.set(BetaflightTcpPlugin.ConnectionState.DISCONNECTING);

            Future<?> disconnectFuture = disconnectWorker.submit(() -> plugin.disconnectConnection(conn));
            disconnectFuture.get(1, TimeUnit.SECONDS);
            connectFuture.get(1, TimeUnit.SECONDS);

            assertTrue("Socket should be closed", blockingSocket.isClosed());
            assertNotNull("Blocked connect should abort", connectFailure.get());
            assertEquals(BetaflightTcpPlugin.ConnectionState.DISCONNECTED, conn.state.get());
            assertNull(conn.socket);
        } finally {
            blockingSocket.close();
            worker.shutdownNow();
            disconnectWorker.shutdownNow();
        }
    }

    @Test
    public void openSocketDoesNotConnectWhenDestroyedMidHandshake() throws Exception {
        // Socket returns cleanly from connect() right as handleOnDestroy() closes it.
        BlockingSocket racingSocket = new BlockingSocket(false);
        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin(() -> racingSocket);
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");
        BetaflightTcpPlugin.ConnectAttempt attempt = plugin.beginConnect(conn, null);
        assertNotNull(attempt);

        ExecutorService worker = Executors.newSingleThreadExecutor();
        try {
            Future<Socket> connectFuture = worker.submit(
                    () -> plugin.openSocket(conn, attempt, "10.255.255.1", 5761));

            assertTrue("Worker should enter Socket.connect()",
                    racingSocket.connectEntered.await(2, TimeUnit.SECONDS));

            Thread cleanup = plugin.destroyConnections();
            assertNotNull(cleanup);
            cleanup.join(2_000);

            Socket result = connectFuture.get(2, TimeUnit.SECONDS);
            assertNull("Destroyed plugin must not complete connection", result);
            assertTrue(racingSocket.isClosed());
            assertEquals(BetaflightTcpPlugin.ConnectionState.DISCONNECTED, conn.state.get());
        } finally {
            racingSocket.close();
            worker.shutdownNow();
        }
    }

    @Test
    public void staleConnectFailureDoesNotCloseReplacementSocket() {
        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin();
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");
        BetaflightTcpPlugin.ConnectAttempt staleAttempt = new BetaflightTcpPlugin.ConnectAttempt(null);
        BetaflightTcpPlugin.ConnectAttempt activeAttempt = plugin.beginConnect(conn, null);
        assertNotNull(activeAttempt);

        BlockingSocket staleSocket = new BlockingSocket(true);
        BlockingSocket activeSocket = new BlockingSocket(false);

        conn.socket = activeSocket;
        conn.state.set(BetaflightTcpPlugin.ConnectionState.CONNECTED);

        plugin.abortPendingSocket(conn, staleAttempt, staleSocket);

        assertTrue("Stale socket must be closed", staleSocket.isClosed());
        assertFalse("Replacement socket must remain open", activeSocket.isClosed());
        assertSame(activeSocket, conn.socket);
        assertSame(activeAttempt, conn.activeAttempt.get());
        assertEquals(BetaflightTcpPlugin.ConnectionState.CONNECTED, conn.state.get());
    }

    @Test
    public void startReaderThreadDoesNotSpawnAfterDestroy() throws Exception {
        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin();
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");

        Thread cleanup = plugin.destroyConnections();
        assertNotNull(cleanup);
        cleanup.join(2_000);
        assertFalse("Cleanup must finish", cleanup.isAlive());

        // Only the destroyed flag can stop the reader now.
        conn.state.set(BetaflightTcpPlugin.ConnectionState.CONNECTED);
        conn.input = new ByteArrayInputStream(new byte[0]);
        plugin.startReaderThreadLocked(conn);

        assertNull("Reader thread must not start after plugin destroy", conn.readerThread);
        assertFalse("Reader running flag must remain false after destroy", conn.readerRunning);
    }

    @Test
    public void openSocketSettlesRejectionBeforeThrowing() {
        Socket failingSocket = new Socket() {
            @Override
            public void connect(SocketAddress endpoint, int timeout) throws IOException {
                throw new SocketException("Connection refused");
            }
        };
        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin(() -> failingSocket);
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");
        AtomicReference<String> rejectedMessage = new AtomicReference<>();
        AtomicInteger rejectCount = new AtomicInteger(0);
        AtomicReference<BetaflightTcpPlugin.ConnectAttempt> attemptAtReject = new AtomicReference<>();
        AtomicReference<BetaflightTcpPlugin.ConnectionState> stateAtReject = new AtomicReference<>();

        BetaflightTcpPlugin.ConnectAttempt attempt = plugin.beginConnect(
                conn,
                new BetaflightTcpPlugin.CallSettlement() {
                    @Override
                    public void onResolved() {
                        throw new AssertionError("Failed connect must not resolve");
                    }

                    @Override
                    public void onRejected(String message) {
                        attemptAtReject.set(conn.activeAttempt.get());
                        stateAtReject.set(conn.state.get());
                        rejectedMessage.set(message);
                        rejectCount.incrementAndGet();
                    }
                });
        assertNotNull(attempt);

        boolean threw = false;
        try {
            plugin.openSocket(conn, attempt, "10.255.255.1", 5761);
        } catch (IOException e) {
            threw = true;
            assertEquals("Connection failed: Connection refused", rejectedMessage.get());
            assertEquals(1, rejectCount.get());
            assertSame("Rejection must settle before attempt ownership is released",
                    attempt, attemptAtReject.get());
            assertEquals("Rejection must settle before link transitions to DISCONNECTED",
                    BetaflightTcpPlugin.ConnectionState.CONNECTING, stateAtReject.get());
            assertNull(conn.activeAttempt.get());
            assertEquals(BetaflightTcpPlugin.ConnectionState.DISCONNECTED, conn.state.get());
        }
        assertTrue("openSocket() must rethrow connect failure", threw);
        assertFalse("Subsequent rejection must be a no-op", attempt.rejectOnce("late"));
        assertEquals(1, rejectCount.get());
    }

    @Test
    public void disconnectSettlesPendingConnectOnceBeforeReturning() throws Exception {
        // Attempt A blocks in connect(); disconnect must settle A before returning so a late
        // rejection from A's worker cannot fire after a replacement connection B starts.
        BlockingSocket socketA = new BlockingSocket(true);
        BlockingSocket socketB = new BlockingSocket(false, true);
        AtomicInteger created = new AtomicInteger(0);
        List<String> events = Collections.synchronizedList(new ArrayList<>());
        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin(
                () -> created.getAndIncrement() == 0 ? socketA : socketB) {
            @Override
            void startReaderThreadLocked(Connection c) {
                events.add("B:readerStarted");
            }
        };
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");

        BetaflightTcpPlugin.ConnectAttempt attemptA = plugin.beginConnect(
                conn,
                new BetaflightTcpPlugin.CallSettlement() {
                    @Override
                    public void onResolved() {
                        events.add("A:resolved");
                    }

                    @Override
                    public void onRejected(String message) {
                        events.add("A:rejected");
                    }
                });
        assertNotNull(attemptA);

        ExecutorService workerA = Executors.newSingleThreadExecutor();
        try {
            Future<?> futureA = workerA.submit(() -> {
                try {
                    plugin.openSocket(conn, attemptA, "10.255.255.1", 5761);
                } catch (Exception e) {
                    attemptA.rejectOnce("Connection failed: " + e.getMessage());
                }
            });

            assertTrue(socketA.connectEntered.await(2, TimeUnit.SECONDS));

            // Disconnect settles A before returning.
            conn.state.set(BetaflightTcpPlugin.ConnectionState.DISCONNECTING);
            plugin.disconnectConnection(conn);
            events.add("disconnect:done");

            // Connect B starts and succeeds.
            BetaflightTcpPlugin.ConnectAttempt attemptB = plugin.beginConnect(
                    conn,
                    new BetaflightTcpPlugin.CallSettlement() {
                        @Override
                        public void onResolved() {
                            events.add("B:resolved");
                        }

                        @Override
                        public void onRejected(String message) {
                            events.add("B:rejected");
                        }
                    });
            assertNotNull(attemptB);
            socketB.releaseConnect.countDown();
            Socket connectedB = plugin.openSocket(conn, attemptB, "127.0.0.1", 5761);
            assertSame(socketB, connectedB);

            // Wait for A's worker to finish; A must NOT reject a second time after B resolved.
            futureA.get(2, TimeUnit.SECONDS);

            assertEquals(List.of("A:rejected", "disconnect:done", "B:resolved", "B:readerStarted"), events);
            assertEquals(BetaflightTcpPlugin.ConnectionState.CONNECTED, conn.state.get());
            assertSame(socketB, conn.socket);
        } finally {
            plugin.disconnectConnection(conn);
            socketA.close();
            socketB.close();
            workerA.shutdownNow();
        }
    }

    @Test
    public void staleAttemptCannotOverwriteReplacementSocketBeforeConnect() throws Exception {
        // Attempt A is admitted, then disconnected and replaced by Attempt B before A enters openSocket().
        BlockingSocket staleSocket = new BlockingSocket(false, true);
        BlockingSocket replacementSocket = new BlockingSocket(false, true);
        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin(() -> staleSocket);
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");

        BetaflightTcpPlugin.ConnectAttempt attemptA = plugin.beginConnect(conn, null);
        assertNotNull(attemptA);
        plugin.disconnectConnection(conn);

        BetaflightTcpPlugin.ConnectAttempt attemptB = plugin.beginConnect(conn, null);
        assertNotNull(attemptB);
        conn.socket = replacementSocket;

        // Stale Attempt A now runs openSocket(); it must reject itself without touching B.
        Socket resultA = plugin.openSocket(conn, attemptA, "10.255.255.1", 5761);

        assertNull("Stale attempt must not proceed", resultA);
        assertTrue("Stale socket must be closed", staleSocket.isClosed());
        assertFalse("Replacement socket must remain open", replacementSocket.isClosed());
        assertSame(replacementSocket, conn.socket);
        assertSame(attemptB, conn.activeAttempt.get());
        assertEquals(BetaflightTcpPlugin.ConnectionState.CONNECTING, conn.state.get());
    }

    @Test
    public void staleAttemptCompletionCannotResetReplacementConnectingState() throws Exception {
        // Attempt A finishes connect() cleanly, but disconnect + Attempt B already took ownership.
        BlockingSocket socketA = new BlockingSocket(false, true);
        BlockingSocket socketB = new BlockingSocket(false, true);
        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin(() -> socketA);
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");

        BetaflightTcpPlugin.ConnectAttempt attemptA = plugin.beginConnect(conn, null);
        assertNotNull(attemptA);

        ExecutorService workerA = Executors.newSingleThreadExecutor();
        try {
            Future<Socket> futureA = workerA.submit(
                    () -> plugin.openSocket(conn, attemptA, "10.255.255.1", 5761));

            assertTrue(socketA.connectEntered.await(2, TimeUnit.SECONDS));

            // Disconnect clears A and Attempt B claims CONNECTING with socketB.
            plugin.disconnectConnection(conn);
            BetaflightTcpPlugin.ConnectAttempt attemptB = plugin.beginConnect(conn, null);
            assertNotNull(attemptB);
            conn.socket = socketB;

            // Release A's handshake cleanly; A must detect mismatch without resetting B's CONNECTING state.
            socketA.releaseConnect.countDown();
            assertNull(futureA.get(2, TimeUnit.SECONDS));

            assertTrue("Stale socket A must be closed", socketA.isClosed());
            assertFalse("Replacement socket B must remain open", socketB.isClosed());
            assertSame(socketB, conn.socket);
            assertSame(attemptB, conn.activeAttempt.get());
            assertEquals(BetaflightTcpPlugin.ConnectionState.CONNECTING, conn.state.get());
        } finally {
            socketA.releaseConnect.countDown();
            socketA.close();
            socketB.close();
            workerA.shutdownNow();
        }
    }

    @Test
    public void staleReaderEofAndErrorDoNotCloseReplacementConnection() {
        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin();
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");
        BetaflightTcpPlugin.ConnectAttempt activeAttempt = plugin.beginConnect(conn, null);
        assertNotNull(activeAttempt);

        InputStream staleInput = new ByteArrayInputStream(new byte[0]);
        InputStream activeInput = new ByteArrayInputStream(new byte[]{1, 2, 3});
        BlockingSocket activeSocket = new BlockingSocket(false);

        conn.socket = activeSocket;
        conn.input = activeInput;
        conn.readerRunning = true;
        conn.state.set(BetaflightTcpPlugin.ConnectionState.CONNECTED);

        assertFalse("Stale reader EOF must be ignored",
                plugin.notifyDisconnectFromPeer(conn, staleInput));
        assertFalse("Stale reader error must be ignored",
                plugin.handleReaderError(conn, staleInput, new SocketException("old reader")));

        assertFalse("Replacement socket must remain open", activeSocket.isClosed());
        assertSame(activeInput, conn.input);
        assertSame(activeAttempt, conn.activeAttempt.get());
        assertEquals(BetaflightTcpPlugin.ConnectionState.CONNECTED, conn.state.get());
    }

    @Test
    public void repeatedDisconnectSharesSingleCleanupAndDoesNotCloseReplacement() throws Exception {
        BlockingSocket socketA = new BlockingSocket(true);
        BlockingSocket socketB = new BlockingSocket(false, true);
        AtomicInteger created = new AtomicInteger(0);
        List<String> events = Collections.synchronizedList(new ArrayList<>());
        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin(
                () -> created.getAndIncrement() == 0 ? socketA : socketB) {
            @Override
            void startReaderThreadLocked(Connection c) {
                events.add("B:readerStarted");
            }
        };
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");

        BetaflightTcpPlugin.ConnectAttempt attemptA = plugin.beginConnect(
                conn,
                new BetaflightTcpPlugin.CallSettlement() {
                    @Override
                    public void onResolved() {
                        events.add("A:resolved");
                    }

                    @Override
                    public void onRejected(String message) {
                        events.add("A:rejected");
                    }
                });
        assertNotNull(attemptA);

        ExecutorService workerA = Executors.newSingleThreadExecutor();
        try {
            Future<?> futureA = workerA.submit(() -> {
                try {
                    plugin.openSocket(conn, attemptA, "10.255.255.1", 5761);
                } catch (Exception e) {
                    attemptA.rejectOnce("Connection failed: " + e.getMessage());
                }
            });

            assertTrue(socketA.connectEntered.await(2, TimeUnit.SECONDS));

            BetaflightTcpPlugin.DisconnectAdmission first = plugin.admitDisconnect(
                    conn,
                    new BetaflightTcpPlugin.CallSettlement() {
                        @Override
                        public void onResolved() {
                            events.add("D1:resolved");
                        }

                        @Override
                        public void onRejected(String message) {
                            events.add("D1:rejected");
                        }
                    });
            BetaflightTcpPlugin.DisconnectAdmission second = plugin.admitDisconnect(
                    conn,
                    new BetaflightTcpPlugin.CallSettlement() {
                        @Override
                        public void onResolved() {
                            events.add("D2:resolved");
                        }

                        @Override
                        public void onRejected(String message) {
                            events.add("D2:rejected");
                        }
                    });

            assertEquals(BetaflightTcpPlugin.DisconnectAdmission.STARTED_CLEANUP, first);
            assertEquals(BetaflightTcpPlugin.DisconnectAdmission.JOINED_IN_FLIGHT, second);
            assertTrue("Neither disconnect may resolve before cleanup settles pending connect",
                    events.isEmpty());
            assertNull("Reconnect must wait until in-flight disconnect finishes",
                    plugin.beginConnect(conn, null));

            // Single shared cleanup settles A first, then resolves both disconnect waiters.
            plugin.runDisconnectCleanup(conn);
            futureA.get(2, TimeUnit.SECONDS);

            assertEquals(List.of("A:rejected", "D1:resolved", "D2:resolved"), events);
            assertEquals(BetaflightTcpPlugin.DisconnectAdmission.ALREADY_DISCONNECTED,
                    plugin.admitDisconnect(conn, null));

            // Reconnect B immediately after disconnect settles; no stale second worker exists to close it.
            BetaflightTcpPlugin.ConnectAttempt attemptB = plugin.beginConnect(
                    conn,
                    new BetaflightTcpPlugin.CallSettlement() {
                        @Override
                        public void onResolved() {
                            events.add("B:resolved");
                        }

                        @Override
                        public void onRejected(String message) {
                            events.add("B:rejected");
                        }
                    });
            assertNotNull(attemptB);
            socketB.releaseConnect.countDown();
            Socket connectedB = plugin.openSocket(conn, attemptB, "127.0.0.1", 5761);

            assertSame(socketB, connectedB);
            assertFalse("Replacement socket must remain open", socketB.isClosed());
            assertEquals(BetaflightTcpPlugin.ConnectionState.CONNECTED, conn.state.get());
            assertEquals(
                    List.of("A:rejected", "D1:resolved", "D2:resolved", "B:resolved", "B:readerStarted"),
                    events);
        } finally {
            plugin.disconnectConnection(conn);
            socketA.close();
            socketB.close();
            workerA.shutdownNow();
        }
    }

    @Test
    public void staleReaderBytesDroppedAfterReplacementConnects() throws Exception {
        BlockingSocket socketA = new BlockingSocket(false, true);
        BlockingSocket socketB = new BlockingSocket(false, true);
        socketA.releaseConnect.countDown();
        socketB.releaseConnect.countDown();

        AtomicInteger created = new AtomicInteger(0);
        List<String> emitted = Collections.synchronizedList(new ArrayList<>());
        CountDownLatch inFlightEmitEntered = new CountDownLatch(1);
        CountDownLatch releaseInFlightEmit = new CountDownLatch(1);
        AtomicBoolean inFlightEmitReleased = new AtomicBoolean(false);

        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin(
                () -> created.getAndIncrement() == 0 ? socketA : socketB) {
            @Override
            void startReaderThreadLocked(Connection c) {
                // Controlled directly by the test so reader scheduling is deterministic.
            }

            @Override
            void emitLinkEvent(String event, String link, String detailKey, String detailValue) {
                if ("in-flight-A".equals(detailValue)) {
                    inFlightEmitEntered.countDown();
                    try {
                        inFlightEmitReleased.set(releaseInFlightEmit.await(2, TimeUnit.SECONDS));
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                }
                emitted.add(event + ":" + link + ":" + detailKey + "=" + detailValue);
            }
        };
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");

        // Open connection A and capture its input stream as reader A would.
        BetaflightTcpPlugin.ConnectAttempt attemptA = plugin.beginConnect(conn, null);
        assertNotNull(attemptA);
        assertSame(socketA, plugin.openSocket(conn, attemptA, "127.0.0.1", 5761));
        InputStream inputA = conn.input;
        assertNotNull(inputA);

        AtomicReference<Thread> disconnectThread = new AtomicReference<>();
        ExecutorService staleReader = Executors.newSingleThreadExecutor();
        ExecutorService disconnectWorker = Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(r, "test-disconnect-worker");
            disconnectThread.set(t);
            return t;
        });
        try {
            // Prove disconnect waits for an in-flight emit under admissionLock before clearing conn.input.
            Future<Boolean> inFlightFuture = staleReader.submit(
                    () -> plugin.deliverDataReceived(conn, inputA, "in-flight-A"));
            assertTrue(inFlightEmitEntered.await(2, TimeUnit.SECONDS));

            Future<BetaflightTcpPlugin.DisconnectAdmission> disconnectFuture = disconnectWorker.submit(() -> {
                BetaflightTcpPlugin.DisconnectAdmission admission = plugin.admitDisconnect(conn, null);
                plugin.runDisconnectCleanup(conn);
                return admission;
            });

            // Wait until disconnect blocks on admissionLock held by the in-flight emit.
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
            while (System.nanoTime() < deadline) {
                Thread worker = disconnectThread.get();
                if (worker != null && worker.getState() == Thread.State.BLOCKED) {
                    break;
                }
                Thread.yield();
            }
            assertNotNull(disconnectThread.get());
            assertEquals("Disconnect must block on admissionLock while emit is in flight",
                    Thread.State.BLOCKED, disconnectThread.get().getState());

            releaseInFlightEmit.countDown();

            assertTrue(inFlightFuture.get(2, TimeUnit.SECONDS));
            assertTrue("In-flight emit must be released by test signal, not timeout",
                    inFlightEmitReleased.get());
            assertEquals(BetaflightTcpPlugin.DisconnectAdmission.STARTED_CLEANUP,
                    disconnectFuture.get(2, TimeUnit.SECONDS));
            assertNull("Disconnect must clear conn.input under admissionLock", conn.input);

            // Open replacement connection B on the same link.
            BetaflightTcpPlugin.ConnectAttempt attemptB = plugin.beginConnect(conn, null);
            assertNotNull(attemptB);
            assertSame(socketB, plugin.openSocket(conn, attemptB, "127.0.0.1", 5761));
            InputStream inputB = conn.input;
            assertNotNull(inputB);

            // Old reader A resumes after B connects; its buffered chunk must be dropped.
            Future<Boolean> staleDeliver = staleReader.submit(
                    () -> plugin.deliverDataReceived(conn, inputA, "stale-A"));
            assertFalse("Stale reader must not deliver bytes after replacement connects",
                    staleDeliver.get(2, TimeUnit.SECONDS));

            // Active reader B continues delivering normally.
            assertTrue(plugin.deliverDataReceived(conn, inputB, "fresh-B"));
            assertEquals(
                    List.of("dataReceived:main:data=in-flight-A", "dataReceived:main:data=fresh-B"),
                    emitted);
        } finally {
            releaseInFlightEmit.countDown();
            plugin.disconnectConnection(conn);
            socketA.close();
            socketB.close();
            staleReader.shutdownNow();
            disconnectWorker.shutdownNow();
        }
    }

    @Test
    public void failedSendNotifiesJavaScriptOnlyWhenLinkWasActive() {
        List<String> emitted = Collections.synchronizedList(new ArrayList<>());
        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin() {
            @Override
            void emitLinkEvent(String event, String link, String detailKey, String detailValue) {
                emitted.add(event + ":" + link + ":" + detailKey + "=" + detailValue);
            }
        };
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");

        // Case 1: Send fails while link is active; must emit dataReceivedError and close link.
        BlockingSocket activeSocket = new BlockingSocket(false);
        InputStream activeInput = new ByteArrayInputStream(new byte[0]);
        OutputStream activeOutput = new ByteArrayOutputStream();
        conn.socket = activeSocket;
        conn.input = activeInput;
        conn.output = activeOutput;
        conn.readerRunning = true;
        conn.state.set(BetaflightTcpPlugin.ConnectionState.CONNECTED);

        assertTrue(plugin.handleSendError(conn, activeOutput, new IOException("Broken pipe")));
        assertTrue("Failed send must close socket", activeSocket.isClosed());
        assertEquals(BetaflightTcpPlugin.ConnectionState.DISCONNECTED, conn.state.get());
        assertEquals(List.of("dataReceivedError:main:error=Broken pipe"), emitted);

        // If the reader subsequently hits EOF after send tore down the link, it must not re-emit.
        assertFalse(plugin.notifyDisconnectFromPeer(conn, activeInput));
        assertEquals(1, emitted.size());

        // Case 2: Local disconnect admitted before cleanup clears readerRunning; must stay quiet.
        BlockingSocket admittedSocket = new BlockingSocket(false);
        OutputStream admittedOutput = new ByteArrayOutputStream();
        conn.socket = admittedSocket;
        conn.output = admittedOutput;
        conn.readerRunning = true;
        conn.state.set(BetaflightTcpPlugin.ConnectionState.CONNECTED);
        assertEquals(BetaflightTcpPlugin.DisconnectAdmission.STARTED_CLEANUP,
                plugin.admitDisconnect(conn, null));

        assertTrue(plugin.handleSendError(conn, admittedOutput, new SocketException("Socket closed")));
        assertTrue(admittedSocket.isClosed());
        assertEquals("Send failure after disconnect admission must not emit dataReceivedError",
                1, emitted.size());
        plugin.runDisconnectCleanup(conn);

        // Case 3: Stale output from an older connection must be ignored.
        BlockingSocket replacementSocket = new BlockingSocket(false);
        OutputStream replacementOutput = new ByteArrayOutputStream();
        conn.socket = replacementSocket;
        conn.output = replacementOutput;
        conn.readerRunning = true;
        conn.state.set(BetaflightTcpPlugin.ConnectionState.CONNECTED);

        assertFalse(plugin.handleSendError(conn, activeOutput, new IOException("stale")));
        assertFalse("Replacement socket must remain open", replacementSocket.isClosed());
        assertEquals(1, emitted.size());
    }

    @Test
    public void sendErrorSuppressesEventWhenDisconnectAdmittedDuringTeardown() {
        List<String> emitted = Collections.synchronizedList(new ArrayList<>());
        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin() {
            @Override
            void emitLinkEvent(String event, String link, String detailKey, String detailValue) {
                emitted.add(event + ":" + link + ":" + detailKey + "=" + detailValue);
            }
        };
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");
        AtomicReference<BetaflightTcpPlugin.DisconnectAdmission> admission = new AtomicReference<>();

        BlockingSocket socket = new BlockingSocket(false);
        InputStream input = new ByteArrayInputStream(new byte[0]) {
            @Override
            public void close() throws IOException {
                admission.set(plugin.admitDisconnect(conn, null));
                super.close();
            }
        };
        OutputStream output = new ByteArrayOutputStream();
        conn.socket = socket;
        conn.input = input;
        conn.output = output;
        conn.readerRunning = true;
        conn.state.set(BetaflightTcpPlugin.ConnectionState.CONNECTED);

        assertTrue(plugin.handleSendError(conn, output, new SocketException("Socket closed")));
        assertEquals(BetaflightTcpPlugin.DisconnectAdmission.STARTED_CLEANUP, admission.get());
        assertTrue(socket.isClosed());
        assertTrue("Disconnect admitted during send-error teardown must suppress dataReceivedError",
                emitted.isEmpty());
        assertEquals(BetaflightTcpPlugin.ConnectionState.DISCONNECTING, conn.state.get());

        plugin.runDisconnectCleanup(conn);
        assertEquals(BetaflightTcpPlugin.ConnectionState.DISCONNECTED, conn.state.get());
    }

    @Test
    public void peerCloseAndReaderErrorStayQuietAfterDisconnectAdmitted() {
        List<String> emitted = Collections.synchronizedList(new ArrayList<>());
        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin() {
            @Override
            void emitLinkEvent(String event, String link, String detailKey, String detailValue) {
                emitted.add(event + ":" + link + ":" + detailKey + "=" + detailValue);
            }
        };
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");

        // Genuine peer EOF before local disconnect admission must still emit connectionClosed.
        BlockingSocket genuineSocket = new BlockingSocket(false);
        InputStream genuineInput = new ByteArrayInputStream(new byte[0]);
        conn.socket = genuineSocket;
        conn.input = genuineInput;
        conn.readerRunning = true;
        conn.state.set(BetaflightTcpPlugin.ConnectionState.CONNECTED);

        assertTrue(plugin.notifyDisconnectFromPeer(conn, genuineInput));
        assertTrue(genuineSocket.isClosed());
        assertEquals(BetaflightTcpPlugin.ConnectionState.DISCONNECTED, conn.state.get());
        assertEquals(List.of("connectionClosed:main:reason=peer_closed"), emitted);

        // Peer EOF after disconnect admission (before disconnectConnection takes socketLock) stays quiet.
        BlockingSocket eofSocket = new BlockingSocket(false);
        InputStream eofInput = new ByteArrayInputStream(new byte[0]);
        conn.socket = eofSocket;
        conn.input = eofInput;
        conn.readerRunning = true;
        conn.state.set(BetaflightTcpPlugin.ConnectionState.CONNECTED);
        assertEquals(BetaflightTcpPlugin.DisconnectAdmission.STARTED_CLEANUP,
                plugin.admitDisconnect(conn, null));

        assertTrue(plugin.notifyDisconnectFromPeer(conn, eofInput));
        assertTrue(eofSocket.isClosed());
        assertEquals("Peer EOF after disconnect admission must not emit connectionClosed",
                1, emitted.size());
        assertEquals(BetaflightTcpPlugin.ConnectionState.DISCONNECTING, conn.state.get());
        plugin.runDisconnectCleanup(conn);
        assertEquals(BetaflightTcpPlugin.ConnectionState.DISCONNECTED, conn.state.get());

        // Genuine reader error on a live link must emit dataReceivedError and close the link.
        BlockingSocket liveErrSocket = new BlockingSocket(false);
        InputStream liveErrInput = new ByteArrayInputStream(new byte[0]);
        conn.socket = liveErrSocket;
        conn.input = liveErrInput;
        conn.readerRunning = true;
        conn.state.set(BetaflightTcpPlugin.ConnectionState.CONNECTED);

        assertTrue(plugin.handleReaderError(conn, liveErrInput, new SocketException("Connection reset")));
        assertTrue(liveErrSocket.isClosed());
        assertEquals(BetaflightTcpPlugin.ConnectionState.DISCONNECTED, conn.state.get());
        assertEquals(
                List.of(
                        "connectionClosed:main:reason=peer_closed",
                        "dataReceivedError:main:error=Connection reset"),
                emitted);

        // Reader error after disconnect admission (before cleanup clears readerRunning) stays quiet.
        BlockingSocket errSocket = new BlockingSocket(false);
        InputStream errInput = new ByteArrayInputStream(new byte[0]);
        conn.socket = errSocket;
        conn.input = errInput;
        conn.readerRunning = true;
        conn.state.set(BetaflightTcpPlugin.ConnectionState.CONNECTED);
        assertEquals(BetaflightTcpPlugin.DisconnectAdmission.STARTED_CLEANUP,
                plugin.admitDisconnect(conn, null));

        assertTrue(plugin.handleReaderError(conn, errInput, new SocketException("Socket closed")));
        assertTrue(errSocket.isClosed());
        assertEquals("Reader error after disconnect admission must not emit dataReceivedError",
                2, emitted.size());
        assertEquals(BetaflightTcpPlugin.ConnectionState.DISCONNECTING, conn.state.get());
        plugin.runDisconnectCleanup(conn);
        assertEquals(BetaflightTcpPlugin.ConnectionState.DISCONNECTED, conn.state.get());
    }

    @Test
    public void disconnectDuringStreamSetupCancelsConnect() throws Exception {
        AtomicReference<Runnable> duringStreamSetup = new AtomicReference<>();
        Socket socket = new Socket() {
            @Override
            public void connect(SocketAddress endpoint, int timeout) {
                // The handshake succeeds immediately.
            }

            @Override
            public void setSoTimeout(int timeout) {
                // No-op for JVM unit test
            }

            @Override
            public InputStream getInputStream() {
                return new ByteArrayInputStream(new byte[0]);
            }

            @Override
            public OutputStream getOutputStream() {
                duringStreamSetup.get().run();
                return new ByteArrayOutputStream();
            }
        };
        BetaflightTcpPlugin plugin = new BetaflightTcpPlugin(() -> socket);
        BetaflightTcpPlugin.Connection conn = plugin.connectionFor("main");
        BetaflightTcpPlugin.ConnectAttempt attempt = plugin.beginConnect(conn, null);
        assertNotNull(attempt);
        duringStreamSetup.set(() -> plugin.admitDisconnect(conn, null));

        assertNull("Cancelled connect must not succeed", plugin.openSocket(conn, attempt, "127.0.0.1", 5761));
        assertTrue("Socket must be closed", socket.isClosed());
        assertNull("Cancelled connect must not publish input stream", conn.input);
        assertEquals(BetaflightTcpPlugin.ConnectionState.DISCONNECTING, conn.state.get());

        plugin.runDisconnectCleanup(conn);
        assertEquals(BetaflightTcpPlugin.ConnectionState.DISCONNECTED, conn.state.get());
    }
}
