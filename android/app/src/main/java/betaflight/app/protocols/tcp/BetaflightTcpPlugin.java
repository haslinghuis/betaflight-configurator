package betaflight.app.protocols.tcp;

import android.util.Base64;
import android.util.Log;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;

/**
 * Capacitor plugin that provides raw TCP socket functionality with thread safety,
 * robust resource management, and comprehensive error handling.
 *
 * Every connection-scoped call takes an optional "link" name (default "main"), so several
 * independent sockets can be open at once, e.g. MSP on one and MAVLink on another.
 * Connection-scoped events carry the link they belong to.
 */
@CapacitorPlugin(name = "BetaflightTcp")
public class BetaflightTcpPlugin extends Plugin {
    private static final String TAG = "BetaflightTcp";

    private static final String DEFAULT_LINK = "main";

    // Error messages
    private static final String ERROR_IP_REQUIRED = "IP address is required";
    private static final String ERROR_INVALID_PORT = "Invalid port number";
    private static final String ERROR_ALREADY_CONNECTED = "Already connected; please disconnect first";
    private static final String ERROR_NOT_CONNECTED = "Not connected to any server";
    private static final String ERROR_DATA_REQUIRED = "Data is required";
    private static final String ERROR_CONNECTION_LOST = "Connection lost";
    private static final String ERROR_CONNECTION_CLOSED = "Connection closed by peer";

    // Connection settings
    private static final int DEFAULT_TIMEOUT_MS = 30_000;
    // The handshake budget, as on the desktop (tcp.rs CONNECT_TIMEOUT): an unreachable host must fail
    // before the caller gives up on it.
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int MIN_PORT = 1;
    private static final int MAX_PORT = 65535;

    enum ConnectionState {
        DISCONNECTED,
        CONNECTING,
        CONNECTED,
        DISCONNECTING,
        ERROR
    }

    /** Settlement callback for a connect or disconnect call (invoked at most once). */
    interface CallSettlement {
        void onResolved();
        void onRejected(String message);
    }

    /**
     * Per-attempt ownership token established atomically at admission so stale handshake
     * workers cannot overwrite, reset, or settle a replacement connection.
     */
    static final class ConnectAttempt {
        private final CallSettlement settlement;
        private final AtomicBoolean settled = new AtomicBoolean(false);

        ConnectAttempt(CallSettlement settlement) {
            this.settlement = settlement;
        }

        boolean resolveOnce() {
            if (settled.compareAndSet(false, true)) {
                if (settlement != null) {
                    settlement.onResolved();
                }
                return true;
            }
            return false;
        }

        boolean rejectOnce(String message) {
            if (settled.compareAndSet(false, true)) {
                if (settlement != null) {
                    settlement.onRejected(message);
                }
                return true;
            }
            return false;
        }

        void cancelSilently() {
            settled.set(true);
        }
    }

    enum DisconnectAdmission {
        ALREADY_DISCONNECTED,
        JOINED_IN_FLIGHT,
        STARTED_CLEANUP
    }

    /** One link's socket, streams, reader thread, state and locks. */
    static final class Connection {
        final String link;
        final Object admissionLock = new Object();
        final AtomicReference<ConnectionState> state = new AtomicReference<>(ConnectionState.DISCONNECTED);
        final AtomicReference<ConnectAttempt> activeAttempt = new AtomicReference<>(null);
        final ReentrantLock socketLock = new ReentrantLock();
        final ReentrantLock writerLock = new ReentrantLock();

        // Guarded by admissionLock.
        boolean disconnectInProgress = false;
        final List<CallSettlement> disconnectWaiters = new ArrayList<>();

        volatile Socket socket;
        volatile InputStream input;
        volatile OutputStream output;
        Thread readerThread;
        volatile boolean readerRunning = false;

        Connection(String link) {
            this.link = link;
        }
    }

    @FunctionalInterface
    interface SocketFactory {
        Socket create();
    }

    private final Map<String, Connection> connections = new ConcurrentHashMap<>();
    private final SocketFactory socketFactory;
    private volatile boolean destroyed = false;

