// Test de charge en lecture seule d'order-service (profil "pic du midi").
// Lancé depuis le cluster (voir README.md) : aucune écriture, aucun JWT.
import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://order-service';
const VUS_MAX = Number.parseInt(__ENV.VUS_MAX || '100', 10);

export const options = {
  stages: [
    { duration: '1m', target: Math.round(VUS_MAX * 0.2) }, // échauffement
    { duration: '3m', target: VUS_MAX },                   // montée vers le pic
    { duration: '4m', target: VUS_MAX },                   // palier : l'HPA scale ici
    { duration: '1m', target: 0 },                         // retombée
  ],
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<500'],
  },
};

// UUID v4 aléatoire : valide pour l'API, inconnu en base (résultat vide mais
// la requête SQL est bien exécutée).
function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.trunc(Math.random() * 16);
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export default function () {
  const roll = Math.random();
  let res;
  if (roll < 0.45) {
    res = http.get(`${BASE_URL}/api/reviews?restaurantId=${uuid()}`, { tags: { name: 'reviews' } });
  } else if (roll < 0.9) {
    res = http.get(`${BASE_URL}/api/reviews/summary?restaurantIds=${uuid()},${uuid()},${uuid()}`, { tags: { name: 'summary' } });
  } else {
    res = http.get(`${BASE_URL}/api/orders/healthz`, { tags: { name: 'healthz' } });
  }
  check(res, { 'status 200': (r) => r.status === 200 });
  sleep(0.2);
}
