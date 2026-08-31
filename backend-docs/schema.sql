-- =====================================================================
--  Mini Amazon — سوق الرياض | Database Schema (PostgreSQL)
--  طبقة توثيق تقني: مطابقة 1:1 لبنية البيانات المستخدمة في المحاكاة
--  التشغيل: psql -U postgres -c "CREATE DATABASE miniamazon;" ثم:
--           psql -U postgres -d miniamazon -f backend-docs/schema.sql
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";      -- gen_random_uuid()

-- ---------------------------------------------------------------------
-- 1) المستخدمون (عملاء / بائعون / مديرون) — RBAC
-- ---------------------------------------------------------------------
CREATE TABLE users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name          VARCHAR(120) NOT NULL,
  email         VARCHAR(160) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,           -- bcrypt (cost 12)
  phone         VARCHAR(20),
  role          VARCHAR(20)  NOT NULL DEFAULT 'customer'
                CHECK (role IN ('customer','seller','admin')),
  points        INTEGER      NOT NULL DEFAULT 0,
  active        BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ
);

-- بيانات المتجر (تُعبأ فقط عندما role = 'seller')
CREATE TABLE seller_profiles (
  user_id      UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  store_name   VARCHAR(140) NOT NULL,
  description  TEXT,
  logo_url     TEXT,
  rating       NUMERIC(2,1) NOT NULL DEFAULT 0,
  commercial_reg VARCHAR(50),                    -- السجل التجاري (KYC)
  is_verified  BOOLEAN NOT NULL DEFAULT FALSE,
  since_year   SMALLINT
);

-- عناوين الشحن المتعددة لكل عميل
CREATE TABLE addresses (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label      VARCHAR(40) NOT NULL,               -- المنزل / العمل
  full_name  VARCHAR(120) NOT NULL,
  city       VARCHAR(60)  NOT NULL,
  street     TEXT,
  phone      VARCHAR(20)  NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_addresses_user ON addresses(user_id);

-- ---------------------------------------------------------------------
-- 2) التصنيفات المتداخلة (Nested Categories — Adjacency List)
-- ---------------------------------------------------------------------
CREATE TABLE categories (
  id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id UUID REFERENCES categories(id) ON DELETE CASCADE,
  name     VARCHAR(100) NOT NULL,
  slug     VARCHAR(120) UNIQUE NOT NULL,
  emoji    VARCHAR(10),
  grad     VARCHAR(9),
  active   BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE INDEX idx_categories_parent ON categories(parent_id);

-- ---------------------------------------------------------------------
-- 3) المنتجات + الصور المتعددة
-- ---------------------------------------------------------------------
CREATE TABLE products (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id UUID NOT NULL REFERENCES categories(id),
  title       VARCHAR(200) NOT NULL,
  slug        VARCHAR(220) UNIQUE,
  description TEXT,
  brand       VARCHAR(80),
  price       NUMERIC(10,2) NOT NULL CHECK (price >= 0),
  old_price   NUMERIC(10,2),
  stock       INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
  sold        INTEGER NOT NULL DEFAULT 0,
  views       INTEGER NOT NULL DEFAULT 0,
  featured    BOOLEAN NOT NULL DEFAULT FALSE,
  status      VARCHAR(20) NOT NULL DEFAULT 'active'
              CHECK (status IN ('active','hidden','pending','blocked')),
  tags        TEXT[] DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ
);
CREATE INDEX idx_products_seller   ON products(seller_id);
CREATE INDEX idx_products_category ON products(category_id);
CREATE INDEX idx_products_status   ON products(status);
CREATE INDEX idx_products_search   ON products USING GIN (to_tsvector('arabic', title || ' ' || coalesce(brand,'')));

-- صور متعددة لكل منتج (الترتيب مهم)
CREATE TABLE product_images (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  url        TEXT NOT NULL,          -- في المحاكاة: { emoji, grad }
  sort_order SMALLINT NOT NULL DEFAULT 0
);
CREATE INDEX idx_images_product ON product_images(product_id);

