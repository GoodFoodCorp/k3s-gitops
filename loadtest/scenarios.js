// Scénarios de charge supplémentaires : pic brutal, endurance, résilience.
// Complète order-load.js (lecture seule) et order-create-load.js (pic de commandes).
// Choix du scénario : SCENARIO=spike | soak | resilience (voir README.md).
//
// Chaque itération passe une commande en retrait (PICKUP, pas de géocodage externe),
// la relit, et lit le catalogue : order-service, menu-service, stock-service (lecture),
// franchise-service et la base sont sollicités. Rien n'est confirmé ni payé.
import http from 'k6/http';
import { check, fail, sleep } from 'k6';
import encoding from 'k6/encoding';
import { Rate } from 'k6/metrics';

// Une origine unique (nginx du front, docker compose) ou un Service par composant (cluster).
const BASE_URL = __ENV.BASE_URL || 'http://localhost:3300';
const AUTH_URL = __ENV.AUTH_URL || BASE_URL;
const ORDER_URL = __ENV.ORDER_URL || BASE_URL;
const MENU_URL = __ENV.MENU_URL || BASE_URL;
const FRANCHISE_URL = __ENV.FRANCHISE_URL || BASE_URL;

const SCENARIO = __ENV.SCENARIO || 'spike';
const VUS_MAX = parseInt(__ENV.VUS_MAX || '50', 10);
const JSON_HEADERS = { 'Content-Type': 'application/json' };
// Le JWT d'accès dure 15 min : un utilisateur virtuel se reconnecte avant.
const TOKEN_MAX_AGE_MS = 12 * 60 * 1000;

// Échec « non contrôlé » : pas de réponse (délai dépassé, connexion coupée) ou 500.
// Une dépendance en panne doit donner un refus rapide et propre (4xx, 502, 503, 504),
// jamais une requête qui pend ni une erreur interne.
const uncontrolled = new Rate('uncontrolled_failures');

const seconds = (n) => `${n}s`;

function scenarios() {
  switch (SCENARIO) {
    case 'spike': {
      // Charge faible, montée brutale au maximum, retour au calme, puis une phase de
      // récupération à charge faible : le service doit retrouver ses temps normaux.
      return {
        spike: {
          executor: 'ramping-vus',
          exec: 'journey',
          startVUs: 0,
          stages: [
            { duration: '30s', target: Math.max(2, Math.round(VUS_MAX * 0.1)) },
            { duration: '10s', target: VUS_MAX }, // le pic
            { duration: '1m', target: VUS_MAX },
            { duration: '10s', target: Math.max(2, Math.round(VUS_MAX * 0.1)) },
          ],
          gracefulRampDown: '10s',
        },
        recovery: {
          executor: 'constant-vus',
          exec: 'journey',
          vus: Math.max(2, Math.round(VUS_MAX * 0.1)),
          duration: '1m',
          startTime: '2m10s',
        },
      };
    }
    case 'soak': {
      // Charge modérée et constante, longtemps : fuites de mémoire, connexions, croissance de la base.
      return {
        soak: {
          executor: 'constant-vus',
          exec: 'journey',
          vus: Math.max(2, Math.round(VUS_MAX * 0.3)),
          duration: __ENV.SOAK_DURATION || '30m',
        },
      };
    }
    case 'resilience': {
      // Débit constant en quatre phases (avant, panne, reprise, après) ; la panne d'une dépendance est provoquée de l'extérieur
      // (resilience.ps1) pendant la phase « during ».
      const rate = parseInt(__ENV.RATE || '8', 10);
      const phase = (startTime, duration) => ({
        executor: 'constant-arrival-rate',
        exec: 'journey',
        rate,
        timeUnit: '1s',
        duration,
        startTime,
        preAllocatedVUs: Math.max(20, rate * 3),
        maxVUs: Math.max(100, rate * 12),
      });
      const n = (k, d) => parseInt(__ENV[k] || String(d), 10);
      const t1 = n('BEFORE_S', 60);
      const t2 = t1 + n('DURING_S', 60);
      // Après la remise en route, un service met quelques secondes à redevenir prêt
      // (migrations, sondes) : cette phase de reprise n'a pas de seuil, la suivante en a.
      const t3 = t2 + n('GRACE_S', 20);
      return {
        before: phase('0s', seconds(t1)),
        during: phase(seconds(t1), seconds(t2 - t1)),
        recovering: phase(seconds(t2), seconds(t3 - t2)),
        after: phase(seconds(t3), seconds(n('AFTER_S', 70))),
      };
    }
    default:
      fail(`SCENARIO inconnu : ${SCENARIO} (spike, soak ou resilience)`);
  }
}

