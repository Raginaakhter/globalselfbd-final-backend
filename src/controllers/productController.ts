import mongoose from "mongoose";
import type { Request, Response } from "express";
import Product, { type IProduct, type ProductDocument } from "../models/Product";
import { recordMovement, syncPreOrderState } from "../utils/inventory";
import { applyPreOrderChoice, getPreorderConfig, isPreOrderEligible } from "../utils/preorder";
import Category from "../models/Category";
import type { CategoryDocument } from "../models/Category";
import OrderItem from "../models/OrderItem";
import CartItem from "../models/CartItem";
import { loadPermissions } from "../middleware/auth";
import AppError from "../utils/AppError";
import { logActivity } from "../utils/activityLog";
import { slugify, isValidSlug, uniqueSlug } from "../utils/slugify";
import { isValidImageUrl } from "../utils/imageValidation";
import {
  availabilityFilter,
  getProductVisibility,
  preOrderSourceFilter,
  toProductResponse,
  type ProductLike,
  type ProductVisibility,
} from "../utils/productView";
import {
  loadCategoryMap,
  getAncestry,
  getVisibleCategoryIds,
  getCategoryWithDescendants,
} from "../utils/categoryTree";
import {
  isNonEmptyString,
  assertObjectId,
  assertStatus,
  escapeRegex,
  getPagination,
  queryString,
} from "../utils/validators";
import {
  SIZES,
  UNITS,
  STATUSES,
  LIMITS,
  type Size,
  type Unit,
} from "../config/productOptions";
import { PRE_ORDER } from "../config/orderOptions";

// Note: Express 5 forwards errors thrown in async handlers to the error handler

type Body = Record<string, unknown>;
type CategoryRefDoc = Pick<CategoryDocument, "_id" | "name" | "slug" | "status">;
type PopulatedProduct = Omit<ProductDocument, "categoryId"> & { categoryId: CategoryRefDoc };

const CATEGORY_FIELDS = "name slug status";

// ---------- input parsing ----------

const toNumber = (value: unknown, label: string): number => {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new AppError(`${label} must be a valid number`, 400);
  }
  return n;
};

const toBoolean = (value: unknown, label: string): boolean => {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  throw new AppError(`${label} must be true or false`, 400);
};

const isBlank = (value: unknown): boolean => value === undefined || value === null || value === "";

const parseImageList = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value)) throw new AppError(`${label} must be an array of image URLs`, 400);
  if (!value.every(isValidImageUrl)) throw new AppError(`${label} contains an invalid image URL`, 400);
  return [...new Set((value as string[]).map((url) => url.trim()))];
};

type ProductFields = Partial<
  Pick<
    IProduct,
    | "productTitle"
    | "productDescription"
    | "stock"
    | "productCost"
    | "customerSellPrice"
    | "customerSpecialPrice"
    | "isFabric"
    | "sizes"
    | "unit"
    | "quantity"
    | "thumbnail"
    | "gallery"
    | "status"
    | "slug"
    | "isPreOrder"
    | "preOrderMinDays"
    | "preOrderSource"
    | "freeDelivery"
  >
> & { categoryId?: string };

