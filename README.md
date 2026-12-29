# k3s-gitops

Manifests du namespace `goodfood-dev`, synchronisés sur le cluster k3s. La CI
de chaque service met à jour la ligne `image:` de son `deployment.yaml`.

## Organisation

| Dossier | Contenu |
|---|---|
| `apps/back/<service>/` | `deployment.yaml`, `service.yaml`, `configmap.yaml`, base de données, `hpa.yaml` (HPA + PDB) |
| `apps/back/rabbitmq/` | Broker d'événements (`goodfood.events`) |
| `apps/back/redis/` | État partagé entre réplicas : rate limit d'auth (db 0), Socket.IO de delivery (db 1) |
| `apps/back/minio/` | Stockage objet des avatars (bucket `avatars`, servi par l'ingress sur `/avatars`) |
| `apps/front/` | Front web, ingress `app.c-mbk.fr` / `api.c-mbk.fr`, middleware CORS |
| `apps/security/` | NetworkPolicies |
| `apps/tools/` | Outils d'administration des bases |
| `loadtest/` | Test de charge k6 d'`order-service`, hors synchro (lancé à la main) |
| `apps/monitoring/` | Prometheus, kube-state-metrics et Grafana (`grafana-goodfood.c-mbk.fr`) : métriques cluster + Order-service |

## Environnements : dev, recette, prod

| Branche des services | Environnement | Manifestes | Déployé par Argo CD |
|---|---|---|---|
| `develop` | dev (`goodfood-dev`) | `apps/` | oui |
| `recette` | recette (`goodfood-recette`) | `envs/recette/` | non |
| `main` | prod (`goodfood-prod`) | `envs/prod/` | non |

`envs/base/` reprend `apps/` (sans `tools/`, `monitoring/` ni `ci-verifier.yaml`) ;
chaque overlay change le namespace, les domaines (`app-<env>.c-mbk.fr`,
`api-<env>.c-mbk.fr`) et les tags d'image, que la CI de chaque service met à
jour (`environment: recette` ou `prod` dans ci-template). Argo CD ne lit que
`apps/` : rien dans `envs/` n'est appliqué, donc rien ne consomme de ressources.

- `scripts/envs.sh gen` régénère `envs/base/kustomization.yaml` après l'ajout ou
  la suppression d'un manifeste dans `apps/` ; `scripts/envs.sh check` (lancé par
  le workflow *Validate envs*) construit les overlays et refuse tout reste du dev.
- Le build demande `--load-restrictor LoadRestrictionsNone` (la base lit `apps/`).
- Pour déployer un environnement : créer le namespace et ses secrets (ils ne sont
  pas dans le dépôt), ajouter `kustomize.buildOptions: --load-restrictor LoadRestrictionsNone`
  à `argocd-cm`, puis créer une application Argo CD sur `envs/<env>`.
- Le front construit l'URL de l'API à la compilation (`VITE_API_BASE_URL`) :
  son workflow recette/prod devra passer le domaine de l'environnement.

## Scalabilité et disponibilité

- Chaque service applicatif a des **probes** (`startup`, `readiness`,
  `liveness`), des **requests/limits** et une **anti-affinité** préférée
  (réplicas répartis sur les nœuds).
- **HPA** : 1 à 10 réplicas sur 50 % de CPU (de la *request* : 50m par pod, donc
  scale dès ~25m de CPU moyen) ; le champ `replicas` est retiré
  des Deployments concernés pour ne pas contredire l'HPA à chaque sync.
- **PDB** : `maxUnavailable: 1` (avec un seul réplica, `minAvailable: 1` bloquerait un drain du nœud).
- `assistant-service` reste à **1 réplica** : il garde ses réglages IA dans un
  fichier local.
- Les services sont prêts pour plusieurs réplicas : outbox avec
  `FOR UPDATE SKIP LOCKED`, workers sous verrou consultatif PostgreSQL ou bail
  Mongo, migrations sous verrou, Socket.IO via Redis, rate limit via Redis.

## Sécurité réseau

`apps/security/network-policies.yaml` : tout trafic entrant est refusé par
défaut ; Traefik (`kube-system`) atteint les services ; les services se
parlent entre eux (les routes `/internal` exigent en plus `X-Service-Key`) ;
**chaque base n'est joignable que par son service** (et les outils d'admin).

> ⚠️ Après application, vérifier que les pods passent `Ready` : le contrôleur
> de NetworkPolicy de k3s autorise le trafic du nœud (sondes kubelet), mais
> un CNI différent peut exiger une règle `ipBlock` pour le réseau des nœuds.

## Secrets à créer (non versionnés)