    public BetaflightTcpPlugin() {
        this(Socket::new);
    }

    BetaflightTcpPlugin(SocketFactory socketFactory) {
        this.socketFactory = socketFactory;
    }

    boolean isDestroyed() {
        return destroyed;
    }

    private static String linkOf(PluginCall call) {
        String link = call.getString("link");
        return (link == null || link.isEmpty()) ? DEFAULT_LINK : link;
    }

    Connection connectionFor(String link) {
        return connections.computeIfAbsent(link, Connection::new);
    }

    @PluginMethod
    public void connect(final PluginCall call) {
        call.setKeepAlive(true);
        final String ip = call.getString("ip");

        Integer portObj = call.getInt("port");
        final int port = (portObj != null) ? portObj : -1;

        if (ip == null || ip.isEmpty()) {
            call.reject(ERROR_IP_REQUIRED);
            call.setKeepAlive(false);
            return;
        }

        if (destroyed) {
            call.reject("Connection cancelled");
            call.setKeepAlive(false);
            return;
        }

        final Connection conn = connectionFor(linkOf(call));
        final ConnectAttempt attempt = beginConnect(conn, new CallSettlement() {
            @Override
            public void onResolved() {
                JSObject result = new JSObject();
                result.put("success", true);
                call.resolve(result);
                call.setKeepAlive(false);
            }

            @Override
            public void onRejected(String message) {
                if (!destroyed) {
                    call.reject(message);
                }
                call.setKeepAlive(false);
            }
        });
        if (attempt == null) {
            call.reject(destroyed ? "Connection cancelled" : ERROR_ALREADY_CONNECTED);
            call.setKeepAlive(false);
            return;
        }

        new Thread(() -> {
            try {
                Socket connected = openSocket(conn, attempt, ip, port);
                if (connected == null) {
                    if (!destroyed) {
                        attempt.rejectOnce("Connection cancelled");
                    }
                    return;
                }
                Log.d(TAG, "[" + conn.link + "] Connected to " + ip + (port != -1 ? (":" + port) : ""));
            } catch (Exception e) {
                if (!destroyed) {
                    attempt.rejectOnce("Connection failed: " + e.getMessage());
                    Log.e(TAG, "[" + conn.link + "] Connection failed", e);
                }
            } finally {
                call.setKeepAlive(false);
            }
        }).start();
    }

    /**
     * Atomically transitions a disconnected link to {@link ConnectionState#CONNECTING} and binds
     * a unique {@link ConnectAttempt} token without acquiring {@code socketLock}.
     */
    ConnectAttempt beginConnect(Connection conn, CallSettlement settlement) {
        synchronized (conn.admissionLock) {
            if (destroyed
                    || conn.disconnectInProgress
                    || conn.state.get() != ConnectionState.DISCONNECTED
                    || conn.activeAttempt.get() != null) {
                return null;
            }
            ConnectAttempt attempt = new ConnectAttempt(settlement);
            conn.activeAttempt.set(attempt);
            conn.state.set(ConnectionState.CONNECTING);
            return attempt;
        }
    }

