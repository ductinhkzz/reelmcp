# MCP Replay Benchmarks

Every figure below was measured directly by running `pnpm run bench` (`apps/cli/scripts/benchmark.mjs`). No extrapolated numbers.

## Environment

| Component     | Spec               |
| :------------ | :----------------- |
| **Runtime**   | Node.js `v26.13.0` |
| **OS / Arch** | `darwin-arm64`     |
| **CPU**       | Apple M1 Pro       |

## Reproduce

```bash
pnpm run bench
```

---

## 1. Structural JSON Schema AST Diff (Cyclic `#/$defs/TreeNode` Tools)

| MCP Tools |        Latency | Breaking Detected | Non-Breaking |
| --------: | -------------: | ----------------: | -----------: |
|    **50** |      `3.65 ms` |                10 |            0 |
|   **200** |      `4.24 ms` |                40 |            0 |
|   **500** |      `7.68 ms` |               100 |            0 |
| **1,000** | **`13.36 ms`** |               200 |            0 |

---

## 2. `O(1)` Replay Matcher Scaling (`Map<MatchKey, RingQueue>`)

|    Entries | Index Time |     Match Time |              Throughput | Process RSS |
| ---------: | ---------: | -------------: | ----------------------: | ----------: |
|  **1,000** |  `4.01 ms` |      `8.18 ms` |     `122,200 matches/s` |   `97.0 MB` |
|  **5,000** | `14.71 ms` |     `10.19 ms` |     `490,703 matches/s` |  `160.3 MB` |
| **10,000** | `21.82 ms` | **`18.20 ms`** | **`549,493 matches/s`** |  `205.9 MB` |

---

## 3. 3-Layer Secret Redaction & ReDoS Resilience

| Payload                                                            |        Latency | Redacted Matches |
| :----------------------------------------------------------------- | -------------: | ---------------: |
| **100 KB hostile strings** (`Bearer`, `eyJ`, `postgres://`, `sk-`) | **`14.08 ms`** |              392 |

---

## 4. Bounded Streaming `WireFramer` (64-byte Chunks)

| Workload                                         |      Bytes |       Duration |             Throughput |
| :----------------------------------------------- | ---------: | -------------: | ---------------------: |
| **5,000 mixed NDJSON + `Content-Length` frames** | `265.0 KB` | **`22.39 ms`** | **`223,280 frames/s`** |
