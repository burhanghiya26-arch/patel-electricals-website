import { eq, and, like, desc, asc, sql, or, lte, gte, lt, getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import {
  InsertUser, users, products, inventory, cartItems, orders, orderItems,
  quotations, categories, gstConfiguration, shippingRates, pinCodeZones, inventoryMovement,
  customerNotes, customerSegments, reviews, orderTracking, returnRequests, salesmanShops,
  counterSales, counterSaleItems
} from "../drizzle/schema";
import { ENV } from './_core/env';

let _db: ReturnType<typeof drizzle> | null = null;

export async function getDb() {
  if (!_db && process.env.DATABASE_URL) {
    try {
      _db = drizzle(process.env.DATABASE_URL);
    } catch (error) {
      console.warn("[Database] Failed to connect:", error);
      _db = null;
    }
  }
  return _db;
}

export async function executeRaw(sql: string): Promise<any> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  return await (db as any).execute(sql);
}

/**
 * Adds the product-content columns when a new version of the website starts.
 * Each ALTER is intentionally safe to run again: MySQL reports an existing
 * column and we simply continue. This lets Railway deploy the feature without
 * deleting or changing any existing products.
 */
export async function ensureProductContentColumns(): Promise<void> {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Product content columns were not checked because the database is unavailable");
    return;
  }

  const columns = [
    { name: "keyFeatures", definition: "JSON NULL" },
    { name: "specifications", definition: "JSON NULL" },
    { name: "seoMetaDescription", definition: "TEXT NULL" },
    { name: "seoKeywords", definition: "TEXT NULL" },
  ];

  for (const column of columns) {
    try {
      await (db as any).execute(`ALTER TABLE \`products\` ADD COLUMN \`${column.name}\` ${column.definition}`);
      console.log(`[Database] Added products.${column.name}`);
    } catch (error: any) {
      // MySQL/MariaDB error 1060 means the column already exists.
      if (error?.code !== "ER_DUP_FIELDNAME" && error?.errno !== 1060) {
        throw error;
      }
    }
  }
}

// ========================
// USER FUNCTIONS
// ========================

export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) throw new Error("User openId is required for upsert");
  const db = await getDb();
  if (!db) { console.warn("[Database] Cannot upsert user: database not available"); return; }

  try {
    const values: InsertUser = { openId: user.openId };
    const updateSet: Record<string, unknown> = {};
    const textFields = ["name", "email", "loginMethod"] as const;
    type TextField = (typeof textFields)[number];
    const assignNullable = (field: TextField) => {
      const value = user[field];
      if (value === undefined) return;
      const normalized = value ?? null;
      values[field] = normalized;
      updateSet[field] = normalized;
    };
    textFields.forEach(assignNullable);
    if (user.lastSignedIn !== undefined) { values.lastSignedIn = user.lastSignedIn; updateSet.lastSignedIn = user.lastSignedIn; }
    if (user.role !== undefined) { values.role = user.role; updateSet.role = user.role; }
    else if (user.openId === ENV.ownerOpenId) { values.role = 'admin'; updateSet.role = 'admin'; }
    if (!values.lastSignedIn) values.lastSignedIn = new Date();
    if (Object.keys(updateSet).length === 0) updateSet.lastSignedIn = new Date();
    await db.insert(users).values(values).onDuplicateKeyUpdate({ set: updateSet });
  } catch (error) {
    console.error("[Database] Failed to upsert user:", error);
    throw error;
  }
}

export async function getUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(users).where(eq(users.openId, openId)).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

export async function getUserById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

