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

package betaflight.app.file;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import betaflight.app.HexEncoder;
import java.io.IOException;
import java.io.InputStream;
import java.util.Locale;
import org.junit.Test;

public class BetaflightFilePluginTest {

    @Test
    public void hexEncoder_emptyArray_returnsEmptyString() {
        assertEquals("", HexEncoder.encode(new byte[0]));
    }

    @Test
    public void hexEncoder_allByteValues_encodesTwoDigitLowercaseHex() {
        byte[] allBytes = new byte[256];
        StringBuilder expected = new StringBuilder(512);
        for (int i = 0; i < 256; i++) {
            allBytes[i] = (byte) i;
            expected.append(String.format(Locale.ROOT, "%02x", i));
        }

        String actual = HexEncoder.encode(allBytes);

        assertEquals(expected.toString(), actual);
    }

    @Test
    public void hexEncoder_roundTripsWithHexStringToByteArray() {
        byte[] sample = patternBytes(512);

        String hex = HexEncoder.encode(sample);
        byte[] decoded = BetaflightFilePlugin.hexStringToByteArray(hex);

        assertArrayEquals(sample, decoded);
    }

    @Test
    public void readStreamToBytes_exactKnownSize_readsDirectlyIntoExactSizedBuffer()
            throws IOException {
        byte[] expected = patternBytes(1024);
        RecordingInputStream stream = new RecordingInputStream(expected, expected.length);

        byte[] actual = BetaflightFilePlugin.readStreamToBytes(stream, expected.length);

        assertArrayEquals(expected, actual);
        assertEquals(expected.length, stream.maxReadBufferLength);
    }

    @Test
    public void readStreamToBytes_fragmentedExactKnownSize_readsAllChunksWithoutSpillover()
            throws IOException {
        byte[] expected = patternBytes(500);
        RecordingInputStream stream = new RecordingInputStream(expected, 17);

        byte[] actual = BetaflightFilePlugin.readStreamToBytes(stream, expected.length);

        assertArrayEquals(expected, actual);
        assertEquals(expected.length, stream.maxReadBufferLength);
    }

    @Test
    public void readStreamToBytes_shorterThanReportedSize_trimsToActualLength()
            throws IOException {
        byte[] expected = patternBytes(300);
        RecordingInputStream stream = new RecordingInputStream(expected, 17);

        byte[] actual = BetaflightFilePlugin.readStreamToBytes(stream, 1024);

        assertArrayEquals(expected, actual);
        assertEquals(1024, stream.maxReadBufferLength);
    }

    @Test
    public void readStreamToBytes_emptyStreamWithPositiveHint_returnsEmptyArray()
            throws IOException {
        RecordingInputStream stream = new RecordingInputStream(new byte[0], 64);

        byte[] actual = BetaflightFilePlugin.readStreamToBytes(stream, 256);

        assertArrayEquals(new byte[0], actual);
    }

    @Test
    public void readStreamToBytes_longerThanReportedSize_spillsOverAndReturnsAllBytes()
            throws IOException {
        byte[] expected = patternBytes(200);
        RecordingInputStream stream = new RecordingInputStream(expected, 32);

        byte[] actual = BetaflightFilePlugin.readStreamToBytes(stream, 64);

        assertArrayEquals(expected, actual);
        assertEquals(BetaflightFilePlugin.READ_CHUNK_BYTES, stream.maxReadBufferLength);
    }

    @Test
    public void readStreamToBytes_zeroReportedSize_handlesEmptyStream() throws IOException {
        RecordingInputStream stream = new RecordingInputStream(new byte[0], 64);

        byte[] actual = BetaflightFilePlugin.readStreamToBytes(stream, 0L);

        assertArrayEquals(new byte[0], actual);
        assertEquals(BetaflightFilePlugin.READ_CHUNK_BYTES, stream.maxReadBufferLength);
    }

