# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.0] - Unreleased

### Added
- `events` in a load test: network loss, power loss or a reboot of part of the chargers, with the time they need to come back in the report and `thresholds.recovery`. Works with both engines.
- Local authorization list: `SendLocalList` and `GetLocalListVersion`, for starting offline and with `LocalPreAuthorize`. The charger reports `LocalListConflict` when the CSMS contradicts its own list, and `getLocalList()` shows it. Available for the brands `generic` and `alfen`.
- The security extension of OCPP 1.6 (edition 4), turned on with `security`: renewing the certificate of the charger, managing root certificates, changing `SecurityProfile`, security events, `SignedUpdateFirmware`, `GetLog` and `ExtendedTriggerMessage`. Off by default.
- `charger.simulate.failNext()`: lets a firmware download, signature check, installation or log upload fail.
- `charger.simulate.reboot()`: the charger restarts by itself and stops its transactions with reason `Reboot`.
- `fixedCable: true`: a charger with its own cable, which answers `UnlockConnector` with `NotSupported`.
- `simulate.powerLoss({ backupPower: true })`: the charger stops its transactions before it goes down.
- Tests for the test cases for charge points that the Open Charge Alliance publishes for OCPP 1.6 (OCTT, 2026-02).
- `transferFiles: true`: the charger really downloads firmware, checks its signature, and uploads diagnostics and logs, over HTTP(S). Off by default.
- `StopTransaction` contains the samples of the transaction (`transactionData`) when the CSMS sets `StopTxnSampledData` or `StopTxnAlignedData`. Both are empty by default.
- `stopConnector(connectorId, idTag)`: stopping with another card, which only works when both cards have the same `parentIdTag`.
- Reservations for a group of cards (`parentIdTag`).
- Reservations for connector 0: any connector, as long as one stays free for the card.
- All 22 measurands of OCPP 1.6, with `power.factor` and `power.frequency` for reactive power and `Frequency`.
- `simulate.evExports(kw)`: the car feeds energy back to the grid (V2G). Also `POST /control/simulate/ev-export`.
- `simulate.failNext('reset')` and `failNext('unlock')`. A reset is tried again up to `ResetRetries` times and then reported as `ResetFailure`; unlocking answers `UnlockFailed`.
- `UnlockConnectorOnEVSideDisconnect` has an effect: with `false` the connector stays `Finishing` until `stopConnector()` or `UnlockConnector` frees the cable.
- `MaxEnergyOnInvalidId` and `MinimumStatusDuration`.
- Configuration keys `MessageTimeout`, `StopTransactionMaxMeterValues`, `SupportedFileTransferProtocols`, `ConnectorPhaseRotation`, `AuthorizationCacheEnabled`, `ReserveConnectorZeroSupported`, `ConnectorSwitch3to1PhaseSupported`, `LightIntensity`, `BlinkRepeat` (the last two can only be read and set), and the maximum length of lists.