    /**
     * Performs the blocking TCP handshake outside {@code conn.socketLock} so
     * {@link #disconnect} and {@link #handleOnDestroy} can abort it promptly via
     * {@link Socket#close()} without stalling the caller or main thread.
     */
    Socket openSocket(Connection conn, ConnectAttempt attempt, String ip, int port) throws IOException {
        Socket pendingSocket = socketFactory.create();
        conn.socketLock.lock();
        try {
            if (destroyed
                    || conn.activeAttempt.get() != attempt
                    || conn.state.get() != ConnectionState.CONNECTING) {
                closeQuietly(pendingSocket);
                attempt.rejectOnce("Connection cancelled");
                releaseAttemptIfOwned(conn, attempt);
                return null;
            }
            conn.socket = pendingSocket;
        } finally {
            conn.socketLock.unlock();
        }

        try {
            InetSocketAddress address = new InetSocketAddress(ip, port);
            pendingSocket.connect(address, CONNECT_TIMEOUT_MS);
            pendingSocket.setSoTimeout(DEFAULT_TIMEOUT_MS);

            conn.socketLock.lock();
            try {
                if (destroyed
                        || conn.activeAttempt.get() != attempt
                        || conn.state.get() != ConnectionState.CONNECTING
                        || conn.socket != pendingSocket) {
                    closeQuietly(pendingSocket);
                    if (conn.socket == pendingSocket) {
                        conn.socket = null;
                    }
                    attempt.rejectOnce("Connection cancelled");
                    releaseAttemptIfOwned(conn, attempt);
                    return null;
                }
                InputStream pendingInput = pendingSocket.getInputStream();
                OutputStream pendingOutput = pendingSocket.getOutputStream();
                boolean transitioned;
                synchronized (conn.admissionLock) {
                    transitioned = conn.state.compareAndSet(
                            ConnectionState.CONNECTING, ConnectionState.CONNECTED);
                    if (transitioned) {
                        conn.input = pendingInput;
                        conn.output = pendingOutput;
                    }
                }
                if (!transitioned) {
                    closeQuietly(pendingInput);
                    closeQuietly(pendingOutput);
                    closeResourcesInternal(conn);
                    attempt.rejectOnce("Connection cancelled");
                    releaseAttemptIfOwned(conn, attempt);
                    return null;
                }
                // Resolve and launch reader under socketLock so disconnect cannot overtake success.
                attempt.resolveOnce();
                startReaderThreadLocked(conn);
                return pendingSocket;
            } finally {
                conn.socketLock.unlock();
            }
        } catch (IOException | RuntimeException e) {
            conn.socketLock.lock();
            try {
                // Settle before releasing ownership so a disconnect fast path cannot resolve first.
                attempt.rejectOnce("Connection failed: " + e.getMessage());
                abortPendingSocket(conn, attempt, pendingSocket);
            } finally {
                conn.socketLock.unlock();
            }
            throw e;
        }
    }

    void abortPendingSocket(Connection conn, ConnectAttempt attempt, Socket pendingSocket) {
        closeQuietly(pendingSocket);
        conn.socketLock.lock();
        try {
            if (conn.socket == pendingSocket) {
                closeResourcesInternal(conn);
            }
            releaseAttemptIfOwned(conn, attempt);
        } finally {
            conn.socketLock.unlock();
        }
    }

    private void releaseAttemptIfOwned(Connection conn, ConnectAttempt attempt) {
        synchronized (conn.admissionLock) {
            if (conn.activeAttempt.get() == attempt) {
                conn.activeAttempt.set(null);
                if (!conn.disconnectInProgress) {
                    conn.state.compareAndSet(ConnectionState.CONNECTING, ConnectionState.DISCONNECTED);
                }
            }
        }
    }

    @PluginMethod
    public void send(final PluginCall call) {
        String data = call.getString("data");
        if (data == null || data.isEmpty()) {
            call.reject(ERROR_DATA_REQUIRED);
            return;
        }
        final Connection conn = connections.get(linkOf(call));
        if (conn == null || conn.state.get() != ConnectionState.CONNECTED) {
            call.reject(ERROR_NOT_CONNECTED);
            return;
        }
        call.setKeepAlive(true);

        new Thread(() -> {
            conn.writerLock.lock();
            OutputStream output = null;
            try {
                output = conn.output;
                if (output == null || conn.state.get() != ConnectionState.CONNECTED) {
                    call.reject(ERROR_CONNECTION_LOST);
                    return;
                }
                byte[] payload = Base64.decode(data, Base64.NO_WRAP);
                output.write(payload);
                output.flush();

                JSObject result = new JSObject();
                result.put("success", true);
                call.resolve(result);
                Log.d(TAG, "[" + conn.link + "] Sent " + payload.length + " bytes");
            } catch (Exception e) {
                handleCommunicationError(conn, output, e, "Send failed", call);
            } finally {
                conn.writerLock.unlock();
                call.setKeepAlive(false);
            }
        }).start();
    }

