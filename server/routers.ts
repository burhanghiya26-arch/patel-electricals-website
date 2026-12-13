import { COOKIE_NAME } from "@shared/const";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, router, protectedProcedure, adminProcedure, deliveryProcedure, salesmanProcedure } from "./_core/trpc";
import { z } from "zod";
import * as db from "./db";
import { TRPCError } from "@trpc/server";
import { storagePut } from "./storage";
import { nanoid } from "nanoid";
import { sendOrderTrackingWhatsApp, sendWhatsAppInvoice } from "./_core/whatsappNotification";
import { generateInvoicePDF } from "./_core/invoiceGenerator";
import { generateWholesaleCataloguePDF } from "./_core/wholesaleCatalogueGenerator";
import { generateShippingLabel } from "./_core/shippingLabelGenerator";
import { getShiprocketShippingQuote } from "./_core/shiprocket";
import {
  captureRazorpayPayment,
  createRazorpayOrder,
  fetchRazorpayPayment,
  getRazorpayPublicConfig,
  verifyRazorpaySignature,
} from "./_core/razorpay";
import { authenticateAdmin, createAdminAccount, verifyAdminToken } from "./_core/adminAuth";
import jwt from "jsonwebtoken";
import { parse as parseCookieHeader } from "cookie";

// Helper to get a specific cookie from request (works without cookie-parser middleware)
function getCookie(req: any, name: string): string | undefined {
  const cookieHeader = req.headers?.cookie;
  if (!cookieHeader) return undefined;
  const parsed = parseCookieHeader(cookieHeader);
  return parsed[name];
}
type ShippingCartItem = {
  product: { shippingWeightKg: unknown };
  quantity: number;
};

async function getCheckoutShippingQuote(
  pincode: string,
  orderAmount: number,
  items: ShippingCartItem[],
) {
  // Pin codes deliberately saved in Admin > Shipping are the Surat/local
  // delivery zones. They continue to use the delivery-boy OTP workflow.
  const localQuote = await db.getShippingQuoteByPincode(pincode, orderAmount);
  if (localQuote.available) {
    return { ...localQuote, deliveryMethod: "local_delivery" as const, message: undefined as string | undefined };
  }

  const missingWeight = items.some(item => {
    const weight = Number(item.product.shippingWeightKg);
    return !Number.isFinite(weight) || weight <= 0;
  });
  if (missingWeight) {
    return {
      available: false,
      shippingCost: 0,
      isFreeShipping: false,
      areaName: "",
      deliveryMethod: "shiprocket" as const,
      message: "Shipping weight is not set for one or more products. Please contact us.",
    };
  }

  const weightKg = items.reduce(
    (sum, item) => sum + Number(item.product.shippingWeightKg) * item.quantity,
    0,
  );
  try {
    const quote = await getShiprocketShippingQuote({ deliveryPincode: pincode, weightKg, cod: false });
    return { ...quote, isFreeShipping: false, areaName: "", deliveryMethod: "shiprocket" as const };
  } catch (error) {
    console.error("[Shipping] Shiprocket quote failed", error);
    return {
      available: false,
      shippingCost: 0,
      isFreeShipping: false,
      areaName: "",
      deliveryMethod: "shiprocket" as const,
      message: "Delivery charge could not be calculated. Please try again.",
    };
  }
}

async function prepareOrderFromCart(userId: number, shippingPincode: string) {
  const cartItemsList = await db.getCartItems(userId);
  if (cartItemsList.length === 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Cart is empty" });
  }

  let totalAmount = 0;
  const orderItemsData: Array<{
    productId: number;
    quantity: number;
    unitPrice: string;
    totalPrice: string;
    purchaseCost?: string;
    selectedColor?: string;
    selectedSize?: string;
  }> = [];
  const shippingItems: ShippingCartItem[] = [];

  for (const item of cartItemsList) {
    const product = await db.getProductById(item.productId);
    if (!product) continue;
    const inventory = await db.getInventoryByProductId(item.productId);
    const availableStock = inventory?.quantityInStock || 0;
    if (availableStock < item.quantity) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `${product.name} has only ${availableStock} units available, but you requested ${item.quantity}`,
      });
    }
    const itemTotal = Number(product.basePrice) * item.quantity;
    totalAmount += itemTotal;
    orderItemsData.push({
      productId: item.productId,
      quantity: item.quantity,
      unitPrice: String(Number(product.basePrice)),
      totalPrice: String(itemTotal),
      purchaseCost: product.purchaseCost !== null && product.purchaseCost !== undefined ? String(Number(product.purchaseCost)) : undefined,
      selectedColor: item.selectedColor || undefined,
      selectedSize: item.selectedSize || undefined,
    });
    shippingItems.push({ product, quantity: item.quantity });
  }

  if (orderItemsData.length === 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Cart contains unavailable products." });
  }
  if (!/^\d{6}$/.test(shippingPincode)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "A valid 6-digit pincode is required." });
  }

  const shippingQuote = await getCheckoutShippingQuote(shippingPincode, totalAmount, shippingItems);
  if (!shippingQuote.available) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: shippingQuote.message || "Delivery is not available for this pincode.",
    });
  }

  return {
    orderItemsData,
    shippingQuote,
    subtotal: totalAmount,
    totalAmount: totalAmount + shippingQuote.shippingCost,
  };
}