-- ---------------------------------------------------------------------
-- 4) السلة + المفضلة (لكل مستخدم، وتُحفظ للزائر عبر الجلسة)
-- ---------------------------------------------------------------------
CREATE TABLE cart_items (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id VARCHAR(80),                          -- لسلة الزائر (guest)
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  quantity   INTEGER NOT NULL DEFAULT 1 CHECK (quantity > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, product_id)
);

CREATE TABLE wishlist_items (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, product_id)
);

-- ---------------------------------------------------------------------
-- 5) الكوبونات (نسبة % أو مبلغ ثابت + صلاحية + حد استخدام)
-- ---------------------------------------------------------------------
CREATE TABLE coupons (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code        VARCHAR(30) UNIQUE NOT NULL,
  type        VARCHAR(10) NOT NULL CHECK (type IN ('percent','fixed')),
  value       NUMERIC(10,2) NOT NULL CHECK (value > 0),
  min_order   NUMERIC(10,2) NOT NULL DEFAULT 0,
  max_discount NUMERIC(10,2),
  usage_limit INTEGER NOT NULL DEFAULT 100,
  used        INTEGER NOT NULL DEFAULT 0,
  expires_at  TIMESTAMPTZ NOT NULL,
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  description TEXT
);
CREATE INDEX idx_coupons_code ON coupons(code);

