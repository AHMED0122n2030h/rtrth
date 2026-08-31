/**
 * =====================================================================
 *  Mini Amazon — سوق الرياض | Production REST API (Documentation Layer)
 *  -------------------------------------------------------------------
 *  ⚠️  هذا الملف للتوثيق فقط (كيف يعمل النظام في بيئة إنتاج حقيقية).
 *      المشروع يعمل بالكامل من index.html بدون هذا الملف.
 *
 *  التشغيل في الإنتاج:
 *      npm init -y && npm i express pg bcryptjs jsonwebtoken cors dotenv zod
 *      cp .env.example .env      # DATABASE_URL, JWT_SECRET
 *      node backend-docs/server.js
 * =====================================================================
 */
import express from 'express';
import cors from 'cors';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

const { Pool } = pg;
const db = new Pool({ connectionString: process.env.DATABASE_URL });
const AUTH = (req, res, next) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  try { req.user = jwt.verify(token, process.env.JWT_SECRET); next(); }
  catch { res.status(401).json({ error: 'unauthorized' }); }
};
const allow = (...roles) => (req, res, next) =>
  roles.includes(req.user?.role) ? next() : res.status(403).json({ error: 'forbidden' });

/* ===================================================================
 *  AUTH — تسجيل / دخول / خروج   (Users Module)
 * =================================================================== */
app.post('/api/auth/register', async (req, res) => {
  const body = z.object({
    name: z.string().min(2), email: z.string().email(), password: z.string().min(6),
    phone: z.string().optional(), role: z.enum(['customer', 'seller']).default('customer'),
    storeName: z.string().optional(), address: z.object({ city: z.string(), street: z.string() }).optional()
  }).parse(req.body);

  const hash = await bcrypt.hash(body.password, 12);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO users (name, email, password_hash, phone, role)
       VALUES ($1,$2,$3,$4,$5) RETURNING id, name, email, role`,
      [body.name, body.email, hash, body.phone, body.role]);
    const user = rows[0];
    if (body.role === 'seller') {
      await client.query(
        `INSERT INTO seller_profiles (user_id, store_name) VALUES ($1,$2)`,
        [user.id, body.storeName || body.name]);
    }
    if (body.address) {
      await client.query(
        `INSERT INTO addresses (user_id, label, full_name, city, street, phone, is_default)
         VALUES ($1,'المنزل',$2,$3,$4,$5,true)`,
        [user.id, body.name, body.address.city, body.address.street, body.phone]);
    }
    await client.query('COMMIT');
    const token = jwt.sign({ sub: user.id, role: user.role }, process.env.JWT_SECRET, { expiresIn: '7d' });
    res.status(201).json({ token, user });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(e.code === '23505' ? 409 : 400).json({ error: e.message });
  } finally { client.release(); }
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  const { rows } = await db.query('SELECT * FROM users WHERE email = $1', [email]);
  const user = rows[0];
  if (!user || !(await bcrypt.compare(password, user.password_hash)))
    return res.status(401).json({ error: 'invalid_credentials' });
  if (!user.active) return res.status(403).json({ error: 'account_suspended' });
  const token = jwt.sign({ sub: user.id, role: user.role }, process.env.JWT_SECRET, { expiresIn: '7d' });
  delete user.password_hash;
  res.json({ token, user });
});

app.post('/api/auth/logout', AUTH, async (req, res) => {
  await db.query('DELETE FROM sessions WHERE token = $1', [req.headers.authorization]);
  res.json({ ok: true });
});

/* ===================================================================
 *  CATEGORIES — تصنيفات متداخلة
 * =================================================================== */
app.get('/api/categories', async (_req, res) => {
  const { rows } = await db.query(
    `SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id) AS products_count
     FROM categories c WHERE c.active ORDER BY c.parent_id NULLS FIRST, c.name`);
  res.json(rows);
});
app.post('/api/categories', AUTH, allow('admin'), async (req, res) => {
  const { name, parentId = null, emoji = '🏷️', grad = '#6366f1' } = req.body;
  const { rows } = await db.query(
    `INSERT INTO categories (parent_id, name, slug, emoji, grad)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [parentId, name, name.replace(/\s+/g, '-') + '-' + Date.now(), emoji, grad]);
  res.status(201).json(rows[0]);
});