    @PluginMethod
    public void receive(final PluginCall call) {
        // Deprecated by continuous reader (Task 2)
        call.reject("Continuous read active. Listen for 'dataReceived' events instead.");
    }

    @PluginMethod
    public void disconnect(final PluginCall call) {
        final Connection conn = connections.get(linkOf(call));
        if (conn == null) {
            JSObject result = new JSObject();
            result.put("success", true);
            call.resolve(result);
            return;
        }
        call.setKeepAlive(true);
        CallSettlement settlement = new CallSettlement() {
            @Override
            public void onResolved() {
                if (!destroyed) {
                    JSObject result = new JSObject();
                    result.put("success", true);
                    call.resolve(result);
                    Log.d(TAG, "[" + conn.link + "] Disconnected successfully");
                }
                call.setKeepAlive(false);
            }

            @Override
            public void onRejected(String message) {
                if (!destroyed) {
                    call.reject(message);
                }
                call.setKeepAlive(false);
            }
        };
        DisconnectAdmission admission = admitDisconnect(conn, settlement);
        if (admission == DisconnectAdmission.ALREADY_DISCONNECTED) {
            settlement.onResolved();
            return;
        }
        if (admission == DisconnectAdmission.JOINED_IN_FLIGHT) {
            return;
        }

        new Thread(() -> runDisconnectCleanup(conn)).start();
    }

    /**
     * Admits a disconnect call under {@code conn.admissionLock}, coalescing repeated calls
     * arriving during {@link ConnectionState#DISCONNECTING} onto the single in-flight cleanup.
     */
    DisconnectAdmission admitDisconnect(Connection conn, CallSettlement settlement) {
        synchronized (conn.admissionLock) {
            if (conn.disconnectInProgress) {
                if (settlement != null) {
                    conn.disconnectWaiters.add(settlement);
                }
                return DisconnectAdmission.JOINED_IN_FLIGHT;
            }
            if (conn.state.get() == ConnectionState.DISCONNECTED
                    && conn.activeAttempt.get() == null) {
                return DisconnectAdmission.ALREADY_DISCONNECTED;
            }
            conn.state.set(ConnectionState.DISCONNECTING);
            conn.disconnectInProgress = true;
            if (settlement != null) {
                conn.disconnectWaiters.add(settlement);
            }
            return DisconnectAdmission.STARTED_CLEANUP;
        }
    }

    void runDisconnectCleanup(Connection conn) {
        List<CallSettlement> waiters = Collections.emptyList();
        Exception failure = null;
        try {
            waiters = disconnectConnection(conn);
        } catch (Exception e) {
            failure = e;
            Log.e(TAG, "[" + conn.link + "] Disconnect failed", e);
            synchronized (conn.admissionLock) {
                conn.state.set(ConnectionState.ERROR);
            }
            try {
                waiters = disconnectConnection(conn);
            } catch (Exception ce) {
                Log.e(TAG, "[" + conn.link + "] Cleanup error during disconnect", ce);
                synchronized (conn.admissionLock) {
                    conn.disconnectInProgress = false;
                    if (!conn.disconnectWaiters.isEmpty()) {
                        waiters = new ArrayList<>(conn.disconnectWaiters);
                        conn.disconnectWaiters.clear();
                    }
                }
            }
        }
        settleDisconnectWaiters(waiters, failure);
    }

    private void settleDisconnectWaiters(List<CallSettlement> waiters, Exception failure) {
        for (CallSettlement waiter : waiters) {
            if (failure == null) {
                waiter.onResolved();
            } else {
                waiter.onRejected("Disconnect failed: " + failure.getMessage());
            }
        }
    }

