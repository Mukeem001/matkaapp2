import { useEffect, useState } from "react";
import { format } from "date-fns";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";

type Metrics = {
  totalRequests: number;
  requestsLastMinute: number;
  requestsLastHour: number;
  activeRequests: number;
  uptimeSeconds: number;
  categorySummary: Array<{ category: "user" | "admin" | "other"; total: number; lastMinute: number; lastHour: number; errors: number }>;
  categoryRoutes: Array<{ category: "user" | "admin" | "other"; routes: Array<{ route: string; count: number; errors: number; lastAt: string | null; avgMs: number; p95Ms: number }> }>;
  scheduledTasks: Array<{ name: string; schedule: string; runCount: number; successCount: number; failureCount: number; lastStartedAt: string | null; lastDurationMs: number | null; lastStatus: "success" | "failure" | "running" | null }>;
  recentRequests: Array<{ timestamp: string; method: string; route: string; statusCode: number; durationMs: number; category: "user" | "admin" | "other" }>;
};

const API_BASE_URL = import.meta.env.DEV ? "" : (import.meta.env.VITE_API_URL || "http://localhost:3000");

export default function RequestAnalytics() {
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const token = localStorage.getItem("token");
        const response = await fetch(`${API_BASE_URL}/api/admin/request-metrics`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json() as Metrics;
        if (!cancelled) setMetrics(data);
        if (!cancelled) setError("");
      } catch (loadError) {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : "Unable to load metrics");
      }
    };
    void load();
    const interval = window.setInterval(() => void load(), 30_000);
    return () => { cancelled = true; window.clearInterval(interval); };
  }, []);

  return (
    <Card className="border-border/50 shadow-sm">
      <CardHeader className="bg-muted/30 border-b border-border/50 pb-4">
        <CardTitle className="text-base font-display">API Request Analytics</CardTitle>
      </CardHeader>
      <CardContent className="p-4 space-y-5">
        {error && <p className="text-sm text-destructive">Request analytics unavailable: {error}</p>}
        {metrics && (
          <>
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
              {[
                ["Total requests", metrics.totalRequests],
                ["Last minute", metrics.requestsLastMinute],
                ["Last hour", metrics.requestsLastHour],
                ["Active", metrics.activeRequests],
                ["Uptime", `${Math.floor(metrics.uptimeSeconds / 60)}m`],
              ].map(([label, value]) => (
                <div key={String(label)} className="rounded-xl border border-border/50 p-3">
                  <p className="text-xs text-muted-foreground">{label}</p>
                  <p className="text-xl font-bold mt-1">{value}</p>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
              {metrics.categorySummary.map((summary) => (
                <div key={summary.category} className="rounded-xl border border-border/50 p-4">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {summary.category === "user" ? "User APIs" : summary.category === "admin" ? "Admin APIs" : "Other/Public APIs"}
                  </p>
                  <p className="text-2xl font-bold mt-2">{summary.total}</p>
                  <p className="text-xs text-muted-foreground mt-2">{summary.lastMinute} / min · {summary.lastHour} / hr · {summary.errors} errors</p>
                </div>
              ))}
            </div>

            <div className="space-y-6">
              {(["user", "admin", "other"] as const).map((category) => {
                const routes = metrics.categoryRoutes.find((item) => item.category === category)?.routes ?? [];
                const title = category === "user" ? "User APIs" : category === "admin" ? "Admin APIs" : "Other/Public APIs";
                return (
                  <Card key={category} className="border-border/50 shadow-sm overflow-hidden">
                    <CardHeader className="bg-muted/30 border-b border-border/50 pb-4">
                      <CardTitle className="text-base font-display">{title}</CardTitle>
                      <p className="text-xs text-muted-foreground">
                        {routes.reduce((sum, route) => sum + route.count, 0)} requests · {routes.reduce((sum, route) => sum + route.errors, 0)} errors
                      </p>
                    </CardHeader>
                    <CardContent className="p-0">
                      {routes.length ? (
                        <div className="overflow-x-auto">
                          <Table>
                            <TableHeader>
                              <TableRow>
                                <TableHead className="pl-6">Route</TableHead>
                                <TableHead>Requests</TableHead>
                                <TableHead>Errors</TableHead>
                                <TableHead>Avg</TableHead>
                                <TableHead>P95</TableHead>
                                <TableHead>Last</TableHead>
                              </TableRow>
                            </TableHeader>
                            <TableBody>
                              {routes.map((route) => (
                                <TableRow key={route.route}>
                                  <TableCell className="pl-6 font-mono text-xs whitespace-normal break-all">{route.route}</TableCell>
                                  <TableCell>{route.count}</TableCell>
                                  <TableCell>{route.errors}</TableCell>
                                  <TableCell>{route.avgMs} ms</TableCell>
                                  <TableCell>{route.p95Ms} ms</TableCell>
                                  <TableCell className="text-xs text-muted-foreground whitespace-nowrap">
                                    {route.lastAt ? format(new Date(route.lastAt), "dd MMM, HH:mm:ss") : "—"}
                                  </TableCell>
                                </TableRow>
                              ))}
                            </TableBody>
                          </Table>
                        </div>
                      ) : (
                        <p className="px-4 py-10 text-sm text-muted-foreground text-center">No requests in this category yet.</p>
                      )}
                    </CardContent>
                  </Card>
                );
              })}
            </div>

            <div>
              <p className="text-sm font-semibold mb-2">Scheduled and automated tasks</p>
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader><TableRow>
                    <TableHead>Task</TableHead><TableHead>Schedule</TableHead><TableHead>Runs</TableHead><TableHead>Success</TableHead><TableHead>Failed</TableHead><TableHead>Status</TableHead><TableHead>Last run</TableHead>
                  </TableRow></TableHeader>
                  <TableBody>
                    {metrics.scheduledTasks.map((task) => (
                      <TableRow key={task.name}>
                        <TableCell className="font-medium">{task.name}</TableCell>
                        <TableCell className="text-xs">{task.schedule}</TableCell>
                        <TableCell>{task.runCount}</TableCell>
                        <TableCell>{task.successCount}</TableCell>
                        <TableCell>{task.failureCount}</TableCell>
                        <TableCell>{task.lastStatus ? <Badge variant={task.lastStatus === "failure" ? "destructive" : "secondary"}>{task.lastStatus}</Badge> : "—"}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">{task.lastStartedAt ? `${format(new Date(task.lastStartedAt), "dd MMM, HH:mm:ss")}${task.lastDurationMs != null ? ` (${task.lastDurationMs} ms)` : ""}` : "—"}</TableCell>
                      </TableRow>
                    ))}
                    {metrics.scheduledTasks.length === 0 && <TableRow><TableCell colSpan={7} className="text-center text-muted-foreground">No scheduled task runs recorded yet.</TableCell></TableRow>}
                  </TableBody>
                </Table>
              </div>
            </div>

            <div>
              <p className="text-sm font-semibold mb-2">Recent requests</p>
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader><TableRow>
                    <TableHead>Time</TableHead><TableHead>Method</TableHead><TableHead>Route</TableHead><TableHead>Category</TableHead><TableHead>Status</TableHead><TableHead>Duration</TableHead>
                  </TableRow></TableHeader>
                  <TableBody>
                    {metrics.recentRequests.slice(0, 25).map((request, index) => (
                      <TableRow key={`${request.timestamp}-${index}`}>
                        <TableCell className="text-xs">{format(new Date(request.timestamp), "dd MMM, HH:mm:ss")}</TableCell>
                        <TableCell className="font-mono text-xs">{request.method}</TableCell>
                        <TableCell className="font-mono text-xs">{request.route}</TableCell>
                        <TableCell className="text-xs capitalize">{request.category}</TableCell>
                        <TableCell><Badge variant={request.statusCode >= 400 ? "destructive" : "secondary"}>{request.statusCode}</Badge></TableCell>
                        <TableCell>{request.durationMs} ms</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
