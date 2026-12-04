import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { supabase } from "@/integrations/supabase/client";
import { normalizeVatRate } from "@/lib/revenue-vat";

type Props = {
  customer: { id: string; customer_name: string; vat_rate?: number | string | null; vat_effective_from?: string | null; is_npp?: boolean | null };
  canEdit: boolean;
  onSaved: () => Promise<unknown> | void;
};

const rpcDb = supabase as unknown as {
  rpc: (fn: "set_customer_vat", args: { _customer_id: string; _rate: number | null; _effective_from: string }) => PromiseLike<{ error: { message?: string } | null }>;
};

const vnDate = (value: string) => value.split("-").reverse().join("/");

/** Per-customer VAT rate and start date; saving recalculates lines from that date. */
export function CustomerVatCard({ customer, canEdit, onSaved }: Props) {
  const savedRate = normalizeVatRate(customer.vat_rate);
  const savedFrom = customer.vat_effective_from || "";
  const [rate, setRate] = useState("");
  const [from, setFrom] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setRate(savedRate === null ? "" : String(savedRate));
    setFrom(savedFrom);
    setConfirming(false);
    setError("");
  }, [customer.id, savedRate, savedFrom]);

  const trimmed = rate.trim().replace(",", ".");
  const parsed = trimmed === "" ? null : normalizeVatRate(trimmed);
  const invalid = trimmed !== "" && parsed === null;
  const changed = parsed !== savedRate || from !== savedFrom;
  const canSave = canEdit && !invalid && Boolean(from) && changed && !saving;

  const save = async () => {
    setSaving(true);
    setError("");
    const { error: rpcError } = await rpcDb.rpc("set_customer_vat", { _customer_id: customer.id, _rate: parsed, _effective_from: from });
    if (rpcError) {
      setError(rpcError.message || "Không lưu được VAT");
    } else {
      toast.success("Đã lưu VAT của khách");
      await onSaved();
    }
    setSaving(false);
    setConfirming(false);
  };

  return (
    <Card className="bg-card/80 shadow-card" data-customer-vat>
      <CardHeader className="space-y-1 px-4 py-4 md:px-6">
        <CardTitle className="text-lg">VAT của khách</CardTitle>
        <CardDescription className="text-xs md:text-sm">
          {savedRate === null
            ? savedFrom ? `Không cộng VAT từ ${vnDate(savedFrom)}.` : "Chưa cài VAT: công nợ bằng doanh thu."
            : `Đang cộng ${savedRate}% VAT cho doanh thu từ ${vnDate(savedFrom)}.`}
          {customer.is_npp ? " Đại lý của NPP dùng mức này nếu chưa có mức riêng." : ""} Chỉ cài cho khách có đơn giá chưa gồm VAT.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 px-4 pb-4 md:px-6">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,140px)_minmax(0,200px)_auto] sm:items-end">
          <div className="min-w-0 space-y-2">
            <Label htmlFor="customer-vat-rate">VAT %</Label>
            <Input id="customer-vat-rate" className="h-11 sm:h-10" inputMode="decimal" value={rate} placeholder="Không VAT" disabled={!canEdit || saving} aria-invalid={invalid || undefined}
              onChange={(event) => { setRate(event.target.value); setConfirming(false); }} />
          </div>
          <div className="min-w-0 space-y-2">
            <Label htmlFor="customer-vat-from">Áp dụng từ ngày</Label>
            <Input id="customer-vat-from" className="h-11 w-full min-w-0 [color-scheme:light] sm:h-10" type="date" value={from} disabled={!canEdit || saving}
              onChange={(event) => { setFrom(event.target.value); setConfirming(false); }} />
          </div>
          {!confirming ? (
            <Button type="button" className="h-11 sm:h-10 sm:justify-self-start" disabled={!canSave} onClick={() => setConfirming(true)}>Lưu VAT</Button>
          ) : null}
        </div>
        {invalid ? <p className="text-sm text-destructive">VAT phải là số từ 0 đến 100.</p> : null}
        {!canEdit ? <p className="text-xs text-muted-foreground">Tài khoản này chỉ xem, không sửa được VAT.</p> : null}
        {confirming ? (
          <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm" role="alert">
            <p>
              {parsed === null ? "Bỏ VAT" : `Cộng ${parsed}% VAT`} cho {customer.customer_name} từ {vnDate(from)}. Công nợ các dòng từ ngày này sẽ tính lại, kể cả dòng đã có.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" onClick={save} disabled={saving}>
                {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                Xác nhận
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setConfirming(false)} disabled={saving}>Huỷ</Button>
            </div>
          </div>
        ) : null}
        {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}
      </CardContent>
    </Card>
  );
}
