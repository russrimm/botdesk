import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  initTelemetry,
  isTelemetryEnabled,
  shutdownTelemetry,
  withSpan,
  type TelemetryLoader,
} from './index';

afterEach(async () => {
  await shutdownTelemetry();
});

describe('telemetry', () => {
  it('is a no-op without a connection string and never imports the packages', async () => {
    const loader: TelemetryLoader = {
      azureMonitor: vi.fn(async () => {
        throw new Error('must not be called');
      }),
      otelApi: vi.fn(),
    };
    const status = await initTelemetry({ env: {}, loader });
    expect(status.enabled).toBe(false);
    expect(loader.azureMonitor).not.toHaveBeenCalled();
    expect(isTelemetryEnabled()).toBe(false);
    await expect(withSpan('x', () => 42)).resolves.toBe(42);
  });

  it('starts Azure Monitor with the connection string and records spans', async () => {
    const useAzureMonitor = vi.fn();
    const ended: string[] = [];
    const attributes: Record<string, unknown>[] = [];
    const loader: TelemetryLoader = {
      azureMonitor: async () => ({ useAzureMonitor }),
      otelApi: async () => ({
        trace: {
          getTracer: () => ({
            startActiveSpan: (_name, options, fn) => {
              attributes.push(options.attributes ?? {});
              return fn({
                setAttribute: () => undefined,
                recordException: () => undefined,
                setStatus: (s) => ended.push(`status:${s.code}`),
                end: () => ended.push('end'),
              });
            },
          }),
        },
      }),
    };
    const connectionString = 'InstrumentationKey=00000000-0000-0000-0000-000000000000';
    const status = await initTelemetry({
      env: { APPLICATIONINSIGHTS_CONNECTION_STRING: connectionString },
      loader,
    });
    expect(status).toEqual({ enabled: true });
    expect(useAzureMonitor).toHaveBeenCalledWith({
      azureMonitorExporterOptions: { connectionString },
    });
    expect(isTelemetryEnabled()).toBe(true);

    await expect(withSpan('routine.run', () => 'ok', { routine: 'r1' })).resolves.toBe('ok');
    expect(attributes).toEqual([{ routine: 'r1' }]);
    await expect(
      withSpan('boom', () => {
        throw new Error('bad');
      }),
    ).rejects.toThrow('bad');
    expect(ended).toEqual(['end', 'status:2', 'end']);
  });

  it('degrades to a no-op with a reason when the package is not installed', async () => {
    const warn = vi.fn();
    const loader: TelemetryLoader = {
      azureMonitor: async () => {
        throw new Error("Cannot find package '@azure/monitor-opentelemetry'");
      },
      otelApi: async () => {
        throw new Error('unused');
      },
    };
    const status = await initTelemetry({
      env: { APPLICATIONINSIGHTS_CONNECTION_STRING: 'InstrumentationKey=x' },
      loader,
      log: { warn },
    });
    expect(status.enabled).toBe(false);
    expect(status.reason).toMatch(/could not be started/);
    expect(warn).toHaveBeenCalledOnce();
    await expect(withSpan('still-works', () => 1)).resolves.toBe(1);
  });
});
