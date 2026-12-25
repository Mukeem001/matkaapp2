import { useState, useMemo, useEffect } from "react";
import {
  useGetMarkets,
  useCreateMarket,
  useUpdateMarket,
  useDeleteMarket,
  useUpdateMarketAutoConfig,
  getGetMarketsQueryKey,
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { format, parse } from "date-fns";
import { Plus, Edit2, Trash2, Clock, RefreshCw, Wifi, WifiOff, AlertCircle, CheckCircle2, Calendar, Search } from "lucide-react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";

import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { Market } from "@workspace/api-client-react";
import { formatTime12Hour, parseTimeTo24Hour } from "@/lib/time-utils";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const API_BASE_URL = import.meta.env.DEV ? "" : (import.meta.env.VITE_API_URL || "http://localhost:3000");

const marketSchema = z.object({
  name: z.string().min(1, "Name is required"),
  openTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Select a valid open time"),
  closeTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Select a valid close time"),
  holidayDay: z.string().nullable(),
  isActive: z.boolean(),
});

type MarketForm = z.infer<typeof marketSchema>;

const autoConfigSchema = z.object({
  autoUpdate: z.boolean(),
  sourceUrl: z.string().url("Must be a valid URL").optional().or(z.literal("")),
});
type AutoConfigForm = z.infer<typeof autoConfigSchema>;

function MarketDialog({ market, open, setOpen }: { market?: Market | null; open: boolean; setOpen: (v: boolean) => void }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const createMutation = useCreateMarket();
  const updateMutation = useUpdateMarket();

  const form = useForm<MarketForm>({
    resolver: zodResolver(marketSchema),
    defaultValues: {
      name: market?.name || "",
      openTime: parseTimeTo24Hour(market?.openTime || "09:00"),
      closeTime: parseTimeTo24Hour(market?.closeTime || "21:00"),
      holidayDay: market?.holidayDay ?? null,
      isActive: market?.isActive ?? true,
    },
  });
  const { reset } = form;

  useEffect(() => {
    if (!open) return;
    reset({
      name: market?.name || "",
      openTime: parseTimeTo24Hour(market?.openTime || "09:00"),
      closeTime: parseTimeTo24Hour(market?.closeTime || "21:00"),
      holidayDay: market?.holidayDay ?? null,
      isActive: market?.isActive ?? true,
    });
  }, [market, open, reset]);

  const onSubmit = (data: MarketForm) => {
    const action = market
      ? updateMutation.mutateAsync({ id: market.id, data: data as any })
      : createMutation.mutateAsync({ data: data as any });

    action
      .then(() => {
        queryClient.invalidateQueries({ queryKey: getGetMarketsQueryKey() });
        toast({ title: `Market ${market ? "updated" : "created"} successfully` });
        setOpen(false);
        form.reset();
      })
      .catch((err) => {
        toast({ title: "Error", description: err.message, variant: "destructive" });
      });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="w-[calc(100vw-2rem)] max-w-[425px] max-h-[90dvh] overflow-y-auto p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle className="text-lg sm:text-xl">{market ? "Edit Market" : "Add New Market"}</DialogTitle>
        </DialogHeader>
        <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-3 sm:space-y-4 pt-4">
          <div className="space-y-2">
            <Label className="text-xs sm:text-sm">Market Name</Label>
            <Input {...form.register("name")} placeholder="e.g. KALYAN" className="rounded-xl h-8 sm:h-9 text-xs sm:text-sm" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
            <div className="space-y-2">
              <Label className="text-xs sm:text-sm">Open Time</Label>
              <Input type="time" step="60" {...form.register("openTime")} className="w-full min-w-0 rounded-xl h-11 text-sm" />
              {form.formState.errors.openTime && (
                <p className="text-xs text-destructive">{form.formState.errors.openTime.message}</p>
              )}
            </div>
            <div className="space-y-2">
              <Label className="text-xs sm:text-sm">Close Time</Label>
              <Input type="time" step="60" {...form.register("closeTime")} className="w-full min-w-0 rounded-xl h-11 text-sm" />
              {form.formState.errors.closeTime && (
                <p className="text-xs text-destructive">{form.formState.errors.closeTime.message}</p>
              )}
            </div>
          </div>
          <div className="flex items-center justify-between p-2 sm:p-4 rounded-xl border border-border/50 bg-muted/30">
            <Label className="cursor-pointer text-xs sm:text-sm">Active Status</Label>
            <Switch checked={form.watch("isActive")} onCheckedChange={(c) => form.setValue("isActive", c)} />
          </div>
          <div className="space-y-2">
            <Label className="text-xs sm:text-sm">Market Holiday</Label>
            <Select
              value={form.watch("holidayDay") ?? "none"}
              onValueChange={(value) => form.setValue("holidayDay", value === "none" ? null : value, { shouldValidate: true })}
            >
              <SelectTrigger className="rounded-xl h-8 sm:h-9 text-xs sm:text-sm"><SelectValue placeholder="Select weekly holiday" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">No Holiday</SelectItem>
                {['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((day) => (
                  <SelectItem key={day} value={day}>{day}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            type="submit"
            className="w-full btn-primary-gradient mt-2 h-8 sm:h-9 text-xs sm:text-sm"
            disabled={createMutation.isPending || updateMutation.isPending}
          >
            {market ? "Update Market" : "Create Market"}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function AutoConfigDialog({ market, open, setOpen }: { market: Market; open: boolean; setOpen: (v: boolean) => void }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const autoConfigMutation = useUpdateMarketAutoConfig();

  const form = useForm<AutoConfigForm>({
    resolver: zodResolver(autoConfigSchema),
    defaultValues: {
      autoUpdate: market.autoUpdate,
      sourceUrl: market.sourceUrl || "",
    },
  });

  const onSubmit = (data: AutoConfigForm) => {
    autoConfigMutation
      .mutateAsync({
        id: market.id,
        data: {
          autoUpdate: data.autoUpdate,
          sourceUrl: data.sourceUrl || null,
        },
      })
      .then(() => {
        queryClient.invalidateQueries({ queryKey: getGetMarketsQueryKey() });
        toast({ title: "Auto-update settings saved" });
        setOpen(false);
      })
      .catch((err) => {
        toast({ title: "Error", description: err.message, variant: "destructive" });
      });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="w-[calc(100vw-2rem)] max-w-[480px] max-h-[90dvh] overflow-y-auto p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle className="text-lg sm:text-xl">Auto-Update Config — {market.name}</DialogTitle>
        </DialogHeader>
        <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-3 sm:space-y-5 pt-4">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between p-2 sm:p-4 rounded-xl border border-border/50 bg-muted/30 gap-3 sm:gap-4">
            <div className="min-w-0 flex-1">
              <Label className="font-medium text-xs sm:text-sm">Enable Auto Update</Label>
              <p className="text-xs text-muted-foreground mt-0.5">Automatically fetch results every minute</p>
            </div>
            <Switch checked={form.watch("autoUpdate")} onCheckedChange={(c) => form.setValue("autoUpdate", c)} className="flex-shrink-0" />
          </div>
          <div className="space-y-2">
            <Label className="text-xs sm:text-sm">Source URL</Label>
            <Input
              {...form.register("sourceUrl")}
              placeholder="https://example.com/results"
              className="rounded-xl font-mono text-xs sm:text-sm h-8 sm:h-9"
            />
            <p className="text-xs text-muted-foreground">
              Supports JSON APIs and HTML pages.
            </p>
            {form.formState.errors.sourceUrl && (
              <p className="text-xs text-destructive">{form.formState.errors.sourceUrl.message}</p>
            )}
          </div>
          <Button type="submit" className="w-full btn-primary-gradient h-8 sm:h-9 text-xs sm:text-sm" disabled={autoConfigMutation.isPending}>
            Save Configuration
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default function Markets() {
  // ============================================================================
  // SECTION 1: ALL HOOKS DECLARED HERE - NO CONDITIONAL LOGIC ABOVE THIS POINT
  // ============================================================================

  const { data: markets, isLoading, error, refetch } = useGetMarkets();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const deleteMutation = useDeleteMarket();
  const autoConfigMutation = useUpdateMarketAutoConfig();

  // State Management
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [selectedDate, setSelectedDate] = useState<string>(format(new Date(), "yyyy-MM-dd"));
  const [dateResults, setDateResults] = useState<Record<number, { open?: string; jodi?: string; close?: string }>>({});
  const [currentResults, setCurrentResults] = useState<Record<number, { open?: string; jodi?: string; close?: string }>>({});
  const [liveResults, setLiveResults] = useState<Record<number, { open?: string; jodi?: string; close?: string }>>({});
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingMarket, setEditingMarket] = useState<Market | null>(null);
  const [autoConfigMarket, setAutoConfigMarket] = useState<Market | null>(null);
  const [fetchingId, setFetchingId] = useState<number | null>(null);
  const [editingSourceUrl, setEditingSourceUrl] = useState<{ id: number; value: string } | null>(null);
  const [togglingAutoUpdate, setTogglingAutoUpdate] = useState<number | null>(null);

  // Effect 0: Force immediate refetch on mount to ensure fresh data
  useEffect(() => {
    console.log("[Markets] Component mounted - forcing initial refetch");
    refetch();
  }, []);

  // Memoized values
  const displayDate = useMemo(() => {
    const date = parse(selectedDate, "yyyy-MM-dd", new Date());
    const today = new Date();
    const isCurrentDate = format(date, "yyyy-MM-dd") === format(today, "yyyy-MM-dd");
    return `${format(date, "dd MMM, yyyy")}${isCurrentDate ? " (Today)" : ""}`;
  }, [selectedDate]);

  // Search filter
  const filteredMarkets = useMemo(() => {
    if (!markets || !Array.isArray(markets)) return [];
    return markets.filter((market) =>
      market.name.toLowerCase().includes(searchQuery.toLowerCase())
    );
  }, [markets, searchQuery]);

  // Effect 1: Fetch results for selected date
  useEffect(() => {
    const fetchResultsForDate = async () => {
      if (!markets || !Array.isArray(markets)) return;

      const token = localStorage.getItem("token");
      if (!token) return;

      const results: Record<number, { open?: string; jodi?: string; close?: string }> = {};

      for (const market of markets) {
        try {
          const response = await fetch(
            `${API_BASE_URL}/api/markets/${market.id}/results/${selectedDate}`,
            {
              headers: {
                "Authorization": `Bearer ${token}`,
              },
            }
          );

          if (response.ok) {
            const data = await response.json();
            if (data.success && data.data) {
              results[market.id] = {
                open: data.data.openResult,
                jodi: data.data.jodiResult,
                close: data.data.closeResult,
              };
            }
          }
        } catch (error) {
          console.error(`Error fetching results for market ${market.id}:`, error);
        }
      }

      setDateResults(results);
    };

    fetchResultsForDate();
  }, [selectedDate, markets]);

  // Effect 2: Fetch current results (latest from website)
  useEffect(() => {
    const fetchCurrentResults = async () => {
      if (!markets || !Array.isArray(markets)) {
        console.log("[Markets] No markets available yet");
        return;
      }

      const token = localStorage.getItem("token");
      if (!token) {
        console.log("[Markets] No token found");
        return;
      }

      console.log(`[Markets] Fetching current results for ${markets.length} market(s)`);

      const results: Record<number, { open?: string; jodi?: string; close?: string }> = {};

      for (const market of markets) {
        try {
          const response = await fetch(
            `${API_BASE_URL}/api/markets/${market.id}/fetch-now`,
            {
              method: "POST",
              headers: {
                "Authorization": `Bearer ${token}`,
                "Content-Type": "application/json",
              },
            }
          );

          console.log(`[Markets] ${market.name} - Response status: ${response.status}`);

          if (response.ok) {
            const data = await response.json();
            console.log(`[Markets] ${market.name} - Response data:`, data);
            
            if (data.success && data.data) {
              results[market.id] = {
                open: data.data.openResult || "***",
                jodi: data.data.jodiResult || "**",
                close: data.data.closeResult ?? undefined,
              };
              console.log(`[Markets] ${market.name} - Stored result:`, results[market.id]);
            }
          } else {
            const errorData = await response.json().catch(() => ({}));
            console.error(`[Markets] ${market.name} - Error response:`, errorData);
          }
        } catch (error) {
          console.error(`[Markets] Error fetching current results for market ${market.id}:`, error);
        }
      }

      console.log("[Markets] Setting current results:", results);
      setCurrentResults(results);
    };

    fetchCurrentResults();
  }, [markets]);

  // Effect 3: Fetch live results directly from website
  useEffect(() => {
    const fetchLiveResults = async () => {
      if (!markets || !Array.isArray(markets)) return;

      const token = localStorage.getItem("token");
      if (!token) return;

      console.log(`[Markets] Fetching live results for ${markets.length} market(s)`);

      const results: Record<number, { open?: string; jodi?: string; close?: string }> = {};

      for (const market of markets) {
        try {
          const response = await fetch(
            `${API_BASE_URL}/api/markets/${market.id}/live-results`,
            {
              headers: {
                "Authorization": `Bearer ${token}`,
              },
            }
          );

          console.log(`[Markets Live] ${market.name} - Response status: ${response.status}`);

          if (response.ok) {
            const data = await response.json();
            console.log(`[Markets Live] ${market.name} - Response data:`, data);
            
            if (data.success && data.data) {
              results[market.id] = {
                open: data.data.openResult || "***",
                jodi: data.data.jodiResult || "**",
                close: data.data.closeResult ?? undefined,
              };
              console.log(`[Markets Live] ${market.name} - Stored live result:`, results[market.id]);
            }
          } else {
            const errorData = await response.json().catch(() => ({}));
            console.error(`[Markets Live] ${market.name} - Error response:`, errorData);
          }
        } catch (error) {
          console.error(`[Markets Live] Error fetching live results for market ${market.id}:`, error);
        }
      }

      console.log("[Markets Live] Setting live results:", results);
      setLiveResults(results);
    };

    fetchLiveResults();
  }, [markets]);

  // Effect 4: Auto-refresh market data every 1 minute (CRITICAL for isActive status)
  useEffect(() => {
    const autoRefreshInterval = setInterval(() => {
      console.log("[Markets] Auto-refetching markets data for isActive status update...");
      // Use refetch directly - more reliable than queryClient.refetchQueries
      refetch();
    }, 60000); // 60 seconds

    return () => clearInterval(autoRefreshInterval);
  }, [refetch]);

  // Effect 5: Auto-refresh current results every 1 minute
  useEffect(() => {
    const token = localStorage.getItem("token");
    if (!token || !markets || !Array.isArray(markets) || markets.length === 0) {
      return undefined;
    }

    const autoRefreshCurrentResults = setInterval(async () => {
      console.log("[Markets] Auto-refreshing current results and market status...");
      
      const results: Record<number, { open?: string; jodi?: string; close?: string }> = {};

      for (const market of markets) {
        try {
          const response = await fetch(
            `${API_BASE_URL}/api/markets/${market.id}/fetch-now`,
            {
              method: "POST",
              headers: {
                "Authorization": `Bearer ${token}`,
                "Content-Type": "application/json",
              },
            }
          );

          if (response.ok) {
            const data = await response.json();
            if (data.success && data.data) {
              results[market.id] = {
                open: data.data.openResult || "***",
                jodi: data.data.jodiResult || "**",
                close: data.data.closeResult ?? undefined,
              };
            }
          }
        } catch (error) {
          console.error(`[Markets Auto-Refresh] Error:`, error);
        }
      }

      setCurrentResults(results);
    }, 60000); // Changed from 120000 (2 min) to 60000 (1 min)

    return () => clearInterval(autoRefreshCurrentResults);
  }, [markets]);

  // Effect 6: Auto-refresh live results every 1 minute
  useEffect(() => {
    const token = localStorage.getItem("token");
    if (!token || !markets || !Array.isArray(markets) || markets.length === 0) {
      return undefined;
    }

    const autoRefreshLiveResults = setInterval(async () => {
      console.log("[Markets] Auto-refreshing live results...");
      
      const results: Record<number, { open?: string; jodi?: string; close?: string }> = {};

      for (const market of markets) {
        try {
          const response = await fetch(
            `${API_BASE_URL}/api/markets/${market.id}/live-results`,
            {
              headers: {
                "Authorization": `Bearer ${token}`,
              },
            }
          );

          if (response.ok) {
            const data = await response.json();
            if (data.success && data.data) {
              results[market.id] = {
                open: data.data.openResult || "***",
                jodi: data.data.jodiResult || "**",
                close: data.data.closeResult ?? undefined,
              };
            }
          }
        } catch (error) {
          console.error(`[Markets Auto-Refresh Live] Error:`, error);
        }
      }

      setLiveResults(results);
    }, 60000); // Changed from 120000 (2 min) to 60000 (1 min)

    return () => clearInterval(autoRefreshLiveResults);
  }, [markets]);

  // ============================================================================
  // SECTION 2: CONDITIONAL RENDERING - NOW SAFE BECAUSE ALL HOOKS ARE ABOVE
  // ============================================================================

  if (error) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-center p-8 rounded-lg border border-red-200 bg-red-50">
          <h2 className="text-lg font-semibold text-red-900">Failed to load markets</h2>
          <p className="text-sm text-red-700 mt-2">{error?.message || "Unable to fetch market data"}</p>
          <button 
            onClick={() => window.location.reload()} 
            className="mt-4 px-4 py-2 bg-red-600 text-white rounded hover:bg-red-700"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (isLoading || !Array.isArray(markets)) {
    return <div className="animate-pulse h-64 bg-muted rounded-2xl" />;
  }


  const handleDelete = (id: number) => {
    if (!confirm("Are you sure you want to delete this market?")) return;
    deleteMutation.mutate(
      { id },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getGetMarketsQueryKey() });
          toast({ title: "Market deleted" });
        },
      }
    );
  };

const handleFetchNow = async (market: Market) => {
  if (!market.sourceUrl) {
    toast({ title: "No source URL", variant: "destructive" });
    return;
  }

  setFetchingId(market.id);

  try {
    const token = localStorage.getItem("token");

    const response = await fetch(`${API_BASE_URL}/api/markets/${market.id}/fetch-now`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    const result = await response.json();

    console.log("[FETCH RESULT]", result);

    if (result.success) {
      // ✅ UI instant update
      setCurrentResults((prev) => ({
        ...prev,
        [market.id]: {
          open: result.data?.openResult ?? "***",
          jodi: result.data?.jodiResult ?? "**",
          close: result.data?.closeResult ?? undefined,
        },
      }));

      toast({
        title: "✓ Fetch successful",
        description: result.message,
      });
    } else {
      toast({
        title: "Fetch Failed",
        description: result.message,
        variant: "destructive",
      });
    }
  } catch (err) {
    console.error(err);
    toast({ title: "Error", variant: "destructive" });
  } finally {
    setFetchingId(null);
  }
};

// Quick toggle autoUpdate
const handleToggleAutoUpdate = async (market: Market) => {
  setTogglingAutoUpdate(market.id);
  try {
    const newAutoUpdate = !market.autoUpdate;
    
    await autoConfigMutation.mutateAsync({
      id: market.id,
      data: {
        autoUpdate: newAutoUpdate,
        sourceUrl: market.sourceUrl || null,
      },
    });

    queryClient.invalidateQueries({ queryKey: getGetMarketsQueryKey() });
    toast({ 
      title: newAutoUpdate ? "Auto-Update Enabled" : "Auto-Update Disabled",
      description: `${market.name} auto-update is now ${newAutoUpdate ? "ON" : "OFF"}`
    });
  } catch (err) {
    toast({ 
      title: "Error", 
      description: (err as Error).message,
      variant: "destructive" 
    });
  } finally {
    setTogglingAutoUpdate(null);
  }
};

// Save source URL
const handleSaveSourceUrl = async (market: Market, newUrl: string) => {
  if (!newUrl && !market.sourceUrl) {
    setEditingSourceUrl(null);
    return;
  }

  try {
    await autoConfigMutation.mutateAsync({
      id: market.id,
      data: {
        autoUpdate: market.autoUpdate,
        sourceUrl: newUrl || null,
      },
    });

    queryClient.invalidateQueries({ queryKey: getGetMarketsQueryKey() });
    toast({ 
      title: "Source URL Updated",
      description: newUrl ? "URL saved successfully" : "URL removed"
    });
    setEditingSourceUrl(null);
  } catch (err) {
    toast({ 
      title: "Error", 
      description: (err as Error).message,
      variant: "destructive" 
    });
  }
};

  const openEdit = (m: Market) => {
    setEditingMarket(m);
    setDialogOpen(true);
  };

  const openCreate = () => {
    setEditingMarket(null);
    setDialogOpen(true);
  };

  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 sm:gap-4">
        <div className="min-w-0 flex-1">
          <h2 className="text-xl sm:text-2xl font-display font-bold">Market Management</h2>
          <p className="text-xs sm:text-sm text-muted-foreground mt-1">Manage markets, timings, and auto-result updates.</p>
        </div>
        <Button onClick={openCreate} className="btn-primary-gradient gap-2 w-full sm:w-auto flex-shrink-0 text-sm sm:text-base h-9 sm:h-10">
          <Plus className="w-4 h-4" /> <span className="hidden sm:inline">Add Market</span><span className="sm:hidden">Add</span>
        </Button>
      </div>

      {/* Date Picker Section */}
      <Card className="border-border/50 shadow-sm">
        <CardContent className="pt-4 sm:pt-6 px-3 sm:px-6">
          <div className="space-y-3 sm:space-y-4">
            <div className="space-y-2 sm:space-y-0 sm:flex sm:items-center sm:gap-2 sm:flex-wrap">
              <div className="flex items-center gap-2 text-xs sm:text-sm font-medium text-muted-foreground">
                <Calendar className="w-4 h-4 flex-shrink-0" />
                <span>Select Date:</span>
              </div>
              <div className="flex items-center gap-2 w-full sm:w-auto">
                <Input
                  type="date"
                  value={selectedDate}
                  onChange={(e) => setSelectedDate(e.target.value)}
                  className="rounded-lg h-8 sm:h-9 text-xs sm:text-sm flex-1 sm:flex-none sm:w-[160px]"
                />
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setSelectedDate(format(new Date(), "yyyy-MM-dd"))}
                  className="rounded-lg h-8 sm:h-9 text-xs sm:text-sm flex-shrink-0 whitespace-nowrap"
                >
                  Today
                </Button>
              </div>
              <div className="text-xs sm:text-sm font-semibold text-primary bg-muted/50 px-2 sm:px-3 py-1 sm:py-1.5 rounded-lg sm:ml-auto w-full sm:w-auto text-center sm:text-left">
                {displayDate}
              </div>
            </div>
            <div className="flex items-center gap-2 w-full">
              <Search className="w-4 h-4 text-muted-foreground flex-shrink-0" />
              <Input
                placeholder="Search markets..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="rounded-lg flex-1 h-8 sm:h-9 text-xs sm:text-sm"
              />
            </div>
          </div>
        </CardContent>
      </Card>

      <Card className="border-border/50 shadow-sm overflow-hidden">
        <div className="overflow-x-auto lg:overflow-visible">
          <Table>
            <TableHeader className="bg-muted/30">
              <TableRow className="hidden lg:table-row">
                <TableHead className="pl-6 min-w-[140px]">Market Name</TableHead>
                <TableHead className="min-w-[130px]">Timings</TableHead>
                <TableHead className="min-w-[160px]">Current Results (O/J/C)</TableHead>
                <TableHead className="min-w-[160px]">Results (O/J/C)</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="min-w-[100px]">Auto Update</TableHead>
                <TableHead className="min-w-[180px]">Source URL</TableHead>
                <TableHead className="min-w-[140px]">Last Fetched</TableHead>
                <TableHead className="text-right pr-6 min-w-[150px]">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredMarkets?.map((market) => {
                // Ensure isActive and autoUpdate are booleans
                const isActive = typeof market.isActive === 'string' ? market.isActive === 'true' : market.isActive;
                const autoUpdate = typeof market.autoUpdate === 'string' ? market.autoUpdate === 'true' : market.autoUpdate;
                
                return (
                  <>
                    {/* Desktop View */}
                    <TableRow key={`desktop-${market.id}`} className="hidden lg:table-row">
                      <TableCell className="pl-6 font-semibold">{market.name}</TableCell>
                      <TableCell>
                        <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
                          <Clock className="w-3.5 h-3.5" />
                          <span>
                            {formatTime12Hour(market.openTime)} – {formatTime12Hour(market.closeTime)}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="font-mono font-semibold tracking-widest text-primary text-sm">
                          {currentResults[market.id]?.open || "***"} - {currentResults[market.id]?.jodi || "**"} - {currentResults[market.id]?.close || "xx"}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="font-mono font-semibold tracking-widest text-primary text-sm">
                          {liveResults[market.id]?.open || "***"} - {liveResults[market.id]?.jodi || "**"} - {liveResults[market.id]?.close || "xx"}
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={isActive ? "default" : "secondary"}
                          className={isActive ? "bg-emerald-500 hover:bg-emerald-600" : ""}
                        >
                          {isActive ? "Active" : "Closed"}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          {autoUpdate ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleToggleAutoUpdate(market)}
                              disabled={togglingAutoUpdate === market.id}
                              className="bg-blue-500 hover:bg-blue-600 text-white gap-1 text-xs h-6"
                            >
                              <Wifi className="w-3 h-3" /> ON
                            </Button>
                          ) : (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleToggleAutoUpdate(market)}
                              disabled={togglingAutoUpdate === market.id}
                              className="gap-1 text-xs h-6"
                            >
                              <WifiOff className="w-3 h-3" /> OFF
                            </Button>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>
                        {editingSourceUrl?.id === market.id ? (
                          <div className="flex gap-2 items-center">
                            <Input
                              value={editingSourceUrl.value}
                              onChange={(e) => setEditingSourceUrl({ id: market.id, value: e.target.value })}
                              placeholder="https://example.com/results"
                              className="text-xs h-8 rounded-md"
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  handleSaveSourceUrl(market, editingSourceUrl.value);
                                } else if (e.key === "Escape") {
                                  setEditingSourceUrl(null);
                                }
                              }}
                              autoFocus
                            />
                            <Button
                              size="sm"
                              onClick={() => handleSaveSourceUrl(market, editingSourceUrl.value)}
                              className="h-8 px-2 text-xs"
                            >
                              Save
                            </Button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5 max-w-[200px] group">
                            {market.sourceUrl ? (
                              <>
                                {market.fetchError ? (
                                  <Tooltip>
                                    <TooltipTrigger>
                                      <AlertCircle className="w-3.5 h-3.5 text-destructive flex-shrink-0" />
                                    </TooltipTrigger>
                                    <TooltipContent>{market.fetchError}</TooltipContent>
                                  </Tooltip>
                                ) : market.lastFetchedAt ? (
                                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 flex-shrink-0" />
                                ) : null}
                                <span className="text-xs text-muted-foreground truncate font-mono">{market.sourceUrl}</span>
                              </>
                            ) : (
                              <span className="text-xs text-muted-foreground italic">Not configured</span>
                            )}
                            <Button
                              variant="ghost"
                              size="icon"
                              onClick={() => setEditingSourceUrl({ id: market.id, value: market.sourceUrl || "" })}
                              className="w-6 h-6 opacity-0 group-hover:opacity-100 transition-opacity"
                            >
                              <Edit2 className="w-3 h-3" />
                            </Button>
                          </div>
                        )}
                      </TableCell>
                      <TableCell>
                        <span className="text-xs text-muted-foreground">
                          {market.lastFetchedAt ? format(new Date(market.lastFetchedAt), "dd MMM, HH:mm") : "Never"}
                        </span>
                      </TableCell>
                      <TableCell className="pr-6 text-right">
                        <div className="flex justify-end gap-1">
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => handleFetchNow(market)}
                                disabled={fetchingId === market.id}
                                className="text-emerald-600 hover:text-emerald-700 hover:bg-emerald-50 w-8 h-8"
                              >
                                <RefreshCw className={`w-3.5 h-3.5 ${fetchingId === market.id ? "animate-spin" : ""}`} />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>Fetch Now</TooltipContent>
                          </Tooltip>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => setAutoConfigMarket(market)}
                                className="text-blue-600 hover:text-blue-700 hover:bg-blue-50 w-8 h-8"
                              >
                                <Wifi className="w-3.5 h-3.5" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>Auto-Update Config</TooltipContent>
                          </Tooltip>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => openEdit(market)}
                                className="text-slate-600 hover:text-slate-700 hover:bg-slate-50 w-8 h-8"
                              >
                                <Edit2 className="w-3.5 h-3.5" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>Edit</TooltipContent>
                          </Tooltip>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => handleDelete(market.id)}
                                className="text-rose-600 hover:text-rose-700 hover:bg-rose-50 w-8 h-8"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>Delete</TooltipContent>
                          </Tooltip>
                        </div>
                      </TableCell>
                    </TableRow>

                    {/* Mobile View - Card Layout */}
                    <TableRow key={`mobile-${market.id}`} className="lg:hidden block border-b mb-4">
                      <TableCell className="block p-4 space-y-3">
                        <div className="flex justify-between items-start mb-3">
                          <div>
                            <h3 className="font-semibold text-lg text-foreground">{market.name}</h3>
                            <div className="flex items-center gap-1.5 text-sm text-muted-foreground mt-1">
                              <Clock className="w-3.5 h-3.5" />
                              <span>{formatTime12Hour(market.openTime)} – {formatTime12Hour(market.closeTime)}</span>
                            </div>
                          </div>
                          <Badge
                            variant={isActive ? "default" : "secondary"}
                            className={isActive ? "bg-emerald-500 hover:bg-emerald-600" : ""}
                          >
                            {isActive ? "Active" : "Closed"}
                          </Badge>
                        </div>

                        <div className="grid grid-cols-2 gap-2 bg-muted/50 p-3 rounded-lg">
                          <div>
                            <p className="text-xs font-medium text-muted-foreground mb-1">Current Results</p>
                            <div className="font-mono font-semibold tracking-widest text-primary text-sm">
                              {currentResults[market.id]?.open || "***"}
                              <br />
                              {currentResults[market.id]?.jodi || "**"}
                              <br />
                              {currentResults[market.id]?.close || "xx"}
                            </div>
                          </div>
                          <div>
                            <p className="text-xs font-medium text-muted-foreground mb-1">Live Results</p>
                            <div className="font-mono font-semibold tracking-widest text-primary text-sm">
                              {liveResults[market.id]?.open || "***"}
                              <br />
                              {liveResults[market.id]?.jodi || "**"}
                              <br />
                              {liveResults[market.id]?.close || "xx"}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center justify-between pt-2 border-t">
                          <div className="text-xs text-muted-foreground">
                            <span className="font-medium">Last Fetched:</span> {market.lastFetchedAt ? format(new Date(market.lastFetchedAt), "dd MMM, HH:mm") : "Never"}
                          </div>
                          {autoUpdate ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleToggleAutoUpdate(market)}
                              disabled={togglingAutoUpdate === market.id}
                              className="bg-blue-500 hover:bg-blue-600 text-white gap-1 text-xs h-6"
                            >
                              <Wifi className="w-3 h-3" /> ON
                            </Button>
                          ) : (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleToggleAutoUpdate(market)}
                              disabled={togglingAutoUpdate === market.id}
                              className="gap-1 text-xs h-6"
                            >
                              <WifiOff className="w-3 h-3" /> OFF
                            </Button>
                          )}
                        </div>

                        <div className="space-y-2 pt-2 border-t">
                          <p className="text-xs font-medium text-muted-foreground">Source URL:</p>
                          {editingSourceUrl?.id === market.id ? (
                            <div className="flex gap-2 items-center">
                              <Input
                                value={editingSourceUrl.value}
                                onChange={(e) => setEditingSourceUrl({ id: market.id, value: e.target.value })}
                                placeholder="https://example.com/results"
                                className="text-xs h-8 rounded-md flex-1"
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    handleSaveSourceUrl(market, editingSourceUrl.value);
                                  } else if (e.key === "Escape") {
                                    setEditingSourceUrl(null);
                                  }
                                }}
                                autoFocus
                              />
                              <Button
                                size="sm"
                                onClick={() => handleSaveSourceUrl(market, editingSourceUrl.value)}
                                className="h-8 px-2 text-xs"
                              >
                                Save
                              </Button>
                            </div>
                          ) : (
                            <div className="flex items-center gap-2 justify-between">
                              <div className="flex items-center gap-1.5 flex-1 min-w-0">
                                {market.sourceUrl ? (
                                  <>
                                    {market.fetchError ? (
                                      <Tooltip>
                                        <TooltipTrigger>
                                          <AlertCircle className="w-3.5 h-3.5 text-destructive flex-shrink-0" />
                                        </TooltipTrigger>
                                        <TooltipContent>{market.fetchError}</TooltipContent>
                                      </Tooltip>
                                    ) : market.lastFetchedAt ? (
                                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 flex-shrink-0" />
                                    ) : null}
                                    <span className="text-xs text-muted-foreground truncate font-mono">{market.sourceUrl}</span>
                                  </>
                                ) : (
                                  <span className="text-xs text-muted-foreground italic">Not configured</span>
                                )}
                              </div>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setEditingSourceUrl({ id: market.id, value: market.sourceUrl || "" })}
                                className="h-6 w-6 p-0"
                              >
                                <Edit2 className="w-3 h-3" />
                              </Button>
                            </div>
                          )}
                        </div>

                        <div className="flex gap-1.5 pt-2 border-t">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => handleFetchNow(market)}
                            disabled={fetchingId === market.id}
                            className="flex-1 text-emerald-600 hover:text-emerald-700 hover:bg-emerald-50 text-xs h-8"
                          >
                            <RefreshCw className={`w-3.5 h-3.5 mr-1 ${fetchingId === market.id ? "animate-spin" : ""}`} />
                            Fetch
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setAutoConfigMarket(market)}
                            className="flex-1 text-blue-600 hover:text-blue-700 hover:bg-blue-50 text-xs h-8"
                          >
                            <Wifi className="w-3.5 h-3.5 mr-1" />
                            Config
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => openEdit(market)}
                            className="flex-1 text-slate-600 hover:text-slate-700 hover:bg-slate-50 text-xs h-8"
                          >
                            <Edit2 className="w-3.5 h-3.5 mr-1" />
                            Edit
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => handleDelete(market.id)}
                            className="flex-1 text-rose-600 hover:text-rose-700 hover:bg-rose-50 text-xs h-8"
                          >
                            <Trash2 className="w-3.5 h-3.5 mr-1" />
                            Delete
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  </>
                );
              })}
              {(!filteredMarkets || filteredMarkets.length === 0) && (
                <TableRow>
                  <TableCell colSpan={9} className="text-center py-12 text-muted-foreground">
                    {searchQuery ? "No markets found matching your search." : "No markets found. Add your first market."}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </Card>

      {dialogOpen && <MarketDialog open={dialogOpen} setOpen={setDialogOpen} market={editingMarket} />}
      {autoConfigMarket && (
        <AutoConfigDialog
          open={!!autoConfigMarket}
          setOpen={(v) => !v && setAutoConfigMarket(null)}
          market={autoConfigMarket}
        />
      )}
    </div>
  );
}
