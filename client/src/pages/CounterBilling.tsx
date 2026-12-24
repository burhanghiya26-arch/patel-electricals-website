    reader.readAsDataURL(blob);
  });
};

function CounterBilling() {
  const { user, isAuthenticated } = useAuth();
  const [, setLocation] = useLocation();
  const utils = trpc.useUtils();
  const enabled = isAuthenticated && user?.role === "admin";
  const products = trpc.counterBilling.products.useQuery(undefined, { enabled });
  const recent = trpc.counterBilling.recent.useQuery({ limit: 20 }, { enabled });
  const duePayments = trpc.counterBilling.duePayments.useQuery({ limit: 100 }, { enabled });
  const [customerSearch, setCustomerSearch] = useState("");
  const [selectedCustomer, setSelectedCustomer] = useState<SelectedCounterCustomer | null>(null);
  const customerLookup = trpc.counterBilling.customerLookup.useQuery(
    { search: customerSearch.trim() },
    { enabled: enabled && customerSearch.trim().length >= 2 },
  );
  const selectedCustomerHistory = trpc.counterBilling.customerHistory.useQuery(
    { phone: selectedCustomer?.phone || undefined, name: selectedCustomer?.name || undefined },
    { enabled: enabled && Boolean(selectedCustomer) },
  );
  const [reportDate, setReportDate] = useState(indiaDate);
  const [reportMonth, setReportMonth] = useState(() => indiaDate().slice(0, 7));
  const dateSummary = trpc.counterBilling.dateSummary.useQuery({ date: reportDate }, { enabled });
  const monthSummary = trpc.counterBilling.monthSummary.useQuery({ month: reportMonth }, { enabled });
  const [selectedBillId, setSelectedBillId] = useState<number | null>(null);
              {isQuickSale && <div className="md:col-span-2"><Label>Private Note (optional)</Label><Input placeholder="Example: Counter par 2 switch sale" value={customer.notes} onChange={event => setCustomer(current => ({ ...current, notes: event.target.value }))} /></div>}
          </CardContent></Card>

          <Card><CardHeader><CardTitle>Add Shop Product</CardTitle></CardHeader><CardContent className="space-y-3"><div className="relative"><Search className="absolute left-3 top-3 h-4 w-4 text-muted-foreground" /><Input className="pl-9" placeholder="Product ya part number search karein" value={search} onChange={event => { setSearch(event.target.value); setProductPage(0); }} /></div><div className="grid gap-2 sm:grid-cols-2">{visibleProducts.map(product => <button key={product.id} type="button" className="flex items-center justify-between rounded-lg border p-3 text-left hover:bg-muted disabled:opacity-50" disabled={Number(product.quantityInStock || 0) < 1} onClick={() => addProduct(product)}><span><span className="block font-medium">{product.name}</span><span className="text-xs text-muted-foreground">#{product.partNumber} · Stock: {product.quantityInStock || 0}</span></span><span className="font-semibold text-emerald-700">{money(Number(product.counterPrice ?? product.basePrice))}</spa

          <Card><CardHeader><CardTitle>Bill Items</CardTitle></CardHeader><CardContent className="space-y-3">{!lines.length && <p className="py-5 text-center text-sm text-muted-foreground">Product ya work charge add karke bill banayein.</p>}{lines.map((line, index) => { const lineTotal = rounded(line.unitPrice * line.quantity); const belowCost = line.unitPrice < line.purchaseCost; return <div key={line.id} className="rounded-lg border p-3"><div className="mb-3 flex items-start justify-between gap-2"><div><p className="text-xs text-muted-foreground">#{index + 1} · {sourceLabel[line.sourceType]}</p>{line.sourceType === "shop_stock" && <p className="text-xs text-muted-foreground">Normal counter rate: {money(line.normalRate)} · Available stock: {line.stock}</p>}</div><Button type="button" variant="ghost" size="icon" onClick={() => setLines(current => current.filter(item => item.id !== line.id))} aria-label="Remove item"><Trash2 className="h-4 w-4" /></Button></div><div className="grid grid
        </div>

        <div className="space-y-6"><Card className="xl:sticky xl:top-4"><CardHeader><CardTitle className="flex items-center gap-2"><ReceiptText className="h-5 w-5" /> {editingBillId ? "Edit Bill" : isQuickSale ? "Quick Sale Summary" : "Bill Summary"}</CardTitle></CardHeader><CardContent className="space-y-3">{editingBillId && <div className="flex items-center justify-between rounded-md bg-amber-50 p-3 text-sm text-amber-800"><span>Editing saved invoice. Stock will update safely.</span><Button type="button" variant="ghost" size="sm" onClick={clearDraft}><X className="mr-1 h-4 w-4" /> Cancel</Button></div>}<SummaryRow label="Normal counter value" value={money(listedAmount)} />{listedAmount > totalAmount && <SummaryRow label="Negotiated discount" value={`− ${money(listedAmount - totalAmount)}`} tone="text-orange-600" />}<SummaryRow label="Bill total" value={money(totalAmount)} bold />{isQuickSale ? <div className="rounded-md bg-emerald-50 p-3 text-sm text-emerald-800">Quick sale is fully 
          <Card><CardHeader><CardTitle>Recent Bills</CardTitle></CardHeader><CardContent className="space-y-2">{!recent.data?.length && <p className="text-sm text-muted-foreground">Abhi counter bill nahi bana.</p>}{recent.data?.map(bill => <div key={bill.id} className={`flex items-center justify-between gap-3 rounded-md border p-3 ${selectedBillId === bill.id ? "border-primary bg-primary/5" : ""}`}><button type="button" onClick={() => { setSelectedBillId(bill.id); setLastBill(null); }} className="min-w-0 flex-1 text-left"><span className="block truncate font-medium">{bill.billNumber}</span><span className="block truncate text-xs text-muted-foreground">{bill.customerName || "Walk-in Customer"} · {new Date(bill.createdAt).toLocaleDateString("en-IN")}</span><span className="font-semibold">{money(Number(bill.totalAmount))}</span></button><Button type="button" size="sm" variant="outline" onClick={() => { setSelectedBillId(bill.id); setLastBill(null); }}><Eye className="mr-1 h-4 w-4" /> Open
        </div>
      </div>
    </main>
  </div>;
}

function Stat({ label, value }: { label: string; value: string }) {
  return <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 text-xl font-bold">{value}</p></CardContent></Card>;
}

function ReportValue({ label, value }: { label: string; value: string }) {
  return <div className="rounded-md bg-muted/60 p-3"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 font-bold">{value}</p></div>;
}

function SummaryRow({ label, value, tone = "", bold = false }: { label: string; value: string; tone?: string; bold?: boolean }) {
  const invoiceStat = ["Received", "Balance", "Private Profit"].includes(label);
  if (invoiceStat) {
    return <div className={`rounded-md border bg-muted/30 p-3 text-sm ${bold ? "font-bold" : ""} ${tone}`}><span className="block text-xs text-muted-foreground">{label}</span><span className="mt-1 block text-lg font-bold">{value}</span></div>;
  }
  return <div className={`flex items-center justify-between text-sm ${bold ? "font-bold" : ""} ${tone}`}><span>{label}</span><span>{value}</span></div>;
}

export { CounterBilling };
export { CounterBilling as default };