// Parse only the fields present in the body; returns clean values
const parseProductFields = (body: Body): ProductFields => {
  const out: ProductFields = {};

  if (body.productTitle !== undefined) {
    if (!isNonEmptyString(body.productTitle)) throw new AppError("Product title is required", 400);
    if (body.productTitle.trim().length > LIMITS.TITLE_MAX) {
      throw new AppError(`Product title cannot exceed ${LIMITS.TITLE_MAX} characters`, 400);
    }
    out.productTitle = body.productTitle.trim();
  }

  if (body.productDescription !== undefined) {
    if (body.productDescription !== null && typeof body.productDescription !== "string") {
      throw new AppError("Product description must be text", 400);
    }
    const description = (body.productDescription as string | null) || "";
    if (description.length > LIMITS.DESCRIPTION_MAX) {
      throw new AppError(`Product description cannot exceed ${LIMITS.DESCRIPTION_MAX} characters`, 400);
    }
    out.productDescription = description;
  }

  if (body.categoryId !== undefined) {
    if (isBlank(body.categoryId)) throw new AppError("Category is required", 400);
    assertObjectId(body.categoryId, "category ID");
    out.categoryId = String(body.categoryId);
  }

  if (body.stock !== undefined) {
    const stock = toNumber(body.stock, "Stock");
    if (!Number.isInteger(stock) || stock < 0) throw new AppError("Stock must be a whole number of 0 or more", 400);
    out.stock = stock;
  }

  if (body.productCost !== undefined) {
    const cost = toNumber(body.productCost, "Product cost");
    if (cost < 0) throw new AppError("Product cost cannot be negative", 400);
    out.productCost = cost;
  }

  if (body.customerSellPrice !== undefined) {
    const price = toNumber(body.customerSellPrice, "Customer sell price");
    if (price <= 0) throw new AppError("Customer sell price must be greater than 0", 400);
    out.customerSellPrice = price;
  }

  if (body.customerSpecialPrice !== undefined) {
    if (isBlank(body.customerSpecialPrice)) {
      out.customerSpecialPrice = null;
    } else {
      const special = toNumber(body.customerSpecialPrice, "Customer special price");
      if (special <= 0) throw new AppError("Customer special price must be greater than 0", 400);
      out.customerSpecialPrice = special;
    }
  }

  if (body.isFabric !== undefined) out.isFabric = toBoolean(body.isFabric, "isFabric");

  if (body.sizes !== undefined) {
    if (!Array.isArray(body.sizes)) throw new AppError("Sizes must be an array", 400);
    const sizes = body.sizes.map((s: unknown) => (typeof s === "string" ? s.trim().toUpperCase() : s));
    const invalid = sizes.filter((s) => !(SIZES as readonly unknown[]).includes(s));
    if (invalid.length) {
      throw new AppError(`Invalid size: ${invalid.join(", ")}. Allowed: ${SIZES.join(", ")}`, 400);
    }
    out.sizes = [...new Set(sizes as Size[])];
  }

  if (body.unit !== undefined) {
    if (isBlank(body.unit)) {
      out.unit = null;
    } else {
      const raw = body.unit;
      const unit = UNITS.find((u) => typeof raw === "string" && u.toLowerCase() === raw.trim().toLowerCase());
      if (!unit) throw new AppError(`Invalid unit. Allowed: ${UNITS.join(", ")}`, 400);
      out.unit = unit as Unit;
    }
  }

  if (body.quantity !== undefined) {
    if (isBlank(body.quantity)) {
      out.quantity = null;
    } else {
      const quantity = toNumber(body.quantity, "Quantity");
      if (quantity <= 0) throw new AppError("Quantity must be greater than 0", 400);
      out.quantity = quantity;
    }
  }

  if (body.thumbnail !== undefined) {
    if (!isValidImageUrl(body.thumbnail)) throw new AppError("Thumbnail must be a valid image URL", 400);
    out.thumbnail = body.thumbnail.trim();
  }

  if (body.gallery !== undefined) {
    const gallery = parseImageList(body.gallery === null ? [] : body.gallery, "Gallery");
    if (gallery.length > LIMITS.GALLERY_MAX) {
      throw new AppError(`Gallery can have at most ${LIMITS.GALLERY_MAX} images`, 400);
    }
    out.gallery = gallery;
  }

  if (body.status !== undefined) {
    assertStatus(body.status);
    out.status = body.status;
  }

  // The admin's pre-order switch: "may this product sell as pre-order when out of
  // stock". Applied with applyPreOrderChoice; syncPreOrderState then sets the
  // current mode (isPreOrder) from available stock.
  if (body.isPreOrder !== undefined) out.isPreOrder = toBoolean(body.isPreOrder, "isPreOrder");
  if (body.preOrderMinDays !== undefined) {
    if (isBlank(body.preOrderMinDays)) {
      out.preOrderMinDays = 0;
    } else {
      const days = toNumber(body.preOrderMinDays, "preOrderMinDays");
      if (!Number.isInteger(days) || days < 0 || days > PRE_ORDER.MAX_DELIVERY_DAYS) {
        throw new AppError(
          `preOrderMinDays must be a whole number between 0 and ${PRE_ORDER.MAX_DELIVERY_DAYS}`,
          400
        );
      }
      out.preOrderMinDays = days;
    }
  }

  if (body.freeDelivery !== undefined) {
    out.freeDelivery = toBoolean(body.freeDelivery, "freeDelivery");
  }

  return out;
};

type RuleFields = Pick<
  IProduct,
  | "customerSpecialPrice"
  | "customerSellPrice"
  | "unit"
  | "quantity"
  | "isFabric"
  | "sizes"
  | "isPreOrder"
  | "preOrderMinDays"
  | "freeDelivery"
>;

// A product is "discounted" when the special price is set below the regular
// sell price. Equal prices don't count — nothing was actually taken off.
export const isProductDiscounted = (
  p: Pick<IProduct, "customerSpecialPrice" | "customerSellPrice">
): boolean =>
  p.customerSpecialPrice != null &&
  p.customerSpecialPrice > 0 &&
  p.customerSpecialPrice < p.customerSellPrice;

