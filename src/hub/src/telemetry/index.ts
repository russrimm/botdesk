/**
 * Optional Azure Monitor / Application Insights telemetry.
 *
 * `initTelemetry()` is a no-op unless `APPLICATIONINSIGHTS_CONNECTION_STRING` is set. When it is set, the
 * `@azure/monitor-opentelemetry` package is imported lazily (it is an optional dependency of the hub) and
 * `useAzureMonitor({ azureMonitorExporterOptions: { connectionString } })` is called, as documented on Microsoft Learn.
 * Learn also recommends calling `useAzureMonitor` BEFORE other libraries load (ESM apps: `node --import
 * @azure/monitor-opentelemetry/loader`). The hub is one esbuild ESM bundle, so `node:http` is loaded before this runs; the
 * hub image therefore starts Node with that `--import` flag (src/hub/Dockerfile), which is what lets the HTTP server and
 * outgoing calls show up as requests and dependencies. Without it only metrics and the spans created with `withSpan` are
 * exported (verified: no request telemetry). The role name comes from `OTEL_SERVICE_NAME` (the image sets `botdesk-hub`).
 * Do not initialize another OpenTelemetry distro (for example `@microsoft/opentelemetry`) in the same process.
 *
 * The packages are imported through a variable specifier so TypeScript, Vite and esbuild do not require them at build time.
 */
import { errorMessage } from '../ports/features/util';

export const AZURE_MONITOR_PACKAGE = '@azure/monitor-opentelemetry';
export const OTEL_API_PACKAGE = '@opentelemetry/api';

export type SpanAttributes = Record<string, string | number | boolean>;

export interface SpanLike {
  setAttribute(key: string, value: string | number | boolean): void;
}

interface OtelSpan extends SpanLike {
  recordException(error: unknown): void;
  setStatus(status: { code: number; message?: string }): void;
  end(): void;
}

interface OtelTracer {
  startActiveSpan<T>(
    name: string,
    options: { attributes?: SpanAttributes },
    fn: (span: OtelSpan) => T,
  ): T;
}

interface AzureMonitorModule {
  useAzureMonitor(options?: unknown): void;
  shutdownAzureMonitor?: () => Promise<void>;
}

interface OtelApiModule {
  trace: { getTracer(name: string): OtelTracer };
}

export interface TelemetryLoader {
  azureMonitor(): Promise<AzureMonitorModule>;
  otelApi(): Promise<OtelApiModule>;
}

const importOptional = async <T>(specifier: string): Promise<T> =>
  (await import(/* @vite-ignore */ specifier)) as T;

const defaultLoader: TelemetryLoader = {
  azureMonitor: () => importOptional<AzureMonitorModule>(AZURE_MONITOR_PACKAGE),
  otelApi: () => importOptional<OtelApiModule>(OTEL_API_PACKAGE),
};

export interface TelemetryStatus {
  enabled: boolean;
  /** Why telemetry is off (not configured, package missing, init failed). */
  reason?: string;
}

let tracer: OtelTracer | undefined;
let enabled = false;
let shutdownHook: (() => Promise<void>) | undefined;

export async function initTelemetry(
  options: {
    env?: Record<string, string | undefined>;
    loader?: TelemetryLoader;
    log?: { warn(message: string): void };
  } = {},
): Promise<TelemetryStatus> {
  const env = options.env ?? process.env;
  const connectionString = env['APPLICATIONINSIGHTS_CONNECTION_STRING']?.trim();
  if (!connectionString)
    return { enabled: false, reason: 'APPLICATIONINSIGHTS_CONNECTION_STRING is not set' };
  if (enabled) return { enabled: true };
  const loader = options.loader ?? defaultLoader;
  try {
    const monitor = await loader.azureMonitor();
    monitor.useAzureMonitor({ azureMonitorExporterOptions: { connectionString } });
    shutdownHook = monitor.shutdownAzureMonitor?.bind(monitor);
  } catch (err) {
    const reason = `Azure Monitor OpenTelemetry could not be started: ${errorMessage(err, 160)}`;
    options.log?.warn(reason);
    return { enabled: false, reason };
  }
  enabled = true;
  try {
    tracer = (await loader.otelApi()).trace.getTracer('botdesk-hub');
  } catch {
    // Telemetry still exports; spans from `withSpan` just fall back to plain calls.
  }
  return { enabled: true };
}

/** Flush and stop exporters (called on hub shutdown). Safe to call when telemetry is off. */
export async function shutdownTelemetry(): Promise<void> {
  const hook = shutdownHook;
  tracer = undefined;
  enabled = false;
  shutdownHook = undefined;
  await hook?.().catch(() => undefined);
}

const NOOP_SPAN: SpanLike = { setAttribute: () => undefined };

/** Run `fn` inside a span when telemetry is on; otherwise just run it. Never include secrets in names or attributes. */
export function withSpan<T>(
  name: string,
  fn: (span: SpanLike) => Promise<T> | T,
  attributes?: SpanAttributes,
): Promise<T> {
  const active = tracer;
  if (!active) return Promise.resolve().then(() => fn(NOOP_SPAN));
  return active.startActiveSpan(name, { ...(attributes ? { attributes } : {}) }, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: 2, message: errorMessage(err, 120) });
      throw err;
    } finally {
      span.end();
    }
  });
}

export const isTelemetryEnabled = (): boolean => enabled;