export async function getUserByEmail(email: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(users).where(eq(users.email, email)).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

export async function insertNewUser(data: { openId: string; email: string; name?: string; loginMethod?: string; businessPhone?: string; role?: 'user' | 'dealer' | 'sales_rep' | 'admin' }): Promise<void> {
  const dbConn = await getDb();
  if (!dbConn) throw new Error('Database not available');
  await dbConn.insert(users).values({
    openId: data.openId,
    email: data.email,
    name: data.name ?? null,
    loginMethod: data.loginMethod ?? 'email_phone',
    businessPhone: data.businessPhone ?? null,
    role: (data.role as any) ?? 'user',
    lastSignedIn: new Date(),
  } as any);
}
export async function getAllUsers(limit = 50, offset = 0) {
  const db = await getDb();
  if (!db) return [];
  return await db.select().from(users).orderBy(desc(users.createdAt)).limit(limit).offset(offset);
}

export async function updateUserProfile(userId: number, data: Record<string, unknown>) {
  const db = await getDb();
  if (!db) return false;
  await db.update(users).set({ ...data, updatedAt: new Date() } as any).where(eq(users.id, userId));
  return true;
}

export async function updateUserCreditLimit(userId: number, creditLimit: number, creditApproved: boolean) {
  const db = await getDb();
  if (!db) return false;
  await db.update(users).set({
    creditLimit: String(creditLimit),
    creditApproved,
    updatedAt: new Date()
  } as any).where(eq(users.id, userId));
  return true;
}

// ========================
// PRODUCT FUNCTIONS
// ========================

export async function getProductsByCategory(categoryId: number) {
  const db = await getDb();
  if (!db) return [];
  return await db.select().from(products).where(and(eq(products.categoryId, categoryId), eq(products.isActive, true), eq(products.wholesaleOnly, false)));
}

export async function searchProducts(query: string, categoryId?: number, minPrice?: number, maxPrice?: number) {
  const db = await getDb();
  if (!db) return [];
  const searchPattern = `%${query}%`;
  const conditions: any[] = [
    eq(products.isActive, true),
    eq(products.wholesaleOnly, false),
    or(
      like(products.partNumber, searchPattern),
      like(products.name, searchPattern),
      like(products.description, searchPattern)
    )
  ];
  if (categoryId) conditions.push(eq(products.categoryId, categoryId));
  
  // Add price range filtering - compare as DECIMAL
  if (minPrice !== undefined) {
    conditions.push(gte(sql`CAST(${products.basePrice} AS DECIMAL(10,2))`, minPrice));
  }
  if (maxPrice !== undefined) {
    conditions.push(lte(sql`CAST(${products.basePrice} AS DECIMAL(10,2))`, maxPrice));
  }
  
  return await db.select().from(products).where(and(...conditions));
}

export async function getProductById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(products).where(eq(products.id, id)).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

export async function getProductByPartNumber(partNumber: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(products).where(eq(products.partNumber, partNumber)).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

export async function getAllProducts(limit = 50, offset = 0) {
  const db = await getDb();
  if (!db) return [];
  return await db.select({
    ...getTableColumns(products),
    quantityInStock: inventory.quantityInStock,
    minimumOrderQuantity: inventory.minimumOrderQuantity,
  }).from(products)
    .leftJoin(inventory, eq(products.id, inventory.productId))
    .where(and(eq(products.isActive, true), eq(products.wholesaleOnly, false)))
    .limit(limit)
    .offset(offset);
}
export async function getAllProductsAdmin(limit = 100, offset = 0) {
  const db = await getDb();
  if (!db) return [];

  try {
    return await db
      .select()
      .from(products)
      .where(eq(products.isActive, true))
      .limit(limit)
      .offset(offset);
  } catch (err) {
    console.error("GET ALL PRODUCTS ERROR =", err);
    throw err;
  }
}

/**
 * The public wholesale catalogue deliberately exposes only products that have
 * a wholesale price. It also includes wholesale-only products, because this
 * list is meant for wholesale buyers rather than regular website shoppers.
 */
function getCatalogueImageUrls(imageUrl: string | null, productImages: unknown): string[] {
  let uploadedImages: unknown = productImages;
  if (typeof productImages === "string") {
    try {
      uploadedImages = JSON.parse(productImages);
    } catch {
      uploadedImages = [];
    }
  }

  const extraImages = Array.isArray(uploadedImages)
    ? uploadedImages.filter((url): url is string => typeof url === "string" && url.trim().length > 0)
    : [];
  return Array.from(new Set([imageUrl, ...extraImages].filter((url): url is string => Boolean(url && url.trim()))));
}

export async function getWholesaleCatalogueProducts() {
  const [allProducts, allCategories, allInventory] = await Promise.all([
    getAllProductsAdmin(1000, 0),
    getAllCategories(),
    getAllInventory(),
  ]);
  const categoryNames = new Map(allCategories.map(category => [category.id, category.name]));
  const stockByProductId = new Map(allInventory.map(item => [item.productId, item.quantityInStock]));

  return allProducts
    .filter(product => product.wholesalePrice !== null && Number(product.wholesalePrice) > 0)
    .map(product => {
      const minimumQuantity = product.wholesaleMinQty || 1;
      return {
        id: product.id,
        name: product.name,
        imageUrl: product.imageUrl,
        images: getCatalogueImageUrls(product.imageUrl, product.productImages),
        wholesalePrice: product.wholesalePrice,
        wholesaleMinQty: minimumQuantity,
        categoryId: product.categoryId,
        categoryName: categoryNames.get(product.categoryId) || "General",
        // We do not show stock count to customers, but an unavailable product
        // must be visibly marked and cannot be added to their order.
        availableQuantity: Math.max(0, Number(stockByProductId.get(product.id) || 0)),
        inStock: Number(stockByProductId.get(product.id) || 0) >= minimumQuantity,
      };
    });
}

/**
 * A wholesale buyer may place an order without creating a website login.  We
 * still create or reuse a normal customer row so the existing Orders/Admin
 * screens can safely display and manage that order.
 */
export async function getOrCreateWholesaleCustomer(input: {
  name: string;
  phone: string;
  shopName?: string;
  shippingAddress: string;
}) {
  const database = await getDb();
  if (!database) throw new Error("Database not available");

  const phoneKey = input.phone.replace(/\D/g, "").slice(-15);
  if (phoneKey.length < 8) throw new Error("A valid mobile number is required");

  const openId = `wholesale_${phoneKey}`;
  let customer = await getUserByOpenId(openId);

  if (customer) {
    await database.update(users).set({
      name: input.name,
      businessName: input.shopName || null,
      businessPhone: input.phone,
      businessAddress: input.shippingAddress,
      lastSignedIn: new Date(),
      updatedAt: new Date(),
    } as any).where(eq(users.id, customer.id));
    customer = await getUserByOpenId(openId);
  } else {
    try {
      await database.insert(users).values({
        openId,
        name: input.name,
        businessName: input.shopName || null,
        businessPhone: input.phone,
        businessAddress: input.shippingAddress,
        loginMethod: "wholesale_order",
        role: "user",
        lastSignedIn: new Date(),
      } as any);
    } catch (error: any) {
      // Two submits with the same number can race. The row is safe to reuse.
      if (error?.code !== "ER_DUP_ENTRY" && error?.errno !== 1062) throw error;
    }
    customer = await getUserByOpenId(openId);
  }

  if (!customer) throw new Error("Wholesale customer could not be saved");
  return customer;
}

export async function createProduct(data: any) {
  const db = await getDb();
  if (!db) return undefined;
  
  const insertData: any = {
    partNumber: data.partNumber || `PART-${Date.now()}`,
    name: data.name || 'Unnamed Product',
    description: data.description || null,
    categoryId: data.categoryId || 1,
    keyFeatures: data.keyFeatures || null,
    specifications: data.specifications || null,
    seoMetaDescription: data.seoMetaDescription || null,
    seoKeywords: data.seoKeywords || null,
    basePrice: String(data.basePrice || '0'),
    counterPrice: data.counterPrice ? String(data.counterPrice) : null,
    defaultUnit: ["piece", "meter", "roll", "box"].includes(data.defaultUnit) ? data.defaultUnit : "piece",
    wholesalePrice: data.wholesalePrice ? String(data.wholesalePrice) : null,
    salesmanCommissionPerUnit: String(Math.max(0, Number(data.salesmanCommissionPerUnit || 0))),
    purchaseCost: data.purchaseCost ? String(data.purchaseCost) : null,
    wholesaleMinQty: Number(data.wholesaleMinQty || 1),
    wholesaleOnly: Boolean(data.wholesaleOnly),
    compatibleModels: data.compatibleModels || null,
    compatibleBrands: data.compatibleBrands || null,
    alternatePartNumbers: data.alternatePartNumbers || null,
    imageUrl: data.imageUrl || null,
    productImages: data.productImages || null,
    explodedViewUrl: data.explodedViewUrl || null,
    colorOptions: data.colorOptions || null,
    sizeOptions: data.sizeOptions || null,
    stockQty: Number(data.stockQty || 0),
    minOrderQty: Number(data.minOrderQty || 1),
    isActive: data.isActive !== undefined ? Boolean(data.isActive) : true,
  };
  
  const result = await db.insert(products).values(insertData);
  return result;
}

export async function updateProduct(id: number, data: Record<string, unknown>) {
  const db = await getDb();
  if (!db) return false;

  try {
    await db
      .update(products)
      .set({ ...data, updatedAt: new Date() } as any)
      .where(eq(products.id, id));

    return true;
  } catch (err) {
    console.error("UPDATE PRODUCT ERROR =", err);
    throw err;
  }
}

export async function deleteProduct(id: number) {
  const db = await getDb();
  if (!db) return false;
  await db.update(products).set({ isActive: false, updatedAt: new Date() } as any).where(eq(products.id, id));
  return true;
}

// ========================
// CATEGORY FUNCTIONS
// ========================

export async function getAllCategories() {
  const db = await getDb();
  if (!db) return [];
  return await db.select().from(categories);
}

export async function createCategory(data: any) {
  const db = await getDb();
  if (!db) return undefined;
  return await db.insert(categories).values(data);
}

export async function updateCategory(id: number, name: string, description?: string) {
  const db = await getDb();
  if (!db) return false;
  await db.update(categories)
    .set({
      name,
      description: description || null,
    })
    .where(eq(categories.id, id));
  return true;
}

export async function deleteCategory(id: number) {
  const db = await getDb();
  if (!db) return false;
  await db.delete(categories).where(eq(categories.id, id));
  return true;
}

// ========================
// INVENTORY FUNCTIONS
// ========================

export async function getInventoryByProductId(productId: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(inventory).where(eq(inventory.productId, productId)).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

export async function getAllInventory() {
  const db = await getDb();
  if (!db) return [];
  return await db.select().from(inventory);
}

export async function upsertInventory(productId: number, data: any) {
  const db = await getDb();
  if (!db) return false;
  const existing = await getInventoryByProductId(productId);
  if (existing) {
    await db.update(inventory).set({ ...data, updatedAt: new Date() } as any).where(eq(inventory.id, existing.id));
  } else {
    await db.insert(inventory).values({ productId, ...data } as any);
  }
  return true;
}

// ========================
// CART FUNCTIONS
// ========================

export async function getCartItems(userId: number) {
  const db = await getDb();
  if (!db) return [];
  return await db.select().from(cartItems).where(eq(cartItems.userId, userId));
}

export async function addToCart(userId: number, productId: number, quantity: number, price?: number, selectedColor?: string, selectedSize?: string) {
  const db = await getDb();
  if (!db) return undefined;
  const existing = await db.select().from(cartItems).where(
    and(eq(cartItems.userId, userId), eq(cartItems.productId, productId))
  ).limit(1);
  if (existing.length > 0) {
    await db.update(cartItems).set({ quantity: existing[0].quantity + quantity, selectedColor: selectedColor || existing[0].selectedColor, selectedSize: selectedSize || existing[0].selectedSize, updatedAt: new Date() }).where(eq(cartItems.id, existing[0].id));
    return existing[0];
  }
  return await db.insert(cartItems).values({ productId, quantity, userId, addedPrice: price ? String(price) : undefined, selectedColor, selectedSize } as any);
}

export async function removeFromCart(cartItemId: number) {
  const db = await getDb();
  if (!db) return false;
  await db.delete(cartItems).where(eq(cartItems.id, cartItemId));
  return true;
}

export async function clearCart(userId: number) {
  const db = await getDb();
  if (!db) return false;
  await db.delete(cartItems).where(eq(cartItems.userId, userId));
  return true;
}

// ========================
// ORDER FUNCTIONS
// ========================

export async function createOrder(orderData: any): Promise<number | undefined> {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.insert(orders).values(orderData);

  // MySQL returns insertId in the result
  return (result as any)[0]?.insertId || (result as any).insertId || undefined;
}

export async function getOrderById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(orders).where(eq(orders.id, id)).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

// ========================
// COUNTER / REPAIR / SITE BILLING
// ========================

type CounterBillItemDraft = {
  productId?: number | null;
  sourceType: "shop_stock" | "outside_material" | "repair_labour" | "fitting_charge";
  description: string;
  unit: string;
  quantity: number;
  listedRate: number;
  unitPrice: number;
  purchaseCost: number;
};

type CounterBillDraft = {
  billNumber: string;
  saleType: "counter" | "repair" | "site_work";
  customerName?: string;
  customerPhone?: string;
  customerAddress?: string;
  customerEmail?: string;
  workDescription?: string;
  deliveryDate?: string;
  quotationNumber?: string;
  paymentMethod: "cash" | "upi" | "card" | "bank_transfer" | "credit";
  amountPaid: number;
  showDiscount: boolean;
  notes?: string;
  createdByUserId: number;
  items: CounterBillItemDraft[];
};

const roundCounterMoney = (amount: number) => Math.round((amount + Number.EPSILON) * 100) / 100;

export async function getCounterBillingProducts() {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({
    id: products.id,
    name: products.name,
    partNumber: products.partNumber,
    basePrice: products.basePrice,
    counterPrice: products.counterPrice,
    wholesalePrice: products.wholesalePrice,
    defaultUnit: products.defaultUnit,
    purchaseCost: products.purchaseCost,
    imageUrl: products.imageUrl,
    productImages: products.productImages,
    quantityInStock: inventory.quantityInStock,
  }).from(products)
    .leftJoin(inventory, eq(products.id, inventory.productId))
    .where(eq(products.isActive, true))
    .orderBy(asc(products.name))
    .limit(500);
  return rows.map(row => ({
    ...row,
    images: getCatalogueImageUrls(row.imageUrl, row.productImages),
  }));
}

export async function getCounterSaleById(counterSaleId: number) {
  const db = await getDb();
  if (!db) return undefined;
  const sales = await db.select().from(counterSales).where(eq(counterSales.id, counterSaleId)).limit(1);
  if (!sales[0]) return undefined;
  const items = await db.select().from(counterSaleItems)
    .where(eq(counterSaleItems.counterSaleId, counterSaleId))
    .orderBy(asc(counterSaleItems.id));
  return { ...sales[0], items };
}

export async function getRecentCounterSales(limit = 30) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(counterSales).orderBy(desc(counterSales.createdAt)).limit(limit);
}

type CounterCustomerLookup = {
  key: string;
  name: string;
  phone: string;
  address: string;
  email: string;
  billCount: number;
  totalDue: number;
  lastBillNumber: string;
  lastBillDate: Date;
};

const counterCustomerPhoneKey = (phone: unknown) => {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
};

const counterCustomerNameKey = (name: unknown) => String(name || "").trim().toLowerCase().replace(/\s+/g, " ");

const isCustomerCounterBill = (sale: { customerName?: string | null; customerPhone?: string | null; notes?: string | null }) => {
  const name = String(sale.customerName || "").trim();
  const phone = String(sale.customerPhone || "").trim();
  return Boolean(name || phone) && !String(sale.notes || "").startsWith("[quick-stock-sale]");
};

/**
 * Builds a reusable Customer Book from existing counter invoices. The latest
 * saved invoice supplies the customer's details, so no second customer table
 * or migration is needed and older bills are available immediately.
 */
export async function findCounterCustomers(search: string): Promise<CounterCustomerLookup[]> {
  const db = await getDb();
  if (!db) return [];

  const term = search.trim();
  if (term.length < 2) return [];
  const pattern = `%${term}%`;
  const sales = await db.select().from(counterSales)
    .where(or(like(counterSales.customerName, pattern), like(counterSales.customerPhone, pattern)))
    .orderBy(desc(counterSales.createdAt))
    .limit(500);

  const customers = new Map<string, CounterCustomerLookup>();
  for (const sale of sales) {
    if (!isCustomerCounterBill(sale)) continue;
    const phoneKey = counterCustomerPhoneKey(sale.customerPhone);
    const nameKey = counterCustomerNameKey(sale.customerName);
    const key = phoneKey ? `phone:${phoneKey}` : `name:${nameKey}`;
    const current = customers.get(key);
    const due = Number(sale.balanceDue || 0);

    if (current) {
      current.billCount += 1;
      current.totalDue = roundCounterMoney(current.totalDue + (Number.isFinite(due) ? due : 0));
      continue;
    }

    customers.set(key, {
      key,
      name: String(sale.customerName || "").trim(),
      phone: String(sale.customerPhone || "").trim(),
      address: String(sale.customerAddress || "").trim(),
      email: String(sale.customerEmail || "").trim(),
      billCount: 1,
      totalDue: Number.isFinite(due) ? due : 0,
      lastBillNumber: sale.billNumber,
      lastBillDate: sale.createdAt,
    });
  }

  return Array.from(customers.values());
}

export async function getCounterCustomerHistory(input: { phone?: string; name?: string }) {
  const db = await getDb();
  if (!db) return { history: [], totalDue: 0, billCount: 0 };

  const phoneKey = counterCustomerPhoneKey(input.phone);
  const name = String(input.name || "").trim();
  if (!phoneKey && !name) return { history: [], totalDue: 0, billCount: 0 };

  const sales = phoneKey
    ? await db.select().from(counterSales)
      .where(like(counterSales.customerPhone, `%${phoneKey}%`))
      .orderBy(desc(counterSales.createdAt))
      .limit(100)
    : await db.select().from(counterSales)
      .where(eq(counterSales.customerName, name))
      .orderBy(desc(counterSales.createdAt))
      .limit(100);

  const history = sales.filter(sale => {
    if (!isCustomerCounterBill(sale)) return false;
    return phoneKey
      ? counterCustomerPhoneKey(sale.customerPhone) === phoneKey
      : counterCustomerNameKey(sale.customerName) === counterCustomerNameKey(name);
  });
  const totalDue = roundCounterMoney(history.reduce((sum, sale) => sum + Number(sale.balanceDue || 0), 0));

  return {
    history,
    totalDue,
    billCount: history.length,
  };
}

/**
 * Customer invoices and internal quick stock sales use separate sequences.
 * Quick sales should never create gaps in the customer-facing CNT series.
 */
export async function getNextCounterBillNumber(isQuickSale = false) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable");
  if (isQuickSale) {
    const rows = await db.select({ latestId: sql<number>`COALESCE(MAX(${counterSales.id}), 0)` }).from(counterSales);
    return `QCK-${String(Number(rows[0]?.latestId || 0) + 1).padStart(4, "0")}`;
  }
  // Counting rows can reuse a number after an old bill is deleted. Read the
  // largest existing CNT suffix instead, so the unique billNumber never
  // collides with an older invoice.
  const rows = await db.select({
    latestNumber: sql<number>`COALESCE(MAX(CAST(SUBSTRING_INDEX(${counterSales.billNumber}, '-', -1) AS UNSIGNED)), 0)`,
  }).from(counterSales).where(sql`${counterSales.billNumber} LIKE 'CNT-%'`);
  return `CNT-${String(Number(rows[0]?.latestNumber || 0) + 1).padStart(4, "0")}`;
}

/** Counter/repair/site bills where the customer still has money due. */
export async function getCounterSalesWithDue(limit = 100) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(counterSales)
    .where(sql`CAST(${counterSales.balanceDue} AS DECIMAL(12,2)) > 0`)
    .orderBy(desc(counterSales.createdAt))
    .limit(limit);
}

/**
 * Adds a payment to a saved bill without ever allowing its received amount to
 * exceed the bill total. The invoice switches to paid automatically when the
 * remaining balance reaches zero.
 */
export async function receiveCounterSalePayment(input: {
  billId: number;
  amount: number;
  paymentMethod: "cash" | "upi" | "card" | "bank_transfer" | "credit";
}) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable");
  const bill = await getCounterSaleById(input.billId);
  if (!bill) throw new Error("Bill was not found");

  const due = roundCounterMoney(Number(bill.balanceDue || 0));
  const amount = roundCounterMoney(Number(input.amount));
  if (due <= 0) throw new Error("This bill is already paid.");
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter a valid received amount.");
  if (amount > due) throw new Error(`Received amount cannot be more than the due amount (${due}).`);

  const totalAmount = roundCounterMoney(Number(bill.totalAmount || 0));
  const amountPaid = roundCounterMoney(Number(bill.amountPaid || 0) + amount);
  const balanceDue = roundCounterMoney(Math.max(0, totalAmount - amountPaid));
  const paymentStatus = balanceDue <= 0 ? "paid" : "partial";
  await db.update(counterSales).set({
    amountPaid: String(amountPaid),
    balanceDue: String(balanceDue),
    paymentStatus,
    paymentMethod: input.paymentMethod,
    updatedAt: new Date(),
  }).where(eq(counterSales.id, input.billId));

  return getCounterSaleById(input.billId);
}

