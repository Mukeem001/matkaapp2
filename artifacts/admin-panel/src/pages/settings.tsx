import { useEffect, useState } from "react";
import { useGetSettings, useUpdateSettings, getGetSettingsQueryKey } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";

import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { Loader2, Smartphone, Download, Trash2, FileUp, Key, AlertCircle } from "lucide-react";

// Admin panel base URL
const API_BASE_URL = import.meta.env.DEV ? "" : (import.meta.env.VITE_API_URL || "http://localhost:3000");

const isTwoDecimalNumber = (value: number) => Math.abs(value * 100 - Math.round(value * 100)) < 0.000001;
const instantDepositAmount = z.number()
  .finite()
  .min(0.01)
  .max(1_000_000)
  .refine(isTwoDecimalNumber, "Use at most two decimal places");

const settingsSchema = z.object({
  appName: z.string().min(1),
  supportPhone: z.string().optional(),
  telegramLink: z.string().optional(),
  downloadLink: z.string().optional(),
  newVersionLink: z.string().optional(),
  upiId: z.string().optional(),
  bankName: z.string().optional(),
  bankAccountNumber: z.string().optional(),
  bankIfscCode: z.string().optional(),
  qrCodeUrl: z.string().optional(),
  instantDepositMinAmount: instantDepositAmount,
  instantDepositMaxAmount: instantDepositAmount,
  instantDepositBonusPercent: z.number()
    .finite()
    .min(0)
    .max(100)
    .refine(isTwoDecimalNumber, "Use at most two decimal places"),
}).refine((data) => data.instantDepositMaxAmount >= data.instantDepositMinAmount, {
  message: "Maximum amount must be greater than or equal to minimum amount",
  path: ["instantDepositMaxAmount"],
});

type SettingsForm = z.infer<typeof settingsSchema>;

const credentialsSchema = z.object({
  newUsername: z.string().min(3, "Username must be at least 3 characters").optional().or(z.literal("")),
  currentPassword: z.string().min(1, "Current password is required"),
  newPassword: z.string().min(6, "New password must be at least 6 characters").optional().or(z.literal("")),
  confirmPassword: z.string().optional().or(z.literal("")),
}).refine((data) => {
  if (data.newPassword && !data.confirmPassword) return false;
  if (!data.newPassword && data.confirmPassword) return false;
  return true;
}, {
  message: "Passwords don't match",
  path: ["confirmPassword"],
}).refine((data) => {
  if (data.newPassword && data.confirmPassword) {
    return data.newPassword === data.confirmPassword;
  }
  return true;
}, {
  message: "Passwords don't match",
  path: ["confirmPassword"],
});

type CredentialsForm = z.infer<typeof credentialsSchema>;

interface ApkFile {
  id: number;
  filename: string;
  filepath: string;
  filesize: string;
  versionCode: string;
  versionName: string;
  isActive: string;
  createdAt: string;
}

