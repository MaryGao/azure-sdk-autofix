param(
  [Parameter(Mandatory = $true)]
  [string]$ResourceGroup,

  [string]$Location = "eastus2",
  [string]$Subscription = "",
  [string]$ProjectName = "azure-sdk-autofix",
  [string]$ModelName = "gpt-4.1",
  [string]$ModelVersion = "2025-04-14",
  [switch]$WriteEnv
)

$ErrorActionPreference = "Stop"

if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
  throw "Azure CLI (`az`) is required. Install it from https://learn.microsoft.com/cli/azure/install-azure-cli-windows"
}

if ($Subscription) {
  az account set --subscription $Subscription | Out-Null
}

$account = az account show --query "{name:name, id:id}" -o json | ConvertFrom-Json
if (-not $account) {
  throw "Not logged in. Run `az login` first."
}
Write-Host "Using Azure subscription: $($account.name) ($($account.id))"

$principalId = (az ad signed-in-user show --query id -o tsv 2>$null)
if ($LASTEXITCODE -ne 0) {
  $principalId = ""
}

Write-Host "Ensuring resource group '$ResourceGroup' in '$Location'..."
az group create --name $ResourceGroup --location $Location --output none
if ($LASTEXITCODE -ne 0) {
  throw "Failed to create or access resource group '$ResourceGroup'."
}

$bicepFile = Join-Path $PSScriptRoot "foundry.bicep"
Write-Host "Deploying Microsoft Foundry resource, project '$ProjectName', and model '$ModelName'..."
$rawOutputs = az deployment group create `
  --resource-group $ResourceGroup `
  --template-file $bicepFile `
  --parameters projectName=$ProjectName modelName=$ModelName modelVersion=$ModelVersion principalId=$principalId `
  --query "properties.outputs" `
  -o json
if ($LASTEXITCODE -ne 0) {
  throw "Bicep deployment failed."
}
$outputs = $rawOutputs | ConvertFrom-Json

$endpoint = $outputs.foundryProjectEndpoint.value
$deploymentName = $outputs.modelDeploymentName.value

Write-Host ""
Write-Host "Foundry provisioning complete:"
Write-Host "  FOUNDRY_PROJECT_ENDPOINT=$endpoint"
Write-Host "  FOUNDRY_MODEL_DEPLOYMENT=$deploymentName"

if ($WriteEnv) {
  $repoRoot = Split-Path -Parent $PSScriptRoot
  $envPath = Join-Path $repoRoot ".env"
  if (-not (Test-Path $envPath)) {
    Copy-Item (Join-Path $repoRoot ".env.example") $envPath
  }
  $content = Get-Content $envPath -Raw
  $content = $content -replace "(?m)^FOUNDRY_PROJECT_ENDPOINT=.*$", "FOUNDRY_PROJECT_ENDPOINT=$endpoint"
  $content = $content -replace "(?m)^FOUNDRY_MODEL_DEPLOYMENT=.*$", "FOUNDRY_MODEL_DEPLOYMENT=$deploymentName"
  $content = $content -replace "(?m)^DRY_RUN=.*$", "DRY_RUN=false"
  Set-Content -Path $envPath -Value $content -NoNewline
  Write-Host "Updated $envPath with Foundry endpoint and DRY_RUN=false."
}
