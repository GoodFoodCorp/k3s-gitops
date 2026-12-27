// Test de charge "pic de commandes" : crée des commandes PICKUP sur le compte de
// test (voir README.md). Lancé depuis le cluster. Ne confirme ni ne paie rien :
// ni Stripe, ni consommation de stock, ni email, ni événement RabbitMQ.
// Le retrait (PICKUP) évite le géocodage d'adresse, qui appelle un service externe.
import http from 'k6/http';
import { check, fail, sleep } from 'k6';

const AUTH_URL = __ENV.AUTH_URL || 'http://auth-service';
const ORDER_URL = __ENV.ORDER_URL || 'http://order-service';
const VUS_MAX = Number.parseInt(__ENV.VUS_MAX || '50', 10);
// Restaurant ouvert et plats disponibles de l'environnement de dev.
const RESTAURANT_ID = __ENV.RESTAURANT_ID || '50d489cc-4d8b-4726-8c57-dc6d9e04d167';
const MENU = [
  { id: '21328c5b-f45f-471e-a670-2abae83937fd', name: 'Cheeseburger Classic', price: 1099 },
  { id: 'ae7e4e34-b5d0-425f-b56c-cf17d3dfb565', name: 'Pizza Margherita', price: 1499 },
  { id: 'd5f88be5-02bc-4fc5-a01d-ffcb03ad2e05', name: 'Pizza Regina', price: 1599 },
  { id: 'a29a7fa6-bc83-4260-8675-52e0a99d9d6c', name: 'Salade César', price: 999 },
  { id: 'ff871dd2-478e-4581-8ad6-ee361a2459e3', name: 'Fondant au Chocolat', price: 699 },
];

export const options = {
  stages: [
    { duration: '1m', target: Math.round(VUS_MAX * 0.2) }, // échauffement
    { duration: '3m', target: VUS_MAX },                   // montée vers le pic
    { duration: '4m', target: VUS_MAX },                   // palier : les HPA scalent ici
    { duration: '1m', target: 0 },                         // retombée
  ],
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<800'],
    'http_req_duration{name:create}': ['p(95)<800'],
  },
};

// Une seule connexion pour tout le test (le login est limité en débit) ; le JWT
// dure 15 min, le test ~9 min.
export function setup() {
  const email = __ENV.LOGIN_EMAIL;
  const password = __ENV.LOGIN_PASSWORD;
  if (!email || !password) fail('LOGIN_EMAIL et LOGIN_PASSWORD sont requis (Secret k6-order-secret)');
  // Quelques tentatives : juste après le démarrage du pod, le réseau peut refuser
  // les premières connexions ("connection refused") pendant quelques secondes.
  let res;
  for (let attempt = 1; attempt <= 5; attempt++) {
    res = http.post(`${AUTH_URL}/api/auth/login`, JSON.stringify({ email, password }),
      { headers: { 'Content-Type': 'application/json' } });
    if (res.status === 200) break;
    sleep(3);
  }
  if (res.status !== 200) fail(`login refusé après 5 tentatives : HTTP ${res.status}`);
  return { token: res.json('access_token') };
}

function pick() {
  const n = 1 + Math.floor(Math.random() * 3);
  const items = [];
  for (let i = 0; i < n; i++) {
    const m = MENU[Math.floor(Math.random() * MENU.length)];
    items.push({ menu_item_id: m.id, menu_item_name: m.name, quantity: 1 + Math.floor(Math.random() * 2), unit_price_cents: m.price });
  }
  return items;
}

export default function (data) {
  const headers = {
    Authorization: `Bearer ${data.token}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': `k6-${__VU}-${__ITER}-${Date.now()}`,
  };
  const created = http.post(`${ORDER_URL}/api/orders`,
    JSON.stringify({ restaurant_id: RESTAURANT_ID, fulfillment: 'PICKUP', items: pick() }),
    { headers, tags: { name: 'create' } });
  const ok = check(created, { 'commande créée (201)': (r) => r.status === 201 });
  if (ok) {
    const got = http.get(`${ORDER_URL}/api/orders/${created.json('id')}`, { headers, tags: { name: 'get' } });
    check(got, { 'commande relue (200)': (r) => r.status === 200 });
  }
  sleep(0.5);
}
