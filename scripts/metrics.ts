export interface LatencyStats {
  count: number;
  avg_ms: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  max_ms: number;
  rps: number | null;
}

export class LatencyRecorder {
  private readonly samples: number[] = [];

  public record(durationMs: number): void {
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      this.samples.push(durationMs);
    }
  }

  public async measure<T>(fn: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      this.record(performance.now() - start);
    }
  }

  public summarize(totalWindowMs?: number): LatencyStats {
    if (this.samples.length === 0) {
      return {
        count: 0,
        avg_ms: 0,
        p50_ms: 0,
        p95_ms: 0,
        p99_ms: 0,
        max_ms: 0,
        rps: null,
      };
    }

    const sorted = [...this.samples].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    const pick = (p: number) => {
      const idx = Math.min(
        sorted.length - 1,
        Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
      );
      return Number(sorted[idx].toFixed(2));
    };

    return {
      count: sorted.length,
      avg_ms: Number((sum / sorted.length).toFixed(2)),
      p50_ms: pick(50),
      p95_ms: pick(95),
      p99_ms: pick(99),
      max_ms: Number(sorted[sorted.length - 1].toFixed(2)),
      rps:
        totalWindowMs && totalWindowMs > 0
          ? Number(((sorted.length / totalWindowMs) * 1000).toFixed(2))
          : null,
    };
  }
}