### Changed
These follow OCPP 1.6, OCPP-J and their errata more closely, and may change the outcome of an existing test:
- After losing only the connection, the charger does not send `BootNotification` again and reports only the statuses that changed. The native engine of the load test does the same.
- The charger sends one request at a time, and waits `MessageTimeout` (15 seconds) for an answer.
- A `StartTransaction` that the CSMS cannot process no longer ends the start: the charger charges on and sends it again, and uses `transactionId` -1 when that does not help. `localStart()` then gives a negative id instead of throwing.
- Invalid requests get the error code that fits, such as `ProtocolError` for a missing field and `PropertyConstraintViolation` for a wrong value, instead of always `FormationViolation`. `SetChargingProfile` for an unknown connector gets `PropertyConstraintViolation`.
- `AuthorizationKey` is the hexadecimal form of a password of 16 to 20 bytes. Plain text is rejected.
- `charge()` ends the session now and starts it `minutes` ago, instead of ending it in the future, which a CSMS such as SteVe refuses. After `setClock()` it still starts at that time.
- `RemoteStartTransaction` is accepted before the charger authorizes the card, instead of rejected when the CSMS refuses it. With `LocalPreAuthorize` a card that the charger knows is not authorized again.
- The answer to a request goes out before the messages that follow from it, such as a `StatusNotification`.
- A car that is unplugged during a transaction is reported as `Finishing` right away, no longer as `SuspendedEV` first.
- A reset no longer reports all connectors as `Unavailable` first.
- The charger restarts after a firmware update, unless the brand profile says otherwise.
- `ReserveNow` is answered with `Rejected` by a brand without reservations, instead of an error.
- With a reservation for connector 0, the last free connector is reported as `Reserved`.
- `TriggerMessage` for a `BootNotification` is rejected once the charger is accepted.
- After a refused card (`DeAuthorized`) the cable of a plugged-in car stays locked until that card or one of its group is presented.
- While new firmware waits for a transaction to end, the other connectors are `Unavailable`.
- `GetCompositeSchedule` leaves out `startSchedule`, as `scheduleStart` already says it.
- `UpdateFirmware` accepts `http`, `ftp` and `ftps`, and an older version. Only the Alfen NG9xx profile still refuses to go back. A charger that restarts after an update now does so before it reports `Installed`, and an update waits for running transactions before it installs.
- `GetDiagnostics` reports `Uploading` first, and `UploadFailed` only after the last retry and only when `simulate.failNext('logUpload')` asked for it. Before, a request with `retries` always reported a failure first.
- `UnlockConnector` stops the transaction with reason `UnlockCommand`, and answers `NotSupported` for an unknown connector.
- A soft reset stops transactions with reason `SoftReset`, and a hard reset with `HardReset`.
- A charger whose `BootNotification` was rejected does not answer the CSMS any more, and one that is waiting for acceptance sends nothing by itself.
- `MeterValues` that the CSMS cannot process are sent again, as `StartTransaction` and `StopTransaction` were (`TransactionMessageAttempts`). Later transaction messages wait for them.
- A card that the CSMS refused is remembered, and does not start offline even when `AllowOfflineTxForUnknownId` is `true`.
- The charger takes over the time of the CSMS (`currentTime`) at boot and with every heartbeat, when it differs by a second or more. It stops doing so after `setClock()` or `fastForward()`.
- The brands `alfen` and `peblar` have all messages and configuration keys that OCPP 1.6 requires. Before, `peblar` refused `ChangeConfiguration`, `ClearCache`, `DataTransfer` and `UnlockConnector`.
- An unknown action is answered with `NotImplemented` instead of `NotSupported`.

### Fixed
- The identity of the charger is escaped in the URL, and an empty payload may be `null`.
- A request with a message id that is too long or still in use is refused, and an unexpected problem is answered with `InternalError`.
- The standalone server ignored `meter` in `evse-config.json`.
- With discovery on, the server answered every SSDP message instead of only searches, so that two simulators in one network could keep sending each other answers.
- mDNS questions were not answered for a brand profile with capitals in `serviceType` or `instancePrefix`.
- Clock-aligned `MeterValues` were sometimes sent twice for the same time.
- `MeterValues` keep their interval when the connection comes back.
- The CSMS can send a new firmware update as soon as it hears that the previous one failed.
- A transaction that started offline is reported as `Charging` before it is suspended or stopped because of a refused card.
- `ReserveNow` with an existing `reservationId` replaces that reservation. Reservations follow the clock of the charger, and end when the connector becomes faulted or unavailable.
- `UnlockConnector` no longer makes an unavailable connector available, and a connector stays unavailable through a fault.
- `transactionId` 0 and `reservationId` 0 are accepted.
- Configuration keys are recognized regardless of upper and lower case, and `HeartbeatInterval` shows the interval that the CSMS gave at boot.
- `MeterValueSampleInterval` 0 switches the samples off, and a new interval also applies to running transactions.
- Plugging the car in again continues a transaction that stayed open (`StopTransactionOnEVSideDisconnect` is `false`).
- `StatusNotification` says `EV side disconnected` when the car is unplugged during a transaction.
- `getProtocolViolations()` also checks the messages of the security extension.
- The charger recognizes a card it remembers regardless of upper and lower case.
- After a `Reset` the charger no longer tries to connect before its restart is over.