export const appRouter = router({
  system: systemRouter,

  auth: router({
    me: publicProcedure.query(opts => opts.ctx.user),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true } as const;
    }),
  }),

  admin: router({
    login: publicProcedure
      .input(z.object({ email: z.string().email(), password: z.string().min(1) }))
      .mutation(async ({ input, ctx }) => {
        const result = await authenticateAdmin(input.email, input.password);
        if (!result.success) {
          throw new TRPCError({ code: 'UNAUTHORIZED', message: result.error || 'Authentication failed' });
        }
        
        // Set admin session cookie
        const cookieOptions = getSessionCookieOptions(ctx.req);
        ctx.res.cookie(COOKIE_NAME, result.token, { ...cookieOptions, maxAge: 7 * 24 * 60 * 60 * 1000 });
        
        return { success: true, token: result.token };
      }),

    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true };
    }),

    setupAdmin: publicProcedure
      .input(z.object({ email: z.string().email(), password: z.string().min(6) }))
      .mutation(async ({ input }) => {
        // This should only work if no admin exists yet (first time setup)
        const result = await createAdminAccount(input.email, input.password);
        if (!result.success) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: result.error || 'Failed to create admin account' });
        }
        return { success: true };
      }),
  }),

  customer: router({
// OLD LOGIN - Will be removed after migration
    login: publicProcedure
      .input(z.object({ email: z.string().email(), password: z.string().min(1) }))
      .mutation(async ({ input, ctx }) => {
        const customer = await db.getCustomerByEmail(input.email);
        if (!customer) {
          throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Customer not found' });
        }

        const bcrypt = await import('bcryptjs').then(m => m.default || m);
        const isPasswordValid = await bcrypt.compare(input.password, customer.passwordHash);
        if (!isPasswordValid) {
          throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Invalid password' });
        }
        
        const token = jwt.sign(
          { id: customer.id, email: customer.email, type: 'customer' },
          process.env.JWT_SECRET || 'secret',
          { expiresIn: '7d' }
        );
        
        const cookieOptions = getSessionCookieOptions(ctx.req);
        ctx.res.cookie('customer_session', token, { ...cookieOptions, maxAge: 7 * 24 * 60 * 60 * 1000 });
        
        return { success: true, token, customerId: customer.id };
      }),

    register: publicProcedure
      .input(z.object({ email: z.string().email(), password: z.string().min(6), phone: z.string().optional(), name: z.string().optional() }))
      .mutation(async ({ input }) => {
        const existing = await db.getCustomerByEmail(input.email);
        if (existing) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Email already registered' });
        }
        
        const bcrypt = await import('bcryptjs').then(m => m.default || m);
        const passwordHash = await bcrypt.hash(input.password, 10);
        
        const result = await db.createCustomer({
          email: input.email,
          passwordHash,
          phone: input.phone,
          name: input.name
        });
        
        return { success: true, customerId: result.id };
      }),

    logout: publicProcedure.mutation(({ ctx }) => {
      ctx.res.clearCookie('customer_session');
      return { success: true };
    }),
    // Email+phone login - finds or creates user, sets 30-day session cookie
    loginByEmailPhone: publicProcedure
      .input(z.object({ email: z.string().email(), phone: z.string().min(6) }))
      .mutation(async ({ input, ctx }) => {
        let user = await db.getUserByEmail(input.email);
        if (!user) {
          // Create new user with direct insert (more reliable than upsert)
          const guestOpenId = `guest_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
          try {
            await db.insertNewUser({
              openId: guestOpenId,
              email: input.email,
              name: input.email.split('@')[0],
              loginMethod: 'email_phone',
              businessPhone: input.phone,
              role: 'user',
            });
          } catch (insertErr: any) {
            // If insert fails due to duplicate email, try to get existing user
            console.warn('[CustomerLogin] Insert failed, trying to fetch existing user:', insertErr.message);
          }
          user = await db.getUserByEmail(input.email);
          if (!user) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to create user account. Please try again.' });
        }
        // Update phone if provided
        if (input.phone && !user.businessPhone) {
          await db.updateUserProfile(user.id, { businessPhone: input.phone });
        }
        const token = jwt.sign(
          { id: user.id, email: user.email, type: 'user' },
          process.env.JWT_SECRET || 'secret',
          { expiresIn: '30d' }
        );

        const cookieOptions = getSessionCookieOptions(ctx.req);
        ctx.res.cookie('customer_session', token, { ...cookieOptions, maxAge: 30 * 24 * 60 * 60 * 1000 });
        return { success: true, userId: user.id, email: user.email, name: user.name };
      }),
    // Get current customer session data with orders and quotations
    getMyData: publicProcedure.query(async ({ ctx }) => {
      const token = getCookie(ctx.req, 'customer_session');
      if (!token) return null;
      try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET || 'secret') as { id: number; email: string };
        const user = await db.getUserById(decoded.id);
        if (!user) return null;
        const userOrders = await db.getOrdersByUserId(user.id);
        let userQuotations: any[] = [];
        try { userQuotations = await db.getQuotationsByUserId(user.id); } catch {}
        return { user: { id: user.id, email: user.email, name: user.name, phone: user.businessPhone },orders: userOrders, quotations: userQuotations };
      } catch {
        return null;
      }
    }),
    logoutSession: publicProcedure.mutation(({ ctx }) => {
      ctx.res.clearCookie('customer_session');
      return { success: true };
    }),
  }),

  delivery: router({
    login: publicProcedure
      .input(z.object({ email: z.string().email(), password: z.string().min(1) }))
      .mutation(async ({ input, ctx }) => {
        const staff = await db.authenticateDeliveryStaff(input.email, input.password);
        if (!staff) {
          throw new TRPCError({ code: "UNAUTHORIZED", message: "Invalid delivery login details" });
        }

        const token = jwt.sign(
          { id: staff.id, email: staff.email, type: "delivery" },
          process.env.JWT_SECRET || "secret",
          { expiresIn: "7d" },
        );
        const cookieOptions = getSessionCookieOptions(ctx.req);
        ctx.res.cookie("customer_session", token, { ...cookieOptions, maxAge: 7 * 24 * 60 * 60 * 1000 });
        return { success: true, name: staff.name };
      }),

    logout: publicProcedure.mutation(({ ctx }) => {
      ctx.res.clearCookie("customer_session");
      return { success: true };
    }),

    me: deliveryProcedure.query(({ ctx }) => ({
      id: ctx.user.id,
      name: ctx.user.name,
      email: ctx.user.email,
    })),

    assignedOrders: deliveryProcedure.query(({ ctx }) =>
      db.getDeliveryOrdersForStaff(ctx.user.id),
    ),

    confirmOtp: deliveryProcedure
      .input(z.object({ orderId: z.number().int().positive(), otp: z.string().regex(/^\d{6}$/, "Enter the 6-digit OTP") }))
      .mutation(async ({ ctx, input }) => {
        const result = await db.confirmDeliveryWithOtp(input.orderId, ctx.user.id, input.otp);
        if (!result.success) {
          throw new TRPCError({ code: "BAD_REQUEST", message: result.message });
        }
        await db.deductInventoryForOrder(input.orderId);
        return { success: true, message: result.message };
      }),

    customerOtp: protectedProcedure
      .input(z.number().int().positive())
      .query(async ({ ctx, input: orderId }) => {
        const order = await db.getOrderById(orderId);
        if (!order || order.userId !== ctx.user.id) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Order not found" });
        }
        if (order.orderStatus !== "shipped") return { otp: null };
        return { otp: await db.getDeliveryOtpForCustomer(orderId) };
      }),

    listStaff: adminProcedure.query(() => db.getDeliveryStaff()),

    createStaff: adminProcedure
      .input(z.object({
        name: z.string().trim().min(2),
        email: z.string().email(),
        phone: z.string().trim().min(6).max(20).optional(),
        password: z.string().min(6),
      }))
      .mutation(async ({ input }) => {
        try {
          const staff = await db.createDeliveryStaff(input);
          return { success: true, staffId: staff.id };
        } catch (error: any) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error.message || "Could not create delivery staff" });
        }
      }),

    assignOrder: adminProcedure
      .input(z.object({ orderId: z.number().int().positive(), deliveryStaffId: z.number().int().positive() }))
      .mutation(async ({ input }) => {
        try {
          await db.assignOrderToDeliveryStaff(input.orderId, input.deliveryStaffId);
          return { success: true };
        } catch (error: any) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error.message || "Could not assign delivery order" });
        }
      }),
  }),

  products: router({
    list: publicProcedure
      .input(z.object({ limit: z.number().min(1).max(100).default(20), offset: z.number().min(0).default(0) }))
      .query(async ({ input }) => db.getAllProducts(input.limit, input.offset)),

    search: publicProcedure
      .input(z.object({ 
        query: z.string().min(1), 
        categoryId: z.number().optional(),
        minPrice: z.number().optional(),
        maxPrice: z.number().optional()
      }))
      .query(async ({ input }) => db.searchProducts(input.query, input.categoryId, input.minPrice, input.maxPrice)),

    getById: publicProcedure
      .input(z.number())
      .query(async ({ input }) => {
        const product = await db.getProductById(input);
        if (!product) throw new TRPCError({ code: 'NOT_FOUND' });
        if (product.wholesaleOnly) throw new TRPCError({ code: 'NOT_FOUND' });
        const inventory = await db.getInventoryByProductId(input);
        return { product, inventory };
      }),

    getByCategory: publicProcedure
      .input(z.number())
      .query(async ({ input }) => db.getProductsByCategory(input)),

    getCategories: publicProcedure.query(async () => db.getAllCategories()),

    getInventory: publicProcedure.query(async () => db.getAllInventory()),

    create: adminProcedure
      .input(z.object({
        partNumber: z.string(), name: z.string(), description: z.string().optional(),
        keyFeatures: z.array(z.string()).optional(),
        specifications: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
        seoMetaDescription: z.string().max(320).optional(),
        seoKeywords: z.string().max(1000).optional(),
        categoryName: z.string().default("General"),
        basePrice: z.number(),
        counterPrice: z.number().positive().optional(),
        defaultUnit: z.enum(["piece", "meter", "roll", "box"]).default("piece"),
        wholesalePrice: z.number().positive().optional(),
        salesmanCommissionPerUnit: z.number().min(0).max(100).optional(),
        purchaseCost: z.number().nonnegative().optional(),
        wholesaleMinQty: z.number().int().positive().optional(),
        wholesaleOnly: z.boolean().optional(),
        shippingWeightKg: z.number().positive().optional(),
        compatibleModels: z.array(z.string()).optional(),
        compatibleBrands: z.array(z.string()).optional(),
        alternatePartNumbers: z.array(z.string()).optional(),
        imageUrl: z.string().optional(), explodedViewUrl: z.string().optional(),
        productImages: z.array(z.string()).optional(),
        colorOptions: z.array(z.string()).optional(),
        sizeOptions: z.array(z.string()).optional(),
        stock: z.number().optional(), moq: z.number().optional(),
      }))
      .mutation(async ({ input }) => {
        const { stock, moq, categoryName, productImages, colorOptions, sizeOptions, ...rest } = input;
        // Find or create category by name
        const categoryId = await db.findOrCreateCategory(categoryName);
        const productData = {
          ...rest,
          categoryId,
          basePrice: String(input.basePrice),
          counterPrice: input.counterPrice ? String(input.counterPrice) : null,
          wholesalePrice: input.wholesalePrice ? String(input.wholesalePrice) : null,
         salesmanCommissionPerUnit: String(input.salesmanCommissionPerUnit || 0), 
          purchaseCost: input.purchaseCost !== undefined ? String(input.purchaseCost) : null,
          wholesaleMinQty: input.wholesaleMinQty || 1,
          wholesaleOnly: input.wholesaleOnly || false,
          compatibleModels: input.compatibleModels || null,
          compatibleBrands: input.compatibleBrands || null,
          alternatePartNumbers: input.alternatePartNumbers || null,
          productImages: productImages || null,
          colorOptions: colorOptions || null,
          sizeOptions: sizeOptions || null,
        };
        await db.createProduct(productData);
        const productResult = await db.getProductByPartNumber(input.partNumber);
        if (productResult) {
          await db.upsertInventory(productResult.id, {
            quantityInStock: stock || 0,
            minimumOrderQuantity: moq || 1,
            reorderLevel: 10,
          });
        }
        return { success: true };
      }),

    update: adminProcedure
      .input(z.object({
        id: z.number(),
        data: z.object({
          name: z.string().optional(), description: z.string().optional(),
          keyFeatures: z.array(z.string()).optional(),
          specifications: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
          seoMetaDescription: z.string().max(320).optional(),
          seoKeywords: z.string().max(1000).optional(),
          basePrice: z.number().optional(), counterPrice: z.number().positive().nullable().optional(), defaultUnit: z.enum(["piece", "meter", "roll", "box"]).optional(), wholesalePrice: z.number().positive().nullable().optional(), salesmanCommissionPerUnit: z.number().min(0).max(100).optional(), purchaseCost: z.number().nonnegative().nullable().optional(), wholesaleMinQty: z.number().int().positive().optional(), wholesaleOnly: z.boolean().optional(), shippingWeightKg: z.number().positive().optional(), isActive: z.boolean().optional(),
          partNumber: z.string().optional(), categoryName: z.string().optional(),
          imageUrl: z.string().optional(), productImages: z.array(z.string()).optional(),
          colorOptions: z.array(z.string()).optional(),
          sizeOptions: z.array(z.string()).optional(),
          stock: z.number().optional(), moq: z.number().optional(),
        }),
      }))
      .mutation(async ({ input }) => {
        const { categoryName, stock, moq, productImages, colorOptions, sizeOptions, ...restData } = input.data;
        const updateData: any = { ...restData };
        if (updateData.basePrice) updateData.basePrice = String(updateData.basePrice);
        if (updateData.counterPrice !== undefined && updateData.counterPrice !== null) updateData.counterPrice = String(updateData.counterPrice);
        if (updateData.wholesalePrice !== undefined && updateData.wholesalePrice !== null) updateData.wholesalePrice = String(updateData.wholesalePrice);
     if (updateData.salesmanCommissionPerUnit !== undefined) updateData.salesmanCommissionPerUnit = String(updateData.salesmanCommissionPerUnit);
        if (updateData.purchaseCost !== undefined && updateData.purchaseCost !== null) updateData.purchaseCost = String(updateData.purchaseCost);
        if (productImages) updateData.productImages = productImages;
        if (colorOptions) updateData.colorOptions = colorOptions;
        if (sizeOptions) updateData.sizeOptions = sizeOptions;
        if (categoryName) {
          updateData.categoryId = await db.findOrCreateCategory(categoryName);
        }
        await db.updateProduct(input.id, updateData);
        // Update inventory if stock/moq provided
        if (stock !== undefined || moq !== undefined) {
          const invData: any = {};
          if (stock !== undefined) invData.quantityInStock = stock;
          if (moq !== undefined) invData.minimumOrderQuantity = moq;
          await db.upsertInventory(input.id, invData);
        }
        return { success: true };
      }),

    delete: adminProcedure
      .input(z.number())
      .mutation(async ({ input }) => {
        await db.deleteProduct(input);
        return { success: true };
      }),

    adminList: adminProcedure
      .input(z.object({ limit: z.number().default(100), offset: z.number().default(0) }))
      .query(async ({ input }) => {
        
        const prods = await db.getAllProductsAdmin(input.limit, input.offset);
        
        // Attach inventory info to each product
        const result = await Promise.all(prods.map(async (p) => {
          const inv = await db.getInventoryByProductId(p.id);
          const cat = await db.getCategoryById(p.categoryId);
          return { ...p, inventory: inv, categoryName: cat?.name || "General" };
        }));
        return result;
      }),
  }),

  // Image upload endpoint
  upload: router({
    image: adminProcedure
      .input(z.object({ base64: z.string(), filename: z.string(), contentType: z.string() }))
      .mutation(async ({ input }) => {
        const buffer = Buffer.from(input.base64, 'base64');
        const ext = input.filename.split('.').pop() || 'jpg';
        const key = `products/${nanoid()}.${ext}`;
        const { url } = await storagePut(key, buffer, input.contentType);
        return { url };
      }),
  }),

  cart: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      const items = await db.getCartItems(ctx.user.id);
      return await Promise.all(items.map(async (item) => {
        const product = await db.getProductById(item.productId);
        const inv = await db.getInventoryByProductId(item.productId);
        return { ...item, product, inventory: inv };
      }));
    }),

    add: protectedProcedure
      .input(z.object({ productId: z.number(), quantity: z.number().min(1), selectedColor: z.string().optional(), selectedSize: z.string().optional() }))
      .mutation(async ({ ctx, input }) => {
        const product = await db.getProductById(input.productId);
        if (!product) throw new TRPCError({ code: 'NOT_FOUND' });
        return await db.addToCart(ctx.user.id, input.productId, input.quantity, Number(product.basePrice), input.selectedColor, input.selectedSize);
      }),

    updateQuantity: protectedProcedure
      .input(z.object({ cartItemId: z.number(), quantity: z.number().min(1) }))
      .mutation(async ({ input }) => {
        await db.updateCartItemQuantity(input.cartItemId, input.quantity);
        return { success: true };
      }),

    remove: protectedProcedure.input(z.number()).mutation(async ({ input }) => db.removeFromCart(input)),
    clear: protectedProcedure.mutation(async ({ ctx }) => db.clearCart(ctx.user.id)),
  }),

  shipping: router({
    quote: protectedProcedure
      .input(z.object({ pincode: z.string().regex(/^\d{6}$/, "Enter a valid 6-digit pincode") }))
      .query(async ({ ctx, input }) => {
        const cartItems = await db.getCartItems(ctx.user.id);
        if (cartItems.length === 0) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Your cart is empty." });
        }
        const items = await Promise.all(cartItems.map(async item => ({
          product: await db.getProductById(item.productId),
          quantity: item.quantity,
        })));
        if (items.some(item => !item.product)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "One of the products in your cart is unavailable." });
        }
        const total = items.reduce((sum, item) => sum + Number(item.product!.basePrice) * item.quantity, 0);
        return getCheckoutShippingQuote(
          input.pincode,
          total,
          items.map(item => ({ product: item.product!, quantity: item.quantity })),
        );
      }),
  }),

  payments: router({
    config: protectedProcedure.query(() => getRazorpayPublicConfig()),

    startRazorpay: protectedProcedure
      .input(z.object({
        shippingAddress: z.string().min(10),
        shippingPincode: z.string().regex(/^\d{6}$/, "Enter a valid 6-digit pincode"),
        customerPhone: z.string().min(8).max(20),
      }))
      .mutation(async ({ ctx, input }) => {
        const prepared = await prepareOrderFromCart(ctx.user.id, input.shippingPincode);
        const orderNumber = `ORD-${Date.now()}`;

        try {
          const razorpayOrder = await createRazorpayOrder({
            amountPaise: Math.round(prepared.totalAmount * 100),
            receipt: `pe_${ctx.user.id}_${Date.now()}`.slice(0, 40),
            // This is a payment request only. The customer order is deliberately
            // not written to our database until Razorpay confirms a capture.
            notes: { user_id: String(ctx.user.id), order_number: orderNumber, website: "patelspares.com" },
          });
          if (typeof razorpayOrder?.id !== "string") {
            throw new Error("Razorpay did not return an order ID.");
          }
          return {
            keyId: getRazorpayPublicConfig().keyId,
            razorpayOrderId: razorpayOrder.id,
            orderNumber,
            amount: Math.round(prepared.totalAmount * 100),
            currency: "INR" as const,
          };
        } catch (error: any) {
          throw new TRPCError({
            code: "BAD_GATEWAY",
            message: error?.message || "Online payment could not be started. Please try again.",
          });
        }
      }),

    verifyRazorpay: protectedProcedure
      .input(z.object({
        razorpayOrderId: z.string().min(1),
        razorpayPaymentId: z.string().min(1),
        razorpaySignature: z.string().min(1),
        shippingAddress: z.string().min(10),
        shippingPincode: z.string().regex(/^\d{6}$/, "Enter a valid 6-digit pincode"),
        customerPhone: z.string().trim().min(8).max(20),
        whatsappOptIn: z.boolean().default(false),
      }))
      .mutation(async ({ ctx, input }) => {
        const alreadyUsed = await db.getOrderByRazorpayPaymentId(input.razorpayPaymentId);
        if (alreadyUsed) {
          return { orderNumber: alreadyUsed.orderNumber, totalAmount: Number(alreadyUsed.totalAmount), orderId: alreadyUsed.id };
        }
        if (!verifyRazorpaySignature(input)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Payment verification failed. No order was placed." });
        }

        // Rebuild the cart and shipping total on the server. Browser-provided
        // prices are never used for either payment verification or the order.
        const prepared = await prepareOrderFromCart(ctx.user.id, input.shippingPincode);
        const expectedAmount = Math.round(prepared.totalAmount * 100);
        let payment = await fetchRazorpayPayment(input.razorpayPaymentId);
        // Capture immediately if the Razorpay dashboard is not configured for
        // automatic capture. This prevents a genuine authorised payment from
        // being auto-refunded later.
        if (payment?.status === "authorized") {
          payment = await captureRazorpayPayment(input.razorpayPaymentId, expectedAmount);
        }
        if (
          payment?.order_id !== input.razorpayOrderId ||
          Number(payment?.amount) !== expectedAmount ||
          payment?.currency !== "INR" ||
          payment?.status !== "captured"
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Payment is not captured yet. Please wait a moment and try again.",
          });
        }

        // The first database write for an online order happens only after the
        // payment is captured and independently verified with Razorpay.
        const orderNumber = `ORD-${Date.now()}`;
        const razorpayFee = Number.isFinite(Number(payment?.fee)) && Number(payment.fee) >= 0
          ? String(Number(payment.fee) / 100)
          : null;
        const orderId = await db.createOrder({
          orderNumber,
          userId: ctx.user.id,
          totalAmount: String(prepared.totalAmount),
          gstAmount: "0",
          shippingCost: String(prepared.shippingQuote.shippingCost),
          shippingAddress: input.shippingAddress,
          shippingMethod: prepared.shippingQuote.deliveryMethod,
          paymentMethod: "razorpay",
          paymentStatus: "completed",
          razorpayOrderId: input.razorpayOrderId,
          razorpayPaymentId: input.razorpayPaymentId,
          razorpayFee,
          orderStatus: "pending",
          notes: "Online payment captured by Razorpay",
        });
        if (!orderId) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Payment was captured but the order could not be saved. Please contact us with your payment ID." });
        }
        await db.addOrderItems(orderId, prepared.orderItemsData);
        await db.clearCart(ctx.user.id);

        // Only message customers who explicitly opted in at checkout. WhatsApp
        // setup failures must never affect a payment that has already cleared.
        if (input.whatsappOptIn) Promise.resolve().then(async () => {
          const user = await db.getUserById(ctx.user.id);
          const items = await db.getOrderItems(orderId);
          const invoiceItems = await Promise.all(items.map(async item => {
            const product = await db.getProductById(item.productId);
            return { name: product?.name || `Product #${item.productId}`, quantity: item.quantity, price: Number(item.unitPrice), total: Number(item.totalPrice) };
          }));
          const pdf = await generateInvoicePDF({
            orderId,
            orderNumber,
            customerName: user?.name || "Valued Customer",
            customerEmail: user?.email || "",
            customerPhone: input.customerPhone,
            shippingAddress: input.shippingAddress,
            items: invoiceItems,
            subtotal: prepared.subtotal,
            tax: 0,
            total: prepared.totalAmount,
            orderDate: new Date(),
            paymentMethod: "Online payment",
            orderStatus: "Payment completed",
          });
          const result = await sendWhatsAppInvoice({ customerPhone: input.customerPhone, customerName: user?.name || "Customer", invoiceNumber: orderNumber, totalAmount: prepared.totalAmount, pdf });
          if (!result.sent) console.warn(`WhatsApp invoice for ${orderNumber} was not sent: ${result.reason}`);
        }).catch(error => console.error("Failed to prepare online WhatsApp invoice:", error));

        return { orderNumber, totalAmount: prepared.totalAmount, orderId };
      }),
  }),

  returns: router({
    listForOrder: protectedProcedure
      .input(z.number().int().positive())
      .query(async ({ ctx, input: orderId }) => {
        const order = await db.getOrderById(orderId);
        if (!order || (order.userId !== ctx.user.id && ctx.user.role !== "admin")) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Order not found." });
        }
        return db.getReturnRequestsByOrderId(orderId);
      }),

    create: protectedProcedure
      .input(z.object({ orderId: z.number().int().positive(), reason: z.string().trim().min(10, "Please enter at least 10 characters.").max(1000) }))
      .mutation(async ({ ctx, input }) => {
        const order = await db.getOrderById(input.orderId);
        if (!order || order.userId !== ctx.user.id) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Order not found." });
        }
        if (order.orderStatus !== "delivered") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "A return can be requested only after delivery." });
        }
        const deliveredAt = order.deliveredAt ? new Date(order.deliveredAt).getTime() : NaN;
        const returnDeadline = deliveredAt + 48 * 60 * 60 * 1000;
        if (!Number.isFinite(deliveredAt) || Date.now() > returnDeadline) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "The 48-hour return request period for this order has ended." });
        }
        const existing = await db.getReturnRequestsByOrderId(order.id);
        if (existing.some(request => request.status === "requested" || request.status === "approved")) {
          throw new TRPCError({ code: "CONFLICT", message: "A return request for this order is already under review." });
        }
        const id = await db.createReturnRequest({ orderId: order.id, userId: ctx.user.id, reason: input.reason });
        return { id, success: true };
      }),

    getAll: adminProcedure.query(async () => {
      const requests = await db.getAllReturnRequests();
      return Promise.all(requests.map(async request => {
        const order = await db.getOrderById(request.orderId);
        const customer = await db.getUserById(request.userId);
        return { ...request, orderNumber: order?.orderNumber || `Order #${request.orderId}`, customerName: customer?.name || customer?.email || "Unknown" };
      }));
    }),

    update: adminProcedure
      .input(z.object({ id: z.number().int().positive(), status: z.enum(["requested", "approved", "rejected", "completed"]), adminNote: z.string().trim().max(1000).optional() }))
      .mutation(async ({ input }) => {
        await db.updateReturnRequest(input);
        return { success: true };
      }),
  }),

  wholesaleOrders: router({
    catalogue: publicProcedure.query(() => db.getWholesaleCatalogueProducts()),

    create: publicProcedure
      .input(z.object({
        shopName: z.string().trim().max(255).optional(),
        customerName: z.string().trim().min(2).max(255),
        customerPhone: z.string().trim().regex(/^[0-9+\-\s()]{8,20}$/, "Enter a valid mobile number"),
        shippingAddress: z.string().trim().min(10).max(2000),
        items: z.array(z.object({
          productId: z.number().int().positive(),
          quantity: z.number().int().positive(),
        })).min(1),
      }))
      .mutation(async ({ input }) => {
        let totalAmount = 0;
        const orderItemsData: Array<{
          productId: number;
          quantity: number;
          unitPrice: string;
          totalPrice: string;
          purchaseCost?: string;
        }> = [];

        for (const line of input.items) {
          const product = await db.getProductById(line.productId);
          const inventory = await db.getInventoryByProductId(line.productId);
          const wholesalePrice = Number(product?.wholesalePrice);
          const minimumQuantity = product?.wholesaleMinQty || 1;

          if (!product || !product.isActive || !Number.isFinite(wholesalePrice) || wholesalePrice <= 0) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "One selected product is no longer available at wholesale price." });
          }
          if (line.quantity < minimumQuantity) {
            throw new TRPCError({ code: "BAD_REQUEST", message: `${product.name} minimum order is ${minimumQuantity}.` });
          }
          if ((inventory?.quantityInStock || 0) < line.quantity) {
            throw new TRPCError({ code: "BAD_REQUEST", message: `${product.name} does not have enough stock right now.` });
          }

          const lineTotal = wholesalePrice * line.quantity;
          totalAmount += lineTotal;
          orderItemsData.push({
            productId: product.id,
            quantity: line.quantity,
            unitPrice: String(wholesalePrice),
            totalPrice: String(lineTotal),
            purchaseCost: product.purchaseCost !== null && product.purchaseCost !== undefined
              ? String(Number(product.purchaseCost))
              : undefined,
          });
        }

        const customer = await db.getOrCreateWholesaleCustomer({
          name: input.customerName,
          phone: input.customerPhone,
          shopName: input.shopName,
          shippingAddress: input.shippingAddress,
        });
        const orderNumber = `WHL-${Date.now()}`;
        const orderId = await db.createOrder({
          orderNumber,
          userId: customer.id,
          shopName: input.shopName || null,
          customerName: input.customerName,
          customerPhone: input.customerPhone,
          totalAmount: String(totalAmount),
          gstAmount: "0",
          shippingCost: "0",
          shippingAddress: input.shippingAddress,
          shippingMethod: "wholesale_customer_catalogue",
          paymentMethod: "credit",
          paymentStatus: "pending",
          orderStatus: "pending",
          notes: "Customer wholesale order from catalogue",
        });

        if (!orderId) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Order could not be saved. Please try again." });
        }
        await db.addOrderItems(orderId, orderItemsData);
        return { success: true, orderId, orderNumber, totalAmount };
      }),
  }),

  wholesaleCatalogue: router({
    products: adminProcedure.query(async () => {
      const products = await db.getWholesaleCatalogueProducts();
      // Catalogue never shows unavailable products to the customer.
      return products.filter(product => product.inStock);
    }),

    generate: adminProcedure
      .input(z.object({ categoryId: z.number().int().positive().nullable().default(null) }))
      .mutation(async ({ input }) => {
        const allProducts = await db.getWholesaleCatalogueProducts();
        const products = allProducts.filter(product =>
          product.inStock && (input.categoryId === null || product.categoryId === input.categoryId),
        );
        if (!products.length) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Is category mein in-stock wholesale products nahi mile." });
        }

        const selectedCategory = input.categoryId === null
          ? "All Wholesale Products"
          : products[0]?.categoryName || "Wholesale Products";
        const pdf = await generateWholesaleCataloguePDF({ title: selectedCategory, products });
        const safeTitle = selectedCategory.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "All-Products";
        const fileName = `Patel-Electricals-Wholesale-Catalogue-${safeTitle}-${Date.now()}.pdf`;

        try {
          const { url } = await storagePut(`catalogues/${fileName}`, pdf, "application/pdf");
          return { fileName, url, base64: null, productCount: products.length };
        } catch (error) {
          // A download should still work if object storage has a temporary issue.
          console.warn("Wholesale catalogue could not be uploaded; returning it directly.", error);
          return { fileName, url: null, base64: pdf.toString("base64"), productCount: products.length };
        }
      }),
  }),

  // Salesmen can download the same customer-facing PDF, but cannot see or
  // change admin-only catalogue settings, profit, commission, or stock data.
  salesmanCatalogue: router({
    generate: salesmanProcedure.mutation(async () => {
      const products = (await db.getWholesaleCatalogueProducts()).filter(product => product.inStock);
      if (!products.length) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Abhi in-stock wholesale products nahi mile." });
      }

      const title = "All Wholesale Products";
      const pdf = await generateWholesaleCataloguePDF({ title, products });
      const fileName = `Patel-Electricals-Wholesale-Catalogue-${Date.now()}.pdf`;

      try {
        const { url } = await storagePut(`catalogues/${fileName}`, pdf, "application/pdf");
        return { fileName, url, base64: null, productCount: products.length };
      } catch (error) {
        console.warn("Salesman catalogue could not be uploaded; returning it directly.", error);
        return { fileName, url: null, base64: pdf.toString("base64"), productCount: products.length };
      }
    }),
  }),

  salesmanShops: router({
    list: salesmanProcedure.query(({ ctx }) => db.getSalesmanShops(ctx.user.id)),
    save: salesmanProcedure
      .input(z.object({
        id: z.number().int().positive().optional(),
        shopName: z.string().trim().min(2).max(255),
        customerName: z.string().trim().min(2).max(255),
        customerPhone: z.string().trim().min(8).max(20),
        shippingAddress: z.string().trim().min(10).max(2000),
        notes: z.string().trim().max(1000).optional(),
      }))
      .mutation(({ ctx, input }) => db.saveSalesmanShop({ ...input, salesmanId: ctx.user.id })),
    history: salesmanProcedure
      .input(z.object({ shopId: z.number().int().positive() }))
      .query(({ ctx, input }) => db.getSalesmanShopOrderHistory(input.shopId, ctx.user.id)),
  }),

  salesmanOrders: router({
    products: salesmanProcedure.query(async () => {
      // Use the staff catalog so wholesale-only products stay hidden from
      // normal customers but are visible to a logged-in salesman.
      const products = await db.getAllProductsAdmin(500, 0);
      const inventory = await db.getAllInventory();
      return Promise.all(products.map(async product => {
        const category = await db.getCategoryById(product.categoryId);
        return {
        id: product.id,
        name: product.name,
        partNumber: product.partNumber,
        imageUrl: product.imageUrl,
        categoryName: category?.name || "General",
        wholesalePrice: product.wholesalePrice,
       salesmanCommissionPercent: product.salesmanCommissionPerUnit || "0",
        wholesaleMinQty: product.wholesaleMinQty || 1,
        quantityInStock: inventory.find(item => item.productId === product.id)?.quantityInStock || 0,
        };
      })).then(items => items.filter(product => product.wholesalePrice !== null && Number(product.wholesalePrice) > 0));
    }),

    create: salesmanProcedure
      .input(z.object({
        shopName: z.string().trim().min(2).max(255),
        customerName: z.string().trim().min(2).max(255),
        customerPhone: z.string().trim().min(8).max(20),
        shippingAddress: z.string().trim().min(10).max(2000),
        shopId: z.number().int().positive().optional(),
        paymentMethod: z.enum(["upi", "bank_transfer", "card", "cod", "credit"]),
        paymentStatus: z.enum(["pending", "completed"]).default("pending"),
        notes: z.string().trim().max(1000).optional(),
        items: z.array(z.object({ productId: z.number().int().positive(), quantity: z.number().int().positive() })).min(1),
      }))
      .mutation(async ({ ctx, input }) => {
        let totalAmount = 0;
       let commissionAmount = 0;
const orderItemsData: Array<{ productId: number; quantity: number; unitPrice: string; totalPrice: string; purchaseCost?: string; salesmanCommissionPercent: string; salesmanCommissionPerUnit: string; salesmanCommissionAmount: string }> = [];
        for (const line of input.items) {
          const product = await db.getProductById(line.productId);
          const inventory = await db.getInventoryByProductId(line.productId);
          const wholesalePrice = Number(product?.wholesalePrice);
          const minQty = product?.wholesaleMinQty || 1;
          if (!product || !Number.isFinite(wholesalePrice) || wholesalePrice <= 0) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "A selected product has no wholesale price." });
          }
          if (line.quantity < minQty) {
            throw new TRPCError({ code: "BAD_REQUEST", message: `${product.name} has a minimum wholesale quantity of ${minQty}.` });
          }
          if ((inventory?.quantityInStock || 0) < line.quantity) {
            throw new TRPCError({ code: "BAD_REQUEST", message: `${product.name} does not have enough stock.` });
          }
         const lineTotal = wholesalePrice * line.quantity;
const rawCommissionPercent = Number(product.salesmanCommissionPerUnit || 0);
const commissionPercent = Number.isFinite(rawCommissionPercent) ? Math.min(100, Math.max(0, rawCommissionPercent)) : 0;
const commissionPerUnit = wholesalePrice * (commissionPercent / 100);
const lineCommission = commissionPerUnit * line.quantity;
totalAmount += lineTotal;
commissionAmount += lineCommission; 
          orderItemsData.push({
            productId: product.id,
            quantity: line.quantity,
            unitPrice: String(wholesalePrice),
            totalPrice: String(lineTotal),
            purchaseCost: product.purchaseCost !== null && product.purchaseCost !== undefined ? String(Number(product.purchaseCost)) : undefined,
            salesmanCommissionPercent: String(commissionPercent),
            salesmanCommissionPerUnit: String(commissionPerUnit),
            salesmanCommissionAmount: String(lineCommission),
          });
        }
        const orderNumber = `SLS-${Date.now()}`;
        const savedShop = input.shopId
          ? await db.getSalesmanShopById(input.shopId, ctx.user.id)
          : await db.saveSalesmanShop({ ...input, salesmanId: ctx.user.id });
        if (!savedShop) throw new TRPCError({ code: "NOT_FOUND", message: "Saved shop not found." });
        const orderId = await db.createOrder({
          orderNumber,
          // The salesman is the authenticated operator. Shop details below are
          // the actual buyer and do not create a customer website account.
          userId: ctx.user.id,
          shopName: savedShop.shopName,
          customerName: savedShop.customerName,
          customerPhone: savedShop.customerPhone,
          salesmanShopId: savedShop.id,
          createdBySalesRepId: ctx.user.id,
          salesmanCommissionRate: null,
          salesmanCommissionAmount: String(commissionAmount),
          totalAmount: String(totalAmount), gstAmount: "0", shippingCost: "0",
          shippingAddress: savedShop.shippingAddress, shippingMethod: "salesman_booking",
          paymentMethod: input.paymentMethod, paymentStatus: input.paymentStatus,
          orderStatus: "pending", notes: input.notes || savedShop.notes || "Salesman-booked wholesale order",
        });
        if (!orderId) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Order could not be saved." });
        await db.addOrderItems(orderId, orderItemsData);
        await db.markSalesmanShopBooked(savedShop.id, ctx.user.id);
        return { success: true, orderId, orderNumber, totalAmount, shopId: savedShop.id };
      }),
  }),

  salesman: router({
    login: publicProcedure.input(z.object({ email: z.string().email(), password: z.string().min(1) })).mutation(async ({ input, ctx }) => {
      const salesman = await db.authenticateSalesman(input.email, input.password);
      if (!salesman) throw new TRPCError({ code: "UNAUTHORIZED", message: "Invalid salesman login details" });
      const token = jwt.sign({ id: salesman.id, email: salesman.email, type: "salesman" }, process.env.JWT_SECRET || "secret", { expiresIn: "7d" });
      ctx.res.cookie("customer_session", token, { ...getSessionCookieOptions(ctx.req), maxAge: 7 * 24 * 60 * 60 * 1000 });
      return { success: true, name: salesman.name };
    }),
    logout: publicProcedure.mutation(({ ctx }) => { ctx.res.clearCookie("customer_session"); return { success: true }; }),
    me: salesmanProcedure.query(({ ctx }) => ({ id: ctx.user.id, name: ctx.user.name, email: ctx.user.email })),
    list: adminProcedure.query(() => db.getSalesmen()),
    commissionReport: adminProcedure
      .input(z.object({ days: z.number().int().min(1).max(3650).nullable().default(30) }))
      .query(({ input }) => db.getSalesmanCommissionReport(input.days)),
    // A salesman receives only the rows booked from their own login.  It is
    // intentionally not an input so a salesman cannot inspect another staff
    // member's sales or commission.
    myCommissionOrders: salesmanProcedure.query(({ ctx }) =>
      db.getSalesmanCommissionOrders({ salesmanId: ctx.user.id, days: null })
    ),
    commissionOrders: adminProcedure
      .input(z.object({
        salesmanId: z.number().int().positive().optional(),
        days: z.number().int().min(1).max(3650).nullable().default(null),
      }))
      .query(({ input }) => db.getSalesmanCommissionOrders(input)),
    markCommissionPaid: adminProcedure
      .input(z.object({ orderId: z.number().int().positive() }))
      .mutation(({ input }) => db.markSalesmanCommissionPaid(input.orderId)),
    create: adminProcedure.input(z.object({ name: z.string().trim().min(2), email: z.string().email(), phone: z.string().trim().min(6).max(20).optional(), password: z.string().min(6), commissionRate: z.number().min(0).max(100).optional() })).mutation(async ({ input }) => {
      try { const salesman = await db.createSalesman(input); return { success: true, salesmanId: salesman.id }; }
      catch (error: any) { throw new TRPCError({ code: "BAD_REQUEST", message: error.message || "Could not create salesman" }); }
    }),
    updateCommissionRate: adminProcedure.input(z.object({ salesmanId: z.number().int().positive(), commissionRate: z.number().min(0).max(100) })).mutation(async ({ input }) => {
      await db.updateSalesmanCommissionRate(input.salesmanId, input.commissionRate);
      return { success: true };
    }),
  }),

  counterBilling: router({
    products: adminProcedure.query(() => db.getCounterBillingProducts()),
    todaySummary: adminProcedure.query(() => db.getCounterSalesTodaySummary()),
    dateSummary: adminProcedure
      .input(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Select a valid date") }))
      .query(({ input }) => db.getCounterSalesSummaryByDate(input.date)),
    monthSummary: adminProcedure
      .input(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/, "Select a valid month") }))
      .query(({ input }) => db.getCounterSalesSummaryByMonth(input.month)),
    duePayments: adminProcedure
      .input(z.object({ limit: z.number().int().min(1).max(200).default(100) }))
      .query(({ input }) => db.getCounterSalesWithDue(input.limit)),
    receivePayment: adminProcedure
      .input(z.object({
        billId: z.number().int().positive(),
        amount: z.number().positive(),
        paymentMethod: z.enum(["cash", "upi", "card", "bank_transfer", "credit"]),
      }))
      .mutation(async ({ input }) => {
        try {
          const bill = await db.receiveCounterSalePayment(input);
          if (!bill) throw new Error("Payment could not be saved.");
          return bill;
        } catch (error: any) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error?.message || "Payment could not be saved." });
        }
      }),
    customerLookup: adminProcedure
      .input(z.object({ search: z.string().trim().min(2).max(100) }))
      .query(({ input }) => db.findCounterCustomers(input.search)),
    customerHistory: adminProcedure
      .input(z.object({
        phone: z.string().trim().max(20).optional(),
        name: z.string().trim().max(255).optional(),
      }))
      .query(({ input }) => db.getCounterCustomerHistory(input)),
    recent: adminProcedure.input(z.object({ limit: z.number().int().min(1).max(100).default(30) })).query(({ input }) => db.getRecentCounterSales(input.limit)),
    getBill: adminProcedure.input(z.object({ billId: z.number().int().positive() })).query(({ input }) => db.getCounterSaleById(input.billId)),
    sendWhatsAppInvoice: adminProcedure
      .input(z.object({ billId: z.number().int().positive() }))
      .mutation(async ({ input }) => {
        const bill = await db.getCounterSaleById(input.billId);
        if (!bill) throw new TRPCError({ code: "NOT_FOUND", message: "Invoice was not found." });
        if (!bill.customerPhone) throw new TRPCError({ code: "BAD_REQUEST", message: "Customer mobile number is required to send WhatsApp invoice." });
        try {
          const pdf = await generateInvoicePDF({
            orderId: bill.id,
            orderNumber: bill.billNumber,
            customerName: bill.customerName || "Customer",
            customerEmail: "",
            customerPhone: bill.customerPhone,
            shippingAddress: bill.customerAddress || "",
            items: bill.items.map(item => ({ name: item.description, unit: item.unit, quantity: Number(item.quantity), price: Number(item.unitPrice), total: Number(item.totalPrice) })),
            subtotal: Number(bill.totalAmount),
            tax: 0,
            total: Number(bill.totalAmount),
            amountPaid: Number(bill.amountPaid),
            balanceDue: Number(bill.balanceDue),
            orderDate: new Date(bill.createdAt),
            paymentMethod: bill.paymentMethod,
            orderStatus: bill.paymentStatus,
          });
          const result = await sendWhatsAppInvoice({ customerPhone: bill.customerPhone, customerName: bill.customerName || "Customer", invoiceNumber: bill.billNumber, totalAmount: Number(bill.totalAmount), pdf });
          if (!result.sent) throw new Error(result.reason);
          return result;
        } catch (error: any) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error?.message || "WhatsApp invoice could not be sent." });
        }
      }),
    create: adminProcedure
      .input(z.object({
        saleType: z.enum(["counter", "repair", "site_work"]),
        customerName: z.string().trim().max(255).optional(),
        customerPhone: z.string().trim().max(20).optional(),
        customerAddress: z.string().trim().max(2000).optional(),
        customerEmail: z.string().trim().email().max(255).optional(),
        workDescription: z.string().trim().max(2000).optional(),
        deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        quotationNumber: z.string().trim().max(100).optional(),
        paymentMethod: z.enum(["cash", "upi", "card", "bank_transfer", "credit"]),
        amountPaid: z.number().nonnegative(),
        showDiscount: z.boolean().default(false),
        notes: z.string().trim().max(2000).optional(),
        items: z.array(z.object({
          productId: z.number().int().positive().nullable().optional(),
          sourceType: z.enum(["shop_stock", "outside_material", "repair_labour", "fitting_charge"]),
          description: z.string().trim().max(500).optional(),
          unit: z.string().trim().min(1).max(30).default("piece"),
          quantity: z.number().int().positive(),
          unitPrice: z.number().nonnegative(),
          listedRate: z.number().nonnegative().optional(),
          purchaseCost: z.number().nonnegative().optional(),
        })).min(1),
      }))
      .mutation(async ({ ctx, input }) => {
        const preparedItems: Array<{
          productId?: number | null;
          sourceType: "shop_stock" | "outside_material" | "repair_labour" | "fitting_charge";
          description: string;
          unit: string;
          quantity: number;
          listedRate: number;
          unitPrice: number;
          purchaseCost: number;
        }> = [];

        for (const item of input.items) {
          if (item.sourceType === "shop_stock") {
            if (!item.productId) throw new TRPCError({ code: "BAD_REQUEST", message: "Select a shop product." });
            const product = await db.getProductById(item.productId);
            const stock = await db.getInventoryByProductId(item.productId);
            if (!product || !product.isActive) throw new TRPCError({ code: "NOT_FOUND", message: "Selected product is unavailable." });
            if (!stock || stock.quantityInStock < item.quantity) {
              throw new TRPCError({ code: "BAD_REQUEST", message: `${product.name} has insufficient stock.` });
            }
            const normalRate = Number(product.counterPrice ?? product.basePrice);
            preparedItems.push({
              productId: product.id,
              sourceType: "shop_stock",
              description: product.name,
              unit: item.unit,
              quantity: item.quantity,
              listedRate: normalRate,
              unitPrice: item.unitPrice,
              purchaseCost: Number(product.purchaseCost || 0),
            });
            continue;
          }

          if (!item.description) throw new TRPCError({ code: "BAD_REQUEST", message: "Enter the item or work description." });
          preparedItems.push({
            productId: null,
            sourceType: item.sourceType,
            description: item.description,
            unit: item.unit,
            quantity: item.quantity,
            listedRate: item.listedRate ?? item.unitPrice,
            unitPrice: item.unitPrice,
            purchaseCost: item.purchaseCost ?? 0,
          });
        }

        const expectedTotal = preparedItems.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
        if (input.amountPaid > expectedTotal) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Received amount cannot be more than the bill total." });
        }
        const bill = await db.createCounterSale({
          billNumber: await db.getNextCounterBillNumber(Boolean(input.notes?.startsWith("[quick-stock-sale]"))),
          saleType: input.saleType,
          customerName: input.customerName,
          customerPhone: input.customerPhone,
          customerAddress: input.customerAddress,
          customerEmail: input.customerEmail,
          workDescription: input.workDescription,
          deliveryDate: input.deliveryDate,
          quotationNumber: input.quotationNumber,
          paymentMethod: input.paymentMethod,
          amountPaid: input.amountPaid,
          showDiscount: input.showDiscount,
          notes: input.notes,
          createdByUserId: ctx.user.id,
          items: preparedItems,
        });
        if (!bill) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Bill could not be saved." });
        return bill;
      }),
    update: adminProcedure
      .input(z.object({
        billId: z.number().int().positive(),
        saleType: z.enum(["counter", "repair", "site_work"]),
        customerName: z.string().trim().max(255).optional(),
        customerPhone: z.string().trim().max(20).optional(),
        customerAddress: z.string().trim().max(2000).optional(),
        customerEmail: z.string().trim().email().max(255).optional(),
        workDescription: z.string().trim().max(2000).optional(),
        deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        quotationNumber: z.string().trim().max(100).optional(),
        paymentMethod: z.enum(["cash", "upi", "card", "bank_transfer", "credit"]),
        amountPaid: z.number().nonnegative(),
        showDiscount: z.boolean().default(false),
        notes: z.string().trim().max(2000).optional(),
        items: z.array(z.object({
          productId: z.number().int().positive().nullable().optional(),
          sourceType: z.enum(["shop_stock", "outside_material", "repair_labour", "fitting_charge"]),
          description: z.string().trim().max(500).optional(),
          unit: z.string().trim().min(1).max(30).default("piece"),
          quantity: z.number().int().positive(),
          unitPrice: z.number().nonnegative(),
          listedRate: z.number().nonnegative().optional(),
          purchaseCost: z.number().nonnegative().optional(),
        })).min(1),
      }))
      .mutation(async ({ ctx, input }) => {
        const preparedItems: Array<{
          productId?: number | null;
          sourceType: "shop_stock" | "outside_material" | "repair_labour" | "fitting_charge";
          description: string;
          unit: string;
          quantity: number;
          listedRate: number;
          unitPrice: number;
          purchaseCost: number;
        }> = [];
        for (const item of input.items) {
          if (item.sourceType === "shop_stock") {
            if (!item.productId) throw new TRPCError({ code: "BAD_REQUEST", message: "Select a shop product." });
            const product = await db.getProductById(item.productId);
            if (!product || !product.isActive) throw new TRPCError({ code: "NOT_FOUND", message: "Selected product is unavailable." });
            preparedItems.push({
              productId: product.id,
              sourceType: "shop_stock",
              description: product.name,
              unit: item.unit,
              quantity: item.quantity,
              listedRate: item.listedRate ?? Number(product.counterPrice ?? product.basePrice),
              unitPrice: item.unitPrice,
              purchaseCost: item.purchaseCost ?? Number(product.purchaseCost || 0),
            });
            continue;
          }
          if (!item.description) throw new TRPCError({ code: "BAD_REQUEST", message: "Enter the item or work description." });
          preparedItems.push({
            productId: null,
            sourceType: item.sourceType,
            description: item.description,
            unit: item.unit,
            quantity: item.quantity,
            listedRate: item.listedRate ?? item.unitPrice,
            unitPrice: item.unitPrice,
            purchaseCost: item.purchaseCost ?? 0,
          });
        }
        const expectedTotal = preparedItems.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
        if (input.amountPaid > expectedTotal) throw new TRPCError({ code: "BAD_REQUEST", message: "Received amount cannot be more than the bill total." });
        try {
          const bill = await db.updateCounterSale(input.billId, {
            saleType: input.saleType,
            customerName: input.customerName,
            customerPhone: input.customerPhone,
            customerAddress: input.customerAddress,
            customerEmail: input.customerEmail,
            workDescription: input.workDescription,
            deliveryDate: input.deliveryDate,
            quotationNumber: input.quotationNumber,
            paymentMethod: input.paymentMethod,
            amountPaid: input.amountPaid,
            showDiscount: input.showDiscount,
            notes: input.notes,
            createdByUserId: ctx.user.id,
            items: preparedItems,
          });
          if (!bill) throw new Error("Bill could not be updated.");
          return bill;
        } catch (error: any) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error?.message || "Bill could not be updated." });
        }
      }),
    delete: adminProcedure
      .input(z.object({ billId: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        try {
          const deleted = await db.deleteCounterSale(input.billId, ctx.user.id);
          return { success: true, ...deleted };
        } catch (error: any) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error?.message || "Bill could not be deleted." });
        }
      }),
  }),

  orders: router({
    list: protectedProcedure.query(async ({ ctx }) => {
  return db.getOrdersByUserId(ctx.user.id);
}),

    getById: protectedProcedure.input(z.number()).query(async ({ ctx, input }) => {
      const order = await db.getOrderById(input);
      if (!order) throw new TRPCError({ code: 'NOT_FOUND' });
      if (order.userId !== ctx.user.id && ctx.user.role !== 'admin') {
        throw new TRPCError({ code: 'NOT_FOUND' });
      }
      const items = await db.getOrderItems(input);
      // Attach product info to each item
      const itemsWithProduct = await Promise.all(items.map(async (item) => {
        const product = await db.getProductById(item.productId);
        return { ...item, product };
      }));
      return { order, items: itemsWithProduct };
    }),

    create: protectedProcedure
      .input(z.object({
        shippingAddress: z.string(),
        paymentMethod: z.enum(['upi', 'bank_transfer', 'card', 'cod', 'razorpay', 'credit']),
        shippingPincode: z.string().optional(),
        shippingCost: z.number().optional().default(0),
        customerPhone: z.string().optional(),
        whatsappOptIn: z.boolean().default(false),
      }))
      .mutation(async ({ ctx, input }) => {

        if (input.paymentMethod !== "cod") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Use the secure online-payment flow for prepaid orders." });
        }

        const cartItemsList = await db.getCartItems(ctx.user.id);
        if (cartItemsList.length === 0) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Cart is empty' });

        let totalAmount = 0;
        const orderItemsData = [];
        const shippingItems: ShippingCartItem[] = [];
        for (const item of cartItemsList) {
          const product = await db.getProductById(item.productId);
          if (!product) continue;
          const inventory = await db.getInventoryByProductId(item.productId);
          const availableStock = inventory?.quantityInStock || 0;
          if (availableStock < item.quantity) {
            throw new TRPCError({ code: 'BAD_REQUEST', message: `${product.name} has only ${availableStock} units available, but you requested ${item.quantity}` });
          }
          const itemTotal = Number(product.basePrice) * item.quantity;
          totalAmount += itemTotal;
          orderItemsData.push({
            productId: item.productId,
            quantity: item.quantity,
            unitPrice: String(Number(product.basePrice)),
            totalPrice: String(itemTotal),
            purchaseCost: product.purchaseCost !== null && product.purchaseCost !== undefined ? String(Number(product.purchaseCost)) : undefined,
            selectedColor: item.selectedColor || undefined,
            selectedSize: item.selectedSize || undefined,
          });
          shippingItems.push({ product, quantity: item.quantity });
        }

        // Calculate shipping on the server so a browser cannot change the charge.
        const customerPincode = input.shippingPincode || "";
        if (!/^\d{6}$/.test(customerPincode)) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'A valid 6-digit pincode is required.' });
        }
        const shippingQuote = await getCheckoutShippingQuote(customerPincode, totalAmount, shippingItems);
        if (!shippingQuote.available) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: shippingQuote.message || 'Delivery is not available for this pincode.' });
        }
        if (shippingQuote.deliveryMethod !== "local_delivery") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Cash on Delivery is available only for local Surat delivery. Please pay online for this pincode.",
          });
        }
        const calculatedShippingCost = shippingQuote.shippingCost;

        const orderNumber = `ORD-${Date.now()}`;

        // Create order with PENDING status - admin must confirm.
        const orderId = await db.createOrder({
          orderNumber,
          userId: ctx.user.id,
          totalAmount: String(totalAmount + calculatedShippingCost),
          gstAmount: String(0),
          shippingCost: String(calculatedShippingCost),
          shippingAddress: input.shippingAddress,
          shippingMethod: shippingQuote.deliveryMethod,
          paymentMethod: input.paymentMethod,
          paymentStatus: "pending",
          orderStatus: "pending",
          notes: null,
        });
        // Update totalAmount in return to include shipping
        const finalTotal = totalAmount + calculatedShippingCost;

        // Add order items
        if (orderId) {
          await db.addOrderItems(orderId, orderItemsData);
        }

        await db.clearCart(ctx.user.id);

        // Send a PDF bill only when the customer opted in. Meta requires an
        // approved template for business-initiated messages.
        if (input.whatsappOptIn && input.customerPhone && orderId) {
          Promise.resolve().then(async () => {
            const user = await db.getUserById(ctx.user.id);
            const items = await db.getOrderItems(orderId);
            const invoiceItems = await Promise.all(items.map(async item => {
              const product = await db.getProductById(item.productId);
              return { name: product?.name || `Product #${item.productId}`, quantity: item.quantity, price: Number(item.unitPrice), total: Number(item.totalPrice) };
            }));
            const pdf = await generateInvoicePDF({
              orderId,
              orderNumber,
              customerName: user?.name || "Valued Customer",
              customerEmail: user?.email || "",
              customerPhone: input.customerPhone!,
              shippingAddress: input.shippingAddress,
              items: invoiceItems,
              subtotal: totalAmount,
              tax: 0,
              total: finalTotal,
              orderDate: new Date(),
              paymentMethod: "Cash on delivery",
              orderStatus: "Order placed - payment due",
            });
            const result = await sendWhatsAppInvoice({ customerPhone: input.customerPhone!, customerName: user?.name || "Customer", invoiceNumber: orderNumber, totalAmount: finalTotal, pdf });
            if (!result.sent) console.warn(`WhatsApp invoice for ${orderNumber} was not sent: ${result.reason}`);
          }).catch(error => console.error("Failed to prepare COD WhatsApp invoice:", error));
        }
        return { orderNumber, totalAmount: finalTotal, orderId };
      }),

    getAllOrders: adminProcedure
      .input(z.object({ limit: z.number().default(50), offset: z.number().default(0) }))
      .query(async ({ input }) => {
        const ordersList = await db.getAllOrders(input.limit, input.offset);
        const result = await Promise.all(ordersList.map(async (order) => {
          const user = await db.getUserById(order.userId);
          const items = await db.getOrderItems(order.id);
          const itemsWithProduct = await Promise.all(items.map(async (item) => {
            const product = await db.getProductById(item.productId);
            return { ...item, productName: product?.name, partNumber: product?.partNumber, productImage: product?.imageUrl, basePrice: product?.basePrice };
          }));
          const salesman = order.createdBySalesRepId ? await db.getUserById(order.createdBySalesRepId) : null;
          return { ...order, userName: order.customerName || user?.name || user?.email || 'Unknown', salesmanName: salesman?.name || null, items: itemsWithProduct };
        }));
        return result;
      }),

    updateStatus: adminProcedure
      .input(z.object({
        orderId: z.number(),
        status: z.enum(['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled']),
        trackingNumber: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        await db.updateOrderStatus(input.orderId, input.status, input.trackingNumber);
        
        // Automatically deduct inventory when order is confirmed or delivered
        if (input.status === 'confirmed' || input.status === 'delivered') {
          await db.deductInventoryForOrder(input.orderId);
        }
        
        // Restore inventory when order is cancelled
        if (input.status === 'cancelled') {
          await db.restoreInventoryForOrder(input.orderId);
        }
        
        // Send WhatsApp tracking update
        const order = await db.getOrderById(input.orderId);
        if (order) {
          const user = await db.getUserById(order.userId);
          const phoneNumber = user?.businessPhone || "918780657095";
          if (phoneNumber) {
            sendOrderTrackingWhatsApp({
              customerPhone: phoneNumber,
              customerName: user?.name || "Valued Customer",
              orderId: String(input.orderId),
              orderNumber: order.orderNumber,
              status: input.status,
              trackingNumber: input.trackingNumber,
              estimatedDelivery: input.status === 'shipped' ? new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toLocaleDateString('en-IN') : undefined,
            }).catch((err) => console.error("Failed to send WhatsApp tracking update:", err));
          }
        }
        
        return { success: true };
      }),

    generateInvoice: protectedProcedure
      .input(z.number())
      .mutation(async ({ ctx, input: orderId }) => {
        const order = await db.getOrderById(orderId);
        if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
        if (order.userId !== ctx.user.id && ctx.user.role !== 'admin') {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'You do not have access to this order' });
        }

        const items = await db.getOrderItems(orderId);
        const itemsWithProduct = await Promise.all(items.map(async (item) => {
          const product = await db.getProductById(item.productId);
          return {
            name: product?.name || 'Unknown Product',
            quantity: item.quantity,
            price: Number(item.unitPrice),
            total: Number(item.totalPrice),
          };
        }));

        const user = await db.getUserById(order.userId);
        const subtotal = itemsWithProduct.reduce((sum, item) => sum + item.total, 0);
        const tax = 0;
        const total = subtotal + tax + Number(order.shippingCost);

        const invoiceData = {
          orderId,
          orderNumber: order.orderNumber,
          customerName: user?.name || 'Customer',
          customerEmail: user?.email || 'N/A',
          customerPhone: user?.businessPhone || 'N/A',
          shippingAddress: order.shippingAddress,
          items: itemsWithProduct,
          subtotal,
          tax,
          total,
          orderDate: new Date(order.createdAt),
          paymentMethod: order.paymentMethod,
          orderStatus: order.orderStatus,
        };

        const pdfBuffer = await generateInvoicePDF(invoiceData);
        const timestamp = Date.now();
        const fileName = `Invoice-${order.orderNumber}-${timestamp}.pdf`;
        const { url } = await storagePut(fileName, pdfBuffer, 'application/pdf');

        return { url, fileName };
      }),

    generateShippingLabel: adminProcedure
      .input(z.number())
      .mutation(async ({ input: orderId }) => {
        const order = await db.getOrderById(orderId);
        if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });

        const items = await db.getOrderItems(orderId);
        const itemsWithProduct = await Promise.all(items.map(async (item) => {
          const product = await db.getProductById(item.productId);
          return {
            name: product?.name || 'Unknown Product',
            quantity: item.quantity,
            partNumber: product?.partNumber,
          };
        }));

        const user = await db.getUserById(order.userId);
        
        // Parse address properly - format: "Street, City, State - Zip"
        const addressParts = order.shippingAddress.split(',');
        const streetAddress = addressParts[0]?.trim() || 'N/A';
        const city = addressParts[1]?.trim() || 'N/A';
        const stateZip = addressParts[2]?.trim() || '';
        const [state, zip] = stateZip.split('-').map(s => s.trim());

        const labelData = {
          orderId,
          orderNumber: order.orderNumber,
          customerName: user?.name || 'Customer',
          customerPhone: user?.businessPhone || 'N/A',
          shippingAddress: streetAddress,
          shippingCity: city,
          shippingState: state || 'N/A',
          shippingZip: zip || 'N/A',
          items: itemsWithProduct,
          totalAmount: String(order.totalAmount),
          shopName: 'Patel Electricals',
          shopPhone: '8780657095',
          shopEmail: 'burhanghiya26@gmail.com',
          shopAddress: 'Udhana Asha Nagar, Surat - 394210',
        };

        const pdfBuffer = await generateShippingLabel(labelData);
        const timestamp = Date.now();
        const fileName = `ShippingLabel-${order.orderNumber}-${timestamp}.pdf`;
        const { url } = await storagePut(fileName, pdfBuffer, 'application/pdf');

        return { url, fileName };
      }),
  }),

  quotations: router({
    list: protectedProcedure.query(async ({ ctx }) => db.getQuotationsByUserId(ctx.user.id)),

    getById: protectedProcedure.input(z.number()).query(async ({ ctx, input }) => {
      const quotation = await db.getQuotationById(input);
      if (!quotation) throw new TRPCError({ code: 'NOT_FOUND' });
      if (quotation.userId !== ctx.user.id && ctx.user.role !== 'admin') throw new TRPCError({ code: 'NOT_FOUND' });
      return quotation;
    }),

    create: publicProcedure
      .input(z.object({
        items: z.array(z.object({ productId: z.number(), quantity: z.number(), requestedPrice: z.number().optional() })),
        notes: z.string().optional(),
        customerEmail: z.string().email().optional(),
        customerPhone: z.string().optional(),
        customerName: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        // Get userId from customer_session cookie OR admin session
        let userId: number | null = null;
        
        // Try customer_session cookie first
        const customerToken = getCookie(ctx.req, 'customer_session');
        if (customerToken) {
          try {
            const decoded = jwt.verify(customerToken, process.env.JWT_SECRET || 'secret') as { id: number };
            userId = decoded.id;
          } catch {}
        }
        
        // Try admin/protected user
        if (!userId && ctx.user) {
          userId = ctx.user.id;
        }
        
        // If still no user, create/find guest user from email
        if (!userId && input.customerEmail) {
          let user = await db.getUserByEmail(input.customerEmail);
          if (!user) {
            const guestOpenId = `guest_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
            await db.upsertUser({
              openId: guestOpenId,
              email: input.customerEmail,
              name: input.customerName || input.customerEmail.split('@')[0],
              loginMethod: 'guest',
              businessPhone: input.customerPhone,
            });
            user = await db.getUserByEmail(input.customerEmail);
          }
          if (user) userId = user.id;
        }
        
        if (!userId) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Please login to request a quotation' });
        
        let totalAmount = 0;
        for (const item of input.items) {
          const product = await db.getProductById(item.productId);
          if (product) totalAmount += Number(product.basePrice) * item.quantity;
        }
        const quotationNumber = `QT-${Date.now()}`;
        await db.createQuotation({
          quotationNumber, userId,
          items: JSON.stringify(input.items), totalAmount: String(totalAmount),
          status: 'pending',
          adminNotes: input.notes || null,
        });
        return { quotationNumber };
      }),

    getAllQuotations: adminProcedure
      .input(z.object({ limit: z.number().default(50), offset: z.number().default(0) }))
      .query(async ({ input }) => db.getAllQuotations(input.limit, input.offset)),

    update: adminProcedure
      .input(z.object({
        quotationId: z.number(),
        status: z.enum(['pending', 'quoted', 'accepted', 'rejected', 'expired']),
        quotedPrice: z.number().optional(),
        adminNotes: z.string().optional(),
      }))
      .mutation(async ({ input }) => db.updateQuotationStatus(input.quotationId, input.status, input.quotedPrice)),
  }),

  users: router({
    profile: protectedProcedure.query(async ({ ctx }) => ctx.user),

    updateProfile: protectedProcedure
      .input(z.object({
        name: z.string().optional(), businessName: z.string().optional(),
        businessPhone: z.string().optional(), businessAddress: z.string().optional(),
        gstNumber: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        await db.updateUserProfile(ctx.user.id, input);
        return { success: true };
      }),

    getAllDealers: adminProcedure
      .input(z.object({ limit: z.number().default(50), offset: z.number().default(0) }))
      .query(async ({ input }) => db.getAllUsers(input.limit, input.offset)),

    updateCreditLimit: adminProcedure
      .input(z.object({ userId: z.number(), creditLimit: z.number(), creditApproved: z.boolean() }))
      .mutation(async ({ input }) => {
        await db.updateUserCreditLimit(input.userId, input.creditLimit, input.creditApproved);
        return { success: true };
      }),
  }),

  adminDashboard: router({
    stats: publicProcedure.query(async () => db.getDashboardStats()),

    revenueChart: adminProcedure
      .input(z.object({ days: z.number().default(30) }))
      .query(async ({ input }) => db.getRevenueByDate(input.days)),

    topProducts: adminProcedure
      .input(z.object({ limit: z.number().default(10) }))
      .query(async ({ input }) => db.getTopProducts(input.limit)),

    profit: adminProcedure
      .input(z.object({ days: z.number().int().min(1).max(3650).nullable().default(30) }))
      .query(async ({ input }) => db.getProfitDashboard(input.days)),

    orderStatusBreakdown: adminProcedure.query(async () => db.getOrderStatusBreakdown()),

    paymentMethodBreakdown: adminProcedure.query(async () => db.getPaymentMethodBreakdown()),

    lowStockProducts: adminProcedure
      .input(z.object({ threshold: z.number().default(10) }))
      .query(async ({ input }) => db.getLowStockProducts(input.threshold)),

    customerMetrics: adminProcedure.query(async () => db.getCustomerMetrics()),

    inventory: adminProcedure.query(async () => db.getAllInventoryWithStatus()),

    inventoryMovementHistory: adminProcedure
      .input(z.object({ productId: z.number().optional(), limit: z.number().default(100) }))
      .query(async ({ input }) => db.getInventoryMovementHistory(input.productId, input.limit)),

    lowStockSummary: adminProcedure.query(async () => db.getLowStockSummary()),

    adjustInventory: adminProcedure
      .input(z.object({
        productId: z.number(),
        quantityChange: z.number(),
        movementType: z.enum(['purchase', 'sale', 'adjustment', 'return', 'damage']),
        reason: z.string().optional(),
        orderId: z.number().optional(),
        notes: z.string().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const result = await db.adjustInventory(
          input.productId,
          input.quantityChange,
          input.movementType,
          input.reason,
          ctx.user?.id,
          input.orderId,
          input.notes
        );
        return result || { success: false };
      }),

    updateReorderLevel: adminProcedure
      .input(z.object({ productId: z.number(), reorderLevel: z.number() }))
      .mutation(async ({ input }) => {
        await db.updateReorderLevel(input.productId, input.reorderLevel);
        return { success: true };
      }),

    updateInventory: adminProcedure
      .input(z.object({ productId: z.number(), quantity: z.number(), moq: z.number().optional() }))
      .mutation(async ({ input }) => {
        await db.upsertInventory(input.productId, {
          quantityInStock: input.quantity,
          ...(input.moq ? { minimumOrderQuantity: input.moq } : {}),
        });
        return { success: true };
      }),

    // Shipping configuration
    getShippingRates: adminProcedure.query(async () => db.getShippingRates()),

    updateShippingRate: adminProcedure
      .input(z.object({
        id: z.number(),
        minDistance: z.number().optional(),
        maxDistance: z.number().optional(),
        baseCost: z.number().optional(),
        isActive: z.boolean().optional(),
      }))
      .mutation(async ({ input }) => {
        const updated = await db.updateShippingRate(input.id, {
          minDistance: input.minDistance,
          maxDistance: input.maxDistance,
          baseCost: input.baseCost,
          isActive: input.isActive,
        });
        return updated || { success: false };
      }),

    calculateShipping: publicProcedure
      .input(z.object({ distanceKm: z.number() }))
      .query(async ({ input }) => {
        const cost = await db.calculateShippingCost(input.distanceKm);
        return { shippingCost: cost };
      }),

    calculateShippingByPincode: publicProcedure
      .input(z.object({ pincode: z.string().regex(/^\d{6}$/), orderAmount: z.number().nonnegative() }))
      .query(async ({ input }) => {
        return db.getShippingQuoteByPincode(input.pincode, input.orderAmount);
      }),

    setManualShippingCharge: adminProcedure
      .input(z.object({
        orderId: z.number(),
        shippingCharge: z.number().min(0),
      }))
      .mutation(async ({ input }) => {
        const success = await db.setManualShippingCharge(input.orderId, input.shippingCharge);
        return { success };
      }),

    getShippingConfig: adminProcedure.query(async () => db.getShippingConfig()),

    listPinCodeZones: adminProcedure.query(async () => db.getPinCodeZones()),

    savePinCodeZone: adminProcedure
      .input(z.object({
        pincode: z.string().regex(/^\d{6}$/, "Enter a valid 6-digit pincode"),
        shippingCharge: z.number().min(0),
        areaName: z.string().max(100).optional(),
      }))
      .mutation(async ({ input }) => {
        const id = await db.savePinCodeZone(input.pincode, input.shippingCharge, input.areaName);
        return { success: true, id };
      }),

    deletePinCodeZone: adminProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input }) => ({ success: await db.deletePinCodeZone(input.id) })),

  updateShippingConfig: adminProcedure
  .input(z.object({
    baseCost: z.number(),
    costPerKm: z.number(),
    freeShippingThreshold: z.number(),
  }))
.mutation(async ({ input }) => {
  try {

    const success = await db.updateShippingConfig(
      input.baseCost,
      input.costPerKm,
      input.freeShippingThreshold
    );


    return { success };
  } catch (err) {
    console.error("Shipping Error:", err);
    throw err;
  }
}),  

    customers: adminProcedure
      .input(z.object({
        search: z.string().optional(),
        segment: z.string().optional(),
        limit: z.number().default(50),
        offset: z.number().default(0),
      }))
      .query(async ({ input }) => db.getAllCustomers(input)),

    customerDetail: adminProcedure
      .input(z.number())
      .query(async ({ input }) => db.getCustomerDetail(input)),

    customerAnalytics: adminProcedure
      .input(z.number())
      .query(async ({ input }) => db.getCustomerAnalytics(input)),

    addCustomerNote: adminProcedure
      .input(z.object({
        customerId: z.number(),
        noteType: z.enum(['call', 'email', 'meeting', 'follow_up', 'issue', 'feedback', 'other']),
        subject: z.string().optional(),
        content: z.string(),
        isInternal: z.boolean().default(true),
      }))
      .mutation(async ({ input, ctx }) => {
        if (!ctx.user?.id) throw new TRPCError({ code: 'UNAUTHORIZED' });
        await db.addCustomerNote(input.customerId, ctx.user.id, {
          noteType: input.noteType,
          subject: input.subject,
          content: input.content,
          isInternal: input.isInternal,
        });
        return { success: true };
      }),

    updateCustomerSegment: adminProcedure
      .input(z.object({
        customerId: z.number(),
        segment: z.enum(['vip', 'regular', 'inactive', 'new', 'at_risk', 'high_value']),
        reason: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        await db.updateCustomerSegment(input.customerId, input.segment, input.reason);
        return { success: true };
      }),

    customersBySegment: adminProcedure
      .input(z.enum(['vip', 'regular', 'inactive', 'new', 'at_risk', 'high_value']))
      .query(async ({ input }) => db.getCustomersBySegment(input)),

    customerNotes: adminProcedure
      .input(z.object({
        customerId: z.number(),
        limit: z.number().default(50),
      }))
      .query(async ({ input }) => db.getCustomerNotes(input.customerId, input.limit)),

    getAllCategories: adminProcedure
      .query(async () => db.getAllCategories()),

    createCategory: adminProcedure
      .input(z.object({
        name: z.string().min(1),
        description: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        await db.createCategory({
          name: input.name,
          description: input.description || null,
          createdAt: new Date(),
        });
        return { success: true };
      }),

    updateCategory: adminProcedure
      .input(z.object({
        id: z.number(),
        name: z.string().min(1),
        description: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        const success = await db.updateCategory(input.id, input.name, input.description);
        
 
        return { success };
      }),

     deleteCategory: adminProcedure   
      .input(z.number())
      .mutation(async ({ input }) => {
        
        const success = await db.deleteCategory(input);

        
        return { success };
      }),

    getLowStockAlerts: adminProcedure.query(async () => {
      const { getLowStockAlerts } = await import("./_core/inventorySync");
      return getLowStockAlerts();
    }),

    getInventorySyncStatus: adminProcedure.query(async () => {
      const { getInventorySyncStatus } = await import("./_core/inventorySync");
      return getInventorySyncStatus();
    }),

    bulkUpdateInventory: adminProcedure
      .input(z.array(z.object({
        productId: z.number(),
        quantityInStock: z.number().min(0),
      })))
      .mutation(async ({ input }) => {
        const { bulkUpdateInventory } = await import("./_core/inventorySync");
        const results = await bulkUpdateInventory(input);
        return { success: true, updatedCount: results.length, results };
      }),

    resetStats: adminProcedure.mutation(async () => {
      try {
        await db.executeRaw(`UPDATE inventory SET quantityInStock = 100, reorderLevel = 10`);
        return { success: true, message: "All stats have been reset" };
      } catch (error) {
        console.error("Reset stats error:", error);
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to reset stats' });
      }
    }),

    resetSelected: adminProcedure
      .input(z.object({
        resetOrders: z.boolean().optional(),
        resetQuotations: z.boolean().optional(),
        resetReviews: z.boolean().optional(),
        resetCartItems: z.boolean().optional(),
        resetInventory: z.boolean().optional(),
      }))
      .mutation(async ({ input }) => {


        try {
          // Customer order history is shared with My Account. It must never be
          // erased from an admin dashboard reset.
         if (input.resetQuotations) {
  try {
    await db.executeRaw(`DELETE FROM quotations`);
  } catch (e) {
  }
}
         if (input.resetReviews) {
  try {
    await db.executeRaw(`DELETE FROM reviews`);
  } catch (e) {
  }
}
          if (input.resetCartItems) {
            await db.executeRaw(`DELETE FROM cart_items`);
          }
          if (input.resetInventory) {
            await db.executeRaw(`UPDATE inventory SET quantityInStock = 100, reorderLevel = 10`);
          }
          return { success: true, message: 'Selected data has been reset' };
        } catch (error) {
          console.error('Reset selected error:', error);
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to reset selected data' });
        }
      }),
  }),

  reviews: router({
    create: protectedProcedure
      .input(z.object({
        productId: z.number(),
        orderId: z.number(),
        rating: z.number().min(1).max(5),
        title: z.string().min(1).max(255),
        content: z.string().min(1),
      }))
      .mutation(async ({ input, ctx }) => {
     try {
  await db.createReview({
    productId: input.productId,
    customerId: ctx.user.id,
    orderId: input.orderId,
    rating: input.rating,
    title: input.title,
    content: input.content,
  });

  return { success: true };
} catch (error: any) {
  console.error("Review database error:", error);

  throw new TRPCError({
    code: "INTERNAL_SERVER_ERROR",
    message:
      error?.cause?.sqlMessage ||
      error?.cause?.message ||
      "Review save nahi ho saka.",
  });
}   
      }),

    getProductReviews: publicProcedure
      .input(z.number())
      .query(async ({ input }) => db.getProductReviews(input, true)),

    getProductRating: publicProcedure
      .input(z.number())
      .query(async ({ input }) => db.getProductRating(input)),

    getCustomerReviews: protectedProcedure
      .query(async ({ ctx }) => db.getCustomerReviews(ctx.user.id)),

    approveReview: adminProcedure
      .input(z.number())
      .mutation(async ({ input }) => {
        const success = await db.approveReview(input);
        return { success };
      }),

    deleteReview: adminProcedure
      .input(z.number())
      .mutation(async ({ input }) => {
        const success = await db.deleteReview(input);
        return { success };
      }),

    getAllReviews: adminProcedure
      .query(async () => db.getAllReviews()),
  }),

  orderTracking: router({
    getTimeline: protectedProcedure
      .input(z.number())
      .query(async ({ input, ctx }) => {
        const order = await db.getOrderById(input);
        if (!order || (order.userId !== ctx.user.id && ctx.user.role !== 'admin')) {
          throw new TRPCError({ code: 'FORBIDDEN' });
        }
        return db.getOrderTimeline(input);
      }),

    getTracking: protectedProcedure
      .input(z.number())
      .query(async ({ input, ctx }) => {
        const order = await db.getOrderById(input);
        if (!order || (order.userId !== ctx.user.id && ctx.user.role !== 'admin')) {
          throw new TRPCError({ code: 'FORBIDDEN' });
        }
        return db.getOrderTracking(input);
      }),

    updateStatus: adminProcedure
      .input(z.object({
        orderId: z.number(),
        status: z.string(),
        notes: z.string().optional(),
        trackingNumber: z.string().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const success = await db.updateOrderStatus(input.orderId, input.status, input.trackingNumber);
        await db.createOrderTracking({
          orderId: input.orderId,
          status: input.status,
          statusChangedBy: ctx.user.id,
          notes: input.notes,
          trackingNumber: input.trackingNumber,
        });
        return { success };
      }),
  }),

});
export type AppRouter = typeof appRouter;
