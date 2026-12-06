# ADR 0001: Trace id in structured logs, no OpenTelemetry exporter for now

- Status: accepted
- Date: 2026-12-06
- Issue: #150

## Context

The service originates a W3C `traceparent` compatible `trace_id` at the HTTP boundary (`packages/api/src/server/observability/trace-context.ts`), or generates one when it is missing or malformed. The id travels from the request to the operation, the job and the webhook delivery, and it is written on every structured log line of each hop. Request latency is aggregated per route pattern in an in-memory `MetricsRegistry` (`observability/metrics.ts`).

Earlier planning notes said a later milestone would add OpenTelemetry exporters on top of this seam, and that milestone was marked done. No OpenTelemetry SDK, exporter or span exists in the code (#150), so an operator who opens a tracing backend finds nothing, and the in-memory metrics are lost when the process restarts.

The platform that runs the service on staging collects logs in Loki and metrics in Prometheus. It runs no tracing backend that could receive spans.

## Decision

The service keeps the trace id in structured logs as its only cross-hop correlation mechanism, and does not ship an OpenTelemetry SDK or exporter. Following one publication across hops means filtering the logs by `trace_id`.

We will add OpenTelemetry when the platform runs a tracing backend that the service can export to. At that point the exporter adopts the existing `trace_id` as the span's trace id, so there is still one id per request.

## Consequences

- No claim of distributed tracing: the documentation describes log correlation only (`docs/ARCHITECTURE.md`, section Observabilidade).
- Latency per route stays in process memory and resets on restart. Exporting it is a separate decision, tied to the same platform work.
- The service carries no OpenTelemetry dependencies, which keeps the image and its advisory surface smaller.