## [1.3.0] - 2026-12-24

### Added
- `withChargers()` in `ev-charging-simulator/playwright`: every charger is a typed Playwright fixture with its own name, as in `async ({ left, right }) => ...`. `chargerFixtures()` does the same for Vitest.
- `npx ev-charging-simulator load load-test.json`: a load test from the command line, and `start` for the server.
- `loadTest(config, { engine: 'native' })`: a program in Rust that comes with the package, for up to 100,000 chargers or a small computer such as a Raspberry Pi.
- `loadTest()`: many chargers at the same time from code or a JSON file, with ramp-up, response times per action, thresholds and a report.
- A config file can be just a list of chargers or evseIds. New properties `keepMessages` and `meter.interval`.
- Matchers for Playwright, Vitest and Jest: `toBeCharging()`, `toHaveStatus()`, `toHaveReceived()` and `toHaveSent()`.
- `getProtocolViolations()`: checks all requests and answers of the CSMS against OCPP 1.6. Fixtures fail the test on a violation with `strict: true`.
- The Playwright report of a failed test contains the OCPP traffic of its chargers. `charger.transcript()` gives it as text, and a `TrafficEvent` of a CALLERROR has its `error`.
- `createPool()`: a group of chargers with typed names (`pool.left`), `each()`, `pick()` and `filter()`. `poolFixture()` makes it a fixture.
- `charger.charge()`: a whole charging session in one call.
- Config files accept `name` and `meter` per charger.
- Smart Charging: `SetChargingProfile`, `ClearChargingProfile` and `GetCompositeSchedule`, and a profile in `RemoteStartTransaction`. Limits affect the power, meter values and status (`SuspendedEVSE` at 0). `getChargingProfiles()` shows what is installed. Available for the brands `generic` and `alfen`.
- `charger.simulate`: power loss, network loss, overheating (fault or derating), every OCPP error code, emergency stop, and the EV pausing, resuming or disconnecting. Also available as `POST /control/simulate/{scenario}`.
- `waitForCall()`, `waitForMessage()`, `waitForStatus()`, `messages()` and `clearMessages()`.
- `onCall()` to reject, delay, ignore or fail CSMS requests, and `sendRaw()` for malformed frames.
- Predictable metering: `meter` options, `setMeterValue()`, `setSoC()`, `setClock()` and `fastForward()`. `MeterValuesSampledData` now determines the measurands sent.
- `plugIn()` and `unplug()`: a car with a battery whose SoC rises while charging, that takes less power when nearly full and suspends at its target. Also `POST /control/plug-in` and `/control/unplug`.
- Three-phase charging (`power.phases`), values per phase, and `simulate.phaseLoss()`.
- Measurands `Power.Offered`, `Current.Offered` and `Temperature`; `simulate.overheating({ rampMs })` lets the temperature climb first.
- `StatusNotification` includes a `timestamp`.
- `auth` for HTTP Basic Auth and `tls` for private CAs and client certificates. The CSMS can change the password with `AuthorizationKey`.
- `POST /control/fast-forward`.
- `requirePlugIn`: a start waits for a car and gives up after `ConnectionTimeOut`.
- `ClockAlignedDataInterval`, `MeterValuesAlignedData`, `AuthorizeRemoteTxRequests`, `LocalPreAuthorize` and `WebSocketPingInterval` now have an effect.
- Power per connector: `power.connectors`, `setConnectorPower()` and `getPower(connectorId)`, and `power.shared` to divide the power of the station over the charging connectors.
- Offline transactions: starts, stops and meter values are queued and delivered in order after a reconnect. Known idTags can start offline (`LocalAuthorizeOffline`, `AllowOfflineTxForUnknownId`), `StopTransaction` is retried (`TransactionMessageAttempts`), and `getQueuedMessages()` shows what is waiting.
- `SuspendedEV`, `SuspendedEVSE` and `Reserved` states; `ChargePointErrorCode` is exported.

