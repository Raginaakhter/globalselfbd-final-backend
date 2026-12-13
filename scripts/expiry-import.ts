// Product expiry dates from a spreadsheet, outside the admin UI.
//
//   npx tsx scripts/expiry-import.ts dump <out.json>
//       Read-only. Writes every product as { _id, productTitle, sku, status, stock, expiryDate } for matching.
//
//   npx tsx scripts/expiry-import.ts apply <items.json>
//       items.json: [{ "productId": "...", "expiryDate": "2027-03-31" | "2027-03" | null }]
//       Same rules as PATCH /api/admin/inventory/expiry: every row is checked first and nothing is saved if one
//       is wrong; only changed dates are written; one INVENTORY_EXPIRY_UPDATED activity-log entry records them.
import "dotenv/config";
import fs from "fs";
import mongoose from "mongoose";
import connectDB from "../src/config/db";
import Product from "../src/models/Product";
import ActivityLog from "../src/models/ActivityLog";
import { formatExpiryDate, parseExpiryDate } from "../src/utils/expiry";

const [mode, file] = process.argv.slice(2);

const dump = async (out: string) => {
  const products = await Product.find({}).select("_id productTitle sku status stock expiryDate").sort({ productTitle: 1 }).lean();
  const rows = products.map((p) => ({
    _id: String(p._id),
    productTitle: p.productTitle,
    sku: p.sku || "",
    status: p.status,
    stock: p.stock ?? 0,
    expiryDate: formatExpiryDate(p.expiryDate),
  }));
  fs.writeFileSync(out, JSON.stringify(rows, null, 2));
  console.log(`Wrote ${rows.length} products to ${out}`);
};

const apply = async (input: string) => {
  const items = JSON.parse(fs.readFileSync(input, "utf8")) as { productId: string; expiryDate: string | null }[];
  if (!Array.isArray(items) || !items.length) throw new Error("items.json must be a non-empty array");

  const wanted = new Map<string, Date | null>();
  items.forEach((row, i) => {
    if (!mongoose.isValidObjectId(row.productId)) throw new Error(`items[${i}].productId is not a valid id`);
    if (wanted.has(row.productId)) throw new Error(`items[${i}]: product ${row.productId} is listed twice`);
    wanted.set(row.productId, parseExpiryDate(row.expiryDate, `items[${i}].expiryDate`) as Date | null);
  });

  const products = await Product.find({ _id: { $in: [...wanted.keys()] } }).select("_id productTitle expiryDate").lean();
  if (products.length !== wanted.size) {
    const found = new Set(products.map((p) => String(p._id)));
    throw new Error(`Product not found: ${[...wanted.keys()].filter((id) => !found.has(id)).join(", ")}`);
  }

  const changes = products
    .map((p) => ({ product: p, from: formatExpiryDate(p.expiryDate), to: wanted.get(String(p._id)) ?? null }))
    .filter((c) => c.from !== formatExpiryDate(c.to));

  if (changes.length) {
    await Product.bulkWrite(
      changes.map((c) => ({ updateOne: { filter: { _id: c.product._id }, update: { $set: { expiryDate: c.to } } } }))
    );
    await ActivityLog.create({
      action: "INVENTORY_EXPIRY_UPDATED",
      oldValue: { source: "scripts/expiry-import.ts", products: changes.map((c) => ({ productId: c.product._id, expiryDate: c.from })) },
      newValue: { source: "scripts/expiry-import.ts", products: changes.map((c) => ({ productId: c.product._id, expiryDate: formatExpiryDate(c.to) })) },
    });
  }
  for (const c of changes) console.log(`  ${c.from ?? "(blank)"} → ${formatExpiryDate(c.to) ?? "(blank)"}  ${c.product.productTitle}`);
  console.log(`Expiry dates updated for ${changes.length} product(s), ${products.length - changes.length} unchanged.`);
};

const main = async () => {
  if ((mode !== "dump" && mode !== "apply") || !file) {
    console.error("Usage: npx tsx scripts/expiry-import.ts dump <out.json> | apply <items.json>");
    process.exit(1);
  }
  await connectDB();
  try {
    if (mode === "dump") await dump(file);
    else await apply(file);
  } finally {
    await mongoose.disconnect();
  }
};

main().catch((error) => {
  console.error("❌ Expiry import failed:", (error as Error).message);
  process.exit(1);
});