| Secret | Clés |
|---|---|
| `auth-service-secret` | `DATABASE_URL`, `POSTGRES_PASSWORD`, `JWT_SECRET` (≥ 32 octets), `JWT_REFRESH_SECRET`, `SERVICE_API_KEY`, `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASSWORD` (fournisseur réel : Brevo, Mailjet, SES…), `ADMIN_EMAIL` / `ADMIN_PASSWORD` (premier admin du siège), OAuth |
| `order-service-secret` | `DATABASE_URL`, `POSTGRES_PASSWORD`, `JWT_SECRET`, `SERVICE_API_KEY`, `RABBITMQ_URL`, `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASSWORD` (factures par email, même fournisseur qu'auth-service) |
| `payment-service-secret` | `DATABASE_URL`, `POSTGRES_PASSWORD`, `JWT_SECRET`, `SERVICE_API_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `RABBITMQ_URL` |
| `promo-service-secret`, `menu-service-secret`, `stock-service-secret`, `franchise-service-secret` | base, `JWT_SECRET`, `SERVICE_API_KEY` |
| `delivery-service-secret` | `MONGODB_URI`, `JWT_SECRET`, `SERVICE_API_KEY`, `RABBITMQ_URL`, `IBAN_ENCRYPTION_KEY` (32 octets base64) |
| `user-service-secret` | base, `JWT_SECRET`, `SERVICE_API_KEY`, `S3_ACCESS_KEY` / `S3_SECRET_KEY` (= identifiants MinIO) |
| `minio-secret` | `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD` (≥ 8 caractères) |
| `reservation-service-secret`, `assistant-service-secret` | base, `JWT_SECRET` (reservation-service lit aussi `SERVICE_API_KEY` dans `auth-service-secret`) |
| `analytics-service-secret` | base, `JWT_SECRET`, `SERVICE_API_KEY` (le même qu'order-service : les tableaux de bord lisent les ventes par son API interne, le siège n'a aucun accès aux commandes) |
| `grafana-secret` | `admin-user`, `admin-password` (compte admin de Grafana) |
| `dbgate-secret` | `LOGIN`, `PASSWORD` (connexion à DbGate, qui écrit dans toutes les bases) |

`SERVICE_API_KEY` doit être **identique** dans tous les services qui
s'appellent par `/internal` ; `JWT_SECRET` identique partout ;
`JWT_REFRESH_SECRET` **uniquement** dans auth-service. Pour versionner les
secrets chiffrés, utiliser Sealed Secrets ou External Secrets.

Webhook Stripe à déclarer : `https://api.c-mbk.fr/api/payments/webhooks/stripe`
(événements `payment_intent.succeeded`, `payment_intent.payment_failed`,
`payment_intent.canceled`, `charge.refunded`).

## Ordre de déploiement de la release 1.0.0

1. Secrets complétés (ci-dessus), Redis, MinIO (le Job `minio-init` crée le
   bucket). Les services tournent en `ENV=production` : payment-service
   refuse de démarrer sans clés Stripe, user-service sans stockage objet,
   et auth-service ne crée plus les comptes de démonstration (seul le premier
   admin, depuis `ADMIN_EMAIL` / `ADMIN_PASSWORD`).
2. **auth-service** en premier : les autres services exigent désormais des
   access tokens typés (`typ`, `iss`, `aud`) ; les jetons émis avant expirent
   en 15 minutes et les utilisateurs se reconnectent une fois.
3. payment-service et promo-service (nouvelles routes internes), puis
   order-service, franchise-service, delivery-service, puis le reste.
4. Front web et application mobile.
5. NetworkPolicies en dernier, puis contrôle des probes.

## Étapes suivantes recommandées

- **Bases de données** : passer à un opérateur (CloudNativePG pour
  PostgreSQL, replica set MongoDB) ou à des bases managées — réplication,
  sauvegardes, PgBouncer. Les `Deployment` + PVC actuels ne sont pas
  conservés en `StatefulSet` pour ne pas toucher aux données existantes.
- **MongoDB** (Delivery, Reservation) est en 7.0 (migré depuis 4.4 en
  décembre 2026, une version majeure à la fois avec `mongodump` avant et
  `setFeatureCompatibilityVersion` après chaque palier). Il exige un CPU avec
  AVX : sur la VM, utiliser le type de CPU `host` ou `x86-64-v3`. Les
  `Deployment` MongoDB sont en `strategy: Recreate` (un seul `mongod` par volume).
- **RabbitMQ** en cluster (quorum queues) via l'operator RabbitMQ.
- **Géocodage et autocomplétion d'adresses** (UE) : les instances publiques
  Nominatim (1 requête/s) et Photon conviennent au lancement ; au-delà, les
  héberger dans le cluster et pointer `GEOCODER_URL` / `ADDRESS_SUGGEST_URL`
  dessus (les réponses sont déjà mises en cache par franchise-service).
- **Observabilité** : order-service expose `/metrics` (Prometheus) ;
  ajouter un `ServiceMonitor` et étendre aux autres services.

## Monitoring (Prometheus + Grafana)

`apps/monitoring/` déploie :

- **Prometheus** (rétention 7 jours, volume 2 Gi), sans Ingress : accès par
  `kubectl -n goodfood-dev port-forward svc/prometheus 9090`. Il scrape chaque
  pod d'`order-service` (`/metrics`, port 8082), cAdvisor (CPU/RAM des pods) et
  kube-state-metrics (réplicas, HPA, pods `Ready`, redémarrages).
- **Grafana** sur `https://grafana-goodfood.c-mbk.fr` (HTTPS géré en amont), avec
  la datasource Prometheus et deux dashboards provisionnés : *GoodFood -
  Plateforme* et *GoodFood - Order-service*. Les dashboards se modifient dans
  `grafana-dashboards.yaml` (les changements faits dans l'UI ne sont pas conservés).

À faire une fois :

1. Créer le secret `grafana-secret` (`admin-user`, `admin-password`).
2. Créer l'entrée DNS `grafana-goodfood.c-mbk.fr` vers le cluster.
3. Si la synchro GitOps est limitée au namespace, appliquer à la main les
   `ClusterRole` / `ClusterRoleBinding` (`goodfood-prometheus`,
   `goodfood-kube-state-metrics`) : ce sont des ressources de niveau cluster.

Seul `order-service` expose des métriques applicatives pour l'instant ; les
autres services n'apparaissent que dans les métriques d'infrastructure.
`/metrics` n'est routé par aucun Ingress. Les NetworkPolicies existantes
suffisent : Prometheus et Grafana sont dans le namespace.