function indiaDateString(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  const get = (type: string) => parts.find(part => part.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Start/end timestamps for one India calendar day. Database timestamps are
 * stored in UTC, so DATE(createdAt) was incorrectly using the server date. */
function indiaDateRange(date: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error("Invalid report date");
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const start = new Date(Date.UTC(year, month, day, 0, 0, 0) - (5.5 * 60 * 60 * 1000));
  return { start, end: new Date(start.getTime() + (24 * 60 * 60 * 1000)) };
}

function indiaMonthRange(month: string) {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) throw new Error("Invalid report month");
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const start = new Date(Date.UTC(year, monthIndex, 1, 0, 0, 0) - (5.5 * 60 * 60 * 1000));
  const end = new Date(Date.UTC(year, monthIndex + 1, 1, 0, 0, 0) - (5.5 * 60 * 60 * 1000));
  return { start, end };
}

export async function getCounterSalesTodaySummary() {
  return getCounterSalesSummaryByDate(indiaDateString());
}

export async function getCounterSalesSummaryByDate(date: string) {
  const db = await getDb();
  if (!db) return { billCount: 0, totalSales: 0, totalReceived: 0, totalDue: 0, totalProfit: 0 };
  const range = indiaDateRange(date);
  const rows = await db.select({
    billCount: sql<number>`COUNT(*)`,
    totalSales: sql<string>`COALESCE(SUM(${counterSales.totalAmount}), 0)`,
    totalReceived: sql<string>`COALESCE(SUM(${counterSales.amountPaid}), 0)`,
    totalDue: sql<string>`COALESCE(SUM(${counterSales.balanceDue}), 0)`,
    totalProfit: sql<string>`COALESCE(SUM(${counterSales.grossProfit}), 0)`,
  }).from(counterSales).where(and(
    gte(counterSales.createdAt, range.start),
    lt(counterSales.createdAt, range.end),
  ));
  const selectedDate = rows[0];
  return {
    billCount: Number(selectedDate?.billCount || 0),
    totalSales: Number(selectedDate?.totalSales || 0),
    totalReceived: Number(selectedDate?.totalReceived || 0),
    totalDue: Number(selectedDate?.totalDue || 0),
    totalProfit: Number(selectedDate?.totalProfit || 0),
  };
}

export async function getCounterSalesSummaryByMonth(month: string) {
  const db = await getDb();
  if (!db) return { billCount: 0, totalSales: 0, totalReceived: 0, totalDue: 0, totalProfit: 0 };
  const range = indiaMonthRange(month);
  const rows = await db.select({
    billCount: sql<number>`COUNT(*)`,
    totalSales: sql<string>`COALESCE(SUM(${counterSales.totalAmount}), 0)`,
    totalReceived: sql<string>`COALESCE(SUM(${counterSales.amountPaid}), 0)`,
    totalDue: sql<string>`COALESCE(SUM(${counterSales.balanceDue}), 0)`,
    totalProfit: sql<string>`COALESCE(SUM(${counterSales.grossProfit}), 0)`,
  }).from(counterSales).where(and(
    gte(counterSales.createdAt, range.start),
    lt(counterSales.createdAt, range.end),
  ));
  const selectedMonth = rows[0];
  return {
    billCount: Number(selectedMonth?.billCount || 0),
    totalSales: Number(selectedMonth?.totalSales || 0),
    totalReceived: Number(selectedMonth?.totalReceived || 0),
    totalDue: Number(selectedMonth?.totalDue || 0),
    totalProfit: Number(selectedMonth?.totalProfit || 0),
  };
}

/**
 * Stores the customer bill and all private cost/profit values. The invoice UI
 * only reads description, quantity and final selling rate; sourceType and
 * purchaseCost are intentionally never needed by the customer.
 */
export async function createCounterSale(input: CounterBillDraft) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable");

  const items = input.items.map(item => {
    const quantity = Math.max(1, Math.floor(Number(item.quantity)));
    const listedRate = roundCounterMoney(Math.max(0, Number(item.listedRate)));
    const unitPrice = roundCounterMoney(Math.max(0, Number(item.unitPrice)));
    const purchaseCost = roundCounterMoney(Math.max(0, Number(item.purchaseCost)));
    const totalPrice = roundCounterMoney(unitPrice * quantity);
    const totalCost = roundCounterMoney(purchaseCost * quantity);
    return { ...item, quantity, listedRate, unitPrice, purchaseCost, totalPrice, totalCost, profit: roundCounterMoney(totalPrice - totalCost) };
  });

  const listedAmount = roundCounterMoney(items.reduce((sum, item) => sum + item.listedRate * item.quantity, 0));
  const totalAmount = roundCounterMoney(items.reduce((sum, item) => sum + item.totalPrice, 0));
  const totalCost = roundCounterMoney(items.reduce((sum, item) => sum + item.totalCost, 0));
  const grossProfit = roundCounterMoney(totalAmount - totalCost);
  const amountPaid = roundCounterMoney(Math.min(Math.max(0, Number(input.amountPaid)), totalAmount));
  const balanceDue = roundCounterMoney(totalAmount - amountPaid);
  const paymentStatus = balanceDue <= 0 ? "paid" : amountPaid > 0 ? "partial" : "pending";

  const result = await db.insert(counterSales).values({
    billNumber: input.billNumber,
    saleType: input.saleType,
    customerName: input.customerName || null,
    customerPhone: input.customerPhone || null,
    customerAddress: input.customerAddress || null,
    customerEmail: input.customerEmail || null,
    workDescription: input.workDescription || null,
    deliveryDate: input.deliveryDate || null,
    quotationNumber: input.quotationNumber || null,
    listedAmount: String(listedAmount),
    discountAmount: String(roundCounterMoney(Math.max(0, listedAmount - totalAmount))),
    totalAmount: String(totalAmount),
    totalCost: String(totalCost),
    grossProfit: String(grossProfit),
    amountPaid: String(amountPaid),
    balanceDue: String(balanceDue),
    paymentMethod: input.paymentMethod,
    paymentStatus,
    showDiscount: input.showDiscount,
    notes: input.notes || null,
    createdByUserId: input.createdByUserId,
  });
  const counterSaleId = Number((result as any)[0]?.insertId || (result as any).insertId);
  if (!counterSaleId) throw new Error("Counter bill could not be saved");

  await db.insert(counterSaleItems).values(items.map(item => ({
    counterSaleId,
    productId: item.productId || null,
    sourceType: item.sourceType,
    description: item.description,
    unit: item.unit || "piece",
    quantity: item.quantity,
    listedRate: String(item.listedRate),
    unitPrice: String(item.unitPrice),
    totalPrice: String(item.totalPrice),
    purchaseCost: String(item.purchaseCost),
    totalCost: String(item.totalCost),
    profit: String(item.profit),
  })));

  // Only a product taken from the shop stock affects inventory. Outside
  // material, labour and fitting are billing lines, not stock lines.
  for (const item of items.filter(item => item.sourceType === "shop_stock" && item.productId)) {
    const current = await db.select().from(inventory).where(eq(inventory.productId, item.productId!)).limit(1);
    if (!current[0]) throw new Error(`${item.description} inventory was not found`);
    if (current[0].quantityInStock < item.quantity) throw new Error(`${item.description} does not have enough stock`);
    const newQuantity = current[0].quantityInStock - item.quantity;
    await db.update(inventory).set({ quantityInStock: newQuantity, updatedAt: new Date() }).where(eq(inventory.id, current[0].id));
    await db.insert(inventoryMovement).values({
      productId: item.productId!,
      quantityChanged: -item.quantity,
      movementType: "sale",
      reason: `Counter bill ${input.billNumber}`,
      previousQuantity: current[0].quantityInStock,
      newQuantity,
      performedBy: input.createdByUserId,
      notes: "Counter billing",
    });
  }

  return getCounterSaleById(counterSaleId);
}

/**
 * Updates a saved counter bill while keeping shop-stock quantities accurate.
 * The earlier billed stock is returned first, then the edited lines are
 * validated and deducted again. Outside material and labour never affect
 * inventory.
 */
export async function updateCounterSale(counterSaleId: number, input: Omit<CounterBillDraft, "billNumber">) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable");

  const existing = await getCounterSaleById(counterSaleId);
  if (!existing) throw new Error("Bill was not found");

  const items = input.items.map(item => {
    const quantity = Math.max(1, Math.floor(Number(item.quantity)));
    const listedRate = roundCounterMoney(Math.max(0, Number(item.listedRate)));
    const unitPrice = roundCounterMoney(Math.max(0, Number(item.unitPrice)));
    const purchaseCost = roundCounterMoney(Math.max(0, Number(item.purchaseCost)));
    const totalPrice = roundCounterMoney(unitPrice * quantity);
    const totalCost = roundCounterMoney(purchaseCost * quantity);
    return { ...item, quantity, listedRate, unitPrice, purchaseCost, totalPrice, totalCost, profit: roundCounterMoney(totalPrice - totalCost) };
  });

  const listedAmount = roundCounterMoney(items.reduce((sum, item) => sum + item.listedRate * item.quantity, 0));
  const totalAmount = roundCounterMoney(items.reduce((sum, item) => sum + item.totalPrice, 0));
  const totalCost = roundCounterMoney(items.reduce((sum, item) => sum + item.totalCost, 0));
  const grossProfit = roundCounterMoney(totalAmount - totalCost);
  const amountPaid = roundCounterMoney(Math.min(Math.max(0, Number(input.amountPaid)), totalAmount));
  const balanceDue = roundCounterMoney(totalAmount - amountPaid);
  const paymentStatus = balanceDue <= 0 ? "paid" : amountPaid > 0 ? "partial" : "pending";

  const returnedQuantity = new Map<number, number>();
  for (const item of existing.items.filter(item => item.sourceType === "shop_stock" && item.productId)) {
    const productId = item.productId!;
    returnedQuantity.set(productId, (returnedQuantity.get(productId) || 0) + Number(item.quantity));
  }
  const requestedQuantity = new Map<number, number>();
  for (const item of items.filter(item => item.sourceType === "shop_stock" && item.productId)) {
    const productId = item.productId!;
    requestedQuantity.set(productId, (requestedQuantity.get(productId) || 0) + item.quantity);
  }

  // Check availability as if the original bill has first been put back.
  for (const [productId, quantity] of requestedQuantity) {
    const current = await db.select().from(inventory).where(eq(inventory.productId, productId)).limit(1);
    if (!current[0] || current[0].quantityInStock + (returnedQuantity.get(productId) || 0) < quantity) {
      throw new Error("One or more edited items do not have enough stock");
    }
  }

  for (const item of existing.items.filter(item => item.sourceType === "shop_stock" && item.productId)) {
    const current = await db.select().from(inventory).where(eq(inventory.productId, item.productId!)).limit(1);
    if (!current[0]) throw new Error(`${item.description} inventory was not found`);
    const newQuantity = current[0].quantityInStock + Number(item.quantity);
    await db.update(inventory).set({ quantityInStock: newQuantity, updatedAt: new Date() }).where(eq(inventory.id, current[0].id));
    await db.insert(inventoryMovement).values({
      productId: item.productId!,
      quantityChanged: Number(item.quantity),
      movementType: "adjustment",
      reason: `Counter bill ${existing.billNumber} edited`,
      previousQuantity: current[0].quantityInStock,
      newQuantity,
      performedBy: input.createdByUserId,
      notes: "Previous counter bill quantity restored for edit",
    });
  }

  await db.delete(counterSaleItems).where(eq(counterSaleItems.counterSaleId, counterSaleId));
  await db.update(counterSales).set({
    saleType: input.saleType,
    customerName: input.customerName || null,
    customerPhone: input.customerPhone || null,
    customerAddress: input.customerAddress || null,
    customerEmail: input.customerEmail || null,
    workDescription: input.workDescription || null,
    deliveryDate: input.deliveryDate || null,
    quotationNumber: input.quotationNumber || null,
    listedAmount: String(listedAmount),
    discountAmount: String(roundCounterMoney(Math.max(0, listedAmount - totalAmount))),
    totalAmount: String(totalAmount),
    totalCost: String(totalCost),
    grossProfit: String(grossProfit),
    amountPaid: String(amountPaid),
    balanceDue: String(balanceDue),
    paymentMethod: input.paymentMethod,
    paymentStatus,
    showDiscount: input.showDiscount,
    notes: input.notes || null,
    updatedAt: new Date(),
  }).where(eq(counterSales.id, counterSaleId));
  await db.insert(counterSaleItems).values(items.map(item => ({
    counterSaleId,
    productId: item.productId || null,
    sourceType: item.sourceType,
    description: item.description,
    unit: item.unit || "piece",
    quantity: item.quantity,
    listedRate: String(item.listedRate),
    unitPrice: String(item.unitPrice),
    totalPrice: String(item.totalPrice),
    purchaseCost: String(item.purchaseCost),
    totalCost: String(item.totalCost),
    profit: String(item.profit),
  })));

  for (const item of items.filter(item => item.sourceType === "shop_stock" && item.productId)) {
    const current = await db.select().from(inventory).where(eq(inventory.productId, item.productId!)).limit(1);
    if (!current[0]) throw new Error(`${item.description} inventory was not found`);
    const newQuantity = current[0].quantityInStock - item.quantity;
    await db.update(inventory).set({ quantityInStock: newQuantity, updatedAt: new Date() }).where(eq(inventory.id, current[0].id));
    await db.insert(inventoryMovement).values({
      productId: item.productId!,
      quantityChanged: -item.quantity,
      movementType: "sale",
      reason: `Counter bill ${existing.billNumber} edited`,
      previousQuantity: current[0].quantityInStock,
      newQuantity,
      performedBy: input.createdByUserId,
      notes: "Updated counter billing",
    });
  }

  return getCounterSaleById(counterSaleId);
}

