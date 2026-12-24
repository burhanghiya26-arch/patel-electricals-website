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
