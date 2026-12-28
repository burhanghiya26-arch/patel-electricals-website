import { useMemo, useState } from "react";
import { useLocation } from "wouter";
import { Eye, FileDown, MessageCircle, Minus, Pencil, Plus, Printer, ReceiptText, Search, Smartphone, Trash2, X } from "lucide-react";
import { AdminNav } from "./AdminDashboard";
import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "sonner";

type SourceType = "shop_stock" | "outside_material" | "repair_labour" | "fitting_charge";
type SaleType = "counter" | "repair" | "site_work";
type PaymentMethod = "cash" | "upi" | "card" | "bank_transfer" | "credit";
type ItemUnit = string;
type BillLine = {
  id: string;
  productId?: number;
  sourceType: SourceType;
  description: string;
  unit: ItemUnit;
  quantity: number;
  normalRate: number;
  unitPrice: number;
  purchaseCost: number;
  stock?: number;
};
type SelectedCounterCustomer = { key: string; name: string; phone: string };

const money = (amount: number) => `₹${Number(amount || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const rounded = (amount: number) => Math.round((amount + Number.EPSILON) * 100) / 100;
const SHOP_UPI_ID = "burhanghiya26-1@oksbi";
const SHOP_UPI_NAME = "Patel Electricals";
const SHOP_BANK_NAME = "Bank of Baroda";
const SHOP_BANK_ACCOUNT_HOLDER = "Burhanuddin Fakharuddin Ghiya";
const SHOP_BANK_ACCOUNT_NUMBER = "70120100018589";
const SHOP_BANK_IFSC = "BARB0DBBGOL";
const standardUnits = ["piece", "meter", "roll", "box"] as const;
const isStandardUnit = (unit: string) => standardUnits.includes(unit.toLowerCase() as typeof standardUnits[number]);
const htmlEntities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const sourceLabel: Record<SourceType, string> = {
  shop_stock: "Shop product",
  outside_material: "Outside material — private",
  repair_labour: "Repair labour",
  fitting_charge: "Fitting / installation",
};
const PRODUCT_PAGE_SIZE = 12;
const escapeHtml = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, char => htmlEntities[char] || char);
const indiaDate = () => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const get = (type: string) => parts.find(part => part.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
};
const upiPaymentLink = (bill: any) => {
  const pendingAmount = Math.max(0, Number(bill.balanceDue || 0));
  const params = new URLSearchParams({ pa: SHOP_UPI_ID, pn: SHOP_UPI_NAME, cu: "INR", tn: `Bill ${bill.billNumber || ""}`.trim() });
  if (pendingAmount > 0) params.set("am", pendingAmount.toFixed(2));
  return `upi://pay?${params.toString()}`;
};
const qrImageUrl = (paymentLink: string) => `https://api.qrserver.com/v1/create-qr-code/?size=220x220&format=png&data=${encodeURIComponent(paymentLink)}`;
const loadImageDataUrl = async (url: string) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error("QR image could not be loaded");
  const blob = await response.blob();
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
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
  const savedBill = trpc.counterBilling.getBill.useQuery({ billId: selectedBillId || 0 }, { enabled: Boolean(selectedBillId && enabled) });
  const [editingBillId, setEditingBillId] = useState<number | null>(null);
  const [saleType, setSaleType] = useState<SaleType>("counter");
  const [customer, setCustomer] = useState({ name: "", phone: "", address: "", email: "", deliveryDate: "", quotationNumber: "", workDescription: "", notes: "" });
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>("cash");
  const [amountPaid, setAmountPaid] = useState("0");
  const [customerDiscount, setCustomerDiscount] = useState("");
  const [showDiscount, setShowDiscount] = useState(false);
  const [isQuickSale, setIsQuickSale] = useState(false);
  const [lines, setLines] = useState<BillLine[]>([]);
  const [search, setSearch] = useState("");
  const [productPage, setProductPage] = useState(0);
  const [outsideMaterialRows, setOutsideMaterialRows] = useState("1");
  // Keep what the user is typing separate from the saved numeric quantity.
  // This allows them to erase "1" first and enter any quantity they need.
  const [quantityDrafts, setQuantityDrafts] = useState<Record<string, string>>({});
  const [lastBill, setLastBill] = useState<any | null>(null);
  const [receiveAmounts, setReceiveAmounts] = useState<Record<number, string>>({});
  const [receiveMethods, setReceiveMethods] = useState<Record<number, PaymentMethod>>({});

const filteredProducts = useMemo(() => (products.data || []).filter(product =>
    `${product.name} ${product.partNumber}`.toLowerCase().includes(search.toLowerCase()),
  ), [products.data, search]);
  const productPageCount = Math.max(1, Math.ceil(filteredProducts.length / PRODUCT_PAGE_SIZE));
  const visibleProducts = useMemo(() => filteredProducts.slice(
    productPage * PRODUCT_PAGE_SIZE,
    (productPage + 1) * PRODUCT_PAGE_SIZE,
  ), [filteredProducts, productPage]);
  const totalDueAmount = useMemo(() => (duePayments.data || []).reduce((sum, bill) => sum + Number(bill.balanceDue || 0), 0), [duePayments.data]);
  const listedAmount = rounded(lines.reduce((sum, line) => sum + line.normalRate * line.quantity, 0));
  const lineSubtotal = rounded(lines.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0));
  const customerDiscountAmount = rounded(Math.min(lineSubtotal, Math.max(0, Number(customerDiscount) || 0)));
  const totalAmount = rounded(Math.max(0, lineSubtotal - customerDiscountAmount));
  const negotiatedDiscount = rounded(Math.max(0, listedAmount - lineSubtotal));
  const totalCost = rounded(lines.reduce((sum, line) => sum + line.purchaseCost * line.quantity, 0));
  const profit = rounded(totalAmount - totalCost);
  const paid = Math.max(0, Number(amountPaid) || 0);
  const balance = rounded(Math.max(0, totalAmount - paid));

