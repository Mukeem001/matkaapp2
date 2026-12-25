import { useEffect, useState } from "react";
import { Gift, Loader2 } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";

const API_BASE_URL = import.meta.env.DEV ? "" : (import.meta.env.VITE_API_URL || "http://localhost:3000");

export default function ReferralSettings() {
  const [referralBonusAmount, setReferralBonusAmount] = useState("0");
  const [referralJoiningBonusAmount, setReferralJoiningBonusAmount] = useState("0");
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const { toast } = useToast();

  useEffect(() => {
    const loadSettings = async () => {
      try {
        const token = localStorage.getItem("token");
        const response = await fetch(`${API_BASE_URL}/api/settings/referral-bonus`, {
          headers: { Authorization: token ? `Bearer ${token}` : "" },
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
        setReferralBonusAmount(String(result.referralBonusAmount ?? 0));
        setReferralJoiningBonusAmount(String(result.referralJoiningBonusAmount ?? 0));
      } catch (error) {
        toast({
          title: "Could not load referral settings",
          description: error instanceof Error ? error.message : "Unexpected error",
          variant: "destructive",
        });
      } finally {
        setIsLoading(false);
      }
    };

    void loadSettings();
  }, [toast]);

  const saveSettings = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const referrerAmount = Number(referralBonusAmount);
    const joiningAmount = Number(referralJoiningBonusAmount);
    if (
      !Number.isFinite(referrerAmount)
      || referrerAmount < 0
      || referrerAmount > 9999999999.99
      || !Number.isFinite(joiningAmount)
      || joiningAmount < 0
      || joiningAmount > 9999999999.99
    ) {
      toast({ title: "Enter valid non-negative bonus amounts", variant: "destructive" });
      return;
    }

    setIsSaving(true);
    try {
      const token = localStorage.getItem("token");
      const response = await fetch(`${API_BASE_URL}/api/settings/referral-bonus`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: token ? `Bearer ${token}` : "",
        },
        body: JSON.stringify({
          referralBonusAmount: referrerAmount,
          referralJoiningBonusAmount: joiningAmount,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
      setReferralBonusAmount(String(result.referralBonusAmount));
      setReferralJoiningBonusAmount(String(result.referralJoiningBonusAmount));
      toast({ title: "Referral settings saved" });
    } catch (error) {
      toast({
        title: "Could not save referral settings",
        description: error instanceof Error ? error.message : "Unexpected error",
        variant: "destructive",
      });
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="w-full min-w-0 space-y-4 sm:space-y-6">
      <Card>
        <CardHeader>
          <div className="flex items-center gap-3">
            <Gift className="h-5 w-5 text-primary" />
            <div>
              <CardTitle>Referral Bonus</CardTitle>
              <CardDescription>
                Configure rewards for both the person sharing the code and the person who uses it.
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <form onSubmit={saveSettings} className="w-full max-w-md space-y-4">
            <div className="space-y-2">
              <Label htmlFor="referral-bonus-amount">Referrer reward (₹)</Label>
              <Input
                id="referral-bonus-amount"
                type="number"
                min="0"
                step="0.01"
                value={referralBonusAmount}
                onChange={(event) => setReferralBonusAmount(event.target.value)}
                disabled={isLoading || isSaving}
                required
              />
              <p className="text-sm text-muted-foreground">
                Credited to the user who shared the referral code, in the bonus wallet.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="referral-joining-bonus-amount">Referred user joining bonus (₹)</Label>
              <Input
                id="referral-joining-bonus-amount"
                type="number"
                min="0"
                step="0.01"
                value={referralJoiningBonusAmount}
                onChange={(event) => setReferralJoiningBonusAmount(event.target.value)}
                disabled={isLoading || isSaving}
                required
              />
              <p className="text-sm text-muted-foreground">
                Credited to the new user who signed up with the referral code, in the bonus wallet.
              </p>
            </div>
            <Button type="submit" className="w-full sm:w-auto" disabled={isLoading || isSaving}>
              {isSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Save referral settings
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