function thresholds() {
  const t = {
    'http_req_duration{name:create}': ['p(95)<1000'],
  };
  if (SCENARIO === 'spike') {
    // Le pic peut dégrader les temps, pas casser le service ; la récupération doit être propre.
    t.http_req_failed = ['rate<0.02'];
    t['http_req_duration{scenario:spike}'] = ['p(95)<2500'];
    t['http_req_duration{scenario:recovery}'] = ['p(95)<800'];
    t['http_req_failed{scenario:recovery}'] = ['rate<0.01'];
  } else if (SCENARIO === 'soak') {
    t.http_req_failed = ['rate<0.01'];
    t.http_req_duration = ['p(95)<800'];
  } else {
    t['http_req_failed{scenario:before}'] = ['rate<0.01'];
    t['http_req_failed{scenario:after}'] = ['rate<0.01'];
    t['http_req_duration{scenario:after}'] = ['p(95)<800'];
    // Pendant la panne, des refus sont normaux mais ils doivent rester contrôlés et pas trop lents
    // (sur la pile locale, nginx met ~4 s à refuser un service arrêté).
    t['http_req_duration{scenario:during}'] = ['p(95)<6000'];
    t['uncontrolled_failures{scenario:during}'] = ['rate<0.05'];
  }
  return t;
}

