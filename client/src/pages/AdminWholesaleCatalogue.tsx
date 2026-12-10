import { useAuth } from "@/_core/hooks/useAuth";
import { AdminNav } from "./AdminDashboard";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { trpc } from "@/lib/trpc";
import { AlertTriangle, Download, FileText, ImageIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { useLocation } from "wouter";

function downloadBase64Pdf(base64: string, fileName: string) {
  const bytes = atob(base64);
  const data = new Uint8Array(bytes.length);
  for (let index = 0; index < bytes.length; index += 1) data[index] = bytes.charCodeAt(index);
  const url = URL.createObjectURL(new Blob([data], { type: "application/pdf" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export default function AdminWholesaleCatalogue() {
  const { user, isAuthenticated } = useAuth();
  const [, setLocation] = useLocation();
  const [selectedCategory, setSelectedCategory] = useState("all");
  const products = trpc.wholesaleCatalogue.products.useQuery(undefined, {
    enabled: isAuthenticated && user?.role === "admin",
  });

  const categories = useMemo(() => {
    const counts = new Map<number, { id: number; name: string; count: number }>();
    (products.data || []).forEach(product => {
      const current = counts.get(product.categoryId);
      counts.set(product.categoryId, {
        id: product.categoryId,
        name: product.categoryName,
        count: (current?.count || 0) + 1,
      });
    });
    return Array.from(counts.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [products.data]);

  const selectedCount = selectedCategory === "all"
    ? (products.data || []).length
    : (products.data || []).filter(product => product.categoryId === Number(selectedCategory)).length;

  const generateCatalogue = trpc.wholesaleCatalogue.generate.useMutation({
    onSuccess: result => {
      if (result.url) {
        const link = document.createElement("a");
        link.href = result.url;
        link.download = result.fileName;
        link.target = "_blank";
        document.body.appendChild(link);
        link.click();
        link.remove();
      } else if (result.base64) {
        downloadBase64Pdf(result.base64, result.fileName);
      }
      toast.success(`${result.productCount} products ka catalogue download ho gaya.`);
    },
    onError: error => toast.error(error.message),
  });

  if (!isAuthenticated || user?.role !== "admin") {
    return (
      <div className="min-h-screen bg-background grid place-items-center p-4">
        <Card className="max-w-md"><CardContent className="p-6 text-center">
          <AlertTriangle className="mx-auto mb-4 h-12 w-12 text-destructive" />
          <h1 className="text-xl font-bold">Admin access required</h1>
          <p className="mt-2 text-sm text-muted-foreground">Catalogue banane ke liye admin login karein.</p>
          <Button className="mt-5" onClick={() => setLocation("/admin/login")}>Admin Login</Button>
        </CardContent></Card>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-muted/30">
      <AdminNav current="/admin/catalogue" />
      <main className="container max-w-4xl space-y-6 py-7">
        <div>
          <h1 className="text-2xl font-bold">Wholesale Catalogue PDF</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Customer ko WhatsApp par bhejne ke liye sirf photo, product naam aur wholesale price wala PDF banayein.
          </p>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><FileText className="h-5 w-5" /> Catalogue banayein</CardTitle>
          </CardHeader>
          <CardContent className="space-y-5">
            <div>
              <Label>Category</Label>
              <Select value={selectedCategory} onValueChange={setSelectedCategory}>
                <SelectTrigger className="mt-2"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All in-stock wholesale products</SelectItem>
                  {categories.map(category => (
                    <SelectItem key={category.id} value={String(category.id)}>{category.name} ({category.count})</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="rounded-lg border border-blue-100 bg-blue-50 p-4 text-sm text-blue-950">
              <p className="font-semibold">PDF mein kya dikhega</p>
              <p className="mt-1">Product photo, product naam aur wholesale price. Out-of-stock products, commission, profit aur stock quantity nahi dikhegi.</p>
            </div>

            <Button
              type="button"
              className="min-h-11 w-full sm:w-auto"
              disabled={generateCatalogue.isPending || products.isLoading || selectedCount === 0}
              onClick={() => generateCatalogue.mutate({ categoryId: selectedCategory === "all" ? null : Number(selectedCategory) })}
            >
              <Download className="mr-2 h-4 w-4" />
              {generateCatalogue.isPending ? "Catalogue ban raha hai..." : `Download Catalogue PDF (${selectedCount} products)`}
            </Button>
            {!products.isLoading && selectedCount === 0 && <p className="text-sm text-amber-700">Is category mein abhi in-stock wholesale products nahi hain.</p>}
          </CardContent>
        </Card>

        <Card>
          <CardContent className="flex gap-3 p-5 text-sm text-muted-foreground">
            <ImageIcon className="mt-0.5 h-5 w-5 shrink-0" />
            <p>Har product ki main uploaded photo PDF mein aayegi. Photo add ya change karne ke liye Admin Products mein product edit karein.</p>
          </CardContent>
        </Card>
      </main>
    </div>
  );
}
