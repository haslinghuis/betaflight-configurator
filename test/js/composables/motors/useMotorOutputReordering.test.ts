import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { flushPromises } from "@vue/test-utils";
import MSP from "../../../../src/js/msp";
import MSPCodes from "../../../../src/js/msp/MSPCodes";
import { mspHelper } from "../../../../src/js/msp/MSPHelper";
import { useFlightControllerStore } from "../../../../src/stores/fc";
import { useMotorOutputReordering } from "../../../../src/composables/motors/useMotorOutputReordering";
import { MspCancelledError, MspTimeoutError } from "../../../../src/js/msp/mspErrors";
import { gui_log } from "../../../../src/js/gui_log";

const saveAndReboot = vi.fn();

vi.mock("../../../../src/js/msp", () => ({ default: { send_message: vi.fn(), promise: vi.fn() } }));
vi.mock("../../../../src/js/gui_log", () => ({ gui_log: vi.fn() }));
vi.mock("../../../../src/js/localization", () => ({ i18n: { getMessage: (key: string) => key } }));
vi.mock("../../../../src/js/msp/MSPHelper", () => ({ mspHelper: { crunch: vi.fn() } }));
vi.mock("../../../../src/composables/useReboot", () => ({ useReboot: () => ({ saveAndReboot }) }));

describe("useMotorOutputReordering", () => {
    let fcStore: ReturnType<typeof useFlightControllerStore>;

    beforeEach(() => {
        vi.resetAllMocks();
        setActivePinia(createPinia());
        fcStore = useFlightControllerStore();
    });

    describe("spinOnlyMotor", () => {
        it("sends one little-endian u16 per motor, spinning only the chosen one", () => {
            useMotorOutputReordering().spinOnlyMotor(1, 3, 0x0456, 0x03e8);

            expect(MSP.send_message).toHaveBeenCalledExactlyOnceWith(
                MSPCodes.MSP_SET_MOTOR,
                [0xe8, 0x03, 0x56, 0x04, 0xe8, 0x03],
            );
        });

        it("stops every motor for index -1", () => {
            useMotorOutputReordering().spinOnlyMotor(-1, 2, 1100, 1000);

            expect(MSP.send_message).toHaveBeenCalledExactlyOnceWith(MSPCodes.MSP_SET_MOTOR, [0xe8, 0x03, 0xe8, 0x03]);
        });
    });

    describe("saveMotorOutputOrder", () => {
        beforeEach(() => {
            vi.mocked(MSP.promise).mockResolvedValue(undefined as never);
            saveAndReboot.mockResolvedValue(undefined);
        });

        it("puts a copy of the order in the store before crunching the payload", async () => {
            const order = [2, 0, 1, 3];
            vi.mocked(mspHelper.crunch).mockImplementation(() => {
                expect(fcStore.motorOutputOrder).toEqual([2, 0, 1, 3]);
                return [4, 2, 0, 1, 3];
            });

            const done = useMotorOutputReordering().saveMotorOutputOrder(order);
            order[0] = 9;
            await done;

            expect(mspHelper.crunch).toHaveBeenCalledExactlyOnceWith(MSPCodes.MSP2_SET_MOTOR_OUTPUT_REORDERING);
            expect(MSP.promise).toHaveBeenCalledExactlyOnceWith(
                MSPCodes.MSP2_SET_MOTOR_OUTPUT_REORDERING,
                [4, 2, 0, 1, 3],
            );
            expect(fcStore.motorOutputOrder).toEqual([2, 0, 1, 3]);
        });

        it("saves and reboots only once the FC acknowledges, with no arguments", async () => {
            let acknowledge!: () => void;
            vi.mocked(MSP.promise).mockReturnValue(
                new Promise((resolve) => (acknowledge = () => resolve(undefined as never))),
            );

            const done = useMotorOutputReordering().saveMotorOutputOrder([0, 1]);
            await flushPromises();
            expect(saveAndReboot).not.toHaveBeenCalled();

            acknowledge();
            expect(await done).toBe(true);
            expect(saveAndReboot).toHaveBeenCalledExactlyOnceWith();
        });

        it.each([
            ["the reorder write times out", () => vi.mocked(MSP.promise).mockRejectedValueOnce(new MspTimeoutError())],
            ["the persist fails", () => saveAndReboot.mockRejectedValueOnce(new MspTimeoutError())],
        ])("settles and reports the failure when %s", async (_, fail) => {
            fail();
            const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

            expect(await useMotorOutputReordering().saveMotorOutputOrder([0, 1])).toBe(false);
            expect(gui_log).toHaveBeenCalledExactlyOnceWith("configurationSaveFailed");
            consoleError.mockRestore();
        });

        it("settles quietly when the persist is cancelled", async () => {
            saveAndReboot.mockRejectedValueOnce(new MspCancelledError());

            expect(await useMotorOutputReordering().saveMotorOutputOrder([0, 1])).toBe(false);
            expect(gui_log).not.toHaveBeenCalled();
        });
    });
});