### Fixed
- The package can be imported from a project without `"type": "module"`, such as a default Playwright project (Node.js 20.19+ or 22.12+). Before, this failed with `No "exports" main defined`.
- The brand profiles that ship with the package are found when it is installed with npm, and in the Docker image. Before, they were only read from the working directory. A `brand-profiles.json` there still takes precedence.
- A transaction stopped while offline is no longer lost.
- `ClearCache` clears the idTags the charger remembered.
- The station itself (connector 0) is reported on boot, after a reset, on `ChangeAvailability` and on station-wide faults (`simulate.fault(code, { connectorId: 0 })`). Previously it stayed `Unavailable` after a reset. `getState()` no longer depends on which connector changed last.
- `TriggerMessage`: covers the station and all connectors when no `connectorId` is given, sends meter values without a transaction, reports the real firmware and diagnostics status, and answers `NotImplemented` for unknown messages.
- A reserved connector reports `Reserved` instead of `Unavailable`, and `StartTransaction` includes the `reservationId`. `ReserveNow` answers `Faulted` or `Unavailable` when applicable.
- A fault stops the transaction with reason `Other`; `Error` is not a valid OCPP 1.6 reason.
- A transaction whose `StartTransaction` response does not accept the idTag is stopped (`DeAuthorized`), or suspended when `StopTransactionOnInvalidId` is `false`.
- Faulted and unavailable connectors can no longer be started.
- `connect()` and `reconnect()` now wait for the CSMS to accept the `BootNotification`, and reject on connection or boot failure. Previously they resolved immediately.
- `BootNotification` status is respected: the charger is only connected after `Accepted`, and retries after the returned interval on `Pending` or `Rejected`.
- A CSMS error on `StartTransaction` (after a remote start) or `FirmwareStatusNotification` no longer crashes the process. A connector whose `StartTransaction` fails returns to `Available`.
- `ConnectorState` is exported as a runtime value, not only as a type.
- After a reconnect the charger reports the actual state of every connector and resumes meter values for running transactions.
- A transaction cut off by a hard reset is reported with `StopTransaction` (reason `HardReset`) after the restart. Connectors no longer stay `Unavailable` internally after a reset.
- A start on a connector that is already starting or charging is rejected. A remote start without `connectorId` uses a free connector.
- `ChangeAvailability` to `Inoperative` during a transaction answers `Scheduled` and takes effect when the transaction ends.
- `UpdateFirmware` works with a standard OCPP 1.6 payload and gets an empty response, as the spec requires. The Alfen NG9xx upgrade path only applies to Alfen chargers.
- `NumberOfConnectors` matches the configured number of connectors.

### Changed
- **The standalone server only listens on `127.0.0.1` by default.** Set `HOST=0.0.0.0` to reach it from other machines, preferably together with `API_SECRET`. The Docker image and ACE compatibility mode still listen on all interfaces.
- Added the MIT `LICENSE` file; the API documentation wrongly mentioned Apache 2.0.
- Updated dependencies with known vulnerabilities.
- Removed the outdated `bin/charger-service.exe`.
- `FIRMWARE_REQUIRE_CHECKSUM` now defaults to `false`.
- `SupportedFeatureProfiles` only lists implemented profiles; SmartCharging and LocalAuthListManagement (and the SmartCharging configuration keys) are no longer advertised.
- `ChangeConfiguration` answers `NotSupported` for unknown keys, and `Rejected` for values that are not a valid number or boolean.
- `DataTransfer` from the CSMS is answered with `UnknownVendorId` instead of `NotSupported`.