/* ===================================================================
 *  PRODUCTS — CRUD + بحث وفلترة متقدمة (Search Engine)
 * =================================================================== */
app.get('/api/products', async (req, res) => {
  const { q, category, min, max, rating, seller, inStock, sort = 'relevance', page = 1, status } = req.query;
  const p = ['active'];
  let sql = `SELECT p.*, COALESCE(vr.rating,0) AS rating, COALESCE(vr.reviews,0) AS reviews,
                    sp.store_name
             FROM products p
             LEFT JOIN v_product_rating vr ON vr.product_id = p.id
             LEFT JOIN seller_profiles sp ON sp.user_id = p.seller_id
             WHERE p.status = $1`;
  if (q)          { p.push('%' + q + '%'); sql += ` AND (p.title ILIKE $${p.length} OR p.brand ILIKE $${p.length} OR $${p.length} = ANY(p.tags))`; }
  if (category)   { p.push(category);      sql += ` AND (p.category_id = $${p.length} OR p.category_id IN (SELECT id FROM categories WHERE parent_id = $${p.length}))`; }
  if (min && max) { p.push(min, max);      sql += ` AND p.price BETWEEN $${p.length - 1} AND $${p.length}`; }
  if (rating)     { p.push(rating);        sql += ` AND COALESCE(vr.rating,0) >= $${p.length}`; }
  if (seller)     { p.push(seller);        sql += ` AND p.seller_id = $${p.length}`; }
  if (inStock === 'true') sql += ' AND p.stock > 0';
  if (status)     { p.push(status);        sql += ` AND p.status = $${p.length}`; }

  const orderBy = {
    relevance: 'p.sold DESC', price_asc: 'p.price ASC', price_desc: 'p.price DESC',
    rating: 'rating DESC', newest: 'p.created_at DESC', sold: 'p.sold DESC'
  }[sort] || 'p.sold DESC';

  const limit = 12, offset = (Math.max(1, +page) - 1) * limit;
  sql += ` ORDER BY ${orderBy} LIMIT ${limit} OFFSET ${offset}`;
  const { rows } = await db.query(sql, p);
  const { rows: [{ count }] } = await db.query(`SELECT COUNT(*)::int AS count FROM (${sql.replace(/LIMIT [\d]+ OFFSET [\d]+/, '')}) t`, p);
  res.json({ items: rows, page: +page, total: count, pages: Math.ceil(count / limit) });
});

app.get('/api/products/:id', async (req, res) => {
  const { rows } = await db.query(
    `SELECT p.*, array_agg(pi.url ORDER BY pi.sort_order) AS images
     FROM products p LEFT JOIN product_images pi ON pi.product_id = p.id
     WHERE p.id = $1 GROUP BY p.id`, [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'not_found' });
  await db.query('UPDATE products SET views = views + 1 WHERE id = $1', [req.params.id]);
  res.json(rows[0]);
});

/* إنشاء منتج — البائع يضيف منتجاته فقط (عزل seller_id) */
app.post('/api/products', AUTH, allow('seller', 'admin'), async (req, res) => {
  const b = z.object({
    title: z.string().min(3), categoryId: z.string(), price: z.number().positive(),
    oldPrice: z.number().optional(), stock: z.int().nonnegative(), description: z.string().optional(),
    brand: z.string().optional(), tags: z.array(z.string()).default([]),
    images: z.array(z.object({ emoji: z.string(), grad: z.string() })).min(1)
  }).parse(req.body);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO products (seller_id, category_id, title, description, brand, price, old_price, stock, tags, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active') RETURNING *`,
      [req.user.sub, b.categoryId, b.title, b.description, b.brand, b.price, b.oldPrice, b.stock, b.tags]);
    for (let i = 0; i < b.images.length; i++)
      await client.query('INSERT INTO product_images (product_id, url, sort_order) VALUES ($1,$2,$3)',
        [rows[0].id, JSON.stringify(b.images[i]), i]);
    await client.query('COMMIT'); res.status(201).json(rows[0]);
  } catch (e) { await client.query('ROLLBACK'); res.status(400).json({ error: e.message }); }
  finally { client.release(); }
});

