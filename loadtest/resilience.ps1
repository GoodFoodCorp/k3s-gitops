<#
.SYNOPSIS
  Test de résilience sur la pile locale isolée (e2e-tests/docker-compose.e2e.yml).

.DESCRIPTION
  Lance le scénario k6 "resilience" (débit constant: avant, panne, reprise, après) et, pendant la phase
  "during", arrête un service dont order-service dépend, puis le redémarre. Vérifie que
  les refus restent rapides et contrôlés pendant la panne et que tout redevient normal après.

  Ne vise JAMAIS le cluster : une panne provoquée là-bas se fait à la main (voir README.md).

.EXAMPLE
  ./resilience.ps1 -Dependency stock-service
  ./resilience.ps1 -Dependency menu-service -Rate 15 -DuringSeconds 90
#>
param(
  [ValidateSet('stock-service', 'menu-service', 'franchise-service', 'payment-service', 'order-db')]
  [string]$Dependency = 'stock-service',
  [int]$Rate = 8,
  [int]$BeforeSeconds = 45,
  [int]$DuringSeconds = 60,
  [int]$GraceSeconds = 20,
  [int]$AfterSeconds = 70,
  [string]$Project = 'goodfood-e2e',
  [string]$Compose = (Join-Path $PSScriptRoot '..\..\e2e-tests\docker-compose.e2e.yml'),
  [string]$BaseUrl = 'http://host.docker.internal:3300'
)

# Les commandes natives écrivent sur stderr sans que ce soit une erreur.
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Continue'
$name = "k6-resilience-$PID"

function Compose-Run($verb) { docker compose -p $Project -f $Compose $verb $Dependency | Out-Null }

$running = docker compose -p $Project -f $Compose ps --services --status running
if ($running -notcontains $Dependency) { throw "$Dependency ne tourne pas: lancer la pile (npm run stack:up dans e2e-tests)." }

Write-Host "Démarrage de k6 (avant $BeforeSeconds s, panne de $Dependency $DuringSeconds s, reprise $GraceSeconds s, puis $AfterSeconds s)..."
docker run -d --name $name -v "${PSScriptRoot}:/s:ro" `
  -e SCENARIO=resilience -e RATE=$Rate -e BEFORE_S=$BeforeSeconds -e DURING_S=$DuringSeconds -e GRACE_S=$GraceSeconds -e AFTER_S=$AfterSeconds `
  -e BASE_URL=$BaseUrl -e REGISTER=1 -e MANAGER_EMAIL=manager@example.com -e MANAGER_PASSWORD='Manager123!' `
  grafana/k6:1.8.3 run --quiet --no-color /s/scenarios.js | Out-Null

try {
  # La panne est chronométrée à partir de la fin du setup de k6 (inscription, ouverture du restaurant).
  $deadline = (Get-Date).AddSeconds(90)
  while (-not ((docker logs $name 2>&1 | Out-String) -match 'SETUP_DONE')) {
    if ((Get-Date) -gt $deadline) { docker logs $name 2>&1 | Select-Object -Last 10; throw 'k6 ne démarre pas.' }
    Start-Sleep -Seconds 1
  }
  Start-Sleep -Seconds $BeforeSeconds
  Write-Host "$(Get-Date -Format T)  arrêt de $Dependency"
  Compose-Run 'stop'
  Start-Sleep -Seconds $DuringSeconds
  Write-Host "$(Get-Date -Format T)  redémarrage de $Dependency"
  Compose-Run 'start'
  docker wait $name | Out-Null
}
finally {
  # Quoi qu'il arrive, la dépendance doit être relancée.
  $state = docker compose -p $Project -f $Compose ps --services --status running
  if ($state -notcontains $Dependency) { Compose-Run 'start' }
}

$logs = docker logs $name 2>&1
docker inspect $name --format '{{.State.ExitCode}}' | Set-Variable exitCode
docker rm $name | Out-Null
$logs | Select-String -Pattern '█|✓|✗|uncontrolled|http_req_failed|http_req_duration|iterations|level=' | ForEach-Object { $_.Line }
Write-Host ''
if ($exitCode -eq '0') { Write-Host 'RÉSILIENCE: seuils respectés.' -ForegroundColor Green } else { Write-Host 'RÉSILIENCE: au moins un seuil franchi.' -ForegroundColor Red }
exit [int]$exitCode
