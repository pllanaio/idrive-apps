# Lumbar wave: hardware gate

This fork adds a three-level **lumbar wave** control to Cockpit's Seats tab. It is an optional, bounded movement of the
lumbar support, not BMW's massage program. It is **unavailable on a normal build**: the upstream G26 seat-motor write
(`2E D7 08`) controls the electric seat axes but does not establish a command for the pneumatic lumbar support. The UI
says “Requires verified lumbar control” and sends no extra diagnostic write.

BMW's G30 training material describes separate pneumatic cushions for lumbar support and factory massage. A public
[SPNM SGBD description](https://github.com/emdzej/ediabasx-docs-sgbd/blob/main/docs/sgbd/SPNM_VL.md#L1761-L1784)
documents `2E D7 F5 <action>` for a fitted seat pneumatics module: `00` stop, `01` up, `02` down, `04` forward and
`08` backward. `22 D7 F3` reads the lumbar switch, while `22 D7 F5` reads whether lumbar adjustment is active and
its direction. This documents a possible interface, **not an actuator verified on this car**. It provides directions,
not an absolute cushion position or learned pressure limits. See the [seat motor findings](seats-ista-findings.md) for
the different electric seat axes that were actually tested.

The [G30 seat architecture](https://www.bmw5g30.com/front_rear_seats-1929.html) also shows seats with a separate
pump and valve block. In that design, BMW's [electrical seats training](https://www.motor-talk.de/forum/aktion/Attachment.html?attachmentId=795688#page=6)
says the switch is processed directly at the valve block and lumbar adjustment is not diagnosable through the seat
module. A car without an addressable SPNM may therefore show no lumbar data in the app's new seat capture. The
capture identifies the module before making any SPNM read.

The driver's observation that pressing the lumbar or side-bolster control opens a seat-setting prompt establishes a
path to the head unit.
BMW describes [five touch-sensitive seat-switch sensors](https://www.press.bmwgroup.com/canada/article/attachment/T0264877EN/378005#page=4)
that can open the corresponding menu even before adjustment on equipped variants. In this G31 the prompt has been
observed on pressing. The event could identify the operated control without carrying the valve command or its
direction. Optionally compare touch without pressing against each of the four directions in the seat capture to
learn what the head unit actually exposes.

**Do not copy switch bytes into write commands.** The documented `D7F3` switch table calls `04` backward and `08`
forward; the `D7F5` action and status tables call `04` forward and `08` backward. The mapping from the physical
left/right cross to those bytes must be observed in the target car. The new capture reads both fields and records
their raw bytes. [SGBD value tables](https://github.com/emdzej/ediabasx-docs-sgbd/blob/main/docs/sgbd/SPNM_VL.md#L1850-L1892).

## What is needed to enable it

For each seat and vehicle variant, establish all of the following **from the actual car** before writing an adapter:

1. The fitted module's address, variant and equipment state. The capture checks `22 F150` against published SPNM
   address/index pairs and then reads `D7F3` and `D7F5`. These reads must succeed during the car's own switch use.
2. Separately test `2E D7 F5` and its `00` STOP on the actual module, parked with the seat unoccupied. Confirm the
   reply, the change in `D7F5`, the physical cushion effect and a STOP that still works after a timeout or interrupted
   request. A successful read alone does not grant a safe write.
3. Establish an independent bound on inflation and a way to restore a comfortable state despite an unknown starting
   pressure. `D7F5` does not report absolute position or pressure. The documented `D7E9` pressure sensors are not
   identified as measurements of both lumbar cushions, so elapsed time alone is not verified feedback.
4. Confirm what happens when the original switch is pressed during an app command, and when speed is lost or the car
   starts moving. Any active directional command must be stopped immediately. The app must not drive lumbar and seat
   motors at the same time.

The car may not notify an unchanged speed. Cockpit therefore re-reads `Vehicle2.statusCarSpeed2` every two seconds;
the wave requires a valid speed report no older than three seconds. Confirm on the target car that this poll works
reliably at a standstill and after driving. A failed poll keeps Start disabled; do not bypass the freshness check.

The current wave engine needs an absolute position and cannot use `2E D7 F5` directly. Only if a car-specific adapter
can satisfy that contract should it be supplied as `lumbarActuator` to the `Seats` constructor. Its contract is in
[`lumbar_wave.js`](../apps/cockpit_combo/lumbar_wave.js): `verified === true`, `supports(addr)`, `read(addr)` returning
`{ position, min, max }`, `moveTo(addr, position)`, `stop(addr)` and `interrupted(addr)`. `supports` must return true only for seats that
passed the checks above. The app does not set this adapter in `main.js` today. Do not mark an untested adapter verified.

The wave uses 4%, 7% or 10% of the measured safe travel, keeps 5% clear of both end stops, verifies the position after
each move, and stops after at most five minutes or 36 cycles. A speed report no older than three seconds is required;
speed must stay at or below 2 km/h. An app seat movement, the original lumbar switch, leaving or disabling the Seats
tab, failed feedback or a timed-out command ends the wave and sends STOP. On an emergency stop it does not attempt
another movement to return to the initial setting.

Run the controller's safety tests with `node kit/tools/test_lumbar_wave.js`. They use a fake actuator; they are not a
substitute for the vehicle checks above.

## Proposed directional cycle

The driver's physical observation suggests testing a sequence that shifts support to the upper cushion, then lower,
increases the central bulge and releases it, with a confirmed STOP between every direction. If `D7F5` is usable on
this car, that needs a **separate directional controller**, not a direct change to `lumbar_wave.js`. It would require
strict per-command and total time limits, continuous switch and speed monitoring, verified STOP, and a known safe
inflation limit. The current three intensity levels are still UI-only until that feedback exists. Factory massage
uses [additional massage cushions](https://github.com/emdzej/ediabasx-docs-sgbd/blob/main/docs/sgbd/SPNM_VL.md#L1609-L1622),
so this would remain a lumbar simulation.

Backrest width/side bolster actuation is a separate investigation. The [G30 training material](https://www.bmw5g30.com/front_rear_seats-1929.html)
shows a pneumatic valve block on some seats and electric backrest-width motors on others. For the motor variant,
[FAS_G11](https://github.com/emdzej/ediabasx-docs-sgbd/blob/main/docs/sgbd/FAS_G11.md#L3699-L3711) lists `LBV`
as motor `06` under `D708`, with `D702` position, `D712` switch and `D704` learned end-stop data. The app currently
permits only motors `00`-`04` for writes, and the capture only observes `LBV` alongside other seat axes. An `LBV`
change during use of the separate side-bolster button would be evidence for the motor variant, but not permission to
write it. The [SPNM air-bladder table](https://github.com/emdzej/ediabasx-docs-sgbd/blob/main/docs/sgbd/SPNM_VL.md#L1891-L1923)
names its valves `03` and `04` active seat, not backrest width. The capture does not actuate either variant.