// Rules that depend on several fields; runs on the final (merged) product
const validateProductRules = (p: RuleFields): void => {
  if (p.customerSpecialPrice != null && p.customerSpecialPrice > p.customerSellPrice) {
    throw new AppError("Customer special price cannot be greater than customer sell price", 400);
  }

  // Discounted products must always carry the normal delivery charge; the
  // admin cannot waive shipping on items that are already price-reduced.
  if (isProductDiscounted(p) && p.freeDelivery) {
    p.freeDelivery = false;
  }

  const hasUnit = p.unit != null;
  const hasQuantity = p.quantity != null;
  if (hasUnit !== hasQuantity) {
    throw new AppError("Unit and quantity must be provided together", 400);
  }

  if (p.isFabric) {
    if ((!p.sizes || p.sizes.length === 0) && !hasUnit) {
      throw new AppError("Fabric products need at least one size, or a unit and quantity", 400);
    }
  } else {
    // Sizes are fabric-only configuration
    p.sizes = [];
  }

  // Pre-order: the business floor is 15 days; admins can go higher but never lower.
  // `isPreOrder` here means "pre-order is enabled for this product". When it's off,
  // applyPreOrderChoice clears the days.
  if (p.isPreOrder) {
    if (!p.preOrderMinDays || p.preOrderMinDays < PRE_ORDER.MIN_DELIVERY_DAYS) {
      throw new AppError(
        `Pre-order minimum delivery days must be at least ${PRE_ORDER.MIN_DELIVERY_DAYS}`,
        400
      );
    }
  }
};

// Pre-order site config for admin responses (adds preOrderEnabled); customers don't need it.
const preorderFor = async (visibility: ProductVisibility) =>
  visibility.canSeeInactive ? await getPreorderConfig() : undefined;

// Respond with the product as it is NOW (after syncPreOrderState may have changed it).
const freshProductResponse = async (productId: mongoose.Types.ObjectId, req: Request) => {
  const visibility = getProductVisibility(req.permissions);
  // findProductOr404 validates string IDs only; an ObjectId instance would fail with "Invalid product ID".
  const fresh = await findProductOr404(String(productId));
  return toProductResponse(asProductLike(fresh), visibility, await preorderFor(visibility));
};

const lastAlertReset = (stock: number): Record<string, null> =>
  stock > 0 ? { lastStockOutAlertAt: null, lastLowStockAlertAt: null } : {};

// Set stock to an exact value from the product admin pages. Atomic: the write only
// applies while reserved <= the new stock, so an order placed at the same moment
// can't be left holding units that no longer exist. Audited + pre-order synced.
const setStockExact = async (
  productId: mongoose.Types.ObjectId | string,
  value: number,
  createdBy: mongoose.Types.ObjectId | null
): Promise<void> => {
  const before = await Product.findById(productId).select("stock reserved").lean();
  if (!before) throw new AppError("Product not found", 404);
  if (value === before.stock) return;
  if (value < (before.reserved || 0)) {
    throw new AppError(
      `Stock cannot be lower than reserved (${before.reserved}). Cancel the pending orders first or set a higher value.`,
      400
    );
  }
  // Clear the stock-out AND low-stock alert flags on any positive stock set, so a later
  // zero/low can alert again. (Setting stock to 0 directly does NOT trigger an alert —
  // that path is reserved for sellouts; the admin saw the zero themselves.)
  const updated = await Product.findOneAndUpdate(
    { _id: productId, $expr: { $lte: [{ $ifNull: ["$reserved", 0] }, value] } },
    { $set: { stock: value, ...lastAlertReset(value) } },
    { returnDocument: "after", projection: { stock: 1 } }
  );
  if (!updated) throw new AppError("New orders reserved stock while saving. Please reload and try again.", 409);
  await recordMovement({
    productId,
    type: "MANUAL_STOCK_UPDATE",
    quantity: value - before.stock,
    previousStock: before.stock,
    newStock: updated.stock,
    reason: "Stock changed from product admin page",
    createdBy,
  });
  await syncPreOrderState(productId);
};

// Category must exist and be ACTIVE to be assigned
const assertAssignableCategory = async (categoryId: string): Promise<void> => {
  const category = await Category.findById(categoryId).select(CATEGORY_FIELDS);
  if (!category) throw new AppError("Category not found", 404);
  if (category.status !== "ACTIVE") throw new AppError("Category is inactive", 400);
};

const resolveProductSlug = async (rawSlug: unknown, excludeId?: mongoose.Types.ObjectId): Promise<string> => {
  if (typeof rawSlug !== "string") throw new AppError("Slug must be a string", 400);
  const slug = slugify(rawSlug);
  if (!slug || !isValidSlug(slug)) throw new AppError("Slug is invalid", 400);
  const filter: Record<string, unknown> = { slug };
  if (excludeId) filter._id = { $ne: excludeId };
  if (await Product.exists(filter)) throw new AppError(`Slug "${slug}" is already in use`, 409);
  return slug;
};