    List<CallSettlement> disconnectConnection(Connection conn) {
        // Stop reader before closing the socket so an active read() exits quietly rather than
        // reporting a spurious error, and close outside socketLock to abort any blocking connect().
        conn.readerRunning = false;
        closeQuietly(conn.socket);
        conn.socketLock.lock();
        try {
            ConnectAttempt pendingAttempt;
            synchronized (conn.admissionLock) {
                pendingAttempt = conn.activeAttempt.getAndSet(null);
            }
            if (pendingAttempt != null) {
                if (destroyed) {
                    pendingAttempt.cancelSilently();
                } else {
                    pendingAttempt.rejectOnce("Connection cancelled");
                }
            }
            closeResourcesInternal(conn);
            synchronized (conn.admissionLock) {
                conn.state.set(ConnectionState.DISCONNECTED);
                conn.disconnectInProgress = false;
                if (conn.disconnectWaiters.isEmpty()) {
                    return Collections.emptyList();
                }
                List<CallSettlement> waiters = new ArrayList<>(conn.disconnectWaiters);
                conn.disconnectWaiters.clear();
                return waiters;
            }
        } finally {
            conn.socketLock.unlock();
        }
    }

    @PluginMethod
    public void getStatus(final PluginCall call) {
        Connection conn = connections.get(linkOf(call));
        ConnectionState current = conn == null ? ConnectionState.DISCONNECTED : conn.state.get();
        JSObject result = new JSObject();
        result.put("connected", current == ConnectionState.CONNECTED);
        result.put("state", current.toString());
        call.resolve(result);
    }

    @Override
    protected void handleOnDestroy() {
        destroyConnections();
        super.handleOnDestroy();
    }

    /**
     * Marks the plugin destroyed and closes all sockets off the main thread so
     * {@link #handleOnDestroy} never blocks on lock contention or reader joins.
     */
    Thread destroyConnections() {
        destroyed = true;
        List<Connection> active = new ArrayList<>(connections.values());
        connections.clear();
        if (active.isEmpty()) {
            return null;
        }
        for (Connection conn : active) {
            synchronized (conn.admissionLock) {
                conn.state.set(ConnectionState.DISCONNECTING);
                ConnectAttempt pending = conn.activeAttempt.getAndSet(null);
                if (pending != null) {
                    pending.cancelSilently();
                }
            }
            conn.readerRunning = false;
        }
        Thread cleanupThread = new Thread(() -> {
            for (Connection conn : active) {
                settleDisconnectWaiters(disconnectConnection(conn), null);
            }
        }, "BetaflightTcp-Destroy");
        cleanupThread.setDaemon(true);
        cleanupThread.start();
        return cleanupThread;
    }

    void startReaderThreadLocked(final Connection conn) {
        if (destroyed
                || conn.state.get() != ConnectionState.CONNECTED
                || conn.input == null
                || (conn.readerThread != null && conn.readerThread.isAlive())) {
            return;
        }
        conn.readerRunning = true;
        final InputStream input = conn.input;
        conn.readerThread = new Thread(() -> {
            Log.d(TAG, "[" + conn.link + "] Reader thread started");
            try {
                byte[] buf = new byte[4096];
                while (conn.readerRunning
                        && conn.input == input
                        && conn.state.get() == ConnectionState.CONNECTED) {
                    int read = input.read(buf);
                    if (read == -1) {
                        if (notifyDisconnectFromPeer(conn, input)) {
                            Log.d(TAG, "[" + conn.link + "] Peer closed connection");
                        }
                        break;
                    }
                    if (read > 0) {
                        byte[] chunk = Arrays.copyOf(buf, read);
                        String b64 = Base64.encodeToString(chunk, Base64.NO_WRAP);
                        if (!deliverDataReceived(conn, input, b64)) {
                            break;
                        }
                    }
                }
            } catch (Exception e) {
                if (handleReaderError(conn, input, e)) {
                    Log.e(TAG, "[" + conn.link + "] Reader thread error", e);
                }
            } finally {
                Log.d(TAG, "[" + conn.link + "] Reader thread stopped");
            }
        }, "SocketReaderThread-" + conn.link);
        conn.readerThread.start();
    }

    boolean deliverDataReceived(Connection conn, InputStream expectedInput, String base64Data) {
        synchronized (conn.admissionLock) {
            if (destroyed || conn.input != expectedInput) {
                return false;
            }
            emitLinkEvent("dataReceived", conn.link, "data", base64Data);
            return true;
        }
    }

