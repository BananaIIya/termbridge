| metric | typescript | rust | rust vs typescript |
|---|---|---|---|
| cold_start_ms | 105.3 | 14.1 | 7.5× better |
| warm_start_ms | 86.797 (p95 87.194) | 7.214 (p95 8.453) | 12.0× better |
| idle_daemon_rss_mb | 82.6 | 5.4 | 15.3× better |
| ping_ms | 0.279 (p95 0.315) | 0.02 (p95 0.037) | 14.0× better |
| ping_throughput_rps | 3851 | 237021 | 61.5× better |
| create_ms | 94.07 (p95 97.155) | 13.675 (p95 14.808) | 6.9× better |
| send_wait_roundtrip_ms | 2.173 (p95 2.427) | 0.506 (p95 23.751) | 4.3× better |
| run_wait_run_ms | 36.889 (p95 41.062) | 19.83 (p95 21.062) | 1.9× better |
| inspect_ms | 1.172 (p95 1.854) | 0.173 (p95 0.233) | 6.8× better |
| list_ms | 0.334 (p95 0.393) | 0.078 (p95 0.096) | 4.3× better |
| daemon_rss_10_terminals_mb | 116.4 | 9.4 | 12.4× better |
| worker_rss_avg_mb | 77.7 | 5.9 | 13.2× better |
| idle_cpu_10s_daemon_ms | 70 | 10 | 7.0× better |
| idle_cpu_10s_workers_ms | 170 | 0 | — |
| output_20mib_cpu_daemon_plus_worker_s | 1.05 | 0.63 | 1.7× better |
| output_20mib_unattached_s | 0.78 | 0.63 | 1.2× better |
| output_20mib_attached_stream_mb | 20.4 | 20.4 | 1.0× better |
| output_20mib_attached_gaps | 0 | 0 | — |
| output_20mib_attached_s | 0.8 | 0.66 | 1.2× better |
| read_64kib_page_ms | 1.226 (p95 1.634) | 0.255 (p95 0.31) | 4.8× better |
| search_live_ms | 6.093 (p95 8.268) | 4.446 (p95 5.166) | 1.4× better |
| history_search_20mib_ms | 6.405 (p95 10.649) | 4.299 (p95 4.458) | 1.5× better |
| diagnostics_ms | 5.238 (p95 5.544) | 1.958 (p95 2.301) | 2.7× better |
| parallel_create_20_s | 0.562 | 0.081 | 6.9× better |
| parallel_run_20_s | 0.296 | 0.031 | 9.5× better |
| daemon_rss_30_terminals_mb | 129 | 13.4 | 9.6× better |
| restart_readopt_30_s | 0.238 | 0.052 | 4.6× better |
