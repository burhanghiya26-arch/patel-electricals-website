import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { trpc } from "@/lib/trpc";
import { toast } from "sonner";
import { ArrowLeft, Minus, PackageCheck, Plus, ShoppingCart } from "lucide-react";

type CartLine = { productId: number; quantity: number };

const rupees = (value: number) => `₹${value.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

export default function WholesaleOrder() {
  const catalogue = trpc.wholesaleOrders.catalogue.useQuery();
  const [selectedCategoryId, setSelectedCategoryId] = useState<number | null>(null);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [cartOpen, setCartOpen] = useState(false);
  const [previewProduct, setPreviewProduct] = useState<{ name: string; images: string[] } | null>(null);
  const [previewImageIndex, setPreviewImageIndex] = useState(0);
  const [successOrder, setSuccessOrder] = useState<{ orderNumber: string; totalAmount: number } | null>(null);
  const [customer, setCustomer] = useState({
    shopName: "",
    customerName: "",
    customerPhone: "",
    shippingAddress: "",
  });

  const categories = useMemo(() => {
    const unique = new Map<number, { id: number; name: string; count: number }>();
    (catalogue.data || []).forEach(product => {
      const current = unique.get(product.categoryId);
      unique.set(product.categoryId, {
        id: product.categoryId,
        name: product.categoryName,
        count: (current?.count || 0) + 1,
      });
    });
    return Array.from(unique.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [catalogue.data]);

  const products = useMemo(
    () => (catalogue.data || [])
      .filter(product => product.categoryId === selectedCategoryId)
      .sort((a, b) => a.name.localeCompare(b.name)),
    [catalogue.data, selectedCategoryId],
  );

  const cartLines = useMemo(() => cart
    .map(line => ({ ...line, product: (catalogue.data || []).find(product => product.id === line.productId) }))
    .filter((line): line is CartLine & { product: NonNullable<typeof catalogue.data>[number] } => Boolean(line.product)),
  [cart, catalogue.data]);

  const total = cartLines.reduce(
    (sum, line) => sum + Number(line.product.wholesalePrice) * line.quantity,
    0,
  );
  const itemCount = cart.reduce((sum, line) => sum + line.quantity, 0);
  const hasUnavailableItem = cartLines.some(line =>
    !line.product.inStock || line.quantity > line.product.availableQuantity,
  );

  const setQuantity = (productId: number, requestedQuantity: number) => {
    const product = (catalogue.data || []).find(item => item.id === productId);
    const quantity = Math.min(requestedQuantity, product?.availableQuantity || 0);
    setCart(current => quantity <= 0
      ? current.filter(line => line.productId !== productId)
      : current.some(line => line.productId === productId)
        ? current.map(line => line.productId === productId ? { ...line, quantity } : line)
        : [...current, { productId, quantity }],
    );
  };

  const createOrder = trpc.wholesaleOrders.create.useMutation({
    onSuccess: result => {
      setSuccessOrder({ orderNumber: result.orderNumber, totalAmount: Number(result.totalAmount) });
      setCart([]);
      setCustomer({ shopName: "", customerName: "", customerPhone: "", shippingAddress: "" });
    },
    onError: error => {
      // This should only happen if details or stock changed after the page
      // loaded. Normal form checks below prevent Zod's technical text.
      if (error.message.includes("shippingAddress")) {
        return toast.error("Pura delivery address likhiye.");
      }
      if (error.message.includes("customerPhone")) {
        return toast.error("Sahi 10 digit mobile number likhiye.");
      }
      if (error.message.includes("customerName")) {
        return toast.error("Apna naam likhiye.");
      }
      toast.error(error.message);
    },
  });

  const submitOrder = () => {
    if (!cart.length) return toast.error("Pehle product cart mein add karein.");
    if (hasUnavailableItem) return toast.error("Out of stock product ko cart se hata dijiye.");
    if (customer.customerName.trim().length < 2) return toast.error("Apna naam likhiye.");
    if (customer.customerPhone.replace(/\D/g, "").length < 10) return toast.error("Sahi 10 digit mobile number likhiye.");
    if (customer.shippingAddress.trim().length < 10) {
      return toast.error("Pura delivery address likhiye — shop/ghar, area aur city ke saath.");
    }
    createOrder.mutate({ ...customer, items: cart });
  };

  return (
    <div className="min-h-screen bg-slate-50 pb-28">
      <header className="sticky top-0 z-20 border-b bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div>
            <p className="text-lg font-bold text-slate-900">Patel Electricals</p>
            <p className="text-xs text-slate-500">Wholesale Catalogue</p>
          </div>
          <Button type="button" onClick={() => setCartOpen(true)} className="gap-2">
            <ShoppingCart className="h-4 w-4" />
            Cart {itemCount > 0 ? `(${itemCount})` : ""}
          </Button>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
        {catalogue.isLoading && (
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            {Array.from({ length: 8 }).map((_, index) => <div key={index} className="h-28 animate-pulse rounded-xl bg-slate-200" />)}
          </div>
        )}

        {!catalogue.isLoading && !selectedCategoryId && (
          <>
            <h1 className="mb-5 text-xl font-bold text-slate-900">Category select karein</h1>
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
              {categories.map(category => (
                <button
                  key={category.id}
                  type="button"
                  onClick={() => setSelectedCategoryId(category.id)}
                  className="rounded-xl border bg-white p-5 text-left shadow-sm transition hover:border-blue-500 hover:shadow"
                >
                  <p className="font-semibold text-slate-900">{category.name}</p>
                  <p className="mt-1 text-sm text-slate-500">{category.count} products</p>
                </button>
              ))}
            </div>
          </>
        )}

        {!catalogue.isLoading && selectedCategoryId !== null && (
          <>
            <button
              type="button"
              onClick={() => setSelectedCategoryId(null)}
              className="mb-5 inline-flex items-center gap-1 text-sm font-medium text-blue-700 hover:underline"
            >
              <ArrowLeft className="h-4 w-4" /> All categories
            </button>
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
              {products.map(product => {
                const quantity = cart.find(line => line.productId === product.id)?.quantity || 0;
                return (
                  <Card key={product.id} className="overflow-hidden border-slate-200">
                    <CardContent className="p-0">
                      <div className="aspect-square bg-white p-3">
                        {product.images.length > 0 ? (
                          <button
                            type="button"
                            className="h-full w-full"
                            onClick={() => {
                              setPreviewProduct({ name: product.name, images: product.images });
                              setPreviewImageIndex(0);
                            }}
                            aria-label={`${product.name} ki saari photos dekhein`}
                          >
                            <img src={product.images[0]} alt={product.name} className="h-full w-full object-contain" />
                          </button>
                        ) : (
                          <div className="grid h-full place-items-center text-sm text-slate-400">Photo coming soon</div>
                        )}
                      </div>
                      <div className="border-t p-3">
                        <p className="min-h-10 text-sm font-medium leading-5 text-slate-900">{product.name}</p>
                        <p className="mt-1 text-base font-bold text-green-700">{rupees(Number(product.wholesalePrice))}</p>
                        {!product.inStock && (
                          <p className="mt-1 text-xs font-semibold text-red-600">Out of stock</p>
                        )}
                        <div className="mt-3 flex items-center justify-between gap-2">
                          <Button
                            type="button"
                            size="icon"
                            variant="outline"
                            disabled={quantity === 0}
                            onClick={() => setQuantity(product.id, quantity <= Number(product.wholesaleMinQty || 1) ? 0 : quantity - 1)}
                            aria-label={`${product.name} ki quantity kam karein`}
                          >
                            <Minus className="h-4 w-4" />
                          </Button>
                          <span className="min-w-7 text-center font-semibold">{quantity}</span>
                          <Button
                            type="button"
                            size="icon"
                            disabled={!product.inStock || quantity >= product.availableQuantity}
                            onClick={() => setQuantity(product.id, quantity ? quantity + 1 : Number(product.wholesaleMinQty || 1))}
                            aria-label={`${product.name} cart mein add karein`}
                          >
                            <Plus className="h-4 w-4" />
                          </Button>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          </>
        )}

        {!catalogue.isLoading && !categories.length && (
          <p className="rounded-lg border bg-white p-6 text-center text-slate-500">Wholesale products abhi add nahi hue hain.</p>
        )}
      </main>

      <Dialog open={cartOpen} onOpenChange={open => {
        setCartOpen(open);
        if (!open) setSuccessOrder(null);
      }}>
        <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{successOrder ? "Order submit ho gaya" : "Your wholesale order"}</DialogTitle>
          </DialogHeader>

          {successOrder ? (
            <div className="space-y-4 py-4 text-center">
              <PackageCheck className="mx-auto h-14 w-14 text-green-600" />
              <p className="text-lg font-bold text-slate-900">Thank you! Order mil gaya.</p>
              <p className="text-sm text-slate-600">Order number: <strong>{successOrder.orderNumber}</strong></p>
              <p className="text-sm text-slate-600">Total: <strong>{rupees(successOrder.totalAmount)}</strong></p>
              <Button type="button" className="w-full" onClick={() => setCartOpen(false)}>Catalogue par wapas jayein</Button>
            </div>
          ) : (
            <div className="space-y-5">
              <div className="space-y-3">
                {!cartLines.length && <p className="rounded-md bg-slate-100 p-3 text-sm text-slate-600">Aapka cart abhi khaali hai.</p>}
                {cartLines.map(line => (
                  <div key={line.productId} className="flex items-center justify-between gap-3 border-b pb-3 text-sm">
                    <span className="min-w-0 flex-1 font-medium text-slate-800">
                      {line.product.name} × {line.quantity}
                      {!line.product.inStock && <span className="ml-2 text-xs text-red-600">Out of stock</span>}
                    </span>
                    <span className="font-semibold">{rupees(Number(line.product.wholesalePrice) * line.quantity)}</span>
                  </div>
                ))}
                {cartLines.length > 0 && (
                  <div className="flex items-center justify-between text-lg font-bold">
                    <span>Total</span><span>{rupees(total)}</span>
                  </div>
                )}
                {hasUnavailableItem && (
                  <p className="rounded-md bg-red-50 p-3 text-sm font-medium text-red-700">
                    Out of stock product ko minus button se cart se hata dijiye.
                  </p>
                )}
              </div>

              <div className="space-y-3 border-t pt-4">
                <div>
                  <Label htmlFor="wholesale-shop">Shop / Firm name (optional)</Label>
                  <Input id="wholesale-shop" value={customer.shopName} onChange={event => setCustomer(current => ({ ...current, shopName: event.target.value }))} />
                </div>
                <div>
                  <Label htmlFor="wholesale-name">Aapka naam *</Label>
                  <Input id="wholesale-name" value={customer.customerName} onChange={event => setCustomer(current => ({ ...current, customerName: event.target.value }))} />
                </div>
                <div>
                  <Label htmlFor="wholesale-phone">Mobile number *</Label>
                  <Input id="wholesale-phone" inputMode="tel" value={customer.customerPhone} onChange={event => setCustomer(current => ({ ...current, customerPhone: event.target.value }))} />
                </div>
                <div>
                  <Label htmlFor="wholesale-address">Pura delivery address *</Label>
                  <Textarea id="wholesale-address" value={customer.shippingAddress} onChange={event => setCustomer(current => ({ ...current, shippingAddress: event.target.value }))} />
                </div>
              </div>

              <Button
                type="button"
                className="min-h-12 w-full text-base"
                disabled={createOrder.isPending || !cartLines.length || hasUnavailableItem || !customer.customerName || !customer.customerPhone || !customer.shippingAddress}
                onClick={submitOrder}
              >
                {createOrder.isPending ? "Order submit ho raha hai..." : "Order Submit Karein"}
              </Button>
              <p className="text-center text-xs text-slate-500">Order submit hone ke baad Patel Electricals aapse confirm karega.</p>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(previewProduct)} onOpenChange={open => {
        if (!open) {
          setPreviewProduct(null);
          setPreviewImageIndex(0);
        }
      }}>
        <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{previewProduct?.name}</DialogTitle>
          </DialogHeader>
          {previewProduct && (
            <div className="space-y-3">
              <div className="flex min-h-72 items-center justify-center rounded-lg bg-white p-3">
                <img
                  src={previewProduct.images[previewImageIndex]}
                  alt={`${previewProduct.name} photo ${previewImageIndex + 1}`}
                  className="max-h-[58vh] w-full object-contain"
                />
              </div>
              {previewProduct.images.length > 1 && (
                <div className="grid grid-cols-4 gap-2 sm:grid-cols-6">
                  {previewProduct.images.map((imageUrl, index) => (
                    <button
                      key={`${imageUrl}-${index}`}
                      type="button"
                      onClick={() => setPreviewImageIndex(index)}
                      className={`aspect-square overflow-hidden rounded-md border-2 bg-white p-1 ${index === previewImageIndex ? "border-blue-600" : "border-transparent"}`}
                      aria-label={`${previewProduct.name} photo ${index + 1}`}
                    >
                      <img src={imageUrl} alt="" className="h-full w-full object-contain" />
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
