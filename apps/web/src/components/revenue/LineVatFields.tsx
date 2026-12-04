import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { amountIncludesVat, calculateVatAmount, lineVatPatch, normalizeVatRate, type LineVatEdit } from "@/lib/revenue-vat";

const vnd = (value: number) => `${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 2 }).format(value)} đ`;

type Props = {
  line: { vat_rate: number | string | null; vat_rate_overridden: boolean; raw_payload: unknown };
  gross: string;
  value: LineVatEdit;
  onChange: (next: LineVatEdit) => void;
};

/** VAT %, Tiền VAT and Thành tiền inside the revenue line edit dialogs. */
export function LineVatFields({ line, gross, value, onChange }: Props) {
  const grossNumber = Number(String(gross).replace(/,/g, "").trim()) || 0;
  const included = amountIncludesVat(line.raw_payload);
  const current = normalizeVatRate(line.vat_rate);
  const shownRate = value.mode === "set" ? value.input : value.mode === "keep" ? (current === null ? "" : String(current)) : "";
  const rate = value.mode === "reset" ? null : normalizeVatRate(shownRate);
  const vat = included ? 0 : calculateVatAmount(grossNumber, rate);
  const invalid = value.mode === "set" && lineVatPatch(value) === null;

  if (included) {
    return (
      <div className="col-span-full rounded-md border bg-muted/40 p-3 text-sm" data-line-vat="included">
        <p className="font-medium">Số tiền đã gồm VAT</p>
        <p className="text-muted-foreground">Không cộng thêm VAT. Thành tiền: {vnd(grossNumber)}</p>
      </div>
    );
  }

  return (
    <div className="col-span-full grid grid-cols-1 gap-3 sm:grid-cols-3" data-line-vat="fields">
      <div className="min-w-0 space-y-2">
        <Label htmlFor="line-vat-rate">VAT %</Label>
        <Input
          id="line-vat-rate"
          inputMode="decimal"
          value={shownRate}
          placeholder={value.mode === "reset" ? "Theo khách" : "Không VAT"}
          aria-invalid={invalid || undefined}
          onChange={(event) => onChange({ mode: "set", input: event.target.value })}
        />
      </div>
      <div className="min-w-0 space-y-2">
        <Label>Tiền VAT</Label>
        <Input readOnly aria-readonly="true" className="bg-muted/40" value={value.mode === "reset" ? "Tính khi lưu" : vnd(vat)} />
      </div>
      <div className="min-w-0 space-y-2">
        <Label>Thành tiền</Label>
        <Input readOnly aria-readonly="true" className="bg-muted/40 font-semibold" value={value.mode === "reset" ? "Tính khi lưu" : vnd(grossNumber + vat)} />
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground sm:col-span-3">
        {invalid ? <span className="text-destructive">VAT phải là số từ 0 đến 100.</span> : null}
        <span>
          {value.mode === "reset"
            ? "Sẽ dùng lại mức VAT cài cho khách."
            : value.mode === "set" || line.vat_rate_overridden
              ? "Mức riêng của dòng này."
              : "Đang theo mức cài cho khách. Để trống = không VAT."}
        </span>
        {value.mode === "keep" && line.vat_rate_overridden ? (
          <Button type="button" variant="outline" size="sm" className="h-8 text-xs" onClick={() => onChange({ mode: "reset", input: "" })}>
            Dùng mức của khách
          </Button>
        ) : null}
        {value.mode !== "keep" ? (
          <Button type="button" variant="ghost" size="sm" className="h-8 text-xs" onClick={() => onChange({ mode: "keep", input: "" })}>
            Hoàn tác
          </Button>
        ) : null}
      </div>
    </div>
  );
}
