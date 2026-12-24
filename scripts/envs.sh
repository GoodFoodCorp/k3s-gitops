#!/usr/bin/env bash
# Environnements recette et prod : manifestes prêts mais NON déployés.
#   scripts/envs.sh gen     régénère envs/base/kustomization.yaml depuis apps/
#   scripts/envs.sh check   vérifie la base, construit chaque overlay et contrôle le rendu
# Argo CD ne lit que apps/ : rien dans envs/ n'est appliqué au cluster.
set -euo pipefail
cd "$(dirname "$0")/.."

# Ce qui reste propre à l'environnement dev (ne fait pas partie de la base).
EXCLUDE='^apps/(tools|monitoring)/|^apps/security/ci-verifier\.yaml$'
BUILD=(kubectl kustomize --load-restrictor=LoadRestrictionsNone)

gen_base() {
  {
    echo "# Généré par scripts/envs.sh gen : ne pas modifier à la main."
    echo "apiVersion: kustomize.config.k8s.io/v1beta1"
    echo "kind: Kustomization"
    echo "resources:"
    find apps -name '*.yaml' | LC_ALL=C sort | grep -Ev "$EXCLUDE" | sed 's#^#  - ../../#'
  }
}

case "${1:-}" in
  gen)
    gen_base > envs/base/kustomization.yaml
    ;;
  check)
    gen_base | diff -u envs/base/kustomization.yaml - \
      || { echo "envs/base/kustomization.yaml n'est plus à jour : lancer scripts/envs.sh gen"; exit 1; }
    for env in recette prod; do
      ns="goodfood-$env"
      out=$("${BUILD[@]}" "envs/$env")
      echo "$env : $(grep -c '^kind:' <<<"$out") ressources"
      # Aucune trace du dev ne doit rester dans le rendu.
      if grep -nE 'goodfood-dev|app\.c-mbk\.fr|api\.c-mbk\.fr' <<<"$out"; then
        echo "Le rendu de $env contient encore des valeurs du dev (lignes ci-dessus)"; exit 1
      fi
      if ! grep -q "namespace: $ns" <<<"$out"; then echo "namespace $ns absent du rendu de $env"; exit 1; fi
      # Chaque image de la base doit avoir un tag explicite dans l'overlay.
      while read -r img; do
        grep -q "image: ${img}:v" <<<"$out" || { echo "image sans tag vX.Y.Z dans $env : $img"; exit 1; }
      done < <(grep -h 'image: registry.c-mbk.fr/' apps/back/*/deployment.yaml apps/front/*/deployment.yaml | sed -E 's/.*image: ([^:]+):.*/\1/' | sort -u)
    done
    echo "OK"
    ;;
  *)
    echo "usage: $0 gen|check" >&2; exit 2 ;;
esac