app.put('/api/products/:id', AUTH, allow('seller', 'admin'), async (req, res) => {
  const owner = await db.query('SELECT seller_id FROM products WHERE id = $1', [req.params.id]);
  if (!owner.rows[0]) return res.status(404).json({ error: 'not_found' });
  if (req.user.role !== 'admin' && owner.rows[0].seller_id !== req.user.sub)
    return res.status(403).json({ error: 'not_your_product' });
  const { title, price, stock, description, status, featured } = req.body;
  const { rows } = await db.query(
    `UPDATE products SET title = COALESCE($1,title), price = COALESCE($2,price),
       stock = COALESCE($3,stock), description = COALESCE($4,description),
       status = COALESCE($5,status), featured = COALESCE($6,featured), updated_at = NOW()
     WHERE id = $7 RETURNING *`, [title, price, stock, description, status, featured, req.params.id]);
  res.json(rows[0]);
});

app.delete('/api/products/:id', AUTH, allow('seller', 'admin'), async (req, res) => {
  await db.query('DELETE FROM products WHERE id = $1', [req.params.id]);
  res.status(204).end();
});

/* ===================================================================
 *  CART + WISHLIST
 * =================================================================== */
app.get('/api/cart', AUTH, async (req, res) => {
  const { rows } = await db.query(
    `SELECT ci.id, ci.quantity, p.id AS product_id, p.title, p.price, p.stock, sp.store_name
     FROM cart_items ci JOIN products p ON p.id = ci.product_id
     LEFT JOIN seller_profiles sp ON sp.user_id = p.seller_id
     WHERE ci.user_id = $1`, [req.user.sub]);
  const subtotal = rows.reduce((s, i) => s + i.price * i.quantity, 0);
  const shipping = subtotal >= 500 ? 0 : 25, tax = subtotal * 0.15;
  res.json({ items: rows, totals: { subtotal, shipping, tax, total: subtotal + shipping + tax } });
});
app.post('/api/cart/items', AUTH, async (req, res) => {
  const { productId, quantity = 1 } = req.body;
  const { rows } = await db.query(
    `INSERT INTO cart_items (user_id, product_id, quantity) VALUES ($1,$2,$3)
     ON CONFLICT (user_id, product_id) DO UPDATE SET quantity = cart_items.quantity + $3
     RETURNING *`, [req.user.sub, productId, quantity]);
  res.status(201).json(rows[0]);
});
app.put('/api/cart/items/:id', AUTH, async (req, res) => {
  const { rows } = await db.query('UPDATE cart_items SET quantity = $2 WHERE id = $1 AND user_id = $3 RETURNING *',
    [req.params.id, req.body.quantity, req.user.sub]);
  res.json(rows[0]);
});
app.delete('/api/cart/items/:id', AUTH, async (req, res) => {
  await db.query('DELETE FROM cart_items WHERE id = $1 AND user_id = $2', [req.params.id, req.user.sub]);
  res.status(204).end();
});

app.post('/api/wishlist/:productId', AUTH, async (req, res) => {
  await db.query(`INSERT INTO wishlist_items (user_id, product_id) VALUES ($1,$2)
                  ON CONFLICT DO NOTHING`, [req.user.sub, req.params.productId]);
  res.status(201).json({ ok: true });
});
app.delete('/api/wishlist/:productId', AUTH, async (req, res) => {
  await db.query('DELETE FROM wishlist_items WHERE user_id = $1 AND product_id = $2', [req.user.sub, req.params.productId]);
  res.status(204).end();
});

/* ===================================================================
 *  COUPONS — التحقق (صلاحية + حد استخدام + حد أدنى)
 * =================================================================== */
