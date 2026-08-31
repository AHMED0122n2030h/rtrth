# 🔌 Mini Amazon — API Reference & Multi-Backend Guide

طبقة توثيق تقني. **جميع المسارات التالية مطابقة تماماً لأسماء دوال المحاكاة في `index.html`**
(مثل `api.login()` → `POST /api/auth/login`)، لذا يمكن الانتقال للـ Backend الحقيقي بتغيير
جسم الدالة فقط إلى `fetch()` دون تعديل أي منطق في الواجهة.

---

## 1) خريطة المطابقة (Simulation ↔ Production)

| الدالة في `index.html` | نقطة النهاية الحقيقية | ملاحظة |
|---|---|---|
| `api.login(email, password)` | `POST /api/auth/login` | يعيد `{ token, user }` |
| `api.register(payload)` | `POST /api/auth/register` | `role: customer \| seller` |
| `api.logout()` | `POST /api/auth/logout` | حذف الـ session |
| `api.products(filters)` | `GET /api/products?q=&category=&min=&max=&rating=&seller=&sort=&page=` | يعيد `{items, total, pages}` |
| `api.product(id)` | `GET /api/products/:id` | مع الصور والتقييم |
| `api.saveProduct(p)` | `POST /api/products` / `PUT /api/products/:id` | عزل بـ `seller_id` |
| `api.deleteProduct(id)` | `DELETE /api/products/:id` | |
| `api.reviews(productId)` | `GET /api/products/:id/reviews` | |
| `api.addReview(r)` | `POST /api/reviews` | `UNIQUE(product_id,user_id)` |
| `api.orders(filter)` | `GET /api/orders` / `GET /api/orders/:id` | يُفلتر حسب الدور |
| `api.createOrder(o)` | `POST /api/orders` | Transaction ذرّية |
| `api.updateOrder(id, p)` | `PATCH /api/orders/:id/status` | يضيف حدثاً في `order_events` |
| `api.validateCoupon(code, sub)` | `POST /api/coupons/validate` | صلاحية/حد/حد أدنى |
| `api.saveCoupon(c)` | `POST /api/coupons` / `PUT /api/coupons/:id` | Admin |
| `api.users()` / `api.saveUser(u)` | `GET/POST/PUT /api/users` | Admin |
| `api.saveCategory(c)` | `POST /api/categories` | Admin |
| `doPayment()` | `POST /api/payments/charge` | Card / COD |

---

## 2) مثال على تحويل دالة محاكاة إلى استدعاء حقيقي

```js
// قبل (محاكاة — يعمل من file://)
login: (email, password) => api.request('POST /auth/login', () => { /* يبحث في LocalStorage */ })

// بعد (إنتاج حقيقي)
login: async (email, password) => {
  const r = await fetch(API + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  if (!r.ok) throw new Error((await r.json()).msg);
  const { token, user } = await r.json();
  localStorage.setItem('token', token);      // بدل session.userId
  return user;
}
```

---

## 3) بدائل لغات أخرى (نفس المسارات)

### 🐍 Python / Flask + SQLAlchemy
```python
# backend-docs/python-flask.md  (مقتطف)
from flask import Flask, request, jsonify
from flask_sqlalchemy import SQLAlchemy
from werkzeug.security import check_password_hash, generate_password_hash
import jwt, datetime

app = Flask(__name__)
app.config['SQLALCHEMY_DATABASE_URI'] = 'postgresql+psycopg2://user:pass@localhost/miniamazon'
app.config['SECRET_KEY'] = 'change-me'
db = SQLAlchemy(app)

class User(db.Model):
    __tablename__ = 'users'
    id = db.Column(db.String(36), primary_key=True)
    name = db.Column(db.String(120), nullable=False)
    email = db.Column(db.String(160), unique=True, nullable=False)
    password_hash = db.Column(db.String(255), nullable=False)
    role = db.Column(db.String(20), default='customer')
    active = db.Column(db.Boolean, default=True)

class Product(db.Model):
    __tablename__ = 'products'
    id = db.Column(db.String(36), primary_key=True)
    seller_id = db.Column(db.String(36), db.ForeignKey('users.id'))
    category_id = db.Column(db.String(36), db.ForeignKey('categories.id'))
    title = db.Column(db.String(200), nullable=False)
    price = db.Column(db.Numeric(10, 2), nullable=False)
    stock = db.Column(db.Integer, default=0)
    status = db.Column(db.String(20), default='active')

@app.post('/api/auth/login')
def login():
    data = request.get_json()
    u = User.query.filter_by(email=data['email']).first()
    if not u or not check_password_hash(u.password_hash, data['password']):
        return jsonify(error='invalid_credentials'), 401
    token = jwt.encode({'sub': u.id, 'role': u.role, 'exp': datetime.datetime.utcnow()
                        + datetime.timedelta(days=7)}, app.config['SECRET_KEY'], algorithm='HS256')
    return jsonify(token=token, user={'id': u.id, 'name': u.name, 'role': u.role})

@app.get('/api/products')
def products():
    q = request.args.get('q', '')
    qs = Product.query.filter(Product.status == 'active')
    if q: qs = qs.filter(Product.title.ilike(f'%{q}%'))
    if request.args.get('seller'): qs = qs.filter_by(seller_id=request.args['seller'])
    page = int(request.args.get('page', 1))
    pag = qs.order_by(Product.price.desc()).paginate(page=page, per_page=12, error_out=False)
    return jsonify(items=[dict(id=p.id, title=p.title, price=float(p.price)) for p in pag.items],
                   total=pag.total, pages=pag.pages)

@app.post('/api/orders')
def create_order():
    # خصم المخزون + الكوبون داخل نفس المعاملة
    ...
```