/**
 * Deletes one counter bill. Any items that came from shop stock are returned
 * to inventory first; outside material, labour and fitting have no stock to
 * restore.
 */
export async function deleteCounterSale(counterSaleId: number, performedBy: number) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable");

  const existing = await getCounterSaleById(counterSaleId);
  if (!existing) throw new Error("Bill was not found");

  for (const item of existing.items.filter(item => item.sourceType === "shop_stock" && item.productId)) {
    const current = await db.select().from(inventory).where(eq(inventory.productId, item.productId!)).limit(1);
    if (!current[0]) throw new Error(`${item.description} inventory was not found`);
    const newQuantity = current[0].quantityInStock + Number(item.quantity);
    await db.update(inventory).set({ quantityInStock: newQuantity, updatedAt: new Date() }).where(eq(inventory.id, current[0].id));
    await db.insert(inventoryMovement).values({
      productId: item.productId!,
      quantityChanged: Number(item.quantity),
      movementType: "adjustment",
      reason: `Counter bill ${existing.billNumber} deleted`,
      previousQuantity: current[0].quantityInStock,
      newQuantity,
      performedBy,
      notes: "Stock restored after counter bill deletion",
    });
  }

  await db.delete(counterSaleItems).where(eq(counterSaleItems.counterSaleId, counterSaleId));
  await db.delete(counterSales).where(eq(counterSales.id, counterSaleId));
  return { billNumber: existing.billNumber };
}

// ========================
// SALESMAN SHOP BOOK
// ========================

export type SalesmanShopInput = {
  id?: number;
  shopName: string;
  customerName: string;
  customerPhone: string;
  shippingAddress: string;
  notes?: string;
  salesmanId: number;
};

export async function getSalesmanShopById(shopId: number, salesmanId?: number) {
  const db = await getDb();
  if (!db) return undefined;
  const accessCondition = salesmanId === undefined
    ? eq(salesmanShops.id, shopId)
    : and(eq(salesmanShops.id, shopId), eq(salesmanShops.createdBySalesRepId, salesmanId));
  const rows = await db.select().from(salesmanShops).where(accessCondition).limit(1);
  return rows[0];
}

export async function getSalesmanShops(salesmanId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(salesmanShops)
    .where(eq(salesmanShops.createdBySalesRepId, salesmanId))
    .orderBy(desc(salesmanShops.lastBookedAt), desc(salesmanShops.updatedAt))
    .limit(500);
}

/**
 * A phone number represents one shop contact. New orders automatically save
 * a profile, while an existing profile is reused so the salesman need not
 * enter the shop details again.
 */
export async function saveSalesmanShop(input: SalesmanShopInput) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable");

  const details = {
    shopName: input.shopName,
    customerName: input.customerName,
    customerPhone: input.customerPhone,
    shippingAddress: input.shippingAddress,
    notes: input.notes || null,
  };

  if (input.id) {
    const existing = await getSalesmanShopById(input.id, input.salesmanId);
    if (!existing) throw new Error("Saved shop not found");
    await db.update(salesmanShops).set({ ...details, updatedAt: new Date() }).where(and(
      eq(salesmanShops.id, input.id),
      eq(salesmanShops.createdBySalesRepId, input.salesmanId),
    ));
    return { ...existing, ...details, updatedAt: new Date() };
  }

  const existing = await db.select().from(salesmanShops)
    .where(and(
      eq(salesmanShops.customerPhone, input.customerPhone),
      eq(salesmanShops.createdBySalesRepId, input.salesmanId),
    ))
    .limit(1);
  if (existing[0]) {
    await db.update(salesmanShops).set({ ...details, updatedAt: new Date() }).where(and(
      eq(salesmanShops.id, existing[0].id),
      eq(salesmanShops.createdBySalesRepId, input.salesmanId),
    ));
    return { ...existing[0], ...details, updatedAt: new Date() };
  }

  const result = await db.insert(salesmanShops).values({
    ...details,
    createdBySalesRepId: input.salesmanId,
  });
  const shopId = Number((result as any)[0]?.insertId || (result as any).insertId);
  const savedShop = await getSalesmanShopById(shopId, input.salesmanId);
  if (!savedShop) throw new Error("Saved shop could not be created");
  return savedShop;
}

export async function markSalesmanShopBooked(shopId: number, salesmanId: number) {
  const db = await getDb();
  if (!db) return;
  const now = new Date();
  await db.update(salesmanShops).set({
    lastBookedBySalesRepId: salesmanId,
    lastBookedAt: now,
    updatedAt: now,
  }).where(and(
    eq(salesmanShops.id, shopId),
    eq(salesmanShops.createdBySalesRepId, salesmanId),
  ));
}

export async function getSalesmanShopOrderHistory(shopId: number, salesmanId: number) {
  const db = await getDb();
  if (!db) return [];
  const shop = await getSalesmanShopById(shopId, salesmanId);
  if (!shop) throw new Error("Saved shop not found");

  // The phone fallback includes salesman orders created before the Shop Book
  // feature was added. New orders are also linked through salesmanShopId.
  const shopOrders = await db.select().from(orders)
    .where(and(
      eq(orders.createdBySalesRepId, salesmanId),
      or(eq(orders.salesmanShopId, shopId), eq(orders.customerPhone, shop.customerPhone)),
    ))
    .orderBy(desc(orders.createdAt))
    .limit(50);

  return Promise.all(shopOrders.map(async (order) => {
    const items = await db.select({
      productId: orderItems.productId,
      quantity: orderItems.quantity,
      unitPrice: orderItems.unitPrice,
      productName: products.name,
      partNumber: products.partNumber,
    }).from(orderItems)
      .leftJoin(products, eq(orderItems.productId, products.id))
      .where(eq(orderItems.orderId, order.id));
    return { ...order, items };
  }));
}

export async function setRazorpayOrderId(orderId: number, razorpayOrderId: string) {
  const database = await getDb();
  if (!database) throw new Error("Database is unavailable");
  await database
    .update(orders)
    .set({ razorpayOrderId, updatedAt: new Date() })
    .where(eq(orders.id, orderId));
}

export async function getOrderByRazorpayPaymentId(razorpayPaymentId: string) {
  const database = await getDb();
  if (!database) return undefined;
  const result = await database
    .select()
    .from(orders)
    .where(eq(orders.razorpayPaymentId, razorpayPaymentId))
    .limit(1);
  return result[0];
}

// ========================
// RETURN REQUEST FUNCTIONS
// ========================

export async function createReturnRequest(input: { orderId: number; userId: number; reason: string }) {
  const database = await getDb();
  if (!database) throw new Error("Database is unavailable");
  const result = await database.insert(returnRequests).values(input);
  return Number((result as any)[0]?.insertId || (result as any).insertId);
}

export async function getReturnRequestsByOrderId(orderId: number) {
  const database = await getDb();
  if (!database) return [];
  return database.select().from(returnRequests).where(eq(returnRequests.orderId, orderId)).orderBy(desc(returnRequests.createdAt));
}

export async function getAllReturnRequests() {
  const database = await getDb();
  if (!database) return [];
  return database.select().from(returnRequests).orderBy(desc(returnRequests.createdAt));
}

export async function updateReturnRequest(input: { id: number; status: "requested" | "approved" | "rejected" | "completed"; adminNote?: string }) {
  const database = await getDb();
  if (!database) throw new Error("Database is unavailable");
  await database.update(returnRequests).set({ status: input.status, adminNote: input.adminNote, updatedAt: new Date() }).where(eq(returnRequests.id, input.id));
}

export async function completeRazorpayPayment(input: {
  orderId: number;
  razorpayPaymentId: string;
}) {
  const database = await getDb();
  if (!database) throw new Error("Database is unavailable");
  await database
    .update(orders)
    .set({
      razorpayPaymentId: input.razorpayPaymentId,
      paymentStatus: "completed",
      updatedAt: new Date(),
    })
    .where(eq(orders.id, input.orderId));
}

export async function getOrdersByUserId(userId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(orders).where(eq(orders.userId, userId)).orderBy(desc(orders.createdAt));
}

export async function getAllOrders(limit = 50, offset = 0) {
  const db = await getDb();
  if (!db) return [];
  const orderList = await db.select().from(orders).orderBy(desc(orders.createdAt)).limit(limit).offset(offset);
  
  // Fetch items for each order with product names and images
  const ordersWithItems = await Promise.all(orderList.map(async (order) => {
    const items = await db.select({
      id: orderItems.id,
      quantity: orderItems.quantity,
      unitPrice: orderItems.unitPrice,
      totalPrice: orderItems.totalPrice,
      productName: products.name,
      partNumber: products.partNumber,
      basePrice: products.basePrice,
      price: orderItems.unitPrice,
      productImage: products.imageUrl,
      selectedColor: orderItems.selectedColor,
      selectedSize: orderItems.selectedSize,
    }).from(orderItems)
      .leftJoin(products, eq(orderItems.productId, products.id))
      .where(eq(orderItems.orderId, order.id));
    return { ...order, items };
  }));
  
  return ordersWithItems;
}

export async function updateOrderStatus(orderId: number, status: string, trackingNumber?: string) {
  const db = await getDb();
  if (!db) return false;
  const updateData: any = { orderStatus: status as any, updatedAt: new Date() };
  if (trackingNumber) updateData.trackingNumber = trackingNumber;
  
  // Record timestamp for each status change
  const now = new Date();
  if (status === 'confirmed') updateData.confirmedAt = now;
  else if (status === 'processing') updateData.processingAt = now;
  else if (status === 'shipped') updateData.shippedAt = now;
  else if (status === 'delivered') {
    updateData.deliveredAt = now;
    updateData.paymentStatus = 'completed';
  }
  
  await db.update(orders).set(updateData).where(eq(orders.id, orderId));
  return true;
}

export async function addOrderItems(orderId: number, items: any[]) {
  const db = await getDb();
  if (!db) return false;
  for (const item of items) {
    await db.insert(orderItems).values({ orderId, ...item });
  }
  return true;
}

export async function getOrderItems(orderId: number) {
  const db = await getDb();
  if (!db) return [];
  return await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));
}

export async function setManualShippingCharge(orderId: number, shippingCharge: number) {
  const database = await getDb();
  if (!database) return false;
  await database.update(orders).set({ manualShippingCharge: shippingCharge as any, updatedAt: new Date() }).where(eq(orders.id, orderId));
  return true;
}

// ========================
// DELIVERY STAFF & OTP CONFIRMATION
// ========================

// Keeping the assignment in the existing order_tracking table means this
// feature works without creating a new database table. The marker is never
// shown to delivery staff; it is only read by the secure server routes below.
const DELIVERY_ASSIGNMENT_PREFIX = "DELIVERY_ASSIGNMENT:";

function makeDeliveryAssignmentNote(deliveryStaffId: number, otp: string) {
  return `${DELIVERY_ASSIGNMENT_PREFIX}${JSON.stringify({ deliveryStaffId, otp })}`;
}

