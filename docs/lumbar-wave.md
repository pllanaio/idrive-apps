# Lumbar wave: hardware gate

This fork adds a three-level **lumbar wave** control to Cockpit's Seats tab. It is an optional, bounded movement of the
lumbar support, not BMW's massage program. It is **unavailable on a normal build**: the upstream G26 seat-motor write
(`2E D7 08`) controls the electric seat axes but does not establish a command for the pneumatic lumbar support. The UI
says “Requires verified lumbar control” and sends no extra diagnostic write.

BMW's G30 training material describes separate pneumatic cushions for lumbar support and massage, driven by a seat
pneumatics module. The public FAS_G11 SGBD reference distinguishes lumbar and massage equipment and exposes lumbar
switch status, but does not give us a tested actuator command for this car. The fact that a switch can be read does not
make its movement command known. See the [seat motor findings](seats-ista-findings.md) for what was actually tested.

## What is needed to enable it

For each seat and vehicle variant, establish all of the following **from the actual car** before writing an adapter:

1. The fitted lumbar/pneumatic module's address, variant and equipment state, plus a confirmed read of its current
   position and safe upper/lower bounds.
2. A tested command for moving that lumbar actuator to a bounded position and a tested independent STOP command. A
   switch-status DID, the electric seat motor DID `D708`, and an assumed CAN frame do not qualify.
3. Positive acknowledgement and position feedback after each movement; timeout and communication-loss behavior;
   what happens when the original seat switch is used during an app movement. The adapter must expose that switch state
   and stop its own active command immediately if the occupant uses it.
4. An on-car test, parked with the seat empty, for both directions and all three travel limits. Confirm that STOP works
   on departure from the Seats tab, on a lost speed signal, and when the car begins moving.

The car may not notify an unchanged speed. Cockpit therefore re-reads `Vehicle2.statusCarSpeed2` every two seconds;
the wave requires a valid speed report no older than three seconds. Confirm on the target car that this poll works
reliably at a standstill and after driving. A failed poll keeps Start disabled; do not bypass the freshness check.

Only then supply `lumbarActuator` to the `Seats` constructor. Its contract is in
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