## [1.1.0] - 2026-06-19

### Added
- **OCPP traffic observer**: `trafficBus` EventEmitter (module singleton) emits every sent/received OCPP frame. Subscribe programmatically or connect to the new `/ws/traffic` WebSocket endpoint for real-time inspection. Supports `?evseId=` query parameter to filter to a single charger.
- **`localStart()` / `stopConnector()` on `Charger` facade**: Both methods are now accessible from the public `Charger` class (previously internal to `OcppClient` only).
- **Typed results for `localStart`/`stopConnector`**: Methods now return `LocalStartResult` and `LocalStopResult` discriminated unions instead of `void`/`boolean`. The REST API responds 422 with a `reason` field on failure.
- **Optional API authentication**: Set `API_SECRET` env var to require `Authorization: Bearer <secret>` on all write endpoints (GET/HEAD/OPTIONS and `/docs` are exempt).
- **OpenAPI `/ws/traffic` path**: Traffic WebSocket endpoint documented in the OpenAPI spec with filter parameter.
- **`prepublishOnly` script**: `npm run build && npm test` runs automatically before every publish to prevent stale or broken builds reaching the registry.
- Exported `LocalStartResult` and `LocalStopResult` types from the public package entrypoint.

### Changed
- **Package renamed** to `@larsperceus/ev-charging-simulator` (scoped npm name for verified badge and GitHub Packages dual-publishing).
- **Publishing**: Releases now publish to both npm (with OIDC provenance attestation) and GitHub Packages via OIDC Trusted Publishers — no long-lived secrets required.
- **`index.ts` refactored**: ACE compatibility layer (~500 LOC) extracted to `src/api/routes/aceCompat.routes.ts` with a typed `AceCompatState` / `AceCompatDeps` interface. `index.ts` reduced from ~1 100 to ~340 LOC.
- **`.npmrc`** simplified — removed unknown config keys that triggered deprecation warnings.

### Fixed
- Security: upgraded `vitest` → v4.1.9 and `@vitest/coverage-v8` → v4.1.9, eliminating 5 vulnerabilities (2 moderate, 1 high, 2 critical) in the `esbuild`→`vite`→`vite-node`→`vitest` chain.
- `packImport.test.ts`: test now skips gracefully when `dist/` does not exist locally (CI builds first, so CI still exercises the full import path).

## [1.0.6] - 2024-01-XX

### Added
- Complete GitHub Actions CI/CD pipeline
  - Automated testing on Node 18/20/22
  - Automated npm publishing on GitHub releases
  - Weekly security scanning with Trivy
  - Pre-release quality validation
- Professional documentation suite
  - CONTRIBUTING.md for development workflow
  - DEPLOYMENT.md for CI/CD setup
  - SECURITY.md for security practices
  - Enhanced inline JSDoc comments

### Changed
- Improved error messages in test outputs
- Enhanced logging for connection debugging
- Updated package.json with organization URLs

### Fixed
- Critical bug: Race condition in `sendCall()` when `rawSend()` throws synchronously
- Critical bug: Unhandled promise rejection in message event handler
- Medium bug: Missing error handling in `sendCallResult()` and `sendCallError()`

## [1.0.5] - 2024-01-XX

### Changed
- Removed all hardcoded company-specific data
- Updated default CSMS URL to `ws://localhost:9000/ocpp1.6`
- Updated default charger vendor from `Alfen` to `GenericVendor`
- Updated default charger model from `NG910-60023` to `GenericModel`
- Cleaned README to remove company references

### Security
- Verified no hardcoded credentials in codebase
- Added security scanning to CI/CD pipeline

## [1.0.4] - 2024-01-XX