function readDeliveryAssignment(note: string | null) {
  if (!note?.startsWith(DELIVERY_ASSIGNMENT_PREFIX)) return null;
  try {
    const value = JSON.parse(note.slice(DELIVERY_ASSIGNMENT_PREFIX.length));
    if (typeof value.deliveryStaffId !== "number" || !/^\d{6}$/.test(value.otp)) return null;
    return value as { deliveryStaffId: number; otp: string };
  } catch {
    return null;
  }
}

export async function createDeliveryStaff(input: {
  name: string;
  email: string;
  phone?: string;
  password: string;
}) {
  const database = await getDb();
  if (!database) throw new Error("Database not available");

  const existing = await getUserByEmail(input.email);
  if (existing) throw new Error("This email is already in use");

  const bcrypt = await import("bcryptjs").then((module) => module.default || module);
  const passwordHash = await bcrypt.hash(input.password, 10);
  const result = await database.insert(users).values({
    openId: `delivery_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
    name: input.name,
    email: input.email,
    businessPhone: input.phone || null,
    passwordHash,
    loginMethod: "delivery_portal",
    // sales_rep is an existing restricted role. It has no admin permissions.
    role: "sales_rep",
    isVerified: true,
    lastSignedIn: new Date(),
  } as any);

  return { id: Number((result as any)[0]?.insertId || (result as any).insertId) };
}

export async function createSalesman(input: { name: string; email: string; phone?: string; password: string; commissionRate?: number }) {
  const database = await getDb();
  if (!database) throw new Error("Database not available");
  if (await getUserByEmail(input.email)) throw new Error("This email is already in use");
  const bcrypt = await import("bcryptjs").then((module) => module.default || module);
  const passwordHash = await bcrypt.hash(input.password, 10);
  const result = await database.insert(users).values({
    openId: `salesman_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
    name: input.name, email: input.email, businessPhone: input.phone || null, passwordHash,
    loginMethod: "salesman_portal", role: "sales_rep", isVerified: true, lastSignedIn: new Date(),
    commissionRate: String(input.commissionRate || 0),
  } as any);
  return { id: Number((result as any)[0]?.insertId || (result as any).insertId) };
}

export async function getSalesmen() {
  const database = await getDb();
  if (!database) return [];
  return database.select({ id: users.id, name: users.name, email: users.email, phone: users.businessPhone, isActive: users.isVerified, commissionRate: users.commissionRate })
    .from(users).where(eq(users.loginMethod, "salesman_portal")).orderBy(asc(users.name));
}

export async function updateSalesmanCommissionRate(salesmanId: number, commissionRate: number) {
  const database = await getDb();
  if (!database) throw new Error("Database not available");
  await database.update(users)
    .set({ commissionRate: String(commissionRate), updatedAt: new Date() } as any)
    .where(and(eq(users.id, salesmanId), eq(users.loginMethod, "salesman_portal")));
  return true;
}

export async function authenticateSalesman(email: string, password: string) {
  const staff = await getUserByEmail(email);
  if (!staff || staff.role !== "sales_rep" || staff.loginMethod !== "salesman_portal" || !staff.passwordHash) return null;
  const bcrypt = await import("bcryptjs").then((module) => module.default || module);
  return (await bcrypt.compare(password, staff.passwordHash)) ? staff : null;
}

export async function getDeliveryStaff() {
  const database = await getDb();
  if (!database) return [];
  return database
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      phone: users.businessPhone,
      isActive: users.isVerified,
    })
    .from(users)
    .where(eq(users.loginMethod, "delivery_portal"))
    .orderBy(asc(users.name));
}

export async function authenticateDeliveryStaff(email: string, password: string) {
  const staff = await getUserByEmail(email);
  if (!staff || staff.role !== "sales_rep" || !staff.passwordHash) return null;

  const bcrypt = await import("bcryptjs").then((module) => module.default || module);
  const passwordMatches = await bcrypt.compare(password, staff.passwordHash);
  if (!passwordMatches) return null;
  return staff;
}

export async function assignOrderToDeliveryStaff(orderId: number, deliveryStaffId: number) {
  const database = await getDb();
  if (!database) throw new Error("Database not available");

  const order = await getOrderById(orderId);
  if (!order || order.orderStatus !== "shipped") {
    throw new Error("Only shipped orders can be assigned for delivery");
  }

  const staff = await getUserById(deliveryStaffId);
  if (!staff || staff.role !== "sales_rep") throw new Error("Delivery staff member not found");

  const otp = String(Math.floor(100000 + Math.random() * 900000));
  const note = makeDeliveryAssignmentNote(deliveryStaffId, otp);
  const existing = await database
    .select()
    .from(orderTracking)
    .where(and(eq(orderTracking.orderId, orderId), like(orderTracking.notes, `${DELIVERY_ASSIGNMENT_PREFIX}%`)))
    .orderBy(desc(orderTracking.createdAt))
    .limit(1);

  if (existing[0]) {
    await database
      .update(orderTracking)
      .set({ status: "shipped", statusChangedBy: deliveryStaffId, notes: note })
      .where(eq(orderTracking.id, existing[0].id));
  } else {
    await createOrderTracking({
      orderId,
      status: "shipped",
      statusChangedBy: deliveryStaffId,
      notes: note,
    });
  }

  return { otp };
}

export async function getDeliveryOrdersForStaff(deliveryStaffId: number) {
  const database = await getDb();
  if (!database) return [];

  const rows = await database
    .select({
      order: getTableColumns(orders),
      assignmentNote: orderTracking.notes,
      customerName: users.name,
      customerPhone: users.businessPhone,
    })
    .from(orderTracking)
    .innerJoin(orders, eq(orderTracking.orderId, orders.id))
    .leftJoin(users, eq(orders.userId, users.id))
    .where(
      and(
        eq(orderTracking.statusChangedBy, deliveryStaffId),
        eq(orderTracking.status, "shipped"),
        eq(orders.orderStatus, "shipped"),
        like(orderTracking.notes, `${DELIVERY_ASSIGNMENT_PREFIX}%`),
      ),
    )
    .orderBy(desc(orders.createdAt));

  return rows.map(({ assignmentNote: _assignmentNote, ...row }) => row);
}

export async function getDeliveryOtpForCustomer(orderId: number) {
  const database = await getDb();
  if (!database) return null;

  const assignments = await database
    .select({ notes: orderTracking.notes })
    .from(orderTracking)
    .where(and(eq(orderTracking.orderId, orderId), like(orderTracking.notes, `${DELIVERY_ASSIGNMENT_PREFIX}%`)))
    .orderBy(desc(orderTracking.createdAt))
    .limit(1);

  const assignment = readDeliveryAssignment(assignments[0]?.notes ?? null);
  return assignment?.otp ?? null;
}

export async function confirmDeliveryWithOtp(orderId: number, deliveryStaffId: number, otp: string) {
  const database = await getDb();
  if (!database) return { success: false, message: "Database not available" };

  const order = await getOrderById(orderId);
  if (!order || order.orderStatus !== "shipped") {
    return { success: false, message: "This order is not ready for delivery confirmation" };
  }

  const assignments = await database
    .select({ notes: orderTracking.notes })
    .from(orderTracking)
    .where(and(eq(orderTracking.orderId, orderId), eq(orderTracking.statusChangedBy, deliveryStaffId), like(orderTracking.notes, `${DELIVERY_ASSIGNMENT_PREFIX}%`)))
    .orderBy(desc(orderTracking.createdAt))
    .limit(1);

  const assignment = readDeliveryAssignment(assignments[0]?.notes ?? null);
  if (!assignment || assignment.deliveryStaffId !== deliveryStaffId || assignment.otp !== otp) {
    return { success: false, message: "Incorrect delivery OTP" };
  }

  await updateOrderStatus(orderId, "delivered");
  await createOrderTracking({
    orderId,
    status: "delivered",
    statusChangedBy: deliveryStaffId,
    notes: "Delivery OTP verified by delivery staff",
  });
  return { success: true, message: "Delivery confirmed" };
}

// ========================
// QUOTATION FUNCTIONS
// ========================

export async function createQuotation(quotationData: any) {
  const db = await getDb();
  if (!db) return undefined;
  return await db.insert(quotations).values(quotationData);
}

export async function getQuotationById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(quotations).where(eq(quotations.id, id)).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

export async function getQuotationsByUserId(userId: number) {
  const db = await getDb();
  if (!db) return [];
  return await db.select().from(quotations).where(eq(quotations.userId, userId)).orderBy(desc(quotations.createdAt));
}

export async function getAllQuotations(limit = 50, offset = 0) {
  const db = await getDb();
  if (!db) return [];
  return await db.select().from(quotations).orderBy(desc(quotations.createdAt)).limit(limit).offset(offset);
}

export async function updateQuotationStatus(quotationId: number, status: string, quotedPrice?: number) {
  const db = await getDb();
  if (!db) return false;
  const updateData: any = { status: status as any, updatedAt: new Date() };
  if (quotedPrice) updateData.quotedPrice = quotedPrice;
  await db.update(quotations).set(updateData).where(eq(quotations.id, quotationId));
  return true;
}

// ========================
// TIERED PRICING
// ========================



// ========================
// GST CONFIGURATION
// ========================

