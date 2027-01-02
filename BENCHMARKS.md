# ReelMCP Benchmarks

Measured with `pnpm run bench:check` on **Node v26.13.0 (`darwin-arm64`)**.

## Latest Results (`--assert-budgets` enforced in CI)

| Suite                             | Workload                                           |                      Measured                      |                       Throughput / Size                       |          CI Budget          |
| :-------------------------------- | :------------------------------------------------- | :------------------------------------------------: | :-----------------------------------------------------------: | :-------------------------: |
| **1. Schema Diff**                | 1,000 cyclic `$ref` MCP tools                      |                   **`14.70 ms`**                   |                      200 breaking caught                      |         `< 120 ms`          |
| **2. Replay Matcher**             | 10,000 entries (isolated subprocess)               |     index **`3.69 ms`** / match **`12.87 ms`**     | **`777,255 matches/s`** · **`34.0 MB` heap** (`163.1 MB` RSS) | `< 150 ms` / `< 180 MB` RSS |
| **3. Hostile ReDoS**              | 100 KB hostile `Bearer`/`jwt`/`postgres`/`sk-`     |                   **`7.58 ms`**                    |         **`2` matches** _(self-re-redaction fixed!)_          |         `< 120 ms`          |
| **4. WireFramer**                 | 5,000 mixed NDJSON + `Content-Length` (64B chunks) |                   **`8.59 ms`**                    |              **`581,925 frames/s`** (`265.0 KB`)              |         `< 180 ms`          |
| **5. Streaming Recorder & Store** | 5,000 progress notifications + 100 reqs            | record **`8.36 ms`** / pretty write **`27.58 ms`** |               single-pass `canonicalJsonPretty`               |         `< 200 ms`          |
| **6. CLI Studio Bundle**          | Built JS asset (`apps/cli/dist/studio-ui`)         |                **`240.04 KB` raw**                 |             **`73.96 KB` gzip** · **`zodRefs=0`**             |        `<= 80 KB` gz        |

## Red/Blue Team Optimization Deltas (v0.1.0 Initial → Hardened ReelMCP)

| Metric                                        |                Before                |                  After                   |                Delta                |
| :-------------------------------------------- | :----------------------------------: | :--------------------------------------: | :---------------------------------: |
| `WireFramer` (5,000 mixed frames, 64B chunks) |        `22.39 ms` (`223k/s`)         |         **`8.59 ms` (`582k/s`)**         | **2.6× faster** (`O(N^2)` → `O(N)`) |
| `ReplayMatcher` index (10,000 entries)        |              `21.82 ms`              |              **`3.69 ms`**               |           **5.9× faster**           |
| `ReplayMatcher` match (10,000 entries)        |        `18.20 ms` (`549k/s`)         |        **`12.87 ms` (`777k/s`)**         |        **+41.5% throughput**        |
| 100 KB hostile redaction                      |    `14.08 ms` (`392` matches bug)    |    **`7.58 ms` (`2` exact matches)**     |  **1.9× faster + bug eliminated**   |
| CLI Studio JS bundle (gzipped)                | `338.5 KB` (`102 KB` gz, Zod leaked) | **`240.04 KB` (`73.96 KB` gz, `0` Zod)** |     **-29.1% raw / -27.5% gz**      |
| 10k `ReplayMatcher` process RSS               |       `205.9 MB` (cumulative)        |   **`163.1 MB` RSS (`34.0 MB` heap)**    |    **Isolated & `-42.8 MB` RSS**    |
| `SchemaDiff` (1,000 cyclic `$ref` tools)      |              `25.09 ms`              |              **`14.70 ms`**              | **1.7× faster** (`JSON.stringify`)  |

> Run locally anytime: `pnpm run bench:check` (rebuilds and verifies every budget above).