    void emitLinkEvent(String event, String link, String detailKey, String detailValue) {
        JSObject payload = new JSObject();
        payload.put("link", link);
        payload.put(detailKey, detailValue);
        notifyListeners(event, payload);
    }

    boolean notifyDisconnectFromPeer(Connection conn, InputStream expectedInput) {
        conn.socketLock.lock();
        try {
            if (destroyed || conn.input != expectedInput) {
                return false;
            }
            teardownLocked(conn, "connectionClosed", "reason", "peer_closed");
            return true;
        } finally {
            conn.socketLock.unlock();
        }
    }

    boolean handleReaderError(Connection conn, InputStream expectedInput, Exception error) {
        // A local close clears readerRunning first, then joins this thread while it holds socketLock.
        if (!conn.readerRunning) {
            return false;
        }
        conn.socketLock.lock();
        try {
            if (destroyed || !conn.readerRunning || conn.input != expectedInput) {
                return false;
            }
            teardownLocked(
                    conn,
                    "dataReceivedError",
                    "error",
                    error != null ? error.getMessage() : "unknown error");
            return true;
        } finally {
            conn.socketLock.unlock();
        }
    }

    /**
     * Closes the link. The caller holds {@code socketLock}. The event is sent under
     * {@code admissionLock} before the link accepts a new connect, and is suppressed if the plugin
     * was destroyed or a local disconnect has been admitted.
     */
    private void teardownLocked(Connection conn, String event, String detailKey, String detailValue) {
        synchronized (conn.admissionLock) {
            conn.state.set(ConnectionState.ERROR);
            conn.activeAttempt.set(null);
        }
        closeResourcesInternal(conn);
        synchronized (conn.admissionLock) {
            if (!destroyed && !conn.disconnectInProgress) {
                emitLinkEvent(event, conn.link, detailKey, detailValue);
            }
            conn.state.set(conn.disconnectInProgress
                    ? ConnectionState.DISCONNECTING
                    : ConnectionState.DISCONNECTED);
        }
    }

    private void stopReaderThread(Connection conn) {
        conn.readerRunning = false;
        Thread reader = conn.readerThread;
        if (reader != null) {
            // The reader closes its own connection on EOF or error; it must not wait on itself.
            if (reader != Thread.currentThread()) {
                try {
                    reader.interrupt();
                    reader.join(500);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            }
            conn.readerThread = null;
        }
    }

    private void closeResourcesInternal(Connection conn) {
        stopReaderThread(conn);
        closeQuietly(conn.input);
        // Under admissionLock, so a closed connection's bytes cannot reach its replacement.
        synchronized (conn.admissionLock) {
            conn.input = null;
        }
        closeQuietly(conn.output);
        conn.output = null;
        closeQuietly(conn.socket);
        conn.socket = null;
    }

    static void closeQuietly(Closeable resource) {
        if (resource == null) {
            return;
        }
        try {
            resource.close();
        } catch (IOException ignored) {
            // Best-effort close during disconnect or destroy cleanup.
        }
    }

    boolean handleSendError(Connection conn, OutputStream expectedOutput, Exception error) {
        conn.socketLock.lock();
        try {
            if (expectedOutput == null || conn.output != expectedOutput) {
                return false;
            }
            teardownLocked(
                    conn,
                    "dataReceivedError",
                    "error",
                    error != null ? error.getMessage() : "unknown error");
            return true;
        } finally {
            conn.socketLock.unlock();
        }
    }

    private void handleCommunicationError(
            Connection conn, OutputStream expectedOutput, Exception error, String message, PluginCall call) {
        handleSendError(conn, expectedOutput, error);
        if (!destroyed) {
            call.reject(message + ": " + (error != null ? error.getMessage() : "unknown error"));
        }
        Log.e(TAG, "[" + conn.link + "] " + message, error);
    }

    private String truncateForLog(String data) {
        if (data == null) return "null";
        final int maxLen = 100;
        if (data.length() <= maxLen) return data;
        return data.substring(0, maxLen) + "... (" + data.length() + " chars)";
    }
}
