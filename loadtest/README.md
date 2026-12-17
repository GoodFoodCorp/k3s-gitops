# Test de charge d'order-service (k6, dans le cluster)

> Ce dossier est volontairement **hors de `apps/`** : la synchro ne surveille que
> `apps/`, donc le Job n'est jamais lancé automatiquement. À appliquer à la main.

Montre l'HPA d'`order-service` à l'œuvre (2 → 10 réplicas à 70 % de CPU) dans le
dashboard Grafana *GoodFood - Order-service* / *Plateforme*.

Le test est en **lecture seule** (`GET /api/reviews`, `/api/reviews/summary`,
`/api/orders/healthz`) et tourne **dans le cluster**, directement sur le Service
`order-service` : pas d'Internet ni de Pangolin entre k6 et le service.
Aucune commande n'est créée, aucun JWT n'est nécessaire.

## Lancer

```bash
cd loadtest
kubectl -n goodfood-dev create configmap k6-order-load --from-file=order-load.js \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n goodfood-dev delete job k6-order-load --ignore-not-found
kubectl apply -f k6-job.yaml
kubectl -n goodfood-dev logs -f job/k6-order-load
```

Profil : 1 min d'échauffement (20 % des utilisateurs virtuels), 3 min de montée,
4 min de palier, 1 min de retombée (≈ 9 min). Seuils : p95 < 500 ms, erreurs < 1 %.
Pour changer la charge : `VUS_MAX` dans `k6-job.yaml` (100 par défaut).

## Observer

- Grafana : *GoodFood - Plateforme* (CPU, réplicas vs HPA) et *GoodFood - Order-service*
  (req/s, p95, 5xx). L'HPA scale pendant le palier.
- `kubectl -n goodfood-dev get hpa order-service -w`
- Le scale-down attend 5 min de stabilisation après la fin du test.

## Arrêter / nettoyer

```bash
kubectl -n goodfood-dev delete job k6-order-load
kubectl -n goodfood-dev delete configmap k6-order-load
```

## Limites

- k6 tourne sur les mêmes nœuds que les services (limite : 1 CPU) : il peut prendre
  du CPU aux autres pods. Ne pas monter `VUS_MAX` sans surveiller les nœuds.
- Si le CPU d'`order-service` ne dépasse pas 70 % avec 100 utilisateurs, augmenter
  `VUS_MAX` ou retirer le `sleep` du script.