export const findProductOr404 = async (id: unknown): Promise<PopulatedProduct> => {
  assertObjectId(id, "product ID");
  const product = await Product.findById(id).populate<{ categoryId: CategoryRefDoc }>("categoryId", CATEGORY_FIELDS);
  if (!product) throw new AppError("Product not found", 404);
  return product;
};

const asProductLike = (product: PopulatedProduct): { toObject(): ProductLike } => product as unknown as { toObject(): ProductLike };

const SORTS: Record<string, Record<string, 1 | -1>> = {
  newest: { createdAt: -1 },
  oldest: { createdAt: 1 },
  price_asc: { customerSellPrice: 1 },
  price_desc: { customerSellPrice: -1 },
  title_asc: { productTitle: 1 },
};

// Shared by the admin list (GET /api/products) and the storefront (GET /api/public/products)
export const listProducts = async (req: Request, visibility: ProductVisibility) => {
  const { page, limit, skip } = getPagination(req.query);
  const category = queryString(req.query.category);
  const includeSubcategories = queryString(req.query.includeSubcategories);
  const search = queryString(req.query.search);
  const status = queryString(req.query.status);
  const availability = queryString(req.query.availability);
  const isFabric = queryString(req.query.isFabric);
  const hasDiscount = queryString(req.query.hasDiscount);
  const isPreOrder = queryString(req.query.isPreOrder);
  const preOrderSource = queryString(req.query.preOrderSource);
  const minPrice = queryString(req.query.minPrice);
  const maxPrice = queryString(req.query.maxPrice);
  const sort = queryString(req.query.sort);

  const filter: Record<string, unknown> = {};
  const and: Record<string, unknown>[] = [];

  if (visibility.canSeeInactive) {
    if (status) {
      assertStatus(status);
      filter.status = status;
    }
  } else {
    filter.status = "ACTIVE";
    and.push({ categoryId: { $in: await getVisibleCategoryIds() } });
  }

  if (category) {
    assertObjectId(category, "category ID");
    const ids = includeSubcategories === "false" ? [category] : await getCategoryWithDescendants(category);
    and.push({ categoryId: { $in: ids } });
  }
  if (isNonEmptyString(search)) {
    filter.productTitle = new RegExp(escapeRegex(search.trim()), "i");
  }
  // Based on available stock (stock - reserved), the same number the cart checks.
  if (availability) and.push(availabilityFilter(availability));
  if (isFabric !== undefined) filter.isFabric = toBoolean(isFabric, "isFabric");
  if (hasDiscount !== undefined) {
    const want = toBoolean(hasDiscount, "hasDiscount");
    filter.customerSpecialPrice = want ? { $ne: null } : null;
  }
  // Pre-order filters so the website's pre-order page can list these products.
  if (isPreOrder !== undefined) filter.isPreOrder = toBoolean(isPreOrder, "isPreOrder");
  if (preOrderSource) and.push(preOrderSourceFilter(preOrderSource));
  if (minPrice !== undefined || maxPrice !== undefined) {
    const range: Record<string, number> = {};
    if (minPrice !== undefined) range.$gte = toNumber(minPrice, "minPrice");
    if (maxPrice !== undefined) range.$lte = toNumber(maxPrice, "maxPrice");
    filter.customerSellPrice = range;
  }
  if (sort && !SORTS[sort]) {
    throw new AppError(`sort must be one of: ${Object.keys(SORTS).join(", ")}`, 400);
  }
  if (and.length) filter.$and = and;

  const [products, total] = await Promise.all([
    Product.find(filter)
      .populate<{ categoryId: CategoryRefDoc }>("categoryId", CATEGORY_FIELDS)
      .sort(SORTS[sort || "newest"])
      .skip(skip)
      .limit(limit),
    Product.countDocuments(filter),
  ]);
  const preorder = await preorderFor(visibility);

  return {
    data: products.map((p) => toProductResponse(asProductLike(p), visibility, preorder)),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
};

// ---------- handlers ----------

// @desc    Form options: active categories (dropdown), sizes, units
// @route   GET /api/products/options
// @access  products.create | products.update
export const getProductOptions = async (req: Request, res: Response) => {
  const map = await loadCategoryMap();
  const categories = (await getVisibleCategoryIds())
    .map((id) => map.get(String(id)))
    .filter((c) => c !== undefined)
    .map((c) => ({
      _id: c._id,
      name: c.name,
      slug: c.slug,
      path: getAncestry(c._id, map)
        .map((a) => a.name)
        .join(" > "),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const preorder = await getPreorderConfig();

  res.status(200).json({
    success: true,
    message: "Product options fetched successfully",
    data: {
      categories,
      sizes: SIZES,
      units: UNITS,
      statuses: STATUSES,
      // So the product form can show the right default for the pre-order switch.
      preOrder: {
        autoEnableOnStockOut: preorder.autoEnableOnStockOut,
        defaultPreOrderDays: preorder.defaultPreOrderDays,
        minDeliveryDays: PRE_ORDER.MIN_DELIVERY_DAYS,
        maxDeliveryDays: PRE_ORDER.MAX_DELIVERY_DAYS,
      },
    },
  });
};

// @desc    Create a product
// @route   POST /api/products
// @access  products.create
export const createProduct = async (req: Request, res: Response) => {
  const body = (req.body || {}) as Body;
  for (const field of ["productTitle", "categoryId", "stock", "productCost", "customerSellPrice", "thumbnail"]) {
    if (isBlank(body[field])) throw new AppError(`${field} is required`, 400);
  }

  const fields = parseProductFields(body);
  const preOrderChoice = fields.isPreOrder;
  const product = {
    productDescription: "",
    customerSpecialPrice: null,
    isFabric: false,
    sizes: [],
    unit: null,
    quantity: null,
    gallery: [],
    status: "ACTIVE" as const,
    isPreOrder: false,
    preOrderMinDays: 0,
    preOrderSource: null,
    ...fields,
  } as ProductFields & RuleFields & { categoryId: string; productTitle: string };
  validateProductRules(product);
  // No switch sent → no product-level choice; the site-wide auto rule decides.
  if (preOrderChoice !== undefined) applyPreOrderChoice(product, preOrderChoice, await getPreorderConfig());

  await assertAssignableCategory(product.categoryId);

  product.slug = !isBlank(body.slug)
    ? await resolveProductSlug(body.slug)
    : await uniqueSlug(Product, slugify(product.productTitle) || "product");

  const created = await Product.create(product);
  // Stock > 0 → sells normally; stock 0 + pre-order allowed → pre-order.
  await syncPreOrderState(created._id);

  res.status(201).json({
    success: true,
    message: "Product created successfully",
    data: await freshProductResponse(created._id, req),
  });
};

// Guests get the customer view; logged-in users get what their permissions allow
const getViewerVisibility = async (req: Request) =>
  getProductVisibility(req.user ? await loadPermissions(req) : new Set());

// @desc    List products (filters, search, sort, pagination)
// @route   GET /api/products
// @access  Public (customer view). Stock needs inventory.view; cost and inactive items need products.update
export const getProducts = async (req: Request, res: Response) => {
  const result = await listProducts(req, await getViewerVisibility(req));
  res.status(200).json({ success: true, message: "Products fetched successfully", ...result });
};

// @desc    Get one product by ID or slug
// @route   GET /api/products/:id
// @access  Public (customer view), more with permissions
export const getProduct = async (req: Request, res: Response) => {
  const visibility = await getViewerVisibility(req);
  const idOrSlug = String(req.params.id);
  const product = mongoose.isValidObjectId(idOrSlug)
    ? await findProductOr404(idOrSlug)
    : await Product.findOne({ slug: idOrSlug.toLowerCase() }).populate<{ categoryId: CategoryRefDoc }>(
        "categoryId",
        CATEGORY_FIELDS
      );
  if (!product) throw new AppError("Product not found", 404);

  if (!visibility.canSeeInactive) {
    const visible = (await getVisibleCategoryIds()).map(String);
    if (product.status !== "ACTIVE" || !visible.includes(String(product.categoryId._id))) {
      throw new AppError("Product not found", 404);
    }
  }

  res.status(200).json({
    success: true,
    message: "Product fetched successfully",
    data: toProductResponse(asProductLike(product), visibility, await preorderFor(visibility)),
  });
};

// @desc    Update a product (send only the fields to change)
// @route   PUT /api/products/:id
// @access  products.update (+ inventory.update to change stock)
export const updateProduct = async (req: Request, res: Response) => {
  const product = await findProductOr404(req.params.id);
  const body = (req.body || {}) as Body;
  const fields = parseProductFields(body);
  const config = await getPreorderConfig();

  if (fields.stock !== undefined && fields.stock !== product.stock && !req.permissions?.has("inventory.update")) {
    throw new AppError("You do not have permission to change stock", 403);
  }
  // Stock and the pre-order switch don't go through product.set(): stock is written
  // atomically against `reserved` (setStockExact), and the switch sets the policy,
  // not the current mode.
  const newStock = fields.stock !== undefined && fields.stock !== product.stock ? fields.stock : undefined;
  if (newStock !== undefined && newStock < (product.reserved || 0)) {
    throw new AppError(
      `Stock cannot be lower than reserved (${product.reserved}). Cancel the pending orders first or set a higher value.`,
      400
    );
  }
  const preOrderChoice = fields.isPreOrder;
  delete fields.stock;
  delete fields.isPreOrder;
  delete fields.preOrderSource;

  const currentCategoryId = String(product.categoryId._id);
  if (fields.categoryId !== undefined && fields.categoryId !== currentCategoryId) {
    await assertAssignableCategory(fields.categoryId);
  } else {
    delete fields.categoryId;
  }

  // Validate the merged result before saving anything. For the pre-order rules,
  // isPreOrder = "pre-order enabled after this save".
  const merged: RuleFields = {
    ...(product.toObject() as unknown as RuleFields),
    ...(fields as Partial<RuleFields>),
    isPreOrder: preOrderChoice ?? (product.preOrderSource === "MANUAL" || product.isPreOrder),
  };
  validateProductRules(merged);
  fields.sizes = merged.sizes;
  // Pick up the discounted-override clamp (freeDelivery=false when a special
  // price makes the product discounted) so the saved doc matches the rule.
  fields.freeDelivery = merged.freeDelivery;

  if (fields.status === "ACTIVE" && product.status !== "ACTIVE" && fields.categoryId === undefined) {
    if (product.categoryId.status !== "ACTIVE") {
      throw new AppError("Cannot activate: the product's category is inactive", 400);
    }
  }

  if (!isBlank(body.slug) && slugify(body.slug) !== product.slug) {
    fields.slug = await resolveProductSlug(body.slug, product._id);
  }

  product.set(fields);
  if (preOrderChoice !== undefined) applyPreOrderChoice(product, preOrderChoice, config);
  await product.save();
  if (newStock !== undefined) await setStockExact(product._id, newStock, req.user?._id ?? null);
  await syncPreOrderState(product._id);

  res.status(200).json({
    success: true,
    message: "Product updated successfully",
    data: await freshProductResponse(product._id, req),
  });
};

// @desc    Activate or deactivate a product
// @route   PATCH /api/products/:id/status
// @access  products.update
export const updateProductStatus = async (req: Request, res: Response) => {
  const product = await findProductOr404(req.params.id);
  const { status } = (req.body || {}) as Body;
  assertStatus(status);

  if (product.status === status) throw new AppError(`Product is already ${status}`, 400);
  if (status === "ACTIVE" && product.categoryId.status !== "ACTIVE") {
    throw new AppError("Cannot activate: the product's category is inactive", 400);
  }

  product.status = status;
  await product.save();

  res.status(200).json({
    success: true,
    message: `Product ${status === "ACTIVE" ? "activated" : "deactivated"} successfully`,
    data: await freshProductResponse(product._id, req),
  });
};

// @desc    Set stock, or adjust it up/down (atomic, never below 0)
// @route   PATCH /api/products/:id/stock
// @access  inventory.update
export const updateProductStock = async (req: Request, res: Response) => {
  const productId = req.params.id;
  assertObjectId(productId, "product ID");
  const { stock, adjustBy } = (req.body || {}) as Body;

  if ((stock === undefined) === (adjustBy === undefined)) {
    throw new AppError('Send either "stock" (new value) or "adjustBy" (e.g. 10 or -3)', 400);
  }

  if (stock !== undefined) {
    const value = toNumber(stock, "Stock");
    if (!Number.isInteger(value) || value < 0) throw new AppError("Stock must be a whole number of 0 or more", 400);
    await setStockExact(productId, value, req.user?._id ?? null);
  } else {
    const delta = toNumber(adjustBy, "adjustBy");
    if (!Number.isInteger(delta) || delta === 0) throw new AppError("adjustBy must be a non-zero whole number", 400);
    const before = await Product.findById(productId).select("stock reserved").lean();
    if (!before) throw new AppError("Product not found", 404);
    // Negative adjustment must leave at least `reserved` units in stock, otherwise
    // in-flight orders could oversell when they finalize. Checked here for a clear
    // message, and again atomically in the update filter.
    if (delta < 0 && before.stock + delta < (before.reserved || 0)) {
      throw new AppError(
        before.stock + delta < 0 ? "Stock cannot go below 0" : `Stock cannot be lower than reserved (${before.reserved ?? 0}).`,
        400
      );
    }
    const updated = await Product.findOneAndUpdate(
      {
        _id: productId,
        ...(delta < 0 ? { $expr: { $gte: [{ $add: ["$stock", delta] }, { $ifNull: ["$reserved", 0] }] } } : {}),
      },
      delta > 0 ? { $inc: { stock: delta }, $set: lastAlertReset(delta) } : { $inc: { stock: delta } },
      { returnDocument: "after", projection: { stock: 1 } }
    );
    if (!updated) throw new AppError("New orders reserved stock while saving. Please reload and try again.", 409);

    // Audit trail — every manual stock touch becomes a stock-movement row so the
    // inventory movement report is consistent whether the admin used the product
    // page or the inventory page.
    await recordMovement({
      productId: updated._id,
      type: delta > 0 ? "ADJUSTMENT_IN" : "ADJUSTMENT_OUT",
      quantity: delta,
      previousStock: updated.stock - delta,
      newStock: updated.stock,
      reason: "Stock changed from product admin page",
      createdBy: req.user?._id ?? null,
    });
    // Restock → regular product; sold out → pre-order (if allowed).
    await syncPreOrderState(productId as string);
  }

  res.status(200).json({
    success: true,
    message: "Stock updated successfully",
    data: await freshProductResponse(new mongoose.Types.ObjectId(String(productId)), req),
  });
};

// @desc    Add and/or remove gallery images
// @route   PATCH /api/products/:id/gallery
// @access  products.update
export const updateProductGallery = async (req: Request, res: Response) => {
  const product = await findProductOr404(req.params.id);
  const { add = [], remove = [] } = (req.body || {}) as Body;
  const toAdd = parseImageList(add, "add");
  if (!Array.isArray(remove)) throw new AppError("remove must be an array of image URLs", 400);
  if (toAdd.length === 0 && remove.length === 0) {
    throw new AppError('Send image URLs in "add" and/or "remove"', 400);
  }

  const removeSet = new Set<unknown>(remove);
  const gallery = [...new Set([...product.gallery.filter((url) => !removeSet.has(url)), ...toAdd])];
  if (gallery.length > LIMITS.GALLERY_MAX) {
    throw new AppError(`Gallery can have at most ${LIMITS.GALLERY_MAX} images`, 400);
  }

  product.gallery = gallery;
  await product.save();

  res.status(200).json({
    success: true,
    message: "Gallery updated successfully",
    data: await freshProductResponse(product._id, req),
  });
};

// Parse a list of product IDs for the bulk endpoints
const parseProductIdList = (value: unknown): mongoose.Types.ObjectId[] => {
  if (!Array.isArray(value) || value.length === 0) {
    throw new AppError('"productIds" must be a non-empty array of IDs', 400);
  }
  const unique = [...new Set(value.map((id: unknown) => String(id)))];
  unique.forEach((id) => assertObjectId(id, "product ID"));
  if (unique.length > 500) throw new AppError("You can update at most 500 products at once", 400);
  return unique.map((id) => new mongoose.Types.ObjectId(id));
};

// @desc    Apply the same discount to several products at once
// @route   POST /api/products/bulk-discount
// @access  products.update
// Body: { productIds, discountType: "PERCENTAGE" | "FIXED", discountValue }
export const bulkApplyDiscount = async (req: Request, res: Response) => {
  const body = (req.body || {}) as Body;
  const ids = parseProductIdList(body.productIds);
  const discountType = body.discountType;
  if (discountType !== "PERCENTAGE" && discountType !== "FIXED") {
    throw new AppError('discountType must be "PERCENTAGE" or "FIXED"', 400);
  }
  const value = toNumber(body.discountValue, "discountValue");
  if (value <= 0) throw new AppError("discountValue must be greater than 0", 400);
  if (discountType === "PERCENTAGE" && value > 100) {
    throw new AppError("Percentage discount cannot be more than 100", 400);
  }

  const products = await Product.find({ _id: { $in: ids } }).select(
    "_id customerSellPrice customerSpecialPrice"
  );
  if (products.length !== ids.length) {
    throw new AppError("One or more products were not found", 404);
  }

  let modified = 0;
  const ops = products.map((p) => {
    const sell = p.customerSellPrice;
    const special =
      discountType === "PERCENTAGE"
        ? Math.max(Math.round((sell - (sell * value) / 100) * 100) / 100, 0.01)
        : Math.max(Math.round((sell - value) * 100) / 100, 0.01);
    if (special >= sell) {
      // Keep sell price when discount would make it zero or more than sell price
      return null;
    }
    modified += 1;
    return {
      updateOne: {
        filter: { _id: p._id },
        update: { $set: { customerSpecialPrice: special } },
      },
    };
  });

  const bulkOps = ops.filter((o): o is NonNullable<typeof o> => o !== null);
  if (bulkOps.length > 0) {
    await Product.bulkWrite(bulkOps);
  }

  await logActivity(req, {
    action: "PRODUCT_BULK_DISCOUNT_APPLIED",
    newValue: {
      requested: ids.length,
      updated: modified,
      discountType,
      discountValue: value,
    },
  });

  res.status(200).json({
    success: true,
    message: `Discount applied to ${modified} product(s)`,
    data: { requested: ids.length, matched: products.length, modified },
  });
};

// @desc    Clear the special price on several products at once
// @route   POST /api/products/bulk-remove-discount
// @access  products.update
export const bulkRemoveDiscount = async (req: Request, res: Response) => {
  const ids = parseProductIdList((req.body || {}).productIds);
  const result = await Product.updateMany(
    { _id: { $in: ids }, customerSpecialPrice: { $ne: null } },
    { $set: { customerSpecialPrice: null } }
  );
  await logActivity(req, {
    action: "PRODUCT_BULK_DISCOUNT_REMOVED",
    newValue: { requested: ids.length, modified: result.modifiedCount },
  });

  res.status(200).json({
    success: true,
    message: `Discount cleared on ${result.modifiedCount} product(s)`,
    data: {
      requested: ids.length,
      matched: result.matchedCount,
      modified: result.modifiedCount,
    },
  });
};

// @desc    Enable/disable pre-order on a product (and set its minimum delivery days).
//          Admin-only quick toggle, separate from the general edit so dashboards can expose it
//          as a dedicated switch. Enforces the 15-day business floor every time.
//          "Enabled" means the product sells as pre-order whenever available stock is 0;
//          while it has stock it sells as a regular product (synced automatically).
// @route   PATCH /api/products/:id/pre-order
// @access  products.update
export const updateProductPreOrder = async (req: Request, res: Response) => {
  const product = await findProductOr404(req.params.id);
  const body = (req.body || {}) as Body;
  const config = await getPreorderConfig();

  if (body.isPreOrder === undefined && body.preOrderMinDays === undefined) {
    throw new AppError("Send isPreOrder and/or preOrderMinDays", 400);
  }

  const before = {
    isPreOrder: product.isPreOrder,
    preOrderSource: product.preOrderSource ?? null,
    preOrderMinDays: product.preOrderMinDays,
  };

  // Days-only edits keep the current policy.
  const enabled =
    body.isPreOrder !== undefined ? toBoolean(body.isPreOrder, "isPreOrder") : isPreOrderEligible(product.preOrderSource, config);
  if (body.preOrderMinDays !== undefined) {
    if (isBlank(body.preOrderMinDays)) {
      product.preOrderMinDays = 0;
    } else {
      const days = toNumber(body.preOrderMinDays, "preOrderMinDays");
      if (!Number.isInteger(days) || days < 0 || days > PRE_ORDER.MAX_DELIVERY_DAYS) {
        throw new AppError(
          `preOrderMinDays must be a whole number between 0 and ${PRE_ORDER.MAX_DELIVERY_DAYS}`,
          400
        );
      }
      product.preOrderMinDays = days;
    }
  }

  if (enabled && product.preOrderMinDays < PRE_ORDER.MIN_DELIVERY_DAYS) {
    throw new AppError(
      `Pre-order minimum delivery days must be at least ${PRE_ORDER.MIN_DELIVERY_DAYS}`,
      400
    );
  }
  // Enabling (or editing the days of) a pre-order makes it the admin's own setting
  // (MANUAL), so the chosen days are kept across restocks.
  applyPreOrderChoice(product, enabled, config);

  await product.save();
  await syncPreOrderState(product._id);
  const after = await Product.findById(product._id).select("stock reserved isPreOrder preOrderSource preOrderMinDays").lean();

  await logActivity(req, {
    action: "PRODUCT_PRE_ORDER_UPDATED",
    oldValue: { productId: product._id, ...before },
    newValue: {
      isPreOrder: after?.isPreOrder ?? product.isPreOrder,
      preOrderSource: after?.preOrderSource ?? null,
      preOrderMinDays: after?.preOrderMinDays ?? product.preOrderMinDays,
    },
  });

  const available = after ? Math.max(0, (after.stock || 0) - (after.reserved || 0)) : 0;
  const message = !enabled
    ? "Pre-order disabled"
    : after?.isPreOrder
      ? "Pre-order enabled"
      : `Pre-order enabled. ${available} unit(s) in stock, so it sells as a regular product and switches to pre-order automatically when stock runs out`;

  res.status(200).json({
    success: true,
    message,
    data: await freshProductResponse(product._id, req),
  });
};

// @desc    Delete a product (products that were ordered are deactivated instead)
// @route   DELETE /api/products/:id
// @access  products.delete
export const deleteProduct = async (req: Request, res: Response) => {
  const product = await findProductOr404(req.params.id);

  // Keep ordered products so order history and reports stay linked
  if (await OrderItem.exists({ productId: product._id })) {
    product.status = "INACTIVE";
    await product.save();
    return res.status(200).json({
      success: true,
      message: "Product has orders, so it was deactivated instead of deleted",
      data: { _id: product._id, productTitle: product.productTitle, status: product.status, deleted: false },
    });
  }

  await CartItem.deleteMany({ productId: product._id });
  await product.deleteOne();

  return res.status(200).json({
    success: true,
    message: "Product deleted successfully",
    data: { _id: product._id, productTitle: product.productTitle, deleted: true },
  });
};