### Added
- Comprehensive professional README with 500+ lines
  - Detailed feature list with emojis
  - Installation instructions
  - Quick start guides (minimal and full)
  - Core concepts documentation
  - Complete API reference
  - 5 usage examples (single charger, fleet, charging flow, error handling, retry patterns)
  - Configuration guide
  - Troubleshooting section

### Changed
- Enhanced package.json metadata
  - Added comprehensive description
  - Added 13 relevant keywords
  - Added author and repository URLs
  - Added bugs URL
  - Specified Node 18+ requirement

### Removed
- Unused dependencies (validated all are actively used)

## [1.0.3] - 2024-01-XX

### Added
- Enum-based state management system
  - `ConnectorState` enum with standardized states
  - `ChargePointErrorCode` enum with OCPP error codes
  - Type-safe state transitions

### Changed
- **BREAKING**: `connect()` is now async
  - Waits for boot notification before resolving
  - Returns `Promise<void>` instead of returning `this`
  - Prevents race conditions with state initialization

- **BREAKING**: `disconnect()` is now async
  - Properly cleans up WebSocket connection
  - Returns `Promise<void>`

### Fixed
- Async/await patterns to prevent race conditions
- Connection lifecycle management
- State synchronization during reconnection

## [1.0.2] - 2024-01-XX

### Added
- Core OCPP 1.6 protocol implementation
  - WebSocket connection management
  - Boot Notification flow
  - Heartbeat mechanism
  - Status Notification updates
  - Remote Start/Stop Transaction
  - Auto-reconnection with exponential backoff

### Changed
- Refined error handling in message processing
- Improved connection state management

## [1.0.1] - 2024-01-XX

### Fixed
- TypeScript compilation errors
- Test file enum imports
- Mock function signatures

## [1.0.0] - 2024-01-XX

### Added
- Initial release of `ev-charging-simulator`
- Core `Charger` class with public API
- Configuration loading from JSON files
- Test suite with 97 tests (100% passing)
- Full TypeScript support with strict mode
- Support for multiple connectors per charger
- Configurable boot parameters (vendor, model, firmware)
- Fleet initialization with `createChargers()` and `loadChargersFromConfig()`
- Comprehensive type definitions exported

## Unreleased

### Planned
- Support for OCPP 2.0.1
- Multiple CSMS endpoints in fleet mode
- Performance optimization for large charger fleets (1000+)
- Metrics export (Prometheus format)
- Dashboard for simulated charger status
- REST API gateway for OCPP operations

---

## Release Guidelines

### Version Bumping

- **MAJOR** (x.0.0): Breaking API changes
- **MINOR** (0.x.0): New features, backward compatible
- **PATCH** (0.0.x): Bug fixes, no API changes

### Pre-Release Versions

- Alpha: `v1.0.0-alpha.1` (internal testing)
- Beta: `v1.0.0-beta.1` (external testing)
- Release Candidate: `v1.0.0-rc.1` (final validation)

### Commit Message Format

```
feat: add async lifecycle methods
fix: handle connection race condition
docs: improve README examples
refactor: simplify message handling
test: add coverage for error scenarios
chore: update dependencies
```

### Release Process

1. Update version in `package.json`
2. Update this CHANGELOG.md with changes
3. Create commit: `git commit -m "chore: release v1.0.6"`
4. Tag release: `git tag v1.0.6`
5. Create GitHub Release with tag and changelog excerpt
6. GitHub Actions automatically publishes to npm

---

## How to Read This Changelog

- **Added** - new features
- **Changed** - changes in existing functionality
- **Deprecated** - soon-to-be removed features
- **Removed** - removed features
- **Fixed** - bug fixes
- **Security** - security fixes and improvements

---

**For more details, see:**
- [Contributing Guide](CONTRIBUTING.md)
- [Deployment Guide](DEPLOYMENT.md)
- [Security Policy](SECURITY.md)