export async function getGstConfiguration() {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(gstConfiguration).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

export async function updateGstConfiguration(data: any) {
  const db = await getDb();
  if (!db) return false;
  const existing = await getGstConfiguration();
  if (existing) {
    await db.update(gstConfiguration).set({ ...data, updatedAt: new Date() }).where(eq(gstConfiguration.id, existing.id));
  } else {
    await db.insert(gstConfiguration).values({ ...data, createdAt: new Date(), updatedAt: new Date() });
  }
  return true;
}

// ========================
// ADMIN DASHBOARD STATS
// ========================

export async function getDashboardStats() {
  const db = await getDb();
  if (!db) return { totalProducts: 0, totalOrders: 0, totalRevenue: 0, totalUsers: 0, pendingOrders: 0, pendingQuotations: 0 };

  const [productCount] = await db.select({ count: sql<number>`count(*)` }).from(products).where(eq(products.isActive, true));
const [orderCount] = await db
  .select({ count: sql<number>`count(*)` })
  .from(orders)
  .where(eq(orders.orderStatus, "delivered"));  
  const [revenueResult] = await db.select({ total: sql<string>`COALESCE(SUM(totalAmount), 0)` }).from(orders).where(eq(orders.paymentStatus, 'completed'));
  const [userCount] = await db.select({ count: sql<number>`count(*)` }).from(users);
  const [pendingOrderCount] = await db.select({ count: sql<number>`count(*)` }).from(orders).where(eq(orders.orderStatus, 'pending'));

  // quotations table may not exist in all deployments - handle gracefully
  let pendingQuotations = 0;
  try {
    const [pendingQuoteCount] = await db.select({ count: sql<number>`count(*)` }).from(quotations).where(eq(quotations.status, 'pending'));
    pendingQuotations = pendingQuoteCount?.count || 0;
  } catch (err) {
    // Table doesn't exist yet, return 0
    pendingQuotations = 0;
  }

  return {
    totalProducts: productCount?.count || 0,
    totalOrders: orderCount?.count || 0,
    totalRevenue: Number(revenueResult?.total || 0),
    totalUsers: userCount?.count || 0,
    pendingOrders: pendingOrderCount?.count || 0,
    pendingQuotations,
  };
}


// ========================
// ADDITIONAL HELPER FUNCTIONS
// ========================

export async function findOrCreateCategory(name: string): Promise<number> {
  const db = await getDb();
  if (!db) return 1;
  const existing = await db.select().from(categories).where(eq(categories.name, name)).limit(1);
  if (existing.length > 0) return existing[0].id;
  const result = await db.insert(categories).values({ name, createdAt: new Date(), updatedAt: new Date() });
  // Get the newly created category
  const newCat = await db.select().from(categories).where(eq(categories.name, name)).limit(1);
  return newCat.length > 0 ? newCat[0].id : 1;
}

export async function getCategoryById(id: number | null) {
  if (!id) return undefined;
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(categories).where(eq(categories.id, id)).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

export async function getShippingRates() {
  const db = await getDb();
  if (!db) return [];
  return await db.select().from(shippingRates);
}

export async function updateShippingRate(id: number, data: { minDistance?: number, maxDistance?: number, baseCost?: number, isActive?: boolean }) {
  const database = await getDb();
  if (!database) return null;
  const updateData: any = { updatedAt: new Date() };
  if (data.minDistance !== undefined) updateData.minDistance = data.minDistance;
  if (data.maxDistance !== undefined) updateData.maxDistance = data.maxDistance;
  if (data.baseCost !== undefined) updateData.baseCost = data.baseCost;
  if (data.isActive !== undefined) updateData.isActive = data.isActive;
  
  await database.update(shippingRates).set(updateData).where(eq(shippingRates.id, id));
  return await database.select().from(shippingRates).where(eq(shippingRates.id, id)).then(rows => rows[0]);
}

export async function calculateShippingCost(distanceKm: number) {
  const db = await getDb();
  if (!db) return 0;
  
  const rates = await db.select().from(shippingRates).where(eq(shippingRates.isActive, true));
  if (rates.length === 0) return 0;
  
  const rate = rates[0];
  const baseCost = Number(rate.baseCost) || 0;
  const costPerKm = Number(rate.costPerKm) || 0;
  
  return baseCost + (distanceKm * costPerKm);
}


export async function updateCartItemQuantity(cartItemId: number, quantity: number) {
  const db = await getDb();
  if (!db) return false;
  await db.update(cartItems).set({ quantity, updatedAt: new Date() }).where(eq(cartItems.id, cartItemId));
  return true;
}


// Distance-based shipping calculation using Google Maps
// Calculates distance from warehouse to customer address and applies per-km charge
export async function calculateShippingByDistance(customerAddress: string) {
  const { makeRequest } = await import('./_core/map');
  const WAREHOUSE_LOCATION = "Udhana, Surat - 394210, India";

  try {
    // Use Distance Matrix API to get distance
    const result = await makeRequest<any>(
      "/maps/api/distancematrix/json",
      {
        origins: WAREHOUSE_LOCATION,
        destinations: customerAddress,
        mode: "driving",
        units: "metric"
      }
    );

    if (result.status !== "OK" || !result.rows || result.rows.length === 0) {
      console.error("Distance Matrix API error:", result);
      throw new Error("Unable to calculate delivery distance");
    }

    const element = result.rows[0]?.elements?.[0];
    if (!element || element.status !== "OK") {
      console.error("Distance calculation failed:", element);
      throw new Error("Unable to calculate delivery distance");
    }

    // Distance in meters, convert to km
    const distanceKm = Math.round(element.distance.value / 1000);

    // Get per-km shipping configuration
    const db = await getDb();
    if (!db) throw new Error("Shipping configuration is unavailable");
    
    const config = await db.select().from(shippingRates).limit(1);
    if (config.length === 0) {
      console.error(`No shipping configuration found`);
      throw new Error("Shipping configuration is unavailable");
    }

    const baseCost = Number(config[0].baseCost) || 0;
    const costPerKm = Number(config[0].costPerKm) || 0;
    
    // Calculate: Base Cost + (Distance × Cost Per Km)
    const shippingCost = baseCost + (distanceKm * costPerKm);
    return shippingCost;
  } catch (error) {
    console.error("Error calculating shipping distance:", error);
    throw new Error("Unable to calculate delivery charge for this address");
  }
}

// Per-kilometer shipping configuration
export async function getShippingConfig() {
  const db = await getDb();
  if (!db) return { baseCost: 0, costPerKm: 0 };
  
  const config = await db.select().from(shippingRates).limit(1);
  if (config.length === 0) {
    return { baseCost: 0, costPerKm: 0, freeShippingThreshold: 1000 };
  }
  
  return {
    baseCost: Number(config[0].baseCost) || 0,
    costPerKm: Number(config[0].costPerKm) || 0,
    freeShippingThreshold: Number(config[0].minDistance) || 1000,
  };
}

// PIN-code delivery charges. Each PIN code is stored as a one-code zone so an
// admin can set a different charge for every Surat area without a Maps API.
export async function getPinCodeZones() {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(pinCodeZones).orderBy(asc(pinCodeZones.pinCodeStart));
}

export async function savePinCodeZone(pincode: string, shippingCharge: number, areaName?: string) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable");

  const existing = await db
    .select()
    .from(pinCodeZones)
    .where(and(eq(pinCodeZones.pinCodeStart, pincode), eq(pinCodeZones.pinCodeEnd, pincode)))
    .limit(1);

  if (existing.length > 0) {
    await db
      .update(pinCodeZones)
      .set({
        areaName: areaName?.trim() || "Surat",
        shippingCost: String(shippingCharge),
        isActive: true,
        updatedAt: new Date(),
      })
      .where(eq(pinCodeZones.id, existing[0].id));
    return existing[0].id;
  }

  const result = await db.insert(pinCodeZones).values({
    pinCodeStart: pincode,
    pinCodeEnd: pincode,
    zone: "Surat",
    areaName: areaName?.trim() || "Surat",
    shippingCost: String(shippingCharge),
    isActive: true,
  });
  return Number((result as any)[0]?.insertId);
}

export async function deletePinCodeZone(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable");
  await db.delete(pinCodeZones).where(eq(pinCodeZones.id, id));
  return true;
}

export async function getShippingQuoteByPincode(pincode: string, orderAmount: number) {
  const db = await getDb();
  if (!db) throw new Error("Shipping service is unavailable");

  const zones = await db
    .select()
    .from(pinCodeZones)
    .where(eq(pinCodeZones.isActive, true));
  const zone = zones.find(item => pincode >= item.pinCodeStart && pincode <= item.pinCodeEnd);

  if (!zone) {
    return { available: false, shippingCost: 0, isFreeShipping: false, areaName: "" };
  }

  const config = await getShippingConfig();
  const freeShippingThreshold = Number(config.freeShippingThreshold) || 0;
  if (freeShippingThreshold > 0 && orderAmount >= freeShippingThreshold) {
    return { available: true, shippingCost: 0, isFreeShipping: true, areaName: zone.areaName };
  }

  return {
    available: true,
    shippingCost: Number(zone.shippingCost),
    isFreeShipping: false,
    areaName: zone.areaName,
  };
}

export async function updateShippingConfig(baseCost: number, costPerKm: number, freeShippingThreshold: number) {
  const db = await getDb();
  if (!db) return false;
  
  // Update first record with new config
  const existing = await db.select().from(shippingRates).limit(1);
  
  if (existing.length > 0) {
    await db.update(shippingRates)
      .set({ baseCost: String(baseCost), costPerKm: String(costPerKm), minDistance: freeShippingThreshold, updatedAt: new Date() })
      .where(eq(shippingRates.id, existing[0].id));
  } else {
    // Create first config if doesn't exist
    await db.insert(shippingRates).values({
      minDistance: freeShippingThreshold,
      maxDistance: 1000,
      baseCost: String(baseCost),
      costPerKm: String(costPerKm),
      isActive: true,
    });
  }
  
  return true;
}


// ========================
// INVENTORY DEDUCTION
// ========================

export async function deductInventoryForOrder(orderId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) { console.warn("[Database] Cannot deduct inventory: database not available"); return false; }

  try {
    const order = await db.select({ inventoryDeducted: orders.inventoryDeducted })
      .from(orders)
      .where(eq(orders.id, orderId))
      .limit(1);
    if (!order[0]) return false;
    if (order[0].inventoryDeducted) return true;

    // Get order items
    const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));
    
    if (items.length === 0) {
      console.warn("[Inventory] No items found for order", orderId);
      return false;
    }

    // Deduct inventory for each item
    for (const item of items) {
      const currentInventory = await db.select().from(inventory).where(eq(inventory.productId, item.productId));
      
      if (currentInventory.length > 0) {
        const inv = currentInventory[0];
        const newQuantity = Math.max(0, inv.quantityInStock - item.quantity);
        
        await db.update(inventory)
          .set({ quantityInStock: newQuantity, updatedAt: new Date() })
          .where(eq(inventory.id, inv.id));
      }
    }

    // Mark order as inventory deducted
    await db.update(orders)
      .set({ inventoryDeducted: true, updatedAt: new Date() })
      .where(eq(orders.id, orderId));

    return true;
  } catch (error) {
    console.error("[Inventory] Error deducting inventory:", error);
    return false;
  }
}

export async function restoreInventoryForOrder(orderId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) { console.warn("[Database] Cannot restore inventory: database not available"); return false; }

  try {
    // Get order items
    const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));
    
    if (items.length === 0) {
      console.warn("[Inventory] No items found for order", orderId);
      return false;
    }

    // Restore inventory for each item
    for (const item of items) {
      const currentInventory = await db.select().from(inventory).where(eq(inventory.productId, item.productId));
      
      if (currentInventory.length > 0) {
        const inv = currentInventory[0];
        const newQuantity = inv.quantityInStock + item.quantity;
        
        await db.update(inventory)
          .set({ quantityInStock: newQuantity, updatedAt: new Date() })
          .where(eq(inventory.id, inv.id));
      }
    }

    // Mark order as inventory not deducted
    await db.update(orders)
      .set({ inventoryDeducted: false, updatedAt: new Date() })
      .where(eq(orders.id, orderId));

    return true;
  } catch (error) {
    console.error("[Inventory] Error restoring inventory:", error);
    return false;
  }
}


// ========================
// ADVANCED ANALYTICS
// ========================

export async function getRevenueByDate(days: number = 30) {
  const db = await getDb();
  if (!db) return [];
  
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - days);
  
  const result = await db.select({
    date: sql<string>`DATE(createdAt)`,
    revenue: sql<string>`COALESCE(SUM(totalAmount), 0)`,
    orderCount: sql<number>`COUNT(*)`,
  }).from(orders)
    .where(sql`createdAt >= ${startDate} AND orderStatus = 'delivered'`)
    .groupBy(sql`DATE(createdAt)`)
    .orderBy(sql`DATE(createdAt)`);
  
  return result;
}

export async function getTopProducts(limit: number = 10) {
  const db = await getDb();
  if (!db) return [];
  
  const result = await db.select({
    productId: orderItems.productId,
    productName: products.name,
    partNumber: products.partNumber,
    totalSold: sql<number>`SUM(${orderItems.quantity})`,
    revenue: sql<string>`SUM(${orderItems.totalPrice})`,
  }).from(orderItems)
    .innerJoin(products, sql`${orderItems.productId} = ${products.id}`)
    .innerJoin(orders, sql`${orderItems.orderId} = ${orders.id}`)
  .where(eq(orders.orderStatus, "delivered"))
    .groupBy(orderItems.productId, products.name, products.partNumber)
    .orderBy(sql`SUM(${orderItems.quantity}) DESC`)
    .limit(limit);
  
  return result;
}

// Profit is calculated only from delivered orders. New orders carry a cost
// snapshot per item; for older orders we use the current product cost as an
// estimate and clearly count any item whose cost is still unknown.
export async function getProfitDashboard(days: number | null = 30) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable");

  const startDate = days === null ? null : new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const conditions = [eq(orders.orderStatus, "delivered")];
  if (startDate) conditions.push(gte(orders.deliveredAt, startDate));
  const deliveredOrders = await db.select().from(orders).where(and(...conditions)).orderBy(desc(orders.deliveredAt));

  const totals = {
    totalRevenue: 0, productRevenue: 0, retailRevenue: 0, wholesaleRevenue: 0,
    costOfGoods: 0, shippingExpense: 0, razorpayFees: 0,
    deliveredOrders: deliveredOrders.length, missingPurchaseCostItems: 0, missingRazorpayFeeOrders: 0,
  };
  const productProfit = new Map<number, { name: string; quantity: number; revenue: number; cost: number; profit: number }>();

  for (const order of deliveredOrders) {
    const isWholesale = Boolean(order.createdBySalesRepId);
    totals.totalRevenue += Number(order.totalAmount || 0);
    totals.shippingExpense += Number(order.manualShippingCharge ?? order.shippingCost ?? 0);
    totals.razorpayFees += Number(order.razorpayFee ?? 0);
    if (order.paymentMethod === "razorpay" && order.razorpayFee === null) totals.missingRazorpayFeeOrders += 1;

    const items = await db.select({
      productId: orderItems.productId, quantity: orderItems.quantity, totalPrice: orderItems.totalPrice,
      purchaseCost: orderItems.purchaseCost, productName: products.name, currentPurchaseCost: products.purchaseCost,
    }).from(orderItems).leftJoin(products, eq(orderItems.productId, products.id)).where(eq(orderItems.orderId, order.id));

    for (const item of items) {
      const revenue = Number(item.totalPrice || 0);
      const unitCost = item.purchaseCost ?? item.currentPurchaseCost;
      const costKnown = unitCost !== null && unitCost !== undefined;
      const cost = costKnown ? Number(unitCost) * item.quantity : 0;
      totals.productRevenue += revenue;
      totals.costOfGoods += cost;
      if (isWholesale) totals.wholesaleRevenue += revenue;
      else totals.retailRevenue += revenue;
      if (!costKnown) totals.missingPurchaseCostItems += 1;

      const existing = productProfit.get(item.productId) || { name: item.productName || `Product #${item.productId}`, quantity: 0, revenue: 0, cost: 0, profit: 0 };
      existing.quantity += item.quantity;
      existing.revenue += revenue;
      existing.cost += cost;
      existing.profit += revenue - cost;
      productProfit.set(item.productId, existing);
    }
  }

  const grossProfit = totals.productRevenue - totals.costOfGoods;
  return {
    periodDays: days, ...totals, grossProfit,
    netProfit: totals.totalRevenue - totals.costOfGoods - totals.shippingExpense - totals.razorpayFees,
    topProducts: Array.from(productProfit.values()).sort((a, b) => b.profit - a.profit).slice(0, 10),
  };
}

