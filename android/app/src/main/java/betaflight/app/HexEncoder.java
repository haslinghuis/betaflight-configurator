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

package betaflight.app;

import java.nio.charset.StandardCharsets;

public final class HexEncoder {
    private static final byte[] HEX_ASCII_BYTES =
        "0123456789abcdef".getBytes(StandardCharsets.US_ASCII);

    private HexEncoder() {}

    public static String encode(byte[] bytes) {
        return encode(bytes, bytes.length);
    }

    public static String encode(byte[] bytes, int length) {
        byte[] hexBytes = new byte[length * 2];
        for (int i = 0; i < length; i++) {
            int v = bytes[i] & 0xFF;
            hexBytes[i * 2] = HEX_ASCII_BYTES[v >>> 4];
            hexBytes[i * 2 + 1] = HEX_ASCII_BYTES[v & 0x0F];
        }
        return new String(hexBytes, StandardCharsets.US_ASCII);
    }
}
