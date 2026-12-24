# ocpp-load

The load test of [ev-charging-simulator](../README.md#load-testing) as a small Rust program, for tests that are too large for Node or that run on a small computer such as a Raspberry Pi. It reads the same JSON file and gives the same report.

Only use it on a test environment that is meant for this, with charger ids and cards that your CSMS knows.

It comes with the npm package, so you do not need Rust:

```bash
npx ev-charging-simulator load load-test.json
```

Or without Node.js, for example on a Raspberry Pi 1 or Zero: download `ocpp-load` for your computer from the [releases](https://github.com/Larsperceus/ev-charging-simulator/releases).

```bash
chmod +x ocpp-load-linux-arm
./ocpp-load-linux-arm load-test.json          # --json for a report to process further
```

It exits with 0 when the test passed, 1 when it did not, and 2 when it could not run.

## Differences with `loadTest()`

- Chargers only run the `session` from the file. There is no `scenario`, and requests from the CSMS such as RemoteStartTransaction are refused.
- It does not check the CSMS against OCPP 1.6, so `thresholds.violations` is not possible.
- Client certificates (`tls`) and `meter` settings are not supported. Settings it does not know are an error.
- `localAddresses` is only available here.

## Many chargers

| 10,000 chargers for 100 s, on Windows | Node | Rust |
|---|---|---|
| Memory | 547 MB | 41 MB |
| Processor time | 24 s | 13 s |

100,000 chargers took 290 MB of memory and about a third of a processor core on Linux (WSL on a 13th generation i7), at 19,000 requests per second against the mock CSMS on the same computer. The operating system needs memory for the connections as well: count on another 1 GB or more. This has not been measured on a Raspberry Pi.

**Processor cores.** It uses as few as the test seems to need, because the same work costs up to twice as much when it is spread over many. If the report warns that the computer was too busy, try more with `--threads=4`.

**Network ports.** One IP address has about 28,000 ports on Linux and 16,000 on Windows for one CSMS address, and finding a free one gets slow well before that. Use one address per 10,000 chargers. The addresses have to exist on this computer:

```bash
sudo ip addr add 192.168.1.201/24 dev eth0
```
```json
{ "localAddresses": ["192.168.1.200", "192.168.1.201"] }
```

Behind a router that translates addresses (NAT), the router needs a port for every charger too, and will usually run out first. Put the computer in the same network as the CSMS.

**Open files.** Every charger is an open file. If the limit is too low, the program says so.

## Building it

With Rust and a C compiler: `npm run build:native` in the root of the repository, which puts the program where the npm package looks for it. Without `wss://`, no C compiler is needed: `cargo build --release --no-default-features`.

The program for `linux-arm` works on every Raspberry Pi with a 32-bit system, and the one for `linux-arm64` on those with a 64-bit system. Both work on any distribution.

## Trying it without a CSMS

```bash
cargo run --release --example mock_csms -- 127.0.0.1:9000 20   # answers after 20 ms
```
