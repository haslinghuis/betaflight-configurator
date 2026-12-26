# Betaflight App

Vue 3, Pinia, `@nuxt/ui` v4 and Tailwind v4 (not a Nuxt app), TypeScript `strict`, Tauri (desktop), Capacitor (Android). If this file disagrees with the code, follow the code and correct this file. Lint enforces more rules than this file lists; its messages tell you what to do.

## Verify

- `npm run lint` (ESLint and type-check), `npx vitest run`, `npm run build`. Tests are in `test/`.
- Without hardware: virtual mode in the app, `test/js/loopbackFc.ts` in tests. Test transport, reboot and flashing changes on hardware. Say in the pull request what you did not test.
- A test must be able to fail: for a bug fix, it fails without the fix.

## Code rules

- **Fix the root cause.** Fix the code that makes the wrong value or state, not the places that read it. Do not hide a symptom with a guard, delay, retry, special case, cast or changed test expectation. Handling a state that occurs in real use (short payload, dropped link, old firmware) is not a workaround. If you cannot fix the cause, say so and open an issue.
- **DRY.** Look for existing code first: `src/js/utils/`, `src/composables/` (`useSaving`, `useTabLoad`, `useDirtyState`, `useReboot`, `useInterval`, `useDialog`), `src/components/elements/`. Do not merge code that only looks alike.
- **Comments only when strictly needed.** Code explains itself; comments get out of date. Write the few that remain (a reason, a constraint, a protocol detail) in ASD-STE100 Simplified Technical English.
- One concern per pull request. Convert a JavaScript test that you change to `.test.ts`.
- New source files start with the header in `DEFAULT_LICENSE.md`.
- User-visible text goes in `locales/en/messages.json` only; Crowdin makes the other languages.
- Do not edit generated files (`build_options.ts`, `debug_*_table.ts`, `mavlink/definitions.ts`); run `npm run generate:*`.
- `v-html` only for text from `locales/`; sanitise other HTML with DOMPurify.
- Colours come from the tokens in `src/css/theme.css`. Check light, dark and the colour themes.

## Architecture

- Components read and write Pinia. MSP, network, persistence and polling go in store actions or composables.
- Flight controller state lives in `src/stores/fc.ts`, typed in `fc.types.ts`. No new module-level singletons.
- MSP codes and their encode/decode go in `src/js/msp/`, aligned with the firmware `msp_protocol.h`.

### Serial stack: OSI model (#5889, #5959)

Each layer has one owner and uses only the layers below it.

| Layer | Owner (`src/js/`) |
|---|---|
| 7 Application | tabs, stores, `msp/MSPHelper.ts`, `serial_backend.ts` (handshake) |
| 6 Presentation | `msp.ts` (framing, checksum, queue) |
| 5 Session | `connection_manager.ts` (leases), `connection_session.ts` (connect, reboot), `connection_state.ts` (phase) |
| 4 Transport | `serial.ts` (facade), `platform.ts` (registry), `protocols/` (`SerialTransport` subclasses) |

Beside the stack: `discovery.ts` (devices, selection, permissions), DFU, and MAVLink with its own link.

- Open and close the link only through a lease of the connection manager, and release it on every path.
- Above the facade, do not test the transport, platform or path. Read `serial.capabilitiesOf()`, and pass typed addresses (`device_address.ts`).
- Each piece of state has one owner. Do not keep a second copy.

### MAVLink

Follow the [specification](https://mavlink.io/en/) and `common.xml` exactly, and stay compatible with PX4, ArduPilot and QGroundControl.

- No custom messages, no private meaning for a field, nothing marked `deprecated`.
- Do not assume that the vehicle is Betaflight. Read `AUTOPILOT_VERSION.capabilities`, `AVAILABLE_MODES` and `MAV_RESULT`.
- Show the user what the vehicle refuses or does not support; do not drop it silently.
- Use only behaviour that firmware `master` has, or link its pull request. Link the part of the specification that you implement.
