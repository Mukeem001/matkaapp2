import type { NextFunction, Request, Response } from "express";

type RecentRequest = {
  timestamp: string;
  method: string;
  route: string;
  statusCode: number;
  durationMs: number;
  category: "user" | "admin" | "other";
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

type ScheduledTaskRun = {
  name: string;
  schedule: string;
  runCount: number;
  successCount: number;
  failureCount: number;
  lastStartedAt: string | null;
  lastCompletedAt: string | null;
  lastDurationMs: number | null;
  lastStatus: "success" | "failure" | "running" | null;
};

const scheduledTasks = new Map<string, ScheduledTaskRun>();

export function recordScheduledTaskStart(name: string, schedule: string): number {
  const task = scheduledTasks.get(name) ?? {
    name,
    schedule,
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    lastStartedAt: null,
    lastCompletedAt: null,
    lastDurationMs: null,
    lastStatus: null,
  };
  task.schedule = schedule;
  task.runCount += 1;
  task.lastStartedAt = new Date().toISOString();
  task.lastStatus = "running";
  scheduledTasks.set(name, task);
  return Date.now();
}

export function recordScheduledTaskComplete(name: string, startedAtMs: number, success: boolean): void {
  const task = scheduledTasks.get(name);
  if (!task) return;
  task.lastCompletedAt = new Date().toISOString();
  task.lastDurationMs = Date.now() - startedAtMs;
  task.lastStatus = success ? "success" : "failure";
  if (success) task.successCount += 1;
  else task.failureCount += 1;
  scheduledTasks.set(name, task);
}

function classifyRequest(req: Request): "user" | "admin" | "other" {
  const path = (req.originalUrl || req.url || req.path).split("?")[0];
  const method = req.method.toUpperCase();
  if (
    path.startsWith("/api/user")
    || path.startsWith("/api/bids2")
    || path.startsWith("/api/auth/user")
    || path.startsWith("/api/auth/google-login")
    || path.startsWith("/api/auth/email-otp")
    || path.startsWith("/api/auth/signup")
    || path.startsWith("/api/auth/forgot-password")
    || (method === "GET" && /^\/api\/markets\/[^/]+$/.test(path))
    || (method === "GET" && /^\/api\/markets2\/[^/]+$/.test(path))
  ) return "user";
  if (path === "/api/auth/login" || path === "/api/auth/me" || path.startsWith("/api/admin")) return "admin";
  if (
    path === "/api/markets"
    || path === "/api/markets2"
    || /^\/api\/markets\/[^/]+\/chart$/.test(path)
    || /^\/api\/markets2\/[^/]+\/results/.test(path)
  ) return "other";
  if (
    path.startsWith("/api/dashboard/")
    || path.startsWith("/api/users")
    || path.startsWith("/api/deposits")
    || path.startsWith("/api/withdrawals")
    || path.startsWith("/api/game-rates")
    || path.startsWith("/api/settings")
    || path.startsWith("/api/upi-methods")
    || path.startsWith("/api/apk-files")
    || path.startsWith("/api/notices")
    || path.startsWith("/api/notifications")
    || path.startsWith("/api/scraper")
    || path.startsWith("/api/debug")
    || path.startsWith("/api/setup")
    || path.startsWith("/api/results")
    || path.startsWith("/api/bids")
  ) return "admin";
  if (path.startsWith("/api/markets") || path.startsWith("/api/markets2")) return "admin";
  return "other";
}

function percentile(values: number[], percentileValue: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((percentileValue / 100) * sorted.length) - 1);
  return sorted[index];
}

function normalizeFallbackPath(req: Request): string {
  return (req.originalUrl || req.url || req.path).split("?")[0]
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
      category: classifyRequest(req),
    });
    if (recentRequests.length > 2000) recentRequests.shift();
  });

  next();
}

export function getRequestMetricsSnapshot() {
  const now = Date.now();
  const minuteRequests = recentRequests.filter((request) => new Date(request.timestamp).getTime() >= now - 60_000);
  const hourRequests = recentRequests.filter((request) => new Date(request.timestamp).getTime() >= now - 60 * 60_000);

  const categorySummary = (["user", "admin", "other"] as const).map((category) => {
    const requests = recentRequests.filter((request) => request.category === category);
    return {
      category,
      total: requests.length,
      lastMinute: requests.filter((request) => new Date(request.timestamp).getTime() >= now - 60_000).length,
      lastHour: requests.filter((request) => new Date(request.timestamp).getTime() >= now - 60 * 60_000).length,
      errors: requests.filter((request) => request.statusCode >= 400).length,
    };
  });

  const categoryRoutes = (["user", "admin", "other"] as const).map((category) => {
    const grouped = new Map<string, { count: number; errors: number; lastAt: string | null; durations: number[] }>();
    for (const request of recentRequests) {
      if (request.category !== category) continue;
      const key = `${request.method} ${request.route}`;
      const aggregate = grouped.get(key) ?? { count: 0, errors: 0, lastAt: null, durations: [] };
      aggregate.count += 1;
      if (request.statusCode >= 400) aggregate.errors += 1;
      aggregate.lastAt = request.timestamp;
      aggregate.durations.push(request.durationMs);
      grouped.set(key, aggregate);
    }
    return {
      category,
      routes: [...grouped.entries()]
        .map(([route, aggregate]) => ({
          route,
          count: aggregate.count,
          errors: aggregate.errors,
          lastAt: aggregate.lastAt,
          avgMs: Math.round(aggregate.durations.reduce((sum, duration) => sum + duration, 0) / aggregate.durations.length),
          p95Ms: Math.round(percentile(aggregate.durations, 95)),
        }))
        .sort((a, b) => b.count - a.count),
    };
  });

  return {
    startedAt: new Date(startedAt).toISOString(),
    uptimeSeconds: Math.floor((now - startedAt) / 1000),
    totalRequests,
    activeRequests,
    requestsLastMinute: minuteRequests.length,
    requestsLastHour: hourRequests.length,
    statusCounts: Object.fromEntries([...statusCounts.entries()].sort(([a], [b]) => a - b)),
    categorySummary,
    categoryRoutes,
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
    scheduledTasks: [...scheduledTasks.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}
