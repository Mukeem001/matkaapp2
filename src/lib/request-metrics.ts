import type { NextFunction, Request, Response } from "express";

type RecentRequest = {
  timestamp: string;
  method: string;
  route: string;
  statusCode: number;
  durationMs: number;
};

type RouteAggregate = {
  count: number;
  errorCount: number;
  durations: number[];
  lastAt: string | null;
};

const startedAt = Date.now();
const recentRequests: RecentRequest[] = [];
const routeAggregates = new Map<string, RouteAggregate>();
const statusCounts = new Map<number, number>();
let activeRequests = 0;
let totalRequests = 0;

function percentile(values: number[], percentileValue: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((percentileValue / 100) * sorted.length) - 1);
  return sorted[index];
}

function normalizeFallbackPath(req: Request): string {
  return req.path
    .replace(/\/\d+(?=\/|$)/g, "/:id")
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,36}(?=\/|$)/gi, "/:id");
}

export function requestMetricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!req.originalUrl.startsWith("/api")) {
    next();
    return;
  }

  activeRequests += 1;
  const started = process.hrtime.bigint();

  res.on("finish", () => {
    activeRequests = Math.max(0, activeRequests - 1);
    const durationMs = Number(process.hrtime.bigint() - started) / 1_000_000;
    const routePath = req.route?.path ? `${req.baseUrl || ""}${req.route.path}` : normalizeFallbackPath(req);
    const route = `${req.method} ${routePath || "/"}`;
    const timestamp = new Date().toISOString();
    totalRequests += 1;
    statusCounts.set(res.statusCode, (statusCounts.get(res.statusCode) ?? 0) + 1);

    const aggregate = routeAggregates.get(route) ?? { count: 0, errorCount: 0, durations: [], lastAt: null };
    aggregate.count += 1;
    if (res.statusCode >= 400) aggregate.errorCount += 1;
    aggregate.durations.push(durationMs);
    if (aggregate.durations.length > 500) aggregate.durations.shift();
    aggregate.lastAt = timestamp;
    routeAggregates.set(route, aggregate);

    recentRequests.push({
      timestamp,
      method: req.method,
      route: routePath || "/",
      statusCode: res.statusCode,
      durationMs: Math.round(durationMs),
    });
    if (recentRequests.length > 2000) recentRequests.shift();
  });

  next();
}

export function getRequestMetricsSnapshot() {
  const now = Date.now();
  const minuteRequests = recentRequests.filter((request) => new Date(request.timestamp).getTime() >= now - 60_000);
  const hourRequests = recentRequests.filter((request) => new Date(request.timestamp).getTime() >= now - 60 * 60_000);

  return {
    startedAt: new Date(startedAt).toISOString(),
    uptimeSeconds: Math.floor((now - startedAt) / 1000),
    totalRequests,
    activeRequests,
    requestsLastMinute: minuteRequests.length,
    requestsLastHour: hourRequests.length,
    statusCounts: Object.fromEntries([...statusCounts.entries()].sort(([a], [b]) => a - b)),
    routes: [...routeAggregates.entries()]
      .map(([route, aggregate]) => ({
        route,
        count: aggregate.count,
        errorCount: aggregate.errorCount,
        lastAt: aggregate.lastAt,
        avgMs: Math.round(aggregate.durations.reduce((sum, duration) => sum + duration, 0) / aggregate.durations.length),
        p95Ms: Math.round(percentile(aggregate.durations, 95)),
      }))
      .sort((a, b) => b.count - a.count),
    recentRequests: [...recentRequests].reverse().slice(0, 200),
  };
}
