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

---

# Test « pic de commandes » (création de commandes)

Plus réaliste que le test en lecture seule : chaque itération fait
`POST /api/orders` puis `GET /api/orders/{id}` sur le compte de test. Une
commande déclenche JWT, appels à menu-service (prix) et stock-service (lecture),
écriture en base : plusieurs services (et leurs HPA) travaillent, et le panneau
« Appels sortants » se remplit.

- Commandes en **retrait (`PICKUP`)** : une commande en livraison géocode l'adresse
  via un service externe, ce qui testerait le géocodeur et pas le cluster.
- Rien n'est confirmé ni payé : pas de Stripe, pas de consommation de stock, pas
  d'email, pas d'événement RabbitMQ (une commande `PLACED` n'en émet pas).
- Une seule connexion au démarrage (le login est limité en débit) ; le JWT dure
  15 min, le test ~9 min.
- 50 utilisateurs virtuels par défaut (`VUS_MAX` dans `k6-order-create-job.yaml`) :
  chaque requête est plus lourde que dans le test en lecture seule.

## Prérequis : compte de test

Un compte de rôle `user` **dédié** (ici `testcharge@gmail.com`), avec l'email marqué
comme vérifié (l'adresse n'existe pas, le lien de vérification n'arrivera jamais) :

```bash
kubectl -n goodfood-dev exec deploy/auth-db -- sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -c "update users set is_email_verified = true where email = '"'"'testcharge@gmail.com'"'"'"'
```

## Lancer

```bash
cd loadtest
# Identifiants : jamais dans le dépôt
kubectl -n goodfood-dev create secret generic k6-order-secret \
  --from-literal=LOGIN_EMAIL='testcharge@gmail.com' --from-literal=LOGIN_PASSWORD='<mot de passe>'
kubectl -n goodfood-dev create configmap k6-order-create --from-file=order-create-load.js \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n goodfood-dev delete job k6-order-create --ignore-not-found
kubectl apply -f k6-order-create-job.yaml
kubectl -n goodfood-dev logs -f job/k6-order-create
```

Observer comme pour l'autre test (Grafana, `kubectl get hpa -w`). Seuils : p95 < 800 ms
et moins de 1 % d'erreurs.

## Nettoyer (important)

Le test écrit de vraies lignes dans `order-db`. Les articles, factures et avis liés
se suppriment en cascade ; le filtre est strictement le compte de test :

```bash
kubectl -n goodfood-dev exec deploy/order-db -- sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -c "delete from orders where customer_id = '"'"'b297bf7d-f194-45a7-b716-25ac943dd8a2'"'"'"'
kubectl -n goodfood-dev delete job k6-order-create
kubectl -n goodfood-dev delete configmap k6-order-create
kubectl -n goodfood-dev delete secret k6-order-secret
```

Si le compte est recréé, remplacer l'identifiant `customer_id` (`select id from users
where email = ...` dans `auth-db`).

---

# Scénarios supplémentaires : pic brutal, endurance, résilience

`scenarios.js` ajoute trois profils au même parcours client (catalogue, commande en retrait,
relecture de la commande), choisis par `SCENARIO`. Même règles que ci-dessus : rien n'est confirmé
ni payé, et il faut **nettoyer** les commandes créées (voir plus haut).

| `SCENARIO` | Profil | Ce qu'on cherche | Seuils |
| --- | --- | --- | --- |
| `spike` | 10 % → 100 % des utilisateurs en 10 s, palier 1 min, retour à 10 %, puis 1 min de récupération | le service encaisse un pic sans casser et **retrouve ses temps normaux** | pic: p95 < 2,5 s, erreurs < 2 % ; récupération: p95 < 800 ms, erreurs < 1 % |
| `soak` | 30 % des utilisateurs pendant `SOAK_DURATION` (30 min par défaut) | fuites mémoire ou de connexions, dérive des temps, croissance de la base | p95 < 800 ms, erreurs < 1 % |
| `resilience` | débit constant (`RATE`, 8/s) : avant, **panne d'une dépendance**, reprise (20 s, sans seuil), après | un service en panne donne des refus **contrôlés** (4xx, 502, 503, 504), pas des erreurs 500 ni des requêtes sans réponse, et tout redevient normal ensuite | avant/après: erreurs < 1 %, p95 après < 800 ms ; pendant: p95 < 6 s, échecs non contrôlés < 5 % |

Paramètres communs : `VUS_MAX` (50), identifiants `LOGIN_EMAIL` / `LOGIN_PASSWORD`, adresses `BASE_URL`
(origine unique) ou `AUTH_URL`, `ORDER_URL`, `MENU_URL`, `FRANCHISE_URL`. Le restaurant et les plats sont
découverts par l'API au démarrage (plus d'identifiants en dur). Le jeton (15 min) est renouvelé par
chaque utilisateur virtuel.

## Sur le cluster (spike, soak)

```bash
kubectl -n goodfood-dev create configmap k6-scenarios --from-file=scenarios.js \
  --dry-run=client -o yaml | kubectl apply -f -
# SCENARIO (spike ou soak) se règle dans k6-scenarios-job.yaml
kubectl -n goodfood-dev delete job k6-scenarios --ignore-not-found
kubectl apply -f k6-scenarios-job.yaml
kubectl -n goodfood-dev logs -f job/k6-scenarios
```

Le secret `k6-order-secret` est celui du test de création. Observer l'HPA comme plus haut ;
pour `soak`, comparer dans Grafana la mémoire et le p95 du début et de la fin.

## Résilience : pile locale isolée, pas le cluster

Le test coupe vraiment un service : il se lance sur la pile `e2e-tests` (docker compose, comptes et
bases jetables), jamais sur le cluster partagé.

```powershell
cd ../e2e-tests; npm run stack:up       # une fois
cd ../k3s-gitops/loadtest
./resilience.ps1 -Dependency menu-service       # ou franchise-service, stock-service, payment-service, order-db
./resilience.ps1 -Dependency franchise-service -Rate 15 -DuringSeconds 90
```

`resilience.ps1` lance k6, attend la fin de son initialisation, arrête la dépendance pendant
`-DuringSeconds`, la redémarre (même en cas d'erreur), puis affiche les seuils (code de sortie ≠ 0 si l'un
est franchi). Sur le cluster, la panne se fait à la main pendant un `SCENARIO=resilience` lancé en Job :
`kubectl scale deploy/<service> --replicas=0`, puis remettre le nombre de réplicas d'origine.

### Ce que la pile locale a montré (18/12/2026, 8 commandes/s)

- **franchise-service arrêté**: toutes les commandes sont refusées vite et proprement (≈ 30 % des requêtes
  pendant la panne), 0 échec non contrôlé, retour à la normale après la reprise.
- **menu-service arrêté**: la commande répond `503 Impossible de vérifier les prix pour le moment`, mais
  chaque refus met **≈ 4 s** (nginx de la pile met ce temps à constater que le conteneur est arrêté) ; sous
  charge, les requêtes s'empilent et la queue atteint plusieurs dizaines de secondes. Sur le cluster, un
  Service sans endpoint refuse tout de suite : à vérifier avec une vraie panne avant de s'en inquiéter.
- **stock-service arrêté**: aucun effet sur les commandes créées. Le stock n'est consommé qu'à la
  confirmation d'une commande payée, que ce scénario ne fait pas.
- **spike** (40 utilisateurs) et **soak** (court): 0 erreur, p95 ≈ 30 ms sur la pile locale ; les vrais
  seuils se mesurent sur le cluster.