export const options = {
  scenarios: scenarios(),
  thresholds: thresholds(),
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

function login(email, password) {
  let res;
  // Juste après un démarrage, les premières connexions peuvent être refusées quelques secondes.
  for (let attempt = 1; attempt <= 5; attempt++) {
    res = http.post(`${AUTH_URL}/api/auth/login`, JSON.stringify({ email, password }), { headers: JSON_HEADERS, tags: { name: 'login' } });
    if (res.status === 200) return res.json('access_token');
    sleep(3);
  }
  fail(`login refusé après 5 tentatives : HTTP ${res.status}`);
}

// Un compte client : celui des variables LOGIN_EMAIL / LOGIN_PASSWORD, sinon un compte
// créé pour la durée du test (pile locale uniquement : REGISTER=1).
export function setup() {
  let email = __ENV.LOGIN_EMAIL;
  let password = __ENV.LOGIN_PASSWORD;
  if (!email || !password) {
    if (__ENV.REGISTER !== '1') {
      fail('LOGIN_EMAIL et LOGIN_PASSWORD sont requis (ou REGISTER=1 sur une pile locale)');
    }
    email = `k6+${Date.now()}@example.com`;
    password = 'Password123';
    const reg = http.post(`${AUTH_URL}/api/auth/register`, JSON.stringify({ email, password }), { headers: JSON_HEADERS });
    if (reg.status !== 201) fail(`inscription refusée : HTTP ${reg.status} ${reg.body}`);
  }

  const list = http.get(`${FRANCHISE_URL}/api/restaurants`);
  if (list.status !== 200 || list.json().length === 0) fail(`aucun restaurant : HTTP ${list.status}`);
  const restaurants = list.json();
  let restaurant = restaurants.find((r) => r.id === __ENV.RESTAURANT_ID) || restaurants[0];

  // Les restaurants refusent les commandes hors horaires : sur une pile locale, on les ouvre 24 h/24
  // avec le compte gérant de démonstration, pour que le test ne dépende pas de l'heure.
  if (__ENV.MANAGER_EMAIL && __ENV.MANAGER_PASSWORD) {
    const manager = login(__ENV.MANAGER_EMAIL, __ENV.MANAGER_PASSWORD);
    // Le gérant ne peut modifier que son restaurant : celui de son jeton (tenant_id).
    const tenant = JSON.parse(encoding.b64decode(manager.split('.')[1], 'rawurl', 's')).tenant_id;
    restaurant = restaurants.find((r) => r.id === tenant) || restaurant;
    const r = http.get(`${FRANCHISE_URL}/api/restaurants/${restaurant.id}`).json();
    const res = http.put(`${FRANCHISE_URL}/api/restaurants/${restaurant.id}/operations`, JSON.stringify({
      phone: r.phone || '', timeZone: r.timeZone,
      openingHours: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, opens: '00:00', closes: '23:59' })),
      prepTimeMinutes: r.prepTimeMinutes, deliveryRadiusKm: r.deliveryRadiusKm, deliveryFeeCents: r.deliveryFeeCents,
      minimumOrderCents: r.minimumOrderCents, seatingCapacity: r.seatingCapacity,
    }), { headers: { ...JSON_HEADERS, Authorization: `Bearer ${manager}` } });
    if (res.status !== 200) fail(`ouverture du restaurant refusée : HTTP ${res.status} ${res.body}`);
  }

  const menu = http.get(`${MENU_URL}/api/menu?restaurantId=${restaurant.id}`);
  const dishes = menu.status === 200 ? menu.json().filter((d) => d.available) : [];
  if (dishes.length === 0) fail(`aucun plat disponible pour ${restaurant.id} : HTTP ${menu.status}`);

  const token = login(email, password);
  // Repère pour resilience.ps1 : la panne se déclenche à partir de ce moment.
  console.log(`SETUP_DONE restaurant=${restaurant.name} plats=${dishes.length}`);
  return { email, password, restaurantId: restaurant.id, dishes, token };
}

// État propre à chaque utilisateur virtuel : jeton et âge du jeton.
let session = null;

function tokenFor(data) {
  const now = Date.now();
  if (!session) session = { token: data.token, at: now };
  if (now - session.at > TOKEN_MAX_AGE_MS) session = { token: login(data.email, data.password), at: now };
  return session.token;
}

function items(dishes) {
  const n = 1 + Math.floor(Math.random() * 3);
  const out = [];
  for (let i = 0; i < n; i++) {
    const d = dishes[Math.floor(Math.random() * dishes.length)];
    out.push({ menu_item_id: d.id, menu_item_name: d.name, quantity: 1 + Math.floor(Math.random() * 2), unit_price_cents: d.price_cents });
  }
  return out;
}

function record(res) {
  uncontrolled.add(res.status === 0 || res.status === 500);
}

// Parcours d'un client : consulter le catalogue, commander, relire sa commande.
export function journey(data) {
  const headers = {
    ...JSON_HEADERS,
    Authorization: `Bearer ${tokenFor(data)}`,
    'Idempotency-Key': `k6-${__VU}-${__ITER}-${Date.now()}`,
  };

  const menu = http.get(`${MENU_URL}/api/menu?restaurantId=${data.restaurantId}`, { tags: { name: 'menu' } });
  record(menu);

  const created = http.post(`${ORDER_URL}/api/orders`,
    JSON.stringify({ restaurant_id: data.restaurantId, fulfillment: 'PICKUP', items: items(data.dishes) }),
    { headers, tags: { name: 'create' } });
  record(created);
  const ok = check(created, { 'commande créée (201)': (r) => r.status === 201 });

  if (ok) {
    const got = http.get(`${ORDER_URL}/api/orders/${created.json('id')}`, { headers, tags: { name: 'get' } });
    record(got);
    check(got, { 'commande relue (200)': (r) => r.status === 200 });
  }
  sleep(0.5);
}