app.post('/api/coupons/validate', async (req, res) => {
  const { code, subtotal } = req.body;
  const { rows } = await db.query('SELECT * FROM coupons WHERE UPPER(code) = UPPER($1)', [code]);
  const c = rows[0];
  if (!c)                          return res.status(404).json({ ok: false, msg: 'كود الخصم غير موجود' });
  if (!c.active)                   return res.status(400).json({ ok: false, msg: 'الكوبون غير مفعّل' });
  if (c.expires_at < new Date())   return res.status(400).json({ ok: false, msg: 'انتهت صلاحية الكوبون' });
  if (c.used >= c.usage_limit)     return res.status(400).json({ ok: false, msg: 'تم استنفاد حد الاستخدام' });
  if (subtotal < c.min_order)      return res.status(400).json({ ok: false, msg: `الحد الأدنى ${c.min_order} ر.س` });
  let discount = c.type === 'percent' ? subtotal * c.value / 100 : c.value;
  if (c.max_discount) discount = Math.min(discount, c.max_discount);
  res.json({ ok: true, discount: Math.round(discount * 100) / 100, msg: `تم تطبيق الخصم -${discount} ر.س` });
});

/* ===================================================================
 *  PAYMENTS — بوابة الدفع (Card / Cash on Delivery)
 * =================================================================== */
app.post('/api/payments/charge', AUTH, async (req, res) => {
  const { orderId, method, amount, card } = req.body;
  // في الإنتاج: استبدل هذا الجزء بـ Stripe / Moyasar / HyperPay
  // const intent = await stripe.paymentIntents.create({ amount: amount*100, currency:'sar', payment_method: card.pm, confirm:true });
  const simulated = method === 'card'
    ? { provider: 'SecurePay-Sandbox', status: 'paid', card_last4: card.number.slice(-4) }
    : { provider: 'COD', status: 'cod_pending', card_last4: null };
  const { rows } = await db.query(
    `INSERT INTO payments (order_id, provider, amount, status, card_last4, payload)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [orderId, simulated.provider, amount, simulated.status, simulated.card_last4, JSON.stringify(simulated)]);
  res.json(rows[0]);
});

/* ===================================================================
 *  ORDERS — إنشاء طلب (Transaction ذرّية) + تتبع
 * =================================================================== */
app.post('/api/orders', AUTH, async (req, res) => {
  const { addressId, payment, couponCode } = req.body;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const cart = (await client.query(
      `SELECT ci.product_id, ci.quantity, p.price, p.title, p.seller_id, p.stock
       FROM cart_items ci JOIN products p ON p.id = ci.product_id WHERE ci.user_id = $1 FOR UPDATE`,
      [req.user.sub])).rows;
    if (!cart.length) throw new Error('cart_empty');

    const subtotal = cart.reduce((s, i) => s + i.price * i.quantity, 0);
    let discount = 0, couponId = null;
    if (couponCode) {
      const c = (await client.query('SELECT * FROM coupons WHERE UPPER(code)=UPPER($1) FOR UPDATE', [couponCode])).rows[0];
      if (!c || c.used >= c.usage_limit || c.expires_at < new Date() || subtotal < c.min_order)
        throw new Error('invalid_coupon');
      discount = c.type === 'percent' ? subtotal * c.value / 100 : c.value;
      couponId = c.id;
    }
    const shipping = subtotal - discount >= 500 ? 0 : 25;
    const tax = (subtotal - discount) * 0.15;
    const total = subtotal - discount + shipping + tax;
    const code = 'ORD-' + Math.floor(10000 + Math.random() * 89999);

    const order = (await client.query(
      `INSERT INTO orders (code, user_id, address_id, address_snapshot, subtotal, discount, shipping, tax, total,
                           coupon_id, payment_method, payment_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [code, req.user.sub, addressId, JSON.stringify({}), subtotal, discount, shipping, tax, total,
       couponId, payment.method, payment.method === 'card' ? 'paid' : 'cod_pending'])).rows[0];

    for (const item of cart) {
      if (item.stock < item.quantity) throw new Error('insufficient_stock:' + item.title);
      await client.query(
        `INSERT INTO order_items (order_id, product_id, seller_id, title_snapshot, unit_price, quantity)
         VALUES ($1,$2,$3,$4,$5,$6)`, [order.id, item.product_id, item.seller_id, item.title, item.price, item.quantity]);
      await client.query(
        'UPDATE products SET stock = stock - $1, sold = sold + $1 WHERE id = $2', [item.quantity, item.product_id]);
    }
    if (couponId) await client.query('UPDATE coupons SET used = used + 1 WHERE id = $1', [couponId]);
    await client.query('DELETE FROM cart_items WHERE user_id = $1', [req.user.sub]);
    await client.query(
      `INSERT INTO order_events (order_id, status, note) VALUES ($1,'pending','تم إنشاء الطلب بنجاح')`, [order.id]);
    await client.query('COMMIT');
    res.status(201).json(order);
  } catch (e) { await client.query('ROLLBACK'); res.status(400).json({ error: e.message }); }
  finally { client.release(); }
});

