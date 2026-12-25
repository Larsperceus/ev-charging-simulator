# ev-charging-simulator

OCPP 1.6 charging station simulator. Use it as a library in tests, or run it as a standalone server.

[![Tests](https://github.com/larsperceus/ev-charging-simulator/actions/workflows/test.yml/badge.svg)](https://github.com/larsperceus/ev-charging-simulator/actions/workflows/test.yml)
[![npm version](https://img.shields.io/npm/v/ev-charging-simulator.svg)](https://www.npmjs.com/package/ev-charging-simulator)
[![License](https://img.shields.io/npm/l/ev-charging-simulator.svg)](LICENSE)

---

## Installation

```bash
npm install ev-charging-simulator
```

Requires Node.js 20 or later.

---

## Quick start

```typescript
import { Charger } from 'ev-charging-simulator';

const charger = new Charger({
  evseId: 'EVSE-001',
  csmsUrl: 'ws://localhost:9000/ocpp1.6',
});

await charger.connect();
console.log(charger.isConnected()); // true

await charger.shutdown();
```

---

## API

### `new Charger(properties, options?)`

```typescript
type ChargerProperties = {
  evseId: string;           // required, unique identifier sent in BootNotification
  csmsUrl?: string;         // OCPP WebSocket endpoint (falls back to options.csmsUrl, then CSMS_URL env, then ws://localhost:9000/ocpp1.6)
  connectors?: number;      // number of connectors (default: 1)
  power?: PowerOptions;                 // default: 16 A, 230 V, 1 phase
  boot?: Partial<BootOptions>;
  brand?: string;           // brand profile name for vendor-specific behaviour
  meter?: MeterOptions;     // see "Predictable metering"
  auth?: { password: string; username?: string }; // see "Security"
  tls?: { ca?; cert?; key?; rejectUnauthorized? }; // see "Security"
  security?: boolean | SecurityOptions;            // see "Security extension"
  requirePlugIn?: boolean;  // a start waits for plugIn(), see "Starting without a car"
  fixedCable?: boolean;     // the cable is attached to the charger, as with most DC chargers: UnlockConnector answers NotSupported
};

type ChargerOptions = {
  csmsUrl?: string;
  connectors?: number;
  bootOverrides?: Partial<BootOptions>;
  brandProfile?: BrandProfile | null;
  chargerPassword?: string;
};

type BootOptions = {
  chargeBoxSerialNumber: string;
  chargePointModel: string;
  chargePointSerialNumber: string;
  chargePointVendor: string;
  firmwareVersion: string;
};
```

Properties on the constructor take precedence over options for fields that appear in both.

---

### Instance methods

#### `connect(): Promise<void>`

Opens the WebSocket, sends `BootNotification`, and waits for the CSMS to accept it. Resolves once the charger is ready. Rejects if the WebSocket cannot connect or if the boot is rejected. While the CSMS answers `Pending`, the promise stays pending and the boot is retried after the interval the CSMS returned.

After a rejection the charger keeps retrying in the background; call `shutdown()` to give up.

```typescript
await charger.connect();
```

The charger will automatically reconnect on disconnect (exponential backoff, 2 s to 30 s). Call `shutdown()` to stop reconnection.

#### `disconnect(): Promise<void>`

Closes the WebSocket and stops automatic reconnection. Call `reconnect()` or `connect()` to come back online; a running transaction is resumed. Use `shutdown()` when you are done with the charger.

#### `reconnect(): Promise<void>`

Forces a reconnection attempt immediately. Resolves and rejects like `connect()`.

#### `shutdown(): Promise<void>`

Stops all timers, cancels all pending OCPP requests, and closes the WebSocket. Does not reconnect. Call this in `afterEach` / `afterAll` to avoid open handles in tests.

#### `isConnected(): boolean`

Returns `true` if the WebSocket is open and the `BootNotification` was accepted.

#### `getState(): ConnectorState`

Returns the state of the station: `Unavailable` after losing the connection or when out of order, `Faulted` on a station-wide fault, otherwise the state of the charging connector (or else connector 1). Use `getClient().getStateAll()` for the state per connector.

```typescript
enum ConnectorState {
  Unavailable   = 'Unavailable',
  Available     = 'Available',
  Preparing     = 'Preparing',
  Charging      = 'Charging',
  SuspendedEV   = 'SuspendedEV',
  SuspendedEVSE = 'SuspendedEVSE',
  Finishing     = 'Finishing',
  Reserved      = 'Reserved',
  Faulted       = 'Faulted',
}
```

#### `setStatus(status: ConnectorState, connectorId?: number): Promise<void>`

Sends a `StatusNotification` to the CSMS and updates the internal state. `connectorId` defaults to `1`. If the connector has an active transaction and the new state is not `Charging`, `SuspendedEV` or `SuspendedEVSE`, the transaction is stopped first.

```typescript
await charger.setStatus(ConnectorState.Available);
await charger.setStatus(ConnectorState.Faulted, 2);
```

#### `localStart(connectorId?: number, idTag?: string): Promise<LocalStartResult>`

Simulates a local (RFID/button) start: sends `Authorize`, then `StartTransaction`.

- `connectorId` defaults to `1`
- `idTag` defaults to `'LOCALTAG'`

```typescript
type LocalStartResult =
  | { ok: true; transactionId: number | null }
  | { ok: false; reason: 'not_connected' | 'connector_not_found' | 'already_charging' | 'reservation_conflict' | 'authorize_rejected' | 'connector_unavailable' | 'connection_timeout' };
```

```typescript
const result = await charger.localStart(1, 'RFID-ABC');
if (!result.ok) {
  console.error(result.reason);
}
```

#### `stopConnector(connectorId?: number, idTag?: string): Promise<LocalStopResult>`

Sends `StopTransaction` and transitions the connector back to `Available`.

- `connectorId` defaults to `1`
- `idTag` is the card used to stop, by default the one that started. Another card is only accepted when the CSMS gave both the same `parentIdTag`

```typescript
type LocalStopResult =
  | { ok: true }
  | { ok: false; reason: 'connector_not_found' | 'no_active_transaction' | 'authorize_rejected' };
```

#### `charge(options?): Promise<{ transactionId, energyWh }>`

A whole session in one call: start, charge for `minutes` (default 30, without waiting for it) and stop. Throws if it does not start.

```typescript
await charger.charge({ idTag: 'RFID-001', minutes: 60, ev: { soc: 20, targetSoc: 80 } });
```

With `ev` the car is plugged in first and unplugged afterwards. `stop: false` leaves the session running. Also takes a `connectorId`. It uses [`fastForward()`](#predictable-metering), which applies to all connectors of the charger.

The session ends now and started `minutes` ago, because a CSMS may refuse times in the future. A charging profile that starts now therefore has no effect on it. If you used `setClock()`, or another connector is charging, the session starts at the time of the charger instead.

With `stop: false`, a CSMS that sorts statuses by their time may keep showing the connector as `Available`, because the charger reported that after the start of the session. Use `setClock()` before `connect()` to prevent it.

#### `getPower(connectorId?: number): { amps: number; volts: number; phases: 1 | 3; watts: number }`

Returns the power of the station or, with a `connectorId`, what that connector may use right now. Watts is derived (`amps * volts * phases`).

#### `setPower(amps?: number, volts?: number, phases?: 1 | 3): void`

Updates the power of the station. Pass only the fields you want to change.

#### `setConnectorPower(connectorId: number, power: { amps?: number; phases?: 1 | 3 }): void`

Limits one connector. An empty object removes the limits. See [Power per connector](#power-per-connector).

#### `snapshot(): ChargerSnapshot`

Returns a point-in-time copy of the charger state.

```typescript
type ChargerSnapshot = {
  evseId: string;
  csmsUrl: string;
  connectors: number;
  connected: boolean;
  state: ConnectorState;
  firmwareVersion: string;
  power: { amps: number; volts: number; phases: 1 | 3; watts: number };
};
```

#### `getClient(): OcppClient`

Returns the underlying `OcppClient`. Useful for lower-level control in tests (e.g. `authorize()`, `dataTransfer()`, `sendMeterValues()`).

---

### `createPool(source, options?): Promise<ChargerPool>`

A group of chargers. In Playwright you probably want [`withChargers()`](#several-chargers).

```typescript
import { createPool } from 'ev-charging-simulator';

const pool = await createPool({ left: 'EV-001', right: { connectors: 2 } }, {
  csmsUrl: 'ws://localhost:9000/ocpp1.6',
  defaults: { power: { amps: 32, phases: 3 } },   // for all chargers
});
await pool.connect();

await pool.left.localStart();
await pool.right.plugIn();
await pool.each(charger => charger.charge());     // all at the same time
await pool.pick(pool.left).each(c => c.localStart());
pool.filter(c => c.getState() === 'Available');   // a smaller pool

await pool.shutdown();
```

| `source` | Chargers |
|---|---|
| `{ left: 'EV-1', right: { connectors: 2 } }` | `pool.left` and `pool.right`. Without an `evseId`, the name is used |
| `3` | `EVSE-001`, `EVSE-002` and `EVSE-003` |
| `['EV-1', { evseId: 'EV-2', connectors: 2 }]` | By id, or with properties |
| `'./evse-config.json'` | From a [config file](#loadchargersfromconfigsource-options-promisecharger), where an entry can have a `name` |

Without names, use numbers: `pool.get(1)`, `pool.pick(1, 3)` or `const [first, second] = pool`. `get()` also finds a name or evseId from a config file.

`each()` returns the results in order. If chargers fail, it waits for the others and throws one error that names them.

A scenario is a function, so you can run it on any charger or group:

```typescript
const powerLossWhileCharging = async (charger: Charger) => {
  await charger.localStart();
  await charger.simulate.powerLoss({ forMs: 1_000 });
  await charger.waitForStatus('Available');
};

await powerLossWhileCharging(pool.left);
await pool.each(powerLossWhileCharging);
```

---

### `createChargers(propertiesList, options?): Charger[]`

Creates multiple chargers from an array of properties objects. All chargers share the same `options`.

```typescript
import { createChargers } from 'ev-charging-simulator';

const chargers = createChargers([
  { evseId: 'EVSE-001', power: { amps: 32, volts: 230 } },
  { evseId: 'EVSE-002', power: { amps: 16, volts: 230 } },
], { csmsUrl: 'ws://localhost:9000/ocpp1.6' });

await Promise.all(chargers.map(c => c.connect()));
```

---

### `loadChargersFromConfig(source?, options?): Promise<Charger[]>`

Loads charger definitions from a JSON file path, an object, or an array, and returns connected-ready `Charger` instances.

```typescript
import { loadChargersFromConfig } from 'ev-charging-simulator';

const chargers = await loadChargersFromConfig('./evse-config.json', {
  csmsUrl: 'ws://localhost:9000/ocpp1.6',
});
```

Config file format:

```json
{
  "evses": [
    {
      "evseId": "EVSE-001",
      "connectors": 2,
      "power": { "amps": 32, "volts": 230 },
      "boot": {
        "chargePointVendor": "Acme",
        "chargePointModel": "FastCharger",
        "firmwareVersion": "2.1.0"
      }
    }
  ]
}
```

`loadChargersFromConfig` accepts the same `ChargerFleetLoadOptions` as the charger constructor options, plus `bootTemplate` (applied before per-charger `boot`) and `bootOverrides` (applied after).

---

### Traffic observer

Every OCPP frame sent and received is emitted on `trafficBus`. This lets you inspect raw traffic without a proxy.

```typescript
import { trafficBus } from 'ev-charging-simulator';
import type { TrafficEvent } from 'ev-charging-simulator';

trafficBus.on('message', (event: TrafficEvent) => {
  console.log(event.dir, event.action, event.evseId);
});
```

```typescript
type TrafficEvent = {
  ts: string;          // ISO timestamp
  evseId: string;
  dir: 'send' | 'recv';
  msgType: 2 | 3 | 4; // CALL / CALLRESULT / CALLERROR
  action?: string;     // present on CALL frames
  msgId: string;
  payload: Record<string, unknown>;
};
```

---

## Testing a CSMS

### Waiting and asserting

```typescript
await page.getByRole('button', { name: 'Start' }).click();
const call = await charger.waitForCall('RemoteStartTransaction', { timeout: 10_000 });
expect(call.payload.idTag).toBe('RFID-001');

await charger.waitForStatus('Charging', { connectorId: 1 });
expect(charger.messages({ action: 'StartTransaction', dir: 'send' })).toHaveLength(1);
```

`waitForCall()` and `waitForMessage()` also match messages that already arrived, and hand out each message once: waiting twice waits for two messages. Use `clearMessages()` for a clean slate. On a timeout the error lists the messages that were exchanged.

#### Matchers

```typescript
// Playwright
import { expect as baseExpect } from '@playwright/test';
import { chargerMatchers } from 'ev-charging-simulator';
export const expect = baseExpect.extend(chargerMatchers);

await expect(left).toBeCharging();
await expect(left).toHaveStatus('Faulted', { connectorId: 2, timeout: 10_000 });
await expect(left).toHaveReceived('SetChargingProfile', { connectorId: 1 }); // at least these fields
await expect(left).toHaveSent('StopTransaction', { reason: 'Remote' });
await expect(left).not.toHaveReceived('Reset');
```

They wait up to 5 seconds, so always use `await`. The exception is `.not` with messages, which looks at the messages so far. A failure shows the actual status or messages. `clearMessages()` starts with a clean slate.

In Vitest call `expect.extend(chargerMatchers)`, and add the types once:

```typescript
import type { ChargerMatchers } from 'ev-charging-simulator';
declare module 'vitest' {
  interface Matchers<T> extends ChargerMatchers<T> {}
}
```

### Checking the CSMS against OCPP 1.6

The charger checks every request and answer of the CSMS: missing and unknown fields, types, lengths, allowed values, and dates without a time zone. It carries on as well as it can, like a real charger, and remembers what was wrong:

```typescript
expect(charger.getProtocolViolations()).toEqual([]);
// [{ kind: 'answer', action: 'BootNotification', problem: 'currentTime is missing', payload, ts }]
```

In Playwright, `withChargers(base, chargers, { strict: true })` does this after every test. Actions of a vendor's own are not checked.

### What is supported

All 28 messages of OCPP 1.6, all measurands and all configuration keys of the specification, with the corrections of the errata (OCPP 1.6 v4.0 and OCPP-J 1.6). The [test suite](src/__tests__/octt.test.ts) follows the test cases for charge points that the Open Charge Alliance publishes for its own test tool (OCTT, 2026-02). The simulator has not been certified.

Some rules that are easy to overlook in a test:

- The charger sends one request at a time. If the CSMS does not answer, the next one waits for `MessageTimeout` (15 seconds).
- After losing only the connection it does not send `BootNotification` again, and reports only the statuses that changed. After a restart or power loss it boots.
- If the CSMS cannot process `StartTransaction`, charging goes on and the message is sent again. After the last attempt, messages about that transaction have `transactionId` -1.
- `RemoteStartTransaction` is answered with `Accepted` before the charger asks the CSMS about the card. If the CSMS refuses the card, no transaction follows.
- `TriggerMessage` for a `BootNotification` is rejected once the charger is accepted.
- After a refused card the cable stays locked until `stopConnector()` with that card or one of its group, or `UnlockConnector`. This only plays a role with `plugIn()`.

Different from a real charger:

- Firmware is not downloaded and diagnostics and logs are not uploaded; only the messages about it are sent. With `transferFiles: true` the charger really does so, over HTTP and HTTPS (`GET` and `PUT`) but not FTP. It then opens every address that the CSMS gives, so only turn it on for a CSMS you trust.
- `Unavailable`, the local list and changed settings survive a simulated reboot, but not a restart of the Node.js process.
- `LightIntensity` and `BlinkRepeat` can be set, but there is no light.
- The native engine of the load test only starts, meters and stops transactions, and refuses requests of the CSMS.

### Incidents

```typescript
await charger.simulate.powerLoss({ forMs: 10_000 });          // reports StopTransaction (PowerLoss) after booting
await charger.simulate.powerLoss({ forMs: 10_000, backupPower: true }); // stops its transactions before it goes down
await charger.simulate.networkLoss({ forMs: 10_000 });        // charging continues
await charger.simulate.reboot({ forMs: 10_000 });             // StopTransaction (Reboot) first, then restarts
await charger.simulate.overheating();                         // HighTemperature, Faulted, transaction ends
await charger.simulate.overheating({ reduceToAmps: 6 });      // HighTemperature, keeps charging slower
await charger.simulate.fault('GroundFailure', { connectorId: 2, info: 'RCD tripped', recoverAfterMs: 5_000 });
await charger.simulate.emergencyStop();
await charger.simulate.clearFault();
await charger.simulate.evPauses();                            // SuspendedEV
await charger.simulate.evResumes();
await charger.simulate.evExports(5);                          // feeds back 5 kW (V2G); 0 lets it charge again
await charger.simulate.evDisconnects();                       // StopTransaction (EVDisconnected)
await charger.simulate.phaseLoss('L2');                       // three-phase: UnderVoltage, continues on L1 and L3
await charger.simulate.overheating({ rampMs: 10_000 });       // Temperature climbs in MeterValues, then faults
charger.simulate.failNext('firmwareDownload', 2);             // the next 2 fail; also 'firmwareInstall', 'logUpload', 'reset' and 'unlock'
```

`powerLoss()`, `networkLoss()` and `reboot()` resolve when the charger is back online. Do not await them if you want to assert something during the outage. See [Working offline](#working-offline) for what happens to transactions in the meantime. `fault()` accepts every OCPP 1.6 error code. Use `connectorId: 0` for a fault of the station itself, which makes all connectors unusable.

The standalone server offers the same scenarios:

```bash
curl -X POST localhost:3000/control/simulate/power-loss -H 'content-type: application/json' -d '{"forMs": 10000}'
```

Scenarios: `power-loss`, `network-loss`, `overheating`, `fault`, `emergency-stop`, `clear-fault`, `ev-disconnect`, `ev-pause`, `ev-resume`, `ev-export`, `phase-loss`.

### Security

```typescript
new Charger({
  evseId: 'EV-001',
  csmsUrl: 'wss://csms.example.com/ocpp1.6',
  auth: { password: process.env.CHARGER_PASSWORD! },   // username defaults to the charge point identity
  tls: { ca: readFileSync('ca.pem') },                 // only needed for a private CA
});
```

- `auth` sends HTTP Basic Auth (OCPP security profiles 1 and 2). If the CSMS refuses it, `connect()` rejects with the HTTP status.
- Add `cert` and `key` to `tls` for a client certificate (security profile 3).
- When the CSMS changes `AuthorizationKey`, the charger reconnects with the new password. The value is hexadecimal, 32 to 40 characters for a password of 16 to 20 bytes; anything else is rejected. The key cannot be read back, but it is visible in `messages()` and the traffic log.
- The standalone server uses `auth` from `evse-config.json`, or else the environment variable `CSMS_PASSWORD` for all chargers. Set `NODE_EXTRA_CA_CERTS` for a private CA.

### Security extension

OCPP 1.6 has an official extension ("Improved security for OCPP 1.6-J") with certificates, security events, signed firmware and logs. Turn it on per charger:

```typescript
const charger = new Charger({
  evseId: 'EV-001',
  csmsUrl: 'wss://csms.example.com/ocpp1.6',
  tls: { ca: readFileSync('ca.pem'), cert: readFileSync('ev-001.pem'), key: readFileSync('ev-001.key') },
  security: { cpoName: 'My Operator', manufacturerCa: readFileSync('manufacturer.pem') },   // or just true
});
```

It is off by default, because the charger then sends events at every start and refuses `UpdateFirmware`: only signed firmware is allowed. It is not available in the native engine of the load test.

**Certificates.** The CSMS can manage them with `InstallCertificate`, `GetInstalledCertificateIds`, `DeleteCertificate` and `ExtendedTriggerMessage` (`SignChargePointCertificate`), or you start a renewal yourself:

```typescript
await charger.requestCertificate();                    // sends SignCertificate with a new key
await charger.waitForCall('CertificateSigned');        // checked, and used from a new connection on
charger.getCertificates();                             // { chargePoint, centralSystem, manufacturer } as PEM

charger.setClock(new Date('2040-01-01'));              // now certificates have expired
```

- The charger answers `Rejected` and reports `InvalidChargePointCertificate` when a certificate has expired, belongs to another key or charger, or is not signed by an installed root. `techInfo` tells which. The common name must be the `chargePointSerialNumber`.
- If the CSMS does not accept the new certificate, the charger goes back to the old one and reports `DiscardedRenewedClientCertificate`.
- Without an answer it asks again after `CertSigningWaitMinimum` seconds, `CertSigningRepeatTimes` times, doubling the pause.
- A wrong or expired certificate of the CSMS stops the connection. The charger reports `InvalidCentralSystemCertificate` once it is connected again.

**Security profile.** The CSMS can raise `SecurityProfile` when the password or certificates for it are present. The charger then reconnects, with `wss` from profile 2 on, and returns to the old profile if that fails. Use `security.csmsUrls`, such as `{ 2: 'wss://csms.example.com:8443/ocpp1.6' }`, if your CSMS has another address or port per profile.

**Events.** They are sent in order, and wait while the charger is offline:

```typescript
charger.securityEvent('TamperDetectionActivated', 'front door');
charger.getSecurityLog();                              // also the events that OCPP does not send, such as InvalidMessages
```

**Signed firmware and logs.** `SignedUpdateFirmware` and `GetLog` go through all their statuses, with the times, retries and cancelling of the request. The signing certificate is always checked. The signature itself is only checked with `transferFiles: true`, because otherwise nothing is really downloaded. Let a step fail with `charger.simulate.failNext('firmwareSignature')`.

To let the charger give an answer it would not give by itself, such as `RevokedCertificate`, use [`onCall()`](#misbehaving-chargers).

### Starting without a car

By default charging begins as soon as a transaction is started. With `requirePlugIn: true` a start waits for a car, for up to `ConnectionTimeOut` seconds (`0` waits forever):

```typescript
const charger = new Charger({ evseId: 'EV-001', requirePlugIn: true });
await charger.connect();

// The CSMS sends RemoteStartTransaction, which is accepted
await charger.waitForStatus('Preparing');
await charger.plugIn();                     // now StartTransaction is sent
// or do nothing: after ConnectionTimeOut the connector becomes Available again, without a transaction
```

`localStart()` waits as well, and returns `connection_timeout` if no car arrives. So call `plugIn()` first, or do not await it.

### Settings the CSMS can change

These keys affect the behaviour when changed with `ChangeConfiguration`. Impossible values are answered with `Rejected`, unknown keys with `NotSupported`.

| Key | Default | Effect |
|---|---|---|
| `HeartbeatInterval` | `30` | Seconds between heartbeats |
| `MeterValueSampleInterval`, `MeterValuesSampledData` | `5`, energy | Periodic values during a transaction |
| `ClockAlignedDataInterval`, `MeterValuesAlignedData` | `0` (off), energy | Values at fixed clock times, e.g. `900` for every quarter of an hour; also without a transaction, and during `fastForward()` |
| `ConnectionTimeOut` | `60` | How long a start waits for a car, with `requirePlugIn` |
| `AuthorizeRemoteTxRequests` | `true` | Send `Authorize` on a remote start |
| `LocalPreAuthorize` | `false` | Start without `Authorize` for an idTag that was accepted before, or is on the local list |
| `LocalAuthListEnabled` | `true` | See [Local authorization list](#local-authorization-list) |
| `LocalAuthorizeOffline`, `AllowOfflineTxForUnknownId` | `true`, `false` | See [Working offline](#working-offline) |
| `TransactionMessageAttempts`, `TransactionMessageRetryInterval` | `3`, `30` | See [Working offline](#working-offline) |
| `StopTransactionOnEVSideDisconnect`, `StopTransactionOnInvalidId` | `true` | Stop or suspend the transaction |
| `WebSocketPingInterval` | `30` | Seconds between WebSocket pings, `0` is off |

### Power per connector

By default every connector can use the full power of the station. Set limits per connector, or let the connectors share the power:

```typescript
const charger = new Charger({
  evseId: 'EV-001',
  connectors: 2,
  power: {
    amps: 32, volts: 230, phases: 3,      // per phase
    shared: true,                         // 32 A in total, instead of 32 A each
    connectors: { 2: { amps: 16 } },      // connector 2 never gets more than 16 A
  },
});
```

When shared, the charging connectors each get an equal part. What a car does not need, for example because it is nearly full, goes to the others. `charger.getPower(1)` shows what connector 1 may use at that moment, which is also what `Current.Offered` and `Power.Offered` report. The simulator does not apply the 6 A minimum of real cars.

`phaseLoss()` and `overheating({ reduceToAmps })` apply to one connector, or to the whole station with `connectorId: 0`. Via the standalone server: `POST /control/power` with `shared`, or with a `connectorId` to limit that connector.

### Smart charging

The charger follows the charging profiles your CSMS sets with `SetChargingProfile`, so you can test load balancing:

```typescript
await charger.localStart();
// ... your CSMS sends SetChargingProfile with a limit of 10 A
await charger.waitForCall('SetChargingProfile');
await vi.waitFor(() => expect(charger.getPower(1).amps).toBe(10));
await charger.fastForward(60);          // follows the periods of the schedule
charger.getChargingProfiles();          // [{ connectorId, profile }]
```

- `ChargePointMaxProfile` is divided over the charging connectors. A `TxProfile` replaces the `TxDefaultProfile` and disappears with its transaction. A default for one connector goes before the default for connector 0.
- The highest `stackLevel` wins while its schedule covers the moment; otherwise the next one applies.
- A limit of 0 suspends the transaction (`SuspendedEVSE`), and it resumes by itself when the limit rises.
- Amps are per phase, watts are for all phases together. `numberPhases` reduces the phases. `Current.Offered` and `Power.Offered` report the limit.
- `GetCompositeSchedule` combines the profiles with the limits of the hardware, but not with what other connectors use. Without a `chargingRateUnit` it answers in amps.
- Daily and weekly schedules repeat in UTC, without daylight saving time. `minChargingRate` is accepted but has no effect.
- At most 20 profiles of 48 periods, up to stack level 10. The CSMS can read this with `GetConfiguration`.

The brands `peblar` and `etrel` answer `NotSupported`; adjust `brand-profiles.json` to change that. The standalone server has `POST /ocpp/cs/set-charging-profile`, `/clear-charging-profile`, `/get-composite-schedule`, `/send-local-list` and `/get-local-list-version`.

### Working offline

During a network loss charging continues. `StartTransaction`, `StopTransaction` and `MeterValues` are kept and sent in order, with their original timestamps, as soon as the CSMS accepts the charger again.

```typescript
await charger.localStart(1, 'TAG-1');                        // accepted once, so known to the charger
const outage = charger.simulate.networkLoss({ forMs: 2_000 });
await charger.fastForward(60);                               // an hour of charging, offline
await charger.stopConnector();
await charger.localStart(1, 'TAG-1');                        // starts offline
charger.getQueuedMessages();                                 // what the CSMS still has to receive
await outage;
```

- An offline start needs an idTag that was accepted before or is on the [local list](#local-authorization-list) (`LocalAuthorizeOffline`), or `AllowOfflineTxForUnknownId` set to `true`. If the CSMS rejects the idTag afterwards, the transaction stops with reason `DeAuthorized`.
- A transaction started offline, or whose start the CSMS could not process, has a negative id until the CSMS assigns the real one.
- If the CSMS answers `StopTransaction` with an error or not at all, it is sent again according to `TransactionMessageAttempts` and `TransactionMessageRetryInterval`. New transaction messages wait until then.
- The queue lives in memory, so it is lost when the process ends.

### Local authorization list

Your CSMS can send cards in advance with `SendLocalList`, so that they also work while the charger is offline:

```typescript
await charger.waitForCall('SendLocalList');
charger.getLocalList();                       // { version: 5, entries: [{ idTag: 'TAG-1', idTagInfo: { status: 'Accepted' } }] }

const outage = charger.simulate.networkLoss();
await charger.localStart(1, 'TAG-1');         // starts, without ever having been used here
await charger.localStart(1, 'BLOCKED-TAG');   // { ok: false, reason: 'not_connected' }
```

- A `Differential` update needs a higher version than the current one, or else the answer is `VersionMismatch`. An entry without `idTagInfo` removes the card.
- A card on the list that is blocked or expired never starts offline, even when `AllowOfflineTxForUnknownId` is `true`.
- When the CSMS answers something else about a card than its own list says, the charger reports `LocalListConflict` for connector 0. So a list that is out of date shows up in your test.
- The list holds up to 10,000 cards, 1,000 per message. The brands `peblar` and `etrel` do not support it.

### Cars with a battery

```typescript
const charger = new Charger({
  evseId: 'EV-001',
  power: { amps: 16, volts: 230, phases: 3 },   // 11 kW
  meter: { auto: false, measurands: ['Energy.Active.Import.Register', 'Power.Active.Import', 'SoC'] },
});
await charger.connect();

await charger.plugIn({ batteryKwh: 60, soc: 20, targetSoc: 80, maxKw: 11 });   // Preparing
await charger.localStart();                                                    // Charging
await charger.fastForward(120);
charger.getSoC();                   // 56.7
await charger.fastForward(120);     // SuspendedEV as soon as 80% is reached
await charger.stopConnector();      // Finishing, because the car is still plugged in
await charger.unplug();             // Available
```

- The SoC follows from the delivered energy. Above 80% the car accepts less and less power, down to 10% of `maxKw` at 100%.
- The lowest of charger and car determines the power. A car with `phases: 1` only uses L1.
- `unplug()` during a transaction ends it with reason `EVDisconnected`.
- Without `plugIn()` the connector always draws the full power and there is no SoC, as on most AC chargers.

The standalone server has `POST /control/plug-in` and `POST /control/unplug`.

### Misbehaving chargers

```typescript
charger.onCall('RemoteStartTransaction', () => ({ status: 'Rejected' })); // own response
charger.onCall('Reset', { delayMs: 20_000 });                             // late, then normal handling
charger.onCall('UnlockConnector', { noReply: true });
charger.onCall('GetConfiguration', { error: { code: 'InternalError' } });
charger.sendRaw('[2,"x"');                                                // malformed frame
```

`onCall()` returns a function that restores the normal behaviour. An overridden response replaces the normal handling, so rejecting a remote start does not start anything. It also works for actions the simulator does not support itself.

### Predictable metering

```typescript
const charger = new Charger({
  evseId: 'BILLING-001',
  power: { amps: 16, volts: 230 },
  meter: { startWh: 0, auto: false, measurands: ['Energy.Active.Import.Register', 'Power.Active.Import', 'SoC'] },
});
await charger.connect();

charger.setClock(new Date('2026-01-01T20:00:00Z'));
charger.setSoC(40);
await charger.localStart();
await charger.fastForward(240);   // 4 hours, MeterValues every 15 minutes
await charger.stopConnector();    // exactly 14.720 kWh, stopped at midnight
```

| `meter` option | Default | Description |
|---|---|---|
| `startWh` | random 1000-1500 | Meter reading at the start |
| `variation` | `0.1` | Random spread on consumption; `0` is exact |
| `auto` | `true` | `false` stops the periodic growth and `MeterValues` |
| `measurands` | energy only | `Energy.Active.Import.Register`, `Power.Active.Import`, `Power.Offered`, `Current.Import`, `Current.Offered`, `Voltage`, `SoC`, `Temperature`, and the other measurands of OCPP 1.6: `Export`, `Reactive` and `Interval` variants, `Power.Factor`, `Frequency`, `RPM` |

On a three-phase charger `Current.Import`, `Current.Export` and `Voltage` are sent per phase. Reactive power follows from `power.factor` (default 1, so none) and `Frequency` is `power.frequency` (default 50).

The CSMS can also ask for samples inside `StopTransaction` (`transactionData`), by setting `StopTxnSampledData` or `StopTxnAlignedData` to a list of measurands.

`fastForward()` applies to all running transactions, unless you pass a `connectorId`. The standalone server has `POST /control/fast-forward` with `minutes`. `setMeterValue(wh)` sets the reading directly. The charger follows the time of the CSMS until you use `setClock()` or `fastForward()`. Without `setClock()`, `fastForward()` produces timestamps in the future, which a CSMS may refuse.

---

## Load testing

`loadTest()` lets many chargers use your CSMS at the same time and measures how it responds. Only use it on a test environment that is meant for this, with charger ids and cards that your CSMS knows.

```json
{
  "chargers": "./chargers.json",
  "csmsUrl": "ws://test-csms:9000/ocpp1.6",
  "rampUp": 50,
  "duration": "10m",
  "session": { "minutes": 5, "meterInterval": 10, "idTags": ["CARD-1", "CARD-2"] },
  "thresholds": { "p95": 500, "errors": 0.01 }
}
```

```typescript
import { formatLoadReport, loadTest } from 'ev-charging-simulator';

const report = await loadTest('./load-test.json');   // or the same settings as an object
console.log(formatLoadReport(report));
process.exitCode = report.passed ? 0 : 1;
```

| Setting | Default | |
|---|---|---|
| `chargers` | | A number, a list, or a config file. The file can be just a list: `["EV-1", "EV-2"]` |
| `rampUp` | `50` | New chargers per second |
| `duration` | | How long to go on after the ramp-up: `90s`, `10m`, `1h` |
| `session` | | What every connector does over and over: `minutes` (5), `meterInterval` in seconds (10), `pause` in seconds (5) and `idTags` |
| `thresholds` | | `p50`, `p95` and `p99` in milliseconds, `errors` (0.01 is 1%), `violations` of OCPP and `recovery` after [outages](#outages-during-the-test) |
| `events` | | [Outages during the test](#outages-during-the-test) |
| `defaults` | | Properties for all chargers, such as `connectors` or `auth` |

Sessions run in real time, unlike `fastForward()`; the ones that are still running at the end are stopped, which is not measured. For other behaviour, give a `scenario` in code, which every charger repeats:

```typescript
await loadTest({
  chargers: 500, csmsUrl, duration: '5m',
  scenario: async (charger, { wait }) => {
    await charger.localStart();
    await wait(30_000);
    await charger.simulate.networkLoss({ forMs: 5_000 });   // and comes back
    await charger.stopConnector();
  },
});
```

The report has the response times per action, errors, violations of OCPP and sessions. All chargers run in one process: if this computer cannot keep up, `simulatorDelayMs` is high and the report warns that the response times are not reliable. Chargers remember only their last 100 messages here; change that with `keepMessages` in `defaults`.

### Outages during the test

A CSMS is often fine until thousands of chargers come back at once. `events` takes chargers away and measures how long the CSMS needs to accept them again:

```json
{
  "chargers": 5000,
  "duration": "10m",
  "events": [
    { "at": "3m", "type": "networkLoss", "share": 0.2, "for": "30s" },
    { "at": "6m", "type": "powerLoss", "for": "10s", "spread": "1m" }
  ],
  "thresholds": { "recovery": 10000 }
}
```

| Setting | Default | |
|---|---|---|
| `at` | | When, counted from the moment all chargers have started |
| `type` | | `networkLoss`: charging goes on. `powerLoss`: transactions are cut off and reported afterwards. `reboot`: transactions are stopped first |
| `share` | `1` | Part of the chargers, picked at random: `0.2` is 20% |
| `for` | `5s` | How long they are away |
| `spread` | | Lets them come back spread over this time. Without it they all come back at once |

The report has a line per event with the time from connecting until the charger is back in use: after a `networkLoss` that is the connection, otherwise the accepted `BootNotification`. Requests and sessions that the event itself cut off do not count as errors, but a charger that does not come back does. `thresholds.recovery` is the time in milliseconds in which every charger has to be back.

The CSMS notices the outage at once, because the connection is closed. It does not see a connection that stays open without an answer, as can happen with a real power loss.

### Many chargers, or a small computer

The package also contains the load test as a program in Rust. It runs the same JSON file with far less memory: 100,000 chargers took 290 MB on a laptop, and 1,000 chargers 3 MB. You do not need Rust for it.

```bash
npx ev-charging-simulator load load-test.json
```

```typescript
const report = await loadTest('./load-test.json', { engine: 'native' });
```

| | `node` | `native` |
|---|---|---|
| Default for | `loadTest()` | the command line |
| Your own `scenario`, `tls`, `security` and `meter` | yes | no |
| Checks the CSMS against OCPP 1.6 | yes | no |
| Requests from the CSMS, such as `RemoteStartTransaction` | carried out | refused |
| `localAddresses`, needed above about 10,000 chargers | no | yes |

It is there for Windows and Linux (x64), macOS, and Raspberry Pi (32 and 64-bit). [More about its limits and network settings](https://github.com/Larsperceus/ev-charging-simulator/blob/main/native/README.md).

---

## Framework integration

### Playwright

Use a [fixture](https://playwright.dev/docs/test-fixtures) so each test gets a fresh charger that is automatically shut down.

```typescript
// fixtures.ts
import { test as base } from '@playwright/test';
import { Charger } from 'ev-charging-simulator';

type Fixtures = {
  charger: Charger;
};

export const test = base.extend<Fixtures>({
  charger: async ({}, use) => {
    const charger = new Charger({
      evseId: `TEST-${Date.now()}`,
      csmsUrl: process.env.CSMS_URL ?? 'ws://localhost:9000/ocpp1.6',
    });
    await charger.connect();
    await use(charger);
    await charger.shutdown();
  },
});

export { expect } from '@playwright/test';
```

```typescript
// charging.spec.ts
import { test, expect } from './fixtures';
import { ConnectorState } from 'ev-charging-simulator';

test('CSMS shows charger as available after boot', async ({ page, charger }) => {
  await page.goto('/dashboard');
  await expect(page.getByTestId(`charger-${charger.evseId}`)).toHaveText('Available');
});

test('CSMS shows active transaction', async ({ page, charger }) => {
  const result = await charger.localStart(1, 'RFID-001');
  expect(result.ok).toBe(true);

  await page.goto('/dashboard');
  await expect(page.getByTestId(`charger-${charger.evseId}`)).toHaveText('Charging');
});
```

#### Several chargers

`withChargers()` turns every charger into a fixture with its own name. A test asks for the ones it needs; only those connect, and they are shut down afterwards, also when the test fails.

```typescript
// fixtures.ts
import { test as base } from '@playwright/test';
import { withChargers } from 'ev-charging-simulator/playwright';

export const test = withChargers(base, {
  left: 'EV-001',
  right: { evseId: 'EV-002', connectors: 2 },
}, { csmsUrl: process.env.CSMS_URL });
```

```typescript
test('only the left charger is charging', async ({ page, left, right }) => {
  await left.localStart();
  await right.charge({ connectorId: 2, minutes: 30 });
  // ...
});
```

When a test fails, the report contains the OCPP traffic of each charger as an attachment, with times and without passwords. Change this with `attachTraffic: 'always'` or `'never'`. Outside Playwright, `charger.transcript()` gives the same text.

Pass `strict: true` to fail a test when [the CSMS breaks the rules of OCPP](#checking-the-csms-against-ocpp-16).

The names are typed, so your editor completes them and a typo does not compile. Do not use the name of an existing fixture, such as `page`.

Playwright runs test files in parallel, and two chargers with the same id push each other off the CSMS. Give every worker its own ids:

```typescript
withChargers(base, ({ parallelIndex }) => ({
  left: `W${parallelIndex}-LEFT`,
  right: `W${parallelIndex}-RIGHT`,
}))
```

For a group without names, use `poolFixture()` with a number, a list or a config file:

```typescript
import { poolFixture, type ChargerPool } from 'ev-charging-simulator';

export const test = base.extend<{ fleet: ChargerPool }>({ fleet: poolFixture(10) });
// async ({ fleet }) => { await fleet.each(c => c.localStart()); }
```

Pass `connect: false` to connect in the test itself. In a project without `"type": "module"`, Node.js 20.19+ or 22.12+ is required. For Vitest, `chargerFixtures()` gives the same fixtures: `test.extend<{ left: Charger }>(chargerFixtures({ left: 'EV-001' }))`.

---

### Vitest

```typescript
// charger.test.ts
import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import { Charger, ConnectorState } from 'ev-charging-simulator';

describe('charging flow', () => {
  let charger: Charger;

  beforeEach(async () => {
    charger = new Charger({
      evseId: 'TEST-001',
      csmsUrl: 'ws://localhost:9000/ocpp1.6',
    });
    await charger.connect();
  });

  afterEach(async () => {
    await charger.shutdown();
  });

  it('starts in Available state', () => {
    expect(charger.getState()).toBe(ConnectorState.Available);
  });

  it('transitions to Charging after localStart', async () => {
    const result = await charger.localStart(1, 'RFID-001');
    expect(result.ok).toBe(true);
    expect(charger.getState()).toBe(ConnectorState.Charging);
  });

  it('returns to Available after stopConnector', async () => {
    await charger.localStart(1, 'RFID-001');
    const result = await charger.stopConnector(1);
    expect(result.ok).toBe(true);
    expect(charger.getState()).toBe(ConnectorState.Available);
  });
});
```

For shared setup across a suite, use `beforeAll` / `afterAll` — but note that state from one test will carry over to the next.

```typescript
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { Charger } from 'ev-charging-simulator';

describe('long-running suite', () => {
  let charger: Charger;

  beforeAll(async () => {
    charger = new Charger({ evseId: 'SHARED-001' });
    await charger.connect();
  });

  afterAll(async () => {
    await charger.shutdown();
  });

  it('...', () => { /* ... */ });
});
```

---

### Jest

```typescript
// charger.test.ts
import { Charger, ConnectorState } from 'ev-charging-simulator';

let charger: Charger;

beforeEach(async () => {
  charger = new Charger({
    evseId: 'TEST-001',
    csmsUrl: 'ws://localhost:9000/ocpp1.6',
  });
  await charger.connect();
});

afterEach(async () => {
  await charger.shutdown();
});

test('transitions to Charging after localStart', async () => {
  const result = await charger.localStart(1, 'RFID-001');
  expect(result.ok).toBe(true);
  expect(charger.getState()).toBe(ConnectorState.Charging);
});
```

If you use Jest with ESM, add the following to `jest.config.js`:

```js
export default {
  extensionsToTreatAsEsm: ['.ts'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { useESM: true }],
  },
};
```

---

### Node.js built-in test runner

```typescript
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Charger, ConnectorState } from 'ev-charging-simulator';

describe('charger', () => {
  let charger: Charger;

  before(async () => {
    charger = new Charger({ evseId: 'TEST-001' });
    await charger.connect();
  });

  after(async () => {
    await charger.shutdown();
  });

  it('starts in Available state', () => {
    assert.equal(charger.getState(), ConnectorState.Available);
  });
});
```

---

## Inspecting OCPP traffic in tests

Subscribe to `trafficBus` before calling connect, then assert on the frames you care about.

```typescript
import { Charger, trafficBus, type TrafficEvent } from 'ev-charging-simulator';

const frames: TrafficEvent[] = [];
trafficBus.on('message', e => frames.push(e));

const charger = new Charger({ evseId: 'TRAFFIC-001' });
await charger.connect();
await charger.localStart();

const startTx = frames.find(f => f.action === 'StartTransaction' && f.dir === 'send');
console.log(startTx?.payload);
// { connectorId: 1, idTag: 'LOCALTAG', meterStart: ..., timestamp: '...' }
```

---

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `CSMS_URL` | `ws://localhost:9000/ocpp1.6` | Default CSMS endpoint when not set in constructor |
| `HOST` | `127.0.0.1` | Address the standalone server listens on. `0.0.0.0` opens it to the network, which is the default in Docker and with `ACE_COMPAT` |
| `PORT` | `3000` | Port of the standalone server |
| `API_SECRET` | _(empty)_ | When set, requests that change something need `Authorization: Bearer <secret>` |
| `CSMS_PASSWORD` | _(empty)_ | Basic Auth password for chargers of the standalone server without their own `auth` |
| `ACE_LOGIN_PASSWORD` | _(empty)_ | Password for the ACE compatibility HTTP API |
| `LOG_OCPP_TRAFFIC` | `false` | Set to `true` to log every OCPP frame to stdout |
| `FIRMWARE_ALLOWED_HOSTS` | _(any)_ | Comma-separated list of allowed firmware update hostnames |
| `FIRMWARE_REQUIRE_CHECKSUM` | `false` | Set to `true` to reject firmware updates without a `checksum` (not part of standard OCPP 1.6) |

---

## License

[MIT](LICENSE). Free to use, change and distribute, also commercially, as long as the copyright and license notice stay included.