export async function getSalesmanCommissionReport(days: number | null = 30) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable");

  const startDate = days === null ? null : new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const conditions = [eq(orders.orderStatus, "delivered")];
  if (startDate) conditions.push(gte(orders.deliveredAt, startDate));

  const rows = await db.select({
    salesmanId: orders.createdBySalesRepId,
    salesmanName: users.name,
    salesmanEmail: users.email,
    orderAmount: orders.totalAmount,
    commissionAmount: orders.salesmanCommissionAmount,
    commissionPaidAt: orders.salesmanCommissionPaidAt,
  }).from(orders)
    .leftJoin(users, eq(orders.createdBySalesRepId, users.id))
    .where(and(...conditions));

  const report = new Map<number, {
    salesmanId: number;
    name: string;
    email: string | null;
    deliveredOrders: number;
    salesAmount: number;
    payableCommission: number;
    paidCommission: number;
  }>();

  for (const row of rows) {
    if (!row.salesmanId || row.commissionAmount === null || row.commissionAmount === undefined) continue;
    const existing = report.get(row.salesmanId) || {
      salesmanId: row.salesmanId,
      name: row.salesmanName || "Unknown salesman",
      email: row.salesmanEmail || null,
      deliveredOrders: 0,
      salesAmount: 0,
      payableCommission: 0,
      paidCommission: 0,
    };

    existing.deliveredOrders += 1;
    existing.salesAmount += Number(row.orderAmount || 0);
    if (row.commissionPaidAt) existing.paidCommission += Number(row.commissionAmount || 0);
    else existing.payableCommission += Number(row.commissionAmount || 0);
    report.set(row.salesmanId, existing);
  }

  const salesmen = Array.from(report.values())
    .map(person => ({
      ...person,
      totalCommission: person.payableCommission + person.paidCommission,
    }))
    .sort((a, b) => b.payableCommission - a.payableCommission);

  return {
    periodDays: days,
    totalPayableCommission: salesmen.reduce((sum, person) => sum + person.payableCommission, 0),
    totalPaidCommission: salesmen.reduce((sum, person) => sum + person.paidCommission, 0),
    totalCommission: salesmen.reduce((sum, person) => sum + person.totalCommission, 0),
    salesmen,
  };
}

// This returns every salesman order with its product-wise commission snapshot.
export async function getSalesmanCommissionOrders(input: { salesmanId?: number; days?: number | null } = {}) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable");

  const days = input.days === undefined ? null : input.days;
  const startDate = days === null ? null : new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const conditions = [sql`createdBySalesRepId IS NOT NULL`];
  if (input.salesmanId) conditions.push(eq(orders.createdBySalesRepId, input.salesmanId));
  if (startDate) conditions.push(gte(orders.createdAt, startDate));

  const rows = await db.select({
    id: orders.id,
    orderNumber: orders.orderNumber,
    shopName: orders.shopName,
    customerName: orders.customerName,
    customerPhone: orders.customerPhone,
    orderAmount: orders.totalAmount,
    orderStatus: orders.orderStatus,
    createdAt: orders.createdAt,
    deliveredAt: orders.deliveredAt,
    salesmanId: orders.createdBySalesRepId,
    salesmanName: users.name,
    salesmanEmail: users.email,
    commissionRate: orders.salesmanCommissionRate,
    commissionAmount: orders.salesmanCommissionAmount,
    commissionPaidAt: orders.salesmanCommissionPaidAt,
  }).from(orders)
    .leftJoin(users, eq(orders.createdBySalesRepId, users.id))
    .where(and(...conditions))
    .orderBy(desc(orders.createdAt));

  return Promise.all(rows.map(async order => {
    const items = await db.select({
      productId: orderItems.productId,
      productName: products.name,
      partNumber: products.partNumber,
      quantity: orderItems.quantity,
      unitPrice: orderItems.unitPrice,
      salesmanCommissionPercent: orderItems.salesmanCommissionPercent,
      salesmanCommissionPerUnit: orderItems.salesmanCommissionPerUnit,
      salesmanCommissionAmount: orderItems.salesmanCommissionAmount,
    }).from(orderItems)
      .leftJoin(products, eq(orderItems.productId, products.id))
      .where(eq(orderItems.orderId, order.id));

    const commissionStatus = order.orderStatus === "cancelled"
      ? "cancelled"
      : order.orderStatus !== "delivered"
        ? "pending"
        : order.commissionPaidAt
          ? "paid"
          : "payable";

    return { ...order, items, commissionStatus };
  }));
}

// This only records a manual settlement already made by the admin.
// It never initiates a bank, UPI, or other financial transfer.
export async function markSalesmanCommissionPaid(orderId: number) {
  const database = await getDb();
  if (!database) throw new Error("Database is unavailable");

  const result = await database.select({
    id: orders.id,
    orderStatus: orders.orderStatus,
    createdBySalesRepId: orders.createdBySalesRepId,
    commissionAmount: orders.salesmanCommissionAmount,
    commissionPaidAt: orders.salesmanCommissionPaidAt,
  }).from(orders).where(eq(orders.id, orderId)).limit(1);
  const order = result[0];

  if (!order || !order.createdBySalesRepId) throw new Error("Salesman order not found");
  if (order.orderStatus !== "delivered") throw new Error("Commission can be marked paid only after delivery");
  if (order.commissionAmount === null || Number(order.commissionAmount) <= 0) throw new Error("This order has no commission to settle");
  if (order.commissionPaidAt) return { success: true, alreadyPaid: true };

  await database.update(orders)
    .set({ salesmanCommissionPaidAt: new Date(), updatedAt: new Date() } as any)
    .where(eq(orders.id, orderId));
  return { success: true, alreadyPaid: false };
}


export async function getOrderStatusBreakdown() {
  const db = await getDb();
  if (!db) return {};
  
  const result = await db.select({
    status: orders.orderStatus,
    count: sql<number>`COUNT(*)`,
  }).from(orders)
    .groupBy(orders.orderStatus);
  
  const breakdown: Record<string, number> = {};
  result.forEach(r => {
    breakdown[r.status] = r.count;
  });
  
  return breakdown;
}

export async function getPaymentMethodBreakdown() {
  const db = await getDb();
  if (!db) return {};
  
  const result = await db.select({
    method: orders.paymentMethod,
    count: sql<number>`COUNT(*)`,
    revenue: sql<string>`SUM(totalAmount)`,
  }).from(orders)
    .where(eq(orders.paymentStatus, 'completed'))
    .groupBy(orders.paymentMethod);
  
  const breakdown: Record<string, { count: number; revenue: number }> = {};
  result.forEach(r => {
    breakdown[r.method] = { count: r.count, revenue: Number(r.revenue || 0) };
  });
  
  return breakdown;
}

export async function getLowStockProducts(threshold: number = 10) {
  const db = await getDb();
  if (!db) return [];
  
  const result = await db.select({
    id: products.id,
    name: products.name,
    partNumber: products.partNumber,
    basePrice: products.basePrice,
    stock: inventory.quantityInStock,
    moq: inventory.minimumOrderQuantity,
  }).from(products)
    .innerJoin(inventory, sql`${products.id} = ${inventory.productId}`)
    .where(sql`${inventory.quantityInStock} <= ${threshold} AND ${products.isActive} = true`)
    .orderBy(sql`${inventory.quantityInStock} ASC`);
  
  return result;
}

export async function getCustomerMetrics() {
  const db = await getDb();
  if (!db) return { newCustomers: 0, repeatCustomers: 0, totalRevenue: 0 };
  
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
  
  const [newCustomers] = await db.select({ count: sql<number>`COUNT(DISTINCT userId)` })
    .from(orders)
    .where(sql`createdAt >= ${thirtyDaysAgo}`);
  
  const [repeatCustomers] = await db.select({ count: sql<number>`COUNT(DISTINCT userId)` })
    .from(orders)
    .where(sql`userId IN (SELECT userId FROM orders GROUP BY userId HAVING COUNT(*) > 1)`);
  
  const [revenue] = await db.select({ total: sql<string>`COALESCE(SUM(totalAmount), 0)` })
    .from(orders)
    .where(sql`createdAt >= ${thirtyDaysAgo} AND paymentStatus = 'completed'`);
  
  return {
    newCustomers: newCustomers?.count || 0,
    repeatCustomers: repeatCustomers?.count || 0,
    totalRevenue: Number(revenue?.total || 0),
  };
}


// ========================
// INVENTORY MANAGEMENT
// ========================

export async function adjustInventory(
  productId: number,
  quantityChange: number,
  movementType: 'purchase' | 'sale' | 'adjustment' | 'return' | 'damage',
  reason?: string,
  performedBy?: number,
  orderId?: number,
  notes?: string
) {
  const db = await getDb();
  if (!db) return null;

  try {
    // Get current inventory
    const [current] = await db.select().from(inventory).where(eq(inventory.productId, productId));
    if (!current) throw new Error("Product inventory not found");

    const previousQty = current.quantityInStock;
    const newQty = Math.max(0, previousQty + quantityChange);

    // Update inventory
    await db.update(inventory)
      .set({ quantityInStock: newQty, updatedAt: new Date() })
      .where(eq(inventory.productId, productId));

    // Log movement
    await db.insert(inventoryMovement).values({
      productId,
      quantityChanged: quantityChange,
      movementType,
      reason,
      previousQuantity: previousQty,
      newQuantity: newQty,
      performedBy,
      orderId,
      notes,
    });

    return { previousQty, newQty, success: true };
  } catch (error) {
    console.error("[Inventory] Adjustment failed:", error);
    return null;
  }
}

export async function getInventoryWithMovement(productId: number) {
  const db = await getDb();
  if (!db) return null;

  const [inv] = await db.select().from(inventory).where(eq(inventory.productId, productId));
  if (!inv) return null;

  const movements = await db.select()
    .from(inventoryMovement)
    .where(eq(inventoryMovement.productId, productId))
    .orderBy(desc(inventoryMovement.createdAt))
    .limit(50);

  return { inventory: inv, movements };
}

export async function getAllInventoryWithStatus() {
  const db = await getDb();
  if (!db) return [];

  const result = await db.select({
    id: inventory.id,
    productId: inventory.productId,
    productName: products.name,
    partNumber: products.partNumber,
    purchaseCost: products.purchaseCost,
    basePrice: products.basePrice,
    counterPrice: products.counterPrice,
    wholesalePrice: products.wholesalePrice,
    quantityInStock: inventory.quantityInStock,
    minimumOrderQuantity: inventory.minimumOrderQuantity,
    reorderLevel: inventory.reorderLevel,
    warehouseLocation: inventory.warehouseLocation,
    lastRestockedAt: inventory.lastRestockedAt,
    status: sql`CASE 
      WHEN ${inventory.quantityInStock} = 0 THEN 'out_of_stock'
      WHEN ${inventory.quantityInStock} <= ${inventory.reorderLevel} THEN 'low_stock'
      ELSE 'in_stock'
    END`,
  }).from(inventory)
    .innerJoin(products, eq(inventory.productId, products.id))
    .where(eq(products.isActive, true))
    .orderBy(inventory.quantityInStock);

  return result;
}

export async function getInventoryMovementHistory(productId?: number, limit: number = 100) {
  const db = await getDb();
  if (!db) return [];

  const baseQuery = db.select({
    id: inventoryMovement.id,
    productId: inventoryMovement.productId,
    productName: products.name,
    partNumber: products.partNumber,
    quantityChanged: inventoryMovement.quantityChanged,
    movementType: inventoryMovement.movementType,
    reason: inventoryMovement.reason,
    previousQuantity: inventoryMovement.previousQuantity,
    newQuantity: inventoryMovement.newQuantity,
    performedBy: inventoryMovement.performedBy,
    orderId: inventoryMovement.orderId,
    notes: inventoryMovement.notes,
    createdAt: inventoryMovement.createdAt,
  }).from(inventoryMovement)
    .innerJoin(products, eq(inventoryMovement.productId, products.id));

  if (productId) {
    return baseQuery.where(eq(inventoryMovement.productId, productId))
      .orderBy(desc(inventoryMovement.createdAt))
      .limit(limit);
  }

  return baseQuery.orderBy(desc(inventoryMovement.createdAt)).limit(limit);
}