app.patch('/api/orders/:id/status', AUTH, allow('seller', 'admin'), async (req, res) => {
  const { status, note } = req.body;
  const { rows } = await db.query('UPDATE orders SET status = $1 WHERE id = $2 RETURNING *', [status, req.params.id]);
  await db.query('INSERT INTO order_events (order_id, status, note, created_by) VALUES ($1,$2,$3,$4)',
    [req.params.id, status, note, req.user.sub]);
  res.json(rows[0]);
});

app.get('/api/orders', AUTH, async (req, res) => {
  const mine = req.user.role === 'customer';
  const { rows } = await db.query(
    `SELECT o.*, COUNT(oi.id) AS items_count FROM orders o
     LEFT JOIN order_items oi ON oi.order_id = o.id
     WHERE ($1::uuid IS NULL OR o.user_id = $1)
       AND ($2::uuid IS NULL OR oi.seller_id = $2)
     GROUP BY o.id ORDER BY o.created_at DESC`,
    [mine ? req.user.sub : null, req.user.role === 'seller' ? req.user.sub : null]);
  res.json(rows);
});

/* ===================================================================
 *  REVIEWS
 * =================================================================== */
app.post('/api/reviews', AUTH, async (req, res) => {
  const { productId, rating, comment } = req.body;
  const purchased = await db.query(
    `SELECT 1 FROM order_items oi JOIN orders o ON o.id = oi.order_id
     WHERE o.user_id = $1 AND oi.product_id = $2 AND o.status = 'delivered' LIMIT 1`,
    [req.user.sub, productId]);
  const { rows } = await db.query(
    `INSERT INTO reviews (product_id, user_id, rating, comment, verified)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT (product_id, user_id)
     DO UPDATE SET rating = $3, comment = $4 RETURNING *`,
    [productId, req.user.sub, rating, comment, Boolean(purchased.rows.length)]);
  res.status(201).json(rows[0]);
});

/* ===================================================================
 *  SELLER DASHBOARD + ADMIN PANEL
 * =================================================================== */
app.get('/api/seller/stats', AUTH, allow('seller'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM v_seller_stats WHERE seller_id = $1', [req.user.sub]);
  const daily = await db.query(
    `SELECT date_trunc('day', o.created_at)::date AS day, SUM(oi.line_total) AS revenue
     FROM order_items oi JOIN orders o ON o.id = oi.order_id
     WHERE oi.seller_id = $1 AND o.created_at > NOW() - INTERVAL '7 days' AND o.status <> 'cancelled'
     GROUP BY 1 ORDER BY 1`, [req.user.sub]);
  const lowStock = await db.query(
    'SELECT id, title, stock FROM products WHERE seller_id = $1 AND stock <= 10 ORDER BY stock', [req.user.sub]);
  res.json({ stats: rows[0], daily: daily.rows, lowStock: lowStock.rows });
});

app.get('/api/admin/overview', AUTH, allow('admin'), async (req, res) => {
  const [users, products, gmv, byStatus] = await Promise.all([
    db.query(`SELECT role, COUNT(*) FROM users GROUP BY role`),
    db.query(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE stock = 0) AS out_of_stock FROM products`),
    db.query(`SELECT COALESCE(SUM(total),0) AS gmv, COUNT(*) AS orders FROM orders WHERE status <> 'cancelled'`),
    db.query(`SELECT status, COUNT(*) FROM orders GROUP BY status`)
  ]);
  res.json({
    users: users.rows, products: products.rows[0],
    gmv: gmv.rows[0], commission: gmv.rows[0].gmv * 0.1, byStatus: byStatus.rows
  });
});

/* =================================================================== */
app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
app.listen(process.env.PORT || 3000, () =>
  console.log('🛒 Mini Amazon API running on http://localhost:' + (process.env.PORT || 3000)));