export default function Settings() {
  const { data: settings, isLoading } = useGetSettings();
  const { mutate: update, isPending } = useUpdateSettings();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [apkFiles, setApkFiles] = useState<ApkFile[]>([]);
  const [loadingApk, setLoadingApk] = useState(false);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [newApkVersion, setNewApkVersion] = useState({ versionCode: "1", versionName: "1.0.0" });
  const [showCredentialsForm, setShowCredentialsForm] = useState(false);
  const [credentialsLoading, setCredentialsLoading] = useState(false);
  const [currentAdmin, setCurrentAdmin] = useState<{ id: number; email: string; name: string } | null>(null);
  const [loadingAdmin, setLoadingAdmin] = useState(false);

  const form = useForm<SettingsForm>({
    resolver: zodResolver(settingsSchema),
    defaultValues: {
      instantDepositMinAmount: 10,
      instantDepositMaxAmount: 99_999,
      instantDepositBonusPercent: 5,
    },
  });

  const credentialsForm = useForm<CredentialsForm>({
    resolver: zodResolver(credentialsSchema),
    defaultValues: {
      newUsername: "",
      currentPassword: "",
      newPassword: "",
      confirmPassword: "",
    },
  });

  // Fetch current admin info
  const fetchCurrentAdmin = async () => {
    setLoadingAdmin(true);
    try {
      const token = localStorage.getItem("token");
      const response = await fetch(`${API_BASE_URL}/api/auth/me`, {
        method: "GET",
        headers: {
          "Authorization": token ? `Bearer ${token}` : "",
          "Content-Type": "application/json",
        },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      setCurrentAdmin(data);
    } catch (error) {
      console.error("Error loading admin info:", error);
    }
    setLoadingAdmin(false);
  };

  // Fetch APK Files
  const fetchApkFiles = async () => {
    setLoadingApk(true);
    try {
      const token = localStorage.getItem("token");
      const response = await fetch(`${API_BASE_URL}/api/apk-files`, {
        method: "GET",
        headers: {
          "Authorization": token ? `Bearer ${token}` : "",
          "Content-Type": "application/json",
        },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      setApkFiles(Array.isArray(data) ? data : []);
    } catch (error) {
      console.error("Error loading APK files:", error);
      toast({ title: "Error loading APK files", variant: "destructive" });
      setApkFiles([]);
    }
    setLoadingApk(false);
  };

  // Handle APK File Upload
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.name.endsWith(".apk")) {
      toast({ title: "Only APK files are allowed", variant: "destructive" });
      return;
    }

    setUploadingFile(true);
    const formData = new FormData();
    formData.append("file", file);
    formData.append("versionCode", newApkVersion.versionCode);
    formData.append("versionName", newApkVersion.versionName);

    try {
      const token = localStorage.getItem("token");
      const response = await fetch(`${API_BASE_URL}/api/apk-files`, {
        method: "POST",
        headers: {
          "Authorization": token ? `Bearer ${token}` : "",
        },
        body: formData,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      toast({ title: "APK file uploaded successfully" });
      setNewApkVersion({ versionCode: "1", versionName: "1.0.0" });
      // Reset file input
      const fileInput = document.getElementById("apk-upload") as HTMLInputElement;
      if (fileInput) fileInput.value = "";
      await fetchApkFiles();
    } catch (error) {
      console.error("Error uploading APK file:", error);
      toast({ title: "Error uploading APK file", variant: "destructive" });
    }
    setUploadingFile(false);
  };

  // Delete APK File
  const handleDeleteApk = async (id: number) => {
    if (!confirm("Are you sure you want to delete this APK file?")) return;
    try {
      const token = localStorage.getItem("token");
      const response = await fetch(`${API_BASE_URL}/api/apk-files/${id}`, {
        method: "DELETE",
        headers: {
          "Authorization": token ? `Bearer ${token}` : "",
          "Content-Type": "application/json",
        },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      toast({ title: "APK file deleted successfully" });
      await fetchApkFiles();
    } catch (error) {
      console.error("Error deleting APK file:", error);
      toast({ title: "Error deleting APK file", variant: "destructive" });
    }
  };

  useEffect(() => {
    if (settings) {
      form.reset({
        appName: settings.appName,
        supportPhone: settings.supportPhone || "",
        telegramLink: settings.telegramLink || "",
        downloadLink: settings.downloadLink || "",
        newVersionLink: settings.newVersionLink || "",
        upiId: settings.upiId || "",
        bankName: settings.bankName || "",
        bankAccountNumber: settings.bankAccountNumber || "",
        bankIfscCode: settings.bankIfscCode || "",
        qrCodeUrl: settings.qrCodeUrl || "",
        instantDepositMinAmount: settings.instantDepositMinAmount ?? 10,
        instantDepositMaxAmount: settings.instantDepositMaxAmount ?? 99_999,
        instantDepositBonusPercent: settings.instantDepositBonusPercent ?? 5,
      });
    }
    fetchApkFiles();
    fetchCurrentAdmin();
  }, [settings, form]);

  const handleCredentialsSubmit = async (data: CredentialsForm) => {
    if (!data.currentPassword) {
      toast({ 
        title: "Error",
        description: "Current password is required",
        variant: "destructive" 
      });
      return;
    }

    if (!data.newUsername && !data.newPassword) {
      toast({ 
        title: "Error",
        description: "Please provide at least a new username or new password",
        variant: "destructive" 
      });
      return;
    }

    setCredentialsLoading(true);
    try {
      const token = localStorage.getItem("token");
      if (!token) {
        throw new Error("No authentication token found. Please log in again.");
      }

      const response = await fetch(`${API_BASE_URL}/api/auth/change-credentials`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`,
        },
        body: JSON.stringify({
          newUsername: data.newUsername || undefined,
          currentPassword: data.currentPassword,
          newPassword: data.newPassword || undefined,
        }),
      });

      const responseData = await response.json().catch(() => ({
        error: "Invalid response from server"
      }));

      if (!response.ok) {
        throw new Error(responseData.error || responseData.message || `HTTP ${response.status}`);
      }

      toast({ 
        title: "Success!",
        description: "Credentials updated successfully" 
      });
      
      // Refresh admin info
      await fetchCurrentAdmin();
      
      setShowCredentialsForm(false);
      credentialsForm.reset();
    } catch (error) {
      console.error("Error updating credentials:", error);
      toast({ 
        title: "Error updating credentials",
        description: (error as Error).message,
        variant: "destructive" 
      });
    }
    setCredentialsLoading(false);
  };

  const onSubmit = (data: SettingsForm) => {
    update({ data: data as any }, {
      onSuccess: () => {
        toast({ title: "Settings saved successfully" });
        queryClient.invalidateQueries({ queryKey: getGetSettingsQueryKey() });
      }
    });
  };

  if (isLoading) return <div className="animate-pulse h-96 bg-muted rounded-2xl" />;

  return (
    <div className="space-y-4 max-w-6xl">
      <div>
        <h2 className="text-2xl font-display font-bold">Global Settings</h2>
        <p className="text-muted-foreground mt-1">Configure app details, instant deposits, and APK management.</p>
      </div>

      {/* Account Credentials Section */}
      <Card className="shadow-sm border-border/50 border-amber-200 bg-amber-50/30">
        <CardHeader className="bg-amber-100/40 border-b border-amber-200">
          <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-center gap-2 text-amber-900">
              <Key className="w-5 h-5" />
              <div>
                <CardTitle>Account Credentials</CardTitle>
                <CardDescription className="text-amber-800">View and update your admin credentials</CardDescription>
              </div>
            </div>
            <Button
              variant="outline"
              onClick={() => setShowCredentialsForm(!showCredentialsForm)}
              className="w-full border-amber-200 hover:bg-amber-100 sm:w-auto"
            >
              {showCredentialsForm ? "Cancel" : "Change Credentials"}
            </Button>
          </div>
        </CardHeader>

        {/* Current Credentials Display */}
        {!showCredentialsForm && (
          <CardContent className="p-6 space-y-4">
            {loadingAdmin ? (
              <div className="flex justify-center py-8">
                <Loader2 className="w-5 h-5 animate-spin text-amber-600" />
              </div>
            ) : currentAdmin ? (
              <div className="space-y-3">
                <div className="p-4 rounded-lg border border-amber-200 bg-white">
                  <Label className="text-xs text-amber-700 font-semibold uppercase">Current Username</Label>
                  <p className="text-lg font-semibold text-foreground mt-1">{currentAdmin.name}</p>
                </div>
                <div className="p-4 rounded-lg border border-amber-200 bg-white">
                  <Label className="text-xs text-amber-700 font-semibold uppercase">Email (Login ID)</Label>
                  <p className="text-sm sm:text-lg font-mono text-foreground mt-1 break-all">{currentAdmin.email}</p>
                </div>
                <div className="p-4 rounded-lg border border-amber-200 bg-white">
                  <Label className="text-xs text-amber-700 font-semibold uppercase">Password</Label>
                  <p className="text-lg font-semibold text-foreground mt-1">••••••••</p>
                  <p className="text-xs text-muted-foreground mt-1">Password is encrypted and cannot be displayed</p>
                </div>
              </div>
            ) : null}
          </CardContent>
        )}

        {/* Change Credentials Form */}
        {showCredentialsForm && (
          <CardContent className="p-6">
            <form onSubmit={credentialsForm.handleSubmit(handleCredentialsSubmit)} className="space-y-4">
              <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 flex gap-2">
                <AlertCircle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
                <p className="text-sm text-amber-800">Enter your current password to make any changes. Make sure to remember your new credentials.</p>
              </div>
              
              <div className="space-y-2">
                <Label>Current Password <span className="text-destructive">*</span></Label>
                <Input 
                  type="password"
                  {...credentialsForm.register("currentPassword")} 
                  placeholder="Enter your current password"
                  className="rounded-xl bg-white"
                  autoComplete="current-password"
                />
                {credentialsForm.formState.errors.currentPassword && (
                  <p className="text-xs text-destructive">{credentialsForm.formState.errors.currentPassword.message}</p>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>New Username (optional)</Label>
                  <Input 
                    {...credentialsForm.register("newUsername")} 
                    placeholder="Leave blank to keep current username"
                    className="rounded-xl bg-white"
                    autoComplete="off"
                  />
                  {credentialsForm.formState.errors.newUsername && (
                    <p className="text-xs text-destructive">{credentialsForm.formState.errors.newUsername.message}</p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>New Password (optional)</Label>
                  <Input 
                    type="password"
                    {...credentialsForm.register("newPassword")} 
                    placeholder="Leave blank to keep current password"
                    className="rounded-xl bg-white"
                    autoComplete="new-password"
                  />
                  {credentialsForm.formState.errors.newPassword && (
                    <p className="text-xs text-destructive">{credentialsForm.formState.errors.newPassword.message}</p>
                  )}
                </div>
                <div className="space-y-2">
                  <Label>Confirm New Password (optional)</Label>
                  <Input 
                    type="password"
                    {...credentialsForm.register("confirmPassword")} 
                    placeholder="Re-enter new password"
                    className="rounded-xl bg-white"
                    autoComplete="new-password"
                  />
                  {credentialsForm.formState.errors.confirmPassword && (
                    <p className="text-xs text-destructive">{credentialsForm.formState.errors.confirmPassword.message}</p>
                  )}
                </div>
              </div>

              <div className="flex gap-3 justify-end pt-4 border-t border-amber-200">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setShowCredentialsForm(false);
                    credentialsForm.reset();
                  }}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  className="btn-primary-gradient"
                  disabled={credentialsLoading}
                >
                  {credentialsLoading ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                  Update Credentials
                </Button>
              </div>
            </form>
          </CardContent>
        )}
      </Card>

      <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
        <Card className="shadow-sm border-border/50">
          <CardHeader className="bg-muted/20 border-b border-border/50 py-3">
            <div className="flex items-center gap-2 text-primary">
              <Smartphone className="w-5 h-5" />
              <CardTitle>App Information</CardTitle>
            </div>
            <CardDescription>General application details shown to users.</CardDescription>
          </CardHeader>
          <CardContent className="p-4 grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label>Application Name</Label>
              <Input {...form.register("appName")} className="h-9 rounded-lg bg-card" />
            </div>
            <div className="space-y-1.5">
              <Label>Support WhatsApp/Phone</Label>
              <Input {...form.register("supportPhone")} className="h-9 rounded-lg bg-card" placeholder="+91 9999999999" />
            </div>
            <div className="space-y-1.5">
              <Label>Telegram Link</Label>
              <Input {...form.register("telegramLink")} className="h-9 rounded-lg bg-card" placeholder="https://t.me/your-channel" />
            </div>
            <div className="space-y-1.5">
              <Label>Download Link</Label>
              <Input {...form.register("downloadLink")} className="h-9 rounded-lg bg-card" placeholder="https://example.com/app.apk" />
            </div>
            <div className="space-y-1.5">
              <Label>Update New Version Link</Label>
              <Input {...form.register("newVersionLink")} className="h-9 rounded-lg bg-card" placeholder="https://example.com/latest-version" />
            </div>
          </CardContent>
        </Card>

        <Card className="shadow-sm border-border/50">
          <CardHeader className="bg-muted/20 border-b border-border/50 py-3">
            <CardTitle>Instant Deposit</CardTitle>
            <CardDescription>Set deposit limits and the bonus credited after gateway confirmation.</CardDescription>
          </CardHeader>
          <CardContent className="p-4 grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="instant-deposit-min">Minimum Amount (₹)</Label>
              <Input
                id="instant-deposit-min"
                type="number"
                min="0.01"
                step="0.01"
                className="h-9 rounded-lg"
                {...form.register("instantDepositMinAmount", { valueAsNumber: true })}
              />
              {form.formState.errors.instantDepositMinAmount && (
                <p className="text-xs text-destructive">{form.formState.errors.instantDepositMinAmount.message}</p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="instant-deposit-max">Maximum Amount (₹)</Label>
              <Input
                id="instant-deposit-max"
                type="number"
                min="0.01"
                max="1000000"
                step="0.01"
                className="h-9 rounded-lg"
                {...form.register("instantDepositMaxAmount", { valueAsNumber: true })}
              />
              {form.formState.errors.instantDepositMaxAmount && (
                <p className="text-xs text-destructive">{form.formState.errors.instantDepositMaxAmount.message}</p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="instant-deposit-bonus">Bonus (%)</Label>
              <Input
                id="instant-deposit-bonus"
                type="number"
                min="0"
                max="100"
                step="0.01"
                className="h-9 rounded-lg"
                {...form.register("instantDepositBonusPercent", { valueAsNumber: true })}
              />
              {form.formState.errors.instantDepositBonusPercent && (
                <p className="text-xs text-destructive">{form.formState.errors.instantDepositBonusPercent.message}</p>
              )}
              <p className="text-xs text-muted-foreground">Bonus is credited to the non-withdrawable bonus balance.</p>
            </div>
          </CardContent>
        </Card>

        <div className="flex justify-end">
          <Button type="submit" className="btn-primary-gradient h-10 px-6" disabled={isPending}>
            {isPending ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
            Save Settings
          </Button>
        </div>
      </form>

      {/* APK Files Section */}
      <Card className="shadow-sm border-border/50">
        <CardHeader className="bg-muted/20 border-b border-border/50 py-3">
          <div className="flex items-center gap-2 text-primary">
            <Download className="w-5 h-5" />
            <CardTitle>APK File Management</CardTitle>
          </div>
          <CardDescription>Upload and manage application APK files for distribution</CardDescription>
        </CardHeader>
        <CardContent className="p-4 space-y-4">
          {/* Upload APK File */}
          <div className="border-b border-border/50 pb-4 space-y-3">
            <h4 className="font-semibold flex items-center gap-2">
              <FileUp className="w-4 h-4" /> Upload New APK
            </h4>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="space-y-1.5">
                <Label>Version Code</Label>
                <Input
                  placeholder="e.g. 2"
                  value={newApkVersion.versionCode}
                  onChange={(e) => setNewApkVersion({ ...newApkVersion, versionCode: e.target.value })}
                  className="h-9 rounded-lg bg-card"
                  type="number"
                />
              </div>
              <div className="space-y-1.5">
                <Label>Version Name</Label>
                <Input
                  placeholder="e.g. 1.0.1"
                  value={newApkVersion.versionName}
                  onChange={(e) => setNewApkVersion({ ...newApkVersion, versionName: e.target.value })}
                  className="h-9 rounded-lg bg-card"
                />
              </div>
              <div className="space-y-1.5">
                <Label>APK File</Label>
                <div className="relative">
                  <input
                    type="file"
                    accept=".apk"
                    onChange={handleFileUpload}
                    disabled={uploadingFile}
                    className="sr-only"
                    id="apk-upload"
                  />
                  <label
                    htmlFor="apk-upload"
                    className="flex h-9 items-center justify-center px-4 rounded-lg border-2 border-dashed cursor-pointer hover:bg-muted/50 transition-colors"
                  >
                    {uploadingFile ? (
                      <Loader2 className="w-5 h-5 animate-spin" />
                    ) : (
                      <>
                        <FileUp className="w-5 h-5 mr-2" />
                        Choose File
                      </>
                    )}
                  </label>
                </div>
              </div>
            </div>
          </div>

          {/* APK Files List */}
          {loadingApk ? (
            <div className="text-center py-5">
              <Loader2 className="w-6 h-6 animate-spin mx-auto" />
            </div>
          ) : !Array.isArray(apkFiles) || apkFiles.length === 0 ? (
            <div className="text-center py-5 text-sm text-muted-foreground">
              No APK files uploaded yet
            </div>
          ) : (
            <div className="space-y-3">
              {(apkFiles as any[]).map((file) => (
                <div
                  key={file.id}
                  className="p-4 rounded-lg border border-border/50 bg-muted/20"
                >
                  <div className="flex items-start justify-between">
                    <div className="flex-1">
                      <h5 className="font-semibold">{file.filename}</h5>
                      <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mt-2 text-sm text-muted-foreground">
                        <p>Version: {file.versionName} (Code: {file.versionCode})</p>
                        <p>Size: {(parseInt(file.filesize) / 1024 / 1024).toFixed(2)} MB</p>
                        <p>Status: {file.isActive === "true" ? "Active" : "Inactive"}</p>
                        <p>{new Date(file.createdAt).toLocaleDateString()}</p>
                      </div>
                    </div>
                    <div className="flex gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        asChild
                      >
                        <a href={file.filepath} download className="text-blue-600 hover:text-blue-700 hover:bg-blue-50">
                          <Download className="w-4 h-4" />
                        </a>
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => handleDeleteApk(file.id)}
                        className="text-red-600 hover:text-red-700 hover:bg-red-50"
                      >
                        <Trash2 className="w-4 h-4" />
                      </Button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
