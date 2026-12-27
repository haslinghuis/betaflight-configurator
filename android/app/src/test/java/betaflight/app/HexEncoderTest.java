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

import static org.junit.Assert.assertEquals;

import java.util.Locale;

import org.junit.Test;

public class HexEncoderTest {

    @Test
    public void encode_emptyArray_returnsEmptyString() {
        assertEquals("", HexEncoder.encode(new byte[0]));
        assertEquals("", HexEncoder.encode(new byte[] {0x01, 0x02}, 0));
    }

    @Test
    public void encode_preservesLeadingZeroNibblesAndLowercaseHex() {
        byte[] input = new byte[] {0x00, 0x01, 0x0a, 0x0f, 0x10, (byte) 0xab, (byte) 0xff};
        assertEquals("00010a0f10abff", HexEncoder.encode(input));
    }

    @Test
    public void encode_matchesMspFrameExample() {
        byte[] mspFrame = new byte[] {0x24, 0x58, 0x00, 0x00, (byte) 0xfb};
        assertEquals("24580000fb", HexEncoder.encode(mspFrame));
    }

    @Test
    public void encode_prefixLength_encodesOnlyRequestedPrefix() {
        byte[] buffer = new byte[] {0x01, (byte) 0xab, (byte) 0xff, 0x77, (byte) 0x99};
        assertEquals("01abff", HexEncoder.encode(buffer, 3));
    }

    @Test
    public void encode_allByteValues_matchTwoCharLowercaseHex() {
        byte[] allBytes = new byte[256];
        StringBuilder expected = new StringBuilder(512);
        for (int i = 0; i < 256; i++) {
            allBytes[i] = (byte) i;
            expected.append(String.format(Locale.ROOT, "%02x", i));
        }
        assertEquals(expected.toString(), HexEncoder.encode(allBytes));
    }
}