export async function getLowStockSummary() {
  const db = await getDb();
  if (!db) return { total: 0, critical: 0, low: 0 };

  const [result] = await db.select({
    total: sql<number>`COUNT(*)`,
    critical: sql<number>`SUM(CASE WHEN ${inventory.quantityInStock} = 0 THEN 1 ELSE 0 END)`,
    low: sql<number>`SUM(CASE WHEN ${inventory.quantityInStock} > 0 AND ${inventory.quantityInStock} <= ${inventory.reorderLevel} THEN 1 ELSE 0 END)`,
  }).from(inventory)
    .innerJoin(products, eq(inventory.productId, products.id))
    .where(eq(products.isActive, true));

  return {
    total: result?.total || 0,
    critical: result?.critical || 0,
    low: result?.low || 0,
  };
}

export async function updateReorderLevel(productId: number, newReorderLevel: number) {
  const db = await getDb();
  if (!db) return false;

  await db.update(inventory)
    .set({ reorderLevel: newReorderLevel, updatedAt: new Date() })
    .where(eq(inventory.productId, productId));

  return true;
}


// ========================
// CUSTOMER MANAGEMENT FUNCTIONS
// ========================

export async function getAllCustomers(filters?: {
  search?: string;
  segment?: string;
  role?: string;
  limit?: number;
  offset?: number;
}) {
  const db = await getDb();
  if (!db) return [];

  const limit = filters?.limit || 50;
  const offset = filters?.offset || 0;

  return await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      businessName: users.businessName,
      businessPhone: users.businessPhone,
      role: users.role,
      createdAt: users.createdAt,
      lastSignedIn: users.lastSignedIn,
    })
    .from(users)
    .where(and(
      or(eq(users.role, "user"), eq(users.role, "dealer")),
      filters?.search ? or(
        like(users.name, `%${filters.search}%`),
        like(users.email, `%${filters.search}%`),
        like(users.businessName, `%${filters.search}%`)
      ) : undefined
    ))
    .limit(limit)
    .offset(offset);
}

export async function getCustomerDetail(customerId: number) {
  const db = await getDb();
  if (!db) return null;

  const customerList = await db
    .select()
    .from(users)
    .where(eq(users.id, customerId))
    .limit(1);

  const customer = customerList.length > 0 ? customerList[0] : null;
  if (!customer) return null;

  // Get customer orders
  const customerOrders = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      totalAmount: orders.totalAmount,
      orderStatus: orders.orderStatus,
      createdAt: orders.createdAt,
    })
    .from(orders)
    .where(eq(orders.userId, customerId))
    .orderBy(desc(orders.createdAt))
    .limit(20);

  // Get customer segment
  const segmentList = await db
    .select()
    .from(customerSegments)
    .where(eq(customerSegments.customerId, customerId))
    .limit(1);
  const segment = segmentList.length > 0 ? segmentList[0] : null;

  // Get recent notes
  const notes = await db
    .select()
    .from(customerNotes)
    .where(eq(customerNotes.customerId, customerId))
    .orderBy(desc(customerNotes.createdAt))
    .limit(10);

  return {
    ...customer,
    orders: customerOrders,
    segment,
    notes,
  };
}

export async function getCustomerAnalytics(customerId: number) {
  const db = await getDb();
  if (!db) return null;

  const orderList = await db
    .select({
      totalAmount: orders.totalAmount,
      createdAt: orders.createdAt,
    })
    .from(orders)
    .where(eq(orders.userId, customerId));

  const totalSpent = orderList.reduce((sum, o) => sum + parseFloat(o.totalAmount.toString()), 0);
  const orderCount = orderList.length;
  const avgOrderValue = orderCount > 0 ? totalSpent / orderCount : 0;
  const lastOrderDate = orderList.length > 0 ? orderList[0].createdAt : null;
  const daysSinceLastOrder = lastOrderDate
    ? Math.floor((Date.now() - lastOrderDate.getTime()) / (1000 * 60 * 60 * 24))
    : null;

  return {
    totalSpent,
    orderCount,
    avgOrderValue,
    lastOrderDate,
    daysSinceLastOrder,
  };
}

export async function addCustomerNote(
  customerId: number,
  adminId: number,
  noteData: {
    noteType: string;
    subject?: string;
    content: string;
    isInternal?: boolean;
  }
) {
  const db = await getDb();
  if (!db) return undefined;

  const result = await db.insert(customerNotes).values({
    customerId,
    adminId,
    noteType: noteData.noteType as any,
    subject: noteData.subject,
    content: noteData.content,
    isInternal: noteData.isInternal ?? true,
  });

  return result;
}

export async function updateCustomerSegment(
  customerId: number,
  segment: string,
  reason?: string
) {
  const db = await getDb();
  if (!db) return false;

  const analytics = await getCustomerAnalytics(customerId);
  if (!analytics) return false;

  const result = await db
    .insert(customerSegments)
    .values({
      customerId,
      segment: segment as any,
      reason,
      totalSpent: String(analytics.totalSpent) as any,
      orderCount: analytics.orderCount,
      lastOrderDate: analytics.lastOrderDate,
      avgOrderValue: String(analytics.avgOrderValue) as any,
      daysSinceLastOrder: analytics.daysSinceLastOrder,
    })
    .onDuplicateKeyUpdate({
      set: {
        segment: segment as any,
        reason,
        totalSpent: String(analytics.totalSpent) as any,
        orderCount: analytics.orderCount,
        lastOrderDate: analytics.lastOrderDate,
        avgOrderValue: String(analytics.avgOrderValue) as any,
        daysSinceLastOrder: analytics.daysSinceLastOrder,
        updatedAt: new Date(),
      },
    });

  return true;
}

export async function getCustomersBySegment(segment: string) {
  const db = await getDb();
  if (!db) return [];

  return await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      businessName: users.businessName,
      segment: customerSegments.segment,
      totalSpent: customerSegments.totalSpent,
      orderCount: customerSegments.orderCount,
    })
    .from(customerSegments)
    .innerJoin(users, eq(customerSegments.customerId, users.id))
    .where(eq(customerSegments.segment, segment as any));
}

export async function getCustomerNotes(customerId: number, limit = 50) {
  const db = await getDb();
  if (!db) return [];

  return await db
    .select({
      id: customerNotes.id,
      noteType: customerNotes.noteType,
      subject: customerNotes.subject,
      content: customerNotes.content,
      adminName: users.name,
      createdAt: customerNotes.createdAt,
    })
    .from(customerNotes)
    .innerJoin(users, eq(customerNotes.adminId, users.id))
    .where(eq(customerNotes.customerId, customerId))
    .orderBy(desc(customerNotes.createdAt))
    .limit(limit);
}

// ========================
// REVIEWS & RATINGS
// ========================

export async function createReview(input: {
  productId: number;
  customerId: number;
  orderId: number;
  rating: number;
  title: string;
  content: string;
}) {
  const db = await getDb();
  if (!db) return undefined;
  return await db.insert(reviews).values(input);
}

export async function getProductReviews(productId: number, approvedOnly = true) {
  const db = await getDb();
  if (!db) return [];
  const conditions = [eq(reviews.productId, productId)];
  if (approvedOnly) conditions.push(eq(reviews.isApproved, true));
  return await db
    .select({
      id: reviews.id,
      rating: reviews.rating,
      title: reviews.title,
      content: reviews.content,
      customerName: users.name,
      createdAt: reviews.createdAt,
      helpfulCount: reviews.helpfulCount,
    })
    .from(reviews)
    .innerJoin(users, eq(reviews.customerId, users.id))
    .where(and(...conditions))
    .orderBy(desc(reviews.createdAt));
}

export async function getProductRating(productId: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db
    .select({
      avgRating: sql<number>`AVG(${reviews.rating})`,
      totalReviews: sql<number>`COUNT(*)`,
    })
    .from(reviews)
    .where(and(eq(reviews.productId, productId), eq(reviews.isApproved, true)));
  return result[0];
}

export async function getCustomerReviews(customerId: number) {
  const db = await getDb();
  if (!db) return [];
  return await db
    .select({
      id: reviews.id,
      productId: reviews.productId,
      productName: products.name,
      rating: reviews.rating,
      title: reviews.title,
      content: reviews.content,
      isApproved: reviews.isApproved,
      createdAt: reviews.createdAt,
    })
    .from(reviews)
    .innerJoin(products, eq(reviews.productId, products.id))
    .where(eq(reviews.customerId, customerId))
    .orderBy(desc(reviews.createdAt));
}

export async function approveReview(reviewId: number) {
  const db = await getDb();
  if (!db) return false;
  await db.update(reviews).set({ isApproved: true }).where(eq(reviews.id, reviewId));
  return true;
}

export async function deleteReview(reviewId: number) {
  const db = await getDb();
  if (!db) return false;
  await db.delete(reviews).where(eq(reviews.id, reviewId));
  return true;
}

export async function getAllReviews() {
  const db = await getDb();
  if (!db) return [];
  return await db
    .select({
      id: reviews.id,
      productId: reviews.productId,
      productName: products.name,
      customerId: reviews.customerId,
      customerName: users.name,
      rating: reviews.rating,
      title: reviews.title,
      content: reviews.content,
      isApproved: reviews.isApproved,
      createdAt: reviews.createdAt,
    })
    .from(reviews)
    .innerJoin(products, eq(reviews.productId, products.id))
    .innerJoin(users, eq(reviews.customerId, users.id))
    .orderBy(desc(reviews.createdAt));
}

// ========================
// ORDER TRACKING
// ========================

export async function createOrderTracking(input: {
  orderId: number;
  status: string;
  statusChangedBy?: number;
  notes?: string;
  estimatedDeliveryDate?: Date;
  trackingNumber?: string;
}) {
  const db = await getDb();
  if (!db) return undefined;
  return await db.insert(orderTracking).values(input as any);
}

export async function getOrderTracking(orderId: number) {
  const db = await getDb();
  if (!db) return [];
  return await db
    .select({
      id: orderTracking.id,
      status: orderTracking.status,
      notes: orderTracking.notes,
      estimatedDeliveryDate: orderTracking.estimatedDeliveryDate,
      trackingNumber: orderTracking.trackingNumber,
      createdAt: orderTracking.createdAt,
      changedByName: users.name,
    })
    .from(orderTracking)
    .leftJoin(users, eq(orderTracking.statusChangedBy, users.id))
    .where(eq(orderTracking.orderId, orderId))
    .orderBy(desc(orderTracking.createdAt));
}



export async function getOrderTimeline(orderId: number) {
  const db = await getDb();
  if (!db) return [];
  return await db
    .select({
      status: orderTracking.status,
      createdAt: orderTracking.createdAt,
      notes: orderTracking.notes,
      trackingNumber: orderTracking.trackingNumber,
      estimatedDeliveryDate: orderTracking.estimatedDeliveryDate,
    })
    .from(orderTracking)
    .where(eq(orderTracking.orderId, orderId))
    .orderBy(asc(orderTracking.createdAt));
}



// ========================
// CUSTOMER FUNCTIONS (Simple Email/Password Auth)
// ========================

export async function getCustomerByEmail(email: string) {
  const db = await getDb();
  if (!db) return null;

  const result = await db
    .select()
    .from(users)
    .where(eq(users.email, email))
    .limit(1);

  return result.length > 0 ? result[0] : null;
}
// OLD EMAIL+PASSWORD SYSTEM - Will be removed after migration
export async function createCustomer(data: {
  email: string;
  passwordHash: string;
  phone?: string;
  name?: string;
}): Promise<any> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const openId = `customer_${Date.now()}`;

  await db.insert(users).values({
  openId,
  email: data.email,
  name: data.name ?? null,
  businessPhone: data.phone ?? null,
  passwordHash: data.passwordHash,
  loginMethod: "email_password",
  role: "user",
  lastSignedIn: new Date(),
});

  const user = await getUserByEmail(data.email);
  return user;
}
export async function getCustomerById(id: number): Promise<any> {
  return await getUserById(id);
}