### 🐘 PHP / PDO (بدون فريم ورك)
```php
<?php // backend-docs/api.php (مقتطف)
$pdo = new PDO('pgsql:host=localhost;dbname=miniamazon', 'user', 'pass', [
  PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION
]);

// POST /api/products
if ($method === 'GET' && $path === '/api/products') {
  $where = "status = 'active'"; $params = [];
  if (!empty($_GET['q']))      { $where .= " AND title ILIKE :q"; $params[':q'] = '%'.$_GET['q'].'%'; }
  if (!empty($_GET['seller'])) { $where .= " AND seller_id = :s"; $params[':s'] = $_GET['seller']; }
  $page  = max(1, (int)($_GET['page'] ?? 1)); $limit = 12;
  $stmt = $pdo->prepare("SELECT * FROM products WHERE $where ORDER BY sold DESC
                         LIMIT :l OFFSET :o");
  $stmt->execute($params + [':l' => $limit, ':o' => ($page - 1) * $limit]);
  echo json_encode($stmt->fetchAll(PDO::FETCH_ASSOC), JSON_UNESCAPED_UNICODE);
}

// POST /api/orders (معاملة ذرّية)
if ($method === 'POST' && $path === '/api/orders') {
  $pdo->beginTransaction();
  try {
    $pdo->prepare("INSERT INTO orders (code, user_id, subtotal, shipping, tax, total)
                   VALUES (:c,:u,:sub,:sh,:t,:tot)")->execute($data);
    $pdo->prepare("UPDATE products SET stock = stock - :q, sold = sold + :q WHERE id = :id")
        ->execute([':q' => $qty, ':id' => $pid]);
    $pdo->commit();
  } catch (Throwable $e) { $pdo->rollBack(); http_response_code(400); }
}
```

---

## 4) قواعد الأعمال المطبّقة (Business Rules)

| القاعدة | القيمة |
|---|---|
| ضريبة القيمة المضافة | 15% على (المجموع − الخصم) |
| الشحن | 25 ر.س · **مجاني** فوق 500 ر.س |
| رسوم الدفع عند الاستلام | 15 ر.س |
| عمولة المنصة (Admin) | 10% من GMV |
| التقييم | 1..5 نجوم · تقييم واحد لكل مستخدم/منتج |
| حد كلمة المرور | ≥ 6 أحرف · تُخزّن بـ bcrypt في الإنتاج |
| مخزون | يُمنع الطلب عند `stock = 0` ويُخصم عند إنشاء الطلب |
| إلغاء الطلب | يعيد الكميات إلى المخزون |
| تتبّع الحالات | `pending → shipped → delivered` أو `cancelled` |

---

## 5) المتغيرات البيئية (`.env.example`)

```env
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/miniamazon
JWT_SECRET=super-secret-change-me
PORT=3000
STRIPE_SECRET_KEY=sk_test_xxx
STRIPE_WEBHOOK_SECRET=whsec_xxx
CDN_BASE=https://cdn.example.com/uploads
```

---

## 6) قائمة تحقق قبل الإنتاج

- [ ] نقل كل دوال `api.*` إلى `fetch()` مع `Authorization: Bearer <token>`
- [ ] تشفير كلمات المرور (bcrypt/argon2) وحذف الحقول الحساسة من الردود
- [ ] تفعيل Rate Limiting على `/auth/*` و `/coupons/validate`
- [ ] رفع الصور إلى S3/R2 بدل الإيموجي (حقل `product_images.url`)
- [ ] Webhooks بوابة الدفع لتحديث `payments.status`
- [ ] مهمة مجدولة (Cron) لإيقاف الكوبونات المنتهية تلقائياً
- [ ] فهارس GIN للبحث العربي + Redis Cache لصفحة الكتالوج
- [ ] اختبارات: Jest للـ API + Playwright للـ E2E
