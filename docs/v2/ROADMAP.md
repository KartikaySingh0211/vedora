# Vedora V2 master roadmap

At every owner-approved goal completion, update this roadmap, the [progress record](PROGRESS.md) and the [plan index](plans/README.md) together. Link the verified integration commit and CI evidence before advancing.

### Improvement 1 — Fault-tolerant architecture

- **1.1** — Reliable job lifecycle and state management. **COMPLETE** · [Plan and findings](plans/goal-1.1.md#finding-register) · [Integration evidence](PROGRESS.md#goal-11-completion)
- **1.2** — Retry strategies and dead-letter queue. **COMPLETE** · [Plan and findings](plans/goal-1.2.md#evidence-and-finding-register) · [Integration evidence](PROGRESS.md#goal-12-completion)
- **1.3** — Crash recovery, idempotency, and data consistency. **IN PROGRESS** · [Approved plan](plans/goal-1.3.md) · [Phase A integrated](PROGRESS.md#goal-13-phase-a) · [Phase B integrated](PROGRESS.md#goal-13-phase-b) · [Phase C integrated](PROGRESS.md#goal-13-phase-c) · [Phase D verification](PROGRESS.md#goal-13-phase-d)
- **1.4** — Resource management and graceful shutdown. **PENDING**

### Improvement 2 — Observability

- **2.1** — Structured logging and correlation IDs. **PENDING**
- **2.2** — Prometheus metrics and instrumentation. **PENDING**
- **2.3** — OpenTelemetry distributed tracing. **PENDING**
- **2.4** — Grafana dashboards, alerting, and service-level objectives. **PENDING**

### Improvement 3 — Horizontal scalability

- **3.1** — Stateless API architecture and load balancing. **PENDING**
- **3.2** — Independent distributed transcoding workers. **PENDING**
- **3.3** — Workload distribution, backpressure, and concurrency. **PENDING**
- **3.4** — Dynamic worker scaling and capacity management. **PENDING**

### Improvement 4 — Testing and performance engineering

- **4.1** — Integration and end-to-end testing infrastructure. **PENDING**
- **4.2** — Load, stress, and soak testing. **PENDING**
- **4.3** — Fault injection and resilience testing. **PENDING**
- **4.4** — Performance optimization, benchmarking, and engineering reports. **PENDING**