const createBill = trpc.counterBilling.create.useMutation({
    onSuccess: async bill => {
      if (isQuickSale) {
        setLastBill(null);
        setSelectedBillId(null);
        toast.success(`Quick sale ${bill.billNumber} saved. Stock and profit updated.`);
      } else {
        setLastBill(bill);
        setSelectedBillId(bill.id);
        toast.success(`Bill ${bill.billNumber} saved`);
      }
      setLines([]);
      setCustomer({ name: "", phone: "", address: "", email: "", deliveryDate: "", quotationNumber: "", workDescription: "", notes: "" });
      setCustomerSearch("");
      setSelectedCustomer(null);
      setSaleType("counter");
      setPaymentMethod("cash");
      setAmountPaid("0");
      setCustomerDiscount("");
      setShowDiscount(false);
      setIsQuickSale(false);
      await Promise.all([
        utils.counterBilling.products.invalidate(),
        utils.counterBilling.dateSummary.invalidate(),
        utils.counterBilling.monthSummary.invalidate(),
        utils.counterBilling.duePayments.invalidate(),
        utils.counterBilling.recent.invalidate(),
        utils.counterBilling.customerLookup.invalidate(),
        utils.counterBilling.customerHistory.invalidate(),
      ]);
    },
    onError: error => toast.error(error.message),
  });
  const updateBill = trpc.counterBilling.update.useMutation({
    onSuccess: async bill => {
      setLastBill(bill);
      setSelectedBillId(bill.id);
      setEditingBillId(null);
      setLines([]);
      setCustomer({ name: "", phone: "", address: "", email: "", deliveryDate: "", quotationNumber: "", workDescription: "", notes: "" });
      setCustomerSearch("");
      setSelectedCustomer(null);
      setSaleType("counter");
      setPaymentMethod("cash");
      setAmountPaid("0");
      setCustomerDiscount("");
      setShowDiscount(false);
      setIsQuickSale(false);
      toast.success(`Bill ${bill.billNumber} updated`);
      await Promise.all([
        utils.counterBilling.products.invalidate(),
        utils.counterBilling.dateSummary.invalidate(),
        utils.counterBilling.monthSummary.invalidate(),
        utils.counterBilling.duePayments.invalidate(),
        utils.counterBilling.recent.invalidate(),
        utils.counterBilling.getBill.invalidate(),
        utils.counterBilling.customerLookup.invalidate(),
        utils.counterBilling.customerHistory.invalidate(),
      ]);
    },
    onError: error => toast.error(error.message),
  });
  const deleteBill = trpc.counterBilling.delete.useMutation({
    onSuccess: async bill => {
      setEditingBillId(null);
      setSelectedBillId(null);
      setLastBill(null);
      setLines([]);
      setCustomer({ name: "", phone: "", address: "", email: "", deliveryDate: "", quotationNumber: "", workDescription: "", notes: "" });
      setCustomerSearch("");
      setSelectedCustomer(null);
      setSaleType("counter");
      setPaymentMethod("cash");
      setAmountPaid("0");
      setCustomerDiscount("");
      setShowDiscount(false);
      setIsQuickSale(false);
      toast.success(`Invoice ${bill.billNumber} deleted; shop stock restored.`);
      await Promise.all([
        utils.counterBilling.products.invalidate(),
        utils.counterBilling.dateSummary.invalidate(),
        utils.counterBilling.monthSummary.invalidate(),
        utils.counterBilling.duePayments.invalidate(),
        utils.counterBilling.recent.invalidate(),
        utils.counterBilling.getBill.invalidate(),
        utils.counterBilling.customerLookup.invalidate(),
        utils.counterBilling.customerHistory.invalidate(),
      ]);
    },
    onError: error => toast.error(error.message),
  });
  const receivePayment = trpc.counterBilling.receivePayment.useMutation({
    onSuccess: async bill => {
      setReceiveAmounts(current => ({ ...current, [bill.id]: "" }));
      toast.success(`${bill.billNumber}: payment saved. Remaining due ${money(Number(bill.balanceDue))}`);
      setSelectedBillId(bill.id);
      setLastBill(bill);
      await Promise.all([
        utils.counterBilling.duePayments.invalidate(),
        utils.counterBilling.dateSummary.invalidate(),
        utils.counterBilling.monthSummary.invalidate(),
        utils.counterBilling.recent.invalidate(),
        utils.counterBilling.getBill.invalidate(),
        utils.counterBilling.customerLookup.invalidate(),
        utils.counterBilling.customerHistory.invalidate(),
      ]);
    },
    onError: error => toast.error(error.message),
  });
  const sendWhatsAppInvoice = trpc.counterBilling.sendWhatsAppInvoice.useMutation({
    onSuccess: () => toast.success("Invoice WhatsApp par bhej diya gaya."),
    onError: error => toast.error(error.message),
  });

   if (!enabled) return <div className="min-h-screen grid place-items-center p-4"><Card className="max-w-md text-center"><CardContent className="space-y-4 pt-6"><h1 className="text-xl font-bold">Admin access required</h1><Button onClick={() => setLocation("/admin/login")}>Admin Login</Button></CardContent></Card></div>;

  const updateLine = (id: string, patch: Partial<BillLine>) => setLines(current => current.map(line => line.id === id ? { ...line, ...patch } : line));
  const commitQuantity = (line: BillLine) => {
    const typedQuantity = quantityDrafts[line.id];
    if (typedQuantity === undefined) return;
    const requestedQuantity = Number(typedQuantity);
    const maxQuantity = line.stock || Infinity;
    const quantity = Number.isFinite(requestedQuantity) && requestedQuantity >= 1
      ? Math.min(maxQuantity, Math.floor(requestedQuantity))
      : 1;
    updateLine(line.id, { quantity });
    setQuantityDrafts(current => {
      const next = { ...current };
      delete next[line.id];
      return next;
    });
  };
    const addProduct = (product: NonNullable<typeof products.data>[number]) => {
    const normalRate = Number(product.counterPrice ?? product.basePrice);
    setLines(current => {
      const existing = current.find(line => line.productId === product.id && line.sourceType === "shop_stock");
      if (existing) return current.map(line => line.id === existing.id ? { ...line, quantity: Math.min((line.stock || 0), line.quantity + 1) } : line);
      return [...current, {
        id: `product-${product.id}`,
        productId: product.id,
        sourceType: "shop_stock",
        description: product.name,
        unit: (["piece", "meter", "roll", "box"].includes(product.defaultUnit) ? product.defaultUnit : "piece") as ItemUnit,
        quantity: 1,
        normalRate,
        unitPrice: normalRate,
        purchaseCost: Number(product.purchaseCost || 0),
        stock: Number(product.quantityInStock || 0),
      }];
    });
  };
  const addCustomLine = (sourceType: Exclude<SourceType, "shop_stock">, count = 1) => setLines(current => {
    const totalRows = Math.max(1, Math.min(50, Math.floor(count) || 1));
    const timestamp = Date.now();
    return [...current, ...Array.from({ length: totalRows }, (_, index) => ({
      id: `${sourceType}-${timestamp}-${current.length + index}`,
      sourceType,
      description: sourceType === "repair_labour" ? "Repair Labour Charge" : sourceType === "fitting_charge" ? "Fitting / Installation Charge" : "",
      unit: "piece" as ItemUnit,
      quantity: 1,
      normalRate: 0,
      unitPrice: 0,
      purchaseCost: 0,
    }))];
  });
 const addOutsideMaterialRows = () => {
    const count = Math.max(1, Math.min(50, Math.floor(Number(outsideMaterialRows)) || 1));
    addCustomLine("outside_material", count);
    setOutsideMaterialRows("1");
  };
  const clearDraft = () => {
    setEditingBillId(null);
    setLines([]);
    setCustomer({ name: "", phone: "", address: "", email: "", deliveryDate: "", quotationNumber: "", workDescription: "", notes: "" });
    setCustomerSearch("");
    setSelectedCustomer(null);
    setSaleType("counter");
    setPaymentMethod("cash");
    setAmountPaid("0");
    setCustomerDiscount("");
    setShowDiscount(false);
    setIsQuickSale(false);
  };
  const editBill = (bill: any) => {
    const catalog = products.data || [];
    setEditingBillId(bill.id);
    setSelectedBillId(bill.id);
    setLastBill(null);
    setSaleType(bill.saleType as SaleType);
    setIsQuickSale(String(bill.notes || "").includes("[quick-stock-sale]"));
    setCustomer({
      name: bill.customerName || "",
      phone: bill.customerPhone || "",
      address: bill.customerAddress || "",
      email: bill.customerEmail || "",
      deliveryDate: bill.deliveryDate || "",
      quotationNumber: bill.quotationNumber || "",
      workDescription: bill.workDescription || "",
      notes: bill.notes || "",
    });
      setPaymentMethod(bill.paymentMethod as PaymentMethod);
    setAmountPaid(String(Number(bill.amountPaid || 0)));
    setCustomerDiscount("");
    setShowDiscount(Boolean(bill.showDiscount));
    setLines((bill.items || []).map((item: any, index: number) => {
      const product = catalog.find(entry => entry.id === item.productId);
      return {
        id: `edit-${bill.id}-${item.id || index}`,
        productId: item.productId || undefined,
        sourceType: item.sourceType as SourceType,
        description: item.description,
        unit: (item.unit || "piece") as ItemUnit,
        quantity: Number(item.quantity),
        normalRate: Number(item.listedRate || item.unitPrice || 0),
        unitPrice: Number(item.unitPrice || 0),
        purchaseCost: Number(item.purchaseCost || 0),
        // The old billed quantity is available again during a stock-safe edit.
        stock: item.sourceType === "shop_stock" ? Number(product?.quantityInStock || 0) + Number(item.quantity) : undefined,
      };
    }));
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const receiveDuePayment = (bill: any) => {
    const entered = receiveAmounts[bill.id];
    const amount = Number(entered === undefined || entered === "" ? bill.balanceDue : entered);
    if (!Number.isFinite(amount) || amount <= 0) return toast.error("Received amount enter karein.");
    receivePayment.mutate({
      billId: bill.id,
      amount,
      paymentMethod: receiveMethods[bill.id] || "cash",
    });
  };
  const chooseSavedCustomer = (savedCustomer: { key: string; name: string; phone: string; address: string; email: string }) => {
    setSelectedCustomer({ key: savedCustomer.key, name: savedCustomer.name, phone: savedCustomer.phone });
    setCustomer(current => ({
      ...current,
      name: savedCustomer.name,
      phone: savedCustomer.phone,
      address: savedCustomer.address,
      email: savedCustomer.email,
      deliveryDate: "",
      quotationNumber: "",
      workDescription: "",
    }));
    setCustomerSearch("");
    toast.success("Customer details auto-fill ho gayi.");
  };
  const saveBill = () => {
    if (!lines.length) return toast.error("Bill mein kam se kam ek item add karein.");
    if (lines.some(line => !line.description.trim() || !line.unit.trim() || line.quantity < 1 || line.unitPrice < 0)) return toast.error("Har bill line ki description, unit aur quantity sahi bharein.");
    if (paid > totalAmount) return toast.error("Received amount bill total se zyada nahi ho sakta.");
    const discountFactor = lineSubtotal > 0 ? totalAmount / lineSubtotal : 1;
    const billDetails = {
      saleType: isQuickSale ? "counter" as const : saleType,
      customerName: isQuickSale ? "Quick Stock Sale" : customer.name.trim() || undefined,
      customerPhone: isQuickSale ? undefined : customer.phone.trim() || undefined,
      customerAddress: isQuickSale ? undefined : customer.address.trim() || undefined,
      customerEmail: isQuickSale ? undefined : customer.email.trim() || undefined,
      workDescription: isQuickSale ? undefined : customer.workDescription.trim() || undefined,
      deliveryDate: isQuickSale ? undefined : customer.deliveryDate || undefined,
      quotationNumber: isQuickSale ? undefined : customer.quotationNumber.trim() || undefined,
      paymentMethod: isQuickSale && paymentMethod === "credit" ? "cash" : paymentMethod,
      amountPaid: isQuickSale ? totalAmount : paid,
      showDiscount,
      notes: isQuickSale ? `[quick-stock-sale] ${customer.notes.trim()}`.trim() : customer.notes.trim() || undefined,
      items: lines.map(line => ({
        productId: line.productId || null,
        sourceType: line.sourceType,
        description: line.description.trim() || undefined,
        unit: line.unit,
        quantity: line.quantity,
        unitPrice: rounded(line.unitPrice * discountFactor),
        listedRate: line.normalRate,
        purchaseCost: line.purchaseCost,
      })),
    };
    if (editingBillId) updateBill.mutate({ billId: editingBillId, ...billDetails });
    else createBill.mutate(billDetails);
  };
  const printBill = (bill: any) => {
    const popup = window.open("", "_blank", "width=850,height=900");
    if (!popup) return toast.error("Print window open nahi hui. Browser popup allow karein.");
    const billItems = bill.items || [];
    const discount = Math.max(0, Number(bill.discountAmount || 0));
    const invoiceItemRows = billItems.map((item: any, index: number) => {
      const rate = bill.showDiscount ? Number(item.listedRate) : Number(item.unitPrice);
      const amount = bill.showDiscount ? rate * Number(item.quantity) : Number(item.totalPrice);
      return `<tr><td>${index + 1}</td><td>${escapeHtml(item.description)}</td><td>${escapeHtml(item.unit || "piece")}</td><td>${item.quantity}</td><td>${money(rate)}</td><td>${money(amount)}</td></tr>`;
    }).join("");
    const discountRows = bill.showDiscount && discount > 0
      ? `<div class="row"><span>Subtotal</span><span>${money(Number(bill.listedAmount))}</span></div><div class="row"><span>Discount</span><span>− ${money(discount)}</span></div>`
      : "";
  const pendingAmount = Math.max(0, Number(bill.balanceDue || 0));
    const paymentQr = pendingAmount > 0
      ? `<div class="qr"><img src="${qrImageUrl(upiPaymentLink(bill))}" alt="UPI payment QR"><span><b>Scan & Pay by UPI</b><br><small>UPI ID: ${SHOP_UPI_ID}<br>Payable: ${money(pendingAmount)}</small><div class="bank"><b>Bank Details</b><br><small>Bank: ${SHOP_BANK_NAME}<br>A/c Holder: ${SHOP_BANK_ACCOUNT_HOLDER}<br>A/c No: ${SHOP_BANK_ACCOUNT_NUMBER}<br>IFSC: ${SHOP_BANK_IFSC}</small></div></span></div>`
      : `<p class="paid">Payment received in full</p>`;
    popup.document.write(`<!doctype html><html><head><title>${escapeHtml(bill.billNumber)}</title><style>@page{size:A4;margin:12mm}body{font-family:Arial,sans-serif;color:#172033;margin:32px;max-width:760px}header{border-bottom:4px solid #d59c25;padding-bottom:15px}h1{margin:0;color:#143e69;font-size:28px}.muted{color:#667085;font-size:13px}.row{display:flex;justify-content:space-between;gap:20px}.box{border:1px solid #d8e0e8;border-radius:8px;padding:13px;margin-top:20px}table{width:100%;border-collapse:collapse;margin-top:22px}th{background:#143e69;color:white;text-align:left;padding:10px;font-size:13px}td{padding:10px;border-bottom:1px solid #e4e7ec;font-size:14px}th:last-child,td:last-child{text-align:right}.total{margin-left:auto;width:320px;margin-top:20px}.total .row{padding:7px 0}.grand{border-top:2px solid #143e69;color:#143e69;font-size:20px;font-weight:bold;padding-top:10px!important}.qr{display:flex;align-items:center;gap:12px;margin-top:20px}.qr img{width:100px;height:100p
    popup.document.close();
  };
  const buildBillPdf = async (bill: any) => {
      const { jsPDF } = await import("jspdf");
      const pdf = new jsPDF({ unit: "mm", format: "a4" });
      const pageWidth = pdf.internal.pageSize.getWidth();
      const moneyText = (amount: unknown) => `Rs. ${Number(amount || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
      let y = 17;
      pdf.setTextColor(20, 62, 105);
      pdf.setFont("helvetica", "bold");
      pdf.setFontSize(20);
      pdf.text("PATEL ELECTRICALS", 14, y);
      pdf.setFontSize(10);
      pdf.setTextColor(80, 88, 105);
      pdf.setFont("helvetica", "normal");
      pdf.text("Electricals | Spare Parts | Repairing | Fitting Service", 14, y + 6);
      pdf.setFontSize(8);
      pdf.text("Udhana Meera Nagar, Surat, Gujarat - 394210", 14, y + 10);
      pdf.text("Phone / WhatsApp: +91 8780657095 | www.patelspares.com", 14, y + 14);
      pdf.setTextColor(20, 32, 51);
         pdf.setFont("helvetica", "bold");
      pdf.text(bill.saleType === "repair" ? "REPAIR BILL" : bill.saleType === "site_work" ? "SITE WORK BILL" : "COUNTER BILL", pageWidth - 14, y, { align: "right" });
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(9);
      pdf.text(`Bill No: ${bill.billNumber}`, pageWidth - 14, y + 6, { align: "right" });
      pdf.text(`Date: ${new Date(bill.createdAt).toLocaleDateString("en-IN")}`, pageWidth - 14, y + 11, { align: "right" });
      y += 29;
      const customerLines = [
        `${bill.customerName || "Walk-in Customer"}${bill.customerPhone ? ` | ${bill.customerPhone}` : ""}`,
        ...(bill.customerEmail ? [`Email: ${bill.customerEmail}`] : []),
        ...(bill.customerAddress ? pdf.splitTextToSize(`Address: ${String(bill.customerAddress)}`, pageWidth - 36) : []),
        ...(bill.deliveryDate ? [`Delivery Date: ${bill.deliveryDate}`] : []),
        ...(bill.quotationNumber ? [`Quotation No: ${bill.quotationNumber}`] : []),
        ...(bill.workDescription ? pdf.splitTextToSize(`Work: ${String(bill.workDescription)}`, pageWidth - 36) : []),
      ];
         const customerBoxHeight = Math.max(21, 10 + customerLines.length * 5);
      pdf.setDrawColor(210, 220, 230);
      pdf.roundedRect(14, y, pageWidth - 28, customerBoxHeight, 2, 2, "S");
      pdf.setFont("helvetica", "bold");
      pdf.text("Customer", 18, y + 6);
      pdf.setFont("helvetica", "normal");
      customerLines.forEach((line: string, index: number) => pdf.text(line, 18, y + 12 + index * 5));
      y += customerBoxHeight + 9;
      pdf.setFillColor(20, 62, 105);
      pdf.rect(14, y, pageWidth - 28, 8, "F");
      pdf.setTextColor(255, 255, 255);
      pdf.setFont("helvetica", "bold");
      pdf.setFontSize(9);
      pdf.text("#", 18, y + 5.3);
      pdf.text("Description", 26, y + 5.3);
      pdf.text("Unit", 110, y + 5.3, { align: "right" });
      pdf.text("Qty", 130, y + 5.3, { align: "right" });
      pdf.text("Rate", 153, y + 5.3, { align: "right" });
      pdf.text("Amount", pageWidth - 18, y + 5.3, { align: "right" });
      y += 8;
      pdf.setTextColor(20, 32, 51);
  pdf.setFont("helvetica", "normal");
      for (const [itemIndex, item] of (bill.items || []).entries()) {
        const description = pdf.splitTextToSize(String(item.description || "Item"), 76);
        const rowHeight = Math.max(8, description.length * 5 + 3);
        if (y + rowHeight > 265) { pdf.addPage(); y = 16; }
        pdf.text(String(itemIndex + 1), 18, y + 5);
        pdf.text(description, 26, y + 5);
        pdf.text(String(item.unit || "piece"), 110, y + 5, { align: "right" });
        pdf.text(String(item.quantity), 130, y + 5, { align: "right" });
        pdf.text(moneyText(bill.showDiscount ? item.listedRate : item.unitPrice), 153, y + 5, { align: "right" });
        const amount = bill.showDiscount ? Number(item.listedRate || 0) * Number(item.quantity || 0) : Number(item.totalPrice || 0);
        pdf.text(moneyText(amount), pageWidth - 18, y + 5, { align: "right" });
        pdf.setDrawColor(230, 234, 239);
        pdf.line(14, y + rowHeight, pageWidth - 14, y + rowHeight);
        y += rowHeight;
      }
      y += 8;
      const totalRows = [
              ...(bill.showDiscount && Number(bill.discountAmount || 0) > 0 ? [["Subtotal", moneyText(bill.listedAmount)], ["Discount", `- ${moneyText(bill.discountAmount)}`]] : []),
        ["Amount Received", moneyText(bill.amountPaid)],
        ["Balance Due", moneyText(bill.balanceDue)],
        ["Total", moneyText(bill.totalAmount)],
      ];
      totalRows.forEach(([label, value], index) => {
        pdf.setFont("helvetica", index === totalRows.length - 1 ? "bold" : "normal");
        pdf.setFontSize(index === totalRows.length - 1 ? 13 : 10);
        pdf.text(label, 135, y, { align: "right" });
        pdf.text(value, pageWidth - 18, y, { align: "right" });
        y += 7;
      });
      const pendingAmount = Math.max(0, Number(bill.balanceDue || 0));
      if (pendingAmount > 0) {
        if (y + 43 > 274) { pdf.addPage(); y = 20; }
        try {
          const qrDataUrl = await loadImageDataUrl(qrImageUrl(upiPaymentLink(bill)));
          pdf.addImage(qrDataUrl, "PNG", 14, y, 30, 30);
          pdf.setFont("helvetica", "bold");
          pdf.setFontSize(10);
          pdf.text("Scan & Pay by UPI", 50, y + 9);
          pdf.setFont("helvetica", "normal");
          pdf.setFontSize(8);
          pdf.text(`UPI ID: ${SHOP_UPI_ID}`, 50, y + 15);
          pdf.text(`Payable: ${moneyText(pendingAmount)}`, 50, y + 20);
        } catch {
          pdf.setFont("helvetica", "normal");
          pdf.setFontSize(8);
          pdf.text(`UPI: ${SHOP_UPI_ID} | Payable: ${moneyText(pendingAmount)}`, 14, y + 8);
        }
        pdf.setDrawColor(210, 220, 230);
        pdf.roundedRect(112, y - 1, 80, 37, 2, 2, "S");
        pdf.setTextColor(20, 32, 51);
        pdf.setFont("helvetica", "bold");
        pdf.setFontSize(8);
        pdf.text("Bank Details", 116, y + 6);
        pdf.setFont("helvetica", "normal");
        pdf.setFontSize(6.6);
        pdf.text(`Bank: ${SHOP_BANK_NAME}`, 116, y + 11);
        pdf.text(`A/c Holder: ${SHOP_BANK_ACCOUNT_HOLDER}`, 116, y + 16);
        pdf.text(`A/c No: ${SHOP_BANK_ACCOUNT_NUMBER}`, 116, y + 21);
        pdf.text(`IFSC: ${SHOP_BANK_IFSC}`, 116, y + 26);
        y += 40;
      } else {
        pdf.setFont("helvetica", "bold");
        pdf.setFontSize(9);
        pdf.setTextColor(4, 120, 87);
        pdf.text("Payment received in full", 14, y + 7);
      }
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(8);
      pdf.setTextColor(92, 102, 120);
      pdf.text("Thank you for choosing Patel Electricals | WhatsApp: +91 8780657095 | www.patelspares.com", 14, 280);
      pdf.text("Computer-generated bill — no signature required.", 14, 284);
      return pdf;
  };
  const downloadBill = async (bill: any) => {
    try {
      const pdf = await buildBillPdf(bill);
      pdf.save(`${bill.billNumber || "Patel-Electricals-Invoice"}.pdf`);
    } catch (error) {
      console.error("Invoice download failed", error);
      toast.error("Invoice download nahi hua. Print option use karein.");
    }
  };
  const shareBillOnWhatsApp = async (bill: any) => {
    const rawPhone = String(bill.customerPhone || "").replace(/\D/g, "");
    if (!rawPhone) return toast.error("WhatsApp bhejne ke liye customer mobile number zaroori hai.");
    const phone = rawPhone.length === 10 ? `91${rawPhone}` : rawPhone;
    const message = `Patel Electricals\nBill No: ${bill.billNumber}\nTotal: ${money(Number(bill.totalAmount))}\nReceived: ${money(Number(bill.amountPaid))}\nBalance Due: ${money(Number(bill.balanceDue))}\nDhanyavaad.`;
    // Open WhatsApp immediately from the button click. Some Android browsers
    // reject an async file-share and WhatsApp then shows an empty-message error.
    const whatsappUrl = `https://api.whatsapp.com/send?phone=${phone}&text=${encodeURIComponent(message)}`;
    const whatsappWindow = window.open(whatsappUrl, "_blank", "noopener,noreferrer");
    if (!whatsappWindow) window.location.assign(whatsappUrl);
    toast.message("WhatsApp message ready hai. PDF bhejne ke liye Download PDF karke attachment se select karein.");
  };
  const openMobileBill = (bill: any) => {
    const popup = window.open("", "_blank", "width=430,height=760");
    if (!popup) return toast.error("Mobile bill window open nahi hui. Browser popup allow karein.");
    const rows = (bill.items || []).map((item: any, index: number) => `<div class="item"><span><b>${index + 1}. ${escapeHtml(item.description)}</b><small>${item.quantity} ${escapeHtml(item.unit || "piece")} × ${money(Number(bill.showDiscount ? item.listedRate : item.unitPrice))}</small></span><b>${money(Number(bill.showDiscount ? Number(item.listedRate) * Number(item.quantity) : item.totalPrice))}</b></div>`).join("");
    const pendingAmount = Math.max(0, Number(bill.balanceDue || 0));
    const paymentQr = pendingAmount > 0 ? `<div class="qr"><img src="${qrImageUrl(upiPaymentLink(bill))}" alt="UPI payment QR"><b>Scan & Pay ₹${pendingAmount.toLocaleString("en-IN")}</b><small>${SHOP_UPI_ID}</small><div class="bank"><b>Bank Details</b><br><span>Bank: ${SHOP_BANK_NAME}<br>A/c Holder: ${SHOP_BANK_ACCOUNT_HOLDER}<br>A/c No: ${SHOP_BANK_ACCOUNT_NUMBER}<br>IFSC: ${SHOP_BANK_IFSC}</span></div></div>` : `<p class="paid">Payment received in full</p>`;
    popup.document.write(`<!doctype html><html><head><title>${escapeHtml(bill.billNumber)}</title><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{font-family:Arial,sans-serif;background:#edf1f5;color:#172033;margin:0}.bill{max-width:430px;margin:auto;background:white;min-height:100vh}.head{background:#143e69;color:white;padding:24px 20px}.head h1{font-size:20px;margin:0}.head p{margin:6px 0 0;font-size:12px;opacity:.85}.content{padding:18px}.muted{color:#667085;font-size:13px}.item{display:flex;justify-content:space-between;gap:12px;padding:14px 0;border-bottom:1px solid #e6eaf0;font-size:14px}.item small{display:block;color:#667085;margin-top:4px}.total{display:flex;justify-content:space-between;margin-top:20px;padding-top:16px;border-top:2px solid #143e69;color:#143e69;font-size:21px;font-weight:bold}.payment{background:#f5f8fb;border-radius:10px;padding:12px;margin-top:16px;font-size:14px;line-height:1.7}.qr{margin-top:18px;text-align:center;border:1p
    popup.document.close();
  };
  const billToPrint = lastBill || savedBill.data;

  return <div className="min-h-screen bg-muted/30">
    <AdminNav current="/admin/billing" />
    <main className="container space-y-6 py-6">
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between"><div><h1 className="text-2xl font-bold">Counter, Repair & Site Billing</h1><p className="text-sm text-muted-foreground">Customer bill par sirf final item/rate dikhega. Outside material aur cost/profit private rahenge.</p></div>{billToPrint && <Button variant="outline" onClick={() => printBill(billToPrint)}><Printer className="mr-2 h-4 w-4" /> Print Last Bill</Button>}</div>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
        <Stat label={reportDate === indiaDate() ? "Today's Bills" : "Selected Date Bills"} value={String(dateSummary.data?.billCount || 0)} />
        <Stat label={reportDate === indiaDate() ? "Today's Sale" : "Selected Date Sale"} value={money(dateSummary.data?.totalSales || 0)} />
        <Stat label="Received" value={money(dateSummary.data?.totalReceived || 0)} />
        <Stat label="Balance Due" value={money(dateSummary.data?.totalDue || 0)} />
        <Stat label="Private Profit" value={money(dateSummary.data?.totalProfit || 0)} />
      </div>

      <Card><CardHeader><CardTitle>Profit Report</CardTitle></CardHeader><CardContent className="grid gap-4 lg:grid-cols-2"><div className="rounded-lg border p-4"><Label>Selected Date</Label><Input className="mt-2" type="date" value={reportDate} onChange={event => setReportDate(event.target.value)} /><div className="mt-4 grid grid-cols-2 gap-3"><ReportValue label="Bills" value={String(dateSummary.data?.billCount || 0)} /><ReportValue label="Sale" value={money(dateSummary.data?.totalSales || 0)} /><ReportValue label="Received" value={money(dateSummary.data?.totalReceived || 0)} /><ReportValue label="Profit" value={money(dateSummary.data?.totalProfit || 0)} /></div></div><div className="rounded-lg border p-4"><Label>Selected Month</Label><Input className="mt-2" type="month" value={reportMonth} onChange={event => setReportMonth(event.target.value)} /><div className="mt-4 grid grid-cols-2 gap-3"><ReportValue label="Bills" value={String(monthSummary.data?.billCount || 0)} /><ReportValue lab

      {selectedBillId && <Card><CardHeader><CardTitle>Open Invoice</CardTitle></CardHeader><CardContent>{savedBill.isLoading && <p className="text-sm text-muted-foreground">Invoice open ho raha hai...</p>}{savedBill.data && <div className="space-y-4"><div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"><div><p className="text-lg font-bold">{savedBill.data.billNumber}</p><p className="text-sm text-muted-foreground">{savedBill.data.customerName || "Walk-in Customer"}{savedBill.data.customerPhone ? ` · ${savedBill.data.customerPhone}` : ""} · {new Date(savedBill.data.createdAt).toLocaleString("en-IN")}</p></div><p className="text-xl font-bold">{money(Number(savedBill.data.totalAmount))}</p></div><div className="overflow-x-auto rounded-md border"><table className="w-full min-w-[620px] text-sm"><thead className="bg-muted text-left"><tr><th className="p-3">#</th><th className="p-3">Item</th><th className="p-3">Unit</th><th className="p-3 text-right">Qty</th><th 

      <Card><CardHeader><div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between"><CardTitle>Pending / Due Payments</CardTitle><p className="font-bold text-orange-700">Total Due: {money(totalDueAmount)}</p></div></CardHeader><CardContent className="space-y-3">{duePayments.isLoading && <p className="text-sm text-muted-foreground">Due payments load ho rahe hain...</p>}{!duePayments.isLoading && !duePayments.data?.length && <p className="rounded-md bg-emerald-50 p-3 text-sm text-emerald-800">Koi pending payment nahi hai.</p>}{duePayments.data?.map(bill => <div key={bill.id} className="grid gap-3 rounded-lg border p-4 lg:grid-cols-[1.2fr_0.7fr_0.7fr_auto]"><button type="button" className="min-w-0 text-left" onClick={() => { setSelectedBillId(bill.id); setLastBill(null); }}><p className="font-bold">{bill.customerName || "Walk-in Customer"}</p><p className="text-sm text-muted-foreground">{bill.billNumber} · {bill.customerPhone || "No mobile"} · {new Date(bill.create

      <div className="grid gap-6 xl:grid-cols-[1.25fr_0.75fr]">
        <div className="space-y-6">
          <Card><CardHeader><CardTitle>{isQuickSale ? "Quick Stock Sale" : "Customer Invoice Details"}</CardTitle></CardHeader><CardContent className="grid gap-3 md:grid-cols-2">
            {!editingBillId && <div className="md:col-span-2 grid grid-cols-2 gap-2 rounded-lg bg-muted p-2"><Button type="button" variant={!isQuickSale ? "default" : "outline"} onClick={() => setIsQuickSale(false)}>Customer Invoice</Button><Button type="button" variant={isQuickSale ? "default" : "outline"} onClick={() => { setIsQuickSale(true); setCustomer({ name: "", phone: "", address: "", email: "", deliveryDate: "", quotationNumber: "", workDescription: "", notes: "" }); setCustomerSearch(""); setSelectedCustomer(null); setSaleType("counter"); setCustomerDiscount(""); setAmountPaid(String(totalAmount)); }}>Quick Stock Sale</Button></div>}
            {isQuickSale ? <><div className="md:col-span-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">Customer details aur customer invoice ki zaroorat nahi. Product add karo, final rate bharo aur save karo — stock kam hoga aur profit report update hogi.</div><div><Label>Payment Method</Label><Select value={paymentMethod === "credit" ? "cash" : paymentMethod} onValueChange={value => setPaymentMethod(value as PaymentMethod)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="cash">Cash</SelectItem><SelectItem value="upi">UPI</SelectItem><SelectItem value="card">Card</SelectItem><SelectItem value="bank_transfer">Bank Transfer</SelectItem></SelectContent></Select></div></> : <>
              <div><Label>Bill Type</Label><Select value={saleType} onValueChange={value => setSaleType(value as SaleType)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="counter">Counter Sale</SelectItem><SelectItem value="repair">Repair Bill</SelectItem><SelectItem value="site_work">Site Work Bill</SelectItem></SelectContent></Select></div>
              <div><Label>Payment Method</Label><Select value={paymentMethod} onValueChange={value => setPaymentMethod(value as PaymentMethod)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="cash">Cash</SelectItem><SelectItem value="upi">UPI</SelectItem><SelectItem value="card">Card</SelectItem><SelectItem value="bank_transfer">Bank Transfer</SelectItem><SelectItem value="credit">Credit / Due</SelectItem></SelectContent></Select></div>
              <div className="relative md:col-span-2"><Label>Saved Customer Search</Label><Input className="mt-1" placeholder="Mobile number ya customer/shop naam se search karein" value={customerSearch} onChange={event => setCustomerSearch(event.target.value)} /><p className="mt-1 text-xs text-muted-foreground">Customer select karte hi naam, mobile, address aur email automatic aa jayega.</p>{customerSearch.trim().length >= 2 && <div className="mt-2 max-h-64 overflow-y-auto rounded-md border bg-background shadow-sm">{customerLookup.isLoading && <p className="p-3 text-sm text-muted-foreground">Customer search ho rahe hain...</p>}{!customerLookup.isLoading && !customerLookup.data?.length && <p className="p-3 text-sm text-muted-foreground">Koi purana customer nahi mila. Naya customer details bharein.</p>}{customerLookup.data?.map(savedCustomer => <button key={savedCustomer.key} type="button" className="flex w-full items-start justify-between gap-3 border-b p-3 text-left last:border-b-0 ho
              {selectedCustomer && <div className="md:col-span-2 rounded-lg border border-blue-200 bg-blue-50 p-3"><div className="flex flex-wrap items-start justify-between gap-2"><div><p className="font-semibold text-blue-950">Selected customer: {selectedCustomer.name || selectedCustomer.phone}</p><p className="text-xs text-blue-800">Address ya mobile neeche edit kar sakte hain. Bill save hote hi latest details next search mein aa jayengi.</p></div><Button type="button" size="sm" variant="outline" onClick={() => { setSelectedCustomer(null); setCustomerSearch(""); }}>Change Customer</Button></div>{selectedCustomerHistory.isLoading && <p className="mt-3 text-sm text-blue-800">Customer history load ho rahi hai...</p>}{selectedCustomerHistory.data && <div className="mt-3 border-t border-blue-200 pt-3"><div className="flex flex-wrap items-center justify-between gap-2"><p className="text-sm font-semibold text-blue-950">Purane Bills: {selectedCustomerHistory.data.billCount}</p><p className=
              <div><Label>Customer Name</Label><Input placeholder="Walk-in customer ke liye blank rakhein" value={customer.name} onChange={event => { setSelectedCustomer(null); setCustomer(current => ({ ...current, name: event.target.value })); }} /></div>
              <div><Label>Mobile Number</Label><Input inputMode="tel" value={customer.phone} onChange={event => { setSelectedCustomer(null); setCustomer(current => ({ ...current, phone: event.target.value })); }} /></div>
              <div><Label>Customer Email</Label><Input type="email" placeholder="Optional" value={customer.email} onChange={event => setCustomer(current => ({ ...current, email: event.target.value }))} /></div>
              <div><Label>Delivery Date</Label><Input type="date" value={customer.deliveryDate} onChange={event => setCustomer(current => ({ ...current, deliveryDate: event.target.value }))} /></div>
              <div className="md:col-span-2"><Label>Full Site / Customer Address</Label><Textarea placeholder="House/shop no., area, city, pincode" value={customer.address} onChange={event => setCustomer(current => ({ ...current, address: event.target.value }))} /></div>
              <div className="md:col-span-2"><Label>Quotation Number</Label><Input placeholder="Example: QT-001 (optional)" value={customer.quotationNumber} onChange={event => setCustomer(current => ({ ...current, quotationNumber: event.target.value }))} /></div>
              {(saleType === "repair" || saleType === "site_work") && <div className="md:col-span-2"><Label>Work Description</Label><Textarea placeholder="Example: Mixer repair and fitting" value={customer.workDescription} onChange={event => setCustomer(current => ({ ...current, workDescription: event.target.value }))} /></div>}
            </>}
            {isQuickSale && <div className="md:col-span-2"><Label>Private Note (optional)</Label><Input placeholder="Example: Counter par 2 switch sale" value={customer.notes} onChange={event => setCustomer(current => ({ ...current, notes: event.target.value }))} /></div>}
          </CardContent></Card>

          <Card><CardHeader><CardTitle>Add Shop Product</CardTitle></CardHeader><CardContent className="space-y-3"><div className="relative"><Search className="absolute left-3 top-3 h-4 w-4 text-muted-foreground" /><Input className="pl-9" placeholder="Product ya part number search karein" value={search} onChange={event => { setSearch(event.target.value); setProductPage(0); }} /></div><div className="grid gap-2 sm:grid-cols-2">{visibleProducts.map(product => <button key={product.id} type="button" className="flex items-center justify-between rounded-lg border p-3 text-left hover:bg-muted disabled:opacity-50" disabled={Number(product.quantityInStock || 0) < 1} onClick={() => addProduct(product)}><span><span className="block font-medium">{product.name}</span><span className="text-xs text-muted-foreground">#{product.partNumber} · Stock: {product.quantityInStock || 0}</span></span><span className="font-semibold text-emerald-700">{money(Number(product.counterPrice ?? product.basePrice))}</spa

          <Card><CardHeader><CardTitle>Bill Items</CardTitle></CardHeader><CardContent className="space-y-3">{!lines.length && <p className="py-5 text-center text-sm text-muted-foreground">Product ya work charge add karke bill banayein.</p>}{lines.map((line, index) => { const lineTotal = rounded(line.unitPrice * line.quantity); const belowCost = line.unitPrice < line.purchaseCost; return <div key={line.id} className="rounded-lg border p-3"><div className="mb-3 flex items-start justify-between gap-2"><div><p className="text-xs text-muted-foreground">#{index + 1} · {sourceLabel[line.sourceType]}</p>{line.sourceType === "shop_stock" && <p className="text-xs text-muted-foreground">Normal counter rate: {money(line.normalRate)} · Available stock: {line.stock}</p>}</div><Button type="button" variant="ghost" size="icon" onClick={() => setLines(current => current.filter(item => item.id !== line.id))} aria-label="Remove item"><Trash2 className="h-4 w-4" /></Button></div><div className="grid grid
        </div>

        <div className="space-y-6"><Card className="xl:sticky xl:top-4"><CardHeader><CardTitle className="flex items-center gap-2"><ReceiptText className="h-5 w-5" /> {editingBillId ? "Edit Bill" : isQuickSale ? "Quick Sale Summary" : "Bill Summary"}</CardTitle></CardHeader><CardContent className="space-y-3">{editingBillId && <div className="flex items-center justify-between rounded-md bg-amber-50 p-3 text-sm text-amber-800"><span>Editing saved invoice. Stock will update safely.</span><Button type="button" variant="ghost" size="sm" onClick={clearDraft}><X className="mr-1 h-4 w-4" /> Cancel</Button></div>}<SummaryRow label="Normal counter value" value={money(listedAmount)} />{negotiatedDiscount > 0 && <SummaryRow label="Rate discount" value={`− ${money(negotiatedDiscount)}`} tone="text-orange-600" />}{customerDiscountAmount > 0 && <SummaryRow label="Customer discount" value={`− ${money(customerDiscountAmount)}`} tone="text-orange-600" />}<SummaryRow label="Bill total" value={money(total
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