    @Test
    public void readStreamToBytes_zeroReportedSizeWithVirtualStream_drainsAllBytes()
            throws IOException {
        byte[] expected = patternBytes(128);
        RecordingInputStream stream = new RecordingInputStream(expected, 32);

        byte[] actual = BetaflightFilePlugin.readStreamToBytes(stream, 0L);

        assertArrayEquals(expected, actual);
        assertEquals(BetaflightFilePlugin.READ_CHUNK_BYTES, stream.maxReadBufferLength);
    }

    @Test
    public void readStreamToBytes_unknownOrNegativeSize_drainsUsingChunkBuffer()
            throws IOException {
        byte[] expected = patternBytes(BetaflightFilePlugin.READ_CHUNK_BYTES + 123);
        RecordingInputStream unknownStream = new RecordingInputStream(expected, 4096);
        RecordingInputStream negativeStream = new RecordingInputStream(expected, 4096);

        assertArrayEquals(expected, BetaflightFilePlugin.readStreamToBytes(unknownStream, -1L));
        assertEquals(BetaflightFilePlugin.READ_CHUNK_BYTES, unknownStream.maxReadBufferLength);

        assertArrayEquals(
                expected,
                BetaflightFilePlugin.readStreamToBytes(negativeStream, Long.MIN_VALUE));
        assertEquals(BetaflightFilePlugin.READ_CHUNK_BYTES, negativeStream.maxReadBufferLength);
    }

    @Test
    public void readStreamToBytes_sizeAboveDirectAllocCap_fallsBackToChunkBuffer()
            throws IOException {
        byte[] expected = patternBytes(128);
        RecordingInputStream overCapStream = new RecordingInputStream(expected, 64);
        RecordingInputStream maxLongStream = new RecordingInputStream(expected, 64);

        byte[] overCapActual = BetaflightFilePlugin.readStreamToBytes(
                overCapStream, BetaflightFilePlugin.MAX_DIRECT_ALLOC_BYTES + 1L);
        byte[] maxLongActual = BetaflightFilePlugin.readStreamToBytes(
                maxLongStream, Long.MAX_VALUE);

        assertArrayEquals(expected, overCapActual);
        assertEquals(BetaflightFilePlugin.READ_CHUNK_BYTES, overCapStream.maxReadBufferLength);
        assertArrayEquals(expected, maxLongActual);
        assertEquals(BetaflightFilePlugin.READ_CHUNK_BYTES, maxLongStream.maxReadBufferLength);
    }

    @Test
    public void readStreamToBytes_streamThrowsIoException_propagatesException() {
        InputStream failing = new InputStream() {
            @Override
            public int read() throws IOException {
                throw new IOException("disk read error");
            }
        };

        IOException thrown = assertThrows(
                IOException.class,
                () -> BetaflightFilePlugin.readStreamToBytes(failing, 64));

        assertEquals("disk read error", thrown.getMessage());
    }

    private static byte[] patternBytes(int size) {
        byte[] data = new byte[size];
        for (int i = 0; i < size; i++) {
            data[i] = (byte) (i & 0xFF);
        }
        return data;
    }

    /**
     * Deterministic test double that serves bytes in bounded chunks and records
     * the largest buffer length passed to {@link #read(byte[], int, int)}.
     */
    private static final class RecordingInputStream extends InputStream {
        private final byte[] source;
        private final int maxChunkSize;
        private int position;
        int maxReadBufferLength;

        RecordingInputStream(byte[] source, int maxChunkSize) {
            this.source = source;
            this.maxChunkSize = maxChunkSize;
        }

        @Override
        public int read() {
            return position < source.length ? (source[position++] & 0xFF) : -1;
        }

        @Override
        public int read(byte[] b, int off, int len) {
            if (b.length > maxReadBufferLength) {
                maxReadBufferLength = b.length;
            }
            if (position >= source.length) {
                return -1;
            }
            int count = Math.min(Math.min(len, maxChunkSize), source.length - position);
            System.arraycopy(source, position, b, off, count);
            position += count;
            return count;
        }
    }
}