-- ---------------------------------------------------------------------
-- 6) الطلبات (Multi-Vendor: طلب واحد يحتوي أصنافاً من عدة بائعين)
-- ---------------------------------------------------------------------
CREATE TABLE orders (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code          VARCHAR(20) UNIQUE NOT NULL,      -- ORD-10240
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  address_id    UUID REFERENCES addresses(id) ON DELETE SET NULL,
  address_snapshot JSONB NOT NULL,                -- نسخة العنوان وقت الطلب
  subtotal      NUMERIC(10,2) NOT NULL,
  discount      NUMERIC(10,2) NOT NULL DEFAULT 0,
  shipping      NUMERIC(10,2) NOT NULL DEFAULT 0,
  tax           NUMERIC(10,2) NOT NULL DEFAULT 0,
  total         NUMERIC(10,2) NOT NULL,
  coupon_id     UUID REFERENCES coupons(id) ON DELETE SET NULL,
  status        VARCHAR(20) NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','shipped','delivered','cancelled')),
  payment_method VARCHAR(20) NOT NULL CHECK (payment_method IN ('card','cod')),
  payment_status VARCHAR(20) NOT NULL DEFAULT 'paid',
  txn_id        VARCHAR(60),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_orders_user   ON orders(user_id);
CREATE INDEX idx_orders_status ON orders(status);

CREATE TABLE order_items (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id  UUID REFERENCES products(id) ON DELETE SET NULL,
  seller_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title_snapshot VARCHAR(200) NOT NULL,
  unit_price  NUMERIC(10,2) NOT NULL,
  quantity    INTEGER NOT NULL CHECK (quantity > 0),
  line_total  NUMERIC(10,2) GENERATED ALWAYS AS (unit_price * quantity) STORED,
  item_status VARCHAR(20) NOT NULL DEFAULT 'pending'  -- حالة الشحنة لكل بائع
);
CREATE INDEX idx_items_order  ON order_items(order_id);
CREATE INDEX idx_items_seller ON order_items(seller_id);

-- سجل تتبع الطلب (Timeline)
CREATE TABLE order_events (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status     VARCHAR(20) NOT NULL,
  note       TEXT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------
-- 7) التقييمات (نجوم + تعليق) — تقييم واحد لكل مستخدم/منتج
-- ---------------------------------------------------------------------
CREATE TABLE reviews (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating     SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment    TEXT,
  verified   BOOLEAN NOT NULL DEFAULT FALSE,      -- شراء موثّق
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (product_id, user_id)
);
CREATE INDEX idx_reviews_product ON reviews(product_id);

-- ---------------------------------------------------------------------
-- 8) المدفوعات (بوابة الدفع) + الجلسات
-- ---------------------------------------------------------------------
CREATE TABLE payments (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  provider    VARCHAR(30) NOT NULL,               -- SecurePay / Stripe / Moyasar / COD
  amount      NUMERIC(10,2) NOT NULL,
  currency    CHAR(3) NOT NULL DEFAULT 'SAR',
  status      VARCHAR(20) NOT NULL,               -- paid / pending / failed / refunded
  card_last4  VARCHAR(4),
  payload     JSONB,                              -- رد البوابة الخام
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE sessions (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token      TEXT UNIQUE NOT NULL,
  user_agent TEXT,
  ip         INET,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------
-- 9) بيانات أولية (Seed) — مطابقة لبيانات المحاكاة في index.html
-- ---------------------------------------------------------------------
INSERT INTO users (name, email, password_hash, role) VALUES
  ('مدير النظام',  'admin@market.sa', '$2b$12$HASH_PLACEHOLDER_ADMIN',  'admin'),
  ('متجر تِك ستور', 'tech@market.sa',  '$2b$12$HASH_PLACEHOLDER_SELLER', 'seller'),
  ('سارة العتيبي', 'sara@mail.com',   '$2b$12$HASH_PLACEHOLDER_CUST',   'customer');

INSERT INTO categories (name, slug, emoji) VALUES
  ('إلكترونيات','cat-c1','📱'), ('أزياء','cat-c2','👕'),
  ('منزل ومطبخ','cat-c3','🏠'), ('رياضة','cat-c4','⚽'),
  ('كتب','cat-c5','📚'), ('جمال وعناية','cat-c6','💄');

INSERT INTO categories (parent_id, name, slug, emoji) VALUES
  ((SELECT id FROM categories WHERE slug='cat-c1'), 'هواتف ذكية','cat-c11','📱'),
  ((SELECT id FROM categories WHERE slug='cat-c1'), 'لابتوبات','cat-c12','💻'),
  ((SELECT id FROM categories WHERE slug='cat-c2'), 'ملابس رجالية','cat-c21','👔');

INSERT INTO products (seller_id, category_id, title, description, brand, price, old_price, stock, sold, tags)
VALUES (
  (SELECT id FROM users WHERE email='tech@market.sa'),
  (SELECT id FROM categories WHERE slug='cat-c11'),
  'آيفون 15 برو ماكس 256GB - تيتانيوم',
  'هاتف رائع بشريحة A17 Pro، كاميرا 48 ميجابكسل، شاشة 6.7 بوصة، منفذ USB-C.',
  'Apple', 4899, 5299, 24, 412, ARRAY['ايفون','apple','هاتف']
);

INSERT INTO coupons (code, type, value, min_order, usage_limit, used, expires_at, description)
VALUES ('SAVE10','percent',10,200,500,63, NOW() + INTERVAL '30 days','خصم 10% فوق 200 ر.س'),
       ('WELCOME50','fixed',50,300,1000,214, NOW() + INTERVAL '60 days','خصم 50 ر.س للعملاء الجدد');

-- ---------------------------------------------------------------------
-- 10) Views مفيدة للوحات التحكم
-- ---------------------------------------------------------------------
CREATE VIEW v_seller_stats AS
SELECT u.id AS seller_id, s.store_name,
       COUNT(DISTINCT p.id)                       AS products_count,
       COUNT(DISTINCT o.id)                       AS orders_count,
       COALESCE(SUM(oi.line_total),0)             AS revenue,
       ROUND(AVG(r.rating)::numeric, 1)           AS avg_rating
FROM users u
JOIN seller_profiles s ON s.user_id = u.id
LEFT JOIN products p   ON p.seller_id = u.id
LEFT JOIN order_items oi ON oi.seller_id = u.id
LEFT JOIN orders o     ON o.id = oi.order_id AND o.status <> 'cancelled'
LEFT JOIN reviews r    ON r.product_id = p.id
GROUP BY u.id, s.store_name;

CREATE VIEW v_product_rating AS
SELECT p.id AS product_id, ROUND(AVG(r.rating)::numeric,1) AS rating, COUNT(r.id) AS reviews
FROM products p LEFT JOIN reviews r ON r.product_id = p.id
GROUP BY p.id;
